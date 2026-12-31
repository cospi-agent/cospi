// M10 审计验收:auditBundle 全记录收口(票/派遣/时间线/账/域事件,无关事件不混入)、
// /panel/audit 导出(json 整包 + jsonl 一行一记录)、budgetTrend 按 user×本地日聚合。CI 常跑。
// 只读数据面的收窄口径:只有管理档(admin 档 ∪ 受信共享票)拿全量;其余档(含**无身份**)只看本人。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { setPrincipal } from "../packages/core/src/index.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const state = mkdtempSync(join(tmpdir(), "audit-"));
const engine = new Engine(state);
const { ticketId, assignmentId } = engine.submit({ text: "审计探针任务", trigger: "@local/webapp/bob", consumer: "bob" });
engine.setStage(ticketId, "working", "执行中");
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
// issue#321:账行票面主体=trigger(哪来)与 consumer/identity(为谁);budgetTrend 按 identity 聚合。
const led = (id, over) => ({
  gw_request_id: id, ts: iso(), trigger: "@local/webapp/bob", identity: "bob", consumer: "bob", purpose: "worker",
  ticket: ticketId, assignment: assignmentId, provider: "p", model_id: "m", model_class: "s",
  tokens_in: 1000, tokens_out: 200, cache_read: 0, reasoning: 0, transport: "local",
  status: "ok", latency_ms: 10, http_status: 200, cost: 0, ...over,
});
engine.recordLedger(led("g1", { cost: 0.02 }));
engine.recordLedger(led("g2", { cost: 0.03 }));
// 无关账与无关事件:必须不进包、也不混 alice 的窗口
engine.recordLedger(led("g3", { ticket: "tkt-other", trigger: "@local/webapp/alice", identity: "alice", consumer: "alice", ts: iso(86_400_000), cost: 0.07 }));
engine.emit("budget.soft", "user:bob", { note: "无关主体,不该进包" });
engine.emit("worker.note", `assignment:${assignmentId}`, { note: "hi" });

// issue#236 探针料:逐工具轨迹(tool_history 两行;null 时长不伪 0)+ 决策留痕(subject=本票,回放面须非空)。
engine.logTool(assignmentId, 1, "read", true, 7);
engine.logTool(assignmentId, 2, "bash", false, null);
engine.recordDecision(
  { point: "dispatch.route", state: { text: "回放样本" }, subject: { ticket: ticketId } },
  { point: "dispatch.route", decision: "to:bob", mode: "rule", confidence: 0.72, funnel: [{ mode: "rule", decision: "to:bob", confidence: 0.72 }], conflict: false, escalated: false, degraded: false },
);

// 1) bundle 内容收口
{
  const b = engine.auditBundle(ticketId);
  ok(b.ticket?.id === ticketId, "ticket 行");
  ok(b.assignments.length === 1 && b.assignments[0].id === assignmentId, "assignment 行");
  ok(JSON.stringify(b.timeline.map((t) => t.stage)) === '["open","queued","working"]', `时间线: ${JSON.stringify(b.timeline)}`);
  ok(b.timeline.every((t, i) => i === 0 || Date.parse(t.ts) >= Date.parse(b.timeline[i - 1].ts)), "时间线升序");
  ok(b.ledger.length === 2 && b.timeline.length === 3, "只收本票账行");
  const sum = b.ledger.reduce((s, r) => s + r.cost, 0);
  ok(Math.abs(sum - 0.05) < 1e-9, `账合计 ${sum}`);
  const types = b.events.map((e) => e.type);
  ok(types.includes("ticket.created") && types.includes("stage.changed") && types.includes("trigger.received"),
    `域事件含 created/stage/trigger: ${types}`);
  ok(types.includes("worker.note"), "assignment 主体事件入包");
  ok(!types.includes("budget.soft"), "无关 user 主体事件不混入");
  ok(engine.auditBundle("tkt-none").ticket === undefined, "查无此票 ticket=undefined");
}

