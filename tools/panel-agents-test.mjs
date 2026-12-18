// issue#117 面板切片验收(自含、确定性、用完即清):
//   ① 三态投影(herdr):working/stuck/idle 各一例(活跃租约/assignment running × exec_health 活性);
//      生命周期态 paused/retired 优先展示;buildState 出口带 agents(full 主体,非 full 缺席)+ /panel/state 真链;
//   ② 管理操作(POST /v1/admin/agents/lifecycle 真链):非 admin 403 零副作用、动作白名单 400;
//      pause→roster paused 且面板 paused;resume→enabled 回 idle;
//      retire(持有活跃租约)→migrated>=1、存量票 stage 回 queued、租约 released、面板 retired;
//   ③ 归因对账:executorStats() 成本/tokens 与 usage_ledger 直查 SUM 逐 executor 一致,
//      成功率=done/(done+failed);executor 名双名归并(裸 id 与 processor:<id>);预算帽 budgetUse=spend/cap。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/local.ts";
import { setPrincipal } from "../packages/core/src/principal.ts";
import { ProcessorRegistry, processorRoster } from "../packages/core/src/processor.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { agentsView, buildState } from "../packages/webview/src/state.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

const home = mkdtempSync(join(tmpdir(), "panel-agents-"));
const engine = openEngine(home);
const reg = new ProcessorRegistry(engine.db);
const panel = mountPanel(engine);
const ADMIN = { user: "root", scope: "admin" };
const ALICE = { user: "alice", scope: "chat" };

const roster = () => processorRoster(engine.db);
const row = (id) => roster().find((r) => r.id === id);
const view = (id) => agentsView(engine).find((a) => a.id === id);
const leaseOf = (ticketId) => engine.db.$client.prepare("SELECT * FROM exec_leases WHERE ticket_id=?").get(ticketId);
const health = (name, ts) =>
  engine.db.$client
    .prepare("INSERT INTO exec_health (executor, last_seen) VALUES (?,?) ON CONFLICT(executor) DO UPDATE SET last_seen=excluded.last_seen")
    .run(name, ts);
const ledger = (assignment, cost, tin, tout, tag) =>
  engine.db.$client
    .prepare("INSERT INTO usage_ledger (gw_request_id, ts, assignment, tokens_in, tokens_out, cost) VALUES (?,?,?,?,?,?)")
    .run(tag, new Date().toISOString(), assignment, tin, tout, cost);
const agentDef = (id, card) => ({
  id,
  family: "agent",
  provides: ["model.local"],
  invoke: async () => ({ ok: true, output: "ok" }),
  card,
});

// —— 远端调用骨架(同 panel-ux-test:mock req/res;POST 体经 data/end 送达) ——
function mockReq(method = "GET", body) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { "content-type": "application/json" };
  req.destroy = () => {};
  queueMicrotask(() => {
    if (body !== undefined) req.emit("data", Buffer.from(body));
    req.emit("end");
  });
  return req;
}
function mockRes() {
  const chunks = [];
  const res = {
    chunks,
    statusCode: 0,
    headers: {},
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = { ...this.headers, ...(headers ?? {}) };
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.resolve();
    },
  };
  res.done = new Promise((r) => (res.resolve = r));
  return res;
}
async function call(path, { method = "GET", body, principal } = {}) {
  const req = mockReq(method, body);
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  await adminRouter(engine, undefined, req, res, new URL(path, "http://t.local"), undefined, undefined);
  await res.done;
  return { status: res.statusCode, json: () => JSON.parse(Buffer.concat(res.chunks).toString("utf8")) };
}
async function panelCall(path) {
  const req = mockReq();
  const res = mockRes();
  panel(req, res, new URL(path, "http://t.local"));
  await res.done;
  return { status: res.statusCode, json: () => JSON.parse(Buffer.concat(res.chunks).toString("utf8")) };
}
const lifecycle = (id, action, principal) =>
  call("/v1/admin/agents/lifecycle", { method: "POST", body: JSON.stringify({ id, action }), principal });

