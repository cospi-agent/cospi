// issue#87 观测收尾四件验收(A5 OTLP 配置面板化 / B1 用量趋势对比 / B2 两本账对账 / C3 全局搜索)
// + 验收评论追加的票卡两本账 bug 修:
//   ① A5:GET/PUT /v1/admin/otlp/config——实测写配置(otlp.json 落盘)→ 状态回显 → 生效语义真(重启生效文案明示);
//      headers 只回键名零凭据;合并语义(未给字段沿用现值)。
//   ② A5:GET /v1/admin/otlp/status + 真 flush(mock collector)——三流各自游标/积压/失败计数/最近成功;
//      三流独立成败(单流 500 不拖垮他流游标前进);开关真实(metrics:false 即不发);侧车写入 best-effort 不抛。
//   ③ B1:GET /v1/admin/usage/compare——两等长周期对比、本地自然日界(00:30 归当日)、两本账分列不混算、分维 cur/prev/delta。
//   ④ B2:GET /v1/admin/usage/recon——逐日对账差额可见、recon.diff 事件展示、totals 分列不混算。
//   ⑤ C3:GET /v1/admin/search——搜 id 直达(direct)、关键词命中票/事件/日志三面、回包出口脱敏、缺 q 400。
//   ⑥ admin 门:chat/panel/worker 打全部六个新端点一律 403(#77 聚合面对降权主体关闭)。
//   ⑦ 票卡两本账 bug 修:卡片/详情/导出三面交叉断言——合计面(卡片不再回跨账 1.25)、分账面(0.25 实测/1.00 外报
//      在卡片/详情/导出三面一致)、三态显示(未报/明确零/未执行可辨,不再一律「0 调用 0 tok」)。
// 启动方式参考 tools/observability-test.mjs(createGwServer + adminRouter + mountPanel + 真 HTTP)。自含、确定性,CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, OtlpExporter } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter, recordOtlpFlush } from "../packages/cli/src/routes.ts";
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
const near = (a, b) => Math.abs(a - b) < 1e-9;

const SECRET = "sk-TESTSECRET1234567890abcdef";
const ROOT = new URL("..", import.meta.url).pathname;
const stateDir = mkdtempSync(join(tmpdir(), "cospi-obs-features-test-"));
const engine = new Engine(stateDir);

