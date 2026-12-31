// #318 dispatch.route 决策点验收(名册有成员、缺选成员的口 ⇒ 把票面能力声明接进决策点)。
//   ① 生产路径可达:routeDispatch 是 runDecision 的第 2 个生产调用方(第 1 个 = router/triage trigger.filter);有覆盖 ⇒ 路由到覆盖执行体 + decisionReplay 可回放。
//   ② 无 provider 覆盖 ⇒ 落人工,不静默(decision_log 留痕 + 可回放)。
//   ③ 空 need ⇒ 落人工(DEC-03 硬拦),**不**回落 MIN_CAPS、不「匹配全部」。
//   ④ 收件人解析三态(DEC-02):委托方命中 / consumer 命中 / 都没有 ⇒ recipient=none 留痕。
//   ⑤ 子票降权链在派发前后都成立(父 ∩ 声明不被派发绕过):超父声明 ⇒ 升权拒;派发用降权后 caps。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";

const state = mkdtempSync(join(tmpdir(), "dispatch-route-"));
const engine = new Engine(state);

// 名册:cloud-1 盖 net+model.remote;box 盖 model.local(= MIN_CAPS);off 停机。
writeFileSync(join(state, "executors.json"), JSON.stringify([
  { id: "cloud-1", caps: ["net", "model.remote"] },
  { id: "box", caps: ["model.local"] },
  { id: "off", caps: ["net"], enabled: false },
]));

// ① 生产路径可达:有覆盖 ⇒ 路由到覆盖执行体;decisionReplay({point:dispatch.route}) 可回放。
{
  const t = engine.submit({ text: "net 票", trigger: "@local/cli/bob", consumer: "bob", caps: ["net"] });
  const r = await engine.routeDispatch(t.ticketId);
  assert.equal(r.decision, "to:cloud-1", "有覆盖 ⇒ 路由到覆盖执行体(cloud-1 盖 net)");
  assert.equal(r.escalated, false, "有覆盖 ⇒ 不落人工");
  assert.equal(r.recipient, null, "不落人工 ⇒ 无需收件人");
  const replay = engine.decisionReplay({ point: "dispatch.route", subject: `ticket:${t.ticketId}` });
  assert.ok(replay.length >= 1, "decisionReplay({point:dispatch.route}) 可回放(生产调用方留痕)");
  assert.equal(replay[0].decision, "to:cloud-1", "回放到路由结论");
}

// ② 无 provider 覆盖 ⇒ 落人工,不静默(decision_log 留痕 + 可回放)。
{
  const t = engine.submit({ text: "db 票(名册无人能做)", trigger: "@local/cli/bob", consumer: "bob", caps: ["db"] });
  const r = await engine.routeDispatch(t.ticketId);
  assert.equal(r.escalated, true, "无人覆盖 ⇒ 落人工(不静默排队)");
  assert.equal(r.decision, "waiting_human", "落人工决策 = waiting_human");
  assert.equal(r.recipient, "bob", "收件人 = consumer");
  const replay = engine.decisionReplay({ point: "dispatch.route", subject: `ticket:${t.ticketId}` });
  assert.ok(replay.length >= 1 && replay[0].decision === "waiting_human", "无人覆盖落人工可回放(不静默)");
}

// ③ 空 need ⇒ 落人工(DEC-03 硬拦),不回落 MIN_CAPS、不「匹配全部」。
{
  const t = engine.submit({ text: "未声明能力", trigger: "@local/cli/bob", consumer: "bob" }); // 无 caps
  const r = await engine.routeDispatch(t.ticketId);
  assert.equal(r.emptyNeed, true, "空 need 标记");
  assert.equal(r.escalated, true, "空 need ⇒ 落人工(硬拦)");
  assert.equal(r.decision, "waiting_human", "空 need 落人工");
  // 关键:不得经 MIN_CAPS=["model.local"] 路由到 box(box 盖 model.local)——两种口径不许同时存在。
  assert.notEqual(r.decision, "to:box", "空 need 不回落 MIN_CAPS 匹配到 box(DEC-03)");
}

// ④ 收件人解析三态(DEC-02):委托方命中 / consumer 命中 / 都没有 ⇒ recipient=none 留痕。
{
  // (a) 委托票(带 delegation)+ consumer ⇒ 收件人 = consumer(#321 后委托方恒 = consumer,委托方在 consumer 列)
  const a = engine.submit({ text: "委托票", trigger: "@local/cli/alice", consumer: "alice", caps: ["db"], delegation: { scope: ["net"], request: "帮忙" } });
  const ra = await engine.routeDispatch(a.ticketId);
  assert.equal(ra.recipient, "alice", "委托票收件人 = consumer(委托方)");
  // (b) 无委托、consumer 命中 ⇒ 收件人 = consumer
  const b = engine.submit({ text: "普通票", trigger: "@local/cli/bob", consumer: "bob", caps: ["db"] });
  const rb = await engine.routeDispatch(b.ticketId);
  assert.equal(rb.recipient, "bob", "consumer 命中 ⇒ 收件人 = consumer");
  // (c) 都没有(无 consumer)⇒ recipient=none,留痕在 decision_log.input
  const c = engine.submit({ text: "无收件人", trigger: "@local/cli/anonymous", caps: ["db"] });
  const rc = await engine.routeDispatch(c.ticketId);
  assert.equal(rc.recipient, null, "无 consumer ⇒ recipient=none");
  const replayC = engine.decisionReplay({ point: "dispatch.route", subject: `ticket:${c.ticketId}` });
  assert.ok(replayC.length >= 1 && JSON.parse(replayC[0].input).recipient === null, "recipient=none 留痕(decision_log.input 可回放)");
}

// ⑤ 子票降权链在派发前后都成立(父 ∩ 声明不被派发绕过)。
{
  const parent = engine.submit({ text: "父票", trigger: "@local/cli/bob", consumer: "bob", caps: ["net", "model.remote"] });
  // 派发前:子票声明超出父票(db ∉ 父)⇒ 升权拒(fail-closed),降权链拦在提交处
  assert.throws(
    () => engine.submit({ text: "子票升权", trigger: "@local/cli/bob", caps: ["net", "db"], parent: parent.ticketId }),
    /升权拒|超出父票/,
    "子票声明超出父票 ⇒ 升权拒(父 ∩ 声明 fail-closed)",
  );
  // 子票声明父票子集(net)⇒ 合法,子票 caps = 父 ∩ 声明 = ["net"]
  const child = engine.submit({ text: "子票", trigger: "@local/cli/bob", caps: ["net"], parent: parent.ticketId });
  const childRow = engine.getTicket(child.ticketId);
  assert.deepEqual(JSON.parse(childRow.caps), ["net"], "子票 caps = 父 ∩ 声明 = [net](db 被降权掉)");
  // 派发后:routeDispatch 用子票降权后 caps ⇒ net 被 cloud-1 覆盖;db 不被绕入
  const r = await engine.routeDispatch(child.ticketId);
  assert.equal(r.decision, "to:cloud-1", "子票派发用降权后 caps(net ⇒ cloud-1,db 不被绕入)");
}

rmSync(state, { recursive: true, force: true });
console.log("dispatch-route-test: OK");