// issue#87 P0 观测三件套验收(A1 全链 trace / A2 模型调用归因 / C1 effect 队列):
//   ① A1:GET /v1/admin/trace 回 {ticket, chain} 一条时间线——Event→Trigger→Ticket→Assignment→Report(+ledger)→出站,
//      kind 五词链+出站环齐全、ts 升序、无关事件不混入;im_notify 表缺席也 200(渠道侧懒建)。
//   ② A1:出站环 im_notify 节点出现后可顺藤摸瓜;查无票 404 {error},缺 ticket 400。
//   ③ A2:GET /v1/admin/usage/attrib 按 ticket / gw_request_id 归因——purpose 直答「哪个环节」,alias/class/amount 对得上账。
//   ④ C1:GET /v1/admin/effects 队列面——失败态含重试计数,updated_at 恒 null,status 过滤 + limit/offset 分页 + total。
//   ⑤ admin 门:普通票(chat)/降权票(panel)打三端点一律 403(#77 聚合面对降权主体关闭)。
//   ⑥ 出口脱敏:三端点回包不含明文密钥与其派生形式,命中处变 [REDACTED:*]。
//   ⑦ A1 触发→多票(issue#87):一次队列裁决派生两张票,各留一条指向源队列 ID 的本票事件
//      (带裁决者+摘要),两票追得到源头;同时到达的无关事件/无关触发不进包;ignore/直答只留触发侧。
//   ⑧ A2 调用↔回合(issue#87):可信调用路径把「回合或触发 ID ↔ gw_request_id」映射落账
//      (usage_ledger.turn_ref)——同人同渠道并发两次各归各回合,过滤/送审调用各归各触发,历史缺失=未关联。
// 启动方式参考 tools/logs-tail-test.mjs(createGwServer + admin 面 + 真 HTTP)。自含、确定性,CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, formatTrigger, triggerUser, triggerChannel } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { Router } from "../packages/router/src/router.ts";
import { Triage } from "../packages/router/src/triage.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const SECRET = "sk-TESTSECRET1234567890abcdef";
const stateDir = mkdtempSync(join(tmpdir(), "cospi-observability-test-"));
const engine = new Engine(stateDir);

// ---- 造链:事件→建单→执行→模型调用→出站(一条真实链路;文本故意夹带密钥,验出口脱敏) ----
const { ticketId, triggerId, assignmentId } = engine.submit({
  text: `排障探针任务 ${SECRET}`,
  trigger: "@local/im/alice",
  alias: "worker",
});
engine.markAssignmentStarted(assignmentId, join(stateDir, "work"), join(stateDir, "session"), null);
engine.finishAssignment(assignmentId, true, { result: `完成 ${SECRET}`, tokensIn: 10, tokensOut: 5, cost: 0.42 });
engine.emit("probe.note", `ticket:${ticketId}`, { note: `事件载荷 ${SECRET}` });
engine.emit("probe.foreign", "ticket:tkt-unrelated", { note: "无关票事件,禁混入" });

// 模型调用归因:router/过滤/执行/外部自报各一笔(gw-1 无票、model_id 夹密钥验脱敏)。
const iso = () => new Date().toISOString();
const led = (id, over) => ({
  gw_request_id: id, ts: iso(), trigger: "@local/im/alice", identity: "alice", consumer: null, purpose: "worker",
  ticket: null, assignment: null, provider: "p", model_id: "m-small", model_class: "s",
  tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "gateway",
  status: "ok", latency_ms: 5, http_status: 200, cost: 0.01, ...over,
});
engine.recordLedger(led("gw-1", { purpose: "router", model_id: `m-router-${SECRET}`, model_class: "s", cost: 0.01 }));
engine.recordLedger(led("gw-2", { purpose: "filter", trigger: "@local/triage/system", identity: "system", consumer: null, cost: 0.02 }));
engine.recordLedger(led("gw-3", { purpose: "worker", ticket: ticketId, assignment: assignmentId, model_class: "l", cost: 0.4 }));
engine.recordLedger(led("gw-4", { purpose: "exec.external", ticket: ticketId, assignment: assignmentId, model_class: "l", transport: "external", basis: "reported_external", cost: 0.5 }));

