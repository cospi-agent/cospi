import { schema, eq, and, sql, desc, type Db, type TicketRow, type ChannelCard } from "@cospi/core";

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

/** 远端适配器(issue#75):Webhook Worker / 独立服务——出站经签名 HTTP 投递,边缘验签与无状态身份翻译在远端;
 *  长连接型(QQ/飞书)属可选常驻桥接器,同样经此契约对接,不拖累核心部署形态。 */
export interface RemoteChannelAdapter {
  readonly name: string;
  /** 投递端点(HTTP 形)。 */
  endpointUrl?: string;
  /** Service Binding 形(CF Workers 装配代打;本地装配=可行动报错,不静默吞)。 */
  serviceBinding?: string;
  /** 端点鉴权:签名/凭据头(远端只验签,不藏业务)。 */
  auth?: { header: string; value: string };
  resolveTarget?(target: string): { kind: "dm" | "group"; id: string };
  capabilities?: ("dm" | "group" | "media")[];
}

/** 出站双形(issue#75):本地(同进程函数对象)与远端(签名 HTTP)同构注册、同语义失败处理。 */
export type ChannelEndpoint = ChannelAdapter | RemoteChannelAdapter;
const isRemote = (e: ChannelEndpoint): e is RemoteChannelAdapter => !("send" in e);

/** 卡片载荷(issue#9 P2)单一真源在 core(订阅/通知面);此处保留对外名 @cospi/channel → ChannelCard。 */
export type { ChannelCard } from "@cospi/core";

/** Kernel-facing surface PluginHost needs — ChannelManager satisfies it structurally. */
export interface ChannelBus {
  register(endpoint: ChannelEndpoint): void;
  unregister?(adapterName: string): void;
  ingest(adapterName: string, target: string, user: string, text: string, identity?: { provider: string; external_id: string }): Promise<void>;
}

/**
 * Bridges IM channels (registered by extension plugins) with the Router chat endpoint.
 * Inbound: plugin ingest -> POST /v1/chat (session = "<adapter>:<target>") -> reply back on the same thread.
 * Outbound: engine report for a ticket whose channel is "<adapter>:<target>" -> adapter.send
 * (deduped via the im_notify claim; a failed send releases the claim so a later event retries).
 * No adapters are built in: each transport is a self-contained extension (plugins/*.ts).
 */
export class ChannelManager implements ChannelBus {
  private readonly adapters = new Map<string, ChannelEndpoint>();
  private readonly baseUrl: string;
  private readonly token?: string; // 内部凭据(daemon.secret):/v1/chat 闸必开,ingest 必须携带(issue#9 P0)
  private readonly db: Db;

  constructor(opts: { baseUrl: string; db: Db; token?: string }) {
    this.baseUrl = opts.baseUrl;
    this.db = opts.db;
    this.token = opts.token;
    // im_notify v3(中危#10):PK=(ticket_id,assignment_id)——dry-run 重跑=新派遣=第二份报告照发;同派遣重试不重发。
    try {
      const cols = this.db.$client.prepare("PRAGMA table_info(im_notify)").all() as { name: string }[]; // ⚠ 不可移植点
      if (cols.length && !cols.some((c) => c.name === "assignment_id")) this.db.$client.exec("DROP TABLE im_notify"); // ⚠ 不可移植点
    } catch { /* 表不存在 */ }
    this.db.$client.exec(`CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, sent_ts TEXT, claim_ts TEXT, PRIMARY KEY(ticket_id, assignment_id))`); // ⚠ 不可移植点
    this.db.$client.exec(`CREATE TABLE IF NOT EXISTS tool_history(assignment_id TEXT NOT NULL, seq INTEGER NOT NULL, tool TEXT NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER, ts TEXT NOT NULL)`); // ⚠ 不可移植点
  }

  register(endpoint: ChannelEndpoint): void {
    this.adapters.set(endpoint.name, endpoint);
  }

  /** 出站统一投递(issue#75):本地=adapter.send/sendCard;远端=签名 HTTP(Service Binding 由 Workers 装配代打)。 */
  private async deliver(endpoint: ChannelEndpoint, target: string, payload: { text: string; card?: ChannelCard; visibility: string; redacted: boolean }): Promise<void> {
    if (isRemote(endpoint)) {
      await this.deliverRemote(endpoint, target, payload);
      return;
    }
    if (payload.card && endpoint.sendCard) {
      await endpoint.sendCard(target, payload.card);
      return;
    }
    await endpoint.send(target, payload.text);
  }

  /** 远端投递(issue#75):POST { target, text, card?, visibility, redacted }——脱敏/群摘要在投递前已完成,远端拿不到未脱敏全文。 */
  private async deliverRemote(rem: RemoteChannelAdapter, target: string, payload: { text: string; card?: ChannelCard; visibility: string; redacted: boolean }): Promise<void> {
    if (!rem.endpointUrl) throw new Error(`remote channel ${rem.name}: 无 endpointUrl(serviceBinding 形态由 Workers 装配代打,本地装配不可投)`);
    const res = await fetch(rem.endpointUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...(rem.auth ? { [rem.auth.header]: rem.auth.value } : {}) },
      body: JSON.stringify({ target, ...payload }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`remote channel ${rem.name}: HTTP ${res.status}`);
  }

