// issue#161 验收:本地 passkey(WebAuthn)登录(/v1/auth/passkey/* + /v1/admin/passkeys)。
//   ① 注册面 admin/legacy 门:匿名 401、非 admin 403、伪造 Origin 403;options 的 rp.id=localhost、expectedOrigin=http://localhost:<port>;
//   ② challenge 一次性:同一响应重放 → 401;伪造 origin 的 clientDataJSON → 401;真实校验器接线(坏响应 → 401);
//   ③ 登录:匿名豁免 options/verify → 发同形票 + HttpOnly cookie;counter 回退 → 401;吊销后 → 401;
//   ④ 全局 CSRF/Origin 防线:带跨源 Origin 的写请求 → 403(本机同源正常)。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { handlePasskey } from "../packages/cli/src/passkey.ts";
import { readPrincipals } from "../packages/cli/src/tokens.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};
const sandbox = mkdtempSync(join(tmpdir(), "passkey-test-"));
const stateDir = join(sandbox, "state");
mkdirSync(stateDir, { recursive: true });
writeFileSync(join(stateDir, "principals.json"), JSON.stringify({ "chat-tok": { user: "alice", scope: "chat" }, "bob-tok": { user: "bob", scope: "panel" } }));
const engine = openEngine(stateDir);
const principals = () => readPrincipals(stateDir);

// 测试缝:假校验器(真校验器另测:C① realVerify 服务器)。
let capturedReg = null;
let nextCounter = 1;
const verifyRegistration = async (opts) => {
  capturedReg = opts;
  return { verified: true, registrationInfo: { credential: { id: "pk-cred-1", publicKey: new Uint8Array([1, 2, 3, 4]), counter: 0, transports: ["internal"] } } };
};
const verifyAuthentication = async (opts) => {
  return { verified: true, authenticationInfo: { credentialID: opts.credential.id, newCounter: nextCounter, userVerified: true } };
};