// 出站 effect:失败态 + 重试计数 + last_error(夹密钥)——addEffect 落 pending,再把失败态写回(effects 行现成字段)。
engine.addEffect("im_notify", { ticketId, assignmentId, text: `出站载荷 ${SECRET}` });
const failRow = engine.db.$client.prepare("SELECT id FROM effects WHERE kind = 'im_notify'").get();
engine.db.$client.prepare("UPDATE effects SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?")
  .run(3, `im send failed: ${SECRET}`, failRow.id);

const server = createGwServer({
  config: { aliases: {} },
  reload: () => ({ aliases: {} }),
  recordLedger: () => {},
  auth: makeAuthGate(() => [], () => ({
    "admin-tok": { user: "root", scope: "admin" },
    "chat-tok": { user: "alice", scope: "chat" },
    "panel-tok": { user: "viewer", scope: "panel" },
  })),
  admin: (req, res, url) => adminRouter(engine, undefined, req, res, url),
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (path, token = "admin-tok") => {
  const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json() };
};

// ---- ① A1 全链时间线:五词链 + ledger + effect;ts 升序;无关事件不混入 ----
{
  const { status, body } = await get(`/v1/admin/trace?ticket=${ticketId}`);
  ok(status === 200, `①GET /v1/admin/trace = 200(got ${status})`);
  ok(body.ticket?.id === ticketId, "①ticket 为票面原始行");
  const chain = body.chain ?? [];
  ok(chain.length > 0 && chain.every((n) => typeof n.kind === "string" && typeof n.id === "string" && typeof n.ts === "string" && typeof n.summary === "string"), "①chain 节点 {kind,id,ts,summary} 形制");
  ok(chain.every((n, i) => i === 0 || chain[i - 1].ts <= n.ts), "①chain 按 ts 升序");
  const kinds = new Set(chain.map((n) => n.kind));
  for (const k of ["event", "trigger", "ticket", "assignment", "report", "ledger", "effect"]) {
    ok(kinds.has(k), `①kind ${k} 在链上`);
  }
  ok(chain.some((n) => n.kind === "trigger" && n.id === triggerId), "①trigger 节点=来源 trigger 行");
  ok(chain.some((n) => n.kind === "assignment" && n.id === assignmentId), "①assignment 节点=派遣行");
  const ledger = chain.filter((n) => n.kind === "ledger");
  ok(ledger.length === 2 && ledger.map((n) => n.id).sort().join(",") === "gw-3,gw-4", "①ledger 节点=本票两笔账(gw-3/gw-4)");
  ok(ledger.every((n) => typeof n.detail?.purpose === "string" && n.detail.purpose.length > 0), "①ledger 节点直答 purpose 环节");
  ok(!JSON.stringify(body).includes("tkt-unrelated"), "①无关票事件不混入链");
}

// ---- ② A1 出站环 + 缺表路径 + 404/400 ----
{
  // im_notify 表由渠道侧懒建:建表前 trace 照样 200(出站环少一节,不报错)。
  engine.db.$client.exec("CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, sent_ts TEXT, claim_ts TEXT, PRIMARY KEY(ticket_id, assignment_id))");
  engine.db.$client.prepare("INSERT INTO im_notify(ticket_id, assignment_id, sent_ts, claim_ts) VALUES(?,?,?,?)")
    .run(ticketId, assignmentId, new Date().toISOString(), new Date().toISOString());
  const { body } = await get(`/v1/admin/trace?ticket=${ticketId}`);
  ok(body.chain.some((n) => n.kind === "im_notify" && n.id === `${ticketId}:${assignmentId}`), "②出站环 im_notify 节点可顺藤摸瓜");
  const eff = body.chain.find((n) => n.kind === "effect" && n.detail?.kind === "im_notify");
  ok(!!eff && eff.detail.status === "failed" && eff.detail.attempts === 3, "②effect 节点带失败态与重试计数(attempts=3)");
  const miss = await get("/v1/admin/trace?ticket=tkt-nope");
  ok(miss.status === 404 && typeof miss.body.error === "string", `②查无票 404 {error}(got ${miss.status})`);
  const bare = await get("/v1/admin/trace");
  ok(bare.status === 400 && typeof bare.body.error === "string", `②缺 ticket 400(got ${bare.status})`);
}

// ---- ③ A2 调用归因:purpose 直答环节,gw_request_id ↔ turn ↔ ticket 对得上 ----
{
  const byTicket = await get(`/v1/admin/usage/attrib?ticket=${ticketId}`);
  ok(byTicket.status === 200 && Array.isArray(byTicket.body.entries), `③GET /v1/admin/usage/attrib?ticket= = 200(got ${byTicket.status})`);
  const entries = byTicket.body.entries;
  ok(entries.length === 2 && entries.map((e) => e.gw_request_id).sort().join(",") === "gw-3,gw-4", "③按票归因回本票两笔(gw-3/gw-4)");
  const w = entries.find((e) => e.gw_request_id === "gw-3");
  ok(w.purpose === "worker" && w.turn === assignmentId && w.ticket === ticketId, "③一笔 usage 直答哪个环节(purpose=worker)哪个回合(turn=assignment)");
  ok(w.alias === "worker" && w.class === "l" && w.amount === 0.4, "③alias/class/amount 与票面、台账对得上");
  const ext = entries.find((e) => e.gw_request_id === "gw-4");
  ok(ext.basis === "reported_external", "③两本账口径 basis=reported_external 不混算");
  const byGw = await get("/v1/admin/usage/attrib?gw_request_id=gw-3");
  ok(byGw.body.entries.length === 1 && byGw.body.entries[0].gw_request_id === "gw-3", "③按 gw_request_id 归因命中单笔");
  const both = await get(`/v1/admin/usage/attrib?ticket=${ticketId}&gw_request_id=gw-1`);
  ok(both.body.entries.length === 0, "③双条件=与关系(gw-1 无票不命中)");
  const none = await get("/v1/admin/usage/attrib");
  ok(none.status === 400 && typeof none.body.error === "string", `④缺过滤条件 400(got ${none.status})`);
}

// ---- ④ C1 effect 队列:失败态含重试计数,status 过滤 + 分页 ----
{
  const { status, body } = await get("/v1/admin/effects");
  ok(status === 200 && Array.isArray(body.rows), `④GET /v1/admin/effects = 200(got ${status})`);
  ok(typeof body.total === "number" && typeof body.limit === "number" && typeof body.offset === "number", "④total/limit/offset 在包里");
  ok(body.total >= 3 && body.rows.length >= 3, `④三条效果行在队(launch_worker/deliver_report/im_notify,got total=${body.total})`);
  const failed = body.rows.find((r) => r.status === "failed");
  ok(!!failed && failed.kind === "im_notify", "④失败态可见");
  ok(failed.retries === 3 && typeof failed.attempts === "number" && failed.attempts === 3, `④失败态含重试计数 retries=3(got ${failed?.retries})`);
  ok(typeof failed.last_error === "string" && failed.last_error.length > 0, "④失败态带 last_error");
  ok(failed.updated_at === null, "④updated_at 恒 null(effects 无更新时间列)");
  ok(failed.target === ticketId, "④target 出自载荷 ticketId");
  const onlyFailed = await get("/v1/admin/effects?status=failed");
  ok(onlyFailed.body.rows.length === 1 && onlyFailed.body.total === 1 && onlyFailed.body.rows[0].status === "failed", "④status=failed 过滤只回失败行");
  const pending = await get("/v1/admin/effects?status=pending");
  ok(pending.body.rows.length >= 2 && pending.body.rows.every((r) => r.status === "pending"), "④status=pending 过滤不掺失败行");
  const p1 = await get("/v1/admin/effects?limit=1&offset=0");
  const p2 = await get("/v1/admin/effects?limit=1&offset=1");
  ok(p1.body.rows.length === 1 && p2.body.rows.length === 1 && p1.body.rows[0].id !== p2.body.rows[0].id, "④limit/offset 分页换行");
  ok(p1.body.total === body.total, "④分页不改 total");
}

// ---- ⑤ admin 门:普通票/降权票打三端点一律 403(#77 聚合面对降权主体关闭) ----
for (const tok of ["chat-tok", "panel-tok"]) {
  for (const path of [`/v1/admin/trace?ticket=${ticketId}`, "/v1/admin/usage/attrib?ticket=x", "/v1/admin/effects"]) {
    const { status, body } = await get(path, tok);
    ok(status === 403 && typeof body.error === "string", `⑤${tok} 打 ${path.split("?")[0]} = 403(got ${status})`);
  }
}

// ---- ⑥ 出口脱敏:明文密钥与其派生形式不出进程 ----
for (const path of [`/v1/admin/trace?ticket=${ticketId}`, `/v1/admin/usage/attrib?gw_request_id=gw-1`, "/v1/admin/effects?status=failed"]) {
  const { body } = await get(path);
  const raw = JSON.stringify(body);
  ok(!raw.includes(SECRET), `⑥${path.split("?")[0]} 回包不含明文密钥`);
  ok(!raw.includes(Buffer.from(SECRET).toString("base64")), `⑥${path.split("?")[0]} 回包不含密钥 base64 派生形式`);
  ok(raw.includes("[REDACTED"), `⑥${path.split("?")[0]} 命中处变 [REDACTED:*]`);
}

// ---- ⑦ A1:一次触发→两张派生票,各留 ticket.sourced 本票事件指向源队列;无关事件不进包 ----
// ⑧ A2:关联键(usage_ledger.turn_ref)由可信调用路径落账。本地模型桩(OpenAI 兼容,零出网):
// 过滤器一词应答 YES;Router 首轮连打两次 submit_task 建两票,次轮/直答零工具收尾。
let stubMode = "plain";
let toolRound = 0;
const upstream = createServer(async (req, res) => {
  const bufs = [];
  for await (const c of req) bufs.push(c);
  let body = {};
  try { body = JSON.parse(Buffer.concat(bufs).toString("utf8") || "{}"); } catch { /* 裸体按空 */ }
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
  let message;
  let finish = "stop";
  if (body.max_tokens === 6) {
    message = { role: "assistant", content: "YES" }; // 廉价过滤器:max_tokens=6 一词应答
  } else if (stubMode === "tool" && toolRound++ === 0) {
    finish = "tool_calls";
    message = {
      role: "assistant", content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "submit_task", arguments: JSON.stringify({ text: "任务A:生成周报" }) } },
        { id: "c2", type: "function", function: { name: "submit_task", arguments: JSON.stringify({ text: "任务B:核对账目" }) } },
      ],
    };
  } else {
    message = { role: "assistant", content: "已处理" };
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "stub", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: finish }], usage }));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
// 独立网关实例:真计量收口(账行由网关落),关联键由可信调用路径回填;不带鉴权=自报归因原样入账。
const gw2 = createGwServer({
  config: {
    default_alias: "cheap",
    aliases: { cheap: { base: `http://127.0.0.1:${upstream.address().port}/v1`, key: "k", model: "m", class: "s", transport: "local", cost_per_1k_in: 0.01, cost_per_1k_out: 0.01 } },
  },
  reload: () => ({ aliases: {} }),
  recordLedger: (rec) => engine.recordLedger(rec),
});
await new Promise((r) => gw2.listen(0, "127.0.0.1", r));
const gw2Url = `http://127.0.0.1:${gw2.address().port}/v1`;
const router = new Router({ engine, db: engine.db, gwBaseUrl: gw2Url, alias: "cheap", maxSteps: 4 });
const triage = new Triage(engine, router, { gwBaseUrl: gw2Url, filterAlias: "cheap", rules: [{ match: "垃圾广告", action: "ignore" }] });
const queueRow = (id) => engine.db.$client.prepare("SELECT * FROM trigger_queue WHERE id = ?").get(id);

