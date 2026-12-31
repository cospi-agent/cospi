// issue#119 token 自助申请验收(自含、确定性、用完即清):
//   ① 自助链:面板申请→拿 scoped 票→最小开放集 API 成功(逐 scope 一例:admin/chat/panel/worker 各代表面);
//   ② 越权申请:档位高于自身→403(fail-closed)+留痕;降权/平权放行(单调降权矩阵断言);
//   ③ TTL 三态:期内正常 / 过期票 401(真故障用例) / owner 撤销即 401;
//   ④ 需批模式:申请进 Inbox 审批链(role=approval 卡)→批准=发放(仅一次回全票)/拒绝=rejected;
//   ⑤ 事件与策略:token.requested/token.issued 全留痕;策略=config/token-policy.json(坏文件 fail-closed);
//      缺省:admin=自助即发,受邀者=需批;名单里只剩申请人自己时恒 self(没人可批 ⇒ 不造空转票,#247)。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { canRequestScope, requestMode, tokenPolicy, readPrincipals, revokeToken, maskToken } from "../packages/cli/src/tokens.ts";

const state = mkdtempSync(join(tmpdir(), "cospi-token-self-"));
const engine = new Engine(state);
mkdirSync(join(state, "config"), { recursive: true });
// ⑤ 策略面:坏文件 fail-closed
{
  writeFileSync(join(state, "config", "token-policy.json"), "{ broken");
  assert.throws(() => tokenPolicy(state), /token-policy\.json 非法/, "坏策略文件 fail-closed");
  rmSync(join(state, "config", "token-policy.json"), { force: true }); // 复位:缺省策略面
}
// ② 单调降权矩阵(单元断言)
{
  assert.equal(canRequestScope("admin", "admin"), true, "admin 可申 admin");
  assert.equal(canRequestScope("chat", "admin"), false, "chat 不得申 admin(越权)");
  assert.equal(canRequestScope("chat", "panel"), true, "chat 可降权申 panel");
  assert.equal(canRequestScope("panel", "chat"), false, "panel 不得升权申 chat");
  assert.equal(canRequestScope("worker", "worker"), true, "worker 平权自申(经 admin 面代)");
}
// ⑤ 缺省模式:admin=自助即发,受邀者=需批
{
  assert.equal(requestMode(state, "root", "admin"), "self", "缺省 admin=自助即发");
  assert.equal(requestMode(state, "bob", "chat"), "approval", "缺省受邀者=需批");
  writeFileSync(join(state, "config", "token-policy.json"), JSON.stringify({ default: "self", users: { bob: "approval" } }));
  assert.equal(requestMode(state, "carol", "chat"), "self", "全局 default 可配");
  assert.equal(requestMode(state, "bob", "chat"), "approval", "用户级覆盖");
}

// ⑤ 单人实例(#247):名单里只有申请人自己 ⇒ 没有第二个角色可批,不该造「自己批自己」的空转票
{
  const solo = mkdtempSync(join(tmpdir(), "cospi-token-solo-"));
  mkdirSync(join(solo, "config"), { recursive: true });
  assert.equal(requestMode(solo, "alice", "chat"), "approval", "空名单 + chat 档调用者 ⇒ 照旧要批(缺省未被单人规则吃掉)");
  writeFileSync(join(solo, "principals.json"), JSON.stringify({ "t-solo": { user: "wuyiwei", scope: "chat" } }));
  assert.equal(requestMode(solo, "wuyiwei", "chat"), "self", "名单只有本人 ⇒ self(没有第二个角色可批)");
  writeFileSync(join(solo, "principals.json"), JSON.stringify({ a: { user: "wuyiwei", scope: "chat" }, b: { user: "bob", scope: "chat" } }));
  assert.equal(requestMode(solo, "wuyiwei", "chat"), "approval", "名单里还有别人 ⇒ 照旧要批(多人语义不变)");
  writeFileSync(join(solo, "config", "token-policy.json"), JSON.stringify({ default: "approval" }));
  assert.equal(requestMode(solo, "wuyiwei", "chat"), "approval", "显式配了策略 ⇒ 照配置走");
  rmSync(solo, { recursive: true, force: true });
}

