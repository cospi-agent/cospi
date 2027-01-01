// issue#128/#129/#130 渠道输出契约(单一投递入口):
// - 契约=OutputDoc(core 单一真源);send=整份投递(OutputDoc|纯文本),stream=实时面(可选,只吃**整份快照**)。
//   旧富卡片中间形(ChannelCard/sendCard)已删:渠道侧不再预转换,渲染归渠道自己。
// - 唯一的形态选择点 = `ChannelManager.deliver`,它把 core 的 `deliverOutput` 当真实现用(不在渠道包里重写 reducer):
//   ① 源侧形状原样交给核心——纯文本/整份文档/增量帧流(源侧真有流式时才是流);帧流由核心逐帧折叠:
//      seq 连续才 apply,断号丢弃并置失步,失步到收口就回落整份文档,绝不把残缺快照交给渠道;
//   ② 渠道真有实时面(stream 方法 + caps.stream + caps.formats 覆盖本 format + 平台 capabilities 含 scope,四条件齐备)
//      → 走 stream,按 coalesceMs(默认 500ms)只投**最新一份整份快照**,绝不逐 delta 直发;
//   ③ 其余 → send(能力内投整份文档,能力外投纯文本,不把 OutputDoc 对象塞给纯文本渠道);
//   ④ 每次降级都 emit `output.degraded`{reason, degradeTo, sessionKey, at}(三因非静默);三因词表只描述**流式降级**,
//      与流式无关的失败(如 #142 actionRef 不可回溯)另发 `action.error`,不借道这里;
//   ⑤ 同一条**会话**上绝不让两条投递流交叠:新投递先清掉该会话级 key(`<渠道>:<target>`)上的在途流,
//      并 await 其迭代器 return();插件 reload 与 daemon stop 走同一条清场路径(给渠道名=清该渠道全部在途流)。
//      跨会话不做互斥(#143):投递流按会话独立,不同会话各走各的,新会话的投递不会掐掉别的会话在途的流。
// - 降级三因(#130,全非静默):① 源侧无流式 → send(reason=no-stream-source);② 渠道无流式/scope 或 format 不匹配
//   → send(reason=channel-no-stream);③ 流式中途失败(超时/中断/错误帧/断号失步)→ error 形态收口(reason=stream-error)。
// - 群隔离(§33.5)三态(public 全文 / 非 public 摘要 + 全文留面板 / 私聊全文)在 send/stream 两形态同样生效:
//   脱敏在**组装文档时**完成,两形态拿到的是同一份已脱敏文档,不因走流式而漏脱敏。
import {
  schema,
  eq,
  and,
  sql,
  desc,
  type Db,
  type TicketRow,
  type OutputDoc,
  type OutputContext,
  type ChatTurnContext,
  type OutputBlock,
  type OutputFrame,
  type ChannelCapabilities,
  type OutputChannel,
  type AbortableFrameStream,
  channelSupportsFormat,
  abortableOutputFrames,
  deliverOutput,
  streamDoc,
  OutputDocToText,
  OutputFrameQueue,
  outputRetryAfterMs,
  formatTrigger,
  replyAddress,
  markArtifactSent,
  listArtifactLinks,
  TRIGGER_NO_INSTANCE,
} from "@cospi/core";
import type { ActionRefService, OutputEffectQueue } from "@cospi/core";

/** 渠道输出能力位(issue#128;与 core `ChannelCapabilitiesSchema` 同形):stream=消费实时快照;formats=支持的 format id 列表(缺省/["*"]=不限);callbacks=交互回调(#131)。 */
export type ChannelCaps = ChannelCapabilities;

/**
 * One IM surface's outbound contract (#128 统一输出面). Target ids are adapter-scoped (e.g. Feishu chat_id).
 * 两种形态同属一个适配器:send(必填=整份投递);stream?(可选=实时面,只吃**整份快照**,upsert/整份替换)。
 */
export interface ChannelAdapter {
  readonly name: string;
  /**
   * 整份投递(单形态,OutputDoc 或纯文本)。旧 sendCard 中间形已删(issue#128):富渲染由 OutputDoc 块词表表达。
   * `opts.context`(#145)= 这一回合的 footer 原料,与正文**分栏**随投递带出:渠道爱怎么渲染怎么渲染,
   * 核心不猜它要不要 footer、也不替它把 footer 拼进正文(混进正文就再也分不开,而且 429/审计只看到整条文本)。
   */
  send(target: string, output: OutputDoc | string, opts?: { sessionKey?: string; context?: OutputContext }): Promise<void>;
  /** 实时面(可选,issue#128/#129):只消费**整份快照**(核心已逐帧折叠 + 按 coalesceMs 合并成最新一份,绝不逐 delta 直发);
   *  同 (target, sessionKey) 的后续快照=同一张 live 文档的整份替换(upsert),渲染自理。 */
  stream?(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string; context?: OutputContext }): Promise<void>;
  /** 输出能力位(stream/formats/callbacks;#128)。 */
  caps?: ChannelCaps;
  /** 平台能力串(dm/group/media);缺省=空数组(未声明任何平台能力→投递降级为纯文本)。 */
  capabilities?: string[];
  /** 无状态身份翻译(§33.4);映射归中心,插件只翻译。 */
  resolveSender?(e: unknown): { provider: string; external_id: string } | null;
  resolveTarget?(target: string): { kind: "dm" | "group"; id: string };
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
  capabilities?: string[];
}

/** 出站双形(issue#75):本地(同进程函数对象)与远端(签名 HTTP)同构注册、同语义失败处理。 */
export type ChannelEndpoint = ChannelAdapter | RemoteChannelAdapter;
const isRemote = (e: ChannelEndpoint): e is RemoteChannelAdapter => !("send" in e);

/** 不在契约里用 `isRemote?` 判别字段:远端形=无 send 方法(结构判别即 `!("send" in e)`),本地形=send 必填;加冗余判别位会允许自相矛盾的适配器(既 isRemote 又有 send)。 */