// issue#108 双轨:点名(@)走实时轨立即路由;无点名批量轨攒窗——本场景要即时派生,须点名。
const q = engine.addTrigger({ source: "webhook", kind: "message", text: "@cospi 帮我做两件事" });
const o = engine.addTrigger({ source: "webhook", kind: "message", text: "垃圾广告一条" });
engine.emit("probe.foreign", "ticket:tkt-unrelated", { note: "同时到达的无关事件,禁进包" });
stubMode = "tool";
toolRound = 0;
await triage.tick(); // 一次裁决连续两次 submit_task → 两张派生票;无关触发被规则吞掉
{
  const qr = queueRow(q.triggerId);
  const derived = engine.db.$client.prepare("SELECT id, title FROM ticket WHERE trigger = '@local/trigger/system' ORDER BY created_ts, id").all();
  ok(derived.length === 2, `⑦一次触发派生两张工单(got ${derived.length})`);
  const [tA, tB] = derived;
  ok(!!qr && qr.status === "routed" && qr.ticket_id === tA.id, "⑦首票字段兼容(trigger_queue.ticket_id=首张派生票)");
  for (const [tk, name] of [[tA, "票A"], [tB, "票B"]]) {
    const b = engine.auditBundle(tk.id);
    const src = b.events.filter((e) => e.type === "ticket.sourced");
    ok(src.length === 1, `⑦${name} 恰一条指向源队列的本票事件`);
    const d = src.length ? JSON.parse(src[0].data ?? "{}") : {};
    ok(d.queue === q.triggerId, `⑦${name} 本票事件指向源队列 ID(带裁决者+摘要)`);
    ok(typeof d.verdict_by === "string" && d.verdict_by.length > 0 && typeof d.verdict === "string" && d.verdict.length > 0, `⑦${name} 事件带裁决者与摘要`);
    ok(!JSON.stringify(b).includes("tkt-unrelated"), `⑦${name} 同时到达的无关事件不进包`);
    ok(!JSON.stringify(b).includes(o.triggerId), `⑦${name} 无关触发的事件不进包`);
  }
  ok(derived.every((t) => engine.auditBundle(t.id).events.some((e) => e.type === "ticket.sourced" && JSON.parse(e.data ?? "{}").queue === q.triggerId)), "⑦两票都能追到源头");
}
{
  const or = queueRow(o.triggerId);
  ok(!!or && or.status === "ignored" && or.verdict_by === "rule" && or.ticket_id === null, "⑦ignore 无派单:裁决留触发侧,不写票面");
  stubMode = "plain";
  const d = engine.addTrigger({ source: "webhook", kind: "message", text: "@cospi 现在几点" });
  await triage.tick(); // 过滤 YES→Router 直答零派单
  const dr = queueRow(d.triggerId);
  const named = engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type = 'ticket.sourced' AND data LIKE ?").get(`%${d.triggerId}%`);
  ok(!!dr && dr.status === "routed" && dr.ticket_id === null && !!dr.verdict, "⑦直接回答保留在触发侧");
  ok(named.n === 0, "⑦直答不产生票面事件");
}

