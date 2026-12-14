import type { DatabaseSync } from "node:sqlite";
import type { TicketRow } from "@cospi/core";

/** One IM surface's outbound contract. Target ids are adapter-scoped (e.g. Feishu chat_id). */
export interface ChannelAdapter {
  readonly name: string;
  send(target: string, text: string): Promise<void>;
  /** 富卡片(可选,issue#9 P2):实现则 notify 发卡,未实现降级纯文本零回归。 */
  sendCard?(target: string, card: ChannelCard): Promise<void>;
  /** 无状态身份翻译(§33.4);映射归中心,插件只翻译。 */
  resolveSender?(e: unknown): { provider: string; external_id: string } | null;
  resolveTarget?(target: string): { kind: "dm" | "group"; id: string };
  capabilities?: ("dm" | "group" | "media")[];
}

/** 卡片载荷(issue#9 P2):渠道自行渲染;progress=执行中、final=完成、error=失败。 */
export interface ChannelCard {
  kind: "progress" | "final" | "error";
  body: string;
  progressLines?: string[];
  toolTrace?: string[];
  footer?: string;
}

/** Kernel-facing surface ExtensionHost needs — ChannelManager satisfies it structurally. */
export interface ChannelBus {
  register(adapter: ChannelAdapter): void;
  ingest(adapterName: string, target: string, user: string, text: string, identity?: { provider: string; external_id: string }): Promise<void>;
}

/**
 * Bridges IM channels (registered by extension plugins) with the Router chat endpoint.
 * Inbound: plugin ingest -> POST /v1/chat (session = "<adapter>:<target>") -> reply back on the same thread.
 * Outbound: engine report for a ticket whose channel is "<adapter>:<target>" -> adapter.send
 * (deduped via the im_notify claim; a failed send releases the claim so a later event retries).
 * No adapters are built in: each transport is a self-contained extension (extensions/*.ts).
 */
export class ChannelManager implements ChannelBus {
  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly baseUrl: string;
  private readonly token?: string; // 内部凭据(daemon.secret):/v1/chat 闸必开,ingest 必须携带(issue#9 P0)
  private readonly db: DatabaseSync;

