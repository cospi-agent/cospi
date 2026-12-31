// 对话回合落票验收(§4.1,与 chat-direct 守卫链配对):钉死「不入队但落回合票」整改的主链语义——
//   ① 一回合一票:kind='chat'、stage=ready、阶段流水 open→queued→working→ready,且不写触发队列;
//   ② 台账归因:usage_ledger purpose='router' 且 ticket/assignment/turn_ref 三者非空(调用↔回合可按票对账);
//   ③ 零投递副作用:deliver_report effect 0 行 + domain_events 无 worker-report(direct-false 抑制链);
//   ④ 派生票关联:submit_task 派生票 turn_ref=<本回合 turn>、parent_id IS NULL、priority 按工具参数(high→1);
//   ⑤ 失败回合:上游 500 → /v1/chat 502、票 stage='failed'、report_json.error 带 {kind,message}、仍零 deliver_report;
//   ⑥ worker 受控落票口 POST /v1/tickets(真 makeAuthGate 闸,不伪造票面):worker 白名单放行/幂等/限流/非 worker 403;
//   ⑦ 高优插队:tick 认领按 (priority desc, id) 出队(窗口=8 时高优行必被认领)+ effects.priority 透传 + 非法 priority fail-closed。
// 运行:node tools/chat-ticket-test.mjs(自含、确定性、假网关;CI 常跑)。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { triggerUser } from "../packages/core/src/trigger.ts";
import { Router } from "../packages/router/src/router.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const textResp = (content) => ({
  id: "c", object: "chat.completion", created: 0, model: "e",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const toolResp = (name, args) => ({
  id: "c", object: "chat.completion", created: 0, model: "e",
  choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_" + Math.random().toString(36).slice(2), type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const listenFree = () =>
  new Promise((r) => {
    const p = createServer();
    p.listen(0, "127.0.0.1", () => {
      const { port } = p.address();
      p.close(() => r(port));
    });
  });

// 单 daemon 形态:/v1/chat 走 adminRouter(真 routes.ts 入口),模型调用回环走**同一个**网关(真计量链),
// 网关上游 = 脚本化假上游(undef = 500)。principals 给定时 = 真 makeAuthGate 开启(白名单/403/401 可测)。
async function daemon({ script = [], principals = () => ({}) } = {}) {
  const upstream = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const resp = script.shift();
      if (resp === undefined || resp === null) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream exploded" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(resp));
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const state = mkdtempSync(join(tmpdir(), "chatt-"));
  const engine = new Engine(state);
  const daemonPort = await listenFree();
  const router = new Router({
    engine,
    db: engine.db,
    gwBaseUrl: `http://127.0.0.1:${daemonPort}/v1`,
    alias: "e",
  });
  const server = createGwServer({
    config: {
      default_alias: "e",
      aliases: { e: { base: `http://127.0.0.1:${upstream.address().port}/v1`, key: "k", model: "e", class: "s", transport: "local" } },
    },
    reload: () => ({ aliases: {} }),
    recordLedger: (rec) => engine.recordLedger(rec),
    auth: makeAuthGate(() => [], principals, { config: () => undefined, identityOf: () => null }),
    admin: (req, res, url) => adminRouter(engine, router, req, res, url),
  });
  await new Promise((r) => server.listen(daemonPort, "127.0.0.1", r));
  const base = `http://127.0.0.1:${daemonPort}`;
  const post = async (path, body, token) => {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const close = () => {
    server.close();
    server.closeAllConnections?.();
    upstream.close();
    upstream.closeAllConnections?.();
    engine.db.$client.close();
    rmSync(state, { recursive: true, force: true });
  };
  return { engine, server, base, post, close };
}
const chat = (d, message, opts = {}) => d.post("/v1/chat", { message, session: "s", channel: "chat", user: "local", ...opts });
const tickets = (engine, where = "") => engine.db.$client.prepare(`SELECT id, stage, kind, priority, turn_ref, parent_id, report, report_json FROM ticket ${where}`).all();
const ledgerRows = (engine) => engine.db.$client.prepare("SELECT purpose, ticket, assignment, turn_ref FROM usage_ledger WHERE purpose = 'router'").all();
const deliverCount = (engine) => engine.db.$client.prepare("SELECT COUNT(*) AS c FROM effects WHERE kind='deliver_report'").get().c;
const reportEventCount = (engine) => engine.db.$client.prepare("SELECT COUNT(*) AS c FROM domain_events WHERE type='worker-report'").get().c;

// ============ ① ② ③ 一回合一票 + 不入队 + 台账归因 + 零投递副作用(全链路 /v1/chat,单 daemon 形态) ============
console.log("① ② ③ 回合落票 + 不入队 + 台账归因 + 零投递(/v1/chat HTTP)");
{
  const d = await daemon({ script: [textResp("已答复"), textResp("再答一次")] });
  const r1 = await chat(d, "你好");
  ok(r1.status === 200 && typeof r1.body.reply === "string" && r1.body.reply.length > 0, `回合直答 200(got ${r1.status})`);
  ok(r1.body.ticket_id && r1.body.assignment_id, `响应体回带 ticket_id/assignment_id(got ${JSON.stringify({ t: r1.body.ticket_id, a: r1.body.assignment_id })})`);
  const t = d.engine.getTicket(r1.body.ticket_id);
  ok(t.kind === "chat", `回合票 kind=chat(got ${t.kind})`);
  ok(t.stage === "ready", `回合票当轮收口 ready(got ${t.stage})`);
  const hist = d.engine.db.$client.prepare("SELECT stage FROM stage_history WHERE ticket_id = ? ORDER BY id").all(r1.body.ticket_id).map((r) => r.stage);
  ok(hist.join(">") === "open>queued>working>ready", `阶段流水 open→queued→working→ready(got ${hist.join(">")})`);
  ok(d.engine.listTriggers(30).length === 0, `对话式不写触发队列(§13 及时性), got ${d.engine.listTriggers(30).length}`);
  const led = ledgerRows(d.engine);
  ok(led.length === 1 && led[0].purpose === "router", `台账 purpose=router 恰 1 行(got ${JSON.stringify(led)})`);
  ok(led[0].ticket === r1.body.ticket_id && led[0].assignment === r1.body.assignment_id && led[0].turn_ref === r1.body.turn, `台账 ticket/assignment/turn_ref 三者非空(按票/回合可对账)(got ${JSON.stringify(led[0])})`);
  ok(deliverCount(d.engine) === 0 && reportEventCount(d.engine) === 0, `零投递副作用:deliver_report=0 且无 worker-report(got ${deliverCount(d.engine)}/${reportEventCount(d.engine)})`);
  const r2 = await chat(d, "再问");
  const cnt = d.engine.db.$client.prepare("SELECT COUNT(*) AS c FROM ticket WHERE kind='chat'").get().c;
  ok(r2.status === 200 && cnt === 2, `第二回合再落一票(一回合一票,实有 ${cnt})`);
  ok(d.engine.listTriggers(30).length === 0, "两回合后触发队列仍为 0");
  d.close();
}

// ============ ④ 派生票关联:submit_task 派生链(turn_ref=回合 turn / parent NULL / priority 按参数) ============
console.log("④ 派生票:turn_ref=回合 turn、parent_id NULL、priority 按工具参数");
{
  const d = await daemon({ script: [toolResp("submit_task", { text: "整理季度报表", priority: "high" }), toolResp("submit_task", { text: "核对账单" }), textResp("已派单")] });
  const r = await chat(d, "派两个活");
  ok(r.status === 200, `工具链回合 200(got ${r.status})`);
  const kids = tickets(d.engine, "WHERE kind IS NULL");
  ok(kids.length === 2, `submit_task 派生 2 张子票(got ${kids.length})`);
  ok(kids.every((k) => k.turn_ref === r.body.turn), `子票 turn_ref=本回合 turn(got ${JSON.stringify(kids.map((k) => k.turn_ref))})`);
  ok(kids.every((k) => k.parent_id === null), "子票不挂树(parent_id NULL,决策 #2:不挂树不触发终态父票聚合)");
  ok(!!kids.find((k) => k.priority === 1) && !!kids.find((k) => k.priority === 0), `priority 按工具参数 high→1/缺省→0(got ${JSON.stringify(kids.map((k) => k.priority))})`);
  d.close();
}

// ============ ⑤ 失败回合:上游 500 → 502 + stage=failed + report_json.error{kind,message} + 零 deliver_report ============
console.log("⑤ 失败回合:502 + stage=failed + report_json.error{kind,message} + 零 deliver_report");
{
  const d = await daemon({ script: [null] });
  const r = await chat(d, "坏回合");
  ok(r.status === 502, `上游失败 → 502(got ${r.status})`);
  const t = tickets(d.engine, "WHERE stage='failed'")[0];
  ok(!!t, `失败回合有票可查且 stage=failed(got ${JSON.stringify(t ?? null)?.slice(0, 80)})`);
  const rj = t ? JSON.parse(t.report_json ?? "{}") : {};
  ok(rj.error && typeof rj.error.kind === "string" && typeof rj.error.message === "string", `report_json.error 带 {kind,message}(got ${JSON.stringify(rj.error)})`);
  ok(deliverCount(d.engine) === 0 && reportEventCount(d.engine) === 0, "失败回合同样零 deliver_report/worker-report");
  d.close();
}

// ============ ⑥ worker 受控落票口 POST /v1/tickets(真鉴权闸:白名单放行 + 票面归属 + 幂等 + 限流) ============
console.log("⑥ POST /v1/tickets:worker 白名单/票面归属/幂等/限流/非 worker 拒");
{
  // 真闸 + 真绑定:worker 票面的 assignment 必须绑在**网关引擎自己**的 engine 上
  // (adminRouter 用 getAssignment(principal.assignment) 查不到 = 403 fail-closed,不凭空造无主票)。
  let principals = {};
  const d = await daemon({ principals: () => principals });
  const host = d.engine.submit({ text: "母票:巡检仓库", trigger: "@local/cli/w1", consumer: "w1" });
  principals = {
    "wk-tok": { user: "w1", scope: "worker", assignment: host.assignmentId },
    "wk-free": { user: "w2", scope: "worker" },
    "chat-tok": { user: "alice", scope: "chat" },
  };
  const anon = await d.post("/v1/tickets", { text: "x" });
  ok(anon.status === 401, `匿名 401(真闸必鉴权;与 setPrincipal 伪造绕开的旧口径分手)(got ${anon.status})`);
  const chatTok = await d.post("/v1/tickets", { text: "x" }, "chat-tok");
  ok(chatTok.status === 403, `chat 票面 403(派单面对非 worker 关闭;自报 user=alice 也不采信)(got ${chatTok.status})`);
  const freeTok = await d.post("/v1/tickets", { text: "x" }, "wk-free");
  ok(freeTok.status === 403, `worker 票面无 assignment 绑定 403(无归属上下文拒建无主票)(got ${freeTok.status})`);
  const badKind = await d.post("/v1/tickets", { text: "x", kind: "analysis" }, "wk-tok");
  ok(badKind.status === 400, `kind 白名单外 400(got ${badKind.status})`);
  const c1 = await d.post("/v1/tickets", { text: "派生:收拾 CI 缓存", user: "mallory" }, "wk-tok");
  ok(c1.status === 201, `worker 落票 201(合法落票口)(got ${c1.status})`);
  const derived = d.engine.getTicket(c1.body.ticket_id);
  ok(triggerUser(derived.trigger) === "w1", `trigger 身份段强制取票面=w1,body 自报「mallory」作废(got ${derived?.trigger})`);
  ok(derived.kind === "task" && derived.turn_ref === `${host.assignmentId}:${derived.turn_ref.slice(host.assignmentId.length + 1)}` && derived.turn_ref.length === host.assignmentId.length + 17, `幂等键=<assignment>:<sha256(text) 前16位>(got ${derived?.turn_ref})`);
  const dup = await d.post("/v1/tickets", { text: "派生:收拾 CI 缓存" }, "wk-tok");
  ok(dup.status === 200 && dup.body.deduped === true && dup.body.ticket_id === c1.body.ticket_id, `同文重放=200 {ok, ticketId, deduped:true} 命中原票(got ${dup.status})`);
  const batch = [];
  for (let i = 0; i < 20; i++) batch.push(await d.post("/v1/tickets", { text: `批处理任务 ${i} ${Math.random().toString(36).slice(2)}` }, "wk-tok"));
  const created = batch.filter((r) => r.status === 201).length;
  const limited = batch.filter((r) => r.status === 429).length;
  ok(created === 19 && limited === 1, `限流:同票面 60s 窗口 ≤20(新建 19+此前 1=20 放行,第 21 笔 429)(got 201×${created} + 429×${limited})`);
  d.close();
}

// ============ ⑦ 高优插队:tick 认领 (priority desc, id);priority 透传;非法档 fail-closed ============
console.log("⑦ 高优插队:tick 认领排序 + effects.priority 透传 + 非法 priority 拒");
{
  const state = mkdtempSync(join(tmpdir(), "chatt-prio-"));
  const engine = new Engine(state);
  // 插队窗口:12 条普通(probe,priority 0)+ 2 条高优(1/2,后入=大 id)。tick 窗口 8:
  // 新序 (priority desc, id) → 2 高优 + 6 普通先进窗;旧序(纯 id)会把两条高优挤出窗口 ⇒ 下面两断言同时抓到回归。
  for (let i = 0; i < 12; i++) engine.addEffect("probe", { i }, `probe:${i}`);
  engine.addEffect("probe", { hi: true }, "probe:hi", 1);
  engine.addEffect("probe", { hi2: true }, "probe:hi2", 2);
  engine.tick();
  const pending = engine.db.$client.prepare("SELECT COUNT(*) AS c FROM effects WHERE kind='probe' AND status='pending'").get().c;
  const hiLeft = engine.db.$client.prepare("SELECT COUNT(*) AS c FROM effects WHERE kind='probe' AND priority > 0 AND status='pending'").get().c;
  ok(pending === 6, `认领窗口 8 行被认领(高优 2 + 普通 6;剩 6 条 pending,got ${pending})`);
  ok(hiLeft === 0, "两条高优效果必在认领窗内(旧纯 id 序=未认领→红)");
  // 透传:submit 的 priority 落到派工 effect(回合派工也吃插队档);非法档 fail-closed 抛。
  const hi = engine.submit({ text: "加急分析", kind: "chat", priority: 1 });
  const wp = engine.db.$client.prepare("SELECT priority FROM effects WHERE json_extract(payload,'$.ticketId') = ?").all(hi.ticketId);
  ok(wp.length === 1 && wp[0].priority === 1, `launch_worker 继承票面 priority=1(got ${JSON.stringify(wp)})`);
  let threw = false;
  try {
    engine.submit({ text: "坏档", priority: -1 });
  } catch {
    threw = true;
  }
  ok(threw, "priority 非法(负数)fail-closed 抛");
  ok(hi.assignmentId && engine.getTicket(hi.ticketId).parent_id === null, "回合票不挂树:parent_id NULL(决策 #2)");
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}

if (failures) {
  console.error(`chat-ticket: ${failures} 项失败`);
  process.exit(1);
}
console.log("chat-ticket: all ok");
