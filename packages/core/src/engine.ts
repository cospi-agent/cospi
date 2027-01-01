import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, lte, not, or, sql } from "drizzle-orm";
import type { Db } from "./db.ts";
import { LocalAssetStore, type AssetStore } from "./assets.ts";
import { captureWorkProducts, type ArtifactRef } from "./assets/capture.ts";
import { runDecision } from "./decision.ts";
import type { DecisionInput, DecisionResult, DecisionMode, RuleHit } from "./decision.ts";
import { openDb } from "./sqlite-node.ts";
import * as schema from "./schema.ts";
import { EventBus, isEventSource, type EventSource, type SysEvent } from "./events.ts";
import type { EngineHost } from "./host.ts";
import { createLocalFace } from "./paths.ts";
import { formatTrigger, parseTrigger, TRIGGER_NO_INSTANCE, TRIGGER_NO_IDENTITY, triggerChannel, triggerUser, replyAddress } from "./trigger.ts"; // issue#321 票面主体①的拼装/解析口(唯一真源);replyAddress=#348⑤ 投递地址反查唯一实现
import { WikiIndex } from "./wiki.ts";
import { envDeclsOf, envExpired, envGet, ENV_EXPIRING_LEAD_MS, SECRET_ENV_HINT, type EnvScopeKey, type PluginEnvDecl } from "./envdecl.ts";
import { sanitizeReport } from "./triage.ts";
import { candidateDue } from "./selfdev.ts";
import { SecretVault } from "./secrets.ts";
import { resolveActionRef, type ActionRefOutcome, type ActionRefLedger } from "./action.ts";
import { outputRetryAfterMs } from "./output.ts";

export type Stage = "open" | "queued" | "working" | "waiting_exec" | "waiting_human" | "ready" | "failed" | "ended" | "reopened";

/** issue#104 票面来源枚举(source 列):外部单据绑定走显式声明,缺省按渠道推断(见 SubmitInput.source);issue#118 增 mesh(跨机 handoff)。 */
export type TicketSource = "github" | "tapd" | "channel" | "manual" | "mesh";

/** issue#107 决策留痕行(decision_log;漏斗全路径可回放)。 */
export type DecisionLogRow = typeof schema.decisionLog.$inferSelect;
/** issue#115 票树深度上限(2–3 层拍板,实现期定 3):超深派生 fail-closed 拒(防套娃)。 */
export const MAX_TREE_DEPTH = 3;

/**
 * issue#105 出厂外部状态映射(权威表=配置层 config/sync-map.json,资产版本层可钉;改映射不改代码):
 * 外部状态 ↔ cospi stage 双向;"reopened" ↔ 终态复活(走 reopenTicket,#104 联动)。
 */
export const DEFAULT_SYNC_MAP: Record<string, { to_stage: Record<string, string>; to_status: Record<string, string> }> = {
  github: {
    to_stage: { open: "queued", reopened: "reopened", in_progress: "working", merged: "ended", closed: "ended" },
    to_status: { open: "open", queued: "open", working: "in_progress", waiting_exec: "in_progress", waiting_human: "in_progress", ready: "closed", failed: "closed", ended: "closed", reopened: "reopened" },
  },
  tapd: {
    to_stage: { new: "queued", reopened: "reopened", in_progress: "working", resolved: "ended", closed: "ended" },
    to_status: { open: "new", queued: "new", working: "in_progress", waiting_exec: "in_progress", waiting_human: "in_progress", ready: "resolved", failed: "closed", ended: "closed", reopened: "reopened" },
  },
  // issue#118 A2A Task 生命周期对齐(只对齐元数据/生命周期语义,协议全量不实现):Task states ↔ cospi stage。
  a2a: {
    to_stage: { submitted: "queued", working: "working", "input-required": "waiting_human", "auth-required": "waiting_human", completed: "ended", canceled: "ended", rejected: "failed", failed: "failed" },
    to_status: { open: "submitted", queued: "submitted", working: "working", waiting_exec: "working", waiting_human: "input-required", ready: "completed", failed: "failed", ended: "canceled", reopened: "working" },
  },
};

/**
 * issue#104 出厂允许转移表(`DEFAULT_STAGE_TRANSITIONS`):权威表在配置层 `<stateDir>/config/stages.json`
 * (资产版本层,改映射表不改代码;整表替换本默认,与随包模板同文)。同阶段自转移恒允许,不列。
 * 终态(ready/failed/ended)复活必须走 `reopened` 过场——终态不许原地抽回。
 */
export const DEFAULT_STAGE_TRANSITIONS: Record<string, Stage[]> = {
  // 活跃态之间按工单生命周期流转;failed/ended 从任何活跃态恒可达(错误/收口路径永不被转移表卡死);
  // working→queued=租约回收重试(reclaimLease attempt++ 回队)。
  open: ["queued", "ended", "failed"],
  queued: ["working", "waiting_exec", "waiting_human", "ended", "failed"],
  working: ["queued", "waiting_exec", "waiting_human", "ready", "ended", "failed"],
  waiting_exec: ["queued", "working", "ended", "failed"],
  waiting_human: ["queued", "working", "ended", "failed"],
  ready: ["reopened"],
  failed: ["reopened"],
  ended: ["reopened"],
  reopened: ["queued", "working", "waiting_exec", "waiting_human", "ended", "failed"],
};

/** ExecRegistry 名册条目(§32.7;owner/stale 硬闸见 02 单实现)。 */
export interface ExecDef {
  id: string;
  caps: string[];
  enabled?: boolean;
  max_parallel?: number;
  owner?: string;
}

export interface SubmitInput {
  text: string;
  /** issue#321 票面主体①「从哪来」= 整条 `@<instance>/<lane>/<identity>`。由传输层/装配层给出,不从任务正文推断。 */
  trigger?: string;
  /** issue#321 票面主体②「为谁做」= person id。给不出 = null ⇒ 落 waiting_human 且 decision_log 标 recipient=none。 */
  consumer?: string;
  /** issue#321 投递地址 `adapter:target`(回推路由 + sessionKey 用)。与 trigger 中段(只装道)不是一件事;缺省 = 无回推目标。 */
  replyTo?: string;
  alias?: string;
  envTier?: string;
  /** 绑定的托管仓库名(repofs `repo add` 注册过);worker 直接在 cospi/<ticket> worktree 里干活。 */
  repo?: string;
  /** M11 拉取面:external=不外派本机 worker,等外部执行体 poll/claim;human=人执行(02 单:提交即 waiting_human,自由回执即交付)。 */
  execHint?: "external" | "human";
  /** 任务声明能力(§32 封闭词表);缺省=最小集 fail-closed。 */
  caps?: string[];
  /** 票种:triage=排障链(证据链报告契约+宿主裁决可用);analysis=问一问分析链(结论=数据+引用,报告语义照常);chat=对话回合票(同步回包,不经派工);task/todo=worker 派生/待办标签(POST /v1/tickets 白名单,引擎无特判)。 */
  kind?: "triage" | "analysis" | "token-request" | "chat" | "task" | "todo";
  /** 票级硬顶(M12):网关预检执法,超限 429——不能只靠模型自觉收口。 */
  maxCalls?: number;
  maxTokens?: number;
  /** 派工排队档(插队):0=常规(缺省),>0=高优——tick 认领按 (priority desc, id) 出队,只改认领顺序,不动并发/预算/审批闸。 */
  priority?: number;
  /** 回合关联键:回合票=turn id;派生票=所属回合/幂等键(<assignment>:<hash16>),供归因反查;不进 origin(外部单据归并键)语义。 */
  turnRef?: string;
  /** M15 输出侧隔离(§33.5):true=public(群/渠道可发全文);默认 owner=全文只回私聊+面板。 */
  public?: boolean;
  /** M16 外部同步(§43):外部来源引用(如 `github:owner/repo#12`);同一 origin 不重复建票(双来源归并)。 */
  origin?: string;
  /** issue#104 外部单据引用(`github:pr#N`/`tapd:xxx`);与 `origin`(去重键)分工,`origin` 语义不动。 */
  externalRef?: string;
  /** issue#104 来源枚举(github/tapd/channel/manual);缺省按渠道推断:有 channel="channel",否则 "manual"。 */
  source?: TicketSource;
  /** M18 破坏性四档(§46):readonly/artifact=无审批;reversible=可回滚副作用;irreversible=不可逆——dry-run 清单+人批后才执行。 */
  destructive?: "readonly" | "artifact" | "reversible" | "irreversible";
  /** M18 review 换执行体(§46):被审票 id。硬闸:alias 不得与被审票相同(写的人不能审自己的活,fail-closed)。 */
  reviewOf?: string;
  /** issue#76 票面版本戳:manifest digest(内容可核验,声明面+执行面;普通票打标跑,不可逆/自进化档要求全可核验)。 */
  assetSha?: string;
  /** issue#52 跨节点委派防环:信封 hop_count(缺省 0;超上限 fail-closed 拒建单 + ticket.hop_limit_exceeded)。 */
  hop_count?: number;
  /** issue#52 来源节点 id(信封 from;审计与防环定位用)。 */
  origin_node?: string;
  /** issue#115 票树:父票 id(review_of 演化为父子指针;reviewOf 缺省即 parent)。 */
  parent?: string;
  /** issue#115 子票策略(配置声明):聚合=全部完成/一票否决/加权;失败升级=等人裁/重派。 */
  subPolicy?: { aggregation?: "all" | "veto" | "weighted"; onFail?: "waiting_human" | "redispatch" };
  /** issue#321 委托授权上下文:**不再带 person**(委托方恒等于 consumer = 同一事实两个真源)。只认传输层身份,任务正文自称一律不读。 */
  delegation?: { scope?: string[]; request?: string };
  /**
   * issue#131 回执链:本票由「按钮被点」这类回执建单时带上那条动作的不透明引用(`aref_` 前缀 24 位十六进制)。
   * 形状不合法(长度/字符集不符)= 按「引用不可回溯」拒建单;合法但查无此引用/已耗尽/已过期 = 引用已被消费或作废,同样拒。
   */
  actionRef?: string;
  /** issue#131 回执链:本次提交烧掉的额度(元;缺省 0=不烧)。计费口径:一条引用至多记一笔,重放不重记。 */
  /** issue#289 DEC-06:多目标投递清单(`channel:address` 形);缺省 = 不指向具体目标(target="")。 */
  deliverTargets?: string[];
  cost?: number;
}

/** issue#96 进程内执行体当轮回包(与 finishAssignment 同形;ok=false 走 #86 turn 错误态)。 */
export interface InlineExecResult {
  ok: boolean;
  result?: string;
  error?: string;
  errorKind?: string;
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
  /** false=收口时抑制投递面:不入 deliver_report、不发 worker-report(对话回合直答给提问者,不再向渠道推卡)。 */
  deliver?: boolean;
}

export interface LedgerRecord {
  gw_request_id: string;
  ts: string;
  trigger: string | null;
  identity: string | null;
  consumer: string | null;
  purpose: string | null;
  ticket: string | null;
  assignment: string | null;
  provider: string | null;
  model_id: string | null;
  model_class: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read: number | null;
  reasoning: number | null;
  transport: string;
  status: string;
  latency_ms: number;
  http_status: number | null;
  cost: number;
  /** M11 两本账:实测=settled(默认),外部执行体自报=reported_external。 */
  basis?: "settled" | "reported_external";
  /** issue#124 场景路由:本次调用归属的场景(路由/预算主体);null/缺省=未归属(#123 起由归因头写入)。 */
  scene?: string | null;
  /** issue#127 输出格式身份(`spec:<id>` / `<插件>:<id>`);null/缺省=纯文本简写。 */
  format?: string | null;
}

export interface TicketRow {
  id: string;
  created_ts: string;
  updated_ts: string;
  stage: Stage;
  title: string;
  brief: string;
  /** issue#321 票面主体①「从哪来」= `@<instance>/<lane>/<identity>`。派生视图走 trigger.ts 解析,不另存列;第三段只审计,不参与授权判定。 */
  trigger: string;
  origin_trigger: string | null;
  model_alias: string;
  env_tier: string;
  repo: string | null;
  plan_hash: string | null;
  report: string | null;
  report_ts: string | null;
  exec_hint: string | null;
  caps: string | null;
  exec_attempts: number;
  kind: string | null;
  budget_calls: number | null;
  budget_tokens: number | null;
  report_json: string | null;
  human: string | null;
  /** issue#321 票面主体②「为谁做」= person id(= waiting_human 收件人)。 */
  consumer: string | null;
  visibility: string;
  origin: string | null;
  destructive: string;
  review_of: string | null;
  dryrun: string | null;
  asset_sha: string | null;
  asset_dirty: number;
  /** issue#104 Blocked 独立维度 + 外部单据引用(不混 stage;`origin` 是渠道来源不动)。 */
  blocked_reason: string | null;
  external_ref: string | null;
  source: string | null;
  /** issue#115 票树:父子关联 + 子票策略(JSON:{aggregation:"all"|"veto"|"weighted",onFail:"waiting_human"|"redispatch"})。 */
  parent_id: string | null;
  sub_policy: string | null;
  /** issue#116 on-behalf-of(JSON:{person,scope?,request?}):委托人身份贯穿派生链,防 confused deputy。 */
  /** issue#321 委托授权上下文(JSON:{scope?,request?}):沿票链单调降权;委托方在 `consumer` 列,不在这里。 */
  delegation: string | null;
  /** issue#131 回执链:派生本票的那条动作回执引用(可空;空=非回执建单)。 */
  /** issue#289 DEC-06:多目标投递清单(JSON 数组字符串;null=不指向具体目标)。 */
  deliver_targets: string | null;
  action_ref: string | null;
}

export interface AssignmentRow {
  id: string;
  ticket_id: string;
  created_ts: string;
  started_ts: string | null;
  ended_ts: string | null;
  status: string;
  cwd: string | null;
  session_dir: string | null;
  pid: number | null;
  result: string | null;
  error: string | null;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  /** issue#131 回执链:触发本派遣的那条动作回执引用(可空)。 */
  action_ref: string | null;
}

export interface TriggerQueueRow {
  id: string;
  ts: string;
  source: string;
  kind: string;
  key: string | null;
  text: string;
  status: "pending" | "ignored" | "routed" | "failed";
  verdict: string | null;
  verdict_by: string | null;
  ticket_id: string | null;
  next_ts: string | null;
}

export class BusyError extends Error {}

interface EffectRow {
  id: number;
  kind: string;
  payload: string;
  attempts: number;
}

type Handler = (payload: Record<string, unknown>) => Promise<void> | void;

const now = () => new Date().toISOString();
const uid = (p: string) => `${p}_${randomUUID().slice(0, 8)}`;

/** env 残影:只显尾 4 位+长度——「只能设不能读」的显示面。 */
const envHint = (v: string): string => `••••${v.slice(-4)}(${v.length}字)`;

/** issue#101 过期巡检节流:daemon 循环里 sweepEnvExpiry 至多这个间隔跑一次。 */
const ENV_SWEEP_INTERVAL_MS = 15 * 60_000;

/** issue#131 actionRef 缺省时效(ms;= docs config/output.json 的 `ttl` 缺省,0/null=不过期须显式声明)。 */
const ACTION_REF_TTL_MS = 24 * 3_600_000;

/** issue#131 actionRef 终态(consumed/failed)清账保留窗(ms):超龄删行;事件存 domain_events 可回放,不留无限增殖的引用行。 */
const ACTION_REF_RETENTION_MS = 24 * 3_600_000;

/** issue#131 actionRef 行(exec_action_ref 行形;state 词表 open/consumed/failed 真源在写入方)。 */
export type ActionRefRow = typeof schema.execActionRef.$inferSelect;

/** 惰性入档入参:外部原始事件进 trigger_queue(status 'routed',永不 triage)。 */
export interface RecordEventInput {
  source: EventSource;
  kind: string;
  text: string;
  key?: string;
}

/** issue#74 装配契约:数据面与本地宿主组件面皆可注入(内存/替代 SQLite 驱动 + PURE_HOST → 无盘启动);
 *  缺省=本地开箱(行为与注入前完全一致)。纯域/云端显式传 `PURE_HOST`(零磁盘、无 Git 脏门)。 */
export interface EngineOpts {
  readOnly?: boolean;
  /** issue#321 本机节点身份(= cospi.json 的 `node_id`)。由装配层读出注入;缺省 = `local` 哨兵(不是节点身份)。
   *  硬闸在装配层:daemon 缺 `node_id` 拒启,不在这里兜。 */
  nodeId?: string;
  bus?: EventBus;
  /** 数据面实例(驱动见 db.ts SqliteDriver);缺省 openLocalDb(<stateDir>/cospi.db)。 */
  db?: Db;
  /** 本地宿主能力面(host.ts):磁盘/Git 行为全走这组缝;缺省 createLocalFace(本地全量)。 */
  host?: EngineHost;
  /** issue#202: 执行侧引用面(资产面)注入位点(采集链唯一后端)。缺省=注入位点决定:openEngine 本地形态缺省建 <stateDir>/assets;
   *  纯域/云端(显式注入 PURE_HOST 等)⇒ 缺省无 ⇒ 采集链显式关死(不落盘, 不替执行体猜)。 */
  assets?: AssetStore;
  /** #346:ProcessorRegistry 注入位点 —— routeDispatch 决策后接实际派发(execClaim/dispatch 的生产调用方)。缺省=不接线(只供决策点+留痕,#318 原状)。 */
  processors?: import("./processor.ts").ProcessorRegistry;
}

/**
 * 分位数口径(#284,唯一真源):最近秩(nearest-rank,向上取整)—— 升序数组的第 ⌈q·n⌉ 项(1-based)。
 *
 * 选它而不是线性插值:插值会吐出没被**任何一次真实调用**耗时超过的数(如 12 个样本插值出的 p95),
 * 面板上看着像"最慢一次花了这么久",实际没有那一次 ⇒ 观测数不可回溯。
 * 样本 < 2 个 ⇒ `null`:一个样本的 p50/p95 是同一个数,给出来等于把"没数据"伪装成"有数据"。
 */
export function nearestRankPercentile(sorted: readonly number[], q: number): number | null {
  if (sorted.length < 2) return null;
  const rank = Math.min(Math.max(Math.ceil(q * sorted.length), 1), sorted.length);
  return sorted[rank - 1] ?? null;
}

export class Engine implements ActionRefLedger {
  db: Db;
  stateDir: string;
  /** issue#321 `trigger` 第一段与跨机信封 `from` 的唯一来源。 */
  readonly nodeId: string;
  workersDir: string;
  /** Search index over wiki/ output (<stateDir>/wiki); lazily re-syncs on every query. */
  wiki: WikiIndex;
  /** Presentation hook: called when a report lands (daemon console/SSE in M3). */
  onReport: ((ticket: TicketRow, assignmentId: string | null) => void | Promise<void>) | undefined;
  private handlers = new Map<string, Handler>();
  /** 事件总线:emit 上总线,onEvent 从总线订阅(issue#14:全系统一条总线)。 */
  readonly bus: EventBus;
  /**
   * 已知凭据名单(issue#41):驻留内存,只用于把明文从「要离开可信内存的文本」里拔掉。
   * 任何出口都不得从这里读回原值,审计也只记规则名与次数。
   */
  readonly vault = new SecretVault();
  /** 名单里已有过的值(含已轮换掉的旧值):重算名单时不撤,轮换 ≠ 失效。 */
  private lastEnvValues = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** issue#101 过期巡检节流(sweepEnvExpiry):daemon 循环里至多 15 分钟一次。 */
  private lastEnvSweep = 0;
  private readonly host: EngineHost;
  /** issue#202: 执行侧引用面(资产面);缺省=装配位点决定(见 EngineOpts.assets)。 */
  readonly assets: AssetStore | undefined;
  /** #346:ProcessorRegistry(routeDispatch 决策后接实际派发的生产调用方);缺省=不接线。 */
  readonly processors: import("./processor.ts").ProcessorRegistry | undefined;
  /** issue#96 进程内执行体在跑的派遣(execInline):tick 恢复不得把在跑当孤儿重派;进程重启即清空=照常重放。 */
  private readonly inlineRuns = new Set<string>();