// 票面(测试自备三档调用者;文件即状态,路由 issueToken 同一份)
writeFileSync(join(state, "principals.json"), JSON.stringify({
  "caller-admin": { user: "root", scope: "admin" },
  "caller-chat": { user: "alice", scope: "chat" },
  "caller-panel": { user: "eve", scope: "panel" },
}, null, 2));

const auth = makeAuthGate(() => [], () => readPrincipals(state));
const s = createGwServer({
  config: { aliases: {} },
  reload: () => ({ aliases: {} }),
  recordLedger: () => {},
  auth,
  admin: (req, res, url) => adminRouter(engine, undefined, req, res, url),
});
await new Promise((r) => s.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${s.address().port}`;
const post = (path, body, tok) => fetch(base + path, {
  method: "POST",
  headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
  body: JSON.stringify(body),
});
const get = (path, tok) => fetch(base + path, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });
const events = (type) =>
  engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type=?").get(type).c;

// ---- ① 自助链(逐 scope 一例)+ ③ 期内正常 ----
{
  // admin 调用者缺省自助即发
  const r1 = await (await post("/v1/tokens/request", { scope: "panel", ttl_hours: 1 }, "caller-admin")).json();
  assert.ok(r1.ok && r1.token && r1.user === "root" && r1.scope === "panel", `自助即发拿到 scoped 票:${JSON.stringify(r1)}`);
  assert.ok(r1.expires_ts, "TTL 落 expires_ts");
  const chk = await (await get("/v1/auth/check", r1.token)).json();
  assert.equal(chk.ok, true, "panel 票过闸有效(期内正常)");
  // chat 调用者降权申 worker + chat 两例
  const r2 = await (await post("/v1/tokens/request", { scope: "worker", ttl_hours: 1 }, "caller-chat")).json();
  assert.ok(r2.ok && r2.scope === "worker", "chat 降权申 worker 成功");
  const models = await get("/v1/models", r2.token);
  assert.equal(models.status, 200, "worker 票调任务面 /v1/models 成功(最小开放集)");
  const r3 = await (await post("/v1/tokens/request", { scope: "chat", ttl_hours: 1 }, "caller-chat")).json();
  const t = engine.submit({ text: "探针票", trigger: "@local/cli/alice", consumer: "alice", alias: "w1" });
  const ask = await post("/v1/triage/ask", { ticket_id: t.ticketId, question: "继续?", options: ["是", "否"] }, r3.token);
  assert.equal(ask.status, 200, "chat 票调本人票审批面成功(最小开放集)");
  // panel 票=面板面(/panel/* 不在此 harness;/v1/auth/check 即面板 bootstrap 面)+ /v1/* 正确拦
  const p = await (await get("/v1/auth/check", r1.token)).json();
  assert.equal(p.ok, true, "panel 票面板 bootstrap 面正常");
  const blocked = await get("/v1/triage/ask?ticket_id=x", r1.token);
  assert.equal(blocked.status, 403, "panel 票打 /v1/* 被 rank 闸拦(scope 矩阵如实)");
}

// ---- ② 越权申请(fail-closed)+ 降权放行 ----
{
  const bad = await post("/v1/tokens/request", { scope: "admin" }, "caller-chat");
  assert.equal(bad.status, 403, "chat 申 admin 档→拒(fail-closed)");
  assert.match((await bad.json()).error, /越权申请/, "拒因点名");
  const up = await post("/v1/tokens/request", { scope: "chat" }, "caller-panel");
  assert.equal(up.status, 403, "panel 升权申 chat→拒");
  assert.ok(events("token.requested") >= 2, "申请(含拒绝)全留痕");
}

// ---- ③ TTL 三态:过期 401(真故障) / 撤销 401 ----
{
  const r = await (await post("/v1/tokens/request", { scope: "chat", ttl_hours: 1 }, "caller-chat")).json();
  // 过期票(真故障用例:把截止时间拨到过去)
  const table = readPrincipals(state);
  table[r.token] = { ...table[r.token], expires_ts: new Date(Date.now() - 1000).toISOString() };
  writeFileSync(join(state, "principals.json"), JSON.stringify(table, null, 2));
  // /v1/auth/check 是 bootstrap 探针(恒 200+ok 旗);401 三态探针走真实受保护面。
  const expired = await get("/v1/models", r.token);
  assert.equal(expired.status, 401, "过期票 401(真故障用例)");
  assert.equal((await (await get("/v1/auth/check", r.token)).json()).ok, false, "bootstrap 探针 ok=false 呼应");
  // 撤销即 401
  const r2 = await (await post("/v1/tokens/request", { scope: "chat", ttl_hours: 1 }, "caller-chat")).json();
  assert.equal((await get("/v1/models", r2.token)).status, 200, "撤销前正常");
  assert.ok(revokeToken(state, r2.token, { match: "key" })?.revoked?.length === 1, "按把吊销只掉这一把(#261:口径必须显式给)");
  assert.equal(revokeToken(state, r2.token, { match: "key" }), null, "已作废的票再吊一次=查无此票(不静默成功)");
  assert.equal((await get("/v1/models", r2.token)).status, 401, "owner 撤销即 401");
}

// ---- ④ 需批模式:Inbox 审批链(批准/拒绝两态) ----
{
  writeFileSync(join(state, "config", "token-policy.json"), JSON.stringify({ default: "approval" }));
  const req1 = await (await post("/v1/tokens/request", { scope: "chat", ttl_hours: 2, note: "脚本用" }, "caller-chat")).json();
  assert.ok(req1.ok && req1.pending && req1.ticket, `需批模式进审批链:${JSON.stringify(req1)}`);
  const t = engine.getTicket(req1.ticket);
  assert.equal(t.stage, "waiting_human", "审批卡=人回合(Inbox 渠道审批同链)");
  const stack = JSON.parse(t.human);
  const card = stack.at(-1);
  assert.equal(card.role, "approval", "role=approval 审批卡");
  assert.deepEqual(card.options, ["批准", "拒绝"], "二选一审批");
  assert.ok(events("human.requested") >= 1, "审批卡入域事件(Inbox 投影同源)");
  // 期内查询=pending
  const st0 = await (await get(`/v1/tokens/requests/${req1.ticket}`, "caller-chat")).json();
  assert.equal(st0.status, "pending", "未批= pending");
  // 批准→发放(仅一次回全票)
  engine.replyHuman(req1.ticket, "批准", { via: "panel" });
  const st1 = await (await get(`/v1/tokens/requests/${req1.ticket}`, "caller-chat")).json();
  assert.equal(st1.status, "issued", "批准=发放");
  assert.ok(st1.token?.startsWith("tk_") && st1.token.length > 20, "首查回全票(仅一次交付)");
  assert.equal((await get("/v1/auth/check", st1.token)).status, 200, "审批发放的票可用");
  const st2 = await (await get(`/v1/tokens/requests/${req1.ticket}`, "caller-chat")).json();
  assert.equal(st2.masked, true, "再查脱敏(仅一次)");
  assert.equal(st2.token, maskToken(st1.token), "脱敏形一致");
  // 拒绝态
  const req2 = await (await post("/v1/tokens/request", { scope: "chat" }, "caller-chat")).json();
  engine.replyHuman(req2.ticket, "拒绝", { via: "panel" });
  const st3 = await (await get(`/v1/tokens/requests/${req2.ticket}`, "caller-chat")).json();
  assert.equal(st3.status, "rejected", "拒绝=rejected");
  // 他票可见性:别人查 403(admin 例外)
  const other = await get(`/v1/tokens/requests/${req1.ticket}`, "caller-panel");
  assert.equal(other.status, 403, "他票 403(仅申请人本人或 admin)");
  const byAdmin = await get(`/v1/tokens/requests/${req1.ticket}`, "caller-admin");
  assert.equal(byAdmin.status, 200, "admin 例外可见");
}

// ---- ⑤ 发放留痕 ----
{
  assert.ok(events("token.issued") >= 4, "发放全留痕(self+approval)");
  const rows = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='token.issued'").all();
  const withExpiry = rows.filter((r) => JSON.parse(r.data).expires_ts);
  assert.ok(withExpiry.length >= 1, "token.issued 带 expires_ts(TTL 留痕)");
}

s.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("token-selfservice: all ok");