/** Kernel-facing surface PluginHost needs — ChannelManager satisfies it structurally. */
export interface ChannelBus {
  register(endpoint: ChannelEndpoint): void;
  unregister?(adapterName: string): void;
  /** #131 在途流清场口:插件 reload / daemon stop 时中断该渠道在途的投递流(缺省=全部)。 */
  clearLive?(adapterName?: string): void | Promise<void>;
  ingest(adapterName: string, target: string, user: string, text: string, identity?: { provider: string; external_id: string }, ref?: string): Promise<void>;
}

/** #130 降级三因(词表封闭):模型侧无流式 / 渠道侧无流式 / 流式中途失败。 */
export type DegradeReason = "no-stream-source" | "channel-no-stream" | "stream-error";
/** #130 降级落点:实时面收口 / 整份文档 / 纯文本。 */
export type DegradeTo = "stream" | "send" | "text";

export interface ChannelManagerOpts {
  baseUrl: string;
  db: Db;
  token?: string;
  /** issue#321 本机节点身份(= cospi.json 的 `node_id`,daemon 装配注入):入站回执建票拼 trigger 用;缺省 `local` 哨兵。 */
  nodeId?: string;
  /** #131 可交互动作引用面(只读反查 + 消费):Engine 的结构子集,缺省=不接线(带 ref 的入站按拒收处理)。 */
  refs?: ActionRefService;
  /** #130 `output.degraded` 域事件出口:daemon 装配接 engine.emit(落 domain_events + 总线,两形态可查);缺省 console.warn(不静默)。 */
  emit?: (type: string, subject: string, data: Record<string, unknown>) => void;
  /** #128/#129 实时面快照合并节拍(ms):最新一份整份快照至多每此间隔发一次;缺省 500。 */
  coalesceMs?: number;
  /** #136 终稿 durable 收口队列(Engine.addEffect 结构子集):final 经 once_key `deliver:<ticketId>:<assignmentId>` 幂等入队(重复/重放只一行);缺省=不接线(只用 im_notify claim)。 */
  effects?: OutputEffectQueue;
}

/** 投递源(#129 流式源端):纯文本 / 整份文档 / 增量帧流(源侧真有流式时才是流)。 */
type DeliverSource = string | OutputDoc | AsyncIterable<OutputFrame>;

interface DeliverOpts {
  visibility: string;
  redacted: boolean;
  /** 会话键(同源 ticket.channel / `<adapter>:<target>`)。 */
  sessionKey: string;
  /** 域事件 subject(ticket 报告=fine-grained `ticket:<id>`;会话回合缺省=sessionKey)。 */
  subject?: string;
  /** 本次投递的 format(渠道 caps.formats 判定用;整份文档取它自身的 format,帧流/纯文本取缺省 report)。 */
  format?: string;
  /** 本轮降级原因(内部用:远端信封要把降级标注随投递带出去)。 */
  degraded?: DegradeReason;
  /** 触发本次投递的动作引用(#131;只读反查取不到 → 显式降级为纯文本)。 */
  ref?: string;
  /** 本回合 footer 原料(#145):chat 回复/回执走纯文本形态时,原料随 opts 与远端信封带出,不拼进正文。 */
  context?: OutputContext;
  /** #136 durable 收口要素(票/派遣身份;与 ChannelManagerOpts.effects 齐备才入队 once_key)。 */
  ticketId?: string;
  assignmentId?: string;
  /** #155 洞③:发送方(person/user)——在途流槽按发送方分槽,同会话跨人不互掐(缺省=会话级单槽旧行为)。 */
  sender?: string;
}

/** 远端投递载荷(#128 统一形 + #137 跨形态一致,无 card 中间形):text 已由本地完成渲染/脱敏(兜底);doc/format=同一份已脱敏整份文档与 format 身份(远端同步认;纯文本源无此二字段);degraded=本轮降级原因(可选)。 */
interface RemoteEnvelope {
  target: string;
  text: string;
  /** #137:整份已脱敏文档(跨形态一致,远端接收方同步认;列表渲染/能力判定与本地 send 同源)。 */
  doc?: OutputDoc;
  /** #137:format 身份(取自 doc.format,跨形态一致)。 */
  format?: string;
  scope: "dm" | "group";
  visibility: string;
  redacted: boolean;
  sessionKey?: string;
  degraded?: DegradeReason;
}

/**
 * Bridges IM channels (registered by extension plugins) with the Router chat endpoint.
 * Inbound: plugin ingest -> POST /v1/chat (session = "<adapter>:<target>") -> reply back on the same thread.
 * Outbound: engine report for a ticket whose channel is "<adapter>:<target>" -> unified deliver (OutputDoc; #128/#129/#130).
 * (deduped via the im_notify claim; a failed send releases the claim so a later event retries).
 * No adapters are built in: each transport is a self-contained extension (plugins/*.ts).
 */
export class ChannelManager implements ChannelBus {
  private readonly adapters = new Map<string, ChannelEndpoint>();
  private readonly baseUrl: string;
  private readonly token?: string; // 内部凭据(daemon.secret):/v1/chat 闸必开,ingest 必须携带(issue#9 P0)
  private readonly nodeId: string;
  private readonly db: Db;
  private readonly refs: ActionRefService | undefined;
  private readonly effects: OutputEffectQueue | undefined;
  private readonly emitFn: (type: string, subject: string, data: Record<string, unknown>) => void;
  private readonly coalesceMs: number;
  /** #129/#143 在途投递流(键=会话级 `<渠道>:<target>`):同一条会话上绝不允许两条投递流交叠;跨会话各自独立,互不牵连。 */
  private readonly liveStreams = new Map<string, AbortableFrameStream>();

