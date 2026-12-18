// issue#115 子票(票树)验收(自含、确定性、用完即清):
//   ① 票树实测:主票派生子票→子票独立走五词链(自己的派遣/报告)→结果汇回主票;parent 链断言+账目归根票(树级聚合);
//   ② 模型继承:子票缺省随父 model_alias,显式换档生效;
//   ③ 防套娃真故障用例:超深度派生被拒(fail-closed)+ 留痕 ticket.tree_limit_exceeded;
//   ④ 取消传播:父取消→级联取消子票(含 running 派遣作废),无孤儿 running 断言;
//   ⑤ 逃预算用例:兄弟分片总和超父帽→拒(预算树聚合执法)+ 留痕 ticket.budget_tree_exceeded;
//   ⑥ review 首用例:#105 @review 流程用票树跑通(review_of=父子化:parent_id 落列、异构互审换执行体);
//   ⑦ 聚合回填策略:veto 一票否决→父等人裁(单飞不重复开卡);weighted 附树级成本。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, MAX_TREE_DEPTH } from "../packages/core/src/engine.ts";

const state = mkdtempSync(join(tmpdir(), "cospi-tree-"));
const engine = new Engine(state);

const eventCount = (type) =>
  engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type=?").get(type).c;
const ledger = (ticket, cost) =>
  engine.db.$client.prepare(
    "INSERT INTO usage_ledger (gw_request_id, ts, ticket, tokens_in, tokens_out, cost) VALUES (?,?,?,?,?,?)",
  ).run(`gw-${ticket}-${cost}`, new Date().toISOString(), ticket, 10, 10, cost);
const ticketOf = (id) => engine.getTicket(id);

// ① 票树:父子链 + 子票独立走链 + 汇回 + 账目归根票
{
  const parent = engine.submit({ text: "主票:拆两件", alias: "w1", maxCalls: 4 });
  // 从父票切:两子各 2(Σ=4=父帽);缺省继承=占满父帽,多子须显式切。
  const p1 = engine.submit({ text: "子票一", parent: parent.ticketId, alias: "w2", maxCalls: 2 });
  const p2 = engine.submit({ text: "子票二", parent: parent.ticketId, alias: "w2", maxCalls: 2 });
  assert.equal(ticketOf(p1.ticketId).parent_id, parent.ticketId, "parent 链落列");
  assert.equal(engine.treeRoot(p2.ticketId), parent.ticketId, "root 归位");
  assert.equal(engine.treeDepth(p2.ticketId), 1, "子票深度=1");
  // 子票独立走链:各自派遣→报告
  engine.markAssignmentStarted(p1.assignmentId, "", null, null);
  engine.finishAssignment(p1.assignmentId, true, { result: "r1" });
  assert.equal(ticketOf(p1.ticketId).stage, "ready", "子票一独立推进");
  assert.equal(ticketOf(parent.ticketId).stage, "queued", "兄弟未齐不汇回");
  ledger(p1.ticketId, 0.5);
  const usage = engine.treeUsage(parent.ticketId);
  assert.equal(usage.cost, 0.5, "账目归根票:子票 ledger 计入树聚合");
  engine.markAssignmentStarted(p2.assignmentId, "", null, null);
  engine.finishAssignment(p2.assignmentId, true, { result: "r2" });
  const rolled = ticketOf(parent.ticketId);
  assert.equal(rolled.stage, "ready", "全子终态→自动汇回主票");
  assert.match(rolled.report, /\[子票汇回·2 张\]/, "汇回报告含两张子票");
  assert.match(rolled.report, /p_?[\w]*|子票一/, "汇回含子票内容");
  assert.equal(eventCount("ticket.tree_rolled_up"), 1, "汇回留痕");
}

// ② 模型继承:随父/显式换档
{
  const parent = engine.submit({ text: "模型继承父", alias: "ma" });
  const kid = engine.submit({ text: "随父档", parent: parent.ticketId });
  assert.equal(ticketOf(kid.ticketId).model_alias, "ma", "缺省随父 model_alias");
  const kid2 = engine.submit({ text: "换档", parent: parent.ticketId, alias: "mb" });
  assert.equal(ticketOf(kid2.ticketId).model_alias, "mb", "显式换档生效");
}

// ③ 防套娃:超深度派生 fail-closed 拒
{
  const root = engine.submit({ text: "树根", alias: "w1" });
  const c1 = engine.submit({ text: "一层", parent: root.ticketId, alias: "w1" });
  const c2 = engine.submit({ text: "二层", parent: c1.ticketId, alias: "w1" });
  assert.equal(engine.treeDepth(c2.ticketId), MAX_TREE_DEPTH - 1, "根起第 3 层仍可建");
  assert.throws(() => engine.submit({ text: "超深", parent: c2.ticketId, alias: "w1" }), /票树超深/, "第 4 层派生拒(fail-closed)");
  assert.ok(eventCount("ticket.tree_limit_exceeded") >= 1, "超深留痕");
}

