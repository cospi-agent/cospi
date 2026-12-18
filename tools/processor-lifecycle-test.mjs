// issue#117 子 agent 管理面·核心面验收(自含、确定性、用完即清):
//   ① Agent Card:agent 族缺 card/endpoint/auth 拒注册(fail-closed);齐卡注册过 + roster 落卡;
//   ② 生命周期全链:注册即启用→暂停(新票不派断言)→恢复→退役(存量票迁移断言);重复注册保状态;
//   ③ 管理操作·优先级:card.priority 大者先(同级注册序稳定);
//   ④ 管理操作·预算帽:累计成本达帽不接新票(与 executorStats 同一归因口径);
//   ⑤ 监控归因:usage_ledger 按 executor 聚合与 ledger 直查对账一致;成功率=done/(done+failed)。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { ProcessorRegistry, processorRoster } from "../packages/core/src/processor.ts";

const state = mkdtempSync(join(tmpdir(), "cospi-proclife-"));
const engine = new Engine(state);
const reg = new ProcessorRegistry(engine.db);
const roster = () => processorRoster(engine.db);
const events = (type, subject) =>
  engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type=? AND subject=?").get(type, subject).c;
const ledger = (assignment, cost) =>
  engine.db.$client.prepare(
    "INSERT INTO usage_ledger (gw_request_id, ts, assignment, tokens_in, tokens_out, cost) VALUES (?,?,?,?,?,?)",
  ).run(`gw-${assignment}-${cost}`, new Date().toISOString(), assignment, 5, 5, cost);
const fn = (id) => ({ id, family: "function", provides: ["file.read"], invoke: async () => ({ ok: true, output: "ok" }) });

// ① Agent Card 校验:缺 card/endpoint/auth 拒注册;齐卡过 + roster 落卡
{
  assert.throws(() => reg.register({ id: "ag-0", family: "agent", provides: ["net.egress"], invoke: async () => ({ ok: true }) }), /Agent Card/, "缺 Agent Card 拒注册");
  assert.throws(() => reg.register({ id: "ag-0", family: "agent", provides: ["net.egress"], invoke: async () => ({ ok: true }), card: { endpoint: "", auth: "bearer" } }), /endpoint/, "缺 endpoint 拒注册");
  assert.throws(() => reg.register({ id: "ag-0", family: "agent", provides: ["net.egress"], invoke: async () => ({ ok: true }), card: { endpoint: "https://x", auth: "  " } }), /auth/, "缺 auth 声明拒注册");
  reg.register({ id: "ag-full", family: "agent", provides: ["net.egress"], invoke: async () => ({ ok: true }), card: { name: "外部代理", endpoint: "https://x", auth: "bearer:env:AG_TOKEN", modelTier: "worker" } });
  const row = roster().find((r) => r.id === "ag-full");
  assert.equal(row?.state, "enabled", "注册即启用");
  assert.equal(row?.card?.endpoint, "https://x", "Agent Card 落库可查");
  assert.equal(row?.card?.auth, "bearer:env:AG_TOKEN", "auth 声明落库");
}

// ② 生命周期全链:注册→启用→暂停(新票不派)→恢复→退役(存量票迁移)
{
  reg.register(fn("fn-a"));
  assert.equal(reg.select(["file.read"]).map((d) => d.id).includes("fn-a"), true, "启用态可派");
  assert.equal(engine.processorLifecycle("fn-a", "pause").ok, true, "暂停成功");
  assert.equal(roster().find((r) => r.id === "fn-a")?.state, "paused", "状态落 paused");
  assert.equal(reg.select(["file.read"]).length, 0, "暂停=新票不派(选面零命中)");
  assert.equal(engine.processorLifecycle("fn-a", "resume").ok, true, "恢复成功");
  assert.equal(reg.select(["file.read"]).map((d) => d.id).includes("fn-a"), true, "恢复后可派");
  // 重复注册保状态(重启/重载不得悄悄复位)
  engine.processorLifecycle("fn-a", "pause");
  reg.register(fn("fn-a"));
  assert.equal(roster().find((r) => r.id === "fn-a")?.state, "paused", "重复注册保生命周期状态");
  engine.processorLifecycle("fn-a", "resume");
  // 退役 + 存量票迁移
  reg.register(fn("fn-b"));
  const t = engine.submit({ text: "在途票", alias: "w1", execHint: "external", caps: ["file.read"] });
  const claim = engine.execClaim("fn-b", t.ticketId, ["file.read"]);
  assert.equal(claim.ok, true, "认领成功(名册空=自报即全部)");
  const lease = engine.db.$client.prepare("SELECT * FROM exec_leases WHERE ticket_id=?").get(t.ticketId);
  assert.equal(lease.status, "active", "活跃租约在手");
  const ret = engine.processorLifecycle("fn-b", "retire");
  assert.equal(ret.ok, true, "退役成功");
  assert.equal(ret.migrated, 1, "存量票迁移计数");
  assert.equal(roster().find((r) => r.id === "fn-b")?.state, "retired", "摘牌态");
  assert.equal(engine.db.$client.prepare("SELECT status FROM exec_leases WHERE id=?").get(lease.id).status, "released", "租约释放");
  assert.equal(engine.getTicket(t.ticketId).stage, "queued", "存量票回队列待重派");
  assert.equal(events("processor.retired_migration", `ticket:${t.ticketId}`), 1, "迁移留痕");
  assert.equal(reg.select(["file.read"]).some((d) => d.id === "fn-b"), false, "退役后不接新票");
  assert.equal(engine.processorLifecycle("fn-b", "pause").ok, false, "退役态不可暂停");
}

