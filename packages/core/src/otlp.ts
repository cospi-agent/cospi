import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type { Engine } from "./engine.ts";
import type { LogSink } from "./logsink.ts";
import * as schema from "./schema.ts";
import { triggerChannel, triggerUser } from "./trigger.ts";

/**
 * OTLP 出库(§48):自建台账/事件/阶段耗时 → 任何 OTel 后端(Jaeger/Prometheus/Grafana/…)。
 * 与 audit/ledger 同级的**数据出库面**,住 core 不进插件(插件不该开台账读口)。
 *
 * 协议:OTLP/HTTP JSON(`POST {endpoint}/v1/traces|metrics|logs`,application/json),
 * 零新依赖——protobuf-JSON 映射手写,fetch 直发。
 *
 * 语义:
 *  - traces:终态工单一次导出完整 trace(root=ticket span,子 span=各 stage 段+各 assignment),
 *    traceId/spanId 由 ticket id 确定性派生——重放/重发幂等。进行中的工单不出(面板管实时,
 *    OTLP 管趋势);崩溃安全=从库重算,无内存态。出库游标按"终态切换"的 stage_history.id
 *    水位推进(issue#90:先建后完成的票在它完成时拿到出库序号,建票顺序不构成漏发窗口)。
 *  - metrics:累计口径(cumulative sum),每次 flush 全量重算——重启/丢包自愈,不需要 delta 游标。
 *    lead_time/stage 时长走 histogram(explicit bounds)。
 *  - logs:domain_events 增量(游标按行 id)。
 * 失败=该流游标不前进,下轮重试(不丢不重);导出永不拖垮 daemon(调用方 catch)。
 *
 * issue#87 A7②:`otlpLogsSink` 把 OTLP logs 兼容为 LogSink 契约之一(daemon 运行日志流经
 * LogSinkHub fan-out 出库),与外部 sink 并存互不干扰;三流语义与游标不受影响。
 */

export interface OtlpConfig {
  /** 文件存在即启用;显式 false 关闭 */
  enabled?: boolean;
  /** collector 根地址(不含 /v1 后缀),如 http://127.0.0.1:4318 */
  endpoint: string;
  headers?: Record<string, string>;
  service_name?: string;
  interval_s?: number;
  traces?: boolean;
  metrics?: boolean;
  logs?: boolean;
}

export interface Cursor {
  /** logs:domain_events 行 id 出库水位 */
  ev: number;
  /** traces 出库水位 = stage_history.id(每票首次进入终态的那行;issue#90) */
  tkt: number;
  /** 游标语义版本(2=现口径);缺省=旧版——彼时 tkt 是票 rowid,与 stage_history.id 不同序,不可换算 */
  v?: number;
}

const TERMINAL = ["ready", "failed", "ended"] as const;

/** traceId=32hex / spanId=16hex,ticket id 确定性派生(重发幂等)。 */
function ids(seed: string): { traceId: string; spanId: string } {
  const h = createHash("sha256").update(seed).digest("hex");
  return { traceId: h.slice(0, 32), spanId: h.slice(32, 48) };
}

const attr = (key: string, v: string | number | boolean | null): { key: string; value: Record<string, unknown> } => ({
  key,
  value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
});

const nano = (iso: string): string => String(Math.max(0, Math.floor(new Date(iso).getTime() * 1e6)));

/** issue#74 导出游标可持久化缝:本地文件 / 库表 / 对象存储皆可作实现。 */
export interface CursorStore {
  load(): Cursor;
  save(cursor: Cursor): void;
}

/** 默认实现:本地文件(tmp + rename 原子换,读不动=从零起)。 */
function fileCursorStore(path: string): CursorStore {
  return {
    load: () => {
      try {
        return JSON.parse(readFileSync(path, "utf8")) as Cursor;
      } catch {
        return { ev: 0, tkt: 0 };
      }
    },
    save: (cursor) => {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(cursor));
      renameSync(tmp, path);
    },
  };
}