  constructor(opts: ChannelManagerOpts) {
    this.baseUrl = opts.baseUrl;
    this.db = opts.db;
    this.token = opts.token;
    this.nodeId = opts.nodeId ?? TRIGGER_NO_INSTANCE;
    this.refs = opts.refs;
    this.effects = opts.effects;
    this.emitFn = opts.emit ?? ((type, subject, data) => console.warn(`[${type}] ${subject} ${JSON.stringify(data)}`));
    this.coalesceMs = Math.max(0, opts.coalesceMs ?? 500);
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

  unregister(adapterName: string): void {
    this.adapters.delete(adapterName);
  }

  /** #129 清掉在途投递流:逐个 abort 并 **await 迭代器 return()**(幂等;不给 key=清全部)。
   *  三个入口共用同一条路:同一条通道的新投递、插件 reload、daemon stop。 */
  async clearLive(...keys: (string | undefined)[]): Promise<void> {
    const wanted = keys.filter((k): k is string => typeof k === "string" && k.length > 0);
    // 键只登记会话级 `<渠道>:<target>`(#143):给完整会话键=只清那一条;给渠道名=按前缀清该渠道全部在途流;不给=清全部。
    const hit = [...this.liveStreams.keys()].filter((k) => wanted.length === 0 || wanted.some((w) => k === w || k.startsWith(`${w}:`)));
    const streams = hit.map((k) => this.liveStreams.get(k)).filter((s): s is AbortableFrameStream => s !== undefined);
    for (const k of hit) this.liveStreams.delete(k);
    for (const s of streams) {
      s.abort();
      await s[Symbol.asyncIterator]().return?.();
    }
  }

  /**
   * #135 G1 源端接流:订阅总线的 `output.delta`(kernel worker 的 pi message_update text_delta)与
   * `assignment.process_closed`(流收口)→ 按派遣聚帧 `start → delta… → final` → 渠道真有实时面(四条件齐备)时
   * 经 `deliverOutput`(核心折叠 + coalesceMs 合并 + 三因降级)走 `adapter.stream`;无实时面的渠道不另开流
   * (整份报告仍走 notify 投递 + 降级三因,不重复也不回归)。external executor 无 delta 源 → 不触发(照旧 no-stream-source)。
   * 返回退订函数(issue#62 同款);`onEvent` 传 `engine.onEvent`。
   */
  attachLiveOutputs(onEvent: (fn: (e: { ts?: string; type: string; subject: string; data: unknown }) => void) => () => void): () => void {
    interface LiveState {
      queue: OutputFrameQueue;
      sessionKey: string;
      seq: number;
      text: string;
      /** #144:终稿 footer 原料要按票/派遣取模型与花费,所以开流时把身份存下来。 */
      ticketId: string;
    }
    const states = new Map<string, LiveState>();
    /** #139/#140 已判定"这条派遣不开直播面"的派遣(无渠道归属/无实时面/非 public 群票):一次判定终身有效,逐 delta 不再重查票面。 */
    const muted = new Set<string>();
    const close = (assignmentId: string): void => {
      const q = states.get(assignmentId);
      if (!q) {
        muted.delete(assignmentId);
        return;
      }
      states.delete(assignmentId);
      muted.delete(assignmentId);
      try {
        q.queue.push({
          t: "final",
          seq: ++q.seq,
          doc: {
            version: 1,
            format: "report",
            docId: `live:${assignmentId}`,
            sessionKey: q.sessionKey,
            blocks: [{ type: "Text", id: "body", text: q.text }],
            final: true,
            // #144:终稿才带 context(中间快照不带)——与 notify 的整份文档同一份原料。
            ...(q.ticketId ? { context: this.docContext(q.ticketId, assignmentId) } : {}),
          },
        });
      } finally {
        q.queue.close();
      }
    };
    const off = onEvent((e) => {
      const data = (e.data ?? {}) as Record<string, unknown>;
      if (e.type === "output.delta") {
        const assignmentId =
          typeof data.assignmentId === "string" && data.assignmentId !== ""
            ? data.assignmentId
            : e.subject.startsWith("assignment:") && e.subject.length > 11
              ? e.subject.slice(11)
              : "";
        const text = typeof data.text === "string" ? data.text : "";
        if (!assignmentId || text === "" || muted.has(assignmentId)) return;
        let st = states.get(assignmentId);
        if (!st) {
          const ticketId = typeof data.ticketId === "string" ? data.ticketId : "";
          const trow = ticketId
            ? this.db
                .select({ origin_trigger: schema.ticket.origin_trigger, visibility: schema.ticket.visibility, consumer: schema.ticket.consumer })
                .from(schema.ticket)
                .where(eq(schema.ticket.id, ticketId))
                .get()
            : undefined;
          const channel = trow ? this.addressOf(trow) : "";
          const sep = channel.indexOf(":");
          if (sep <= 0) {
            muted.add(assignmentId); // 没有渠道归属=没有直播面可开(逐 delta 别再重查)
            return;
          }
          const adapterName = channel.slice(0, sep);
          const target = channel.slice(sep + 1);
          const adapter = this.adapters.get(adapterName);
          const scope = adapter?.resolveTarget?.(target)?.kind ?? "dm";
          const visibility = trow?.visibility ?? "owner";
          const sender = trow?.consumer ?? undefined; // #155 洞③:按发送方分槽(同会话跨人不互掐)
          // §33.5 群隔离(#139):非 public 群票的 assistant 全文**不许进直播面**。脱敏只在文档装配层做,管不到这条面——
          //   逐 delta 喂的是 raw text,流出去就收不回;所以这里直接不开流,留给 notify() 走摘要文档(那条路两形态同一份脱敏文档)。
          if (!adapter || (scope === "group" && visibility !== "public")) {
            muted.add(assignmentId);
            return;
          }
          // 渠道真有实时面(fail-closed 四条件)才开流;无实时面的渠道保持 notify 整份投递(不另投一份,不回归三因降级)。
          if (isRemote(adapter) || !this.streamCapable(adapter, scope, "report")) {
            muted.add(assignmentId);
            return;
          }
          const queue = new OutputFrameQueue();
          queue.push({
            t: "start",
            seq: 0,
            doc: { version: 1, format: "report", docId: `live:${assignmentId}`, sessionKey: channel, blocks: [{ type: "Text", id: "body", text: "" }] },
          });
          st = { queue, sessionKey: channel, seq: 0, text: "", ticketId: ticketId };
          states.set(assignmentId, st);
          // 走到这里只剩两种情形:私聊(全文照出,收件人=票主)或 public 群票(显式公开)→ 票面 visibility 照实带上,别让缺省 owner 背锅。
          void this.deliverOutput(adapterName, target, queue, {
            sessionKey: channel,
            subject: `assignment:${assignmentId}`,
            format: "report",
            visibility,
            redacted: false,
            ...(sender ? { sender } : {}),
          }).catch((err) => {
            console.warn(`channel ${adapterName} live output:`, err);
          });
        }
        st.text += text;
        st.queue.push({ t: "delta", seq: ++st.seq, delta: { op: "appendText", blockId: "body", text } });
        return;
      }
      if (e.type === "assignment.process_closed" && e.subject.startsWith("assignment:") && e.subject.length > 11) {
        close(e.subject.slice(11));
      }
    });
    return () => {
      for (const id of [...states.keys()]) close(id);
      off();
    };
  }

  /** #128/#130 统一对外投递口(单形态):帧流(流式源)/ 整份 OutputDoc / 纯文本走同一条 deliver 路径。
   *  notify/ingest 内部同源;模型侧输出(流式或整份)也可直接喂这里(降级三因 + 脱敏 + stream/send 选择在此收口)。 */
  async deliverOutput(
    adapterName: string,
    target: string,
    src: DeliverSource,
    opts: { visibility?: string; redacted?: boolean; sessionKey?: string; subject?: string; format?: string; ref?: string; sender?: string } = {},
  ): Promise<void> {
    const adapter = this.adapters.get(adapterName);
    if (!adapter) throw new Error(`channel ${adapterName}: 未注册(拒绝投递,不静默丢输出)`);
    // #137:sessionKey 缺省从 OutputDoc 取(opts.sessionKey → doc.sessionKey → `<adapter>:<target>`;stream/live 卡 upsert 同键归属)。
    const docKey = typeof src !== "string" && !isAsyncIterable(src) ? src.sessionKey : undefined;
    const ctx: DeliverOpts = {
      visibility: opts.visibility ?? "owner",
      redacted: opts.redacted ?? false,
      sessionKey: opts.sessionKey ?? docKey ?? `${adapterName}:${target}`,
      ...(opts.subject ? { subject: opts.subject } : {}),
      ...(opts.format ? { format: opts.format } : {}),
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.sender ? { sender: opts.sender } : {}),
    };
    // issue#131 投递面收口 + #142:带引用(ref=触发本次投递的动作引用)时先只读反查(=getActionRef 一次,不消费)——
    // 取不到(查无此引用/已消费/非 open)= 交互面不可用 → 落 `action.error{kind:"ref_unavailable"}`(非静默)并回退纯文本(内容不能丢)。
    // 引用失效与"渠道没有流式面"无关,故**不借道** output.degraded:三因词表只描述流式降级,混进来=审计统计被污染。
    if (ctx.ref !== undefined) {
      const row = this.refs?.getActionRef(ctx.ref);
      if (!row || row.state !== "open") {
        // #154:审计事件载荷不带 `ref` 键(引用身份在 subject `actionRef:<ref>` 与 note 里)——否则总线派发的引用闸会把这条审计事件当回执再消费一次。
        this.emitFn("action.error", `actionRef:${ctx.ref}`, {
          kind: "ref_unavailable",
          note: `引用 ${ctx.ref} 不可用(查无/已消费/非 open;交互面不可用,改投纯文本)`,
        });
        const fallbackCtx = typeof src === "string" || isAsyncIterable(src) || ctx.context ? ctx : src.context ? { ...ctx, context: src.context } : ctx;
        const fallback = typeof src === "string" ? src : isAsyncIterable(src) ? "" : OutputDocToText(src);
        if (fallback !== "") await this.deliverSend(adapter, target, fallback, fallbackCtx);
        return;
      }
    }
    await this.deliver(adapter, target, src, ctx);
  }