// ③ 优先级:大者先(同级注册序稳定)
{
  const prio = (id) => ({ ...fn(id), provides: ["prio.x"] });
  reg.register({ ...prio("fn-lo"), card: { endpoint: "x", auth: "none", priority: 1 } });
  reg.register({ ...prio("fn-hi"), card: { endpoint: "x", auth: "none", priority: 9 } });
  reg.register({ ...prio("fn-mid") }); // 无卡=0
  assert.deepEqual(reg.select(["prio.x"]).map((d) => d.id), ["fn-hi", "fn-lo", "fn-mid"], "priority 大者先,同级(0)按注册序");
}

// ④ 预算帽:累计成本达帽不接新票(与 executorStats 同一归因口径)
{
  reg.register({ ...fn("fn-cap"), card: { endpoint: "x", auth: "none", budgetCap: 1 } });
  const t = engine.submit({ text: "烧钱票", alias: "w1", execHint: "external", caps: ["file.read"] });
  engine.execClaim("fn-cap", t.ticketId, ["file.read"]);
  const asg = engine.db.$client.prepare("SELECT assignment_id FROM exec_leases WHERE ticket_id=?").get(t.ticketId).assignment_id;
  ledger(asg, 2);
  assert.equal(reg.select(["file.read"]).some((d) => d.id === "fn-cap"), false, "超帽不接新票");
  assert.equal(roster().find((r) => r.id === "fn-cap")?.spend, 2, "roster 归因口径=累计成本");
}

// ⑤ 监控归因:按 executor 聚合与 ledger 对账一致;成功率
{
  const t1 = engine.submit({ text: "归因一", alias: "w1", execHint: "external", caps: ["file.read"] });
  const t2 = engine.submit({ text: "归因二", alias: "w1", execHint: "external", caps: ["file.read"] });
  engine.execClaim("fn-x", t1.ticketId, ["file.read"]);
  engine.execClaim("fn-x", t2.ticketId, ["file.read"]);
  const rows = engine.db.$client.prepare("SELECT assignment_id, ticket_id FROM exec_leases WHERE executor='fn-x'").all();
  const [a1, a2] = rows;
  ledger(a1.assignment_id, 0.5);
  ledger(a1.assignment_id, 0.25);
  ledger(a2.assignment_id, 1);
  engine.finishAssignment(a1.assignment_id, true, { result: "ok" });
  engine.finishAssignment(a2.assignment_id, false, { error: "boom" });
  const st = engine.executorStats().find((s) => s.executor === "fn-x");
  assert.ok(st, "归因行存在");
  const direct = engine.db.$client
    .prepare("SELECT COALESCE(SUM(cost),0) c, COALESCE(SUM(tokens_in+tokens_out),0) tk FROM usage_ledger WHERE assignment IN (?,?)")
    .get(a1.assignment_id, a2.assignment_id);
  assert.equal(st.cost, direct.c, "成本与 ledger 直查对账一致");
  assert.equal(st.tokens, direct.tk, "tokens 与 ledger 直查对账一致");
  assert.equal(st.done, 1, "done 计数");
  assert.equal(st.failed, 1, "failed 计数");
  assert.equal(st.successRate, 0.5, "成功率=done/(done+failed)");
  assert.equal(st.tickets, 2, "票流计数");
}

rmSync(state, { recursive: true, force: true });
console.log("processor-lifecycle: all ok");