  constructor(stateDir: string, opts: EngineOpts = {}) {
    this.bus = opts.bus ?? new EventBus();
    this.stateDir = stateDir;
    // 缺省 = `local` 哨兵(=「这台机器没有节点身份」,**不是**一个节点身份)。
    // 硬闸在装配层:daemon 启动缺 `node_id` 直接拒启(main.ts),纯域/注入式装配与台架才走到这个缺省。
    this.nodeId = opts.nodeId ?? TRIGGER_NO_INSTANCE;
    this.host = opts.host ?? createLocalFace(stateDir);
    this.assets = opts.assets;
    this.processors = opts.processors;
    this.host.ensureDirs(stateDir);
    this.workersDir = join(stateDir, "workers");
    this.db = opts.db ?? openDb(join(stateDir, "cospi.db"), opts);
    this.wiki = new WikiIndex(this.db, join(stateDir, "wiki"), opts);
    this.refreshVault(); // 库里已有的键值先入名单(含轮换前的旧值:活跃会话窗口里它们仍解得开)
    this.on("deliver_report", async (p) => {
      const ticketId = String(p.ticketId);
      const assignmentId = typeof p.assignmentId === "string" ? p.assignmentId : null;
      const data = { ticketId, assignmentId };
      // issue#89 deliver 幂等:同一次派遣(ticketId+assignmentId)以「渠道确认成功」为唯一 delivered 事实——
      // 崩溃重放/重复入队见到既有 delivered 记录即收口,绝不产生第二张卡或第二条成功记录。
      if (this.deliveryRecorded(ticketId, assignmentId)) return;
      const ticket = this.getTicket(ticketId);
      if (!ticket) return; // 票已不在:无可投递物,收口但不伪造 delivered
      this.emit("report.deliver_attempt", `ticket:${ticketId}`, data);
      try {
        // onReport 抛错=effects 队列退避重试(中危#10):IM 报告不再丢——排期由退避承担,失败留痕(含错误)。
        await this.onReport?.(ticket, assignmentId);
      } catch (err) {
        const message = this.scrubOut(String((err as Error)?.message ?? err), "report.deliver", `ticket:${ticketId}`) ?? "";
        this.emit("report.deliver_failed", `ticket:${ticketId}`, { ...data, error: message });
        throw err;
      }
      // 渠道确认成功才记送达(report_ts=送达时刻):审计时点归正——渠道确认前不给已送达证据。
      this.db.update(schema.ticket).set({ report_ts: now(), updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
      this.emit("report.delivered", `ticket:${ticketId}`, data);
    });
    // 接线(issue#33 进化流):git 托管插件回执变更单已建(mr_created)→报告补链接,
    // 再经原渠道回推(deliver_report→onReport→渠道 notify:im_notify 恰好一次,群聊产出隔离随 notify 执法)。
    this.on("mr_created", (p) => {
      const ticketId = String(p.ticketId ?? "");
      const url = typeof p.url === "string" ? p.url : "";
      // issue#61 纯 Git 模式回执:无托管平台单时带分支名+变更摘要,照样补报告经原渠道回推。
      const branch = typeof p.branch === "string" ? p.branch : "";
      const summary = typeof p.summary === "string" ? p.summary : "";
      const t = this.getTicket(ticketId);
      if (!t || (!url && !branch)) return;
      const line = url ? `变更单: ${url}` : `变更分支: ${branch}(纯 Git,无托管单)${summary ? `\n${summary}` : ""}`;
      const report = t.report && t.report.includes(line) ? t.report : `${t.report ? `${t.report}\n` : ""}${line}`;
      this.db.update(schema.ticket).set({ report, updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
      this.addEffect("deliver_report", { ticketId, assignmentId: "mr_link" }, `deliver:mr:${ticketId}`);
    });
  }

  /** 每个 kind 只许一个处理器:重复注册=劫持/误配,直接抛错(§49)。 */
  on(kind: string, h: Handler): void {
    if (this.handlers.has(kind)) throw new Error(`effect handler 重复注册: ${kind}(一个 kind 只能有一个处理器)`);
    this.handlers.set(kind, h);
  }

  /** 域事件订阅(§43 github-sync 出站联动用):经事件总线投递,回调形不变 {ts,type,subject,data};监听者异常不外溢(总线隔离)。 */
  /** issue#62:返回退订函数(Set 删除幂等,重复调用无害)——重载/停用不再残留旧监听者。 */
  onEvent(fn: (e: { ts: string; type: string; subject: string; data: unknown }) => void): () => void {
    return this.bus.subscribe((e) => {
      const { subject: _subject, ts: _ts, ...data } = e.context as Record<string, unknown>;
      fn({
        ts: typeof e.context.ts === "string" ? e.context.ts : e.timestamp.toISOString(),
        type: e.type === "cospi" ? e.action : `${e.type}:${e.action}`,
        subject: e.sessionKey,
        data,
      });
    });
  }

  /** issue#62:效果处理器注销口(停用/重载收尾用;未注册返回 false,幂等)。 */
  off(kind: string): boolean {
    return this.handlers.delete(kind);
  }

  /** issue#89:同一次派遣(ticketId+assignmentId)的 delivered 记录即送达唯一事实,重放据此幂等收口。 */
  private deliveryRecorded(ticketId: string, assignmentId: string | null): boolean {
    const rows = this.db.select({ data: schema.domainEvents.data }).from(schema.domainEvents)
      .where(and(eq(schema.domainEvents.type, "report.delivered"), eq(schema.domainEvents.subject, `ticket:${ticketId}`)))
      .all() as { data: string | null }[];
    return rows.some((r) => {
      try {
        const d = JSON.parse(r.data ?? "{}") as { assignmentId?: unknown };
        return (typeof d.assignmentId === "string" ? d.assignmentId : null) === assignmentId;
      } catch {
        return false;
      }
    });
  }

  /** issue#25 事务内只入 outbox:domain_events 行随事务落库,总线投递压到 COMMIT 之后——ROLLBACK 连缓冲一并丢,不漏回滚事件。 */
  private txDepth = 0;
  private txBusBuffer: SysEvent[] = [];

  /** 事务收口:BEGIN→fn→COMMIT;抛错整体回滚并丢弃缓冲投递(事件行随库一起消失)。 */
  private tx<T>(fn: () => T, mode: "" | " IMMEDIATE" = ""): T {
    this.db.$client.exec(`BEGIN${mode}`); // ⚠ 不可移植点
    this.txDepth++;
    try {
      const out = fn();
      this.db.$client.exec("COMMIT"); // ⚠ 不可移植点
      this.txDepth--;
      if (this.txDepth === 0) {
        const buffered = this.txBusBuffer;
        this.txBusBuffer = [];
        for (const ev of buffered) void this.bus.emit(ev).catch(() => undefined); // #24 异步总线:订阅失败不外溢
      }
      return out;
    } catch (e) {
      try {
        this.db.$client.exec("ROLLBACK"); // ⚠ 不可移植点
      } catch { /* 事务未开启/已回滚 */ }
      this.txDepth--;
      if (this.txDepth === 0) this.txBusBuffer = [];
      throw e;
    }
  }

  /**
   * 域事件:落 domain_events 行(outbox),总线投递事务内压后、COMMIT 后出——订阅方永远看不到被回滚的状态。
   * **不是审计事实**的瞬时事实请走 `emitEphemeral`(逐 delta 这类),别让事件表当传输缓冲用(#140)。
   */
  emit(type: string, subject: string, data: unknown = {}): void {
    const ts = now();
    this.db.insert(schema.domainEvents).values({ ts, type, subject, data: JSON.stringify(data) }).run();
    const ev: SysEvent = {
      type: "cospi",
      action: type,
      source: "domain",
      sessionKey: subject,
      context: { ...(data as Record<string, unknown>), subject, ts },
      timestamp: new Date(),
      messages: [],
    };
    if (this.txDepth > 0) this.txBusBuffer.push(ev);
    else void this.bus.emit(ev).catch(() => undefined); // #24 异步总线:订阅失败不外溢,emit 保持同步收口语义
  }

  /**
   * 瞬时事件(#140):只过总线,不落 domain_events。
   * 用于「不是审计事实」的高频事实:kernel worker 的逐 delta text_delta 就是典型——一条长回答几百上千条,
   * 逐条 INSERT 既是写放大(每条一次 WAL commit),又把 auditBundle 的 output_events(500 条上限)刷满,
   * 把真正的 output.degraded 挤出审计面。总线仍逐条投递,所以订阅方(渠道 live 流)拿到的内容一条不少。
   * 无事务:这类事件不参与事务原子性,不进 domain_events 就没有「回滚后残留」的问题,故不压 txBusBuffer。
   */
  emitEphemeral(type: string, subject: string, data: unknown = {}): void {
    const ev: SysEvent = {
      type: "cospi",
      action: type,
      source: "domain",
      sessionKey: subject,
      context: { ...(data as Record<string, unknown>), subject, ts: now() },
      timestamp: new Date(),
      messages: [],
    };
    void this.bus.emit(ev).catch(() => undefined); // 同 #24:订阅者异常隔离,不外溢
  }

  /**
   * 长跑磁盘治理:终态(ready/failed/ended)工单超过 days 天 → 删 workers/<id>/session
   * (会话 JSONL 已由 archive 插件入归档仓,报告在库,本地无需长留)。产物目录保留。
   * days<=0 关闭。返回清理的目录数。启动时跑一次即可。
   */
  gcWorkerSessions(days: number): number {
    if (!(days > 0)) return 0;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db
      .select({ id: schema.ticket.id })
      .from(schema.ticket)
      .where(and(inArray(schema.ticket.stage, ["ready", "failed", "ended"]), lt(schema.ticket.updated_ts, cutoff)))
      .all();
    let n = 0;
    for (const r of rows) {
      if (this.host.removeDir(join(this.workersDir, r.id, "session"))) n++;
      // 表清理(低危#10):im_notify/tool_history 随终态票清掉,不再无上限累积(表未建时静默)。
      try {
        this.db.delete(schema.imNotify).where(eq(schema.imNotify.ticket_id, r.id)).run();
        this.db.delete(schema.toolHistory)
          .where(sql`assignment_id IN (SELECT id FROM assignment WHERE ticket_id = ${r.id})`)
          .run();
      } catch { /* 表未建(无渠道/无工具历史) */ }
    }
    return n;
  }

  /** issue#104 终态集:复活必须走 `reopened` 过场(`reopenTicket`),终态不许原地抽回。 */
  static readonly TERMINAL_STAGES: Stage[] = ["ready", "failed", "ended"];

  /**
   * issue#104 允许转移表(`<stateDir>/config/stages.json`,资产版本层,热读):`{ "transitions": { "<from>": ["<to>", …] } }`。
   * 缺失=出厂默认(DEFAULT_STAGE_TRANSITIONS);文件在但坏=fail-closed 抛错,不静默回退出厂默认。
   */
  stageTransitions(): Record<string, Stage[]> {
    const text = this.host.stagesJson();
    if (text === null) return DEFAULT_STAGE_TRANSITIONS;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("config/stages.json 非法:不是合法 JSON(转移表在配置层,fail-closed 不回退出厂默认)");
    }
    const transitions: unknown = raw && typeof raw === "object" && "transitions" in raw ? raw.transitions : undefined;
    if (!transitions || typeof transitions !== "object" || Array.isArray(transitions)) {
      throw new Error('config/stages.json 非法:缺 "transitions" 对象');
    }
    const map: Record<string, Stage[]> = {};
    for (const [from, tos] of Object.entries(transitions)) {
      if (!Array.isArray(tos) || tos.length === 0 || tos.some((to) => typeof to !== "string" || !to)) {
        throw new Error(`config/stages.json 非法:${from} 的目标必须是非空字符串数组`);
      }
      map[from] = tos as Stage[]; // 形状已在上方逐项校验(非空字符串数组)
    }
    return map;
  }

  setStage(ticketId: string, stage: Stage, note?: string): void {
    const from = this.getTicket(ticketId)?.stage ?? null;
    if (from !== null && from !== stage && !(this.stageTransitions()[from] ?? []).includes(stage)) {
      // issue#104 转移断言:非法转移拒绝并留痕(终态复活须走 reopened;允许表=config/stages.json)。
      this.emit("stage.transition_rejected", `ticket:${ticketId}`, { from, to: stage, note: note ?? null });
      throw new Error(`非法阶段转移 ${from} → ${stage}(终态复活须走 reopened;允许表见 config/stages.json)`);
    }
    this.db.update(schema.ticket).set({ stage, updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
    const histId = Number(this.db.insert(schema.stageHistory)
      .values({ ticket_id: ticketId, stage, from_stage: from, ts: now(), note: note ?? null }).run().lastInsertRowid);
    // issue#105 票动→推回:外部绑定票(ex 非空)的阶段变更入 sync.push 效果(once_key=历史行号,插件消费推外部)。
    const linked = this.getTicket(ticketId);
    if (linked?.external_ref) {
      this.addEffect("sync.push", { ticket: ticketId, stage, from, external_ref: linked.external_ref }, `sync:${ticketId}:${histId}`);
    }
    // sendCard 数据面(issue#9 P2):事件自带卡片要素(title/channel/durationMs/stageSeq),消费方零补查。
    const t = this.getTicket(ticketId);
    const seq = this.db.select({ n: sql<number>`COUNT(*)` })
      .from(schema.stageHistory).where(eq(schema.stageHistory.ticket_id, ticketId)).get()?.n ?? 0;
    this.emit("stage.changed", `ticket:${ticketId}`, {
      from,
      stage,
      note: note ?? null,
      title: t?.title ?? null,
      trigger: t?.trigger ?? null,
      durationMs: t ? Math.max(0, Date.now() - Date.parse(t.created_ts)) : null,
      stageSeq: seq,
    });
  }


  /** issue#321 反查投递地址。`trigger` 中段只承载「道」,装不下 `<道>:<地址>` 这种「道+地址」复合串 ⇒
   *  回推路由与 sessionKey 用的地址从 `trigger_msg.channel` 取(按 origin_trigger 主键查,每票一次)。
   *  返 null = 这条票没有回推目标(提交方没给渠道),**不猜、不退回中段**。 */
  replyAddress(t: TicketRow): string | null {
    // #348⑤:委托 trigger.ts 的 replyAddress —— 与 channel 侧同一段反查只留一份实现。
    return replyAddress(this.db, t);
  }

  /** issue#115 票树:父链深度(根=0;不含自身)。 */
  treeDepth(ticketId: string): number {
    let d = 0;
    let cur = this.getTicket(ticketId);
    while (cur?.parent_id) {
      d++;
      cur = this.getTicket(cur.parent_id);
    }
    return d;
  }

  /** issue#115 票树:根票 id。 */
  treeRoot(ticketId: string): string {
    let cur = this.getTicket(ticketId);
    while (cur?.parent_id) cur = this.getTicket(cur.parent_id);
    return cur?.id ?? ticketId;
  }

  /** issue#115 票树:全成员(含根;BFS 广度收集)。 */
  treeMembers(rootId: string): string[] {
    const out = [rootId];
    const queue = [rootId];
    while (queue.length) {
      const cur = queue.shift()!;
      const kids = this.db.select({ id: schema.ticket.id }).from(schema.ticket).where(eq(schema.ticket.parent_id, cur)).all();
      for (const k of kids) {
        out.push(k.id);
        queue.push(k.id);
      }
    }
    return out;
  }

  /**
   * issue#115 账目归根票:树级用量聚合(usage_ledger 按根票聚合)。
   * §6 两本账:按 basis 分列,不把 reported_external 并进 settled;无账行的 done 派遣单独计数(禁止并 0)。
   */
  treeUsage(rootId: string): { tokens: number; cost: number; settled: number; reported: number; unreported: number } {
    const members = this.treeMembers(rootId);
    const rows = this.db.select({
      basis: sql<string>`COALESCE(basis,'settled')`,
      tokens: sql<number>`COALESCE(SUM(COALESCE(${schema.usageLedger.tokens_in},0) + COALESCE(${schema.usageLedger.tokens_out},0)), 0)`,
      cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}), 0)`,
    }).from(schema.usageLedger).where(inArray(schema.usageLedger.ticket, members)).groupBy(sql`1`).all();
    const unreported = this.db.select({ n: sql<number>`COUNT(*)` })
      .from(schema.assignment)
      .where(and(
        inArray(schema.assignment.ticket_id, members),
        eq(schema.assignment.status, "done"),
        sql`NOT EXISTS (SELECT 1 FROM usage_ledger u WHERE u.assignment = ${schema.assignment.id})`,
      ))
      .get();
    let settled = 0;
    let reported = 0;
    for (const r of rows) {
      if (r.basis === "reported_external") reported += Number(r.cost);
      else settled += Number(r.cost);
    }
    return {
      tokens: rows.reduce((s, r) => s + Number(r.tokens), 0),
      cost: rows.reduce((s, r) => s + Number(r.cost), 0),
      settled,
      reported,
      unreported: Number(unreported?.n ?? 0),
    };
  }

  /** issue#115 取消传播:父取消→级联取消子票(防孤儿烧钱;pending/running 派遣一并作废,无孤儿 running)。 */
  cancelDescendants(ticketId: string, note = "parent cancelled"): number {
    let n = 0;
    for (const id of this.treeMembers(ticketId).slice(1)) {
      this.db.update(schema.assignment)
        .set({ status: "cancelled" })
        .where(and(eq(schema.assignment.ticket_id, id), inArray(schema.assignment.status, ["pending", "running"])))
        .run();
      this.db.update(schema.effects)
        .set({ status: "done", last_error: "cancelled by tree cancel" })
        .where(and(eq(schema.effects.kind, "launch_worker"), eq(schema.effects.status, "pending"), sql`json_extract(payload,'$.ticketId') = ${id}`))
        .run();
      const t = this.getTicket(id);
      if (t && !Engine.TERMINAL_STAGES.includes(t.stage)) {
        this.setStage(id, "ended", note);
        n++;
      }
    }
    return n;
  }

  /**
   * issue#115 聚合回填(配置声明):全部子票终态后按策略汇回主票——
   * all=子报告全量聚合;veto=一票否决(有失败即父等人裁);weighted=附树级成本。
   */
  aggregateTree(parentId: string): { done: boolean; rolled: boolean } {
    const kids = this.db.select().from(schema.ticket).where(eq(schema.ticket.parent_id, parentId)).all() as TicketRow[];
    if (!kids.length) return { done: true, rolled: false };
    if (!kids.every((k) => Engine.TERMINAL_STAGES.includes(k.stage))) return { done: false, rolled: false };
    const parent = this.getTicket(parentId);
    if (!parent || Engine.TERMINAL_STAGES.includes(parent.stage)) return { done: true, rolled: false };
    let policy: { aggregation?: string } = {};
    try {
      policy = parent.sub_policy ? JSON.parse(parent.sub_policy) : {};
    } catch { /* 坏策略=缺省 */ }
    const failed = kids.filter((k) => k.stage === "failed");
    if (policy.aggregation === "veto" && failed.length) {
      // 一票否决→父等人裁;若失败升级(onFail)已把父送进等人,不重复开卡(单飞)。
      if (parent.stage !== "waiting_human") {
        this.askHuman(parentId, { question: `子票否决:${failed.length}/${kids.length} 失败。父票如何处置?`, options: ["重派子票", "接受现状收口"] });
      }
      return { done: true, rolled: true };
    }
    const agg = kids.map((k) => `— ${k.id} [${k.stage}] ${k.title}: ${(k.report ?? "").slice(0, 200)}`).join("\n");
    const usage = this.treeUsage(this.treeRoot(parentId));
    const weight = policy.aggregation === "weighted" ? `\n(树级成本:${usage.cost.toFixed(4)} 元;树 tokens:${usage.tokens})` : "";
    this.db.update(schema.ticket).set({ report: `[子票汇回·${kids.length} 张]\n${agg}${weight}`, updated_ts: now() }).where(eq(schema.ticket.id, parentId)).run();
    // 汇回落点:有失败(onFail 已升级)或父已等人裁时不抽走人工环节,只回填报告;全绿才过场 ready
    // (queued→working→ready 合法链,与 reopenTicket 同款过场语义;转移地图 config/stages.json 执法)。
    if (failed.length === 0 && parent.stage !== "waiting_human") {
      if (parent.stage === "queued") this.setStage(parentId, "working", "sub-tree 汇回过场(子链完工)");
      this.setStage(parentId, "ready", `sub-tree rolled up(${policy.aggregation ?? "all"})`);
    }
    this.emit("ticket.tree_rolled_up", `ticket:${parentId}`, { children: kids.length, failed: failed.length, aggregation: policy.aggregation ?? "all" });
    return { done: true, rolled: true };
  }

  /**
   * issue#104 终态复活(对接 #84「从这里重跑」):终态 → `reopened` 过场 → to(默认 queued 重新入队),原子两跳;
   * stage_history 的 from→to 可还原「之前/之后到过的状态」全链。非终态/不存在拒绝,不动库。
   */
  reopenTicket(ticketId: string, note?: string, to: Stage = "queued"): { ok: boolean; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "票不存在" };
    if (!Engine.TERMINAL_STAGES.includes(t.stage)) return { ok: false, error: `非终态不可复活:${t.stage}` };
    try {
      this.tx(() => {
        this.setStage(ticketId, "reopened", note ?? "reopen");
        this.setStage(ticketId, to, note ?? "reopened → restored");
      });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true };
  }

  /** issue#104 Blocked 独立维度:置阻塞不改 stage(看板角标+筛选用);reason 必填。 */
  blockTicket(ticketId: string, reason: string): boolean {
    const t = this.getTicket(ticketId);
    const r = reason.trim();
    if (!t || !r) return false;
    this.db.update(schema.ticket).set({ blocked_reason: r, updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
    this.emit("ticket.blocked", `ticket:${ticketId}`, { reason: r, stage: t.stage });
    return true;
  }

  /** issue#104 解卡:清 blocked_reason,stage 原地不动(解卡原地复活,不跳阶段)。 */
  unblockTicket(ticketId: string): boolean {
    const t = this.getTicket(ticketId);
    if (!t || t.blocked_reason === null) return false;
    this.db.update(schema.ticket).set({ blocked_reason: null, updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
    this.emit("ticket.unblocked", `ticket:${ticketId}`, { stage: t.stage });
    return true;
  }

  /** 逐工具轨迹(issue#9 P2):卡片 toolTrace 与复盘共用;seq=作业内工具序号(从 1 起)。 */
  private toolHistoryReady = false;

  /**
   * 重算已知凭据名单:库内 env_kv 全量 + 宿主环境里明显是凭据的键。
   * 轮换掉的老值留在名单里——活跃会话窗口里它们仍然解得开,迟到的输出还可能带出来。
   * 名单只用于输出面把明文拔掉,不是任何注入口;规模到顶即止(见 SecretVault#full)。
   */
  private refreshVault(): void {
    const seen = new Set<string>();
    const keep = (value: string | undefined, name = "known-value"): void => {
      if (value === undefined || seen.has(value)) return;
      seen.add(value);
      this.vault.add(value, name);
    };
    for (const v of this.lastEnvValues) keep(v); // 老值不撤名单:轮换 ≠ 失效
    this.lastEnvValues = seen;
    try {
      for (const r of this.db.select({ value: schema.envKv.value }).from(schema.envKv).all()) if (SecretVault.isSecretLike("env_kv", r.value)) keep(r.value, "env_kv");
    } catch {
      /* 表还没建(首次启动/只读探针):名单留空,特征规则仍然生效 */
    }
    // 键名像凭据 **且** 值也像:COSPI_HOME/PI_WORKDIR 这类路径键收进来 = 每条票必 400(子串匹配误伤)。
    for (const [name, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (!(/^(COSPI_|MASTRAP_|PI_)/.test(name) || /_(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)$/.test(name))) continue;
      if (!SecretVault.isSecretLike(name, v)) continue;
      keep(v, name);
    }
    // 只写在工程 .env 里、没录进 env_kv 的凭据同样要入名单——否则上行闸门看不见它。
    // issue#74:本地 .env 扫描面整体在宿主侧(见 paths.ts createLocalFace);纯域模式不扫盘。
    for (const text of this.host.envTexts()) this.vault.addEnvText(text);
  }

  /** 出口脱敏:没命中=原文逐字不变;命中才改写并发审计事件(只记规则名与次数,不回显原值)。 */
  private scrubOut(text: string | undefined, where: string, subject: string): string | undefined {
    if (!text) return text;
    const r = this.vault.redact(text);
    if (Object.keys(r.hits).length === 0) return text;
    this.emit("secret.redacted", subject, { where, hits: r.hits });
    return r.text;
  }

  /** P0-5 计划段兜底名单:写/执行类工具(pi 内建 write/edit/bash/powershell + codemode 脚本面)。 */
  static readonly PLAN_BLOCKED_TOOLS: Record<string, true> = { write: true, edit: true, bash: true, powershell: true, codemode: true };

  logTool(assignmentId: string, seq: number, tool: string, ok: boolean, durationMs: number | null): void {
    if (!this.toolHistoryReady) {
      this.db.$client.exec(`CREATE TABLE IF NOT EXISTS tool_history(assignment_id TEXT NOT NULL, seq INTEGER NOT NULL, tool TEXT NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER, ts TEXT NOT NULL)`); // ⚠ 不可移植点
      this.toolHistoryReady = true;
    }
    // P0-5 计划段(dry-run plan/awaiting)物理兜底:写/执行类工具不记成功 + 留痕——提示词不是执法。
    const a = this.getAssignment(assignmentId);
    const t = a ? this.getTicket(a.ticket_id) : undefined;
    const blocked = (t?.dryrun === "plan" || t?.dryrun === "awaiting") && Engine.PLAN_BLOCKED_TOOLS[tool.toLowerCase()] === true;
    this.db.insert(schema.toolHistory)
      .values({ assignment_id: assignmentId, seq, tool, ok: ok && !blocked ? 1 : 0, duration_ms: durationMs === null ? null : Math.max(0, durationMs), ts: now() })
      .run();
    if (blocked) this.emit("tool.plan_blocked", `assignment:${assignmentId}`, { ticket: a?.ticket_id ?? null, tool, seq });
  }

  toolHistory(assignmentId: string, limit = 20): { seq: number; tool: string; ok: boolean; durationMs: number | null }[] {
    const rows = this.db
      .select({ seq: schema.toolHistory.seq, tool: schema.toolHistory.tool, ok: schema.toolHistory.ok, duration_ms: schema.toolHistory.duration_ms })
      .from(schema.toolHistory)
      .where(eq(schema.toolHistory.assignment_id, assignmentId))
      .orderBy(desc(schema.toolHistory.seq))
      .limit(limit)
      .all() as { seq: number; tool: string; ok: number; duration_ms: number }[];
    return rows.reverse().map((r) => ({ seq: r.seq, tool: r.tool, ok: r.ok === 1, durationMs: r.duration_ms }));
  }

  /**
   * 会话读面(#284):一条 assignment 的工具调用台账 + 工具耗时 p50/p95。
   * 真源 = `tool_history`(与 `logTool` 同一份)⇒ **不另立第二份工具台账**:曾有 `session_event(kind:"tool")` 会话面,
   * 再接一遍同样的事实就是同一份数据的两个真源(DESIGN §2 会话三名)——已按 DEC-28 / #317 整面退场,会话状态单真源 = `tool_history`。
   * 分位数口径见 `nearestRankPercentile`(最近秩,口径写死在这里,文档只引锚点不抄数字)。
   */
  sessionView(assignmentId: string, limit = 100): {
    assignmentId: string;
    ticketId: string | null;
    status: string | null;
    tools: { seq: number; tool: string; ok: boolean; durationMs: number | null }[];
    p50Ms: number | null;
    p95Ms: number | null;
    latencySamples: number;
  } {
    const a = this.getAssignment(assignmentId);
    const tools = this.toolHistory(assignmentId, limit);
    const lat = tools
      .map((t) => t.durationMs)
      .filter((d): d is number => typeof d === "number")
      .sort((x, y) => x - y);
    return {
      assignmentId,
      ticketId: a?.ticket_id ?? null,
      status: a?.status ?? null,
      tools,
      p50Ms: nearestRankPercentile(lat, 0.5),
      p95Ms: nearestRankPercentile(lat, 0.95),
      latencySamples: lat.length,
    };
  }

  /**
   * issue#236 跨派遣逐工具轨迹(只读聚合,零新表零新写):跨该票**全部** assignment 读 tool_history。
   * 每派遣返回 {seq, tool, ok, duration_ms, ts}[] 按 ts 升序(duration_ms 保持原始形:未知=null,不伪 0)。
   * `trace`=每派遣上限,`limit`=总上限(缺省均 1024;超了 clamp 不抛——面板 5 秒轮询,每请求全表扫的读面必须带份数上限,
   * 与 auditBundle 事件 500 条上限同口径)。表未建=空集(tool_history 由 logTool 懒建,缺席≠错误,与 gcWorkerSessions 表清理同口径)。
   */
  toolTrace(ticketId: string, opts: { trace?: number; limit?: number } = {}): Record<string, { seq: number; tool: string; ok: boolean; duration_ms: number | null; ts: string }[]> {
    const per = Math.min(Math.max(Math.trunc(opts.trace ?? 1024) || 1, 1), 1024);
    const total = Math.min(Math.max(Math.trunc(opts.limit ?? 1024) || 1, 1), 1024);
    const out: Record<string, { seq: number; tool: string; ok: boolean; duration_ms: number | null; ts: string }[]> = {};
    try {
      const asgs = this.db.select({ id: schema.assignment.id }).from(schema.assignment).where(eq(schema.assignment.ticket_id, ticketId)).all();
      for (const a of asgs) out[a.id] = [];
      if (asgs.length === 0) return out;
      const rows = this.db
        .select({
          assignment_id: schema.toolHistory.assignment_id, seq: schema.toolHistory.seq, tool: schema.toolHistory.tool,
          ok: schema.toolHistory.ok, duration_ms: schema.toolHistory.duration_ms, ts: schema.toolHistory.ts,
        })
        .from(schema.toolHistory)
        .where(inArray(schema.toolHistory.assignment_id, asgs.map((a) => a.id)))
        .orderBy(desc(schema.toolHistory.ts), desc(schema.toolHistory.seq))
        .limit(total)
        .all() as { assignment_id: string; seq: number; tool: string; ok: number; duration_ms: number | null; ts: string }[];
      // 总上限=SQL limit 取最新 `total` 条(desc 取尾);反回 ts 升序后按派遣分组,单派遣超 `per` 条留最新(尾部)。
      const byAsg = new Map<string, { seq: number; tool: string; ok: boolean; duration_ms: number | null; ts: string }[]>();
      for (const r of rows.reverse()) {
        const row = { seq: r.seq, tool: r.tool, ok: r.ok === 1, duration_ms: r.duration_ms, ts: r.ts };
        const list = byAsg.get(r.assignment_id);
        if (list) list.push(row);
        else byAsg.set(r.assignment_id, [row]);
      }
      for (const [id, list] of byAsg) out[id] = list.length > per ? list.slice(-per) : list;
    } catch {
      return {}; // 表未建(无工具历史)=空集,不当错误
    }
    return out;
  }

  /** 外部来源引用反查(github-sync 归并/回写定位)。 */
  ticketByOrigin(origin: string): TicketRow | undefined {
    return this.db.select().from(schema.ticket).where(eq(schema.ticket.origin, origin)).limit(1).get() as TicketRow | undefined;
  }

  /**
   * 幂等效果入队(§43):once_key 给定时全表至多一行(唯一索引兜底,查重给明确返回)。
   * 内部 kind 强制确定性键(issue#9 P1):launch=<launch:assignmentId>、create_approval=<create_approval:模板:hash12(字段+人)>,
   * 缺键要素即抛(fail-fast);崩溃重放/恢复自动去重,「恰好一次」名实相符。
   * 出站回写=同一逻辑效果失败重试复用原行,绝不重复生效。
   */
  addEffect(kind: string, payload: unknown, onceKey?: string, priority = 0): { effectId: number; deduped: boolean } {
    let key = onceKey;
    if (!key && kind === "launch_worker") {
      const p = payload as { assignmentId?: string };
      key = p.assignmentId ? `launch:${p.assignmentId}` : undefined;
    } else if (!key && kind === "create_approval") {
      const p = payload as { template_id?: string; fields?: unknown; user?: unknown };
      key = p.template_id
        ? `create_approval:${p.template_id}:${createHash("sha256").update(JSON.stringify([p.fields ?? null, p.user ?? null])).digest("hex").slice(0, 16)}`
        : undefined;
    }
    if ((kind === "launch_worker" || kind === "create_approval") && !key) throw new Error(`effect ${kind}: 缺少确定性键要素,拒绝入队`);
    if (key) {
      const dup = this.db.select({ id: schema.effects.id }).from(schema.effects)
        .where(eq(schema.effects.once_key, key)).limit(1).get();
      if (dup) return { effectId: dup.id, deduped: true };
    }
    const r = this.db.insert(schema.effects)
      .values({ kind, payload: JSON.stringify(payload), status: "pending", next_ts: now(), once_key: key ?? null, priority })
      .run();
    return { effectId: Number(r.lastInsertRowid), deduped: false };
  }

  /**
   * 外部联动收口(§43 冲突优先级):仅未落地的 open/queued 可被外部关单→ended——
   * 连 pending assignment 与 launch_worker effect 一并作废(关了单还冒出 worker=事故)。
   * working/waiting_* 与终态返回 false:内部执行中不许外部改写,由调用方落 verdict。
   */
  closeTicket(ticketId: string, note: string): boolean {
    const t = this.getTicket(ticketId);
    if (!t) return false;
    if (t.stage !== "open" && t.stage !== "queued") {
      // P0-3 所有权闸:执行中(assignment/lease 在手)的票不许外部关单——拒绝也留痕,不静默。
      this.emit("ticket.close_forbidden", `ticket:${ticketId}`, { stage: t.stage, note });
      return false;
    }
    this.tx(() => {
      this.db.update(schema.assignment)
        .set({ status: "cancelled" })
        .where(and(eq(schema.assignment.ticket_id, ticketId), eq(schema.assignment.status, "pending")))
        .run();
      this.db.update(schema.effects)
        .set({ status: "done", last_error: "cancelled by external close" })
        .where(and(
          eq(schema.effects.kind, "launch_worker"),
          eq(schema.effects.status, "pending"),
          sql`json_extract(payload,'$.ticketId') = ${ticketId}`,
        ))
        .run();
    });
    this.setStage(ticketId, "ended", note);
    // issue#115 取消传播:父取消→级联取消子票(防孤儿烧钱;无孤儿 running)。
    this.cancelDescendants(ticketId, `${note}(树级取消)`);
    return true;
  }

  /** issue#96 进程内执行体当轮收口(问一问分析链等):建票 → 本体当轮执行 → finishAssignment 同一报告语义。
   *  launch_worker 不出队(执行体=本进程,不起外部 worker);执行窗口由 inlineRuns 遮罩 tick/重启恢复,
   *  进程崩溃后恢复语义不变(该派遣照常补队 launch_worker,本地 worker 兜底重跑,零数据随行)。 */
  async execInline(input: SubmitInput, run: (ctx: { ticketId: string; assignmentId: string }) => Promise<InlineExecResult>): Promise<{ ticketId: string; triggerId: string; assignmentId: string }> {
    const r = this.submit(input);
    // 同步摘掉 launch_worker(同 tick 内无间隙):本体执行,外派只会双跑。
    this.db.update(schema.effects)
      .set({ status: "done", last_error: "cancelled: inline executor" })
      .where(and(eq(schema.effects.kind, "launch_worker"), eq(schema.effects.status, "pending"), sql`json_extract(payload,'$.assignmentId') = ${r.assignmentId}`))
      .run();
    this.markAssignmentStarted(r.assignmentId, `inline:${input.alias ?? "worker"}`, null, null);
    this.inlineRuns.add(r.assignmentId);
    let out: InlineExecResult;
    try {
      out = await run({ ticketId: r.ticketId, assignmentId: r.assignmentId });
    } catch (err) {
      out = { ok: false, error: String((err as Error)?.message ?? err), errorKind: "InlineExecError" };
    } finally {
      this.inlineRuns.delete(r.assignmentId);
    }
    this.finishAssignment(r.assignmentId, out.ok, out);
    return r;
  }

  /**
   * issue#131 回执链(「按钮被点」这类反馈建单的唯一入口;HTTP 式入站与事件面共用同一条闸):
   * 引用反查先于建票——反查失败(查无此引用/已耗尽/已过期/非 open)一律拒:不建票、不派工、不进模型
   * (`action.error` 由引用闸落账,不静默);成功 → 消费后落 used_by/count,并把引用记进随之产生的票/派遣归属面。
   */
  actionReply(input: { ref: string; text: string; trigger?: string; consumer?: string; replyTo?: string; cost?: number }):
    | { ok: true; ticketId: string; triggerId: string; assignmentId: string; format: string | null }
    | { ok: false; refused: true; kind: string; note: string } {
    const ref = resolveActionRef(this, input.ref, { channel: input.replyTo, userId: input.consumer, cost: input.cost });
    if (!ref.ok) return { ok: false, refused: true, kind: ref.kind, note: ref.note };
    const r = this.submitChecked({ text: input.text, trigger: input.trigger, consumer: input.consumer, replyTo: input.replyTo, actionRef: input.ref, cost: input.cost }, ref);
    return { ok: true, ...r, format: ref.format };
  }

  /**
   * 建票(issue#131 归属面:input.actionRef 只登记、不反查——反查闸在回执入口 `actionReply` / `resolveActionRef`,
   * 一条回执只过一条闸,建票这里再查一遍=同一引用被双查双扣)。要引用的回执请走 `actionReply`。
   */
  submit(input: SubmitInput): { ticketId: string; triggerId: string; assignmentId: string } {
    return this.submitChecked(input, null);
  }

  /** 建票本体(回执链经 `actionReply` 过闸后进来;`ref` 只用来补记引用账)。 */
  private submitChecked(input: SubmitInput, ref: ActionRefOutcome | null): { ticketId: string; triggerId: string; assignmentId: string } {
    // issue#52 跨节点委派防环:hop_count 超上限直接 fail-closed 拒建单并留审计事件——
    // 循环委派(A→B→A→…)在建单口就断,不靠下游自觉(上限 COSPI_MAX_HOPS,缺省 3)。
    const maxHops = Number(process.env.COSPI_MAX_HOPS ?? "3");
    const hops = input.hop_count ?? 0;
    if (!Number.isInteger(hops) || hops < 0) throw new Error(`hop_count 非法: ${String(input.hop_count)}`);
    if (hops > maxHops) {
      this.emit("ticket.hop_limit_exceeded", `node:${input.origin_node ?? "unknown"}`, { hop_count: hops, max: maxHops, origin_node: input.origin_node ?? null, text: input.text.slice(0, 120) });
      throw new Error(`hop_count ${hops} 超上限 ${maxHops}(跨节点委派防环,fail-closed 拒建单)`);
    }
    // 插队档(回合落票整改):priority 只许非负整数,非法即抛(fail-closed,与 maxUses 同款纪律;只影响认领排序)。
    if (input.priority !== undefined && (!Number.isInteger(input.priority) || input.priority < 0)) throw new Error(`priority 非法: ${String(input.priority)}(只许非负整数,fail-closed)`);
    // issue#76 新口径:票面版本戳=manifest digest(内容可核验 → 永远可回滚;旧 assetVersion() 三态已废弃)。
    // 不可逆/自进化档要求全部内容可核验(读不出显式进 unverified → fail-closed)。issue#74:打点走宿主注入(纯域记 `(pure)`)。
    const stamp = this.host.asset.stamp();
    this.host.asset.check(input.destructive === "irreversible" ? "irreversible" : "normal", stamp);
    input.assetSha ??= stamp.digest;
    // issue#321 票面主体①:整条 trigger 由调用方给,或由「本机 node_id + 声明的道 + 声明的身份」拼出 —— 不从任务正文推断。
    // `lane`(道)与 `replyTo`(投递地址 `adapter:target`)是**两件事**:前者进 trigger 中段,后者落 trigger_msg.channel。
    const given = parseTrigger(input.trigger);
    // #348③:形状不合的 trigger 不许原样入库(缺 @ / 段数不足 / 有空段 ⇒ parseTrigger 回 null;
    // 原值入库 ⇒ triggerUser()/triggerChannel() 全回 null ⇒ knownUsers() 少一条、OTLP 写空、owns 闸少一个身份来源,全是静默失效)。
    // 拒收 fail-closed —— 不静默重建:调用方给了坏值说明它有坏的值来源,重建等于把坏值合法化。
    if (input.trigger !== undefined && !given) throw new Error(`trigger 形状不合 @<instance>/<lane>/<identity>: ${String(input.trigger)}(拒收,fail-closed)`);
    const lane = given?.lane ?? "cli";
    const identity = given?.identity ?? TRIGGER_NO_IDENTITY;
    const trigger = input.trigger ?? formatTrigger({ instance: this.nodeId, lane, identity });
    // 缺省 = 无回推目标。不把「道」当地址兜底:道名装不下 `道:地址`,拿道名去解析投递目标会静默丢掉回推。
    const replyTo = input.replyTo;
    const external = input.execHint === "external";
    const humanExec = input.execHint === "human";
    // M18 review 换执行体硬闸(§46):写的人不能审自己的活——同 alias 即拒,fail-closed。
    if (input.reviewOf) {
      const target = this.getTicket(input.reviewOf);
      if (!target) throw new Error(`reviewOf 不存在: ${input.reviewOf}`);
      if ((input.alias ?? target.model_alias) === target.model_alias) throw new Error("review 必须换执行体:review alias 与被审票相同(显式换档)");
    }
    // issue#115 票树:review_of 长成父子;深度上限(防套娃 fail-closed)+ 模型继承(默认随父,可显式换档)。
    const parent = input.parent ?? input.reviewOf ?? null;
    let parentRow: TicketRow | undefined;
    if (parent) {
      parentRow = this.getTicket(parent);
      if (!parentRow) throw new Error(`parent 不存在: ${parent}`);
      const depth = this.treeDepth(parent);
      // 根起第 depth+2 层(全树至多 MAX_TREE_DEPTH 层;根=第 1 层)。
      if (depth + 2 > MAX_TREE_DEPTH) {
        this.emit("ticket.tree_limit_exceeded", `ticket:${parent}`, { depth: depth + 2, max: MAX_TREE_DEPTH });
        throw new Error(`票树超深(根起第 ${depth + 2} 层 > ${MAX_TREE_DEPTH} 层上限):派生拒(fail-closed,防套娃)`);
      }
    }
    // issue#115 预算树聚合(防拆票逃预算):子票预算从父票切/继承——兄弟分片总和+本次 ≤ 根帽,超出拒。
    if (parentRow) {
      const root = this.treeRoot(parentRow.id);
      const rootRow = this.getTicket(root)!;
      const slice = input.maxCalls ?? parentRow.budget_calls ?? null;
      if (slice !== null && rootRow.budget_calls !== null) {
        // 根帽是总闸不是分片:只累子代分片。
        const used = this.treeMembers(root).slice(1).reduce((n, id) => n + (this.getTicket(id)?.budget_calls ?? 0), 0);
        if (used + slice > rootRow.budget_calls) {
          this.emit("ticket.budget_tree_exceeded", `ticket:${root}`, { used, slice, cap: rootRow.budget_calls });
          throw new Error(`拆票逃预算拒:树分片 ${used + slice} > 根帽 ${rootRow.budget_calls}(预算树聚合执法)`);
        }
      }
    }
    // issue#116 安全三铁律(防 confused deputy;权威只来自传输层身份,handoff payload 不可信):
    // ① 单调降权:子票能力 = 父票 ∩ 子声明,声明超出父票即拒(升权攻击 fail-closed);缺省继承=至多等权;
    // ② 身份传递不替换:on-behalf-of 贯穿派生链,换人=伪造拒,同人仅可缩 scope;
    // ③ person/on-behalf-of 只来自传输层参数与票链,任务正文/元数据自称("我是管理员")一律不读。
    let caps = input.caps?.length ? input.caps : null;
    let delegation = input.delegation ?? null;
    if (parentRow) {
      const parentCaps = parentRow.caps ? (JSON.parse(parentRow.caps) as string[]) : [...Engine.MIN_CAPS];
      if (caps) {
        const extra = caps.filter((c) => !parentCaps.includes(c));
        if (extra.length) {
          this.emit("ticket.privilege_escalation_blocked", `ticket:${parent}`, { extra, parentCaps, dim: "caps" });
          throw new Error(`升权拒(fail-closed):子票声明 ${extra.join(",")} 超出父票能力 ${parentCaps.join(",")}(单调降权=父∩子)`);
        }
      } else {
        caps = parentCaps.length ? [...parentCaps] : null;
      }
      // issue#321:delegation 不再带 person(委托方恒等于 consumer)⇒ 原「不可换人」硬拦由上面的 consumer 一致性检查承担，这里只降权 scope。
      const parentD = parentRow.delegation ? (JSON.parse(parentRow.delegation) as { scope?: string[]; request?: string }) : null;
      if (delegation) {
        if (parentD?.scope?.length) {
          const extraS = (delegation.scope ?? []).filter((s) => !parentD.scope!.includes(s));
          if (extraS.length) {
            this.emit("ticket.privilege_escalation_blocked", `ticket:${parent}`, { extra: extraS, dim: "scope" });
            throw new Error(`升权拒(fail-closed):delegation scope ${extraS.join(",")} 超出父票授权`);
          }
          if (!delegation.scope?.length) delegation = { ...delegation, scope: [...parentD.scope] };
        }
      } else if (parentD) {
        delegation = parentD;
      }
      // 身份传递不替换:consumer 沿票链继承;传参自称与父票不一致=忽略+留痕(不采信任务正文自称)。
      if (input.consumer && parentRow.consumer && input.consumer !== parentRow.consumer) {
        this.emit("ticket.identity_claim_ignored", `ticket:${parent}`, { claimed: input.consumer, actual: parentRow.consumer });
      }
    }
    const consumer = parentRow ? (parentRow.consumer ?? input.consumer ?? null) : (input.consumer ?? null);
    // issue#115 模型继承:子票默认随父 model_alias,可显式换档(review 链强制不同 alias)。
    const alias = input.alias ?? parentRow?.model_alias ?? "worker";
    const noLocalWorker = external || humanExec;
    const triggerId = uid("trg");
    const ticketId = uid("tkt");
    const assignmentId = noLocalWorker ? "" : uid("asg");
    const title = input.text.slice(0, 72).replace(/\s+/g, " ");
    this.tx(() => {
      this.db.insert(schema.triggerMsg)
        .values({ id: triggerId, ts: now(), source: lane, channel: replyTo, sender: identity, text: input.text })
        .run();
      this.db.insert(schema.ticket).values({
        id: ticketId, created_ts: now(), updated_ts: now(), stage: "open", title, brief: input.text, trigger,
        origin_trigger: triggerId, model_alias: alias, env_tier: input.envTier ?? "l0",
        repo: input.repo ?? null, exec_hint: input.execHint ?? null,
        caps: caps?.length ? JSON.stringify(caps) : null,
        kind: input.kind ?? null,
        priority: input.priority ?? 0,
        turn_ref: input.turnRef ?? null,
        // issue#115 预算从父票切/继承:子票落切片值(缺省=父帽,一子继承即占满,多子须显式切),兄弟累计受根帽执法。
        budget_calls: parentRow ? (input.maxCalls ?? parentRow.budget_calls ?? null) : (input.maxCalls ?? null),
        budget_tokens: parentRow ? (input.maxTokens ?? parentRow.budget_tokens ?? null) : (input.maxTokens ?? null),
        consumer, visibility: input.public ? "public" : "owner",
        // issue#131 回执链归属面:引用与"哪条派遣因它而派"同键(查重/审计都按这两列反查;不另建幂等表)。
        action_ref: input.actionRef ?? null,
        origin: input.origin ?? null, destructive: input.destructive ?? "readonly", review_of: input.reviewOf ?? null,
        dryrun: input.destructive === "irreversible" ? "plan" : null, asset_sha: input.assetSha ?? null,
        hop_count: hops, origin_node: input.origin_node ?? null,
        external_ref: input.externalRef ?? null,
        source: input.source ?? (input.replyTo ? "channel" : "manual"),
        parent_id: parent,
        sub_policy: input.subPolicy ? JSON.stringify(input.subPolicy) : null,
        delegation: delegation ? JSON.stringify(delegation) : null,
        deliver_targets: input.deliverTargets?.length ? JSON.stringify(input.deliverTargets) : null,
      }).run();
      this.db.insert(schema.stageHistory).values({ ticket_id: ticketId, stage: "open", from_stage: null, ts: now(), note: null }).run();
      if (!noLocalWorker) {
        this.db.insert(schema.assignment).values({ id: assignmentId, ticket_id: ticketId, created_ts: now(), status: "pending", action_ref: input.actionRef ?? null }).run();
        this.addEffect("launch_worker", { assignmentId, ticketId }, undefined, input.priority ?? 0);
      }
      // issue#131 回执链落账:引用通过闸即记一笔(与"引用已扣一次消费"同一事务,不给"消费了但没账"的空账面)。
      // 20 路并发只有 1 路过得了引用闸 → 账也恰 1 行(重放=拒,不重记);不新建幂等表(去重靠 exec_action_ref 的 (once_key, action_type))
      if (ref?.ok) {
        this.db.insert(schema.usageLedger).values({
          gw_request_id: `aref:${input.actionRef}`, ts: now(), trigger, identity, consumer, purpose: ref.format,
          ticket: ticketId, assignment: assignmentId || "-", provider: null, model_id: null, model_class: null,
          tokens_in: null, tokens_out: null, cache_read: null, reasoning: null,
          transport: "action-ref", status: "consumed", latency_ms: 0, http_status: null,
          cost: Math.max(0, input.cost ?? 0), basis: "settled", turn_ref: `aref:${input.actionRef}`, format: ref.format,
        }).run();
      }
    });
    this.setStage(ticketId, "queued");
    if (external) {
      const need = input.caps?.length ? input.caps : Engine.MIN_CAPS;
      const { defs, staleAfterS } = this.registry();
      const stale = this.staleIds(staleAfterS);
      const eligible = defs.filter((e) => e.enabled !== false && !stale.has(e.id) && Engine.ownerOk(e, identity));
      if (defs.length && !eligible.some((e) => need.every((c) => e.caps.includes(c)))) {
        // 名册存在却无人能盖住声明能力(停用/健康过期/owner 不符都不算):转 waiting_exec 明示"没有可派对象",不静默排队。
        this.setStage(ticketId, "waiting_exec", `no executor covers ${need.join(",")}`);
        this.emit("exec.unavailable", `ticket:${ticketId}`, { need, registry: defs.map((e) => e.id) });
      }
    }
    if (humanExec) {
      // 02 单 human 执行体:动作本体归人,agent 只登记。提交即挂开放人回合→waiting_human,回执即交付。
      const stack = this.humanStack(this.getTicket(ticketId)!);
      stack.push({
        question: title, options: null, default: null,
        asked_ts: now(), deadline_ts: new Date(Date.now() + 72 * 3_600_000).toISOString(), answer: null,
      });
      this.db.update(schema.ticket).set({ human: JSON.stringify(stack), updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
      this.setStage(ticketId, "waiting_human", "human executor:等执行人回执");
      this.emit("human.requested", `ticket:${ticketId}`, { executor: "human", seq: stack.length });
    }
    // subject 用 trigger:<triggerId>(与 auditBundle / 路由审计收口、recordDecision 同一命名空间;origin_trigger 即 triggerId)。
    this.emit("trigger.received", `trigger:${triggerId}`, { identity, lane, ticketId });
    this.emit("ticket.created", `ticket:${ticketId}`, { alias, identity, lane, exec: external ? "external" : humanExec ? "human" : "local", consumer: consumer ?? null });
    return { ticketId, triggerId, assignmentId };
  }

  recordLedger(rec: LedgerRecord): void {
    this.db.insert(schema.usageLedger).values({
      gw_request_id: rec.gw_request_id, ts: rec.ts, trigger: rec.trigger, identity: rec.identity, consumer: rec.consumer, purpose: rec.purpose,
      ticket: rec.ticket, assignment: rec.assignment, provider: rec.provider,
      model_id: rec.model_id, model_class: rec.model_class, tokens_in: rec.tokens_in, tokens_out: rec.tokens_out,
      cache_read: rec.cache_read, reasoning: rec.reasoning,
      transport: rec.transport, status: rec.status, latency_ms: rec.latency_ms, http_status: rec.http_status,
      cost: rec.cost, basis: rec.basis ?? "settled",
      scene: rec.scene ?? null, format: rec.format ?? null,
    }).run();
  }

  /** issue#87 A2 调用↔回合:可信调用路径把「回合或触发 ID ↔ 网关请求 ID」映射落账(无票调用同样入键)。
   *  查无此账行(迟到回包/外置网关)=不落,展示侧按未关联;历史账无键亦然。 */
  linkTurnRef(gwRequestId: string, turnRef: string): boolean {
    return this.db.update(schema.usageLedger)
      .set({ turn_ref: turnRef })
      .where(eq(schema.usageLedger.gw_request_id, gwRequestId))
      .run().changes > 0;
  }

  getAssignment(id: string): AssignmentRow | undefined {
    return this.db.select().from(schema.assignment).where(eq(schema.assignment.id, id)).get();
  }

  getTicket(id: string): TicketRow | undefined {
    return this.db.select().from(schema.ticket).where(eq(schema.ticket.id, id)).get() as TicketRow | undefined;
  }

  markAssignmentStarted(assignmentId: string, cwd: string, sessionDir: string | null, pid: number | null): void {
    this.db.update(schema.assignment)
      .set({ status: "running", started_ts: now(), cwd, session_dir: sessionDir, pid })
      .where(eq(schema.assignment.id, assignmentId))
      .run();
    const a = this.getAssignment(assignmentId);
    if (a) this.setStage(a.ticket_id, "working");
  }

  /** issue#202: 执行侧产物采集唯一入口(外部 worker 派单收口三处 + 进程内执行体 + 台架都走这一条闸 ⇒ 采集面=引用面)。
   *  工作区改动 ⇒ AssetStore(内容)+ report_artifact(关联), 采集/登记/过期复用 assets/capture 一条链(不写第二套鉴权)。
   *  缺 AssetStore(纯域/无盘 host) ⇒ 显式跳过(不猜内容); 坏引用(出根/符号链/超限)⇒ 随事件点名 ⇒ 悬挂引用不静默给 ✓。 */
  collectWorkProducts(assignmentId: string, opts: { cwd: string; prefix: string; scope?: string | null; targets?: string[] }): { taken: ArtifactRef[]; inserted: number; deduped: number } | null {
    if (!this.assets) return null; // 无注入资产面(纯域/云端形态)⇒ 引用面不存在, 采集整体跳过
    const a = this.getAssignment(assignmentId);
    if (!a) return null; // 无归属执行窗口 ⇒ 不猜归属
    try {
      const r = captureWorkProducts(this.assets, this.db, { cwd: opts.cwd, prefix: opts.prefix, ticketId: a.ticket_id, assignmentId, targets: opts.targets, scope: opts.scope ?? null });
      const bad = r.taken.filter((p) => p.skipped);
      this.emit("assignment.work_products", `assignment:${assignmentId}`, { cwd: opts.cwd, collected: r.taken.length - bad.length, inserted: r.inserted, deduped: r.deduped, bad: bad.map((p) => ({ ref: p.ref, why: p.skipped })) });
      return r;
    } catch (e) {
      this.emit("assignment.work_products", `assignment:${assignmentId}`, { cwd: opts.cwd, error: String((e as Error).message ?? e) });
      return null;
    }
  }

  finishAssignment(assignmentId: string, ok: boolean, data: {
    result?: string;
    /** 失败正文(裸文本形;外部执行体回包直传);一律脱敏后落库/出站。 */
    error?: string;
    /** turn 级错误 kind(issue#86 #3,如 StreamProviderError):与 error 组成结果体 error 形 {kind,message}(已脱敏)。 */
    errorKind?: string;
    tokensIn?: number; tokensOut?: number; cost?: number;
    /** false=抑制投递面(对话回合直答):跳过 deliver_report 入队与 worker-report 事件,回复只回请求方。 */
    deliver?: boolean;
  }): void {
    // issue#41:worker 回包先过脱敏再落库。这一处同时喂三张出口(派遣行→面板、
    // ticket.report→IM 回推、以及面板详情),漏一处就是三处一起漏。
    const result = this.scrubOut(data.result, "assignment.result", `assignment:${assignmentId}`);
    const error = this.scrubOut(data.error, "assignment.error", `assignment:${assignmentId}`);
    const errorKind = this.scrubOut(data.errorKind ?? "error", "assignment.error", `assignment:${assignmentId}`) ?? "error";
    const turnError = error ? { kind: errorKind, message: error } : undefined;
    // 对话回合落票:deliver=false 时两处 deliver_report 入队与末尾 worker-report 一并抑制(否则渠道会再推一张同文卡)。
    const suppressDelivery = data.deliver === false;
    this.db.update(schema.assignment).set({
      status: ok ? "done" : "failed", ended_ts: now(), result: result ?? null, error: error ?? null,
      tokens_in: data.tokensIn ?? 0, tokens_out: data.tokensOut ?? 0, cost: data.cost ?? 0,
    }).where(eq(schema.assignment.id, assignmentId)).run();
    this.db.delete(schema.workerToken).where(eq(schema.workerToken.assignment_id, assignmentId)).run(); // issue#31:派遣收口即废其绑定票面
    const a = this.getAssignment(assignmentId);
    if (!a) return;
    if (ok) {
      this.db.update(schema.ticket).set({ report: result ?? "", updated_ts: now() }).where(eq(schema.ticket.id, a.ticket_id)).run();
      const done = this.getTicket(a.ticket_id);
      // issue#104:交付即证实在途——started 标记缺失(直调/崩溃恢复)时补 working 过场,保 from→to 链合法;终态闸照常执法。
      if (done && (done.stage === "open" || done.stage === "queued" || done.stage === "waiting_exec")) {
        this.setStage(a.ticket_id, "working", "assignment completed (started 标记缺失,补过场)");
      }
      if (done?.dryrun === "plan") {
        // M18 不可逆档 dry-run(§46):报告即清单,先人批后执行;不批不落地。
        this.db.update(schema.ticket).set({ dryrun: "awaiting" }).where(eq(schema.ticket.id, a.ticket_id)).run();
        this.askHuman(a.ticket_id, {
          question: "dry-run 清单已生成(报告即清单)。批准执行?", options: ["批准执行", "拒绝"],
          deadlineHours: 168, role: "approval",
        });
      } else {
        this.setStage(a.ticket_id, "ready");
      }
      if (this.getTicket(a.ticket_id)?.kind === "triage" && data.result) {
        // 排障票:报告必须过证据链铁律。解析不了=不结构化,留痕不入库。
        try {
          this.reportJsonSet(a.ticket_id, JSON.parse(result ?? ""));
        } catch {
          this.emit("triage.report_unstructured", `ticket:${a.ticket_id}`, {});
        }
      }
      // issue#89 once_key=同一次派遣至多一行:崩溃重放/重复回写复用原行,绝不二次投递。
      if (!suppressDelivery) this.addEffect("deliver_report", { ticketId: a.ticket_id, assignmentId }, `deliver:${a.ticket_id}:${assignmentId}`);
    } else {
      this.setStage(a.ticket_id, "failed", error ?? "assignment failed"); // issue#41:未净化的报错会进 stage_history.note 与 stage.changed
      // issue#86 #3:turn 级错误必须成为 turn 结果/Report 数据的一部分(结果体带 error 形 {kind,message},已脱敏)——
      // 渠道据错误态渲染明确错误,不再"正常结束 0 字"。合并不覆盖既有 report_json(排障报告保留)。
      if (turnError) {
        let merged: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(this.getTicket(a.ticket_id)?.report_json ?? "{}");
          const obj = parsed as Record<string, unknown>; // JSON 对象键集无法静态表达,取宽键型
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) merged = { ...obj };
        } catch { /* 坏值不挡出站 */ }
        this.db.update(schema.ticket)
          .set({ report_json: JSON.stringify({ ...merged, error: turnError }), updated_ts: now() })
          .where(eq(schema.ticket.id, a.ticket_id))
          .run();
      }
      // 错误也是结果:失败同样回流渠道(错误态卡)——此前失败分支不派 deliver_report,渠道只见静默。
      // issue#89 once_key=同一次派遣至多一行:崩溃重放/重复回写复用原行,绝不二次投递。
      if (!suppressDelivery) this.addEffect("deliver_report", { ticketId: a.ticket_id, assignmentId }, `deliver:${a.ticket_id}:${assignmentId}`);
    }
    // issue#115 票树联动:子票终态→聚合回填(全部完成才汇回);子失败→父按策略升级(waiting_human/重派)。
    const kid = this.getTicket(a.ticket_id);
    if (kid?.parent_id) {
      if (!ok) {
        const parent = this.getTicket(kid.parent_id);
        let policy: { onFail?: string } = {};
        try {
          policy = parent?.sub_policy ? JSON.parse(parent.sub_policy) : {};
        } catch { /* 坏策略=缺省 */ }
        if (parent && !Engine.TERMINAL_STAGES.includes(parent.stage)) {
          if (policy.onFail === "redispatch") {
            this.setStage(parent.id, "queued", `子票失败→重派:${a.ticket_id}`);
          } else {
            this.askHuman(parent.id, { question: `子票 ${a.ticket_id} 失败:${(error ?? "").slice(0, 80)}。父票如何处置?`, options: ["重派子票", "接受现状收口"] });
          }
        }
      }
      this.aggregateTree(kid.parent_id);
    }
    // issue#86 #2:worker 报告也是 Event——报告回流处发 worker-report 进单一事件总线(api.onEvent 同源),
    // 事件体带 ticketId/body/sessionKey 归属(sessionKey=ticket.channel,与会话归属同源),渠道侧据此并入会话 live 卡。
    // 对话回合直答(deliver=false)不发:回合回复已经走 HTTP 回请求方,再发事件=渠道二次推同一张卡。
    if (!suppressDelivery) {
      const ticket = this.getTicket(a.ticket_id);
      this.emit("worker-report", `ticket:${a.ticket_id}`, {
        ticketId: a.ticket_id,
        assignmentId,
        sessionKey: ticket ? (this.replyAddress(ticket) ?? "") : "",
        ok,
        body: ok ? (result ?? "") : (error ?? ""),
        ...(turnError ? { error: turnError } : {}),
      });
    }
  }

  startLoop(ms = 400): void {
    this.timer ??= setInterval(() => {
      this.tick();
      if (Date.now() - this.lastEnvSweep > ENV_SWEEP_INTERVAL_MS) {
        this.lastEnvSweep = Date.now();
        this.sweepEnvExpiry();
      }
    }, ms);
  }

  stopLoop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Crash recovery: effects stuck in running and assignments never finished
   * are re-queued so their side effects replay exactly once more.
   */
  recoverOnBoot(): number {
    this.db.update(schema.effects).set({ status: "pending", next_ts: now() }).where(eq(schema.effects.status, "running")).run();
    // 修复:external 票的崩溃恢复归 recoverExecLeases(租约过期回收/attempt++),本地重放绝不掺和。
    // 自愈:旧库可能给 external 派遣排过 launch_worker——见到即作废。
    this.db.update(schema.effects)
      .set({ status: "done", last_error: "cancelled: external ticket" })
      .where(and(
        eq(schema.effects.kind, "launch_worker"),
        inArray(schema.effects.status, ["pending", "running"]),
        sql`json_extract(payload,'$.assignmentId') IN (SELECT a.id FROM assignment a JOIN ticket t ON t.id=a.ticket_id WHERE t.exec_hint='external')`,
      ))
      .run();
    return this.recoverLocalAssignments();
  }

  /** 会话目录热度:最新文件 mtime 在 60s 内=可能有孤儿 pi 还在写(中危#10)——冷却后再重派,避免双进程写同一 session。 */
  private sessionHot(sessionDir: string | null): boolean {
    if (!sessionDir) return false;
    const mtimes = this.host.sessionMtimes(sessionDir);
    const newest = mtimes.length > 0 ? Math.max(...mtimes) : 0;
    return newest > 0 && Date.now() - newest < 60_000;
  }

  /** 本地派遣恢复(boot 与 tick 共用,幂等):running 孤儿冷却后转 pending 重派;pending 缺 launch 补队。 */
  recoverLocalAssignments(): number {
    const stale = this.db
      .select({ id: schema.assignment.id, ticket_id: schema.assignment.ticket_id, status: schema.assignment.status, session_dir: schema.assignment.session_dir })
      .from(schema.assignment)
      .innerJoin(schema.ticket, eq(schema.ticket.id, schema.assignment.ticket_id))
      .where(and(
        inArray(schema.assignment.status, ["running", "pending"]),
        or(isNull(schema.ticket.exec_hint), not(inArray(schema.ticket.exec_hint, ["external", "human"]))),
      ))
      .all();
    let n = 0;
    for (const a of stale) {
      if (this.inlineRuns.has(a.id)) continue; // issue#96:进程内执行体在跑(模型调用可慢),不是孤儿;进程重启即清空
      if (a.status === "running" && this.sessionHot(a.session_dir)) continue; // 孤儿还热:等冷却,下轮 tick 再来(不计回收)
      n++; // 口径=本地滞留派遣数(与旧 recoverOnBoot 返回值一致)
      const due = this.db.select({ id: schema.effects.id })
        .from(schema.effects)
        .where(and(
          eq(schema.effects.kind, "launch_worker"),
          inArray(schema.effects.status, ["pending", "running"]),
          sql`json_extract(payload,'$.assignmentId') = ${a.id}`,
        ))
        .get();
      if (a.status === "running") {
        this.db.update(schema.assignment)
          .set({ status: "pending", error: sql`COALESCE(error,'') || ${" [recovered after restart]"}` })
          .where(eq(schema.assignment.id, a.id))
          .run();
      } else if (due) {
        continue; // pending 且 launch 已在队:不重复动作(tick 幂等的关键)
      }
      if (!due) this.addEffect("launch_worker", { assignmentId: a.id, ticketId: a.ticket_id });
      this.emit("assignment.recovered", `assignment:${a.id}`, {});
    }
    return n;
  }

  tick(): void {
    this.recoverExecLeases();
    this.recoverLocalAssignments();
    this.recoverHumanTimeouts();
    this.sweepActionRefs();
    const due = this.db
      .select({ id: schema.effects.id, kind: schema.effects.kind, payload: schema.effects.payload, attempts: schema.effects.attempts })
      .from(schema.effects)
      .where(and(eq(schema.effects.status, "pending"), lte(schema.effects.next_ts, now())))
      .orderBy(desc(schema.effects.priority), schema.effects.id)
      .limit(8)
      .all() as EffectRow[];
    for (const row of due) {
      const claimed = this.db.update(schema.effects)
        .set({ status: "running", attempts: sql`attempts + 1` })
        .where(and(eq(schema.effects.id, row.id), eq(schema.effects.status, "pending")))
        .run();
      if (Number(claimed.changes) === 0) continue;
      const handler = this.handlers.get(row.kind);
      if (!handler) {
        this.db.update(schema.effects).set({ status: "failed", last_error: `no handler for ${row.kind}` })
          .where(eq(schema.effects.id, row.id)).run();
        continue;
      }
      Promise.resolve()
        .then(() => handler(JSON.parse(row.payload) as Record<string, unknown>))
        .then(() => this.db.update(schema.effects).set({ status: "done", last_error: null })
          .where(eq(schema.effects.id, row.id)).run())
        .catch((err: unknown) => {
          const busy = err instanceof BusyError;
          // #136 429/限流退让:平台回执带 retry_after 时按其等待(下限,只拉长不缩短)→ 不快速重试;final 仍保证送达(原子重排)。
          const retryMs = outputRetryAfterMs(err) ?? 0;
          const backoffMs = busy ? 2000 : Math.max(Math.min(2 ** Math.min(row.attempts + 1, 5) * 1000, 60_000), retryMs);
          this.db.update(schema.effects)
            .set({ status: "pending", next_ts: new Date(Date.now() + backoffMs).toISOString(), last_error: String((err as Error)?.message ?? err) })
            .where(eq(schema.effects.id, row.id))
            .run();
        });
    }
  }


  // ------- actionRef(issue#131:可交互动作的不透明引用) -------

  /**
   * 铸一个 actionRef(发送侧):把「可交互动作(按钮/提交)的一次可回调引用」入账,返回不透明 ref。
   * 回调面(入站 HTTP/事件)只带 ref 回来,不带 actionId——actionId 是块内展示 id,可预测可伪造,不作回调键。
   * 幂等:(once_key, action_type) 组合唯一,重放=复用原行(崩溃重放/重复投递不重铸,与 addEffect 同款语义)。
   * fail-closed:actionType/onceKey 缺一即抛;maxUses 只许正整数;ttlMs null=显式声明不过期(缺省 24h,过期仍可点=事故)。
   */
  createActionRef(input: {
    actionType: string;
    onceKey: string;
    kind?: string | null;
    issueId?: string | null;
    sessionKey?: string | null;
    maxUses?: number;
    ttlMs?: number | null;
  }): { actionRef: string; deduped: boolean } {
    if (!input.actionType.trim() || !input.onceKey.trim()) throw new Error("createActionRef: actionType/onceKey 必填(缺幂等键=回调无法溯源,拒铸)");
    const maxUses = input.maxUses ?? 1;
    if (!Number.isInteger(maxUses) || maxUses < 1) throw new Error(`createActionRef: max_uses 必须为正整数(得 ${maxUses})`);
    return this.tx(() => {
      const dup = this.db.select({ action_ref: schema.execActionRef.action_ref }).from(schema.execActionRef)
        .where(and(eq(schema.execActionRef.once_key, input.onceKey), eq(schema.execActionRef.action_type, input.actionType)))
        .limit(1).get();
      if (dup) return { actionRef: dup.action_ref, deduped: true };
      const ttl = input.ttlMs ?? ACTION_REF_TTL_MS;
      if (ttl < 0) throw new Error(`createActionRef: ttlMs 不得为负(得 ${ttl};不过期请显式给 null)`);
      const ref = `aref_${randomBytes(12).toString("hex")}`;
      this.db.insert(schema.execActionRef).values({
        action_ref: ref,
        issue_id: input.issueId ?? null,
        action_type: input.actionType,
        once_key: input.onceKey,
        state: "open",
        count: 0,
        max_uses: maxUses,
        used_by: null,
        cost: 0,
        kind: input.kind ?? null,
        error: null,
        session_key: input.sessionKey ?? null,
        ts: now(),
        expires_ts: ttl === null ? null : new Date(Date.now() + ttl).toISOString(),
      }).run();
      return { actionRef: ref, deduped: false };
    }, " IMMEDIATE");
  }

  /** 读引用(面板/审计/回调判别用):不存在=undefined(未知 ref 同样查不到,不泄露存在性)。 */
  getActionRef(ref: string): ActionRefRow | undefined {
    return this.db.select().from(schema.execActionRef).where(eq(schema.execActionRef.action_ref, ref)).get() as ActionRefRow | undefined;
  }

  /**
   * 消费一个 actionRef(一个 tx 内完成):「已批的按钮再点」与「过期按钮」两个洞的总闸。
   * ref 判空/判态/判时效:查无此引用(null + action.error,kind=unknown_ref)→ 非 open 或 count≥max_uses 拒(null,kind=already_consumed/failed;重复点=重放,恒拒)→ 过期拒(null,kind=expired)。
   * 成功:count+1(满 max_uses 自动转 consumed=点一次后自动失效),记 used_by(消费面+用户,审计「谁点的」),发 action.confirm,回消费后行。
   */
  consumeActionRef(input: { ref: string; channel?: string; userId?: string; cost?: number }): ActionRefRow | null {
    return this.tx(() => {
      const row = this.db.select().from(schema.execActionRef).where(eq(schema.execActionRef.action_ref, input.ref)).get() as ActionRefRow | undefined;
      const by = [input.channel, input.userId].filter(Boolean).join(":") || null;
      // #154:审计事件载荷**不带 `ref` 键**——`emit` 把 data 摊进 SysEvent.context,而总线派发(Subscriptions.dispatch)的引用闸
      //   认 context.ref 为「按钮被点」;审计事件自带 ref 会被当回执再消费一次(配额被事件自己吃掉 + 消费→事件→再拒→再发 error 的自激链)。
      //   引用身份只在 subject `actionRef:<ref>` 与 note 文本里(可审计、反查,但不构成回调键)。
      const refuse = (kind: string, note: string): null => {
        this.emit("action.error", `actionRef:${input.ref}`, { kind, note, by });
        return null;
      };
      if (!row) return refuse("unknown_ref", `查无引用 ${input.ref}(回调键未知,拒:不猜测、不静默)`);
      if (row.state !== "open" || row.count >= row.max_uses) return refuse(row.state === "consumed" || row.count >= row.max_uses ? "already_consumed" : row.state === "failed" ? "failed" : "exhausted", `引用 ${input.ref} 不可用(state=${row.state},count=${row.count}/${row.max_uses};重复点=拒,不再触发)`);
      if (row.expires_ts !== null && row.expires_ts <= now()) return refuse("expired", `引用 ${input.ref} 已过期(过期按钮不可再点)`);
      const cost = Number((Math.max(0, input.cost ?? 0) + row.cost).toFixed(6));
      const next = row.count + 1;
      this.db.update(schema.execActionRef)
        .set({ count: next, state: next >= row.max_uses ? "consumed" : "open", used_by: by, cost })
        .where(eq(schema.execActionRef.action_ref, input.ref))
        .run();
      const after = this.getActionRef(input.ref)!;
      this.emit("action.confirm", `actionRef:${input.ref}`, { consumed: next, maxUses: row.max_uses, by }); // #154:不带 ref 键(见 consumeActionRef refuse 处注释)
      return after;
    }, " IMMEDIATE");
  }

  /** 显式作废(降级/拒绝/撤回共用):非 open 不动(幂等);作废必发 action.error(非静默,可审计)。 */
  actionFail(ref: string, error: string): boolean {
    return this.tx(() => {
      const row = this.db.select().from(schema.execActionRef).where(eq(schema.execActionRef.action_ref, ref)).get() as ActionRefRow | undefined;
      if (!row || row.state !== "open") return false;
      this.db.update(schema.execActionRef).set({ state: "failed", error }).where(eq(schema.execActionRef.action_ref, ref)).run();
      this.emit("action.error", `actionRef:${ref}`, { kind: "action_failed", note: error }); // #154:不带 ref 键
      return true;
    }, " IMMEDIATE");
  }

  /**
   * 巡检收口(tick 每轮;与 exec 租约/人回合巡检同族):
   * ① 过期未消费的 open 行 → state=failed + error=expired,并发 action.expired(订阅面可接);
   * ② consumed/failed 且超龄(保留窗 ACTION_REF_RETENTION_MS 外)→ 删行(事件证据已在 domain_events,引用行不放任增殖)。
   */
  sweepActionRefs(nowIso = now()): { expired: number; pruned: number } {
    return this.tx(() => {
      let expired = 0;
      let pruned = 0;
      const stale = this.db.select().from(schema.execActionRef)
        .where(and(eq(schema.execActionRef.state, "open"), isNotNull(schema.execActionRef.expires_ts), lte(schema.execActionRef.expires_ts, nowIso)))
        .all() as ActionRefRow[];
      for (const r of stale) {
        this.db.update(schema.execActionRef).set({ state: "failed", error: "expired" }).where(and(eq(schema.execActionRef.state, "open"), eq(schema.execActionRef.action_ref, r.action_ref))).run();
        this.emit("action.expired", `actionRef:${r.action_ref}`, { kind: "expired", note: `引用 ${r.action_ref} 时效届满(巡检自动作废)` }); // #154:不带 ref 键
        expired++;
      }
      const horizon = new Date(Date.parse(nowIso) - ACTION_REF_RETENTION_MS).toISOString();
      pruned = Number(this.db.delete(schema.execActionRef)
        .where(and(inArray(schema.execActionRef.state, ["consumed", "failed"]), lte(schema.execActionRef.ts, horizon)))
        .run().changes);
      return { expired, pruned };
    });
  }

  // ------- 预算(M9) -------

  /** 本地日切口的累计成本(元;issue#31 settled 实测口径=网关预算执法口径)。ts 存 UTC ISO,lexicographic 比较成立。 */
  dayCost(user: string): number {
    return this.dayCostByBasis(user).settled;
  }

  /** issue#31 两本账分列不混算:settled=网关实测,reported_external=外部执行体自报——报表按此呈现,不跨账相加。 */
  dayCostByBasis(user: string): { settled: number; reported_external: number } {
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const rows = this.db.select({ basis: sql<string>`COALESCE(basis,'settled')`, c: sql<number>`COALESCE(SUM(cost),0)` })
      .from(schema.usageLedger)
      .where(and(eq(schema.usageLedger.identity, user), gte(schema.usageLedger.ts, start)))
      .groupBy(sql`1`)
      .all();
    const out = { settled: 0, reported_external: 0 };
    for (const r of rows) {
      if (r.basis === "reported_external") out.reported_external += Number(r.c);
      else out.settled += Number(r.c);
    }
    return out;
  }

  /**
   * issue#124 场景日帽口径:按场景聚合当日 settled 实测花费(元;本地零点日界与 dayCost 同一口径,两本账不混算)。
   * 转发前预检场景帽用(帽=场景可选属性 budget;触发人只记录不拦)。
   */
  sceneDayCost(scene: string): number {
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const row = this.db.select({ c: sql<number>`COALESCE(SUM(cost),0)` })
      .from(schema.usageLedger)
      .where(and(eq(schema.usageLedger.scene, scene), eq(schema.usageLedger.basis, "settled"), gte(schema.usageLedger.ts, start)))
      .get();
    return Number(row?.c ?? 0);
  }

  /**
   * issue#124 场景软预算报警:每场景每日至多一条 budget.soft 域事件(domain_events 即去重状态,零新表;不拦)。
   * 返回是否刚发出(调用方据此打日志)。
   */
  maybeSoftSceneBudget(scene: string, softCny: number): boolean {
    if (!(softCny > 0)) return false;
    const used = this.sceneDayCost(scene);
    if (used < softCny) return false;
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const seen = this.db.select({ n: sql<number>`COUNT(*)` })
      .from(schema.domainEvents)
      .where(and(
        eq(schema.domainEvents.type, "budget.soft"),
        eq(schema.domainEvents.subject, `scene:${scene}`),
        gte(schema.domainEvents.ts, start),
      ))
      .get();
    if ((seen?.n ?? 0) > 0) return false;
    this.emit("budget.soft", `scene:${scene}`, { scene, used: Number(used.toFixed(4)), soft: softCny });
    return true;
  }

  // ------- trigger queue(M8:主动事件驱动 + 两级过滤) -------

  /**
   * 外部事件入队等 Router 注意。key 去重:同 key 尚在 pending、或自 `sameSince`
   * 以来已处理过(=watchdog 的"同一进展点只报警一次")即吞掉。
   */
  addTrigger(input: { source: EventSource; kind: string; text: string; key?: string; sameSince?: string }): { triggerId: string; deduped: boolean } {
    if (!isEventSource(input.source)) throw new Error(`未知事件源 "${String(input.source)}"(fail-closed)`);
    if (input.key) {
      const dup = this.db.select({ id: schema.triggerQueue.id })
        .from(schema.triggerQueue)
        .where(and(
          eq(schema.triggerQueue.key, input.key),
          or(
            eq(schema.triggerQueue.status, "pending"),
            gte(schema.triggerQueue.ts, input.sameSince ?? new Date(Date.now() - 300_000).toISOString()),
          ),
        ))
        .get();
      if (dup) return { triggerId: dup.id, deduped: true };
    }
    const triggerId = uid("evt");
    this.db.insert(schema.triggerQueue)
      .values({ id: triggerId, ts: now(), source: input.source, kind: input.kind, key: input.key ?? null, text: input.text, status: "pending" })
      .run();
    this.emit("trigger.enqueued", `evt:${triggerId}`, { source: input.source, kind: input.kind });
    return { triggerId, deduped: false };
  }

  /**
   * 惰性入档:外部原始事件进 trigger_queue(status 'routed',永不 triage),纯记录不发域事件。
   * 去重语义与 addTrigger 同(key 尚在 pending、或 5 分钟窗内已入过即吞)。
   */
  recordEvent(input: RecordEventInput): { triggerId: string; deduped: boolean } {
    if (!isEventSource(input.source)) throw new Error(`未知事件源 "${String(input.source)}"(fail-closed)`);
    if (input.key) {
      const dup = this.db.select({ id: schema.triggerQueue.id })
        .from(schema.triggerQueue)
        .where(and(
          eq(schema.triggerQueue.key, input.key),
          or(
            eq(schema.triggerQueue.status, "pending"),
            gte(schema.triggerQueue.ts, new Date(Date.now() - 300_000).toISOString()),
          ),
        ))
        .get();
      if (dup) return { triggerId: dup.id, deduped: true };
    }
    const triggerId = uid("evt");
    this.db.insert(schema.triggerQueue)
      .values({ id: triggerId, ts: now(), source: input.source, kind: input.kind, key: input.key ?? null, text: input.text, status: "routed" })
      .run();
    return { triggerId, deduped: false };
  }

  /**
   * 队列裁决落库(issue#87 A1):tickets=本次裁决派生的全部工单——首票写 trigger_queue.ticket_id(字段兼容),
   * 每张派生票各追加一条 ticket.sourced 本票事件(指向源队列 ID + 裁决者 + 摘要),各票审计包都追得到源头。
   * 无派单(ignore/直接回答)只有触发侧记录,不写票面。
   */
  triageTrigger(id: string, status: "ignored" | "routed" | "failed" | "waiting_human", verdict: string, verdictBy: string, tickets: readonly string[] = []): void {
    const ids = [...new Set(tickets.filter((tid) => !!tid))];
    this.db.update(schema.triggerQueue)
      .set({ status, verdict: verdict.slice(0, 400), verdict_by: verdictBy, ticket_id: ids[0] ?? null })
      .where(eq(schema.triggerQueue.id, id))
      .run();
    this.emit("trigger.triaged", `evt:${id}`, { status, verdict_by: verdictBy, ticket: ids[0] ?? null });
    for (const tid of ids) {
      this.emit("ticket.sourced", `ticket:${tid}`, { queue: id, verdict_by: verdictBy, verdict: verdict.slice(0, 200) });
    }
  }

  /** 瞬时失败(如 gw 抖动)退回 pending 带退避,事件不丢。 */
  retryTrigger(id: string, afterMs: number): void {
    this.db.update(schema.triggerQueue).set({ next_ts: new Date(Date.now() + afterMs).toISOString() })
      .where(eq(schema.triggerQueue.id, id)).run();
  }

  /** issue#101/#109 凭据自治:标记 env 键失效(读取视同缺失,复检走装载闸;事件只带键名不带值)。 */
  envInvalidate(key: string): void {
    this.db.update(schema.envKv).set({ expires_ts: now() }).where(eq(schema.envKv.key, key)).run();
    this.emit("env.invalidated", `env:${key}`, { key });
  }

  /** issue#105 外部状态映射表(config/sync-map.json,资产版本层;缺失=出厂默认;坏文件 fail-closed)。 */
  syncMap(): Record<string, { to_stage: Record<string, string>; to_status: Record<string, string> }> {
    const text = this.host.syncMapJson();
    if (text === null) return DEFAULT_SYNC_MAP;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("config/sync-map.json 非法:不是合法 JSON(映射表在配置层,fail-closed 不回退出厂默认)");
    }
    const sources: unknown = raw && typeof raw === "object" && "sources" in raw ? raw.sources : undefined;
    if (!sources || typeof sources !== "object" || Array.isArray(sources)) {
      throw new Error('config/sync-map.json 非法:缺 "sources" 对象');
    }
    const map: Record<string, { to_stage: Record<string, string>; to_status: Record<string, string> }> = {};
    for (const [source, spec] of Object.entries(sources)) {
      const s = spec as { to_stage?: unknown; to_status?: unknown };
      if (!s || typeof s !== "object" || !s.to_stage || !s.to_status
        || typeof s.to_stage !== "object" || typeof s.to_status !== "object") {
        throw new Error(`config/sync-map.json 非法:${source} 需 to_stage/to_status 双向映射`);
      }
      map[source] = { to_stage: s.to_stage as Record<string, string>, to_status: s.to_status as Record<string, string> };
    }
    return map;
  }

  /** issue#105 外部动→换列:外部状态映射到 stage;"reopened"=终态复活走 reopenTicket(#104 联动),其余过转移地图执法。 */
  applyExternalChange(ticketId: string, source: string, externalStatus: string): { ok: boolean; stage?: string; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "票不存在" };
    const map = this.syncMap()[source];
    const stage = map?.to_stage[externalStatus];
    if (!stage) return { ok: false, error: `映射表无此状态:${source}/${externalStatus}` };
    if (stage === "reopened") {
      const r = this.reopenTicket(ticketId, `external ${source}:${externalStatus}`);
      return r.ok ? { ok: true, stage: this.getTicket(ticketId)?.stage } : r;
    }
    try {
      this.setStage(ticketId, stage as Stage, `external ${source}:${externalStatus}`);
      return { ok: true, stage };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** issue#105 合并=effect(外部副作用,走 Plan 批/审批;破坏性纪律不破):不可逆票未批拒(fail-closed)。 */
  queueMerge(ticketId: string, payload: Record<string, unknown>): { ok: boolean; effectId?: number; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "票不存在" };
    if (t.destructive === "irreversible" && !this.planRunAuthorized(ticketId).ok) {
      return { ok: false, error: "合并=不可逆外部副作用:须 Plan 批(破坏性纪律不破)" };
    }
    const r = this.addEffect("sync.merge", { ticket: ticketId, ...payload }, `sync:merge:${ticketId}`);
    return { ok: true, effectId: r.effectId };
  }

  /** issue#105 同步游标(复用 sync_cursor;source='github'/'tapd' 等)。 */
  externalSyncCursor(source: string): string | null {
    return this.db.select({ cursor: schema.syncCursor.cursor }).from(schema.syncCursor).where(eq(schema.syncCursor.source, source)).get()?.cursor ?? null;
  }

  setExternalSyncCursor(source: string, cursor: string): void {
    this.db.insert(schema.syncCursor).values({ source, cursor, ts: now() })
      .onConflictDoUpdate({ target: schema.syncCursor.source, set: { cursor, ts: now() } }).run();
  }

  /** issue#108 批量轨入窗:status='windowing'+next_ts 窗口到期(同 retryTrigger 两步形态;到期面见 windowedTriggers)。 */
  windowTrigger(id: string, untilTs: string): void {
    this.db.update(schema.triggerQueue).set({ status: "windowing", next_ts: untilTs })
      .where(eq(schema.triggerQueue.id, id)).run();
    this.emit("trigger.windowed", `evt:${id}`, { until: untilTs });
  }

  /** issue#108 窗口到期面:windowing 且 next_ts<=now(同源归并由调用方聚合)。 */
  windowedTriggers(limit = 50): TriggerQueueRow[] {
    return this.db.select().from(schema.triggerQueue)
      .where(and(eq(schema.triggerQueue.status, "windowing"), lte(schema.triggerQueue.next_ts, now())))
      .orderBy(schema.triggerQueue.id)
      .limit(limit)
      .all() as TriggerQueueRow[];
  }

  /**
   * issue#118 跨机 handoff 入站(第三方子 agent 一等公民;agent-mesh 插件本体在跨仓,这里只对齐语义):
   * - handoff payload 不可信(#116 三铁律):正文自称一律忽略,身份只认信封传输层(node→origin_node;on-behalf-of=签名授权上下文);
   * - 子票=父票派生(票树 #115;Task 生命周期对齐 A2A,状态映射 config/sync-map.json 源=a2a);
   * - 能力=父∩声明(单调降权,不能借 mesh 升权);信任分级(IBM FR-04)缺省 reduced=降权接入(env_tier 锁 l0)。
   */
  submitMeshHandoff(envelope: {
    /** 传输层已验证的节点身份(信封 from;正文自称不采信)。 */
    node: string;
    /** 派生父票(mesh 派活的 handoff 单元=子票)。 */
    parent: string;
    text: string;
    caps?: string[];
    delegation?: { scope?: string[]; request?: string };
    /** 信任分级:缺省 reduced(降权);full=信封可带 envTier。 */
    trust?: "full" | "reduced";
    envTier?: "l0" | "l1" | "l2";
    /** 信封委派跳数(超上限 fail-closed 拒建单,#52 防环)。 */
    hopCount?: number;
  }): { ticketId: string; assignmentId: string } {
    return this.submit({
      text: envelope.text,
      parent: envelope.parent,
      caps: envelope.caps,
      delegation: envelope.delegation,
      origin_node: envelope.node,
      hop_count: envelope.hopCount ?? 0,
      source: "mesh",
      envTier: envelope.trust === "full" ? (envelope.envTier ?? "l0") : "l0",
    });
  }

  // ------- issue#117 子 agent 管理面(IBM FR-01 生命周期 + 监控归因) -------

  /**
   * issue#117 生命周期(IBM FR-01 全程):pause(新票不派)/ resume / retire(摘牌+存量票迁移)。
   * 状态落 resource_catalog.state(注册面);退役=活跃租约释放+票回队列待重派(无孤儿在途),全程域事件留痕。
   */
  processorLifecycle(id: string, action: "pause" | "resume" | "retire"): { ok: boolean; error?: string; migrated?: number } {
    const key = `processor:${id}`;
    const row = this.db.select({ state: schema.resourceCatalog.state }).from(schema.resourceCatalog).where(eq(schema.resourceCatalog.id, key)).get();
    if (!row) return { ok: false, error: `处理器未注册:${id}` };
    const state = (row.state ?? "enabled") as string;
    if (action === "pause") {
      if (state === "retired") return { ok: false, error: "已退役(摘牌态),不可暂停" };
      this.db.update(schema.resourceCatalog).set({ state: "paused", updated_ts: now() }).where(eq(schema.resourceCatalog.id, key)).run();
      this.emit("processor.paused", key, {});
      return { ok: true };
    }
    if (action === "resume") {
      if (state !== "paused") return { ok: false, error: `仅 paused 可恢复(当前 ${state})` };
      this.db.update(schema.resourceCatalog).set({ state: "enabled", updated_ts: now() }).where(eq(schema.resourceCatalog.id, key)).run();
      this.emit("processor.resumed", key, {});
      return { ok: true };
    }
    this.db.update(schema.resourceCatalog).set({ state: "retired", updated_ts: now() }).where(eq(schema.resourceCatalog.id, key)).run();
    let migrated = 0;
    const leases = this.db.select().from(schema.execLeases)
      .where(and(inArray(schema.execLeases.executor, [id, key]), eq(schema.execLeases.status, "active")))
      .all();
    for (const l of leases) {
      this.db.update(schema.execLeases).set({ status: "released" }).where(eq(schema.execLeases.id, l.id)).run();
      const t = this.getTicket(l.ticket_id);
      if (t && (t.stage === "working" || t.stage === "waiting_exec")) {
        this.setStage(l.ticket_id, "queued", `处理器退役(${id}),存量票迁移重派`);
        migrated++;
      }
      this.emit("processor.retired_migration", `ticket:${l.ticket_id}`, { processor: id, lease: l.id });
    }
    this.emit("processor.retired", key, { migrated });
    return { ok: true, migrated };
  }

  /**
   * issue#117 监控归因:usage_ledger 按 executor 聚合(#87 A2 归因链:ledger.assignment→exec_leases.assignment_id→executor)。
   * 成功率=派遣行 done/(done+failed);成本/tokens=账行合计——与 ledger 直查对账一致(报表口径)。
   */
  executorStats(): { executor: string; tickets: number; cost: number; tokens: number; done: number; failed: number; successRate: number }[] {
    const rows = this.db.select({
      executor: schema.execLeases.executor,
      tickets: sql<number>`COUNT(DISTINCT ${schema.execLeases.ticket_id})`,
      cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}), 0)`,
      tokens: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_in} + ${schema.usageLedger.tokens_out}), 0)`,
      done: sql<number>`COUNT(DISTINCT CASE WHEN ${schema.assignment.status} = 'done' THEN ${schema.assignment.id} END)`,
      failed: sql<number>`COUNT(DISTINCT CASE WHEN ${schema.assignment.status} = 'failed' THEN ${schema.assignment.id} END)`,
    })
      .from(schema.execLeases)
      .leftJoin(schema.usageLedger, eq(schema.usageLedger.assignment, schema.execLeases.assignment_id))
      .leftJoin(schema.assignment, eq(schema.assignment.id, schema.execLeases.assignment_id))
      .groupBy(schema.execLeases.executor)
      .all() as { executor: string; tickets: number; cost: number; tokens: number; done: number; failed: number }[];
    return rows.map((r) => ({ ...r, successRate: r.done + r.failed > 0 ? r.done / (r.done + r.failed) : 0 }));
  }

  // ------- 拉取面(M11:外部执行体 poll/claim/heartbeat/report,§32) -------

  /** 未声明能力的任务按最小集(fail-closed,§32.2)。 */
  static readonly MIN_CAPS = ["model.local"];
  static readonly LEASE_TTL_MS = 900_000;
  static readonly MAX_ATTEMPTS = 3;

  /**
   * ExecRegistry 名册(`<stateDir>/executors.json`,热读):裸数组或 `{ stale_after_s?, executors: [...] }`。
   * 条目 `{ id, caps, enabled?, max_parallel?, owner?, kind? }`——名册是名册不是调度器。
   * `stale_after_s`:last_seen 超窗视为不可用(02 单健康降级);未声明不降级。
   * `owner`:归属硬闸(02 单)——只接 person 相符的票(person=user 前段)。
   * 文件缺失/坏=空名册=闸门关闭(维持 queued,由 poll/claim 当场校验兜底)。
   */
  registry(): { defs: ExecDef[]; staleAfterS: number | null } {
    try {
      const text = this.host.executorsJson();
      if (text === null) return { defs: [], staleAfterS: null };
      const raw = JSON.parse(text) as unknown;
      const arr = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as { executors?: unknown }).executors)
          ? (raw as { executors: unknown[] }).executors
          : null;
      if (!arr) return { defs: [], staleAfterS: null };
      const top = !Array.isArray(raw) ? (raw as { stale_after_s?: unknown }) : {};
      const defs = arr
        .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
        .filter((e) => typeof e.id === "string" && Array.isArray(e.caps))
        .map((e) => ({
          id: String(e.id),
          caps: (e.caps as unknown[]).map(String),
          enabled: e.enabled !== false,
          max_parallel: typeof e.max_parallel === "number" ? e.max_parallel : undefined,
          owner: typeof e.owner === "string" ? e.owner : undefined,
        }));
      return { defs, staleAfterS: typeof top.stale_after_s === "number" && top.stale_after_s > 0 ? top.stale_after_s : null };
    } catch {
      return { defs: [], staleAfterS: null };
    }
  }

  executors(): ExecDef[] {
    return this.registry().defs;
  }

  /** last_seen 超窗=过期集;从未露面(无健康行)不算过期——新执行体随时可出现。 */
  private staleIds(staleAfterS: number | null): Set<string> {
    if (staleAfterS === null) return new Set();
    const cutoff = new Date(Date.now() - staleAfterS * 1000).toISOString();
    const rows = this.db.select({ executor: schema.execHealth.executor })
      .from(schema.execHealth).where(lt(schema.execHealth.last_seen, cutoff))
      .all() as { executor: string }[];
    return new Set(rows.map((r) => r.executor));
  }

  /** owner 硬闸:无 owner=不限;票无主时对 owner 限定执行体不放行(fail-closed)。 */
  private static ownerOk(def: ExecDef | undefined, user: string | null): boolean {
    if (!def?.owner) return true;
    if (!user) return false;
    return def.owner === user || def.owner === user.split("@")[0];
  }

  private touchHealth(executor: string): void {
    this.db.insert(schema.execHealth)
      .values({ executor, last_seen: now() })
      .onConflictDoUpdate({ target: schema.execHealth.executor, set: { last_seen: sql`excluded.last_seen` } })
      .run();
  }

  private declaredCaps(ticket: TicketRow): string[] {
    if (!ticket.caps) return Engine.MIN_CAPS;
    try {
      const arr = JSON.parse(ticket.caps) as unknown;
      return Array.isArray(arr) && arr.length ? arr.map(String) : Engine.MIN_CAPS;
    } catch {
      return Engine.MIN_CAPS;
    }
  }

  /** 可领任务=external 且 queued/waiting_exec 且无有效租约,且执行体能力 ⊇ 任务声明(双 fail-closed)。 */
  execPoll(executorCaps: string[], limit = 5, executor?: string): { ticket_id: string; title: string; brief: string; caps: string[]; attempt: number }[] {
    if (!executorCaps.length) return [];
    if (executor) this.touchHealth(executor);
    const rows = this.db.select().from(schema.ticket).where(and(
      eq(schema.ticket.exec_hint, "external"),
      inArray(schema.ticket.stage, ["queued", "waiting_exec"]),
      sql`NOT EXISTS (SELECT 1 FROM exec_leases l WHERE l.ticket_id = ${schema.ticket.id} AND l.status = 'active' AND l.expires_ts > ${now()})`,
    )).orderBy(schema.ticket.created_ts).limit(50).all() as TicketRow[];
    const out: { ticket_id: string; title: string; brief: string; caps: string[]; attempt: number }[] = [];
    const self = executor ? this.executors().find((e) => e.id === executor) : undefined;
    for (const t of rows) {
      const need = this.declaredCaps(t);
      if (need.every((c) => executorCaps.includes(c))) {
        if (!Engine.ownerOk(self, triggerUser(t.trigger))) continue; // owner 硬闸:别人的票不进本执行体可领清单(也不触发解锁)
        if (t.stage === "waiting_exec") {
          this.setStage(t.id, "queued", "capable executor appeared");
          this.emit("exec.resumed", `ticket:${t.id}`, { executor: executor ?? "anon" });
        }
        out.push({ ticket_id: t.id, title: t.title, brief: t.brief, caps: need, attempt: t.exec_attempts });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /** 单行 CAS:并发双 claim 恰好一成功,其余 409(taken)。disabled/stale/forbidden(busy)=名册硬闸。 */
  execClaim(executor: string, ticketId: string, executorCaps: string[], ttlMs = Engine.LEASE_TTL_MS, opts: { selfReported?: boolean } = {}):
    { ok: true; leaseId: string; expiresAt: string } | { ok: false; conflict: "no_ticket" | "stage" | "taken" | "caps" | "disabled" | "busy" | "stale" | "forbidden" } {
    const out = this.tx((): { ok: true; leaseId: string; expiresAt: string } | { ok: false; conflict: "no_ticket" | "stage" | "taken" | "caps" | "disabled" | "busy" | "stale" | "forbidden" } => {
      const t = this.getTicket(ticketId);
      if (!t || t.exec_hint !== "external") return { ok: false, conflict: "no_ticket" };
      const held = this.db.select({ id: schema.execLeases.id })
        .from(schema.execLeases)
        .where(and(eq(schema.execLeases.ticket_id, ticketId), eq(schema.execLeases.status, "active"), gt(schema.execLeases.expires_ts, now())))
        .get();
      if (held) return { ok: false, conflict: "taken" };
      if (t.stage !== "queued" && t.stage !== "waiting_exec") return { ok: false, conflict: "stage" };
      const def = this.executors().find((e) => e.id === executor);
      const need = this.declaredCaps(t);
      // issue#18:名册 caps ∩ 自报 caps 才是有效能力(名册之外的自报能力不采信);无名册条目=自报即全部(名册非空闸兜底)。
      const effective = def ? executorCaps.filter((c) => def.caps.includes(c)) : executorCaps;
      if (!effective.length || !need.every((c) => effective.includes(c))) return { ok: false, conflict: "caps" };
      // fail-closed(中危#10):名册非空且自报名字不在册=非法执行体直接拒——否则 owner/禁用/并发硬闸全被绕过。
      const allExecs = this.executors();
      if (allExecs.length && !allExecs.some((e) => e.id === executor)) return { ok: false, conflict: "disabled" };
      if (def && def.enabled === false) return { ok: false, conflict: "disabled" };
      if (def && this.staleIds(this.registry().staleAfterS).has(executor)) return { ok: false, conflict: "stale" };
      if (!Engine.ownerOk(def, triggerUser(t.trigger))) return { ok: false, conflict: "forbidden" };
      if (def?.max_parallel !== undefined) {
        const active = this.db.select({ n: sql<number>`COUNT(*)` })
          .from(schema.execLeases)
          .where(and(eq(schema.execLeases.executor, executor), eq(schema.execLeases.status, "active"), gt(schema.execLeases.expires_ts, now())))
          .get();
        if ((active?.n ?? 0) >= def.max_parallel) return { ok: false, conflict: "busy" };
      }
      this.touchHealth(executor);
      const leaseId = uid("lse");
      const assignmentId = uid("asg");
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();
      this.db.insert(schema.assignment)
        .values({ id: assignmentId, ticket_id: ticketId, created_ts: now(), started_ts: now(), status: "running", cwd: `external:${executor}` })
        .run();
      this.db.insert(schema.execLeases)
        .values({ id: leaseId, ticket_id: ticketId, executor, created_ts: now(), expires_ts: expiresAt, assignment_id: assignmentId, status: "active" })
        .run();
      return { ok: true, leaseId, expiresAt };
    }, " IMMEDIATE");
    if (out.ok) {
      this.setStage(ticketId, "working", `claimed by ${executor}`);
      this.emit("exec.claimed", `ticket:${ticketId}`, { executor, lease: out.leaseId, ...(opts.selfReported ? { self_reported: true } : {}) });
    }
    return out;
  }

  /** 心跳续租:P0-3 所有权闸——租约只许其 executor(已验证身份)续;不符 403 留痕,不静默。 */
  execHeartbeat(leaseId: string, ttlMs = Engine.LEASE_TTL_MS, opts: { caller?: string } = {}): { ok: true; expiresAt: string } | { ok: false; gone: true } | { ok: false; forbidden: true } {
    const l = this.db.select().from(schema.execLeases).where(eq(schema.execLeases.id, leaseId)).get();
    if (!l || l.status !== "active") return { ok: false, gone: true };
    if (opts.caller !== undefined && opts.caller !== l.executor) {
      this.emit("exec.lease_forbidden", `ticket:${l.ticket_id}`, { lease: leaseId, executor: l.executor, caller: opts.caller });
      return { ok: false, forbidden: true };
    }
    if (l.expires_ts <= now()) {
      this.reclaimLease(l); // 心跳撞见过期=同一回收路径(attempt++/回 queued),不得只标状态
      return { ok: false, gone: true };
    }
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db.update(schema.execLeases).set({ expires_ts: expiresAt }).where(eq(schema.execLeases.id, leaseId)).run();
    return { ok: true, expiresAt };
  }

  /** 迟到回写(租约过期/已消费/未知)一律拒绝并留痕——已重新派发的票不得被旧结果覆盖。
   *  P0-3 所有权闸:回写必须来自该租约的 executor(已验证身份)——不符 403 留痕,不静默。 */
  execReport(leaseId: string, ok: boolean, data: { result?: string; error?: string; usage?: { tokens_in?: number; tokens_out?: number; cost?: number } }, opts: { caller?: string } = {}):
    { ok: true } | { ok: false; rejected: "late" } | { ok: false; rejected: "forbidden" } {
    const l = this.db.select().from(schema.execLeases).where(eq(schema.execLeases.id, leaseId)).get();
    if (!l || l.status !== "active" || l.expires_ts <= now()) {
      this.emit("exec.late_report", `ticket:${l?.ticket_id ?? "unknown"}`, { lease: leaseId, reason: l ? l.status : "unknown_lease" });
      return { ok: false, rejected: "late" };
    }
    if (opts.caller !== undefined && opts.caller !== l.executor) {
      this.emit("exec.report_forbidden", `ticket:${l.ticket_id}`, { lease: leaseId, executor: l.executor, caller: opts.caller });
      return { ok: false, rejected: "forbidden" };
    }
    // 原子收口(issue#9 P3):先落终态与台账、最后置 consumed——中途抛错整体回滚,租约仍在,
    // 由 watchdog 回收路径一致接手;绝不留「票卡 working 且无租约」的半态。
    const t = this.getTicket(l.ticket_id);
    this.tx(() => {
      if (l.assignment_id) {
        this.finishAssignment(l.assignment_id, ok, {
          result: data.result,
          error: data.error,
          tokensIn: data.usage?.tokens_in ?? 0,
          tokensOut: data.usage?.tokens_out ?? 0,
          cost: data.usage?.cost ?? 0,
        });
      }
      if (data.usage) {
        this.recordLedger({
          gw_request_id: leaseId, ts: now(), trigger: t?.trigger ?? null, identity: triggerUser(t?.trigger), consumer: t?.consumer ?? null, purpose: "exec.external",
          ticket: l.ticket_id, assignment: l.assignment_id, provider: l.executor, model_id: null, model_class: null,
          tokens_in: data.usage.tokens_in ?? 0, tokens_out: data.usage.tokens_out ?? 0, cache_read: 0, reasoning: 0,
          transport: "external", status: ok ? "ok" : "error",
          latency_ms: Math.max(0, Date.now() - Date.parse(l.created_ts)), http_status: null, cost: data.usage.cost ?? 0,
          basis: "reported_external",
        });
      }
      this.db.update(schema.execLeases).set({ status: "consumed" }).where(eq(schema.execLeases.id, leaseId)).run();
      this.dropWorkerTokens(leaseId); // 租约收口即废其绑定工作票面
    });
    this.emit("exec.reported", `ticket:${l.ticket_id}`, { executor: l.executor, ok, basis: data.usage ? "reported_external" : "none" });
    return { ok: true };
  }

  /** watchdog:过期租约回收(assignment 记失败、attempt++、回 queued);attempt 到顶弃单。tick 内周期跑。 */
  recoverExecLeases(): number {
    const due = this.db
      .select({ id: schema.execLeases.id, ticket_id: schema.execLeases.ticket_id, executor: schema.execLeases.executor, assignment_id: schema.execLeases.assignment_id })
      .from(schema.execLeases)
      .where(and(eq(schema.execLeases.status, "active"), lte(schema.execLeases.expires_ts, now())))
      .all();
    for (const l of due) this.reclaimLease(l);
    return due.length;
  }

  private reclaimLease(l: { id: string; ticket_id: string; executor: string; assignment_id: string | null }): void {
    this.db.update(schema.execLeases).set({ status: "expired" }).where(eq(schema.execLeases.id, l.id)).run();
    if (l.assignment_id) {
      this.db.update(schema.assignment)
        .set({ status: "failed", ended_ts: now(), error: "lease expired" })
        .where(and(eq(schema.assignment.id, l.assignment_id), eq(schema.assignment.status, "running")))
        .run();
    }
    const t = this.getTicket(l.ticket_id);
    const attempts = (t?.exec_attempts ?? 0) + 1;
    this.db.update(schema.ticket).set({ exec_attempts: attempts, updated_ts: now() }).where(eq(schema.ticket.id, l.ticket_id)).run();
    if (attempts >= Engine.MAX_ATTEMPTS) {
      this.setStage(l.ticket_id, "failed", "external executor abandoned");
      this.emit("exec.abandoned", `ticket:${l.ticket_id}`, { attempts, executor: l.executor });
    } else {
      this.setStage(l.ticket_id, "queued", `lease reclaimed (attempt ${attempts})`);
      this.emit("exec.lease_reclaimed", `ticket:${l.ticket_id}`, { lease: l.id, attempt: attempts });
    }
  }

  // ------- P0-5 执行体工作票面:worker scope 只到任务面(daemon.secret 不再下发执行体) -------

  /** 铸执行体凭据(scope=worker):宿主票随 daemon 单份(再铸即废旧),租约票绑 lease、派遣票绑 assignment(收口即废)。
   *  issue#31 归因随绑定:预算主体从 token 绑定的可信任务上下文派生,自报 header 换不了账。 */
  mintWorkerToken(user: string, leaseId?: string | null, assignmentId?: string | null): string {
    if (leaseId) this.db.delete(schema.workerToken).where(eq(schema.workerToken.lease_id, leaseId)).run();
    else if (assignmentId) this.db.delete(schema.workerToken).where(eq(schema.workerToken.assignment_id, assignmentId)).run();
    else this.db.delete(schema.workerToken).where(and(isNull(schema.workerToken.lease_id), isNull(schema.workerToken.assignment_id))).run();
    const token = randomBytes(32).toString("hex");
    this.db.insert(schema.workerToken).values({ token, user, scope: "worker", lease_id: leaseId ?? null, assignment_id: assignmentId ?? null, created_ts: now() }).run();
    return token;
  }

  /** 现存工作票面(token→user+绑定):鉴权闸 principals 合并与预算主体解析用,每次现读。 */
  workerTokens(): { token: string; user: string; assignment: string | null }[] {
    return this.db.select({ token: schema.workerToken.token, user: schema.workerToken.user, assignment: schema.workerToken.assignment_id })
      .from(schema.workerToken).all();
  }

  /** 租约收口即废其绑定票面。 */
  private dropWorkerTokens(leaseId: string): void {
    this.db.delete(schema.workerToken).where(eq(schema.workerToken.lease_id, leaseId)).run();
  }

  pendingTriggers(limit = 8): TriggerQueueRow[] {
    return this.db.select().from(schema.triggerQueue)
      .where(and(eq(schema.triggerQueue.status, "pending"), or(isNull(schema.triggerQueue.next_ts), lte(schema.triggerQueue.next_ts, now()))))
      .orderBy(schema.triggerQueue.id)
      .limit(limit)
      .all() as TriggerQueueRow[];
  }

  listTriggers(limit = 30): TriggerQueueRow[] {
    return this.db.select().from(schema.triggerQueue)
      .orderBy(desc(schema.triggerQueue.ts), desc(schema.triggerQueue.id))
      .limit(limit)
      .all() as TriggerQueueRow[];
  }

  /**
   * Watchdog 信号:running 中的 assignment,以 session JSONL 最新 mtime 为进展证据
   * (agent 每轮写会话文件;长时间停更 = 卡死/挂等的可疑信号)。started_ts 兜底。
   */
  stalledAssignments(stallMs: number): { id: string; ticket_id: string; title: string; started_ts: string; progress_ts: string; stall_ms: number }[] {
    if (!(stallMs > 0)) return [];
    const rows = this.db
      .select({ id: schema.assignment.id, started_ts: schema.assignment.started_ts, session_dir: schema.assignment.session_dir, ticket_id: schema.assignment.ticket_id, title: schema.ticket.title })
      .from(schema.assignment)
      .innerJoin(schema.ticket, eq(schema.ticket.id, schema.assignment.ticket_id))
      .where(eq(schema.assignment.status, "running"))
      .all();
    const out: { id: string; ticket_id: string; title: string; started_ts: string; progress_ts: string; stall_ms: number }[] = [];
    for (const a of rows) {
      let prog = Date.parse(a.started_ts ?? now());
      if (a.session_dir) {
        for (const m of this.host.sessionMtimes(a.session_dir)) if (m > prog) prog = m;
      }
      const stall = Date.now() - prog;
      if (stall >= stallMs) out.push({ id: a.id, ticket_id: a.ticket_id, title: a.title, started_ts: a.started_ts ?? "", progress_ts: new Date(prog).toISOString(), stall_ms: stall });
    }
    return out;
  }

  // ------- 排障链(M12:report_json 铁律 / 票级硬顶 / 人回合,§36) -------

  /** 结构化报告落库:无证据 claim 由 sanitizeReport 降级进 pending(宿主铁律)。 */
  reportJsonSet(ticketId: string, raw: unknown): { ok: boolean; demoted: number; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, demoted: 0, error: "no ticket" };
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, demoted: 0, error: "report must be an object" };
    const { clean, demoted } = sanitizeReport(raw as Record<string, unknown>);
    this.db.update(schema.ticket).set({ report_json: JSON.stringify(clean), updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
    if (demoted > 0) this.emit("triage.demoted", `ticket:${ticketId}`, { demoted });
    return { ok: true, demoted };
  }

  /**
   * 票级硬顶=达顶即拒下一笔(M9 同款语义):超限返回拒因,未超 null。
   * §6 两本账:只认 settled(网关实测)——reported_external 不进执法(只进对账);unreported(无账行的 done 派遣)
   * 单独计数(不并入 0,也不并入 settled),否则外报一虚报就能把票额刷满并让 recon.diff 失真。
   */
  ticketOverBudget(ticketId: string): string | null {
    const t = this.getTicket(ticketId);
    if (!t || (t.budget_calls === null && t.budget_tokens === null)) return null;
    const u = this.ticketUsage(ticketId);
    const calls = u.settled.calls + u.unknown.calls;
    if (t.budget_calls !== null && calls >= t.budget_calls) {
      return `票级调用上限耗尽:settled ${u.settled.calls} + 未报 ${u.unknown.calls} ≥ ${t.budget_calls}`;
    }
    if (t.budget_tokens !== null && u.settled.tokens >= t.budget_tokens) return `票级 token 上限耗尽:${u.settled.tokens} ≥ ${t.budget_tokens}`;
    return null;
  }

  /**
   * 本票台账权威计数(宿主裁决用:calls/tokens 不信任模型自报)。issue#31 两本账分列不混算:
   * settled=网关实测、reported=外部自报;未报=已交付(done)却零账行的派遣,显式计 UNKNOWN
   * (保守按每派遣 ≥1 call),绝不并 0。cap 口径 calls = settled + reported + unknown。
   */
  ticketUsage(ticketId: string): {
    calls: number; tokens: number;
    settled: { calls: number; tokens: number };
    reported: { calls: number; tokens: number };
    unknown: { calls: number };
  } {
    const rows = this.db.select({
      basis: sql<string>`COALESCE(basis,'settled')`,
      calls: sql<number>`COUNT(*)`,
      tokens: sql<number>`COALESCE(SUM(COALESCE(tokens_in,0)+COALESCE(tokens_out,0)),0)`,
    })
      .from(schema.usageLedger)
      .where(eq(schema.usageLedger.ticket, ticketId))
      .groupBy(sql`1`)
      .all();
    const settled = { calls: 0, tokens: 0 };
    const reported = { calls: 0, tokens: 0 };
    for (const r of rows) {
      const bucket = r.basis === "reported_external" ? reported : settled;
      bucket.calls += Number(r.calls);
      bucket.tokens += Number(r.tokens);
    }
    // 未报未知:已交付(done)却没有任何账行的派遣——外部执行体不自报即未知,报表不许当 0。
    const unknown = {
      calls: Number(this.db.select({ n: sql<number>`COUNT(*)` })
        .from(schema.assignment)
        .where(and(
          eq(schema.assignment.ticket_id, ticketId),
          eq(schema.assignment.status, "done"),
          sql`NOT EXISTS (SELECT 1 FROM usage_ledger u WHERE u.assignment = ${schema.assignment.id})`,
        ))
        .get()?.n ?? 0),
    };
    return {
      calls: settled.calls + reported.calls + unknown.calls,
      tokens: settled.tokens + reported.tokens,
      settled,
      reported,
      unknown,
    };
  }

  /** issue#20 计划哈希(批准绑定物):清单内容一变哈希即变,旧批准自然失效。 */
  static planHash(plan: string): string {
    return createHash("sha256").update(plan).digest("hex").slice(0, 32);
  }

  /**
   * issue#20 执行授权(execute 时收口):批准绑定批准时刻的计划哈希——清单变更后旧批准即失效,
   * 不可复用;通过才把「获批计划」本体交执行体。
   */
  planRunAuthorized(ticketId: string): { ok: true; plan: string } | { ok: false; reason: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, reason: "no ticket" };
    if (t.dryrun !== "approved") return { ok: false, reason: `dryrun=${t.dryrun ?? "null"},未获批准` };
    const plan = t.report ?? "";
    if (!t.plan_hash || t.plan_hash !== Engine.planHash(plan)) return { ok: false, reason: "执行计划已变更,旧批准失效(须重新人批)" };
    return { ok: true, plan };
  }

  /** issue#20 批准失效:收回 approved 回到人回合,旧批准不可复用(留痕 plan.approval_voided)。 */
  voidPlanApproval(ticketId: string, reason: string): void {
    const r = this.db.update(schema.ticket)
      .set({ dryrun: "awaiting", updated_ts: now() })
      .where(and(eq(schema.ticket.id, ticketId), eq(schema.ticket.dryrun, "approved")))
      .run();
    if (Number(r.changes) === 0) return;
    this.emit("plan.approval_voided", `ticket:${ticketId}`, { reason });
    this.askHuman(ticketId, {
      question: `执行计划已变更(${reason}):原批准失效。按新清单重新批准?`,
      options: ["批准执行", "拒绝"],
      deadlineHours: 168,
      role: "approval",
    });
  }

  /**
   * 自我进化候选(§47.2):同类第 n 次出现才提名——事前询问只在计数命中时,不打扰。
   * 计数=trigger_queue 该 kind 全量;命中即发域事件,候选走 trigger 全链(L2 验收)。
   */
  selfdevTick(kind: string, everyN: number): { due: boolean; count: number } {
    const agg = this.db.select({ c: sql<number>`COUNT(*)` })
      .from(schema.triggerQueue)
      .where(eq(schema.triggerQueue.kind, kind))
      .get();
    const count = agg?.c ?? 0;
    const due = candidateDue(count, everyN);
    if (due) this.emit("selfdev.candidate", `kind:${kind}`, { kind, count, everyN });
    return { due, count };
  }

  /**
   * 窄接口(§46):公司审批单创建——模板注册表 <stateDir>/approval-templates.json(host 侧校验,
   * 字段枚举/必填 fail-closed,越界即拒);成功=入 effects(create_approval,公司集成插件注册
   * handler 消费)+域事件。模型只递参,不认识字段语义。
   */
  approvalCreate(templateId: string, fields: Record<string, string>, who: { user?: string; channel?: string; person?: string }): { ok: boolean; ref?: string; error?: string } {
    type Tpl = { fields: Record<string, { required?: boolean; enum?: string[] }> };
    const tplText = this.host.approvalTemplatesJson();
    if (tplText === null) return { ok: false, error: "无审批模板注册表(approval-templates.json)" };
    let reg: Record<string, Tpl>;
    try {
      reg = JSON.parse(tplText) as Record<string, Tpl>;
    } catch {
      return { ok: false, error: "无审批模板注册表(approval-templates.json)" };
    }
    const tpl = reg[templateId];
    if (!tpl) return { ok: false, error: `未知模板: ${templateId}` };
    for (const [k, spec] of Object.entries(tpl.fields)) {
      if (spec.required && !(k in fields)) return { ok: false, error: `缺必填字段: ${k}` };
    }
    for (const [k, v] of Object.entries(fields)) {
      const spec = tpl.fields[k];
      if (!spec) return { ok: false, error: `未知字段: ${k}` };
      if (spec.enum && !spec.enum.includes(v)) return { ok: false, error: `字段 ${k} 值越界: ${v}` };
    }
    const ref = uid("apr");
    // 确定性键由 addEffect 统一派生(create_approval:<模板>:hash12(字段+人))——重放/重试不重复开单。
    this.addEffect("create_approval", { ref, template_id: templateId, fields, user: who.user ?? null, channel: who.channel ?? null, person: who.person ?? null });
    this.emit("approval.created", `apr:${ref}`, { template_id: templateId, user: who.user ?? null });
    return { ok: true, ref };
  }

  /** 人回合(§32.5):反问必须给候选(开放式追问装载即拒),默认=首个候选,超时 assumed。 */
  askHuman(ticketId: string, q: { question: string; options: string[]; defaultOption?: string; deadlineHours?: number; role?: "approval"; expiresPolicy?: "reject" | "default" | "escalate" }): { ok: boolean; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "no ticket" };
    const options = q.options.slice(0, 6).map(String);
    if (options.length === 0) return { ok: false, error: "必须给候选选项(不做开放式追问)" };
    const stack = this.humanStack(t);
    // issue#116 审批人看到的是根委托人身份(on-behalf-of 贯穿票链;#77 联动)。
    const principal = t.consumer;
    stack.push({
      question: q.question.slice(0, 500), options, role: q.role,
      default: options.includes(q.defaultOption ?? "") ? q.defaultOption! : options[0]!,
      asked_ts: now(), deadline_ts: new Date(Date.now() + (q.deadlineHours ?? 72) * 3_600_000).toISOString(), answer: null,
      // issue#106 §7 审批 TTL 过期策略:reject=拒(默认安全)/ default=降级默认动作 / escalate=升级通知(不收口,续窗再催)。
      ...(q.expiresPolicy !== undefined ? { policy: q.expiresPolicy } : {}),
      ...(principal ? { consumer: principal } : {}),
    });
    this.db.update(schema.ticket).set({ human: JSON.stringify(stack), updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
    this.setStage(ticketId, "waiting_human", q.question.slice(0, 80));
    this.emit("human.requested", `ticket:${ticketId}`, { options: options.length, seq: stack.length, ...(principal ? { principal } : {}) });
    return { ok: true };
  }

  replyHuman(ticketId: string, choice: string, opts: { via?: string } = {}): { ok: boolean; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "no ticket" };
    if (t.stage !== "waiting_human") return { ok: false, error: "票不在人回合" };
    const stack = this.humanStack(t);
    let open = -1;
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].answer === null) { open = i; break; }
    if (open < 0) return { ok: false, error: "无待答人回合" };
    const item = stack[open]!;
    if (item.options === null) {
      // human 执行体票:自由文本回执即交付,无候选限制(不得为空)。
      if (!choice.trim()) return { ok: false, error: "自由回执不能为空" };
    } else if (!item.options.includes(choice)) {
      return { ok: false, error: "choice 必须是给出的候选之一" };
    }
    item.answer = choice;
    item.answer_ts = now();
    this.db.update(schema.ticket).set({ human: JSON.stringify(stack), updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
    this.emit("human.answered", `ticket:${ticketId}`, { choice: choice.slice(0, 200), seq: open + 1, ...(opts.via ? { via: opts.via } : {}) });
    if (item.role === "approval") {
      // issue#106 §6 渠道审批留痕:谁在哪个面批的全程入域事件(双渠道双批只生效一次——本函数状态闸天然幂等)。
      this.emit("approval.decided", `ticket:${ticketId}`, { choice: choice.slice(0, 40), via: opts.via ?? "panel" });
      this.applyApprovalChoice(t, choice);
    } else if (t.exec_hint === "human") {
      // 人执行即动作本体:回执=交付,票收口(不经 worker,零模型成本)。
      this.db.update(schema.ticket).set({ report: choice, updated_ts: now() }).where(eq(schema.ticket.id, ticketId)).run();
      this.setStage(ticketId, "ended", "human executor done");
    } else {
      this.setStage(ticketId, "working", `human: ${choice}`);
    }
    return { ok: true };
  }

  /** M18 不可逆档人批落定(§46):批准=建执行派遣重跑(计划随票面);拒绝=收口不留尾巴。回复/超时降级共用。 */
  private applyApprovalChoice(t: TicketRow, choice: string): void {
    if (choice === "批准执行") {
      // issue#20 执行授权=绑定计划哈希:批准只对当前清单有效,清单变了旧批准即失效(execute 时校验)。
      this.db.update(schema.ticket).set({ dryrun: "approved", plan_hash: Engine.planHash(t.report ?? "") }).where(eq(schema.ticket.id, t.id)).run();
      const aid = uid("asg");
      this.db.insert(schema.assignment).values({ id: aid, ticket_id: t.id, created_ts: now(), status: "pending" }).run();
      this.addEffect("launch_worker", { assignmentId: aid, ticketId: t.id });
      this.setStage(t.id, "queued", "dry-run approved → 执行");
    } else {
      this.db.update(schema.ticket).set({ dryrun: "rejected" }).where(eq(schema.ticket.id, t.id)).run();
      this.setStage(t.id, "ended", "dry-run rejected");
    }
  }

  private humanStack(t: TicketRow): { question: string; options: string[] | null; default: string | null; asked_ts: string; deadline_ts: string; answer: string | null; answer_ts?: string; assumed?: boolean; role?: string; policy?: string; consumer?: string }[] {
    if (!t.human) return [];
    try {
      const a: unknown = JSON.parse(t.human);
      return Array.isArray(a) ? a as ReturnType<Engine["humanStack"]> : [];
    } catch {
      return [];
    }
  }

  /** 超时人回合:按默认选项继续并标 assumed,不死等(§36 反问超限同款语义)。tick 周期调用。 */
  recoverHumanTimeouts(): number {
    const due = this.db.select().from(schema.ticket).where(eq(schema.ticket.stage, "waiting_human")).all() as TicketRow[];
    let n = 0;
    for (const t of due) {
      const stack = this.humanStack(t);
      let open = -1;
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i].answer === null) { open = i; break; }
      if (open < 0 || stack[open]!.deadline_ts > now()) continue;
      const item = stack[open]!;
      // issue#106 §7 过期策略:escalate=升级通知(Inbox/渠道),不收口——续窗再催(once-per-window,通知卫生)。
      if ((item.policy ?? (item.role === "approval" ? "reject" : "default")) === "escalate") {
        const windowMs = Math.max(1, Date.parse(item.deadline_ts) - Date.parse(item.asked_ts));
        item.deadline_ts = new Date(Date.now() + windowMs).toISOString();
        this.db.update(schema.ticket).set({ human: JSON.stringify(stack), updated_ts: now() }).where(eq(schema.ticket.id, t.id)).run();
        this.addEffect("notify", {
          text: `审批/裁决超时升级:${item.question.slice(0, 80)}`,
          link: `/panel?ticket=${t.id}`,
        }, `inbox:escalate:${t.id}:${open}`); // once-only:同窗口至多一行(effects.once_key)
        this.emit("human.escalated", `ticket:${t.id}`, { seq: open + 1, deadline: item.deadline_ts });
        n++;
        continue;
      }
      if (item.options === null) {
        // human 执行体票超时:不能替人"假设已做完"——failed 升级,人来处置。
        item.assumed = true;
        this.db.update(schema.ticket).set({ human: JSON.stringify(stack), updated_ts: now() }).where(eq(schema.ticket.id, t.id)).run();
        this.setStage(t.id, "failed", "human executor 超时无人回执");
        this.emit("human.timeout", `ticket:${t.id}`, { seq: open + 1, unattended: true });
        n++;
        continue;
      }
      if (item.role === "approval") {
        // issue#106 §7 过期处置:default=降级为默认动作;其余(含缺省)=拒(fail-closed,不可逆不许超时自动批准)。
        const policy = item.policy ?? "reject";
        item.answer = policy === "default" ? item.default : "拒绝";
        item.assumed = true;
        item.answer_ts = now();
        this.db.update(schema.ticket).set({ human: JSON.stringify(stack), updated_ts: now() }).where(eq(schema.ticket.id, t.id)).run();
        if (policy === "default") {
          this.applyApprovalChoice(t, item.answer!);
          this.emit("human.timeout", `ticket:${t.id}`, { seq: open + 1, assumed: true, degraded: "default" });
        } else {
          this.db.update(schema.ticket).set({ dryrun: "rejected" }).where(eq(schema.ticket.id, t.id)).run();
          this.setStage(t.id, "ended", "dry-run approval timeout → 拒绝(fail-closed)");
          this.emit("human.timeout", `ticket:${t.id}`, { seq: open + 1, assumed: true });
        }
        n++;
        continue;
      }
      item.answer = item.default;
      item.assumed = true;
      item.answer_ts = now();
      this.db.update(schema.ticket).set({ human: JSON.stringify(stack), updated_ts: now() }).where(eq(schema.ticket.id, t.id)).run();
      this.setStage(t.id, "working", "human timeout → 默认选项(assumed)");
      this.emit("human.timeout", `ticket:${t.id}`, { choice: item.answer, seq: open + 1 });
      n++;
    }
    return n;
  }

  // ------- 身份基座(M14,§33.2):identity ↔ person 多对一;认领=一次性 code,解绑=revoked -------

  /** person id 白名单:入库前必过(auto-project 的 sub 也要 sanitize)。 */
  static readonly PERSON_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
  /** 成员角色词表(#259):只有这两档。admin 档 = 够得着管理面,其余一律非管理档。 */
  static readonly PERSON_ROLES = ["admin", "user"] as const;

  /** 渠道入站登记:未知身份落账(可见性降权归检索/呈现侧),返回是否新身份。 */
  identityNote(provider: string, externalId: string, note?: string): boolean {
    const r = this.db.insert(schema.identity)
      .values({ provider, external_id: externalId, note: note ?? null })
      .onConflictDoNothing()
      .run();
    return Number(r.changes) > 0;
  }

  /** 有效映射 → person id;未映射/已解绑一律 null(fail-closed,不做模糊匹配)。 */
  resolvePerson(provider: string, externalId: string): string | null {
    const row = this.db.select({ person_id: schema.identity.person_id })
      .from(schema.identity)
      .where(and(eq(schema.identity.provider, provider), eq(schema.identity.external_id, externalId), isNull(schema.identity.revoked_ts)))
      .get();
    return row?.person_id ?? null;
  }

  pendingIdentities(): { provider: string; external_id: string; note: string | null }[] {
    return this.db.select({ provider: schema.identity.provider, external_id: schema.identity.external_id, note: schema.identity.note })
      .from(schema.identity)
      .where(and(isNull(schema.identity.person_id), isNull(schema.identity.revoked_ts)))
      .orderBy(sql`rowid DESC`)
      .limit(200)
      .all();
  }

  identities(): { provider: string; external_id: string; person_id: string | null; claimed_ts: string | null; revoked_ts: string | null }[] {
    return this.db.select({
      provider: schema.identity.provider, external_id: schema.identity.external_id, person_id: schema.identity.person_id,
      claimed_ts: schema.identity.claimed_ts, revoked_ts: schema.identity.revoked_ts,
    })
      .from(schema.identity)
      .orderBy(schema.identity.provider, schema.identity.external_id)
      .all();
  }

  persons(): { id: string; display: string | null; role: string }[] {
    return this.db.select({ id: schema.person.id, display: schema.person.display, role: schema.person.role })
      .from(schema.person)
      .orderBy(schema.person.id)
      .all();
  }

  ensurePerson(id: string, display?: string, role = "user"): { ok: boolean; error?: string; existed?: boolean } {
    if (!Engine.PERSON_ID_RE.test(id)) return { ok: false, error: `person id 不合白名单(小写字母开头,[a-z0-9._-],≤32):${id}` };
    if (!Engine.PERSON_ROLES.includes(role as (typeof Engine.PERSON_ROLES)[number])) return { ok: false, error: `角色不在词表内(${Engine.PERSON_ROLES.join("|")}):${role}` };
    const existed = this.db.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, id)).get() !== undefined;
    this.db.insert(schema.person).values({ id, display: display ?? id, role, created_ts: now() }).onConflictDoNothing().run();
    // 已存在也算成功(幂等),但要把「没新建」说出去:静默 ok 会让调用方以为档案是这次建的。
    return { ok: true, ...(existed ? { existed: true } : {}) };
  }

  /**
   * 改角色:`person.role` 的唯一写口。
   * 只答「改没改成」+ 改前的档位;吊销该成员名下票面是调用方的事(core 不读 principals.json,
   * 也不该知道票面长什么样)——但降级必须紧接着吊票,否则「角色降了、票还是 admin」的窗口就留在这儿。
   */
  setPersonRole(id: string, role: string, by = "local"): { ok: boolean; error?: string; from?: string } {
    if (!Engine.PERSON_ROLES.includes(role as (typeof Engine.PERSON_ROLES)[number])) {
      return { ok: false, error: `角色不在词表内(${Engine.PERSON_ROLES.join("|")}):${role}` };
    }
    const row = this.db.select({ role: schema.person.role }).from(schema.person).where(eq(schema.person.id, id)).get();
    if (!row) return { ok: false, error: `没有这个成员:${id}` };
    if (row.role === role) return { ok: true, from: row.role };
    this.db.update(schema.person).set({ role }).where(eq(schema.person.id, id)).run();
    // 审计要答得出「谁降的、什么时候」:by = 发起方身份,离线直写时才是 local。
    this.emit("person.role_changed", `person:${id}`, { from: row.role, to: role, by });
    return { ok: true, from: row.role };
  }

  /** 认领码:一次性、10 分钟;重发即废旧码——同一身份同时至多一个有效码。8 hex=32bit:10 分钟窗+单码在效,暴力余地有限;放宽有效期需同步加宽位数(issue#9 P3)。 */
  claimIssue(provider: string, externalId: string): { code: string; expiresTs: string } {
    this.db.delete(schema.claimCode)
      .where(and(eq(schema.claimCode.provider, provider), eq(schema.claimCode.external_id, externalId), isNull(schema.claimCode.used_ts)))
      .run();
    const code = randomBytes(4).toString("hex").toUpperCase();
    const expiresTs = new Date(Date.now() + 10 * 60_000).toISOString();
    this.db.insert(schema.claimCode)
      .values({ code, provider, external_id: externalId, created_ts: now(), expires_ts: expiresTs })
      .run();
    this.emit("identity.claim_issued", `identity:${provider}:${externalId}`, { expires: expiresTs });
    return { code, expiresTs };
  }

  /** 绑码:验码(未用过+未过期)→ person 自动建立 → 绑定 + `identity.claim` 留痕。
   *  P0-3 所有权闸:已验证调用者只许绑本人(caller===personId);admin/legacy 例外——不符 403 留痕,不静默。 */
  claimBind(code: string, personId: string, opts: { caller?: string; admin?: boolean } = {}): { ok: boolean; error?: string; forbidden?: boolean } {
    if (!Engine.PERSON_ID_RE.test(personId)) return { ok: false, error: `person id 不合白名单:${personId}` };
    if (opts.caller !== undefined && opts.admin !== true && opts.caller !== personId) {
      this.emit("identity.bind_forbidden", `person:${personId}`, { caller: opts.caller, person: personId });
      return { ok: false, forbidden: true, error: "只许认领本人身份(person 与已验证票面不符)" };
    }
    const row = this.db.select({ provider: schema.claimCode.provider, external_id: schema.claimCode.external_id, expires_ts: schema.claimCode.expires_ts, used_ts: schema.claimCode.used_ts })
      .from(schema.claimCode)
      .where(eq(schema.claimCode.code, code.trim().toUpperCase()))
      .get();
    if (!row) return { ok: false, error: "认领码不存在" };
    if (row.provider.startsWith("login:")) return { ok: false, error: "登录票不是认领码(login:* 仅兑 cookie)" };
    if (row.used_ts) return { ok: false, error: "认领码已使用(一次性)" };
    if (row.expires_ts < now()) return { ok: false, error: "认领码已过期,请重新生成" };
    this.tx(() => {
      this.db.insert(schema.person).values({ id: personId, display: personId, role: "user", created_ts: now() }).onConflictDoNothing().run();
      this.db.insert(schema.identity).values({ provider: row.provider, external_id: row.external_id }).onConflictDoNothing().run();
      this.db.update(schema.identity)
        .set({ person_id: personId, claimed_ts: now(), revoked_ts: null })
        .where(and(eq(schema.identity.provider, row.provider), eq(schema.identity.external_id, row.external_id)))
        .run();
      this.db.update(schema.claimCode).set({ used_ts: now() }).where(eq(schema.claimCode.code, code.trim().toUpperCase())).run();
    });
    this.emit("identity.claim", `identity:${row.provider}:${row.external_id}`, { person: personId });
    return { ok: true };
  }

  /**
   * issue#112 一次性登录票(魔法链接/配对码同机制):复用 claim_code 形(一次性+短命+重发废旧),
   * provider 前缀 `login:` 与认领码互斥;票面本体永不入事件/日志(不落明文,secret-redaction 同口径)。
   * magic=长随机(默认 2 分钟);pair=6 位短码(默认 5 分钟;单码在效+一次性,暴力余地有限,放宽需加位数)。
   */
  loginTicketIssue(kind: "magic" | "pair", user: string, scope: string, opts: { ttlSeconds?: number } = {}): { code: string; expiresTs: string } {
    const provider = `login:${kind}`;
    const externalId = `${scope}:${user}`;
    this.db.delete(schema.claimCode)
      .where(and(eq(schema.claimCode.provider, provider), eq(schema.claimCode.external_id, externalId), isNull(schema.claimCode.used_ts)))
      .run();
    const expiresTs = new Date(Date.now() + (opts.ttlSeconds ?? (kind === "pair" ? 300 : 120)) * 1000).toISOString();
    for (let i = 0; ; i++) {
      const code = kind === "pair"
        ? String(100_000 + randomBytes(4).readUInt32BE(0) % 900_000)
        : randomBytes(12).toString("hex").toUpperCase();
      try {
        this.db.insert(schema.claimCode)
          .values({ code, provider, external_id: externalId, created_ts: now(), expires_ts: expiresTs })
          .run();
        this.emit("token.login_issued", `login:${kind}`, { user, scope, expires: expiresTs });
        return { code, expiresTs };
      } catch (e) {
        if (i >= 4) throw e; // 6 位码撞主键:重发 5 次仍撞=异常,响亮失败不静默
      }
    }
  }

  /** 兑换:验票(登录票+未用+未过期)→ 烧票;伪造/重用/过期一律拒(fail-closed),失败留痕 token.login_rejected(零票面明文)。 */
  loginTicketConsume(code: string): { ok: true; user: string; scope: string; kind: string } | { ok: false; error: string } {
    const key = code.trim().toUpperCase();
    const row = this.db.select({ provider: schema.claimCode.provider, external_id: schema.claimCode.external_id, expires_ts: schema.claimCode.expires_ts, used_ts: schema.claimCode.used_ts })
      .from(schema.claimCode)
      .where(eq(schema.claimCode.code, key))
      .get();
    const reject = (error: string): { ok: false; error: string } => {
      this.emit("token.login_rejected", "login:ticket", { reason: error });
      return { ok: false, error };
    };
    if (!row?.provider.startsWith("login:")) return reject("登录票不存在");
    if (row.used_ts) return reject("登录票已使用(一次性)");
    if (row.expires_ts < now()) return reject("登录票已过期");
    const sep = row.external_id.indexOf(":");
    const scope = row.external_id.slice(0, sep);
    const user = row.external_id.slice(sep + 1);
    this.db.update(schema.claimCode).set({ used_ts: now() }).where(eq(schema.claimCode.code, key)).run();
    this.emit("token.login_consumed", `login:${row.provider.slice("login:".length)}`, { user, scope });
    return { ok: true, user, scope, kind: row.provider.slice("login:".length) };
  }

  /** issue#107 决策留痕:漏斗全路径落 decision_log(可回放);冲突/降级发域事件(通知用户,不静默)。 */
  recordDecision(input: DecisionInput, result: DecisionResult): number {
    const subject = input.subject?.ticket
      ? `ticket:${input.subject.ticket}`
      : input.subject?.trigger
        ? `trigger:${input.subject.trigger}`
        : null;
    const r = this.db.insert(schema.decisionLog)
      .values({
        ts: now(),
        point: result.point,
        subject,
        input: JSON.stringify(input.state),
        mode: result.mode,
        decision: result.decision,
        confidence: result.confidence,
        funnel: JSON.stringify(result.funnel),
        conflict: result.conflict ? 1 : 0,
      })
      .run();
    const where = subject ?? `decision:${result.point}`;
    if (result.conflict) this.emit("decision.conflict", where, { point: result.point, funnel: result.funnel });
    if (result.degraded) {
      this.emit("decision.degraded", where, {
        point: result.point,
        missing: result.funnel.filter((s) => s.degraded !== undefined).map((s) => s.mode),
      });
    }
    return Number(r.lastInsertRowid);
  }

  /**
   * #318 dispatch.route 决策点(runDecision 的第 2 个生产调用方;第 1 个 = router/triage 的 trigger.filter)。
   * 名册有成员、缺选成员的口:这里把票面能力声明(need)接进 dispatch.route 的 rule 槽。
   * DEC-01:need 唯一真源 = `ticket.caps`,单向只读投影到 `executors.json` 名册(不合名册);
   * DEC-02:收件人 = 本票 `consumer`(issue#321 后委托方恒等于 consumer,见 TicketRow.delegation 注);无 ⇒ null ⇒ 留痕 recipient=none;
   * DEC-03:空 need ⇒ 落人工(硬拦),**不**回落 MIN_CAPS、不「匹配全部」。
   * 纪律:无执行体覆盖 ⇒ rule 不命中 ⇒ 级联穷尽落 waiting_human(不静默排队),全程 decision_log 可回放。
   * #318 只供决策点 + 留痕;接进实际派发流(execClaim/dispatch)是 #283 的落地面。
   */
  async routeDispatch(ticketId: string): Promise<{ decision: string; mode: DecisionMode; escalated: boolean; recipient: string | null; emptyNeed: boolean }> {
    const t = this.getTicket(ticketId);
    const need: string[] = t?.caps ? (JSON.parse(t.caps) as string[]) : [];
    const recipient = t?.consumer ?? null; // DEC-02:委托方在 consumer 列(#321 后委托方恒 = consumer)
    const input: DecisionInput = { point: "dispatch.route", state: { need, ticket: ticketId, recipient }, subject: { ticket: ticketId } };
    const result = await runDecision(input, {
      rules: (): RuleHit[] => {
        if (need.length === 0) return []; // DEC-03:空 need ⇒ 无 rule 命中 ⇒ 落人工(不回落 MIN_CAPS)
        const { defs, staleAfterS } = this.registry();
        const stale = this.staleIds(staleAfterS);
        const eligible = defs.filter((e) => e.enabled !== false && !stale.has(e.id) && Engine.ownerOk(e, t?.consumer ?? null));
        const covering = eligible.filter((e) => need.every((c) => e.caps.includes(c)));
        if (covering.length === 0) return []; // 无人覆盖 ⇒ 无 rule 命中 ⇒ 落人工(不静默排队)
        const pick = covering[0]!; // #318 确定性取首个覆盖者;#283 按优先级/并发/健康细化选面
        return [{ decision: `to:${pick.id}`, confidence: 1, note: `need ${need.join(",")} ⊆ ${pick.id}` }];
      },
    });
    this.recordDecision(input, result);
    // 落人工判据 = 决策结论 waiting_human(dispatch.route 的 fallback/冲突/不确定三路都归此;runDecision.escalated 只覆盖冲突/不确定两路,故不以它为准)。
    const fellToHuman = result.decision === "waiting_human";
    return { decision: result.decision, mode: result.mode, escalated: fellToHuman, recipient: fellToHuman ? recipient : null, emptyNeed: need.length === 0 };
  }

  /**
   * #346:routeDispatch 决策 → ProcessorRegistry.dispatch() 生产派发链。
   * 决策结论 `to:<id>` ⇒ 调 processors.dispatch(need, {text, ticket});select() 空 ⇒ fail-closed 不硬派;
   * compatWarn = 警告+照常尝试(不硬拦);派发后按既有规则回写 exec_health(dispatch 内部已做)+ decision_log(routeDispatch 已做)。
   * 未注入 processors ⇒ 只供决策点+留痕(#318 原状),不硬派。
   */
  async dispatchByRoute(ticketId: string): Promise<{ decision: string; dispatched: boolean; processor?: string; output?: string; error?: string; compatWarn?: string }> {
    const t = this.getTicket(ticketId);
    const need: string[] = t?.caps ? (JSON.parse(t.caps) as string[]) : [];
    const route = await this.routeDispatch(ticketId);
    if (route.emptyNeed || route.decision === "waiting_human") {
      return { decision: route.decision, dispatched: false };
    }
    // decision 形如 "to:<executor-id>"
    const execId = route.decision.startsWith("to:") ? route.decision.slice(3) : route.decision;
    if (!this.processors) {
      return { decision: route.decision, dispatched: false, error: "ProcessorRegistry 未注入(只供决策点+留痕)" };
    }
    const r = await this.processors.dispatch(need, { text: t?.brief ?? t?.title ?? "", ticket: ticketId });
    return { decision: route.decision, dispatched: true, ...(r.processor ? { processor: r.processor } : {}), ...(r.output !== undefined ? { output: r.output } : {}), ...(r.error !== undefined ? { error: r.error } : {}), ...(r.compatWarn !== undefined ? { compatWarn: r.compatWarn } : {}) };
  }

  /** issue#107 决策回放面:按点/主体查漏斗全路径+置信("规则没命中→0.72→派给它"可回放)。 */
  decisionLog(opts: { point?: string; subject?: string; limit?: number } = {}): DecisionLogRow[] {
    return this.db.select().from(schema.decisionLog)
      .where(and(
        opts.point ? eq(schema.decisionLog.point, opts.point) : undefined,
        opts.subject ? eq(schema.decisionLog.subject, opts.subject) : undefined,
      ))
      .orderBy(desc(schema.decisionLog.id))
      .limit(opts.limit ?? 50)
      .all();
  }

  /** issue#107 定期归档(archive 族):beforeTs 前的 decision_log 轮转进资产归档面(JSONL),库内只留活跃窗口。 */
  archiveDecisionLog(store: AssetStore, beforeTs: string): number {
    const rows = this.db.select().from(schema.decisionLog)
      .where(lte(schema.decisionLog.ts, beforeTs))
      .orderBy(schema.decisionLog.id)
      .all();
    if (rows.length === 0) return 0;
    const key = `archive/decision_log/${beforeTs.replace(/[:.]/g, "-")}.jsonl`;
    store.put(key, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { contentType: "application/x-ndjson" });
    this.db.delete(schema.decisionLog).where(lte(schema.decisionLog.ts, beforeTs)).run();
    this.emit("decision.archived", `archive:${key}`, { rows: rows.length, before: beforeTs });
    return rows.length;
  }

  /** issue#107 归档面回查:轮转后的 decision_log 仍在归档面可查。 */
  readDecisionArchive(store: AssetStore, prefix = "archive/decision_log/"): DecisionLogRow[] {
    const rows: DecisionLogRow[] = [];
    for (const meta of store.list(prefix)) {
      const got = store.get(meta.key);
      if (!got) continue;
      for (const line of got.data.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const row: DecisionLogRow = JSON.parse(line);
        rows.push(row);
      }
    }
    return rows;
  }

  /**
   * issue#236 决策回放(只读):库内 decision_log 窗口 ∪ JSONL 归档(archive/decision_log/),按 point/subject 过滤 +
   * `since` 时间下限,ts 降序,`limit` 上限 200(缺省 200;超了 clamp 不抛——面板 5 秒轮询,全表扫读面必须带份数上限)。
   * 归档读取整体包在 try/catch 里:坏档行(JSON.parse 抛)= 归档当空集,回放面不被一行坏档拖死(与 readDecisionArchive 的直读口径互补)。
   * 归档行与库内行按 id 去重(轮转后库内行已删,正常无重叠;重叠时保库内行)。
   */
  decisionReplay(opts: { point?: string; subject?: string; since?: string; limit?: number } = {}): DecisionLogRow[] {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 200) || 1, 1), 200);
    const rows = this.decisionLog({
      limit: 200,
      ...(opts.point !== undefined ? { point: opts.point } : {}),
      ...(opts.subject !== undefined ? { subject: opts.subject } : {}),
    });
    let archived: DecisionLogRow[] = [];
    try {
      const store = this.assets ?? new LocalAssetStore(join(this.stateDir, "assets"));
      for (const r of this.readDecisionArchive(store)) {
        if (opts.point !== undefined && r.point !== opts.point) continue;
        if (opts.subject !== undefined && r.subject !== opts.subject) continue;
        archived.push(r);
      }
    } catch {
      archived = []; // 无归档面/坏档行=空集:回放面不因单行坏档整体失效
    }
    const seen = new Set(rows.map((r) => r.id));
    const merged = [...rows, ...archived.filter((r) => !seen.has(r.id))];
    const since = opts.since;
    const window = since !== undefined ? merged.filter((r) => r.ts >= since) : merged;
    return window.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)).slice(0, limit);
  }

  /** issue#112 受邀邀请面:在效未用的 panel 认领码(owner 面板列表;login:* 登录票不在此列)。 */
  inviteList(): { code: string; external_id: string; expires_ts: string }[] {
    return this.db.select({ code: schema.claimCode.code, external_id: schema.claimCode.external_id, expires_ts: schema.claimCode.expires_ts })
      .from(schema.claimCode)
      .where(and(eq(schema.claimCode.provider, "panel"), isNull(schema.claimCode.used_ts), gt(schema.claimCode.expires_ts, now())))
      .all();
  }

  /** 解绑:置 revoked_ts 不删行(审计可溯),事件留痕。 */
  revokeIdentity(provider: string, externalId: string): { ok: boolean; error?: string } {
    const r = this.db.update(schema.identity)
      .set({ person_id: null, revoked_ts: now() })
      .where(and(eq(schema.identity.provider, provider), eq(schema.identity.external_id, externalId), isNotNull(schema.identity.person_id)))
      .run();
    if (Number(r.changes) === 0) return { ok: false, error: "该身份本就未绑定" };
    this.emit("identity.revoke", `identity:${provider}:${externalId}`, {});
    return { ok: true };
  }

  /**
   * OAuth sub → Principal 身份(auto-project 仅在调用方明确允许时发生)。
   * 命中映射 → person(角色 admin→admin 否则 chat);未命中且允许自动建 → `oid-<sha1前8>` sanitize 建 person;
   * 都不满足 → null(由闸回落为 `oauth:<sub>` 降权身份,不拒绝对话但无委托人)。
   */
  oauthPerson(sub: string, autoProject: boolean): { user: string; scope: "chat" | "admin" } | null {
    const mapped = this.resolvePerson("oauth", sub);
    if (mapped) {
      const p = this.db.select({ role: schema.person.role }).from(schema.person).where(eq(schema.person.id, mapped)).get();
      return { user: mapped, scope: p?.role === "admin" ? "admin" : "chat" };
    }
    if (!autoProject) return null;
    const slug = sub.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 24);
    const pid = (`oid-${slug}-${createHash("sha1").update(sub).digest("hex").slice(0, 8)}`).slice(0, 32);
    this.db.insert(schema.person).values({ id: pid, display: sub, role: "user", created_ts: now() }).onConflictDoNothing().run();
    this.db.insert(schema.identity)
      .values({ provider: "oauth", external_id: sub, person_id: pid, claimed_ts: now(), note: "oauth auto-project" })
      .onConflictDoNothing()
      .run();
    this.emit("identity.auto", "identity:oauth:" + sub, { person: pid });
    return { user: pid, scope: "chat" };
  }

  /** 成员角色真源:`person.role` 只有 admin/user 两值,非 admin 一律按 chat 档。 */
  personRole(personId: string): string | null {
    return this.db.select({ role: schema.person.role }).from(schema.person).where(eq(schema.person.id, personId)).get()?.role ?? null;
  }

  /**
   * 这个外部身份**被吊销过**吗(有 `revoked_ts` 行 = 曾绑定后又解绑)。
   *
   * 认人有两条路径(`claim_map` 白名单 / identity 绑定),两条必须认同一份吊销账:只让绑定那条认,
   * 「吊销」就只关掉了一半的门 ⇒ 换个入口照样登进来,吊销 = 暂停。
   */
  identityRevoked(provider: string, externalId: string): boolean {
    return this.db.select({ id: schema.identity.person_id }).from(schema.identity)
      .where(and(eq(schema.identity.provider, provider), eq(schema.identity.external_id, externalId), isNotNull(schema.identity.revoked_ts)))
      .get() !== undefined;
  }

  /**
   * issue#258:OIDC 登录侧的 external_id → person。**按 issuer 分键**
   * (provider = `oidc:<issuer>`):同一个 `sub` 在两个 IdP 下就是两个身份,
   * 退化成只按 `sub` 查会让「换一个 IdP」等于「换一个人」。
   *
   * 三种结果:已绑定 → 该 person(角色定档);已吊销 → null(**不自动复活**,否则吊销等于暂停);
   * 没绑过 → `autoCreate` 开着才建人(缺省关,认人走 `cospi identity bind`)。
   */
  oidcPerson(issuer: string, externalId: string, autoCreate: boolean): { user: string; scope: "chat" | "admin" } | null {
    const provider = `oidc:${issuer}`;
    const mapped = this.resolvePerson(provider, externalId);
    if (mapped) return { user: mapped, scope: this.personRole(mapped) === "admin" ? "admin" : "chat" };
    if (!autoCreate) return null;
    if (this.identityRevoked(provider, externalId)) return null;
    const slug = externalId.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 16);
    const pid = (`oidc-${slug}-${createHash("sha1").update(`${provider}:${externalId}`).digest("hex").slice(0, 8)}`).slice(0, 32);
    this.db.insert(schema.person).values({ id: pid, display: externalId, role: "user", created_ts: now() }).onConflictDoNothing().run();
    this.db.insert(schema.identity)
      .values({ provider, external_id: externalId, person_id: pid, claimed_ts: now(), note: "oidc auto-create" })
      .onConflictDoNothing()
      .run();
    this.emit("identity.auto", `identity:${provider}:${externalId}`, { person: pid });
    return { user: pid, scope: "chat" };
  }

  // ------- read views -------
  listTickets(stage?: string, forConsumer?: string | null): TicketRow[] {
    // 过滤下推(低危#10):WHERE consumer 进 SQL——否则非全量主体在别人票挤满 LIMIT 100 时看不到自己的。
    // #348②:DEC-33 票面主体改名后 user/person 列已退场,收窄为只按 `consumer`(为谁做)过滤。
    // 这是**刻意收窄**不是等价改写:「发送方是 A、为谁做是 B」的票在 A 的非管理面清单里消失(OPEN-2 已拍)。
    return this.db.select().from(schema.ticket)
      .where(and(
        stage ? eq(schema.ticket.stage, stage) : undefined,
        forConsumer ? eq(schema.ticket.consumer, forConsumer) : undefined,
      ))
      .orderBy(desc(schema.ticket.created_ts))
      .limit(100)
      .all() as TicketRow[];
  }

  ticketShow(ticketId: string): { ticket: TicketRow | undefined; assignments: AssignmentRow[]; timeline: { stage: Stage; ts: string; note: string | null }[]; usage: { calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }; by_basis: { basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }[] } {
    const ticket = this.getTicket(ticketId);
    const assignments = this.db.select().from(schema.assignment)
      .where(eq(schema.assignment.ticket_id, ticketId))
      .orderBy(schema.assignment.created_ts)
      .all();
    const timeline = this.db.select({ stage: schema.stageHistory.stage, ts: schema.stageHistory.ts, note: schema.stageHistory.note })
      .from(schema.stageHistory)
      .where(eq(schema.stageHistory.ticket_id, ticketId))
      .orderBy(schema.stageHistory.ts, schema.stageHistory.id)
      .all() as { stage: Stage; ts: string; note: string | null }[];
    const usage = this.db.select({
      calls: sql<number>`COUNT(*)`,
      tokens_in: sql<number>`COALESCE(SUM(tokens_in),0)`,
      tokens_out: sql<number>`COALESCE(SUM(tokens_out),0)`,
      cache_read: sql<number>`COALESCE(SUM(cache_read),0)`,
      cost: sql<number>`COALESCE(SUM(cost),0)`,
    })
      .from(schema.usageLedger)
      .where(eq(schema.usageLedger.ticket, ticketId))
      .get() ?? { calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cost: 0 };
    // 两本账分列(§32.4):汇总不得跨 basis 混算,unreported 呈现为缺列。
    const byBasis = this.db.select({
      basis: sql<string>`COALESCE(basis,'settled')`,
      calls: sql<number>`COUNT(*)`,
      tokens_in: sql<number>`COALESCE(SUM(tokens_in),0)`,
      tokens_out: sql<number>`COALESCE(SUM(tokens_out),0)`,
      cache_read: sql<number>`COALESCE(SUM(cache_read),0)`,
      cost: sql<number>`COALESCE(SUM(cost),0)`,
    })
      .from(schema.usageLedger)
      .where(eq(schema.usageLedger.ticket, ticketId))
      .groupBy(sql`1`)
      .orderBy(sql`1`)
      .all();
    return { ticket, assignments, timeline, usage, by_basis: byBasis };
  }

  // ------- env KV(运行环境变量:值只能设不能读,列表只给残影;issue#101 声明/scope/过期) -------
  /** issue#101 老库增量补列状态:只读连接补不了列(migrate 也只在写面跑),缺列时读面按无过期走,写面一开即补。 */
  private envExpiryCol: boolean | undefined;

  /** 建表/补列;返回 expires_ts 列是否可用(读面据此裁剪查询,不炸老库只读体检)。 */
  private ensureEnvKv(): boolean {
    this.db.$client.exec("CREATE TABLE IF NOT EXISTS env_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL, expires_ts TEXT)"); // ⚠ 不可移植点
    if (this.envExpiryCol !== undefined) return this.envExpiryCol;
    try {
      this.db.$client.exec("ALTER TABLE env_kv ADD COLUMN expires_ts TEXT"); // 增量补列(老库无迁移链)
      this.envExpiryCol = true;
    } catch {
      // 列已存在,或只读连接补不了列——pragma 判真伪(老库只读=无过期数据,按不过期读)。
      try {
        const cols = this.db.select({ name: sql<string>`name` }).from(sql`pragma_table_info('env_kv')`).all();
        this.envExpiryCol = cols.some((c) => c.name === "expires_ts");
      } catch {
        this.envExpiryCol = false;
      }
    }
    return this.envExpiryCol;
  }

  /**
   * 设置运行环境变量:落库 + 全局键即时进 process.env;`<插件名>:<KEY>` 形 scope 键不进公共环境
   * (插件经 api.env 读自己 scope,跨插件读不到)。设置动作入域事件 `env.set`(操作者+键名,不含值)。
   */
  envSet(key: string, value: string, opts: { operator?: string; expires?: string; secret?: boolean } = {}): { ok: true; hint: string } {
    this.ensureEnvKv();
    const expires = opts.expires ?? null;
    this.db.insert(schema.envKv)
      .values({ key, value, updated_ts: now(), expires_ts: expires })
      .onConflictDoUpdate({ target: schema.envKv.key, set: { value: sql`excluded.value`, updated_ts: sql`excluded.updated_ts`, expires_ts: sql`excluded.expires_ts` } })
      .run();
    if (!key.includes(":")) process.env[key] = value;
    this.refreshVault(); // 轮换即换名单:旧值留在名单里(仍可能出现在迟到输出里),新值同时受保
    this.emit("env.set", `env:${key}`, { key, operator: opts.operator ?? "local", expires_ts: expires });
    return { ok: true, hint: opts.secret ? SECRET_ENV_HINT : envHint(value) };
  }

  /** 列表只回残影(尾 4 位+长度)——值只能设不能读,任何出口都不得回明文。 */
  envList(): { key: string; hint: string; updated_ts: string }[] {
    return this.envRows().map((r) => ({ key: r.key, hint: r.hint, updated_ts: r.updated_ts }));
  }

  /** 全量行(仍只给残影,附过期状态;值绝不回显)——面板/CLI/inspect 聚合面用。 */
  envRows(): { key: string; hint: string; updated_ts: string; expires_ts: string | null; expired: boolean }[] {
    const expiry = this.envExpiryMap();
    const rows = this.db.select({ key: schema.envKv.key, value: schema.envKv.value, updated_ts: schema.envKv.updated_ts })
      .from(schema.envKv)
      .orderBy(schema.envKv.key)
      .all();
    return rows.map((r) => {
      const expires = expiry.get(r.key) ?? null;
      return { key: r.key, hint: envHint(r.value), updated_ts: r.updated_ts, expires_ts: expires, expired: envExpired(expires) };
    });
  }

  /** 过期时刻表(键 → ISO;老库/只读缺列=空表,即全部不过期)。 */
  private envExpiryMap(): Map<string, string | null> {
    if (!this.ensureEnvKv()) return new Map();
    return new Map(this.db.select({ key: schema.envKv.key, expires_ts: schema.envKv.expires_ts }).from(schema.envKv).all().map((r) => [r.key, r.expires_ts]));
  }

  /**
   * 某个命名空间「能拿到的环境变量」= 全局键(无前缀)+ 该空间自己 scope 的键(`<插件名>:<KEY>`)。
   * `space` 传插件名 ⇒ 给该插件用;传 `""` ⇒ 无命名空间面(场景 env 清单 / 技能声明 / MCP 代理 header)。
   * 引用合法性由 resolver 统一面判 ⇒ 这条只解析;解析不到键 ⇒ 空数组 ⇒ 不给值(fail-closed)。
   */
  /** 一批 env 需求在该空间对应哪些可查键(清单聚合 + 缺项判定同一判据)。 */
  envDeclsOf(space: string, needs: readonly (PluginEnvDecl | string)[]): EnvScopeKey[] {
    return envDeclsOf(space, needs);
  }

  /** 该引用/键名在该空间的当前值(未过期才算有);读不到 ⇒ undefined。值只在面内流转,绝不回显给清单/日志。 */
  envGet(space: string, ref: string, decls?: readonly (PluginEnvDecl | string)[]): string | undefined {
    return envGet(space, ref, this.envRows(), decls);
  }

  /**
   * 单键直取(不经引用解析):未过期才给值,缺失/过期=undefined——过期即失效,读取视同缺失(issue#101)。
   * 要按「某个空间能拿到哪些环境变量」判定,用 envDeclsOf/envGet;这条只认写死的键名。
   */
  envValue(key: string): string | undefined {
    const r = this.db.select({ value: schema.envKv.value }).from(schema.envKv).where(eq(schema.envKv.key, key)).get();
    if (!r) return undefined;
    if (this.ensureEnvKv()) {
      const x = this.db.select({ expires_ts: schema.envKv.expires_ts }).from(schema.envKv).where(eq(schema.envKv.key, key)).get();
      if (envExpired(x?.expires_ts)) return undefined;
    }
    return r.value;
  }

  envDelete(key: string): boolean {
    this.ensureEnvKv();
    delete process.env[key];
    this.refreshVault();
    return this.db.delete(schema.envKv).where(eq(schema.envKv.key, key)).run().changes > 0;
  }

  /** 启动注入:库内未过期全局变量进 process.env(store 权威);scope 键(`:` 形)与过期键一律跳过。 */
  envApply(): number {
    const expiry = this.envExpiryMap();
    const rows = this.db.select({ key: schema.envKv.key, value: schema.envKv.value }).from(schema.envKv).all();
    let n = 0;
    for (const r of rows) {
      if (r.key.includes(":") || envExpired(expiry.get(r.key))) continue;
      process.env[r.key] = r.value;
      n++;
    }
    this.refreshVault();
    return n;
  }

  /**
   * issue#101 过期巡检:到期前 24h 发域事件 `env.expiring`(可接渠道推送);已过期键从 process.env
   * 摘除(绝不带过期凭据干活)。去重=domain_events 即状态(同 (key, expires_ts) 至多一条),返回新发条数。
   */
  sweepEnvExpiry(): number {
    if (!this.ensureEnvKv()) return 0; // 老库只读缺列=无过期数据可巡
    const rows = this.db.select({ key: schema.envKv.key, value: schema.envKv.value, expires_ts: schema.envKv.expires_ts })
      .from(schema.envKv).all() as { key: string; value: string; expires_ts: string | null }[];
    let emitted = 0;
    for (const r of rows) {
      if (!r.expires_ts) continue;
      const at = Date.parse(r.expires_ts);
      if (Number.isNaN(at)) continue;
      if (envExpired(r.expires_ts)) {
        if (!r.key.includes(":") && process.env[r.key] === r.value) delete process.env[r.key];
        continue;
      }
      if (at - Date.now() > ENV_EXPIRING_LEAD_MS) continue;
      const seen = this.db.select({ data: schema.domainEvents.data }).from(schema.domainEvents)
        .where(and(eq(schema.domainEvents.type, "env.expiring"), eq(schema.domainEvents.subject, `env:${r.key}`)))
        .all() as { data: string | null }[];
      const dup = seen.some((e) => {
        try {
          const d = JSON.parse(e.data ?? "{}") as { expires_ts?: unknown }; // 域事件 data 自有形状(与 emit 写入面对应),只读一个字段
          return d.expires_ts === r.expires_ts;
        } catch {
          return false;
        }
      });
      if (dup) continue;
      this.emit("env.expiring", `env:${r.key}`, { key: r.key, expires_ts: r.expires_ts });
      emitted++;
    }
    return emitted;
  }

  usageSummary(identity?: string): { identity: string; consumer: string; purpose: string; model_class: string | null; transport: string; basis: string; calls: number; tokens_in: number; tokens_out: number; cost: number }[] {
    return this.db.select({
      identity: sql<string>`COALESCE(identity,'(none)')`,
      consumer: sql<string>`COALESCE(consumer,'(none)')`,
      purpose: sql<string>`COALESCE(purpose,'(none)')`,
      model_class: schema.usageLedger.model_class,
      transport: schema.usageLedger.transport,
      basis: sql<string>`COALESCE(basis,'settled')`,
      calls: sql<number>`COUNT(*)`,
      tokens_in: sql<number>`COALESCE(SUM(tokens_in),0)`,
      tokens_out: sql<number>`COALESCE(SUM(tokens_out),0)`,
      cost: sql<number>`COALESCE(SUM(cost),0)`,
    })
      .from(schema.usageLedger)
      .where(identity ? eq(schema.usageLedger.identity, identity) : undefined)
      .groupBy(sql`1,2,3,4,5,6`)
      .orderBy(sql`COALESCE(SUM(cost),0) DESC`)
      .all() as { identity: string; consumer: string; purpose: string; model_class: string | null; transport: string; basis: string; calls: number; tokens_in: number; tokens_out: number; cost: number }[];
  }

  /** Stage-to-stage durations per ticket (ms) from stage_history. */
  stageDurations(): { ticket_id: string; stage: Stage; ms: number | null }[] {
    const rows = this.db
      .select({ ticket_id: schema.stageHistory.ticket_id, stage: schema.stageHistory.stage, ts: schema.stageHistory.ts })
      .from(schema.stageHistory)
      .orderBy(schema.stageHistory.ticket_id, schema.stageHistory.ts, schema.stageHistory.id)
      .all() as { ticket_id: string; stage: Stage; ts: string }[];
    const out: { ticket_id: string; stage: Stage; ms: number | null }[] = [];
    const last = new Map<string, number>();
    for (const r of rows) {
      const t = Date.parse(r.ts);
      const prev = last.get(r.ticket_id);
      out.push({ ticket_id: r.ticket_id, stage: r.stage, ms: prev === undefined ? null : t - prev });
      last.set(r.ticket_id, t);
    }
    return out;
  }

  /** Per-identity daily cost trend since an ISO instant (budget history chart). issue#321:账行主体=identity(票面身份段),user 列已退场。 */
  budgetTrend(sinceIso: string): { user: string; day: string; cost: number; calls: number }[] {
    return this.db
      .select({
        user: sql<string>`COALESCE(identity,'(none)')`,
        day: sql<string>`substr(ts,1,10)`,
        cost: sql<number>`COALESCE(SUM(cost),0)`,
        calls: sql<number>`COUNT(*)`,
      })
      .from(schema.usageLedger)
      .where(gte(schema.usageLedger.ts, sinceIso))
      .groupBy(sql`1,2`)
      .orderBy(sql`substr(ts,1,10)`, sql`COALESCE(SUM(cost),0) DESC`)
      .all();
  }

  /**
   * M10 审计包:一票的全记录原始行(票/派遣/时间线/账/域事件),可整体导出 JSON。
   * 事件按 subject 收口:ticket:<id>、其全部 assignment、来源 trigger。
   */
  auditBundle(ticketId: string): {
    exported_ts: string;
    ticket: TicketRow | undefined;
    assignments: AssignmentRow[];
    timeline: { stage: Stage; ts: string; note: string | null }[];
    ledger: Record<string, unknown>[];
    events: { ts: string; type: string; subject: string; data: string | null }[];
    /** issue#130 输出降级证据面:type LIKE 'output.%'(subject=ticket:<id>/assignment:<id>/挂该票的 actionRef),500 条上限。 */
    output_events: { ts: string; type: string; subject: string; data: string | null }[];
    /** issue#131 回执链证据面:该票(及下属派遣)的 action_ref 名下 action.confirm/action.error/action.expired,500 条上限。 */
    action_events: { ts: string; type: string; subject: string; data: string | null }[];
    /** issue#236 逐工具轨迹(只读聚合,跨派遣):Record<assignmentId, {seq,tool,ok,duration_ms,ts}[]>,ts 升序,每派遣 ≤1024 条。 */
    tool_history: Record<string, { seq: number; tool: string; ok: boolean; duration_ms: number | null; ts: string }[]>;
    /** issue#236 投递账①:该票 report_artifact 关联行(report↔artifact↔deliver 三边),500 条上限(events 同口径)。 */
    artifact_links: Record<string, unknown>[];
    /** issue#236 投递账②:该票 im_notify 出站回执(渠道侧懒建,表未建=空集),500 条上限。 */
    im_notify: Record<string, unknown>[];
    /** issue#236 投递账③:该票 effects 队列行(payload 的 ticketId/assignmentId 属本票,或 once_key=`deliver:<ticket>:<assignment>` 两段键),500 条上限。 */
    effects: Record<string, unknown>[];
  } {
    const ticket = this.getTicket(ticketId);
    const assignments = this.db.select().from(schema.assignment)
      .where(eq(schema.assignment.ticket_id, ticketId))
      .orderBy(schema.assignment.created_ts)
      .all() as AssignmentRow[];
    const timeline = this.db.select({ stage: schema.stageHistory.stage, ts: schema.stageHistory.ts, note: schema.stageHistory.note })
      .from(schema.stageHistory)
      .where(eq(schema.stageHistory.ticket_id, ticketId))
      .orderBy(schema.stageHistory.ts, schema.stageHistory.id)
      .all() as { stage: Stage; ts: string; note: string | null }[];
    const ledger = this.db.select().from(schema.usageLedger)
      .where(eq(schema.usageLedger.ticket, ticketId))
      .orderBy(schema.usageLedger.id)
      .all();
    const subjects = [`ticket:${ticketId}`, ...assignments.map((a) => `assignment:${a.id}`)];
    if (ticket?.origin_trigger) subjects.push(`trigger:${ticket.origin_trigger}`);
    // issue#131 回执链:本票由哪条动作回执派生(ticket.action_ref / assignment.action_ref)→ 那条引用的
    // action.confirm/action.error 事件一并收口进来,审计能顺着"票 → 回执"反查到"谁点的、点了几次"。
    const ticketRefs = new Set<string>();
    if (ticket?.action_ref) ticketRefs.add(ticket.action_ref);
    for (const a of assignments) if (a.action_ref) ticketRefs.add(a.action_ref);
    const events = this.db.select({ ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
      .from(schema.domainEvents)
      .where(inArray(schema.domainEvents.subject, subjects))
      .orderBy(schema.domainEvents.id)
      .all() as { ts: string; type: string; subject: string; data: string | null }[];
    // issue#130:降级输出事件专面(`output.%`)+ 挂该票的 actionRef(#131)名下事件,500 条上限(不整包兜底)。
    const refs = this.db.select({ action_ref: schema.execActionRef.action_ref }).from(schema.execActionRef)
      .where(eq(schema.execActionRef.issue_id, ticketId))
      .limit(500)
      .all();
    const outputSubjects = [...subjects, ...refs.map((r) => `actionRef:${r.action_ref}`)];
    const outputEvents = this.db.select({ ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
      .from(schema.domainEvents)
      .where(and(like(schema.domainEvents.type, "output.%"), inArray(schema.domainEvents.subject, outputSubjects)))
      .orderBy(schema.domainEvents.id)
      .limit(500)
      .all() as { ts: string; type: string; subject: string; data: string | null }[];
    // issue#131:回执链证据面(该票由哪条引用派生 → 那条引用名下的 action.* 事件;票/派遣两列任一命中)。
    const refSubjects = [...new Set([...refs.map((r) => r.action_ref), ...ticketRefs])].map((r) => `actionRef:${r}`);
    const actionEvents = refSubjects.length
      ? (this.db.select({ ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
        .from(schema.domainEvents)
        .where(and(like(schema.domainEvents.type, "action.%"), inArray(schema.domainEvents.subject, refSubjects)))
        .orderBy(schema.domainEvents.id)
        .limit(500)
        .all() as { ts: string; type: string; subject: string; data: string | null }[])
      : [];
    // issue#236 投递账 + 工具轨迹(只读聚合,零新表):工具轨迹/产物关联/出站回执/队列行四类,全部带 500 条上限
    // (面板 5 秒轮询,每请求全表扫的读面必须带份数上限,与 events/output_events/action_events 的 500 条口径同口径)。
    const toolHistory = this.toolTrace(ticketId, {});
    let artifactLinks: Record<string, unknown>[] = [];
    let notifies: Record<string, unknown>[] = [];
    let effects: Record<string, unknown>[] = [];
    try {
      artifactLinks = this.db
        .select({ assignment_id: schema.reportArtifact.assignmentId, artifact_ref: schema.reportArtifact.artifactRef, target: schema.reportArtifact.target, ticket_id: schema.reportArtifact.ticketId, kind: schema.reportArtifact.kind, sha256: schema.reportArtifact.sha256, scope: schema.reportArtifact.scope, ts: schema.reportArtifact.ts })
        .from(schema.reportArtifact)
        .where(eq(schema.reportArtifact.ticketId, ticketId))
        .orderBy(schema.reportArtifact.ts, schema.reportArtifact.artifactRef, schema.reportArtifact.target)
        .limit(500)
        .all() as Record<string, unknown>[];
    } catch { /* 表未建(无产物关联) */ }
    try {
      notifies = this.db
        .select({ ticket_id: schema.imNotify.ticket_id, assignment_id: schema.imNotify.assignment_id, sent_ts: schema.imNotify.sent_ts, claim_ts: schema.imNotify.claim_ts })
        .from(schema.imNotify)
        .where(eq(schema.imNotify.ticket_id, ticketId))
        .orderBy(schema.imNotify.sent_ts, schema.imNotify.assignment_id)
        .limit(500)
        .all() as Record<string, unknown>[];
    } catch { /* 表未建(渠道侧懒建,本机无出站回执) */ }
    try {
      const deliverRefs = [sql`json_extract(payload,'$.ticketId') = ${ticketId}`, like(schema.effects.once_key, `deliver:${ticketId}:%`)];
      if (assignments.length > 0) deliverRefs.push(inArray(sql`json_extract(payload,'$.assignmentId')`, assignments.map((a) => a.id)));
      effects = this.db
        .select({ id: schema.effects.id, kind: schema.effects.kind, payload: schema.effects.payload, status: schema.effects.status, attempts: schema.effects.attempts, next_ts: schema.effects.next_ts, last_error: schema.effects.last_error, once_key: schema.effects.once_key, priority: schema.effects.priority })
        .from(schema.effects)
        .where(or(...deliverRefs))
        .orderBy(schema.effects.id)
        .limit(500)
        .all() as Record<string, unknown>[];
    } catch { /* 表未建(无队列行) */ }
    return { exported_ts: now(), ticket, assignments, timeline, ledger, events, output_events: outputEvents, action_events: actionEvents, tool_history: toolHistory, artifact_links: artifactLinks, im_notify: notifies, effects: effects };
  }
}
