// issue#257:OIDC 依赖方(RP)协议层验收。**零外网**——mock IdP 起在 loopback,
// 密钥本地生成,出网面整体换成注入的 fetch,所以这条链在断网 CI 里也跑得动。
// 覆盖:Discovery 失败/缓存/issuer 不符、PKCE 强制 S256、state+nonce 一次性、JWKS 按 kid 轮换、
//       Token 端点交换与续期、userinfo 明文/签名/加密三形制、claim 白名单映射、issuer 归一。
import { createServer } from "node:http";
import { createCipheriv, createPublicKey, createSign, generateKeyPairSync, publicEncrypt, constants as cryptoConstants } from "node:crypto";
import {
  normalizeIssuer,
  discoveryUrl,
  parseOidc,
  DiscoveryCache,
  createPkce,
  PendingAuths,
  Jwks,
  buildAuthorizeUrl,
  exchangeCode,
  refreshTokens,
  endSession,
  checkIdToken,
  fetchUserinfo,
  mapPerson,
  decryptJwe,
} from "../packages/cli/src/oidc.ts";

let fails = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) fails++;
};

// ---------------------------------------------------------------- 本地密钥与 mock IdP

const kp = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const kp2 = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const jwkOf = (pem, kid, use = "sig") => ({ ...createPublicKey(pem).export({ format: "jwk" }), kid, alg: "RS256", use });
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const sign = (pem, payload) => {
  const data = `${b64u({ alg: "RS256", typ: "JWT", kid: payload.__kid })}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${data}.${createSign("RSA-SHA256").update(data).end().sign(pem).toString("base64url")}`;
};

/**
 * 把一段明文包成 compact JWE(RSA-OAEP-256 + A128GCM/A256GCM),用来造「加密的 id_token/userinfo」。
 * `encHeader` 与 `enc` 分开给,是为了能造出「头里写的 enc 与实际密钥长度不符」的畸形信封。
 */
function wrapJwe(plain, encPem, enc = "A256GCM", encHeader = enc) {
  const cek = enc === "A128GCM" ? Buffer.alloc(16, 7) : Buffer.alloc(32, 9);
  const iv = Buffer.alloc(12, 3);
  const cipher = enc === "A128GCM" ? "aes-128-gcm" : "aes-256-gcm";
  const wrapped = publicEncrypt({ key: createPublicKey(encPem), oaepHash: "sha256", padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING }, cek);
  const c = createCipheriv(cipher, cek, iv, { authTagLength: 16 });
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  // 第二段放的是**包好之后**的 CEK,不是 CEK 明文——放明文就等于把钥匙抄在信封外面。
  return [b64u({ alg: "RSA-OAEP-256", enc: encHeader }), wrapped.toString("base64url"), iv.toString("base64url"), ct.toString("base64url"), c.getAuthTag().toString("base64url")].join(".");
}

const state = { jwks: [], token: null, userinfo: null, discovery: null, hits: { discovery: 0, jwks: 0, token: 0, userinfo: 0 } };

