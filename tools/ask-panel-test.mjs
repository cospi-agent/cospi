// issue#96 §1/§2 问一问与分权随行验收(自含、确定性、ok() 计分;真链:mountPanel POST /panel/ask
//   + 真网关计量(modelgw 落账)+ 进程内执行体(五词链);不跑全仓套,不动 ci.yml,新测试由集成者登记):
//   ① admin 问「这周 token 花哪了」→ 建票执行 → 结论带数据回贴,票可回溯全链(触发/建票/派遣/
//      台账 purpose=analysis/报告/送达幂等键,且与 #87 全链视图 /v1/admin/trace 同源);
//   ② 普通 token 问他人数据 → 结构化拒绝 + 可行动原因;零模型调用、零他人数据(指代词同样拒);
//   ③ 同问本人 → 正常作答,两本账分列数据回贴;
//   ④ 结论零他人数据泄漏(含聚合数字;两本账口径都查)——模型回声即证:裁剪发生在进 prompt 之前,
//      连模型看到的面都没有他人数字,结论无从泄漏(分权结构性成立,不依赖模型自觉);
//   ⑤ 建票归属=提问者(trigger 身份段/consumer,台账归因同源)。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, triggerUser } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const stateDir = mkdtempSync(join(tmpdir(), "cospi-ask-panel-test-"));
const engine = new Engine(stateDir);

// ---- 造数:两本账分列夹具(distinctive 数字供泄漏断言)——alice 本人 vs bob 他人 ----
const iso = () => new Date().toISOString();
const led = (id, over) => ({
  gw_request_id: id, ts: iso(), trigger: "@local/im/alice", identity: "alice", consumer: "alice", purpose: "worker",
  ticket: null, assignment: null, provider: "p", model_id: "m-small", model_class: "s",
  tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "gateway",
  status: "ok", latency_ms: 5, http_status: 200, cost: 0.01, basis: "settled", ...over,
});
engine.recordLedger(led("seed-a1", { purpose: "worker", tokens_in: 4321, tokens_out: 210, cost: 1.23 }));
engine.recordLedger(led("seed-a2", { purpose: "exec.external", basis: "reported_external", transport: "external", tokens_in: 555, tokens_out: 50, cost: 0.55 }));
engine.recordLedger(led("seed-b1", { trigger: "@local/im/bob", identity: "bob", consumer: "bob", purpose: "worker", tokens_in: 424242, tokens_out: 999, cost: 7.77 }));
engine.recordLedger(led("seed-b2", { trigger: "@local/im/bob", identity: "bob", consumer: "bob", purpose: "exec.external", basis: "reported_external", transport: "external", tokens_in: 8888, tokens_out: 888, cost: 8.88 }));

// ---- 上游模型:回声 mock(把入模 prompt 原样回吐——回声里没有=进 prompt 的就没有,④ 的结构性证据) ----
let modelCalls = 0;
const upstream = createServer(async (req, res) => {
  const bufs = [];
  for await (const c of req) bufs.push(c);
  modelCalls++;
  const body = JSON.parse(Buffer.concat(bufs).toString("utf8") || "{}");
  const echo = (Array.isArray(body.messages) ? body.messages : []).map((m) => String(m?.content ?? "")).join("\n");
  const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: "stub", object: "chat.completion", created: 0, model: "mock-echo",
    choices: [{ index: 0, message: { role: "assistant", content: `【模型回声】\n${echo}` }, finish_reason: "stop" }],
    usage,
  }));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));