// 2) budgetTrend:user×本地日聚合(今日 bob 0.05 / 昨日 alice 0.07)
{
  const rows = engine.budgetTrend(new Date(Date.now() - 7 * 86_400_000).toISOString());
  const bob = rows.find((r) => r.user === "bob");
  ok(bob && Math.abs(bob.cost - 0.05) < 1e-9 && bob.calls === 2, `bob 今日: ${JSON.stringify(bob)}`);
  const alice = rows.find((r) => r.user === "alice");
  ok(alice && alice.day === iso(86_400_000).slice(0, 10), "alice 昨日独立一格");
  ok(engine.budgetTrend(iso(60_000)).every((r) => r.user === "bob"), "窗口右界生效");
}

// 3) HTTP 导出面
const panel = mountPanel(engine);
const srv = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  // issue#236 探针:x-test-principal=<user>:<scope> 模拟已验证主体(降权形状探针)。
  // 不带=无身份:与生产同形——无身份**不是**全量读,而是「没有身份」,因此看不到别人的票。
  const tp = req.headers["x-test-principal"];
  if (typeof tp === "string" && tp.includes(":")) {
    const [user, scope] = tp.split(":");
    setPrincipal(req, { user, scope });
  }
  if (!panel(req, res, url)) {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const ADMIN = { "x-test-principal": "root:admin" }; // 管理档(全量读)
const OWNER = { "x-test-principal": "bob:chat" };   // 票主本人(本票 user=bob)
{
  const r0 = await fetch(`${base}/panel/audit`);
  ok(r0.status === 400, `无 ticket 参数应 400, got ${r0.status}`);
  const r1 = await fetch(`${base}/panel/audit?ticket=tkt-none`);
  ok(r1.status === 404, `查无此票应 404, got ${r1.status}`);
  // 无身份 ≠ 全量:本票归 bob,匿名请求没有「本人」可收敛 ⇒ 403,且响应体不外漏票内容。
  const rAnon = await fetch(`${base}/panel/audit?ticket=${ticketId}`);
  const anonBody = await rAnon.text();
  ok(rAnon.status === 403 && !anonBody.includes(ticketId) && !anonBody.includes("审计探针任务"),
    `匿名导他票审计=403 且体不含票内容(got ${rAnon.status})`);
  const r2 = await fetch(`${base}/panel/audit?ticket=${ticketId}`, { headers: ADMIN });
  ok(r2.status === 200 && /attachment; filename="audit-.*\.json"/.test(r2.headers.get("content-disposition") ?? ""), "json 整包 + 下载名");
  const j = await r2.json();
  ok(j.ticket.id === ticketId && j.ledger.length === 2, "json 体完整");
  const rOwn = await fetch(`${base}/panel/audit?ticket=${ticketId}`, { headers: OWNER });
  ok(rOwn.status === 200, `票主导本人票=200(got ${rOwn.status})`);
  const r3 = await fetch(`${base}/panel/audit?ticket=${ticketId}&format=jsonl`, { headers: ADMIN });
  ok((r3.headers.get("content-type") ?? "").includes("ndjson"), "jsonl content-type");
  const lines = (await r3.text()).trimEnd().split("\n");
  ok(lines[0] && JSON.parse(lines[0]).kind === "export", "首行 export 头");
  const kinds = new Set(lines.slice(1).map((l) => JSON.parse(l).kind));
  ok(["ticket", "assignment", "stage", "ledger", "event"].every((k) => kinds.has(k)), `jsonl 记录种类: ${kinds}`);
  ok(kinds.has("tool_history"), `jsonl 含 tool_history 行(第 7 类): ${[...kinds].join("/")}`);
  const st = await (await fetch(`${base}/panel/state?ticket=${ticketId}`, { headers: ADMIN })).json();
  ok(st.budgetTrend.length >= 2 && st.detail?.timeline.length === 3, "state 带 trend+detail");
  const stSelf = await (await fetch(`${base}/panel/state?ticket=${ticketId}`, { headers: OWNER })).json();
  ok(stSelf.budgetTrend.length === 1 && stSelf.budgetTrend[0].user === "bob", `非管理档 trend 只回本人账(${JSON.stringify(stSelf.budgetTrend)})`);
}

// 4) issue#236 只读聚合面:/panel/trace + /panel/decisions + /panel/events?scope=(管理档 200 非空 + 越权形状)。
{
  const tr = await (await fetch(`${base}/panel/trace?ticket=${ticketId}`, { headers: ADMIN })).json();
  const asgNode = tr.chain.find((n) => n.kind === "assignment");
  ok(tr.ticket?.id === ticketId && asgNode?.trace?.length === 2 && asgNode.trace[0].tool === "read" && asgNode.trace[1].duration_ms === null,
    `trace:assignment 节点带 trace 数组(2 条,null 时长不伪 0):${JSON.stringify(asgNode?.trace)}`);
  const tr404 = await fetch(`${base}/panel/trace?ticket=tkt-none`, { headers: ADMIN });
  ok(tr404.status === 404 && (await tr404.text()).includes("no such ticket"), `trace 查无此票=404(got ${tr404.status})`);
  const dec = await (await fetch(`${base}/panel/decisions?subject=ticket:${ticketId}`, { headers: ADMIN })).json();
  ok(dec.rows?.length === 1 && dec.rows[0].point === "dispatch.route", `decisions:回放行非空(got ${JSON.stringify(dec.rows)?.length ?? 0} 字符)`);
  const evAll = await (await fetch(`${base}/panel/events?scope=all`, { headers: ADMIN })).json();
  const gAsg = evAll.groups.find((g) => g.subject === `assignment:${assignmentId}`);
  ok(evAll.scope === "all" && evAll.truncated === false && evAll.groups.some((g) => g.subject === `ticket:${ticketId}`) && gAsg?.ticket === ticketId,
    `events?scope=all:聚合行非空 + 跳票锚点反查(got ${JSON.stringify(evAll.groups)})`);
  const evCsv = await (await fetch(`${base}/panel/events?scope=ticket&format=csv`, { headers: ADMIN })).text();
  ok(evCsv.startsWith("category,subject,ticket,count,last_id,last_ts,last_type\n") && evCsv.split("\n").length >= 2, `csv 导出=表头+行(共 ${evCsv.split("\n").length - 1} 行)`);
  const evBad = await fetch(`${base}/panel/events?scope=bogus`, { headers: ADMIN });
  ok(evBad.status === 400, `events?scope=bogus=400(got ${evBad.status})`);
}

// 5) issue#236 越权形状:chat 降权主体(mallory,本票 user=bob)——403/404 且响应体不含工单内容。
{
  const h = { "x-test-principal": "mallory:chat" };
  const tr = await fetch(`${base}/panel/trace?ticket=${ticketId}`, { headers: h });
  const trBody = await tr.text();
  ok(tr.status === 403 && !trBody.includes(ticketId) && !trBody.includes("审计探针任务"), `trace 他票=403 且体不含票内容(got ${tr.status})`);
  const dec = await fetch(`${base}/panel/decisions?subject=ticket:${ticketId}`, { headers: h });
  const decBody = await dec.text();
  ok(dec.status === 403 && !decBody.includes(ticketId) && !decBody.includes("to:bob"), `decisions 他票=403 且体不含决策内容(got ${dec.status})`);
  const ev = await (await fetch(`${base}/panel/events?scope=all`, { headers: h })).json();
  ok(ev.groups.every((g) => !g.subject.includes(ticketId)), `events?scope=all 外主体:不泄漏他票事件(${JSON.stringify(ev.groups.map((g) => g.subject))})`);
}

srv.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("audit: all ok");