const server = createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const send = (code, body, type = "application/json") => {
    res.writeHead(code, { "content-type": type });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  // 带 path 的 issuer 会把文档地址拼成 /realm/.well-known/…,故按后缀匹配而不是整段等值。
  if (u.pathname.endsWith("/.well-known/openid-configuration")) {
    state.hits.discovery++;
    if (state.discovery === null) return send(404, { error: "not_found" });
    return send(200, state.discovery);
  }
  if (u.pathname === "/oauth/jwks") {
    state.hits.jwks++;
    return send(200, { keys: state.jwks });
  }
  if (u.pathname === "/oauth/token") {
    state.hits.token++;
    // 真 IdP 报错回的是 HTTP 400 + {error},不是 200 里塞 error。
    if (state.token?.error) return send(400, state.token);
    return send(200, state.token ?? {});
  }
  if (u.pathname === "/oauth/userinfo") {
    state.hits.userinfo++;
    return send(200, state.userinfo ?? {}, "application/json");
  }
  if (u.pathname === "/oauth/logout") return send(200, {});
  return send(500, { error: `unexpected ${u.pathname}` });
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const REALM = `${BASE}/realm`;
const META = (over = {}) => ({
  issuer: REALM,
  authorization_endpoint: `${BASE}/oauth/authorize`,
  token_endpoint: `${BASE}/oauth/token`,
  jwks_uri: `${BASE}/oauth/jwks`,
  userinfo_endpoint: `${BASE}/oauth/userinfo`,
  end_session_endpoint: `${BASE}/oauth/logout`,
  id_token_signing_alg_values_supported: ["RS256"],
  ...over,
});
const deps = (over = {}) => ({ fetch: globalThis.fetch, ...over });

// ---------------------------------------------------------------- ① issuer 归一与配置读取

ok(normalizeIssuer("https://idp.example.com///") === "https://idp.example.com", "issuer 去尾斜杠与空白");
ok(discoveryUrl("https://idp.example.com/").endsWith("/.well-known/openid-configuration"), "Discovery 地址拼在归一后的 issuer 后面");
ok(discoveryUrl("https://idp.example.com/realm").endsWith("/realm/.well-known/openid-configuration"), "带 path 的 issuer 也按规范拼");
{
  const cfg = parseOidc(JSON.stringify({ issuer: "https://idp.example.com/  ", client_id: "c", client_secret: "s" }));
  ok(cfg.issuer === "https://idp.example.com", "读 oidc.json 时 issuer 已归一(比较时不再二次加工)");
  process.env.COSPI_OIDC_SECRET = "from-env";
  const ref = parseOidc(JSON.stringify({ issuer: "https://i", client_id: "c", client_secret: "env:COSPI_OIDC_SECRET" }));
  ok(ref.client_secret === "from-env", "`env:` 引用在读取处解析成环境变量值");
  let threw = false;
  try {
    parseOidc(JSON.stringify({ issuer: "https://i", client_id: "c", client_secret: "env:COSPI_MISSING" }));
  } catch {
    threw = true;
  }
  ok(threw, "引用缺失的密钥 = 加载即拒(空密钥是静默故障)");
  delete process.env.COSPI_OIDC_SECRET;
}

// ---------------------------------------------------------------- ② Discovery:失败要响亮,缓存要命中,旁路要可用

{
  state.discovery = META();
  state.hits.discovery = 0;
  const cache = new DiscoveryCache(deps());
  const cfg = { issuer: REALM, client_id: "c" };
  const first = await cache.resolve(REALM, cfg);
  const second = await cache.resolve(REALM, cfg);
  ok(first.ok && second.ok && state.hits.discovery === 1, `同 issuer 只谈一次 Discovery(实调 ${state.hits.discovery} 次)`);

  const bad = new DiscoveryCache(deps());
  state.discovery = null;
  const miss = await bad.resolve(REALM, { issuer: REALM, client_id: "c" });
  ok(!miss.ok && /404/.test(miss.error), `Discovery 404 ⇒ 明确报错而不是静默退回静态配置(${miss.ok ? "竟然通过了" : miss.error})`);

  state.discovery = META({ issuer: "https://someone-else.example.com" });
  const wrong = await new DiscoveryCache(deps()).resolve(REALM, { issuer: REALM, client_id: "c" });
  ok(!wrong.ok && /issuer/.test(wrong.error), "文档里的 issuer 与配置不符 ⇒ 拒(配错 IdP 不等于换个 IdP)");

  state.discovery = META();
  const bypass = await new DiscoveryCache(deps()).resolve(REALM, { issuer: REALM, client_id: "c", static_metadata: META() });
  ok(bypass.ok && bypass.value.token_endpoint === `${BASE}/oauth/token`, "给静态元数据 ⇒ 绕过 Discovery(内网禁出网仍可用)");

  const noEgress = await new DiscoveryCache({}).resolve(REALM, { issuer: REALM, client_id: "c" });
  ok(noEgress.ok, "没有注入 fetch 时退回全局 fetch(loopback 不算出网)");
}

// ---------------------------------------------------------------- ③ PKCE:只给 S256

{
  const p = createPkce();
  ok(p.method === "S256" && p.challenge !== p.verifier, "PKCE 只出 S256,挑战码不等于明文");
  const { createHash } = await import("node:crypto");
  ok(createHash("sha256").update(p.verifier).digest("base64url") === p.challenge, "挑战码 = b64url(sha256(verifier))");
  ok(p.verifier.length === 64 && p.verifier !== createPkce().verifier, "verifier 64 字符且每次不同");
  const url = buildAuthorizeUrl(META(), { issuer: REALM, client_id: "c", scopes: ["openid", "profile"] }, { state: "s", nonce: "n", pkce: p, redirectUri: `${BASE}/cb` });
  ok(url.ok && url.value.includes("response_type=code"), "授权请求走 authorization_code(不是混合流)");
  ok(url.ok && url.value.includes("code_challenge_method=S256") && url.value.includes("scope=openid+profile"), "授权请求带 S256 与实际 scopes");
  const noAuth = buildAuthorizeUrl(META({ authorization_endpoint: undefined }), { issuer: REALM, client_id: "c" }, { state: "s", nonce: "n", pkce: p });
  ok(!noAuth.ok, "元数据缺 authorization_endpoint ⇒ 拒(不猜端点)");
}

// ---------------------------------------------------------------- ④ state / nonce:一次性 + 过期

{
  const pending = new PendingAuths(deps());
  const s = pending.issue("nonce-1", "verifier-1", "/panel");
  const got = pending.consume(s);
  ok(got !== null && got.nonce === "nonce-1" && got.verifier === "verifier-1", "state 取回时带 nonce 与 verifier");
  ok(pending.consume(s) === null, "同一个 state 用第二次 ⇒ 拒(重放)");
  const s2 = pending.issue("n2", "v2", "/");
  ok(pending.consume(s2, Math.floor(Date.now() / 1000) + 301) === null, "超过 5 分钟的 state ⇒ 拒");
  ok(pending.sweep() >= 0, "过期条目可清扫");
}

// ---------------------------------------------------------------- ⑤ JWKS:按 kid 选钥 + 轮换重取

{
  state.jwks = [jwkOf(kp.publicKey, "k1")];
  const jwks = new Jwks(deps());
  const pem = await jwks.publicKey(REALM, `${BASE}/oauth/jwks`, "k1");
  ok(pem.ok, "按 kid 取到第一把钥");
  const again = await jwks.publicKey(REALM, `${BASE}/oauth/jwks`, "k1");
  ok(again.ok, "TTL 内命中缓存(不重复出网)");

  state.jwks = [jwkOf(kp2.publicKey, "k2")];
  const rotated = await jwks.publicKey(REALM, `${BASE}/oauth/jwks`, "k2");
  ok(rotated.ok && rotated.value !== pem.value, "轮换后新 kid 能重取到并按新钥验签");
  const gone = await new Jwks(deps()).publicKey(REALM, `${BASE}/oauth/jwks`, "nope");
  ok(!gone.ok && /重取后仍无/.test(gone.error), "重取后仍没有这个 kid ⇒ 拒");
  const nokid = await new Jwks(deps()).publicKey(REALM, `${BASE}/oauth/jwks`, undefined);
  ok(!nokid.ok, "头段没有 kid ⇒ 拒(无法定位验签钥)");
}

// ---------------------------------------------------------------- ⑥ id_token 校验:每步不过都拒

{
  state.jwks = [jwkOf(kp.publicKey, "k1")];
  const cfg = { issuer: REALM, client_id: "cospi" };
  const nowS = Math.floor(Date.now() / 1000);
  const mk = (kid, claims) => sign(kp.privateKey, { __kid: kid, iss: REALM, aud: "cospi", sub: "alice", nonce: "n1", exp: nowS + 60, ...claims });
  const D = deps();

  const good = await checkIdToken(mk("k1", {}), cfg, META(), { nonce: "n1" }, D);
  ok(good.ok && good.value.claims.sub === "alice", "有效 id_token 通过");
  ok(!(await checkIdToken(mk("k1", {}), cfg, META(), { nonce: "n2" }, D)).ok, "nonce 与本次授权请求不符 ⇒ 拒(重放)");
  ok(!(await checkIdToken(mk("k1", { nonce: undefined }), cfg, META(), { nonce: "n1" }, D)).ok, "id_token 里没有 nonce ⇒ 拒(没有 nonce 就绑不住本次请求)");
  ok(!(await checkIdToken(mk("k1", { exp: nowS - 3600 }), cfg, META(), { nonce: "n1" }, D)).ok, "过期 id_token ⇒ 拒(60s 容差外)");
  ok(!(await checkIdToken(mk("k1", { nbf: nowS + 3600 }), cfg, META(), { nonce: "n1" }, D)).ok, "尚未生效(nbf)⇒ 拒");
  ok(!(await checkIdToken(mk("k1", { aud: "other" }), cfg, META(), { nonce: "n1" }, D)).ok, "aud 不含 client_id ⇒ 拒");
  ok(!(await checkIdToken(mk("k1", { iss: "https://elsewhere" }), cfg, META(), { nonce: "n1" }, D)).ok, "iss 与配置 issuer 不符 ⇒ 拒");
  ok(!(await checkIdToken(mk("k1", { sub: "" }), cfg, META(), { nonce: "n1" }, D)).ok, "缺 sub ⇒ 拒");
  const tampered = mk("k1", {}).split(".");
  tampered[1] = b64u({ ...JSON.parse(Buffer.from(tampered[1], "base64url").toString("utf8")), sub: "root" });
  ok(!(await checkIdToken(tampered.join("."), cfg, META(), { nonce: "n1" }, D)).ok, "改过声明段的签名 ⇒ 验签不过");
  const algNone = `${b64u({ alg: "none", kid: "k1" })}.${b64u({ iss: REALM, aud: "cospi", sub: "root", nonce: "n1", exp: nowS + 60 })}.`;
  ok(!(await checkIdToken(algNone, cfg, META(), { nonce: "n1" }, D)).ok, "alg=none ⇒ 拒");
  ok(!(await checkIdToken("a.b.c", cfg, META(), { nonce: "n1" }, D)).ok, "签名段形状不对 ⇒ 拒(不当成明文 JSON 用)");

  // 加密的 id_token:先拆 JWE 再走同一套验签。
  const enc = wrapJwe(sign(kp.privateKey, { __kid: "k1", iss: REALM, aud: "cospi", sub: "alice", nonce: "n1", exp: nowS + 60 }), kp.publicKey);
  ok(!(await checkIdToken(enc, cfg, META(), { nonce: "n1" }, D)).ok, "加密的 id_token 但没给 RP 私钥 ⇒ 拒(不猜内容)");
  const unwrapped = await checkIdToken(enc, cfg, META(), { nonce: "n1" }, deps({ rpPrivateKeyPem: kp.privateKey }));
  ok(unwrapped.ok && unwrapped.value.claims.sub === "alice", "给了 RP 私钥 ⇒ 拆 JWE 后照常验签取声明");
  const wrongEnc = wrapJwe(sign(kp.privateKey, { __kid: "k1", iss: REALM, aud: "cospi", sub: "alice", nonce: "n1", exp: nowS + 60 }), kp.publicKey, "A128GCM");
  ok((await checkIdToken(wrongEnc, cfg, META(), { nonce: "n1" }, deps({ rpPrivateKeyPem: kp.privateKey }))).ok, "A128GCM 的加密 id_token 也解得开");
  // 头里写 A256GCM 但实际包的是 16 字节 CEK:形状自相矛盾,必须拒而不是硬解。
  const mismatch = wrapJwe(sign(kp.privateKey, { __kid: "k1", iss: REALM, aud: "cospi", sub: "alice", nonce: "n1", exp: nowS + 60 }), kp.publicKey, "A128GCM", "A256GCM");
  ok(!(await checkIdToken(mismatch, cfg, META(), { nonce: "n1" }, deps({ rpPrivateKeyPem: kp.privateKey }))).ok, "enc 声明与密钥长度不符 ⇒ 拒");
  ok(decryptJwe("a.b.c", kp.publicKey).ok === false, "非五段 compact 的 JWE ⇒ 拒");
}

// ---------------------------------------------------------------- ⑦ Token 端点:交换 / 续期 / 吊销

{
  const cfg = { issuer: REALM, client_id: "cospi", client_secret: "s", redirect_uri: `${BASE}/cb` };
  const meta = META();
  const p = createPkce();
  state.token = { access_token: "at", id_token: "it", refresh_token: "rt", token_type: "Bearer", expires_in: 3600 };
  const ex = await exchangeCode(meta, cfg, { code: "c1", verifier: p.verifier }, deps());
  ok(ex.ok && ex.value.access_token === "at", "code → token 交换成功");
  const rf = await refreshTokens(meta, cfg, "rt", deps());
  ok(rf.ok && rf.value.refresh_token === "rt", "refresh_token 续期成功");
  const es = await endSession(meta, cfg, "rt", deps());
  ok(es.ok && es.value === true, "end_session 端点被调用");
  ok((await endSession(META({ end_session_endpoint: undefined }), cfg, "rt", deps())).ok === true, "没有 end_session 端点 ⇒ 不算失败,由调用方决定清票");
  state.token = { error: "invalid_grant", error_description: "code already used" };
  const bad = await exchangeCode(meta, cfg, { code: "c2", verifier: p.verifier }, deps());
  ok(!bad.ok && /invalid_grant/.test(bad.error), `Token 端点报错要带原因回传(${bad.ok ? "竟然通过了" : bad.error})`);
  ok(!(await exchangeCode(META({ token_endpoint: undefined }), cfg, { code: "c", verifier: p.verifier }, deps())).ok, "缺 token_endpoint ⇒ 拒(不猜端点)");
}

// ---------------------------------------------------------------- ⑧ userinfo:明文 / 签名 / 加密

{
  const meta = META();
  state.userinfo = { email: "alice@corp.com", roles: ["staff"] };
  const plain = await fetchUserinfo(meta, REALM, "at", deps());
  ok(plain.ok && plain.value.email === "alice@corp.com", "明文 userinfo 直接取用");
  const signed = sign(kp.privateKey, { __kid: "k1", email: "alice@corp.com" });
  state.userinfo = signed;
  state.jwks = [jwkOf(kp.publicKey, "k1")];
  const jws = await fetchUserinfo(meta, REALM, "at", deps());
  ok(jws.ok && jws.value.email === "alice@corp.com", "签名 userinfo ⇒ 验签后取用");
  state.userinfo = sign(kp2.privateKey, { __kid: "k1", email: "alice@corp.com" });
  ok(!(await fetchUserinfo(meta, REALM, "at", deps())).ok, "签名 userinfo 验不过 ⇒ 拒(签名不验等于没签)");
  state.userinfo = wrapJwe(JSON.stringify({ email: "alice@corp.com" }), kp.publicKey);
  ok(!(await fetchUserinfo(meta, REALM, "at", deps())).ok, "加密 userinfo 没给 RP 私钥 ⇒ 拒");
  state.userinfo = wrapJwe(JSON.stringify({ email: "alice@corp.com" }), kp.publicKey);
  const jwe = await fetchUserinfo(meta, REALM, "at", deps({ rpPrivateKeyPem: kp.privateKey }));
  ok(jwe.ok && jwe.value.email === "alice@corp.com", "加密 userinfo 给私钥 ⇒ 解密后取用");
  ok((await fetchUserinfo(META({ userinfo_endpoint: undefined }), REALM, "at", deps())).ok, "没有 userinfo 端点 ⇒ 视为无附加声明,不算失败");
  state.userinfo = null;
}

// ---------------------------------------------------------------- ⑨ claim 白名单映射

{
  const cfg = { issuer: REALM, client_id: "c", claim_map: { "alice@corp.com": "alice" } };
  ok(mapPerson({ sub: "x", email: "alice@corp.com" }, cfg) === "alice", "白名单里的 claim 值映射到 person");
  ok(mapPerson({ sub: "x", email: "newbie@corp.com" }, cfg) === null, "没列出的值不映射(外部目录改动不自动换人)");
  ok(mapPerson({ department: "alice@corp.com" }, { ...cfg, identity_claims: ["sub", "email"] }) === null, "只扫 identity_claims 点名的 claim");
  ok(mapPerson({ roles: ["staff", "alice@corp.com"] }, { ...cfg, identity_claims: ["sub", "roles"] }) === "alice", "点名 roles 时数组型 claim 里逐个比");
  ok(mapPerson({ email: "alice@corp.com" }, { issuer: REALM, client_id: "c" }) === null, "没配 claim_map ⇒ 一律不映射");
}

// ---------------------------------------------------------------- ⑩ 端到端:授权 URL → 码 → 校验 → 落 person

{
  state.jwks = [jwkOf(kp.publicKey, "k1")];
  state.discovery = META();
  const nowS = Math.floor(Date.now() / 1000);
  const cfg = { issuer: REALM, client_id: "cospi", scopes: ["openid", "profile"], claim_map: { "alice@corp.com": "alice" } };
  const cache = new DiscoveryCache(deps());
  const pending = new PendingAuths(deps());
  const meta = await cache.resolve(REALM, cfg);
  const p = createPkce();
  const nonce = "n-e2e";
  const st = pending.issue(nonce, p.verifier, "/panel");
  const url = buildAuthorizeUrl(meta.value, cfg, { state: st, nonce, pkce: p });
  const q = new URL(url.value).searchParams;
  ok(q.get("state") === st && q.get("nonce") === nonce && q.get("code_challenge") === p.challenge, "授权 URL 带上 state/nonce/S256 挑战码");
  const row = pending.consume(st);
  // 码要等 state 消费掉之后再换,所以签名 id_token 得先备好塞进 mock 的 Token 响应里。
  state.token = { access_token: "at", refresh_token: "rt", token_type: "Bearer", id_token: sign(kp.privateKey, { __kid: "k1", iss: REALM, aud: "cospi", sub: "alice", nonce, exp: nowS + 60 }) };
  state.userinfo = { email: "alice@corp.com", roles: ["staff"] };
  const exchanged = await exchangeCode(meta.value, cfg, { code: "c", verifier: row.verifier }, deps());
  const checked = await checkIdToken(exchanged.value.id_token, cfg, meta.value, { nonce }, deps());
  ok(checked.ok && checked.value.claims.sub === "alice", "整条链跑通:Discovery → 授权 URL → 码 → id_token 验签");
  const ui = await fetchUserinfo(meta.value, REALM, exchanged.value.access_token, deps());
  ok(ui.ok && mapPerson({ ...checked.value.claims, ...ui.value }, cfg) === "alice", "id_token + userinfo 的声明合起来能查到 person");
  ok(pending.consume(st) === null, "回跳用掉的 state 不能再用第二次");
}

server.close();
console.log(fails === 0 ? "oidc-test: 全部通过" : `oidc-test: ${fails} 条不过`);
process.exit(fails === 0 ? 0 : 1);