// ---- ⑧ A2:同人同渠道并发两次调用,两笔账各归各回合(关联键实测);过滤/送审各归各触发 ----
{
  const [r1, r2] = await Promise.all([
    router.chat({ session: "s1", user: "alice", channel: "im" }, "查一下 A"),
    router.chat({ session: "s2", user: "alice", channel: "im" }, "查一下 B"),
  ]);
  ok(!!r1.turn && !!r2.turn && r1.turn !== r2.turn, `⑧并发两回合各有回合 ID(${r1.turn} vs ${r2.turn})`);
  const rows = engine.db.$client.prepare("SELECT * FROM usage_ledger WHERE turn_ref IN (?, ?)").all(r1.turn, r2.turn);
  ok(rows.length === 2 && rows.some((r) => r.turn_ref === r1.turn) && rows.some((r) => r.turn_ref === r2.turn), "⑧两笔账各归各回合(关联键实测)");
  // issue#321:账行主体=trigger(哪来:身份段+道)与 consumer(为谁);user/channel 列已退场。
  ok(rows.every((r) => triggerUser(r.trigger) === "alice" && triggerChannel(r.trigger) === "im"), "⑧同人同渠道不混账");
  ok(rows.every((r) => r.ticket === null && r.turn_ref !== null), "⑧允许无票调用:无票同样入键");
  const qr = engine.db.$client.prepare("SELECT purpose, turn_ref, ticket FROM usage_ledger WHERE turn_ref = ?").all(q.triggerId);
  ok(qr.length >= 3 && qr.every((r) => r.turn_ref === q.triggerId), `⑧各归各触发:同一触发的 ${qr.length} 笔调用全挂源队列 ID`);
  ok(new Set(qr.map((r) => r.purpose)).has("filter") && new Set(qr.map((r) => r.purpose)).has("router"), "⑧过滤与送审调用都入键");
  ok(engine.db.$client.prepare("SELECT turn_ref FROM usage_ledger WHERE gw_request_id = 'gw-1'").get().turn_ref === null, "⑧历史账无键=明确未关联");
}