// ---- 本地日界夹具(engine.dayCost 同口径:本地零点切;ts 存 UTC ISO) ----
const localAt = (offsetDays, h, m) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  d.setHours(h, m, 0, 0);
  return d;
};
const dayStr = (offsetDays) => {
  const d = localAt(offsetDays, 12, 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// ---- 造链:A=双账夹具(0.25 实测/1.00 外报)、B=未报、C=明确零、D=未执行(exec external 无派遣)、R=对账双账日 ----
const tA = engine.submit({ text: "双账夹具任务", user: "alice", channel: "im", alias: "worker" });
const tB = engine.submit({ text: "外部执行未报账任务", user: "alice", channel: "im", alias: "worker" });
const tC = engine.submit({ text: "明确零任务", user: "alice", channel: "im", alias: "worker" });
const tD = engine.submit({ text: "未执行任务", user: "alice", channel: "im", alias: "worker", execHint: "external" });
const tR = engine.submit({ text: "对账双账日任务", user: "alice", channel: "im", alias: "worker" });

// A/B/C 走真实执行生命周期;B 已交付却零账行(=ticketUsage().unknown 1,票卡必须显示未报而不是 0 调用)。
engine.markAssignmentStarted(tA.assignmentId, join(stateDir, "work"), join(stateDir, "session"), null);
engine.finishAssignment(tA.assignmentId, true, { result: "完成", tokensIn: 5, tokensOut: 5, cost: 0.1 });
engine.markAssignmentStarted(tB.assignmentId, join(stateDir, "work"), join(stateDir, "session"), null);
engine.finishAssignment(tB.assignmentId, true, { result: "完成(未自报用量)", tokensIn: 0, tokensOut: 0, cost: 0 });
engine.markAssignmentStarted(tC.assignmentId, join(stateDir, "work"), join(stateDir, "session"), null);
engine.finishAssignment(tC.assignmentId, true, { result: "完成", tokensIn: 0, tokensOut: 0, cost: 0 });

const iso = (d) => d.toISOString();
// issue#321:账行票面主体=trigger(哪来,@<instance>/<lane>/<identity>)与 consumer(为谁);分维 user=身份段、channel=consumer。
const led = (id, over) => ({
  gw_request_id: id, ts: iso(new Date()), trigger: "@local/im/alice", consumer: "alice", purpose: "worker",
  ticket: null, assignment: null, provider: "p", model_id: "m-small", model_class: "s",
  tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "gateway",
  status: "ok", latency_ms: 5, http_status: 200, cost: 0.01, basis: "settled", ...over,
});
// 周期夹具(cur=近 7 本地日,prev=前 7 本地日;gw-old 超窗必须不计)。00:30 行验本地日界归当日。
engine.recordLedger(led("gw-a1", { ticket: tA.ticketId, assignment: tA.assignmentId, basis: "settled", cost: 0.25, tokens_in: 3, tokens_out: 2, ts: iso(localAt(0, 0, 30)) }));
engine.recordLedger(led("gw-a2", { ticket: tA.ticketId, assignment: tA.assignmentId, basis: "reported_external", cost: 1.0, tokens_in: 7, tokens_out: 3, purpose: "exec.external", transport: "external", ts: iso(localAt(0, 9, 0)) }));
engine.recordLedger(led("gw-c1", { ticket: tC.ticketId, assignment: tC.assignmentId, basis: "settled", cost: 0, tokens_in: 0, tokens_out: 0, ts: iso(localAt(0, 10, 0)) }));
engine.recordLedger(led("gw-r1", { ticket: tR.ticketId, basis: "settled", cost: 0.25, tokens_in: 1, tokens_out: 1, ts: iso(localAt(-1, 10, 0)) }));
engine.recordLedger(led("gw-r2", { ticket: tR.ticketId, basis: "reported_external", cost: 1.0, tokens_in: 2, tokens_out: 2, purpose: "exec.external", transport: "external", ts: iso(localAt(-1, 11, 0)) }));
engine.recordLedger(led("gw-p1", { trigger: "@local/cli/bob", consumer: "bob", purpose: "router", basis: "settled", cost: 0.05, ts: iso(localAt(-8, 10, 0)) }));
engine.recordLedger(led("gw-p2", { trigger: "@local/im/bob", consumer: "bob", purpose: "exec.external", transport: "external", basis: "reported_external", cost: 0.15, ts: iso(localAt(-9, 10, 0)) }));
engine.recordLedger(led("gw-old", { trigger: "@local/im/bob", consumer: "bob", purpose: "router", basis: "settled", cost: 9.99, ts: iso(localAt(-20, 10, 0)) }));

// C3 事件夹具(data 夹密钥验出口脱敏)+ recon.diff 事件夹具。
engine.emit("probe.needle", `ticket:${tA.ticketId}`, { note: `haystack-needle ${SECRET}` });
const needleEventId = engine.db.$client.prepare("SELECT MAX(id) AS m FROM domain_events").get().m;
engine.emit("recon.diff", "user:alice", { day: dayStr(-1), settled: 0.25, reported_external: 1.0, diff: -0.75 });

// C3 日志夹具(daemon.log 尾窗检索)。
writeFileSync(join(stateDir, "daemon.log"), ["boot ok", "hit log-needle-42 here", "HIT LOG-NEEDLE-42 UPPER", `secret line ${SECRET}`].join("\n") + "\n");

// ---- 服务:mountPanel(/panel/*) + adminRouter(/v1/*) 串联 ----
const panel = mountPanel(engine);
const server = createGwServer({
  config: { aliases: {} },
  reload: () => ({ aliases: {} }),
  recordLedger: () => {},
  auth: makeAuthGate(() => [], () => ({
    "admin-tok": { user: "root", scope: "admin" },
    "chat-tok": { user: "alice", scope: "chat" },
    "panel-tok": { user: "viewer", scope: "panel" },
    "worker-tok": { user: "w1", scope: "worker" },
  })),
  admin: (req, res, url) => panel(req, res, url) || adminRouter(engine, undefined, req, res, url),
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (path, token = "admin-tok") => {
  const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json() };
};
const put = async (path, body, token = "admin-tok") => {
  const r = await fetch(`${base}${path}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};

// ================= ⑦ 票卡两本账 bug 修:卡片/详情/导出三面交叉断言 =================
{
  const { status, body: state } = await get("/panel/state");
  ok(status === 200, `⑦GET /panel/state = 200(got ${status})`);
  const card = state.tickets.find((t) => t.id === tA.ticketId);
  // 合计面:卡片不再返回跨账合计 1.25(红线:两本账不混算)。
  ok(card && card.usage.cost === undefined, "⑦卡片不再有跨账合计字段(合计面)");
  ok(!JSON.stringify(card.usage).includes("1.25"), "⑦卡片回包不含合计 1.25(两本账不混算)");
  // 分账面:0.25 实测 / 1.00 外报。
  ok(card.usage.settled && near(card.usage.settled.cost, 0.25), `⑦卡片 settled=0.25(实有 ${card.usage.settled?.cost})`);
  ok(card.usage.reported_external && near(card.usage.reported_external.cost, 1.0), `⑦卡片 reported_external=1.00(实有 ${card.usage.reported_external?.cost})`);

  // 详情:同口径分账(ticketShow 的跨账 usage 已被分账视图覆盖)。
  const detail = (await get(`/panel/state?ticket=${tA.ticketId}`)).body.detail;
  ok(detail.usage.settled && near(detail.usage.settled.cost, 0.25) && near(detail.usage.reported_external.cost, 1.0), "⑦详情 usage 分账 0.25/1.00(分账面)");
  const bb = Object.fromEntries(detail.by_basis.map((b) => [b.basis, b.cost]));
  ok(near(bb.settled ?? -1, 0.25) && near(bb.reported_external ?? -1, 1.0), "⑦详情 by_basis 逐口径分列(分账面)");

  // 导出:审计包 jsonl 逐行带 basis,两本账分行不合并。
  const exp = await fetch(`${base}/panel/audit?ticket=${tA.ticketId}&format=jsonl`, { headers: { authorization: "Bearer admin-tok" } });
  const lines = (await exp.text()).trim().split("\n").map((l) => JSON.parse(l));
  const ledgerLines = lines.filter((l) => l.kind === "ledger");
  const byBasis = Object.fromEntries(ledgerLines.map((l) => [l.basis, l.cost]));
  ok(ledgerLines.length === 2 && near(byBasis.settled ?? -1, 0.25) && near(byBasis.reported_external ?? -1, 1.0), "⑦导出面 ledger 逐行分账 0.25/1.00(分账面)");
  ok(!lines.some((l) => l.kind === "ledger" && near(l.cost ?? -1, 1.25)), "⑦导出面无跨账合计行(合计面)");

  // 三态显示:未报 / 明确零 / 未执行 可辨,不再一律「0 调用 0 tok」。
  const cardB = state.tickets.find((t) => t.id === tB.ticketId);
  ok(cardB.usage.state === "unreported" && cardB.usage.unreported_calls === 1, `⑦未报态:已交付未报账 state=unreported unknown=1(实有 ${cardB.usage.state}/${cardB.usage.unreported_calls})`);
  const cardC = state.tickets.find((t) => t.id === tC.ticketId);
  ok(cardC.usage.state === "zero", `⑦明确零态:账行已报 0(实有 ${cardC.usage.state})`);
  const cardD = state.tickets.find((t) => t.id === tD.ticketId);
  ok(cardD.usage.state === "none", `⑦未执行态:无派遣无账(实有 ${cardD.usage.state})`);
  // 详情三态同口径(未报可见 UNKNOWN 计数,不并 0)。
  const detailB = (await get(`/panel/state?ticket=${tB.ticketId}`)).body.detail;
  ok(detailB.usage.state === "unreported" && detailB.usage.unreported_calls === 1, "⑦详情未报态同口径(UNKNOWN 不并 0)");
}

// ================= ① A5 配置面:写配置 → 状态回显 → 生效语义真 =================
{
  const { status, body } = await get("/v1/admin/otlp/config");
  ok(status === 200 && body.configured === false && body.config === null, "①未配置态:configured=false");
  ok(body.effective === "restart" && String(body.note).includes("重启"), "①生效语义明示:重启生效文案");

  const putRes = await put("/v1/admin/otlp/config", {
    endpoint: "http://127.0.0.1:9", // 先写占位,后面 mock collector 起来再换真端点
    traces: true,
    metrics: false,
    logs: true,
    interval_s: 30,
    service_name: "cospi-test",
    headers: { "x-secret": SECRET },
  });
  ok(putRes.status === 200 && putRes.body.ok === true, `①PUT 配置 = 200(got ${putRes.status})`);
  ok(putRes.body.effective === "restart" && String(putRes.body.note).includes("重启"), "①PUT 回包明示重启生效(不静默假装已生效)");
  ok(Array.isArray(putRes.body.header_keys) && putRes.body.header_keys.includes("x-secret"), "①headers 只回键名");
  ok(!JSON.stringify(putRes.body).includes(SECRET), "①回包零凭据(header 值不出进程)");

  // 实测写配置:otlp.json 落盘与提交一致。
  const onDisk = JSON.parse(readFileSync(join(stateDir, "otlp.json"), "utf8"));
  ok(onDisk.endpoint === "http://127.0.0.1:9" && onDisk.metrics === false && onDisk.service_name === "cospi-test", "①otlp.json 落盘=提交值(实测写配置)");

  // 状态回显:GET 复读=刚写的值。
  const echo = (await get("/v1/admin/otlp/config")).body;
  ok(echo.configured === true && echo.config.endpoint === "http://127.0.0.1:9" && echo.config.metrics === false && echo.config.interval_s === 30, "①GET 状态回显=保存值");

  // 合并语义:不给 headers 不清旧头;非法 endpoint fail-closed。
  const merge = await put("/v1/admin/otlp/config", { endpoint: "http://127.0.0.1:9", traces: false });
  ok(merge.body.config.traces === false && merge.body.header_keys.includes("x-secret"), "①合并语义:未给字段沿用现值(headers 不清)");
  const bad = await put("/v1/admin/otlp/config", { endpoint: "file:///etc/passwd" });
  ok(bad.status === 400, `①非法 endpoint 400 fail-closed(got ${bad.status})`);
}

// ================= ② A5 状态面 + 真 flush:三流独立成败、开关真实 =================
{
  // mock OTLP collector(记录路径/头;按路径注入失败)。
  const hits = [];
  let failPaths = new Set();
  const collector = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ url: req.url, headers: req.headers, body });
      if (failPaths.has(req.url)) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }
    });
  });
  await new Promise((r) => collector.listen(0, "127.0.0.1", r));
  const collectorUrl = `http://127.0.0.1:${collector.address().port}`;
  await put("/v1/admin/otlp/config", { endpoint: collectorUrl, traces: true, metrics: false, logs: true, interval_s: 30, service_name: "cospi-test", headers: { "x-secret": SECRET } });

  const st0 = (await get("/v1/admin/otlp/status")).body;
  ok(st0.configured === true, "②status.configured=true");
  ok(st0.streams.traces.cursor === 0 && st0.streams.logs.cursor === 0 && st0.streams.metrics.cursor === null, "②三流游标形制(metrics 累计口径=null 非 0)");
  ok(st0.streams.logs.pending >= 1 && st0.streams.traces.pending >= 1, `②积压可见(logs=${st0.streams.logs.pending} traces=${st0.streams.traces.pending})`);
  ok(st0.streams.metrics.pending === null, "②metrics 无积压语义(null 不是 0)");
  ok(st0.streams.traces.enabled === true && st0.streams.metrics.enabled === false && st0.streams.logs.enabled === true, "②三流开关态回显");

  // daemon 同款:按 otlp.json 载入构造导出器(配置=真源),flush 结果落侧车。
  const cfg = JSON.parse(readFileSync(join(stateDir, "otlp.json"), "utf8"));
  const exporter = new OtlpExporter(engine, stateDir, cfg);
  failPaths = new Set(["/v1/traces"]);
  const r1 = await exporter.flush();
  recordOtlpFlush(stateDir, r1);
  ok(r1.traces.startsWith("error") && r1.logs.startsWith("sent"), `②单流失败不拖垮他流(traces=${r1.traces.slice(0, 20)} logs=${r1.logs.slice(0, 20)})`);
  ok(typeof recordOtlpFlush("/nonexistent-cospi-state", r1) === "undefined", "②侧车写入 best-effort:坏目录不抛(不影响 flush 语义)");

  const st1 = (await get("/v1/admin/otlp/status")).body;
  ok(st1.streams.traces.failures === 1 && String(st1.streams.traces.last_error).includes("error"), "②失败计数/最近失败落盘(traces)");
  ok(st1.streams.traces.last_success === null, "②traces 无成功记录(失败游标不前进)");
  ok(st1.streams.logs.failures === 0 && st1.streams.logs.last_success !== null, "②logs 最近成功记录(独立成败)");
  const cur1 = JSON.parse(readFileSync(join(stateDir, "otlp.cursor.json"), "utf8"));
  ok(cur1.tkt === 0 && cur1.ev > 0, `②游标独立:traces 停在 0、logs 前进到 ${cur1.ev}`);

  failPaths = new Set();
  const r2 = await exporter.flush();
  recordOtlpFlush(stateDir, r2);
  ok(r2.traces.startsWith("sent"), `②重试成功(traces=${r2.traces})`);
  const st2 = (await get("/v1/admin/otlp/status")).body;
  ok(st2.streams.traces.failures === 1, "②失败计数=累计(成功不清历史)");
  ok(st2.streams.traces.last_success !== null, "②traces 最近成功补上");
  const cur2 = JSON.parse(readFileSync(join(stateDir, "otlp.cursor.json"), "utf8"));
  ok(cur2.tkt > 0, `②traces 游标前进到 ${cur2.tkt}`);

  // 开关真实:metrics:false 全程不发 /v1/metrics;headers 真发到 collector(配置即真源)。
  const urls = hits.map((h) => h.url);
  ok(urls.includes("/v1/traces") && urls.includes("/v1/logs") && !urls.includes("/v1/metrics"), "②三流开关真实(metrics:false 即不发)");
  ok(hits.some((h) => h.url === "/v1/traces" && h.headers["x-secret"] === SECRET), "②自定义头随出库发出(配置生效于导出器)");
  ok(hits.filter((h) => h.url === "/v1/traces").length === 2, "②重发不重复:游标推进后每轮只补缺(两轮两条 traces)");
  collector.close();
}

// ================= ③ B1 用量趋势对比 =================
{
  const { status, body: c } = await get("/v1/admin/usage/compare?days=7");
  ok(status === 200 && c.days === 7, `③GET /v1/admin/usage/compare = 200(got ${status})`);
  const curSettled = c.cur.total.find((r) => r.basis === "settled");
  const curExt = c.cur.total.find((r) => r.basis === "reported_external");
  ok(curSettled && curSettled.calls === 3 && near(curSettled.cost, 0.5), `③本期 settled=3 调用/0.50(实有 ${curSettled?.calls}/${curSettled?.cost})`);
  ok(curExt && curExt.calls === 2 && near(curExt.cost, 2.0), `③本期 reported_external=2 调用/2.00(实有 ${curExt?.calls}/${curExt?.cost})`);
  ok(!c.cur.total.some((r) => near(r.cost, 1.25) || near(r.cost, 2.5)), "③两本账不混算:无跨账合计行");
  const prevSettled = c.prev.total.find((r) => r.basis === "settled");
  const prevExt = c.prev.total.find((r) => r.basis === "reported_external");
  ok(prevSettled && prevSettled.calls === 1 && near(prevSettled.cost, 0.05) && prevExt && near(prevExt.cost, 0.15), "③上期分账 0.05/0.15(前 7 天窗口)");
  const dS = c.delta.find((r) => r.basis === "settled");
  const dE = c.delta.find((r) => r.basis === "reported_external");
  ok(near(dS.cost, 0.45) && near(dE.cost, 1.85), `③delta=本期−上期逐账(实有 ${dS.cost}/${dE.cost})`);

  // 本地日界:本地 00:30 的行归本地当日(不是 UTC 前一日)。
  const todayRow = c.cur.byDay.find((r) => r.day === dayStr(0) && r.basis === "settled");
  ok(todayRow && todayRow.calls === 2 && near(todayRow.cost, 0.25), `③00:30 行归本地当日 ${dayStr(0)}(实有 ${todayRow?.day}/${todayRow?.cost})`);
  ok(c.cur.byDay.some((r) => r.day === dayStr(-1) && r.basis === "reported_external" && near(r.cost, 1.0)), "③逐日序列带前一日");
  ok(!JSON.stringify(c).includes("9.99"), "③超窗行不入对比(gw-old 排除)");

  // 分维对比:user/alias/purpose/class/channel 五维齐,含 cur/prev/delta。
  ok(Object.keys(c.dims).sort().join(",") === "alias,channel,class,purpose,user", "③分维=user/alias/purpose/class/channel");
  const alice = c.dims.user.filter((r) => r.key === "alice");
  ok(alice.some((r) => r.basis === "settled" && near(r.cur.cost, 0.5) && r.cur.calls === 3 && r.prev.calls === 0), "③user 维:alice settled 本期 0.50");
  ok(alice.some((r) => r.basis === "reported_external" && near(r.delta.cost, 2.0)), "③user 维:alice 外报 delta +2.00");
  ok(c.dims.user.some((r) => r.key === "bob" && r.basis === "settled" && near(r.prev.cost, 0.05)), "③user 维:bob 上期 0.05");
  ok(c.dims.purpose.some((r) => r.key === "worker" && r.basis === "settled" && near(r.cur.cost, 0.5)), "③purpose 维:worker 环节归对");
  ok(c.dims.channel.some((r) => r.key === "cli" && near(r.prev.cost, 0.05)), "③channel 维:cli 归对");
  ok(c.dims.alias.length > 0 && c.dims["class"].length > 0, "③alias/class 维有行");
}

// ================= ④ B2 两本账对账 =================
{
  const { status, body: r } = await get("/v1/admin/usage/recon?days=7");
  ok(status === 200 && r.rows.length === 7, `④GET /v1/admin/usage/recon = 200 且逐日 7 行(实有 ${r.rows?.length})`);
  const d1 = r.rows.find((x) => x.day === dayStr(-1));
  ok(d1 && near(d1.settled.cost, 0.25) && near(d1.reported_external.cost, 1.0), "④双账日:两本账分列 0.25/1.00");
  ok(near(d1.diff, -0.75), `④差额可见:diff=-0.75(实有 ${d1.diff})`);
  const d0 = r.rows.find((x) => x.day === dayStr(0));
  ok(d0 && d0.settled.calls === 2 && near(d0.settled.cost, 0.25) && near(d0.diff, -0.75), "④今日行(含明确零账行计调用)差额正确");
  const empty = r.rows.find((x) => x.day === dayStr(-3));
  ok(empty && empty.settled === null && empty.reported_external === null && empty.diff === 0, "④空日两账皆 null、差额 0(不编数)");
  ok(near(r.totals.settled.cost, 0.5) && near(r.totals.reported_external.cost, 2.0) && near(r.totals.diff, -1.5), `④totals 分列不混算(0.50/2.00,diff=${r.totals.diff})`);
  ok(!("cost" in r.totals) && r.rows.every((x) => !("cost" in x)), "④合计面不并账:行/合计都无跨账合计字段");
  ok(r.recon_diffs.some((e) => e.type === "recon.diff" && e.data && e.data.day === dayStr(-1)), "④recon.diff 事件进视图(差额留痕可见)");
  ok(r.recon_diffs.every((e) => e.type === "recon.diff"), "④recon.diff 列表不混无关事件");
}

// ================= ⑤ C3 全局搜索 =================
{
  // 搜 id 直达(direct=票)。
  const byId = await get(`/v1/admin/search?q=${encodeURIComponent(tA.ticketId)}`);
  ok(byId.body.tickets.some((t) => t.id === tA.ticketId), "⑤搜 id 命中票");
  ok(byId.body.direct && byId.body.direct.kind === "ticket" && byId.body.direct.id === tA.ticketId, "⑤搜 id 直达(direct=票详情)");
  // 关键词命中票/事件/日志三面。
  const kw = await get(`/v1/admin/search?q=${encodeURIComponent("双账夹具")}`);
  ok(kw.body.tickets.some((t) => t.id === tA.ticketId), "⑤关键词命中票(标题)");
  const ev = await get(`/v1/admin/search?q=${encodeURIComponent("haystack-needle")}`);
  ok(ev.body.events.some((e) => e.id === needleEventId), "⑤关键词命中事件(数据列)");
  ok(ev.body.direct === null, "⑤关键词搜索不误报直达");
  const lg = await get(`/v1/admin/search?q=${encodeURIComponent("log-needle-42")}`);
  ok(lg.body.logs.lines.length === 2 && lg.body.logs.lines.every((l) => typeof l.line === "number" && l.line > 0), "⑤关键词命中日志(行号可直跳)");
  ok(lg.body.logs.windowed === false, "⑤日志窗标志在");
  // 事件 id 直达。
  const byEvId = await get(`/v1/admin/search?q=${String(needleEventId)}`);
  ok(byEvId.body.direct && byEvId.body.direct.kind === "event" && byEvId.body.direct.id === String(needleEventId), "⑤搜事件 id 直达(direct=事件行)");
  // 出口脱敏 + 缺 q 400。
  ok(!JSON.stringify(ev.body).includes(SECRET) && !JSON.stringify(lg.body).includes(SECRET), "⑤搜索回包出口脱敏(密钥不出)");
  const emptyQ = await get("/v1/admin/search?q=");
  ok(emptyQ.status === 400, `⑤缺 q 400(got ${emptyQ.status})`);
}

// ================= ⑥ admin 门:普通/降权/foreign 票打六个新端点一律 403 =================
{
  for (const tok of ["chat-tok", "panel-tok", "worker-tok"]) {
    for (const path of ["/v1/admin/otlp/config", "/v1/admin/otlp/status", "/v1/admin/usage/compare?days=7", "/v1/admin/usage/recon?days=7", "/v1/admin/search?q=x"]) {
      const { status } = await get(path, tok);
      ok(status === 403, `⑥${tok} GET ${path} = 403(got ${status})`);
    }
    const { status } = await put("/v1/admin/otlp/config", { endpoint: "http://127.0.0.1:9" }, tok);
    ok(status === 403, `⑥${tok} PUT /v1/admin/otlp/config = 403(got ${status})`);
  }
}

// ================= UI 接线扫点:三态/文案/搜索框/术语挂载 =================
{
  const uiAll = ["App.tsx", "obs.tsx", "api.ts", "logs.tsx"].map((f) => readFileSync(join(ROOT, "packages/webview/ui/src", f), "utf8")).join("\n");
  const dialog = readFileSync(join(ROOT, "packages/webview/ui/src/components/detail-dialog.tsx"), "utf8");
  const terms = JSON.parse(readFileSync(join(ROOT, "packages/webview/ui/src/terms.json"), "utf8"));
  for (const id of ["otlp", "otlp-cursor", "compare", "recon", "recon-diff"]) {
    ok(terms.some((t) => t.id === id) && uiAll.includes(`<Term id="${id}"`), `术语 ${id} 进 terms.json 且挂 Term`);
  }
  ok(uiAll.includes("未报账") && uiAll.includes("明确零") && uiAll.includes("未执行"), "三态显示文案上板(未报账/明确零/未执行)");
  ok(uiAll.includes("重启 daemon 生效"), "A5 生效语义文案上板(重启 daemon 生效)");
  ok(uiAll.includes("unreported_calls") && !uiAll.includes("t.usage.cost"), "票卡按分账渲染(无跨账合计取值)");
  ok(uiAll.includes("fetchSearch(") && uiAll.includes("/v1/admin/search?q="), "C3 搜索框接线(经 GET /v1/admin/search)");
  ok(uiAll.includes("/v1/admin/otlp/status") && uiAll.includes("/v1/admin/usage/compare") && uiAll.includes("/v1/admin/usage/recon"), "A5/B1/B2 取数口接线");
  ok(dialog.includes('"log-line"') && uiAll.includes('kind: "log-line"'), "日志行查看器接线(kind: log-line)");
  ok(uiAll.includes("fetchOtlpConfig") && uiAll.includes("saveOtlpConfig") && uiAll.includes("fetchOtlpStatus"), "A5 配置面读写接线");
}

server.close();
engine.db.$client.close();
rmSync(stateDir, { recursive: true, force: true });
if (failures) {
  console.error(`obs-features-test: ${failures} 处失败`);
  process.exit(1);
}
console.log("obs-features-test: 全部通过");