  unregister(adapterName: string): void {
    this.adapters.delete(adapterName);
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
    await this.deliver(adapter, target, { text: reply, visibility: "owner", redacted: false }).catch((e) => console.error(`channel ${adapterName} send:`, e));
  }

  /**
   * Task ticket progressed/finished on an IM surface (channel = "<adapter>:<target>").
   * At-least-once via im_notify claim: sent_ts NULL=在途占位,2 分钟未确认按崩溃遗留回收重发(宁重勿丢);
   * failed sends release the claim so a later event retries. 有 sendCard 发卡,否则纯文本零回归。
   * §33.5 输出侧隔离:群(kind=group)且非 public 票只发一句状态摘要,全文留在面板。
   */
  async notify(ticket: TicketRow, assignmentId = "-"): Promise<void> {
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
    // 幂等=每(票,派遣)一次:同派遣重试不重发;sent_ts NULL=上次失败,交由 effects 退避重试节奏再试。
    const claim = this.db
      .insert(schema.imNotify)
      .values({ ticket_id: ticket.id, assignment_id: assignmentId, sent_ts: null, claim_ts: new Date().toISOString() })
      .onConflictDoNothing()
      .run();
    if (Number(claim.changes) === 0) {
      const row = this.db.select({ sent_ts: schema.imNotify.sent_ts }).from(schema.imNotify).where(and(eq(schema.imNotify.ticket_id, ticket.id), eq(schema.imNotify.assignment_id, assignmentId))).get();
      if (row?.sent_ts) return; // 已送达
    }
    const confirm = (): void => {
      this.db.update(schema.imNotify).set({ sent_ts: new Date().toISOString() }).where(and(eq(schema.imNotify.ticket_id, ticket.id), eq(schema.imNotify.assignment_id, assignmentId))).run();
    };
    try {
      // 卡面:本地=有 sendCard 才发卡;远端=卡随信封投递(渲染归远端)。群隔离先降级,远端拿不到未脱敏全文(issue#75)。
      const wantCard = isRemote(adapter) || !!adapter.sendCard;
      const card = wantCard ? this.cardOf(ticket) : undefined;
      if (card && redacted) {
        // 群隔离(中危#10):progressLines 带 stage note(错误全文/人批问题)、toolTrace 带工具名——整卡降级单行摘要。
        card.body = `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title} —已完成;完整报告见面板,群内公开需标 public`;
        card.progressLines = [];
        card.toolTrace = [];
      }
      await this.deliver(adapter, target, { text, ...(card ? { card } : {}), visibility: ticket.visibility ?? "owner", redacted });
      confirm();
    } catch (e) {
      this.db.delete(schema.imNotify).where(and(eq(schema.imNotify.ticket_id, ticket.id), eq(schema.imNotify.assignment_id, assignmentId))).run(); // release
      throw e; // 抛给 effects 队列:退避重试(中危#10)——终态票报告不再永久丢失
    }
  }

  /** 卡片装配(issue#9 P2):stage.changed 要素齐备后这里零补查地拼 progressLines/toolTrace。 */
  private cardOf(t: TicketRow): ChannelCard {
    const terminal = t.stage === "ready" || t.stage === "ended" || t.stage === "failed";
    const stages = this.db.select({ stage: schema.stageHistory.stage, note: schema.stageHistory.note }).from(schema.stageHistory).where(eq(schema.stageHistory.ticket_id, t.id)).orderBy(desc(schema.stageHistory.id)).limit(5).all();
    const tools = this.db
      .select({ tool: schema.toolHistory.tool, ok: schema.toolHistory.ok, duration_ms: schema.toolHistory.duration_ms })
      .from(schema.toolHistory)
      .where(sql`${schema.toolHistory.assignment_id} IN (SELECT ${schema.assignment.id} FROM ${schema.assignment} WHERE ${schema.assignment.ticket_id} = ${t.id})`)
      .orderBy(desc(schema.toolHistory.seq))
      .limit(8)
      .all();
    return {
      kind: t.stage === "failed" ? "error" : terminal ? "final" : "progress",
      body: t.report || t.brief || t.title,
      progressLines: stages.reverse().map((s: { stage: string; note: string | null }) => `${s.stage}${s.note ? ": " + s.note : ""}`),
      toolTrace: tools.reverse().map((x: { tool: string; ok: number; duration_ms: number | null }) => `${x.ok ? "✓" : "✗"} ${x.tool} ${x.duration_ms}ms`),
      footer: `${t.id} · ${t.stage}${t.user ? " · " + t.user : ""}`,
    };
  }
}