  constructor(opts: { baseUrl: string; db: DatabaseSync; token?: string }) {
    this.baseUrl = opts.baseUrl;
    this.token = opts.token;
    this.db = opts.db;
    // im_notify v2(issue#9 P3):sent_ts NULL=在途占位、claim_ts=占位时刻;旧版(sent_ts NOT NULL)整表重建——声明式缓存,最多多发一条,可接受。
    try {
      const cols = this.db.prepare("PRAGMA table_info(im_notify)").all() as { name: string }[];
      if (cols.length && !cols.some((c) => c.name === "claim_ts")) this.db.exec("DROP TABLE im_notify");
    } catch { /* 表不存在 */ }
    this.db.exec(`CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT PRIMARY KEY, sent_ts TEXT, claim_ts TEXT)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS tool_history(assignment_id TEXT NOT NULL, seq INTEGER NOT NULL, tool TEXT NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER, ts TEXT NOT NULL)`);
  }

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  /** Inbound IM message -> Router chat -> answer back to the same chat. identity=插件 resolveSender 的翻译结果。 */
  async ingest(adapterName: string, target: string, user: string, text: string, identity?: { provider: string; external_id: string }): Promise<void> {
    const adapter = this.adapters.get(adapterName);
    if (!adapter) return;
    const channel = `${adapterName}:${target}`;
    let reply: string;
    try {
      const res = await fetch(`${this.baseUrl}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify({ message: text, session: channel, user, channel, ...(identity ? { identity } : {}) }),
      });
      const data = (await res.json()) as { reply?: string; error?: string | { message?: string } };
      const errText = typeof data.error === "string" ? data.error : data.error ? JSON.stringify(data.error) : undefined;
      reply = data.reply ?? errText ?? `(网关无响应 ${res.status})`;
    } catch (e) {
      reply = `(对话通道故障: ${String(e)})`;
    }
    await adapter.send(target, reply).catch((e) => console.error(`channel ${adapterName} send:`, e));
  }

  /**
   * Task ticket progressed/finished on an IM surface (channel = "<adapter>:<target>").
   * At-least-once via im_notify claim: sent_ts NULL=在途占位,2 分钟未确认按崩溃遗留回收重发(宁重勿丢);
   * failed sends release the claim so a later event retries. 有 sendCard 发卡,否则纯文本零回归。
   * §33.5 输出侧隔离:群(kind=group)且非 public 票只发一句状态摘要,全文留在面板。
   */
  notify(ticket: TicketRow): void {
    const sep = ticket.channel.indexOf(":");
    if (sep <= 0) return;
    const adapterName = ticket.channel.slice(0, sep);
    const adapter = this.adapters.get(adapterName);
    if (!adapter) return;
    const target = ticket.channel.slice(sep + 1);
    const kind = adapter.resolveTarget?.(target)?.kind ?? "dm";
    const redacted = kind === "group" && ticket.visibility !== "public";
    const text = redacted
      ? `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title} —已完成;完整报告见面板,群内公开需标 public`
      : `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title}\n${ticket.report ?? ""}`.trim();
    const nowIso = new Date().toISOString();
    const claim = this.db
      .prepare("INSERT OR IGNORE INTO im_notify(ticket_id,sent_ts,claim_ts) VALUES(?,NULL,?)")
      .run(ticket.id, nowIso);
    if (Number(claim.changes) === 0) {
      const row = this.db.prepare("SELECT sent_ts, claim_ts FROM im_notify WHERE ticket_id=?").get(ticket.id) as { sent_ts: string | null; claim_ts: string | null } | undefined;
      if (row?.sent_ts) return; // 已送达
      if (!row?.claim_ts || Date.now() - Date.parse(row.claim_ts) <= 120_000) return; // 在途,别抢
      this.db.prepare("UPDATE im_notify SET claim_ts=? WHERE ticket_id=?").run(nowIso, ticket.id);
    }
    const confirm = (): void => {
      this.db.prepare("UPDATE im_notify SET sent_ts=? WHERE ticket_id=?").run(new Date().toISOString(), ticket.id);
    };
    const release = (e: unknown): void => {
      console.error(`channel ${adapterName} notify:`, e);
      this.db.prepare("DELETE FROM im_notify WHERE ticket_id=?").run(ticket.id); // release for a later retry
    };
    if (adapter.sendCard) {
      const card = this.cardOf(ticket);
      if (redacted) {
        // 群隔离(中危#10):progressLines 带 stage note(错误全文/人批问题)、toolTrace 带工具名——整卡降级单行摘要。
        card.body = `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title} —已完成;完整报告见面板,群内公开需标 public`;
        card.progressLines = [];
        card.toolTrace = [];
      }
      void adapter.sendCard(target, card).then(confirm).catch(release);
    } else {
      void adapter.send(target, text).then(confirm).catch(release);
    }
  }

  /** 卡片装配(issue#9 P2):stage.changed 要素齐备后这里零补查地拼 progressLines/toolTrace。 */
  private cardOf(t: TicketRow): ChannelCard {
    const terminal = t.stage === "ready" || t.stage === "ended" || t.stage === "failed";
    const stages = this.db.prepare("SELECT stage, note FROM stage_history WHERE ticket_id=? ORDER BY rowid DESC LIMIT 5").all(t.id) as { stage: string; note: string | null }[];
    const tools = this.db
      .prepare("SELECT tool, ok, duration_ms FROM tool_history WHERE assignment_id IN (SELECT id FROM assignment WHERE ticket_id=?) ORDER BY seq DESC LIMIT 8")
      .all(t.id) as { tool: string; ok: number; duration_ms: number }[];
    return {
      kind: t.stage === "failed" ? "error" : terminal ? "final" : "progress",
      body: t.report || t.brief || t.title,
      progressLines: stages.reverse().map((s) => `${s.stage}${s.note ? ": " + s.note : ""}`),
      toolTrace: tools.reverse().map((x) => `${x.ok ? "✓" : "✗"} ${x.tool} ${x.duration_ms}ms`),
      footer: `${t.id} · ${t.stage}${t.user ? " · " + t.user : ""}`,
    };
  }
}
