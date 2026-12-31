// M14 身份基座验收:L1 verifyJwt 全分支;L2 认领码生命周期/解绑留痕/fail-closed/OAuth→person 闸/票面 consumer。CI 常跑。
import { createServer } from "node:http";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openEngine } from "../packages/core/src/local.ts";
import { principalOf } from "../packages/core/src/principal.ts";
import { verifyJwt, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { issueToken, readPrincipals, revokeScopeForUser } from "../packages/cli/src/tokens.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

// ---- L1:verifyJwt ----
const SEC = "test-secret";
const mk = (header, claims, sigData) => `${b64u(header)}.${b64u(claims)}.${sigData}`;
const hs = (data) => createHmac("sha256", SEC).update(data).digest("base64url");
const good = (claims) => {
  const t = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u(claims)}`;
  return `${t}.${hs(t)}`;
};
const live = Math.floor(Date.now() / 1000);
ok(verifyJwt(good({ sub: "alice", exp: live + 60 }), { secret: SEC })?.sub === "alice", "HS256 有效票通过");
ok(verifyJwt(good({ sub: "alice", exp: live + 60 }), { secret: "other" }) === null, "错密钥拒");
ok(verifyJwt(good({ sub: "alice", exp: live - 120 }), { secret: SEC }) === null, "过期拒(60s 容差外)");
ok(verifyJwt(mk({ alg: "none" }, { sub: "evil" }, ""), { secret: SEC }) === null, "alg=none 拒");
ok(verifyJwt(good({ exp: live + 60 }), { secret: SEC }) === null, "无 sub 拒");
ok(verifyJwt(good({ sub: "a", iss: "x", exp: live + 60 }), { secret: SEC, issuer: "y" }) === null, "iss 不符拒");
const tampered = good({ sub: "alice", exp: live + 60 }).split(".");
ok(verifyJwt(`${tampered[0]}.${Buffer.from(JSON.stringify({ sub: "admin", exp: live + 60 })).toString("base64url")}.${tampered[2]}`, { secret: SEC }) === null, "改 payload 不改签拒");
{
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const data = `${b64u({ alg: "RS256" })}.${b64u({ sub: "bob", exp: live + 60 })}`;
  const sig = createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url");
  ok(verifyJwt(`${data}.${sig}`, { public_key_pem: pem })?.sub === "bob", "RS256 公钥验签通过");
  ok(verifyJwt(`${data}.${sig}`, { secret: SEC }) === null, "RS256 票无密钥配置拒(不回落 HS)");
}

// ---- L2:engine 身份表 + 认领码 ----
const state = mkdtempSync(join(tmpdir(), "identity-"));
const engine = openEngine(state);
ok(engine.identityNote("qq", "openid-1", "c2c") === true && engine.identityNote("qq", "openid-1") === false, "identityNote 幂等登记");
ok(engine.pendingIdentities().some((p) => p.provider === "qq" && p.external_id === "openid-1"), "未映射入 pending");
ok(engine.resolvePerson("qq", "openid-1") === null && engine.resolvePerson("qq", "nope") === null, "未映射解析=null(fail-closed)");
const { code } = engine.claimIssue("qq", "openid-1");
ok(!engine.claimBind(code, "Bad ID!").ok, "person id 白名单拦『Bad ID!』");
ok(engine.claimBind(code, "alice").ok, "认领绑定成功(person 自动建)");
ok(engine.resolvePerson("qq", "openid-1") === "alice", "认领后解析=person");
ok(!engine.claimBind(code, "bob").ok, "同码二用拒(一次性)");
ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='identity.claim'").get().n === 1, "identity.claim 留痕");
const c2 = engine.claimIssue("qq", "openid-1");
const c3 = engine.claimIssue("qq", "openid-1");
ok(!engine.claimBind(c2.code, "carol").ok, "重发即废旧码");
engine.db.$client.prepare("UPDATE claim_code SET expires_ts='2020-01-01T00:00:00.000Z' WHERE code=?").run(c3.code);
ok(!engine.claimBind(c3.code, "carol").ok, "过期码拒");
ok(engine.revokeIdentity("qq", "openid-1").ok && engine.resolvePerson("qq", "openid-1") === null, "解绑后解析=null");
ok(!engine.revokeIdentity("qq", "openid-1").ok, "本就未绑定,再解绑拒");
ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM identity WHERE provider='qq' AND external_id='openid-1' AND revoked_ts IS NOT NULL").get().n === 1, "解绑不删行(revoked_ts 留痕)");
const t = engine.submit({ text: "身份票测试", trigger: "@local/webapp/alice", consumer: "alice" });
ok(engine.getTicket(t.ticketId).consumer === "alice", "票面 consumer 持久化");

// ---- L2:oauth 子 → person 闸(HS256 JWT 进 makeAuthGate) ----
const gate = makeAuthGate(() => [], () => ({}), {
  config: () => ({ secret: SEC }),
  identityOf: (sub, auto) => engine.oauthPerson(sub, auto),
});
// issue#74:AuthGate 改 Web Request/Response 形——测试侧薄适配(Node req → Request,Response 回写)。
const app = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    });
    const challenge = await gate.check(request, url);
    if (challenge) {
      res.writeHead(challenge.status, { "content-type": "application/json" });
      res.end(Buffer.from(await challenge.arrayBuffer()));
      return;
    }
    const p = principalOf(request);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ user: p?.user, scope: p?.scope }));
  })();
});
await new Promise((r) => app.listen(0, "127.0.0.1", r));
const call = async (bearer) => {
  const r = await fetch(`http://127.0.0.1:${app.address().port}/v1/whoami`, { headers: { authorization: `Bearer ${bearer}` } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
ok((await call(mk({ alg: "HS256" }, { sub: "whoever", exp: live + 60 }, "BADSIGBADSIG"))).status === 401, "签名不符的 JWT=401(不走票面兜底)");
const jw = good({ sub: "oauth-sub-7", exp: live + 60 });
const unmapped = await call(jw);
ok(unmapped.status === 200 && unmapped.body.user === "oauth:oauth-sub-7" && unmapped.body.scope === "chat", "已验签未认人→降权身份可对话");
const jw2 = good({ sub: "oauth-sub-8", exp: live + 60 });
const auto = engine.oauthPerson("oauth-sub-8", true);
const mapped = await call(jw2);
ok(auto !== null && mapped.body.user === auto.user && mapped.body.scope === "chat", "auto-project person 后同 sub 直登 person");
ok(engine.resolvePerson("oauth", "oauth-sub-8") === auto?.user && engine.persons().some((p) => p.id === auto?.user), "auto-project 落 identity+person");
engine.db.$client.prepare("UPDATE person SET role='admin' WHERE id=?").run("alice");
const jw3 = good({ sub: "boss", exp: live + 60 });
engine.claimBind(engine.claimIssue("oauth", "boss").code, "alice");
const adm = await call(jw3);
ok(adm.body.user === "alice" && adm.body.scope === "admin", "person role=admin→scope admin");
ok((await call("a.b.c")).status === 401, "伪三段串验不过=401");

app.close();

// ---- L3:成员角色是单一真源(#259) ----
{
  // 建人:重名不静默(幂等,但要把「已有档案」说出去);角色词表外的值不进档案。
  engine.ensurePerson("dave", "Dave", "admin");
  ok(engine.ensurePerson("dave").existed === true, "重名建人=幂等,但会把「已有档案」说出去");
  ok(engine.persons().filter((p) => p.id === "dave").length === 1, "重名建人不产生第二份档案");
  ok(!engine.ensurePerson("erin", "Erin", "root").ok, "角色词表外(admin|user 之外)拒建");
  ok(!engine.setPersonRole("dave", "root").ok && !engine.setPersonRole("nobody", "user").ok, "改角色:词表外 / 查无此人都不静默改");

  // 降级不留窗口:改完角色当场把该人 admin 档票面清干净,闸立刻不认。
  const gate2 = makeAuthGate(() => [], () => readPrincipals(state), { config: () => undefined, identityOf: () => null });
  const asReq = (bearer) => new Request("http://x/v1/whoami", { headers: { authorization: `Bearer ${bearer}` } });
  const issued = issueToken(state, { user: "dave", scope: "admin", label: "259 台架" });
  // check() 回 null = 放行(带不带身份看 principalOf),回 Response = 直接拒。
  const before = asReq(issued.tokens[0]);
  ok((await gate2.check(before, new URL("http://x/v1/whoami"))) === null && principalOf(before)?.scope === "admin", "对照:降档前这张票既通、又带 admin 档");
  const demoted = engine.setPersonRole("dave", "user", "root");
  const dropped = revokeScopeForUser(state, "dave", "admin");
  ok(demoted.ok && demoted.from === "admin", "改角色答得出改前档位");
  ok(dropped.revoked.length === 1 && Object.keys(readPrincipals(state)).length === 0, `按人按档吊销一次清干净,不留「角色降了、票还是 admin」的窗口(掉了 ${dropped.revoked.length} 把)`);
  // 吊完不等于「等票面自然过期」:这张票当场不再带任何身份,管理面从此按「无身份」判(fail-closed)。
  const after = asReq(issued.token);
  ok((await gate2.check(after, new URL("http://x/v1/whoami"))) === null && principalOf(after) === undefined, "吊完当场这张票不再带身份(管理面从此 403)");
  ok(dropped.revoked.every((m) => !m.includes(issued.token)), "审计与回执里只落脱敏票面");
  ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='person.role_changed'").get().n === 1, "person.role_changed 留痕(查得到谁降的、什么时候)");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
if (fails) { console.log(`\n${fails} FAILURES`); process.exit(1); }
console.log("\nidentity-test: all green");