  /**
   * 唯一的投递收口(#128 单形态 + #129 流式源端),四步:
   * ① 先清该**会话**在途的旧流(会话级 key `<渠道>:<target>`,并 await 其迭代器 return())——同一条会话上绝不让两条流交叠;
   * ② 源侧形状交给 core `deliverOutput` 归一:帧流逐帧折叠(seq 连续才 apply;断号丢弃 → 失步 → 回落整份文档);
   * ③ 形态:渠道真有实时面(四条件齐备)→ stream(按 coalesceMs 只投最新一份整份快照);其余 → send(整份/纯文本);
   * ④ 每次降级 emit `output.degraded`(reason 三因 + degradeTo + sessionKey + at),不静默。
   */
  private async deliver(endpoint: ChannelEndpoint, target: string, src: DeliverSource, opts: DeliverOpts): Promise<void> {
    const chatKey = `${endpoint.name}:${target}`;
    // #155 洞③:在途流槽按**发送方**(opts.sender=ticket.person/user)分槽——同会话跨人不互掐;
    // 无 sender(纯文本/旧调用)沿用会话级单槽。前缀清场仍兼容(`<adapter>:<target>::<sender>` 以 `<w>:` 开头)。
    const slotKey = opts.sender ? `${chatKey}::${opts.sender}` : chatKey;
    // ① 同一条会话上同一发送方绝不让两条投递流交叠(#143;跨发送方/跨会话的流彼此独立,串行化它们只会白等)。
    await this.clearLive(slotKey);
    let frames: AbortableFrameStream | undefined;
    try {
      // 纯文本(对话回复 / 引用回执)不是"降级输出":直投 send,不虚报 output.degraded。
      if (typeof src === "string") {
        await this.deliverSend(endpoint, target, src, opts);
        return;
      }
      const scope = endpoint.resolveTarget?.(target)?.kind ?? "dm";
      const local = isRemote(endpoint) ? null : endpoint;
      const streamed = isAsyncIterable(src);
      const formatId = opts.format ?? (streamed ? undefined : src.format);
      // ② 四条件齐备才认渠道真有实时面(fail-closed):stream 方法 + caps.stream + formats 覆盖本 format + capabilities 含 scope。
      const streamable = local !== null && this.streamCapable(local, scope, formatId ?? "report");
      // ③ 帧流挂进在途登记:reload/stop/下一条投递才可能把它中断(不登记=插件卸载后没人能停这条流)。
      frames = streamed ? abortableOutputFrames(src) : undefined;
      if (frames) this.liveStreams.set(slotKey, frames);
      let to: DegradeTo = "text";
      const streamFn = streamable ? local?.stream : undefined;
      const shim: OutputChannel = {
        send: async (t, output) => {
          to = (await this.deliverSend(endpoint, t, output, opts)) === "doc" ? "send" : "text";
        },
        ...(streamFn ? { stream: (t: string, snapshots: AsyncIterable<OutputDoc>) => streamFn(t, snapshots, { sessionKey: opts.sessionKey, ...(opts.context ? { context: opts.context } : {}) }) } : {}),
        capabilities: { stream: streamable, formats: local?.caps?.formats, callbacks: local?.caps?.callbacks === true },
      };
      // ④ 形态选择交给 core:能流式就把帧流交给它折叠 + 按 coalesceMs 合并成最新一份整份快照喂 stream。
      //    整份文档源的降级原因是当场可知的(远端信封要随投递带出去,不能等结果回来再补)。
      if (!streamed) {
        opts.degraded = (typeof src !== "string" && src.error !== undefined) ? "stream-error" : streamable ? "no-stream-source" : typeof src === "string" ? undefined : "channel-no-stream";
      } else if (!streamable) {
        opts.degraded = "channel-no-stream";
      }
      const r = await deliverOutput(shim, target, streamed ? (frames as AbortableFrameStream) : src, {
        sessionKey: opts.sessionKey,
        coalesceMs: this.coalesceMs,
        // #136 终稿 durable:票/派遣身份齐备 + effects 接线的才入队(once_key `deliver:<ticketId>:<assignmentId>`,幂等一行)。
        ...(this.effects && opts.ticketId && opts.assignmentId
          ? { durable: { queue: this.effects, ticketId: opts.ticketId, assignmentId: opts.assignmentId } }
          : {}),
        onWarn: (msg) => console.warn(`channel ${endpoint.name} output: ${msg}`),
      });
      // ⑤ 非静默:三因取 core 折叠/流式判定给出的值(no-stream-source / channel-no-stream / stream-error);
      //    degradeTo=stream(流式面收口) / send(整份文档) / text(纯文本兜底)。
      const reason: DegradeReason | undefined =
        r.degraded ?? (streamed ? (streamable ? undefined : "channel-no-stream") : streamable ? "no-stream-source" : "channel-no-stream");
      if (reason) this.emitDegraded(opts, reason, r.mode === "stream" ? "stream" : to);
    } finally {
      // #155 洞③:只收摊本投递自己注册的那条流(只清本槽 + identity 检查)——不误杀同会话他人的流/同槽后来者;
      // reload/stop 清场仍按渠道名前缀兜底。
      if (frames && this.liveStreams.get(slotKey) === frames) await this.clearLive(slotKey);
    }
  }

