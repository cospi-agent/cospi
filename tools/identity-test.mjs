// M14 身份基座验收:L1 verifyJwt 全分支;L2 认领码生命周期/解绑留痕/fail-closed/OAuth→person 闸/票面 person。CI 常跑。
import { createServer } from "node:http";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openEngine } from "../packages/core/src/local.ts";
import { principalOf } from "../packages/core/src/principal.ts";
import { verifyJwt, makeAuthGate } from "../packages/modelgw/src/index.ts";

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
const t = engine.submit({ text: "身份票测试", user: "alice@webapp", person: "alice" });
ok(engine.getTicket(t.ticketId).person === "alice", "票面 person 持久化");

// ---- L2:oauth 子 → person 闸(HS256 JWT 进 makeAuthGate) ----
const gate = makeAuthGate(undefined, () => ({}), {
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
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
if (fails) { console.log(`\n${fails} FAILURES`); process.exit(1); }
console.log("\nidentity-test: all green");