// ---- 服务:mountPanel(/panel/ask)+ adminRouter(/v1/admin/trace,全链视图同源)+ 真网关计量 ----
const panel = mountPanel(engine);
const server = createGwServer({
  config: {
    default_alias: "analysis",
    aliases: { analysis: { base: `http://127.0.0.1:${upstream.address().port}/v1`, key: "k", model: "mock-echo", class: "s", transport: "gateway", cost_per_1k_in: 1, cost_per_1k_out: 1 } },
  },
  reload: () => ({ aliases: {} }),
  recordLedger: (rec) => engine.recordLedger(rec),
  auth: makeAuthGate(() => [], () => ({
    "admin-tok": { user: "root", scope: "admin" },
    "chat-tok": { user: "alice", scope: "chat" },
    "panel-tok": { user: "viewer", scope: "panel" },
  })),
  admin: (req, res, url) => panel(req, res, url) || adminRouter(engine, undefined, req, res, url),
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const ask = async (text, token) => {
  const r = await fetch(`${base}/panel/ask`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  return { status: r.status, body: await r.json() };
};
const effectKeys = () => engine.db.$client.prepare("SELECT once_key FROM effects WHERE kind = 'deliver_report'").all().map((r) => r.once_key);

// ================= ① admin 问「这周 token 花哪了」:建票执行 → 结论带数据回贴,全链可回溯 =================
console.log("① admin 带数据回贴 + 票可回溯全链");
{
  const before = modelCalls;
  const r = await ask("这周 token 花哪了", "admin-tok");
  ok(r.status === 200, `POST /panel/ask = 200(got ${r.status})`);
  ok(r.body.refused === false, "①非拒绝,正常作答");
  ok(r.body.conclusion.includes("4321") && r.body.conclusion.includes("424242"), "①结论带数据回贴(admin 全量:本人+他人账行)");
  ok(modelCalls === before + 1, "①执行链真调了一次模型(入模即答)");
  const t = engine.getTicket(r.body.ticket_id);
  ok(!!t && triggerUser(t.trigger) === "root" && t.kind === "analysis", "①建票=analysis 票种,归属提问者(root)");
  ok(t.stage === "ready", `①当轮收口 ready(got ${t.stage})`);
  ok(t.report === r.body.conclusion, "①结论回贴=票报告同文(挂票下)");
  // 全链:触发/建票/派遣/台账/报告/事件(审计包原始行)
  const b = engine.auditBundle(t.id);
  ok(!!b.ticket?.origin_trigger, "①触发(trigger)行在链上");
  ok(b.assignments.length === 1, "①派遣(executor)行在链上");
  const asg = b.assignments[0];
  ok(asg.status === "done" && asg.tokens_in === 100 && asg.tokens_out === 50, "①花多少 token 落在派遣行(100/50)");
  const rows = b.ledger.filter((l) => l.purpose === "analysis");
  ok(rows.length === 1 && rows[0].ticket === t.id && rows[0].assignment === asg.id, "①台账 purpose=analysis,按票/派遣可追");
  ok(rows[0].tokens_in === 100 && rows[0].basis === "settled", "①模型开销入 settled 账(网关实测)");
  ok(b.events.some((e) => e.type === "ticket.created"), "①建票事件留痕");
  ok(b.timeline.map((s) => s.stage).join(">").includes("working"), "①阶段流水含 working(执行体真跑了)");
  ok(effectKeys().includes(`deliver:${t.id}:${asg.id}`), "①deliver_report once_key=同一次派遣至多一行(#89 语义)");
  // 与 #87 全链视图同源:/v1/admin/trace 一条时间线
  const tr = await (await fetch(`${base}/v1/admin/trace?ticket=${t.id}`, { headers: { authorization: "Bearer admin-tok" } })).json();
  const kinds = new Set((tr.chain ?? []).map((n) => n.kind));
  for (const k of ["trigger", "ticket", "assignment", "report", "ledger", "event", "effect"]) {
    ok(kinds.has(k), `①全链节点 ${k} 在 /v1/admin/trace 上`);
  }
  ok((tr.chain ?? []).some((n) => n.kind === "ledger" && n.detail?.purpose === "analysis"), "①全链视图直答 purpose=analysis(花在哪一环)");
}

// ================= ② 普通 token 问他人数据:结构化拒绝 + 可行动,零模型调用 =================
console.log("② 越权提问 → 拒绝可行动(具名他人 + 指代词)");
for (const q of ["bob 这周花了多少", "别人的用量是多少"]) {
  const before = modelCalls;
  const r = await ask(q, "chat-tok");
  ok(r.status === 200 && r.body.refused === true, `②「${q}」→ 结构化拒绝(非模糊裁剪)`);
  ok(r.body.conclusion.includes("拒绝") && r.body.conclusion.includes("可行动"), "②结论=拒绝+可行动原因");
  ok(r.body.conclusion.includes("admin"), "②可行动指路(admin 票面/改问本人)");
  ok(modelCalls === before, "②结构化拒绝零模型调用(不依赖模型自觉)");
  ok(!r.body.conclusion.includes("424242") && !r.body.conclusion.includes("7.77") && !r.body.conclusion.includes("8888") && !r.body.conclusion.includes("8.88"), "②拒绝结论零他人数字");
  const t = engine.getTicket(r.body.ticket_id);
  ok(!!t && triggerUser(t.trigger) === "alice" && t.report === r.body.conclusion, "②拒绝同样建票回贴(归属提问者)");
  ok(t.stage === "ready", "②拒绝=正常交付结论(不是错误态)");
  const b = engine.auditBundle(t.id);
  ok(b.ledger.every((l) => !l.tokens_in && !l.tokens_out && !l.cost), "②拒绝票零开销(明确零自报,不是未报)");
}

// ================= ③ 同问本人:正常作答,两本账分列回贴 =================
console.log("③ 同问本人 → 正常");
{
  const before = modelCalls;
  const r = await ask("我这周 token 花哪了", "chat-tok");
  ok(r.status === 200 && r.body.refused === false, "③本人提问正常作答");
  ok(r.body.conclusion.includes("4321") && r.body.conclusion.includes("1.23"), "③本人 settled 数据回贴");
  ok(r.body.conclusion.includes("555") && r.body.conclusion.includes("0.55"), "③本人 reported_external 数据回贴(两本账分列)");
  ok(modelCalls === before + 1, "③执行链真调了一次模型");
  const t = engine.getTicket(r.body.ticket_id);
  ok(!!t && triggerUser(t.trigger) === "alice" && t.stage === "ready" && t.report === r.body.conclusion, "③建票回贴照常(归属提问者)");
}

// ================= ④ 结论零他人数据泄漏(含聚合数字,双账口径;模型回声=入模面同证) =================
console.log("④ 零泄漏(含聚合数字,双账口径)");
{
  const rNamed = await ask("bob 这周花了多少", "chat-tok");
  const rOwn = await ask("我这周 token 花哪了", "chat-tok");
  const needles = ["424242", "7.77", "8888", "8.88", "9.00", "999"]; // 他人双账数字 + 跨用户聚合 9.00(1.23+7.77)
  for (const [label, conclusion] of [["越权拒绝", rNamed.body.conclusion], ["本人作答", rOwn.body.conclusion]]) {
    const leaked = needles.filter((n) => conclusion.includes(n));
    ok(leaked.length === 0, `④${label}结论零他人数字(含聚合数字;两本账都查)${leaked.length ? ` 泄漏:${leaked.join(",")}` : ""}`);
  }
  ok(!rOwn.body.conclusion.includes("bob"), "④本人作答连他人身份都不带");
  ok(rOwn.body.conclusion.includes("¥1.2300") && rOwn.body.conclusion.includes("¥0.5500"), "④本人合计=仅本人行(降权聚合口径)");
}

// ================= ⑤ 建票归属=提问者(票面 trigger/consumer 链路照常,台账归因同源) =================
console.log("⑤ 建票归属=提问者");
{
  const rRoot = await ask("这周 token 花哪了", "admin-tok");
  const tRoot = engine.getTicket(rRoot.body.ticket_id);
  ok(triggerUser(tRoot.trigger) === "root", "⑤admin 提问 → 票面 trigger 身份段=票面身份(root)");
  ok(engine.auditBundle(tRoot.id).ledger.every((l) => l.identity === "root"), "⑤台账归因=提问者(记账换不了人)");
  const rAlice = await ask("我这周 token 花哪了", "chat-tok");
  ok(triggerUser(engine.getTicket(rAlice.body.ticket_id).trigger) === "alice", "⑤普通提问 → 票面 trigger 身份段=提问者(alice)");
  const r403 = await ask("这周 token 花哪了", "panel-tok");
  ok(r403.status === 403 && typeof r403.body.error === "string", `⑤panel 只读票面不派单 403(got ${r403.status})`);
  const r405 = await fetch(`${base}/panel/ask`, { headers: { authorization: "Bearer admin-tok" } });
  ok(r405.status === 405, `⑤GET /panel/ask = 405(got ${r405.status})`);
}

server.close();
upstream.close();
engine.db.$client.close();
rmSync(stateDir, { recursive: true, force: true });
if (failures) {
  console.error(`ask-panel-test: ${failures} 处失败`);
  process.exit(1);
}
console.log("ask-panel-test: 全部通过");