  /** #144 输出上下文(渠道 footer 原料;§33.5 脱敏文档不带):模型/票/tokens/花费,缺位=不填(不编数)。
   *  两本账不相加(#31 口径):花费只算 usage_ledger 该派遣名下的 settled 账,一条 settled 都没有才回退
   *  assignment.cost(kernel worker 恒传 0,所以必须先查账);没有 ledger 行(外派 executor 不经网关)就没有 model。 */
  private docContext(ticketId: string, assignmentId: string | undefined): OutputContext | undefined {
    const t = this.db.select({ model_alias: schema.ticket.model_alias }).from(schema.ticket).where(eq(schema.ticket.id, ticketId)).get();
    const context: OutputContext = { ticketId, ...(t?.model_alias ? { alias: t.model_alias } : {}) };
    if (!assignmentId || assignmentId === "-") return context; // 没有派遣身份=没有 tokens/花费可说
    const asg = this.db
      .select({ tokens_in: schema.assignment.tokens_in, tokens_out: schema.assignment.tokens_out, cost: schema.assignment.cost })
      .from(schema.assignment)
      .where(eq(schema.assignment.id, assignmentId))
      .get();
    if (!asg) return context;
    const settled = this.db
      .select({ model_id: schema.usageLedger.model_id, cost: schema.usageLedger.cost })
      .from(schema.usageLedger)
      .where(and(eq(schema.usageLedger.assignment, assignmentId), eq(schema.usageLedger.basis, "settled")))
      .all();
    const model = settled.at(-1)?.model_id;
    const cost = settled.length > 0 ? Number(settled.reduce((s, r) => s + (r.cost ?? 0), 0).toFixed(6)) : asg.cost;
    return {
      ...context,
      ...(model ? { model } : {}),
      ...(asg.tokens_in > 0 ? { tokensIn: asg.tokens_in } : {}),
      ...(asg.tokens_out > 0 ? { tokensOut: asg.tokens_out } : {}),
      ...(cost > 0 ? { costCny: cost } : {}),
    };
  }

  /** #128 流式能力判定(fail-closed:缺任一即 false,绝不"差不多"走流式):
   *  stream 方法在位 && caps.stream===true && caps.formats 含 format(缺省/["*"]=不限)&& 平台 capabilities 含 scope。
   *  #139 起调用方还要另查 §33.5 群隔离(非 public 群票不进直播面)——这条只判能力,不判可见性。 */
  private streamCapable(adapter: ChannelAdapter, scope: string, formatId: string): boolean {
    return typeof adapter.stream === "function" && adapter.caps?.stream === true && channelSupportsFormat(adapter.caps, formatId) && (adapter.capabilities ?? []).includes(scope);
  }

