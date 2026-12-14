import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const TERMINAL = "('ready','failed','ended')";
/** traceId=32hex / spanId=16hex,ticket id 确定性派生(重发幂等)。 */
function ids(seed) {
    const h = createHash("sha256").update(seed).digest("hex");
    return { traceId: h.slice(0, 32), spanId: h.slice(32, 48) };
}
const attr = (key, v) => ({
    key,
    value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
});
const nano = (iso) => String(Math.max(0, Math.floor(new Date(iso).getTime() * 1e6)));
export class OtlpExporter {
    engine;
    cfg;
    cursorPath;
    constructor(engine, stateDir, cfg) {
        this.engine = engine;
        this.cfg = { service_name: "cospi", interval_s: 60, ...cfg };
        this.cursorPath = join(stateDir, "otlp.cursor.json");
    }
    readCursor() {
        try {
            return JSON.parse(readFileSync(this.cursorPath, "utf8"));
        }
        catch {
            return { ev: 0, tkt: 0 };
        }
    }
    writeCursor(c) {
        mkdirSync(dirname(this.cursorPath), { recursive: true });
        const tmp = `${this.cursorPath}.tmp`;
        writeFileSync(tmp, JSON.stringify(c));
        renameSync(tmp, this.cursorPath);
    }
    resource() {
        return { attributes: [attr("service.name", this.cfg.service_name)] };
    }
    async post(path, body) {
        const res = await fetch(`${this.cfg.endpoint.replace(/\/$/, "")}/v1/${path}`, {
            method: "POST",
            signal: AbortSignal.timeout(30_000),
            headers: { "content-type": "application/json", ...(this.cfg.headers ?? {}) },
            body: JSON.stringify(body),
        });
        if (!res.ok)
            throw new Error(`otlp ${path} ${res.status}`);
    }
    /**
     * 导出一轮。各流独立成败:成功的流推进游标,失败的下轮重试。
     * 返回各流结果;调用方(仅 daemon)catch 住一切,导出永不影响主链。
     */
    flushing = false;
    /** 互斥(中危#10):上一轮未完跳过本轮——否则并发读同一游标全量重复导出、游标回退成无限重复循环。 */
    async flush() {
        if (this.flushing)
            return { traces: "busy", metrics: "busy", logs: "busy" };
        this.flushing = true;
        try {
            const out = { traces: "skipped", metrics: "skipped", logs: "skipped" };
            const cur = this.readCursor();
            const next = { ...cur };
            // ---- traces:终态工单全量重算(幂等) ----
            if (this.cfg.traces !== false) {
                try {
                    const done = this.engine.db
                        .prepare(`SELECT rowid AS rid, * FROM ticket WHERE rowid > ? AND stage IN ${TERMINAL} ORDER BY rowid`)
                        .all(cur.tkt);
                    const resourceSpans = [];
                    for (const t of done) {
                        const stages = this.engine.db
                            .prepare("SELECT stage, ts, note FROM stage_history WHERE ticket_id=? ORDER BY id")
                            .all(String(t.id));
                        const asgs = this.engine.db
                            .prepare("SELECT id, status, created_ts, ended_ts, cost FROM assignment WHERE ticket_id=? ORDER BY created_ts")
                            .all(String(t.id));
                        const root = ids(`ticket:${t.id}`);
                        const endTs = String(t.updated_ts);
                        const baseAttrs = [
                            attr("cospi.ticket.id", String(t.id)),
                            attr("cospi.user", String(t.user ?? "")),
                            attr("cospi.channel", String(t.channel ?? "")),
                            attr("cospi.stage", String(t.stage)),
                            attr("cospi.title", String(t.title ?? "")),
                        ];
                        const spans = [];
                        // root=ticket 全程
                        spans.push({
                            traceId: root.traceId,
                            spanId: root.spanId,
                            name: `ticket ${String(t.id)}`,
                            kind: 1,
                            startTimeUnixNano: nano(String(t.created_ts)),
                            endTimeUnixNano: nano(endTs),
                            attributes: baseAttrs,
                            status: { code: t.stage === "failed" ? 2 : 1 },
                        });
                        // stage 段=子 span(时间轴铺满:段 i 起于 stage_history[i].ts,止于下一段/终态)
                        for (let i = 0; i < stages.length; i++) {
                            const seg = stages[i];
                            const segEnd = i + 1 < stages.length ? stages[i + 1].ts : endTs;
                            const sid = ids(`stage:${t.id}:${seg.stage}:${seg.ts}`);
                            spans.push({
                                traceId: root.traceId,
                                spanId: sid.spanId,
                                parentSpanId: root.spanId,
                                name: `stage:${seg.stage}`,
                                kind: 1,
                                startTimeUnixNano: nano(seg.ts),
                                endTimeUnixNano: nano(segEnd),
                                attributes: [attr("cospi.stage", seg.stage), ...(seg.note ? [attr("cospi.note", seg.note)] : [])],
                                status: { code: 1 },
                            });
                        }
                        // assignment 段=子 span(成本/tokens 进属性)
                        for (const a of asgs) {
                            const sid = ids(`asg:${a.id}`);
                            spans.push({
                                traceId: root.traceId,
                                spanId: sid.spanId,
                                parentSpanId: root.spanId,
                                name: `assignment ${a.id}`,
                                kind: 1,
                                startTimeUnixNano: nano(a.created_ts),
                                endTimeUnixNano: nano(a.ended_ts ?? endTs),
                                attributes: [attr("cospi.assignment.status", a.status), attr("cospi.cost", Number(a.cost ?? 0))],
                                status: { code: a.status === "failed" ? 2 : 1 },
                            });
                        }
                        resourceSpans.push({ resource: this.resource(), scopeSpans: [{ scope: { name: "cospi" }, spans }] });
                    }
                    if (resourceSpans.length)
                        await this.post("traces", { resourceSpans });
                    if (done.length)
                        next.tkt = Number(done[done.length - 1].rid);
                    out.traces = `sent ${done.length} traces`;
                }
                catch (e) {
                    out.traces = `error: ${String(e?.message ?? e).slice(0, 80)}`;
                }
            }
            // ---- metrics:累计口径全量重算(自愈) ----
            if (this.cfg.metrics !== false) {
                try {
                    const rows = this.engine.db
                        .prepare(`SELECT user, channel, purpose, model_class, transport,
              COUNT(*) AS calls, COALESCE(SUM(tokens_in),0) AS tin, COALESCE(SUM(tokens_out),0) AS tout,
              COALESCE(SUM(cache_read),0) AS cache, COALESCE(SUM(cost),0) AS cost
            FROM usage_ledger GROUP BY user, channel, purpose, model_class, transport`)
                        .all();
                    const now = nano(new Date().toISOString());
                    const t0 = nano(new Date(0).toISOString());
                    const metric = (name, unit, key) => ({
                        name,
                        unit,
                        sum: {
                            aggregationTemporality: 2,
                            isMonotonic: true,
                            dataPoints: rows.map((r) => ({
                                attributes: [
                                    attr("user", String(r.user ?? "")),
                                    attr("channel", String(r.channel ?? "")),
                                    attr("purpose", String(r.purpose ?? "")),
                                    attr("model_class", String(r.model_class ?? "")),
                                    attr("transport", String(r.transport ?? "")),
                                ],
                                startTimeUnixNano: t0,
                                timeUnixNano: now,
                                asDouble: Number(r[key] ?? 0),
                            })),
                        },
                    });
                    const metrics = [
                        metric("cospi.calls", "1", "calls"),
                        metric("cospi.tokens.in", "1", "tin"),
                        metric("cospi.tokens.out", "1", "tout"),
                        metric("cospi.tokens.cache_read", "1", "cache"),
                        metric("cospi.cost", "CNY", "cost"),
                    ];
                    // lead_time 直方图:终态工单 created→updated
                    const bounds = [1000, 5000, 30000, 120000, 600000, 3600000];
                    const term = this.engine.db
                        .prepare(`SELECT created_ts, updated_ts, stage FROM ticket WHERE stage IN ${TERMINAL}`)
                        .all();
                    const buckets = new Map();
                    for (const t of term) {
                        const ms = new Date(t.updated_ts).getTime() - new Date(t.created_ts).getTime();
                        const b = buckets.get(t.stage) ?? { counts: new Array(bounds.length + 1).fill(0), sum: 0, count: 0 };
                        const idx = bounds.findIndex((x) => ms <= x);
                        b.counts[idx < 0 ? bounds.length : idx]++;
                        b.sum += ms;
                        b.count++;
                        buckets.set(t.stage, b);
                    }
                    metrics.push({
                        name: "cospi.ticket.lead_time_ms",
                        unit: "ms",
                        histogram: {
                            aggregationTemporality: 2,
                            dataPoints: [...buckets.entries()].map(([stage, b]) => ({
                                attributes: [attr("cospi.stage", stage)],
                                startTimeUnixNano: t0,
                                timeUnixNano: now,
                                count: String(b.count),
                                sum: b.sum,
                                bucketCounts: b.counts.map(String),
                                explicitBounds: bounds,
                            })),
                        },
                    });
                    await this.post("metrics", { resourceMetrics: [{ resource: this.resource(), scopeMetrics: [{ scope: { name: "cospi" }, metrics }] }] });
                    out.metrics = `sent ${metrics.length} metrics`;
                }
                catch (e) {
                    out.metrics = `error: ${String(e?.message ?? e).slice(0, 80)}`;
                }
            }
            // ---- logs:domain_events 增量(行 id 游标) ----
            if (this.cfg.logs !== false) {
                try {
                    const evs = this.engine.db
                        .prepare("SELECT rowid AS rid, ts, type, subject, data FROM domain_events WHERE rowid > ? ORDER BY rowid LIMIT 1000")
                        .all(cur.ev);
                    if (evs.length) {
                        await this.post("logs", {
                            resourceLogs: [
                                {
                                    resource: this.resource(),
                                    scopeLogs: [
                                        {
                                            scope: { name: "cospi" },
                                            logRecords: evs.map((e) => ({
                                                timeUnixNano: nano(e.ts),
                                                severityNumber: 9,
                                                body: { stringValue: e.type },
                                                attributes: [attr("subject", String(e.subject ?? "")), attr("data", e.data)],
                                            })),
                                        },
                                    ],
                                },
                            ],
                        });
                        next.ev = Number(evs[evs.length - 1].rid);
                    }
                    out.logs = `sent ${evs.length} logs`;
                }
                catch (e) {
                    out.logs = `error: ${String(e?.message ?? e).slice(0, 80)}`;
                }
            }
            this.writeCursor(next);
            return out;
        }
        finally {
            this.flushing = false;
        }
    }
}