const deps = { engine, port: 0, verifyRegistration, verifyAuthentication };
const cfg = { port: 0, default_alias: "chat", aliases: {} };
const srv = createGwServer({
  config: cfg,
  reload: () => cfg,
  recordLedger: () => {},
  auth: makeAuthGate("root-tok", principals),
  admin: async (req, res, url) => handlePasskey(req, res, url, deps),
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
deps.port = port;
const origin = `http://localhost:${port}`;
const base = origin;

const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
const clientData = (challenge, o = origin, type = "webauthn.create") => b64(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));
const responseOf = (id, challenge, o = origin, type = "webauthn.create") => ({
  id,
  rawId: id,
  type: "public-key",
  response: { clientDataJSON: clientData(challenge, o, type), authenticatorData: "AA", signature: "AA", userHandle: null },
  clientExtensionResults: {},
});
const call = async (path, { method = "POST", token, body, origin: o = origin } = {}) => {
  const headers = { "content-type": "application/json", ...(o ? { origin: o } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const r = await fetch(base + path, { method, headers, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 留给断言看 text */
  }
  return { status: r.status, text, json, cookie: r.headers.get("set-cookie") ?? "" };
};

// ① 注册面 admin 门 + 伪造 Origin + options 形状
{
  let r = await call("/v1/auth/passkey/register/options", { body: { person: "bob" } });
  ok(r.status === 401, `匿名注册 options → 401(got ${r.status})`);
  r = await call("/v1/auth/passkey/register/options", { token: "chat-tok", body: { person: "bob" } });
  ok(r.status === 403, `非 admin 替他人注册 → 403(got ${r.status})`);
  r = await call("/v1/auth/passkey/register/options", { token: "root-tok", body: { person: "bob" }, origin: "http://evil.example" });
  ok(r.status === 403, `伪造 Origin → 403(got ${r.status})`);
  r = await call("/v1/auth/passkey/register/options", { token: "root-tok", body: { person: "bob" } });
  ok(r.status === 200 && typeof r.json?.challenge === "string" && r.json.challenge.length > 8, "admin 拿注册 options(含 challenge)");
  ok(r.json?.rp?.id === "localhost", `RP ID = localhost(got ${r.json?.rp?.id})`);
}

// ② 注册 verify:expectedOrigin/RP 绑定 + 一次性 challenge + 伪 origin clientDataJSON
{
  const opt = await call("/v1/auth/passkey/register/options", { token: "root-tok", body: { person: "bob" } });
  const challenge = opt.json.challenge;
  let r = await call("/v1/auth/passkey/register/verify", { token: "root-tok", body: { person: "bob", response: responseOf("pk-cred-1", challenge, "http://evil.example") } });
  ok(r.status === 401, `clientDataJSON 伪 origin → 401(got ${r.status})`);
  const opt2 = await call("/v1/auth/passkey/register/options", { token: "root-tok", body: { person: "bob" } });
  r = await call("/v1/auth/passkey/register/verify", { token: "root-tok", body: { person: "bob", response: responseOf("pk-cred-1", opt2.json.challenge) } });
  ok(r.status === 200 && r.json?.ok === true && r.json.person === "bob", "admin 注册 verify 成功");
  ok(capturedReg?.expectedOrigin === origin && capturedReg?.expectedRPID === "localhost", `校验器收到 expectedOrigin=${origin} / expectedRPID=localhost`);
  const again = await call("/v1/auth/passkey/register/verify", { token: "root-tok", body: { person: "bob", response: responseOf("pk-cred-1", opt2.json.challenge) } });
  ok(again.status === 401, "challenge 重放 → 401(一次性)");
  r = await call("/v1/admin/passkeys", { token: "root-tok", method: "GET" });
  ok(r.status === 200 && r.json?.passkeys?.some((x) => x.credential_id === "pk-cred-1" && x.person === "bob" && x.revoked_ts === null), "凭据落库(person=bob,未吊销)");
  ok(r.json?.passkeys?.[0] && !("public_key" in r.json.passkeys[0]), "清单不回公钥字段");
}

// ③ 登录:匿名 options/verify → 发票 + cookie;counter 回退/吊销
{
  let r = await call("/v1/auth/passkey/login/options", { body: {} });
  ok(r.status === 200 && typeof r.json?.challenge === "string", "匿名拿登录 options(豁免)");
  r = await call("/v1/auth/passkey/login/verify", { body: { response: responseOf("pk-cred-1", r.json.challenge, origin, "webauthn.get") } });
  ok(r.status === 200 && r.json?.ok === true && r.json.user === "bob" && r.json.scope === "chat", "登录成功:发 chat 票(user=bob)");
  ok(/set-cookie:\s*|cospi_token=/.test(r.cookie) || /cospi_token=/.test(r.cookie), "HttpOnly cookie 下发");
  ok(/HttpOnly/i.test(r.cookie) && /SameSite=Strict/i.test(r.cookie), "cookie 带 HttpOnly + SameSite=Strict");
  const tokens = readPrincipals(stateDir);
  ok(Object.entries(tokens).some(([t, d]) => d.user === "bob" && d.scope === "chat" && /cospi_token=/.test(r.cookie) && r.cookie.includes(encodeURIComponent(t))), "票写进 principals.json(与 /v1/auth/claim 同形)");

  // counter 回退:nextCounter 仍是 1(已存 1)→ 401;抬到 2 → 过
  const o1 = await call("/v1/auth/passkey/login/options", { body: { person: "bob" } });
  ok(o1.json?.allowCredentials?.some((c) => c.id === "pk-cred-1"), "person 过滤后 allowCredentials 含凭据");
  const rb = await call("/v1/auth/passkey/login/verify", { body: { response: responseOf("pk-cred-1", o1.json.challenge, origin, "webauthn.get") } });
  ok(rb.status === 401 && String(rb.json?.error ?? "").includes("counter"), `counter 回退 → 401(got ${rb.status})`);
  nextCounter = 2;
  const o2 = await call("/v1/auth/passkey/login/options", { body: { person: "bob" } });
  const okLogin = await call("/v1/auth/passkey/login/verify", { body: { response: responseOf("pk-cred-1", o2.json.challenge, origin, "webauthn.get") } });
  ok(okLogin.status === 200, "counter 前进 → 登录成功");

  // 吊销后登录拒
  r = await call("/v1/admin/passkeys?id=pk-cred-1", { token: "root-tok", method: "DELETE" });
  ok(r.status === 200 && r.json?.ok === true, "admin 吊销凭据");
  const o3 = await call("/v1/auth/passkey/login/options", { body: { person: "bob" } });
  ok(o3.status === 401, "吊销后该 person 无可用 passkey(options → 401)");
  const o4 = await call("/v1/auth/passkey/login/options", { body: {} });
  const rv = await call("/v1/auth/passkey/login/verify", { body: { response: responseOf("pk-cred-1", o4.json.challenge, origin, "webauthn.get") } });
  ok(rv.status === 401, "吊销后 verify → 401");
}

// ④ 全局 CSRF/Origin 防线 + 真校验器接线(坏响应 → 401)
{
  let r = await call("/v1/auth", { body: { token: "root-tok" }, origin: "http://evil.example" });
  ok(r.status === 403, `跨源写 POST /v1/auth → 403(got ${r.status})`);
  r = await call("/v1/auth", { body: { token: "root-tok" } });
  ok(r.status === 200 && /cospi_token=/.test(r.cookie), "同源 POST /v1/auth 正常换 cookie");

  // 真校验器服务器(不注入假校验器):伪造但形制合法的 response → 401
  const depsReal = { engine, port: 0 };
  const srv2 = createGwServer({
    config: cfg,
    reload: () => cfg,
    recordLedger: () => {},
    auth: makeAuthGate("root-tok", principals),
    admin: async (req, res, url) => handlePasskey(req, res, url, depsReal),
  });
  await new Promise((r2) => srv2.listen(0, "127.0.0.1", r2));
  depsReal.port = srv2.address().port;
  const origin2 = `http://localhost:${depsReal.port}`;
  const opt = await fetch(origin2 + "/v1/auth/passkey/register/options", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer root-tok" },
    body: JSON.stringify({ person: "carol" }),
  }).then((x) => x.json());
  const fakeResp = responseOf("pk-real-fake", opt.challenge, origin2);
  const verified = await fetch(origin2 + "/v1/auth/passkey/register/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer root-tok" },
    body: JSON.stringify({ person: "carol", response: fakeResp }),
  });
  ok(verified.status === 401, `真校验器拒伪造 attestation → 401(got ${verified.status})`);
  srv2.close();
}

srv.close();
engine.db.$client.close();
rmSync(sandbox, { recursive: true, force: true });
if (failures > 0) {
  console.error(`passkey-test: FAIL(${failures} 项)`);
  process.exit(1);
}
console.log("passkey-test: OK");