  /** #129 流式源端:渠道真有实时面 → 把已组装文档摊成增量帧流(空档 start → 逐块 delta → 全量 final);
   *  否则整份文档投递(#130 ①)。两形态拿到的都是**整份文档**,所以脱敏只做一次且两形态同样生效。 */
  private streamSource(endpoint: ChannelEndpoint, target: string, doc: OutputDoc): OutputDoc | AsyncIterable<OutputFrame> {
    const scope = endpoint.resolveTarget?.(target)?.kind ?? "dm";
    return !isRemote(endpoint) && this.streamCapable(endpoint, scope, doc.format) ? streamDoc(doc, { emptyFirst: true, chunk: 80 }) : doc;
  }

  /** #130 降级域事件:reason+degradeTo+sessionKey+at(一次降级投递一条;落 domain_events 可审计,不静默)。 */
  private emitDegraded(opts: DeliverOpts, reason: DegradeReason, degradeTo: DegradeTo): void {
    this.emitFn("output.degraded", opts.subject ?? opts.sessionKey, { reason, degradeTo, sessionKey: opts.sessionKey, at: new Date().toISOString() });
  }

  /** 远端投递(issue#75):POST 签名信封;失败抛错=交 effects 退避重试(不静默吞)。 */
  private async deliverRemote(rem: RemoteChannelAdapter, target: string, body: RemoteEnvelope): Promise<void> {
    if (!rem.endpointUrl) throw new Error(`remote channel ${rem.name}: 无 endpointUrl(serviceBinding 形态由 Workers 装配代打,本地装配不可投)`);
    const res = await fetch(rem.endpointUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...(rem.auth ? { [rem.auth.header]: rem.auth.value } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // #136 429 退让:读 Retry-After 头(秒)/retry_after 体,把等待时长挂在错误上 → effects 队列退避按它排期(不快速重试)。
      if (res.status === 429) {
        const hdr = res.headers.get("retry-after");
        const sec = hdr !== null && hdr.trim() !== "" ? Number(hdr) : NaN;
        let retryMs: number | undefined = Number.isFinite(sec) ? Math.max(0, sec * 1000) : undefined;
        if (retryMs === undefined) {
          try {
            retryMs = outputRetryAfterMs((await res.json()) as unknown);
          } catch { /* 坏响应体不挡 429 退让标注 */ }
        }
        if (retryMs !== undefined) throw Object.assign(new Error(`remote channel ${rem.name}: HTTP 429 (retry_after ${retryMs}ms)`), { retryAfterMs: retryMs });
      }
      throw new Error(`remote channel ${rem.name}: HTTP ${res.status}`);
    }
  }

  /**
   * 渠道侧"怎么投"(#128):整份文档或纯文本 → 本地 send / 远端签名信封。
   * 平台 capabilities 不含本 scope,或 caps.formats 不含本 format → 降级成纯文本(不把 OutputDoc 对象塞给纯文本渠道,
   * 也不丢错误态);这一判定的结果同时决定降级事件的 degradeTo(send / text)。
   */
  private async deliverSend(endpoint: ChannelEndpoint, target: string, src: OutputDoc | string, opts: DeliverOpts): Promise<"doc" | "text"> {
    const scope = endpoint.resolveTarget?.(target)?.kind ?? "dm";
    // #144/#145:footer 原料与正文**分栏**随投递带出(本地 opts / 远端信封同字段),核心从不把它拼进 text。
    // 整份文档自带 context(#144),纯文本回合的原料走 opts.context(#145);降级成纯文本时也不能把文档的原料丢掉。
    const footCtx = opts.context ?? (typeof src === "string" ? undefined : src.context);
    const sendOpts = {
      ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
      ...(footCtx ? { context: footCtx } : {}),
    };
    if (isRemote(endpoint)) {
      const text = typeof src === "string" ? src : OutputDocToText(src);
      await this.deliverRemote(endpoint, target, {
        target,
        text,
        ...(typeof src === "string" ? {} : { doc: src, format: src.format }), // #137:整份文档原样随信封,text 留本地渲染兜底
        scope,
        visibility: opts.visibility,
        redacted: opts.redacted,
        ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
        ...(opts.degraded ? { degraded: opts.degraded } : {}),
        ...(footCtx ? { context: footCtx } : {}), // #144/#145:远端信封同带(文档自带 context 或回合 context),不留"本地有 footer、远端查不到"的黑洞
      });
      return "text";
    }
    if (typeof src === "string") {
      await endpoint.send(target, src, Object.keys(sendOpts).length > 0 ? sendOpts : undefined);
      return "text";
    }
    const asDoc = (endpoint.capabilities ?? []).includes(scope) && channelSupportsFormat(endpoint.caps, src.format);
    if (asDoc) {
      await endpoint.send(target, src, Object.keys(sendOpts).length > 0 ? sendOpts : undefined);
      return "doc";
    }
    await endpoint.send(target, OutputDocToText(src), Object.keys(sendOpts).length > 0 ? sendOpts : undefined);
    return "text";
  }

  /** Inbound IM message -> Router chat -> answer back to the same chat. identity=插件 resolveSender 的翻译结果。
   *  issue#131:入站信封带不透明引用 ref(「按钮被点」这类回执)→ 先反查引用(同一条闸 actionReply,与事件面共用):
   *  反查失败=不建票、不进模型(Router 收不到这条,action.error 已落账),拒绝显式回渠道;成功=引用已消费并建票(票面记引用)。 */
  async ingest(adapterName: string, target: string, user: string, text: string, identity?: { provider: string; external_id: string }, ref?: string): Promise<void> {
    const adapter = this.adapters.get(adapterName);
    if (!adapter) return;
    const channel = `${adapterName}:${target}`;
    if (typeof ref === "string" && ref !== "") {
      const sendRefusal = async (msg: string): Promise<void> => {
        await this.deliverSend(adapter, target, msg, { visibility: "owner", redacted: false, sessionKey: channel, ref: ref })
          .catch((e) => console.error(`channel ${adapterName} send:`, e));
      };
      // issue#321:回执建票的票面主体 = trigger(哪来)+ consumer(为谁)。渠道侧只声明「哪来」(道+身份),
      // 投递地址就是本会话 channel(`<渠道>:<目标>`),消费者=发回执的人。
      const r = this.refs?.actionReply({ ref, text, trigger: formatTrigger({ instance: this.nodeId, lane: adapterName, identity: user }), consumer: user, replyTo: channel });
      if (r === undefined) {
        this.emitFn("action.error", `actionRef:${ref}`, { kind: "unknown_ref", note: "引用面未接线(回执拒,不建票不进模型)" }); // #154:不带 ref 键
        await sendRefusal(`回执拒收:引用 ${ref} 不可回溯(引用面未接线),已拒,不再触发。`);
        return;
      }
      if (!r.ok) {
        await sendRefusal(`回执拒收:${r.note}`);
        return;
      }
      await sendRefusal(`回执已受理:${r.ticketId}`);
      return;
    }
    const fail = async (err: { kind: string; message: string }): Promise<void> => {
      // issue#86 #3 + #130 ③:turn 级错误=结果的一部分;错误态必须显式呈现(绝不 0 字/兜底文案顶替),非静默 emit output.degraded。
      const doc: OutputDoc = {
        version: 1,
        format: "brief",
        docId: `chat:${channel}:error`,
        sessionKey: channel,
        blocks: [{ type: "Text", id: "error", text: `执行出错(${err.kind}): ${err.message}` }],
        final: true,
        error: err,
      };
      // 错误态是**整份文档**(不是流式):渠道能流式就经 stream 收口(它自己会折叠),否则纯文本直投。
      await this.deliver(adapter, target, doc, { visibility: "owner", redacted: false, sessionKey: channel, ...(user ? { sender: user } : {}) }).catch((e) => console.error(`channel ${adapterName} send:`, e));
    };
    try {
      const res = await fetch(`${this.baseUrl}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify({ message: text, session: channel, user, channel, ...(identity ? { identity } : {}) }),
      });
      // #145:daemon 随回复带出 context(本回合模型/别名/tokens/花费);没有=这一回合没打网关,不编数。
      const data = (await res.json()) as { reply?: string; error?: string | { kind?: string; message?: string }; context?: ChatTurnContext };
      const ctx = data.context && typeof data.context === "object" ? data.context : undefined;
      const err = turnErrorOf(data.error);
      if (err) return await fail({ ...err, ...(ctx ? { context: ctx } : {}) });
      const reply = typeof data.reply === "string" && data.reply.trim() ? data.reply : "";
      // issue#86 #3:0 字静默不可接受——空正文也走错误态(显式),不发空回复。
      if (!reply) return await fail({ kind: "empty_result", message: `本轮回复正文为空(HTTP ${res.status})`, ...(ctx ? { context: ctx } : {}) });
      // 普通回复=纯文本消息(非降级输出):直走 send(纯文本),不包装、不因流式缺位误报降级;footer 原料随 opts 带出。
      await this.deliverSend(adapter, target, reply, { visibility: "owner", redacted: false, sessionKey: channel, ...(ctx ? { context: ctx } : {}) }).catch((e) =>
        console.error(`channel ${adapterName} send:`, e),
      );
    } catch (e) {
      await fail(turnErrorOf(e) ?? { kind: "channel_error", message: String(e) });
    }
  }

  /**
   * Task ticket progressed/finished on an IM surface (channel = "<adapter>:<target>").
   * At-least-once via im_notify claim: sent_ts NULL=在途占位,2 分钟未确认按崩溃遗留回收重发(宁重勿丢);
   * failed sends release the claim so a later event retries.
   * §33.5 输出侧隔离:群(kind=group)且非 public 票只发一句状态摘要,全文留在面板;send/stream 两形态同一份脱敏文档。
   * #128/#129/#130:输出统一为 OutputDoc;源侧有流式能力时摊成增量帧流;三因降级非静默(emit output.degraded)。
   */
  /** issue#321 投递地址(`adapter:target`)不在 `ticket.trigger` 里 —— 中段只装「道」(`feishu`),装不下 `feishu:pm`。
   *  它在 `trigger_msg.channel`,按 `ticket.origin_trigger` 主键反查。查不到 = 这条票没有回推目标,**不猜、不退回中段**。 */
  // #348⑤:委托 core 的 replyAddress —— 与 Engine.replyAddress() 同一段反查只留一份实现。
  private addressOf(t: { origin_trigger: string | null }): string {
    return replyAddress(this.db, t) ?? "";
  }

  async notify(ticket: TicketRow, assignmentId = "-"): Promise<void> {
    const addr = this.addressOf(ticket);
    const sep = addr.indexOf(":");
    if (sep <= 0) return;
    const adapterName = addr.slice(0, sep);
    const adapter = this.adapters.get(adapterName);
    if (!adapter) return;
    const target = addr.slice(sep + 1);
    const kind = adapter.resolveTarget?.(target)?.kind ?? "dm";
    const redacted = kind === "group" && ticket.visibility !== "public";
    const turnErr = reportErrorOf(ticket.report_json);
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
      const doc = this.reportDoc(ticket, assignmentId, kind, redacted, turnErr);
      // #129 流式源端:渠道真有实时面 → 报告摊成增量帧流投递(核心折叠 + 500ms 合并成最新一份);
      // 否则整份文档投递。非 public 群票的摘要文档在两形态下是同一份,不存在"流式漏脱敏"这条路径。
      await this.deliver(adapter, target, this.streamSource(adapter, target, doc), {
        visibility: ticket.visibility ?? "owner",
        redacted,
        sessionKey: addr,
        ...(ticket.consumer ? { sender: ticket.consumer } : {}),
        subject: `ticket:${ticket.id}`,
        format: doc.format,
        // #136 终稿 durable 要素(与 deliver_report 的 once_key 同键 `deliver:<ticketId>:<assignmentId>`)。
        ticketId: ticket.id,
        assignmentId,
      });
      confirm();
    } catch (e) {
      this.db.delete(schema.imNotify).where(and(eq(schema.imNotify.ticket_id, ticket.id), eq(schema.imNotify.assignment_id, assignmentId))).run(); // release
      throw e; // 抛给 effects 队列:退避重试(中危#10)——终态票报告不再永久丢失
    }
    // #345:多目标投递 —— deliver_targets 逐目标投递 + markArtifactSent 落 sent_ts。
    // 与 DEC-34 回推路由独立:回推走 addressOf(trigger_msg.channel),多目标走 deliver_targets。
    await this.deliverMultiTarget(ticket, assignmentId);
  }

  /** #345:多目标投递循环 —— 按 ticket.deliver_targets 逐目标投递,成功落 sent_ts,已投不重投,失败留待补投。 */
  private async deliverMultiTarget(ticket: TicketRow, assignmentId: string): Promise<void> {
    const raw = ticket.deliver_targets;
    if (!raw) return;
    let targets: string[];
    try { targets = JSON.parse(raw) as string[]; } catch { return; }
    if (!Array.isArray(targets) || targets.length === 0) return;
    for (const addr of targets) {
      const sep = addr.indexOf(":");
      if (sep <= 0) continue;
      const adapterName = addr.slice(0, sep);
      const adapter = this.adapters.get(adapterName);
      if (!adapter) continue;
      const target = addr.slice(sep + 1);
      // 幂等:已投(sent_ts 非空)不重投
      const links = listArtifactLinks(this.db, { ticketId: ticket.id, target: addr });
      const alreadySent = links.some((l) => l.sentTs);
      if (alreadySent) continue;
      try {
        const doc = this.reportDoc(ticket, assignmentId, "dm", false);
        await this.deliver(adapter, target, doc, {
          visibility: ticket.visibility ?? "owner",
          redacted: false,
          sessionKey: addr,
          subject: `ticket:${ticket.id}:deliver`,
          format: doc.format,
          ticketId: ticket.id,
          assignmentId,
        });
        markArtifactSent(this.db, { ticketId: ticket.id, assignmentId, target: addr });
      } catch {
        // 失败留待补投(sent_ts 仍为 null)
      }
    }
  }

  /** 报告文档装配(#128):stage 要素齐备后这里零补查地拼 Text/ToolTrace 块;
   *  issue#86 #1 会话键=同源归属(ticket.channel)、#3 错误态取 Report 数据 report_json.error、#4 toolTrace 结构化。
   *  群隔离:非 public 群票只产出单块摘要文档(不携带报告/进度/工具名/错误正文),send 与 stream 两形态拿到同一份脱敏文档。 */
  private reportDoc(t: TicketRow, assignmentId: string, kind: "dm" | "group", redacted: boolean, turnErr?: { kind: string; message: string }): OutputDoc {
    const docId = `notify:${kind}:${t.id}:${assignmentId}`;
    const headline = `[任务 ${t.id} ${t.stage}] ${t.title}`;
    if (redacted) {
      return {
        version: 1,
        format: "brief",
        docId,
        sessionKey: this.addressOf(t),
        blocks: [{ type: "Text", id: "summary", text: `${headline} —已完成;完整报告见面板,群内公开需标 public` }],
        final: true,
      };
    }
    const blocks: OutputBlock[] = [];
    blocks.push(
      turnErr
        ? { type: "Text", id: "body", text: `${headline}\n执行出错(${turnErr.kind}): ${turnErr.message}` }
        : { type: "Text", id: "body", text: `${headline}\n${t.report ?? ""}`.trim() },
    );
    const tools = this.db
      .select({ tool: schema.toolHistory.tool, ok: schema.toolHistory.ok, duration_ms: schema.toolHistory.duration_ms })
      .from(schema.toolHistory)
      .where(sql`${schema.toolHistory.assignment_id} IN (SELECT ${schema.assignment.id} FROM ${schema.assignment} WHERE ${schema.assignment.ticket_id} = ${t.id})`)
      .orderBy(desc(schema.toolHistory.seq))
      .limit(8)
      .all();
    if (tools.length) {
      blocks.push({
        type: "ToolTrace",
        id: "trace",
        entries: tools.reverse().map((x: { tool: string; ok: number; duration_ms: number | null }) => ({ tool: x.tool, ok: x.ok === 1, durationMs: x.duration_ms ?? null })),
      });
    }
    return {
      version: 1,
      format: "report",
      docId,
      sessionKey: this.addressOf(t),
      blocks,
      final: true,
      ...(turnErr ? { error: turnErr } : {}),
      // #144:整份文档带 footer 原料(模型/票/tokens/花费);#139 起非 public 群票根本不开流,所以不存在"流式版掉了 context"。
      context: this.docContext(t.id, assignmentId),
    };
  }
}

/** turn 级错误归一(issue#86 #3):响应/Report 数据里的 error(string 或 {kind?,message?})→ 结构 {kind,message};空值/坏值不挡出站。 */
function turnErrorOf(raw: unknown): { kind: string; message: string } | undefined {
  if (typeof raw === "string") return raw.trim() ? { kind: "turn_error", message: raw } : undefined;
  if (raw instanceof Error) return { kind: raw.name || "Error", message: raw.message || String(raw) };
  if (raw && typeof raw === "object" && "message" in raw && typeof raw.message === "string" && raw.message.trim()) {
    const kind = "kind" in raw && typeof raw.kind === "string" && raw.kind ? raw.kind : "turn_error";
    return { kind, message: raw.message };
  }
  return undefined;
}

/** Report 数据(ticket.report_json)里的 turn 错误:解析失败/坏值只当无错误,绝不挡出站。 */
function reportErrorOf(reportJson: string | null): { kind: string; message: string } | undefined {
  if (!reportJson) return undefined;
  try {
    const parsed: unknown = JSON.parse(reportJson);
    if (parsed && typeof parsed === "object" && "error" in parsed) return turnErrorOf(parsed.error);
  } catch { /* 坏 report_json 不挡出站 */ }
  return undefined;
}

/** 投递源判别:流式帧流 vs 纯文本/整份文档(core `deliverOutput` 用同一判别)。 */
function isAsyncIterable(value: unknown): value is AsyncIterable<OutputFrame> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === "function";
}
