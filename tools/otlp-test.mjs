// OTLP 出库验收:traces(终态工单全 trace:root+stage 段+assignment)/metrics(累计 sum+直方图)/
// logs(事件增量)三流;游标语义(增量不重);失败不丢(游标不前进,恢复重发幂等)。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { OtlpExporter } from "../packages/core/src/otlp.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const root = mkdtempSync(join(tmpdir(), "otlp-"));
const state = join(root, "state");
const engine = new Engine(state);

// 素材:一张 ready 票 + 一张 failed 票,各带台账与阶段
const mkTicket = (user, okFlag, cost) => {
  const r = engine.submit({ text: `任务 ${user}`, user, channel: "cli" });
  const aid = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=?").get(r.ticketId).id;
  engine.finishAssignment(aid, okFlag, okFlag ? { result: "done", cost } : { error: "boom", cost });
  engine.recordLedger({
    gw_request_id: `otlp-${user}`, ts: new Date().toISOString(), user, channel: "cli", purpose: "worker",
    ticket: r.ticketId, assignment: aid, provider: "p", model_id: "m", model_class: "s",
    tokens_in: 100, tokens_out: 20, cache_read: 5, reasoning: 0, transport: "remote",
    status: "ok", latency_ms: 10, http_status: 200, cost,
  });
  return r.ticketId;
};
const tAlice = mkTicket("alice", true, 0.02);
const tBob = mkTicket("bob", false, 0.05);

// 假 OTLP collector
const got = { traces: [], metrics: [], logs: [] };
let failTraces = false;
const srv = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const kind = req.url.split("/").pop();
    if (kind === "traces" && failTraces) {
      res.writeHead(500).end("{}");
      return;
    }
    if (got[kind]) got[kind].push(JSON.parse(body));
    res.writeHead(200).end("{}");
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const exporter = new OtlpExporter(engine, state, { endpoint: `http://127.0.0.1:${srv.address().port}`, service_name: "cospi-test" });

// ---- traces ----
const r1 = await exporter.flush();
ok(r1.traces.includes("sent 2"), "终态工单→2 条 trace");
const spans = got.traces[0].resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
const aliceRoot = spans.find((s) => s.name === `ticket ${tAlice}`);
ok(aliceRoot && /^[0-9a-f]{32}$/.test(aliceRoot.traceId) && /^[0-9a-f]{16}$/.test(aliceRoot.spanId), "root span+id 形态(32/16 hex)");
ok(aliceRoot.attributes.some((a) => a.key === "cospi.user" && a.value.stringValue === "alice"), "属性带归属");
const aliceChildren = spans.filter((s) => s.parentSpanId === aliceRoot.spanId);
ok(aliceChildren.some((s) => s.name.startsWith("stage:")) && aliceChildren.some((s) => s.name.startsWith("assignment ")), "子 span=stage 段+assignment");
ok(aliceChildren.every((s) => s.traceId === aliceRoot.traceId), "子 span 同 traceId");
ok(spans.find((s) => s.name === `ticket ${tBob}`).status.code === 2, "failed 票 status=ERROR");
const stageSpans = aliceChildren.filter((s) => s.name.startsWith("stage:"));
ok(stageSpans.length >= 2 && BigInt(stageSpans[0].endTimeUnixNano) <= BigInt(stageSpans[1].startTimeUnixNano) + 1000n, "stage 段时间轴铺满不叠");

// ---- metrics ----
const metrics = got.metrics[0].resourceMetrics[0].scopeMetrics[0].metrics;
const cost = metrics.find((m) => m.name === "cospi.cost");
const alicePoint = cost.sum.dataPoints.find((p) => p.attributes.some((a) => a.key === "user" && a.value.stringValue === "alice"));
ok(alicePoint && alicePoint.asDouble === 0.02, "cost 累计按 user 分列");
ok(metrics.find((m) => m.name === "cospi.calls").sum.aggregationTemporality === 2, "累计口径(cumulative)");
const hist = metrics.find((m) => m.name === "cospi.ticket.lead_time_ms");
ok(hist && hist.histogram.dataPoints.every((p) => p.bucketCounts.length === p.explicitBounds.length + 1), "lead_time 直方图桶形合法");
ok(got.metrics[0].resourceMetrics[0].resource.attributes[0].value.stringValue === "cospi-test", "resource=service.name");

// ---- logs ----
const logs = got.logs[0].resourceLogs[0].scopeLogs[0].logRecords;
ok(logs.length > 0 && logs.some((l) => l.body.stringValue === "ticket.created"), "logs=domain_events 增量");

// ---- 游标:第二轮增量为空 ----
const r2 = await exporter.flush();
ok(r2.traces === "sent 0 traces" && r2.logs === "sent 0 logs", "游标推进:重复不发");
ok(r2.metrics.startsWith("sent"), "metrics 累计照发(自愈口径)");

// ---- 失败不丢:游标不前进,恢复后重发(幂等 id) ----
{
  const third = engine.submit({ text: "第三张", user: "carol", channel: "cli" });
  const aid = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=?").get(third.ticketId).id;
  engine.finishAssignment(aid, true, { result: "ok" });
}
failTraces = true;
const r3 = await exporter.flush();
ok(r3.traces.startsWith("error") && got.traces.length === 1, "collector 500→报错不推进(首轮 1 POST 装 2 trace)");
failTraces = false;
const before = got.traces.length;
const r4 = await exporter.flush();
ok(r4.traces.includes("sent 1") && got.traces.length === before + 1, "恢复后重发不丢");
const carol = got.traces.at(-1).resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)).find((s) => s.name.startsWith("ticket "));
ok(carol && /^[0-9a-f]{32}$/.test(carol.traceId), "重发 trace 形态不变(确定性 id)");

engine.db.$client.close();
srv.close();
srv.closeAllConnections();
rmSync(root, { recursive: true, force: true });
if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\notlp-test: all green");