// ① 三态各一例:working / stuck / idle
reg.register(agentDef("ag-work", { name: "夜班组", endpoint: "https://ag-work.local", auth: "none", budgetCap: 10 }));
reg.register(agentDef("ag-stuck", { name: "卡住组", endpoint: "https://ag-stuck.local", auth: "none" }));
reg.register(agentDef("ag-idle", { name: "待命组", endpoint: "https://ag-idle.local", auth: "none" }));
const tw = engine.submit({ text: "在途活", alias: "w1", execHint: "external", caps: ["model.local"] });
assert.equal(engine.execClaim("processor:ag-work", tw.ticketId, ["model.local"]).ok, true, "working:认领成功(名册空=自报即全部)");
const ts = engine.submit({ text: "失联活", alias: "w1", execHint: "external", caps: ["model.local"] });
assert.equal(engine.execClaim("processor:ag-stuck", ts.ticketId, ["model.local"]).ok, true, "stuck:认领成功");
health("processor:ag-stuck", new Date(Date.now() - 2 * 3600 * 1000).toISOString()); // 失联 2h
health("processor:ag-idle", new Date().toISOString()); // 新鲜露面、无租约
{
  const vWork = view("ag-work");
  assert.equal(vWork?.triage, "working", "活跃租约在手且在露面 = working");
  assert.match(vWork?.detail ?? "", /活跃租约/, "working 现状人话带租约数");
  assert.equal(vWork?.card?.endpoint, "https://ag-work.local", "Agent Card 透传");
  assert.equal(vWork?.family, "agent", "family 透传");

  const vStuck = view("ag-stuck");
  assert.equal(vStuck?.triage, "stuck", "持有活跃工作但失联 2h = stuck");
  assert.match(vStuck?.detail ?? "", /失联/, "stuck 现状人话带失联");
  assert.match(vStuck?.detail ?? "", /2h/, "失联时长人话(2h)");

  const vIdle = view("ag-idle");
  assert.equal(vIdle?.triage, "idle", "无活跃工作 = idle");
  assert.equal(vIdle?.detail, "空闲", "idle 现状人话");
  assert.notEqual(vIdle?.lastSeen ?? null, null, "idle 有新鲜露面记录(不算失联)");

  // buildState 出口 + 降权口径(§33.6:非 full 缺席=UI 不渲染)
  const st = buildState(engine);
  assert.ok(Array.isArray(st.agents) && st.agents.some((a) => a.id === "ag-work"), "buildState 出口带 agents(full 主体)");
  assert.equal(buildState(engine, undefined, [], { user: "alice", full: false }).agents, undefined, "非 full 主体不带管理面");
  // /panel/state 真链(open 模式=full)
  const r = await panelCall("/panel/state");
  assert.equal(r.status, 200, "/panel/state 可达");
  const triage = Object.fromEntries((r.json().agents ?? []).map((a) => [a.id, a.triage]));
  assert.equal(triage["ag-work"], "working", "/panel/state 三态:working");
  assert.equal(triage["ag-stuck"], "stuck", "/panel/state 三态:stuck");
  assert.equal(triage["ag-idle"], "idle", "/panel/state 三态:idle");
  console.log("① 三态投影 + buildState/panel/state 出口: OK");
}

// ② 管理操作(真链):admin 门 / 白名单 / pause→resume→retire(存量票迁移)
{
  const r403 = await lifecycle("ag-idle", "pause", ALICE);
  assert.equal(r403.status, 403, "非 admin 生命周期写口 403");
  assert.equal(row("ag-idle")?.state, "enabled", "403 零副作用");
  const r400 = await lifecycle("ag-idle", "destroy", ADMIN);
  assert.equal(r400.status, 400, "action 白名单(pause/resume/retire)之外 400");

  const pause = await lifecycle("ag-idle", "pause", ADMIN);
  assert.equal(pause.json().ok, true, "暂停成功");
  assert.equal(row("ag-idle")?.state, "paused", "roster state=paused");
  assert.equal(view("ag-idle")?.triage, "paused", "面板 triage=paused(生命周期态优先)");
  const resume = await lifecycle("ag-idle", "resume", ADMIN);
  assert.equal(resume.json().ok, true, "恢复成功");
  assert.equal(row("ag-idle")?.state, "enabled", "roster state=enabled");
  assert.equal(view("ag-idle")?.triage, "idle", "恢复后回 idle");

  const before = leaseOf(tw.ticketId);
  assert.equal(before.status, "active", "退役前活跃租约在手");
  const retire = await lifecycle("ag-work", "retire", ADMIN);
  const j = retire.json();
  assert.equal(j.ok, true, "退役成功");
  assert.ok(j.migrated >= 1, `存量票迁移计数 >=1(实得 ${j.migrated})`);
  assert.equal(row("ag-work")?.state, "retired", "roster 摘牌态");
  assert.equal(view("ag-work")?.triage, "retired", "面板 triage=retired");
  assert.equal(engine.getTicket(tw.ticketId).stage, "queued", "存量票回队列待重派");
  assert.equal(leaseOf(tw.ticketId).status, "released", "活跃租约释放");

  const missing = await lifecycle("no-such-agent", "pause", ADMIN);
  assert.equal(missing.json().ok, false, "未注册 id 明确失败不炸");
  assert.match(missing.json().error ?? "", /未注册/, "失败原因人话");
  console.log("② 管理操作真链(admin 门/白名单/pause/resume/retire 迁移): OK");
}