// ④ 取消传播:父取消→子票全灭,无孤儿 running
{
  const parent = engine.submit({ text: "取消父", alias: "w1" });
  const kid = engine.submit({ text: "取消子", parent: parent.ticketId, alias: "w1" });
  engine.submit({ text: "取消子二", parent: parent.ticketId, alias: "w1" });
  engine.markAssignmentStarted(kid.assignmentId, "", null, null); // 子票在跑
  assert.equal(engine.closeTicket(parent.ticketId, "外部关单"), true, "父可关(open)");
  const kids = engine.treeMembers(parent.ticketId).slice(1).map(ticketOf);
  for (const k of kids) assert.ok(Engine.TERMINAL_STAGES.includes(k.stage), `子票 ${k.id} 全灭`);
  const orphan = engine.db.$client
    .prepare("SELECT COUNT(*) c FROM assignment WHERE ticket_id IN (SELECT id FROM ticket WHERE parent_id=?) AND status IN ('pending','running')")
    .get(parent.ticketId).c;
  assert.equal(orphan, 0, "无孤儿 running/pending 派遣");
}

// ⑤ 逃预算:兄弟分片总和超父帽→拒
{
  const root = engine.submit({ text: "预算根", alias: "w1", maxCalls: 2 });
  engine.submit({ text: "切满", parent: root.ticketId, alias: "w1" }); // 缺省继承父帽=2 → 0+2 ≤ 2
  assert.throws(
    () => engine.submit({ text: "再切", parent: root.ticketId, alias: "w1", maxCalls: 2 }),
    /拆票逃预算/,
    "兄弟分片 2+2 > 根帽 2 → 拒",
  );
  assert.ok(eventCount("ticket.budget_tree_exceeded") >= 1, "逃预算留痕");
}

// ⑥ review 首用例:review_of=父子化 + 异构互审
{
  const target = engine.submit({ text: "被审工作", alias: "w1" });
  const review = engine.submit({ text: "@review", reviewOf: target.ticketId, alias: "w2" });
  assert.equal(ticketOf(review.ticketId).parent_id, target.ticketId, "review_of 长成父子");
  assert.throws(() => engine.submit({ text: "自审", reviewOf: target.ticketId, alias: "w1" }), /review 必须换执行体/, "异构互审闸不破");
  engine.markAssignmentStarted(review.assignmentId, "", null, null);
  engine.finishAssignment(review.assignmentId, true, { result: "LGTM" });
  assert.match(ticketOf(target.ticketId).report, /\[子票汇回/, "review 结果汇回被审票");
}

// ⑦ 聚合策略:veto 一票否决(单飞);weighted 附树级成本
{
  const parent = engine.submit({ text: "veto 父", alias: "w1", subPolicy: { aggregation: "veto", onFail: "waiting_human" } });
  const ok1 = engine.submit({ text: "veto 子过", parent: parent.ticketId, alias: "w1" });
  const bad = engine.submit({ text: "veto 子挂", parent: parent.ticketId, alias: "w1" });
  engine.markAssignmentStarted(ok1.assignmentId, "", null, null);
  engine.finishAssignment(ok1.assignmentId, true, { result: "ok" });
  engine.markAssignmentStarted(bad.assignmentId, "", null, null);
  engine.finishAssignment(bad.assignmentId, false, { error: "boom" });
  assert.equal(ticketOf(parent.ticketId).stage, "waiting_human", "一票否决→父等人裁");
  const asks = engine.db.$client
    .prepare("SELECT COUNT(*) c FROM domain_events WHERE type='human.requested' AND subject=?")
    .get(`ticket:${parent.ticketId}`).c;
  assert.equal(asks, 1, "升级单飞:否决/onFail 不重复开卡");

  const wp = engine.submit({ text: "weighted 父", alias: "w1", subPolicy: { aggregation: "weighted" }, maxCalls: 4 });
  const w1 = engine.submit({ text: "weighted 子", parent: wp.ticketId, alias: "w1" });
  ledger(w1.ticketId, 0.25);
  engine.markAssignmentStarted(w1.assignmentId, "", null, null);
  engine.finishAssignment(w1.assignmentId, true, { result: "ok" });
  assert.match(ticketOf(wp.ticketId).report, /树级成本:0\.2500/, "weighted 附树级成本");
}

rmSync(state, { recursive: true, force: true });
console.log("ticket-tree: all ok");