// ---- ⑨ issue#236:/v1/admin/trace?trace=N(assignment 节点带 trace 数组)+ /v1/admin/ticket?track=N(data.tool_trace);门形状不变 ----
{
  engine.logTool(assignmentId, 1, "read", true, 7);
  engine.logTool(assignmentId, 2, "bash", false, null);
  const { status, body } = await get(`/v1/admin/trace?ticket=${ticketId}&trace=5`);
  const asgNode = body.chain.find((n) => n.kind === "assignment");
  ok(status === 200 && asgNode && asgNode.trace?.length === 2, `⑨trace=5:assignment 节点带 trace 数组(got ${status})`);
  const tk = await get(`/v1/admin/ticket?id=${ticketId}&track=5`);
  ok(tk.status === 200 && tk.body.data?.tool_trace?.[assignmentId]?.length === 2, `⑨track=5:data.tool_trace 非空(got ${tk.status})`);
  const denied = await get(`/v1/admin/trace?ticket=${ticketId}&trace=5`, "chat-tok");
  ok(denied.status === 403 && !JSON.stringify(denied.body).includes(ticketId), `⑨chat 主体打 trace=5 仍 403(admin 门形状不变)`);
  const foreignId = engine.submit({ text: "外主探针任务", user: "carol", channel: "im", alias: "worker" }).ticketId;
  const foreign = await get(`/v1/admin/ticket?id=${foreignId}&track=5`, "chat-tok");
  ok(foreign.status === 404 && !JSON.stringify(foreign.body).includes(foreignId), `⑨chat 主体打他 user 票=404 且体不含票内容(got ${foreign.status})`);
}

server.close();
gw2.close();
upstream.close();
engine.db.$client.close();
rmSync(stateDir, { recursive: true, force: true });
if (failures) {
  console.error(`observability-test: ${failures} 处失败`);
  process.exit(1);
}
console.log("observability-test: 全部通过");
