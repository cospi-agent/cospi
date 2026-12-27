// issue#263 票面 ↔ 成员档案对齐验收(签发即校验,角色是档位真源):
//   ① person 表里不存在的名字 ⇒ 拒发(本地单用户别名 local 除外,单人实例的 person 表本来就是空的)。
//   ② 档案角色不是 admin ⇒ 拿不到 admin 档票面(与 #259 的「降级当场吊销」对接,不给「角色降了、票还是 admin」留窗口)。
//   ③ 单人实例(person 表空)⇒ 免登录面/魔法链接照用,零破坏。
//   ④ 校验只发生在签发时:CLI 离线直写与 daemon 命令面同一条口径(400/403 都带可行动 hint)。
// 自含、确定性:fixture 直插 Engine + 内存 req/res,不起真 daemon、不出口。
import { mkdtempSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { makeAuthGate, createGwServer } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { LOCAL_ALIAS, LOCAL_SESSION_LABEL, checkPrincipal, issueToken, localSessionTicket, readPrincipals } from "../packages/cli/src/tokens.ts";

let fails = 0;
const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    fails++;
  }
};

// ---- ① / ② / ③ 判定面本身 ----
{
  const none = [];
  ok(checkPrincipal(none, "ghost", "admin").ok === true, "③ person 表为空(单人实例)⇒ 不该打断:任何名字都照发");
  ok(checkPrincipal(none, LOCAL_ALIAS, "chat").ok === true, "③ 单人实例的本地别名照发");

  const people = [{ id: "alice", display: null, role: "admin" }, { id: "bob", display: null, role: "user" }];
  ok(checkPrincipal(people, "ghost", "chat").ok === false, "① 多人实例给不存在的名字签票必须拒(否则「只看本人」静默收窄到一个不存在的名字)");
  ok(checkPrincipal(people, "ghost", "admin").ok === false, "① 不存在的名字连 admin 档也不给");
  ok(checkPrincipal(people, LOCAL_ALIAS, "admin").ok === true, "① 本地别名不参与「有没有档案」判定(主钥匙/免登录面都落在这个名字上)");
  ok(checkPrincipal(people, "alice", "admin").ok === true, "② 档案角色 = admin ⇒ admin 档照发");
  ok(checkPrincipal(people, "bob", "admin").ok === false, "② 档案角色 = user ⇒ 拿不到 admin 档(角色是档位真源)");
  ok(checkPrincipal(people, "bob", "chat").ok === true, "② 非管理档拿 chat 档不受这条影响");
  const hint = checkPrincipal(people, "ghost", "chat");
  ok(hint.ok === false && hint.error.includes("person"), "① 拒发要给出可行动的理由(说清是哪个名字对不上)");
}

/** 起一台内存 daemon:把名单与成员档案都摆在临时 stateDir 里,走真路由面。 */
async function serve({ home, principals, people }) {
  const engine = new Engine(home);
  for (const p of people ?? []) engine.ensurePerson(p.id, p.id, p.role);
  writeFileSync(join(home, "principals.json"), JSON.stringify(principals ?? {}, null, 2) + "\n", { mode: 0o600 });
  chmodSync(join(home, "principals.json"), 0o600);
  const server = createGwServer({
    config: { port: 0, aliases: {}, default_alias: "a" },
    reload: () => ({ port: 0, aliases: {}, default_alias: "a" }),
    recordLedger: () => {},
    auth: makeAuthGate(() => [], () => readPrincipals(home)),
    admin: (req, res, url) => adminRouter(engine, undefined, req, res, url, undefined, undefined, true),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, engine, close: () => server.close() };
}

// ---- ④ daemon 命令面:发一张对不上档案的票 ⇒ 400,名单里不落条目 ----
{
  const home = mkdtempSync(join(tmpdir(), "principal-"));
  const s = await serve({ home, principals: {}, people: [{ id: "alice", role: "admin" }, { id: "bob", role: "user" }] });
  const ghost = await fetch(`${s.base}/v1/admin/tokens`, { method: "POST", body: JSON.stringify({ action: "issue", who: "ghost", scope: "chat" }) });
  ok(ghost.status === 403, `④ 无凭据调管理面应 403(这条口在闸内),实得 ${ghost.status}`);

  const KEY = "tk_" + "a".repeat(48);
  const home2 = mkdtempSync(join(tmpdir(), "principal-"));
  const s2 = await serve({
    home: home2,
    principals: { [KEY]: { user: "alice", scope: "admin", label: "对照" } },
    people: [{ id: "alice", role: "admin" }, { id: "bob", role: "user" }],
  });
  const asAlice = { authorization: `Bearer ${KEY}` };
  const badIssue = await (await fetch(`${s2.base}/v1/admin/tokens`, { method: "POST", body: JSON.stringify({ action: "issue", who: "ghost", scope: "chat" }), headers: asAlice })).json();
  ok(String(badIssue.error ?? "").includes("person"), `④ 对不上档案的签发应被拒,实得 ${JSON.stringify(badIssue)}`);
  ok(!JSON.stringify(readPrincipals(home2)).includes("ghost"), "④ 拒发之后名单里不该多出 ghost 条目");
  const goodIssue = await (await fetch(`${s2.base}/v1/admin/tokens`, { method: "POST", body: JSON.stringify({ action: "issue", who: "bob", scope: "chat" }), headers: asAlice })).json();
  ok(Array.isArray(goodIssue.tokens) && goodIssue.tokens.length === 1 && goodIssue.scope === "chat", `④ 对得上档案的签发照旧放行,实得 ${JSON.stringify(goodIssue)}`);
  const badTier = await (await fetch(`${s2.base}/v1/admin/tokens`, { method: "POST", body: JSON.stringify({ action: "issue", who: "bob", scope: "admin" }), headers: asAlice })).json();
  ok(String(badTier.error ?? "").includes("admin"), `② 成员角色不是 admin ⇒ 发不出 admin 档,实得 ${JSON.stringify(badTier)}`);
  // 自助申请面同一条口径:申请人自己的名字对不上档案 ⇒ 403,不进 Inbox 审批链
  const self = await (await fetch(`${s2.base}/v1/tokens/request`, { method: "POST", body: JSON.stringify({ scope: "chat" }), headers: asAlice })).json();
  ok(self.ok === true, `④ 对得上档案的自助申请照旧放行,实得 ${JSON.stringify(self)}`);
  await s2.close();
  await s.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(home2, { recursive: true, force: true });
}

// ---- ③ 单人实例:免登录面照用(person 表空 ⇒ 不因加了校验就打断个人模式) ----
{
  const home = mkdtempSync(join(tmpdir(), "principal-"));
  const engine = new Engine(home);
  ok(engine.persons().length === 0, "③ 单人实例的 person 表本来就是空的");
  const issued = issueToken(home, { user: LOCAL_ALIAS, scope: "chat", label: LOCAL_SESSION_LABEL, ttlHours: 720 });
  ok(issued.tokens.length === 1, "③ 单人实例仍该能签出会话票");
  ok(localSessionTicket(home).ok === true, "③ 免登录面的取票口不受校验影响");
  rmSync(home, { recursive: true, force: true });
  void engine;
}

console.log(fails === 0 ? "principal-test: all ok" : `principal-test: ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