// ③ 归因对账:executorStats ↔ usage_ledger 直查;成功率;双名归并;预算帽
{
  const aStuck = leaseOf(ts.ticketId).assignment_id;
  ledger(aStuck, 1, 5, 5, "gw-stuck-1");
  ledger(aStuck, 0.5, 3, 4, "gw-stuck-2");
  engine.finishAssignment(aStuck, false, { error: "boom" });

  reg.register({ id: "ag-mix", family: "function", provides: ["model.local"], invoke: async () => ({ ok: true }) });
  const m1 = engine.submit({ text: "双名一", alias: "w1", execHint: "external", caps: ["model.local"] });
  const m2 = engine.submit({ text: "双名二", alias: "w1", execHint: "external", caps: ["model.local"] });
  assert.equal(engine.execClaim("ag-mix", m1.ticketId, ["model.local"]).ok, true, "裸 id 认领成功");
  assert.equal(engine.execClaim("processor:ag-mix", m2.ticketId, ["model.local"]).ok, true, "processor:<id> 认领成功");
  const a1 = leaseOf(m1.ticketId).assignment_id;
  const a2 = leaseOf(m2.ticketId).assignment_id;
  ledger(a1, 0.25, 2, 3, "gw-mix-1");
  ledger(a2, 0.75, 7, 1, "gw-mix-2");
  engine.finishAssignment(a1, true, { result: "ok" });
  engine.finishAssignment(a2, true, { result: "ok" });

  for (const s of engine.executorStats()) {
    const direct = engine.db.$client
      .prepare("SELECT COALESCE(SUM(u.cost),0) c, COALESCE(SUM(u.tokens_in+u.tokens_out),0) tk FROM usage_ledger u JOIN exec_leases l ON l.assignment_id=u.assignment WHERE l.executor=?")
      .get(s.executor);
    assert.equal(s.cost, direct.c, `成本与 ledger 直查对账一致(${s.executor})`);
    assert.equal(s.tokens, direct.tk, `tokens 与 ledger 直查对账一致(${s.executor})`);
    const af = engine.db.$client
      .prepare("SELECT COUNT(DISTINCT CASE WHEN a.status='done' THEN a.id END) d, COUNT(DISTINCT CASE WHEN a.status='failed' THEN a.id END) f FROM exec_leases l JOIN assignment a ON a.id=l.assignment_id WHERE l.executor=?")
      .get(s.executor);
    assert.equal(s.done, af.d, `done 与 assignment 对应(${s.executor})`);
    assert.equal(s.failed, af.f, `failed 与 assignment 对应(${s.executor})`);
    assert.equal(s.successRate, af.d + af.f > 0 ? af.d / (af.d + af.f) : 0, `成功率=done/(done+failed)(${s.executor})`);
  }

  const mix = view("ag-mix");
  assert.equal(mix?.stats.tickets, 2, "双名归并:两单归同一 agent");
  assert.equal(mix?.stats.cost, 1, "双名归并成本(0.25+0.75)");
  assert.equal(mix?.stats.done, 2, "双名归并 done");
  assert.equal(mix?.stats.successRate, 1, "全成 → 1");
  const stuckRow = view("ag-stuck");
  assert.equal(stuckRow?.stats.successRate, 0, "全失败 → 0");
  assert.equal(stuckRow?.spend, 1.5, "spend=账行合计(1+0.5)");
  const workRow = view("ag-work");
  assert.equal(workRow?.budgetCap, 10, "预算帽透传");
  assert.ok(Math.abs((workRow?.budgetUse ?? -1) - workRow.spend / 10) < 1e-9, "budgetUse=spend/cap");
  console.log("③ 归因对账(ledger 直查/成功率/双名归并/预算帽): OK");
}

rmSync(home, { recursive: true, force: true });
console.log("panel-agents: all ok");