/** OTLP/HTTP JSON 单发(traces/metrics/logs 同一口径;失败抛,游标/退避归调用方)。 */
async function postJson(endpoint: string, path: string, body: unknown, headers?: Record<string, string>): Promise<void> {
  const res = await fetch(`${endpoint.replace(/\/$/, "")}/v1/${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { "content-type": "application/json", ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`otlp ${path} ${res.status}`);
}

export class OtlpExporter {
  private readonly engine: Engine;
  private readonly cfg: Required<Pick<OtlpConfig, "service_name" | "interval_s">> & OtlpConfig;
  private readonly cursor: CursorStore;

  constructor(engine: Engine, stateDir: string, cfg: OtlpConfig, cursor: CursorStore = fileCursorStore(join(stateDir, "otlp.cursor.json"))) {
    this.engine = engine;
    this.cfg = { service_name: "cospi", interval_s: 60, ...cfg };
    this.cursor = cursor;
  }

  private readCursor(): Cursor {
    const c = this.cursor.load();
    // issue#90 旧版游标(v 缺省)的 tkt 是票 rowid,与 stage_history.id 不同序,不当 stage id 用;
    // 无法换算成"已出库"水位,traces 从零重发一遍终态票(确定性 id 重发幂等),
    // 把旧口径按建票顺序漏掉的票补齐。logs 的 ev 口径未变,保留。
    return c.v === 2 ? c : { ev: c.ev, tkt: 0, v: 2 };
  }

  private writeCursor(c: Cursor): void {
    this.cursor.save(c);
  }

  private resource(): Record<string, unknown> {
    return { attributes: [attr("service.name", this.cfg.service_name)] };
  }

  private async post(path: string, body: unknown): Promise<void> {
    await postJson(this.cfg.endpoint, path, body, this.cfg.headers);
  }

  /**
   * 导出一轮。各流独立成败:成功的流推进游标,失败的下轮重试。
   * 返回各流结果;调用方(仅 daemon)catch 住一切,导出永不影响主链。
   */
  private flushing = false;

  /** 互斥(中危#10):上一轮未完跳过本轮——否则并发读同一游标全量重复导出、游标回退成无限重复循环。 */
  async flush(): Promise<{ traces: string; metrics: string; logs: string }> {
    if (this.flushing) return { traces: "busy", metrics: "busy", logs: "busy" };
    this.flushing = true;
    try {
    const out = { traces: "skipped", metrics: "skipped", logs: "skipped" };
    const cur = this.readCursor();
    const next: Cursor = { ...cur };

    // ---- traces:终态工单全量重算(幂等) ----
    if (this.cfg.traces !== false) {
      try {
        // issue#90 出库单位=终态切换:取每票**首次**进入终态的 stage_history.id 作增量序号——
        // 序号在完成时才分配,先建后完成的票不会被建票顺序越过;水位只在"该票已出库"后前进。
        const done = this.engine.db
          .select({ rid: sql<number>`MIN(${schema.stageHistory.id})`, ...getTableColumns(schema.ticket) })
          .from(schema.stageHistory)
          .innerJoin(schema.ticket, eq(schema.ticket.id, schema.stageHistory.ticket_id))
          .where(inArray(schema.stageHistory.stage, TERMINAL))
          .groupBy(schema.stageHistory.ticket_id)
          .having(sql`MIN(${schema.stageHistory.id}) > ${cur.tkt}`)
          .orderBy(sql`MIN(${schema.stageHistory.id})`)
          .all();
        const resourceSpans = [];
        for (const t of done) {
          const stages = this.engine.db
            .select({ stage: schema.stageHistory.stage, ts: schema.stageHistory.ts, note: schema.stageHistory.note })
            .from(schema.stageHistory)
            .where(eq(schema.stageHistory.ticket_id, String(t.id)))
            .orderBy(schema.stageHistory.id)
            .all();
          const asgs = this.engine.db
            .select({ id: schema.assignment.id, status: schema.assignment.status, created_ts: schema.assignment.created_ts, ended_ts: schema.assignment.ended_ts, cost: schema.assignment.cost })
            .from(schema.assignment)
            .where(eq(schema.assignment.ticket_id, String(t.id)))
            .orderBy(schema.assignment.created_ts)
            .all();
          const root = ids(`ticket:${t.id}`);
          const endTs = String(t.updated_ts);
          const baseAttrs = [
            attr("cospi.ticket.id", String(t.id)),
            attr("cospi.identity", String(triggerUser(t.trigger) ?? "")),
            attr("cospi.lane", String(triggerChannel(t.trigger) ?? "")),
            attr("cospi.stage", String(t.stage)),
            attr("cospi.title", String(t.title ?? "")),
          ];
          const spans: Record<string, unknown>[] = [];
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
            const seg = stages[i]!;
            const segEnd = i + 1 < stages.length ? stages[i + 1]!.ts : endTs;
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
        if (resourceSpans.length) await this.post("traces", { resourceSpans });
        if (done.length) next.tkt = Number(done[done.length - 1]!.rid);
        out.traces = `sent ${done.length} traces`;
      } catch (e) {
        out.traces = `error: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
      }
    }

    // ---- metrics:累计口径全量重算(自愈) ----
    if (this.cfg.metrics !== false) {
      try {
        const rows = this.engine.db
          .select({
            identity: schema.usageLedger.identity,
            consumer: schema.usageLedger.consumer,
            purpose: schema.usageLedger.purpose,
            model_class: schema.usageLedger.model_class,
            transport: schema.usageLedger.transport,
            calls: sql<number>`COUNT(*)`,
            tin: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_in}),0)`,
            tout: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_out}),0)`,
            cache: sql<number>`COALESCE(SUM(${schema.usageLedger.cache_read}),0)`,
            cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}),0)`,
          })
          .from(schema.usageLedger)
          .groupBy(schema.usageLedger.identity, schema.usageLedger.consumer, schema.usageLedger.purpose, schema.usageLedger.model_class, schema.usageLedger.transport)
          .all();
        const now = nano(new Date().toISOString());
        const t0 = nano(new Date(0).toISOString());
        const metric = (name: string, unit: string, key: "calls" | "tin" | "tout" | "cache" | "cost") => ({
          name,
          unit,
          sum: {
            aggregationTemporality: 2,
            isMonotonic: true,
            dataPoints: rows.map((r) => ({
              attributes: [
                attr("identity", String(r.identity ?? "")),
                attr("consumer", String(r.consumer ?? "")),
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
          .select({ created_ts: schema.ticket.created_ts, updated_ts: schema.ticket.updated_ts, stage: schema.ticket.stage })
          .from(schema.ticket)
          .where(inArray(schema.ticket.stage, TERMINAL))
          .all();
        const buckets = new Map<string, { counts: number[]; sum: number; count: number }>();
        for (const t of term) {
          const ms = new Date(t.updated_ts).getTime() - new Date(t.created_ts).getTime();
          const b = buckets.get(t.stage) ?? { counts: new Array<number>(bounds.length + 1).fill(0), sum: 0, count: 0 };
          const idx = bounds.findIndex((x) => ms <= x);
          b.counts[idx < 0 ? bounds.length : idx]!++;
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
        } as never);
        await this.post("metrics", { resourceMetrics: [{ resource: this.resource(), scopeMetrics: [{ scope: { name: "cospi" }, metrics }] }] });
        out.metrics = `sent ${metrics.length} metrics`;
      } catch (e) {
        out.metrics = `error: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
      }
    }

    // ---- logs:domain_events 增量(行 id 游标) ----
    if (this.cfg.logs !== false) {
      try {
        const evs = this.engine.db
          .select({ rid: sql<number>`rowid`, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
          .from(schema.domainEvents)
          .where(sql`rowid > ${cur.ev}`)
          .orderBy(sql`rowid`)
          .limit(1000)
          .all();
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
          next.ev = Number(evs[evs.length - 1]!.rid);
        }
        out.logs = `sent ${evs.length} logs`;
      } catch (e) {
        out.logs = `error: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
      }
    }

    this.writeCursor(next);
    return out;
    } finally {
      this.flushing = false;
    }
  }
}

/**
 * issue#87 A7②:OTLP logs 出库兼容为 LogSink 之一(daemon 运行日志流 → /v1/logs)。
 * append 即发(无内部缓冲),失败/退避/丢弃计数归 LogSinkHub 统一管线;flush 空实现。
 */
export function otlpLogsSink(cfg: OtlpConfig): LogSink {
  return {
    name: "otlp-logs",
    async append(batch) {
      if (batch.length === 0) return;
      const ts = nano(new Date().toISOString());
      await postJson(
        cfg.endpoint,
        "logs",
        {
          resourceLogs: [
            {
              resource: { attributes: [attr("service.name", cfg.service_name ?? "cospi")] },
              scopeLogs: [
                {
                  scope: { name: "cospi" },
                  logRecords: batch.map((line) => ({ timeUnixNano: ts, severityNumber: 9, body: { stringValue: line } })),
                },
              ],
            },
          ],
        },
        cfg.headers,
      );
    },
    flush() {},
  };
}
