import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Grants, LocalAssetStore, loadResources, categoryOf, envEntries, schema, sql, desc, isNotNull, lt, lte, eq, gte, or, and, gt, like, inArray, readArchive, resolveRuntime, isFlatName, visibleTo, visibleSubjects, triggerChannel, triggerUser, type AssignmentRow, type Engine, type EnvEntryView, type EnvDeclSource, type PluginEnvDecl, type Stage, type TicketRow, type ViewScope } from "@cospi/core";
// issue#117 管理面消费 DB 态名册(直取 core 登记面;发布态=跨包深路径会挂,必须走 @cospi/core 包名出口)。
import { processorRoster, type AgentCard } from "@cospi/core";
import { toEvent, type EventRow, type RawEventRow } from "./events.ts";

export interface StageStep {
  stage: Stage;
  ms: number | null;
}

export interface TicketUsage {
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

/** issue#87 B2 修(#31 分账语义):票面用量两本账分列不混算——settled=网关实测、reported_external=外部自报;
 *  未报(done 却零账行的派遣)显式计 UNKNOWN 不并 0;三态(未报/明确零/未执行)在卡片可辨,不再一律「0 调用 0 tok」。 */
export interface TicketUsageView {
  /** settled 本账(网关实测;预算执法只认这本) */
  settled: TicketUsage | null;
  /** reported_external 本账(外部执行体自报;未经对账,单列不并入 settled) */
  reported_external: TicketUsage | null;
  /** 未报账的已交付派遣数(UNKNOWN:done 却零账行,保守按每派遣 ≥1 call,绝不并 0) */
  unreported_calls: number;
  /** reported=有账行且有量;zero=明确零(账行已报 0);unreported=有派遣无账行(未报);none=未执行(无派遣无账) */
  state: "reported" | "zero" | "unreported" | "none";
}

export interface TicketView {
  id: string;
  stage: Stage;
  title: string;
  user: string;
  channel: string;
  alias: string;
  env_tier: string;
  exec_hint: string | null;
  created_ts: string;
  updated_ts: string;
  report_preview: string;
  report_length: number;
  total_ms: number | null;
  steps: StageStep[];
  usage: TicketUsageView;
  /** issue#104 Blocked 独立维度:看板「卡住」角标+筛选用;null=没卡住。 */
  blocked_reason: string | null;
}

export interface StageDurationRow {
  ticket_id: string;
  stage: Stage;
  ms: number | null;
}

export interface UsageGroup {
  identity: string;
  consumer: string;
  purpose: string;
  model_class: string | null;
  transport: string;
  basis: string;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

export interface TimelineEntry {
  stage: Stage;
  ts: string;
  note: string | null;
}

/** issue#94 报告渲染面:排障票取宿主证据校验后的 report_json(有证据结论/待验证假设分列),原文单列供独立复核。 */
export interface ReportFindingView {
  claim: string;
  status: string | null;
  evidence: { type: string; ref: string }[];
}

export interface ReportView {
  /** verified=排障票结构化;plain=普通票原文;unstructured=排障票但报告非结构化 JSON(显示未结构化+原文)。 */
  mode: "verified" | "plain" | "unstructured";
  findings: ReportFindingView[];
  pending: { claim: string; missing: string | null }[];
  /** 原文(校验前模型输出),恒为票面 report。 */
  raw: string;
}

/** Wire shape of one ticket's detail (`Engine.ticketShow`) as the panel renders it. */
export interface TicketDetail {
  ticket: TicketRow | null;
  assignments: AssignmentRow[];
  timeline: TimelineEntry[];
  usage: TicketUsageView;
  by_basis: { basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }[];
  /** issue#94:报告正文按校验后结果渲染,不得按原文把已降级结论显示为 confirmed。 */
  report_view: ReportView;
}

export interface PanelStats {
  tickets: number;
  active: number;
  done_today: number;
  failed: number;
  /** issue#93:全期失败数(焦点区「失败」灯用;failed=今日失败)。 */
  failed_total: number;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  /** settled 口径(对账确认或本地默认);reported_external 单列,不并账(§32.4)。 */
  cost: number;
  /** 外部执行体自报(reported_external)——未经对账,单列展示,不并入 cost。 */
  cost_external: number;
}

/** issue#15 资源面:悬空 grant(指向已删资源,调用拒绝,不静默)。 */
export interface DanglingGrant {
  subject: string;
  resource_id: string;
  level: string;
}

/** issue#49:已注册 pi 扩展的面板视图(来源/目标 alias/readOnlySafe/required/存在状态)。 */
export interface PiExtensionView {
  name: string;
  source: string;
  aliases: string[];
  readOnlySafe: boolean;
  required: boolean;
  enabled: boolean;
  present: boolean;
}

/** issue#97:资源目录行(资源 Tab 分类归组用;category 经 categoryOf 归一,声明面缺/词表外 = uncategorized 兜底)。 */
export interface ResourceEntry {
  id: string;
  type: string;
  category: string;
  /** issue#113 #4 人话面:title/description 来自 resource_catalog 声明;id 降为副文本。 */
  title: string | null;
  description: string | null;
}

/** issue#113 #7 当前登录人(名/票面 scope/身份来源);票面切换随取数随动。 */
export interface PanelMe {
  user: string;
  scope: string;
  source: string;
}

/** issue#113 #8 员工档案(soul.md/AGENTS.md,热读只读;null=文件不在)。 */
export interface PanelProfile {
  soul: string | null;
  agents: string | null;
}

/** issue#117 子 agent 管理面(herdr 三态投影行):生命周期态优先(paused/retired 照报),enabled 再分 working/stuck/idle。 */
export interface AgentRow {
  id: string;
  family: string;
  provides: string[];
  state: "enabled" | "paused" | "retired";
  /** issue#117 Agent Card(注册即声明;未声明不带)。 */
  card?: AgentCard;
  triage: "working" | "stuck" | "idle" | "paused" | "retired";
  /** 人话现状(如「2 活跃租约」/「失联 2h」/「空闲」)。 */
  detail: string;
  /** 活性(exec_health last_seen;双名取新;null=从未露面)。 */
  lastSeen: string | null;
  /** issue#117 归因口径:累计成本(usage_ledger 按 exec_leases 归到 executor)。 */
  spend: number;
  budgetCap: number | null;
  /** 累计成本占预算帽的比例(无帽=null)。 */
  budgetUse: number | null;
  stats: { tickets: number; cost: number; done: number; failed: number; successRate: number };
}

/** issue#15 资源面:catalog 覆盖状况,面板「资源」页消费。 */
export interface ResourceSummary {
  total: number;
  assigned: number;
  unassigned: string[];
  /** issue#97:catalog 资源目录行带分类(与三视图同一分类词表 @cospi/core categories)。 */
  resources: ResourceEntry[];
  dangling: DanglingGrant[];
  /** issue#49:pi 扩展声明面(手工/插件来源,派单物化与授权闸同一真源)。 */
  piExtensions: PiExtensionView[];
}

export interface PanelState {
  generated_ts: string;
  stats: PanelStats;
  tickets: TicketView[];
  stageDurations: StageDurationRow[];
  usageSummary: UsageGroup[];
  recentEvents: EventRow[];
  triggers: TriggerView[];
  budgets: BudgetRow[];
  budgetTrend: BudgetTrendRow[];
  resources: ResourceSummary;
  detail?: TicketDetail;
  /** issue#77 审批面(curate→review + 破坏性四档):admin 视角才有数据,普通 principal 缺席=UI 不渲染。 */
  approvals?: { pending: ApprovalRow[]; stuck: ApprovalRow[] };
  /** issue#81:对外宣告地址(gw.json public_url;分享/展示用,与 bind 分开)。 */
  public_url?: string;
  /** issue#113 #7 当前登录人(服务端按 principal 出)。 */
  me?: PanelMe;
  /** issue#113 #8 员工档案(buildState 热读 stateDir 根 soul.md/AGENTS.md)。 */
  profile?: PanelProfile;
  /** issue#117 子 agent 管理面(herdr 三态投影;全局管理面随 full 出,非 full 缺席=UI 不渲染)。 */
  agents?: AgentRow[];
  /** issue#124 身份清单(读面,full 主体才出):person 名册 + 已绑定 identity + 待认领。给 OIDC 接入与渠道对账用,写面恒在 CLI(`cospi identity`/`cospi token`)。 */
  persons?: { id: string; display: string | null; role: string }[];
  identities?: { provider: string; external_id: string; person_id: string | null; claimed_ts: string | null; revoked_ts: string | null }[];
  pendingIdentities?: { provider: string; external_id: string; note: string | null }[];
}

/** 审批行(curate 提审 / 落地卡壳可重试)。 */
export interface ApprovalRow {
  id: string;
  kind: string;
  person_id: string;
  path: string;
  status: string;
  created_ts: string;
}

/** M9: per-user daily budget water level (from principals.json). */
export interface BudgetRow {
  user: string;
  used: number;
  hard: number | null;
  soft: number | null;
}

/** M10: one cell of the 7-day per-user cost trend. */
export interface BudgetTrendRow {
  user: string;
  day: string;
  cost: number;
  calls: number;
}

/** One row of the M8 trigger queue (event → two-stage filter → Router). */
export interface TriggerView {
  id: string;
  ts: string;
  source: string;
  kind: string;
  status: string;
  verdict_by: string | null;
  verdict: string | null;
  ticket_id: string | null;
}

const REPORT_PREVIEW = 240;

/** issue#113 #8 员工档案热读(stateDir 根受管文档;缺文件=null,坏读不炸面板)。 */
function readStateDoc(stateDir: string, name: string): string | null {
  try {
    return readFileSync(join(stateDir, name), "utf8");
  } catch {
    return null;
  }
}

/** Local calendar day boundary (ms since epoch) for "today" counters. */
function startOfToday(): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** issue#94:报告渲染面取宿主证据校验后的 report_json(排障票);缺证据结论已被降级 pending,不按原文显示 confirmed。 */
export function reportView(t: { kind?: string | null; report: string | null; report_json: string | null }): ReportView {
  const raw = t.report ?? "";
  if (t.kind !== "triage") return { mode: "plain", findings: [], pending: [], raw };
  let obj: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(t.report_json ?? "");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
  } catch {
    obj = null;
  }
  if (!obj) return { mode: "unstructured", findings: [], pending: [], raw };
  const findings: ReportFindingView[] = (Array.isArray(obj.findings) ? (obj.findings as Record<string, unknown>[]) : []).map((f) => ({
    claim: String(f.claim ?? ""),
    status: typeof f.status === "string" ? f.status : null,
    evidence: (Array.isArray(f.evidence) ? (f.evidence as Record<string, unknown>[]) : [])
      .filter((e) => typeof e?.type === "string" && typeof e?.ref === "string")
      .map((e) => ({ type: String(e.type), ref: String(e.ref) })),
  }));
  const pending = (Array.isArray(obj.pending_hypotheses) ? (obj.pending_hypotheses as Record<string, unknown>[]) : []).map((p) => ({
    claim: String(p.claim ?? ""),
    missing: typeof p.missing === "string" ? p.missing : null,
  }));
  return { mode: "verified", findings, pending, raw };
}

/** issue#94:票卡预览同样取校验后结论(降级项显示为待验证),不回显原文的 confirmed。 */
function reportPreviewOf(t: { kind?: string | null; report: string | null; report_json: string | null }): string {
  const rv = reportView(t);
  const text =
    rv.mode === "verified"
      ? [...rv.findings.map((f) => `结论:${f.claim}`), ...rv.pending.map((p) => `待验证:${p.claim}`)].join("\n") || rv.raw
      : rv.raw;
  return text.length > REPORT_PREVIEW ? `${text.slice(0, REPORT_PREVIEW)}…` : text;
}

/** issue#95:台账 day 口径=本地自然日(与 dayCost/预算水位同一日界);ts 存 UTC ISO,按本地日历日归组。 */
function localDayOf(ts: string): string | null {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** /panel/drift 的线格式(契约 {ticket,diff,files};files 与 asset.drift 域事件清单同形)。 */
export interface DriftSnapshotView {
  ticket: string;
  diff: string;
  files: { path: string; status: string }[];
}

/** /panel/events?since= 游标页的线格式。 */
export interface EventsPage {
  events: EventRow[];
  /** 下一页游标(向更旧):已加载最早一条的 id;无更多时原样回带。 */
  nextSince: number;
  eof: boolean;
}

/** issue#84 查看器数据源:/panel/drift 全量 diff。
 *  ① 归档补丁(自校验单文件格式,readArchive 读回校验)= 全量真源;
 *  ② asset.drift 域事件给文件清单与摘要兜底(与 SSE 快照同源;截断/抑制语义在摘要文本里)。
 *  命中凭据面的漂移根本不落档(脱敏红线:归档/导出/转 MR 一律拒),事件摘要即抑制说明,原文无处可出。
 *  两者都没有 → null(调用方 404)。 */
export function driftSnapshot(engine: Engine, ticket: string): DriftSnapshotView | null {
  let files: { path: string; status: string }[] = [];
  let summary: string | null = null;
  const rows = engine.db
    .select({ data: schema.domainEvents.data })
    .from(schema.domainEvents)
    .where(eq(schema.domainEvents.type, "asset.drift"))
    .orderBy(desc(schema.domainEvents.id))
    .limit(500)
    .all() as unknown as { data: string | null }[];
  for (const r of rows) {
    if (r.data === null) continue;
    let d: { ticket?: string; files?: { path: string; status: string }[]; diff?: string };
    try {
      d = JSON.parse(r.data) as typeof d;
    } catch {
      continue;
    }
    if (d.ticket !== ticket) continue;
    if (files.length === 0 && Array.isArray(d.files)) files = d.files;
    if (summary === null && typeof d.diff === "string") summary = d.diff;
    if (files.length > 0 && summary !== null) break;
  }
  let diff = summary;
  if (isFlatName(ticket)) {
    const p = join(resolveRuntime(engine.stateDir).runtime, "archive", `${ticket}.archive`);
    try {
      diff = readArchive(readFileSync(p, "utf8")).diff;
    } catch {
      /* 归档缺失/坏档:退回事件摘要(可能截断,但绝不出伪造全文) */
    }
  }
  if (diff === null && files.length === 0) return null;
  return { ticket, diff: diff ?? "", files };
}

/** issue#84 事件表「加载更多」:/panel/events?since= 游标页。
 *  since = 已加载最早一条的 id(不含),自游标向更旧翻页(desc);缺省从最新起。
 *  非 full 主体与 buildState 同口径(§33.6):只留本人票的事件。 */
export function eventsPage(engine: Engine, since: number, limit: number, scope?: ViewScope): EventsPage {
  const subjects = visibleSubjects(scope);
  const rows = engine.db
    .select({ id: schema.domainEvents.id, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
    .from(schema.domainEvents)
    .where(lt(schema.domainEvents.id, since))
    .orderBy(desc(schema.domainEvents.id))
    .limit(limit)
    .all() as unknown as RawEventRow[];
  // 逐人下推 SQL 过滤(与 listTickets 的 LIMIT 100 同口径):先取全量再筛会让别人的票挤掉自己的。
  const listed = subjects === null ? null : new Set(subjects.flatMap((who) => engine.listTickets(undefined, who).map((t) => t.id)));
  const visible = listed === null
    ? rows
    : rows.filter((r) => r.subject !== null && r.subject.startsWith("ticket:") && listed.has(r.subject.slice(7)));
  const events = visible.map(toEvent);
  return { events, nextSince: events.length ? events[events.length - 1].id : since, eof: rows.length < limit };
}

// ---------- issue#84 §6 终态回溯:历史检索(库内票行 + GC 归档,只读聚合,不改引擎/GC) ----------

// ---------- issue#236 面板只读聚合面(全链 trace / 事件按 category 聚合;只读,不改任何判定/写入语义) ----------

/** 时间线一行摘要:长文本截断(明细别进 summary;与 admin trace 同口径)。 */
function snip(s: string, n = 160): string {
  return s.length <= n ? s : s.slice(0, n) + "…";
}

/** JSON 列读回:坏档原样回字符串,不当错误(与 admin trace 同口径)。 */
function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** 出口脱敏:回包字符串叶子逐个过 vault.redact(与 admin trace 的 scrubDeep 同口径)——凭据/派生形式不出进程。 */
function scrubDeep(engine: Engine, v: unknown): unknown {
  if (typeof v === "string") return engine.vault.redact(v).text;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(engine, x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(engine, x)]));
  return v;
}

/** /panel/trace 的链节点(与 /v1/admin/trace 同形制;assignment 节点多带 trace 数组)。 */
export interface TraceChainNode {
  kind: string;
  id: string;
  ts: string;
  summary: string;
  detail?: unknown;
  trace?: { seq: number; tool: string; ok: boolean; duration_ms: number | null; ts: string }[];
}

/**
 * issue#236 面板全链 trace(只读聚合,与 /v1/admin/trace 同源形状):一条时间线串起 Trigger→Ticket→Assignment(+trace)→Report(+ledger)→出站。
 * 每请求全表扫的读面必须带份数上限(面板 5 秒轮询):events/ledger/effects/im_notify 各 ≤500 条(与 auditBundle 的 500 条上限同口径),
 * 每派遣 trace ≤opts.trace 条(缺省 1024,经 Engine.toolTrace 收口);回包整体过 vault.redact 出口脱敏。
 */
export function traceChain(engine: Engine, ticketId: string, opts: { trace?: number } = {}): { ticket: TicketRow | undefined; chain: TraceChainNode[] } {
  const t = engine.getTicket(ticketId);
  if (!t) return { ticket: undefined, chain: [] };
  const assignments = engine.db.select().from(schema.assignment)
    .where(eq(schema.assignment.ticket_id, ticketId)).orderBy(schema.assignment.created_ts).all() as AssignmentRow[];
  const stages = engine.db.select({ stage: schema.stageHistory.stage, ts: schema.stageHistory.ts, note: schema.stageHistory.note })
    .from(schema.stageHistory).where(eq(schema.stageHistory.ticket_id, ticketId)).orderBy(schema.stageHistory.ts, schema.stageHistory.id).all() as { stage: Stage; ts: string; note: string | null }[];
  // 域事件按 subject 收口(auditBundle/admin trace 同口径):ticket / 全部 assignment / 来源 trigger;≤500 条=份数上限。
  const subjects = [`ticket:${ticketId}`, ...assignments.map((a) => `assignment:${a.id}`)];
  if (t.origin_trigger) subjects.push(`trigger:${t.origin_trigger}`);
  const events = engine.db.select({ id: schema.domainEvents.id, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
    .from(schema.domainEvents).where(inArray(schema.domainEvents.subject, subjects)).orderBy(schema.domainEvents.id).limit(500).all() as unknown as { id: number; ts: string; type: string; subject: string | null; data: string | null }[];
  const ledger = engine.db.select().from(schema.usageLedger)
    .where(eq(schema.usageLedger.ticket, ticketId)).orderBy(schema.usageLedger.ts, schema.usageLedger.id).limit(500).all();
  // 出站环 effects:载荷 ticketId / assignmentId 命中即属本票(与 admin trace 同收口);≤500 条=份数上限。
  const effRefs = [sql`json_extract(payload,'$.ticketId') = ${ticketId}`];
  const asgIds = assignments.map((a) => a.id);
  if (asgIds.length) effRefs.push(inArray(sql`json_extract(payload,'$.assignmentId')`, asgIds));
  const effects = engine.db.select().from(schema.effects).where(or(...effRefs)).orderBy(schema.effects.id).limit(500).all();
  // 出站环 im_notify:渠道侧懒建(表未建=本机无出站回执),缺席按空集,不当错误。
  let notifies: { ticket_id: string; assignment_id: string; sent_ts: string | null; claim_ts: string | null }[] = [];
  try {
    notifies = engine.db.select().from(schema.imNotify)
      .where(eq(schema.imNotify.ticket_id, ticketId)).limit(500).all() as typeof notifies;
  } catch { /* 表未建 */ }
  const traces = engine.toolTrace(ticketId, { trace: opts.trace ?? 1024 });
  const chain: TraceChainNode[] = [];
  if (t.origin_trigger) {
    const trg = engine.db.select().from(schema.triggerMsg).where(eq(schema.triggerMsg.id, t.origin_trigger)).get();
    if (trg) chain.push({ kind: "trigger", id: trg.id, ts: trg.ts, summary: snip(trg.text), detail: { source: trg.source, channel: trg.channel, sender: trg.sender } });
  }
  chain.push({
    kind: "ticket", id: t.id, ts: t.created_ts, summary: snip(t.title),
    detail: { stage: t.stage, user: triggerUser(t.trigger), person: t.consumer, channel: triggerChannel(t.trigger), model_alias: t.model_alias, stages },
  });
  for (const a of assignments) {
    chain.push({
      kind: "assignment", id: a.id, ts: a.created_ts,
      summary: `${a.status}${a.error ? `: ${snip(a.error, 80)}` : ""}`,
      detail: { status: a.status, started_ts: a.started_ts, ended_ts: a.ended_ts, tokens_in: a.tokens_in, tokens_out: a.tokens_out, cost: a.cost },
      trace: traces[a.id] ?? [],
    });
  }
  if (t.report !== null) {
    chain.push({ kind: "report", id: t.id, ts: t.report_ts ?? t.updated_ts, summary: snip(t.report), detail: { report_ts: t.report_ts, dryrun: t.dryrun } });
  }
  for (const l of ledger) {
    chain.push({
      kind: "ledger", id: l.gw_request_id, ts: l.ts,
      summary: `${l.purpose ?? "-"} ${l.model_id ?? ""} cost=${l.cost}`,
      detail: {
        gw_request_id: l.gw_request_id, turn: l.assignment, ticket: l.ticket, purpose: l.purpose,
        alias: t.model_alias, user: l.identity, class: l.model_class, channel: triggerChannel(l.trigger), basis: l.basis, amount: l.cost,
      },
    });
  }
  for (const e of events) {
    chain.push({ kind: "event", id: String(e.id), ts: e.ts, summary: e.type, detail: { subject: e.subject, data: e.data !== null ? safeJson(e.data) : null } });
  }
  for (const n of notifies) {
    chain.push({
      kind: "im_notify", id: `${n.ticket_id}:${n.assignment_id}`, ts: n.sent_ts ?? n.claim_ts ?? t.created_ts,
      summary: n.sent_ts ? "im 回执已发" : "im 回执占位(在途)", detail: { assignment_id: n.assignment_id, sent_ts: n.sent_ts, claim_ts: n.claim_ts },
    });
  }
  for (const ef of effects) {
    // effects 无 created/updated 列:时间线用 next_ts(入队=now,退避重试=下次到期)。
    chain.push({
      kind: "effect", id: String(ef.id), ts: ef.next_ts,
      summary: `${ef.kind} ${ef.status}${ef.attempts > 1 ? ` ×${ef.attempts}` : ""}`,
      detail: { kind: ef.kind, status: ef.status, attempts: ef.attempts, next_ts: ef.next_ts, last_error: ef.last_error, once_key: ef.once_key, payload: safeJson(ef.payload) },
    });
  }
  chain.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { ticket: t, chain: scrubDeep(engine, chain) as TraceChainNode[] };
}

/** /panel/events?scope= 的聚合行(按 subject 聚合;ticket=跳票锚点,单条可跳票)。 */
export interface EventGroupRow {
  category: string;
  subject: string;
  ticket: string | null;
  count: number;
  last_id: number;
  last_ts: string;
  last_type: string;
}

/** /panel/events?scope= 的线格式:聚合行 + 截断事实(truncated=扫描到 limit 上限,更旧的行未保证)。 */
export interface EventsAggregate {
  scope: string;
  truncated: boolean;
  groups: EventGroupRow[];
}

/** subject 前缀 → category(与 auditBundle 的 subject 收口同词表)。 */
function eventCategory(subject: string): string {
  if (subject.startsWith("ticket:")) return "ticket";
  if (subject.startsWith("assignment:")) return "assign";
  if (subject.startsWith("trigger:")) return "trigger";
  if (subject.startsWith("actionRef:")) return "actions";
  return "other";
}

/**
 * issue#236 事件聚合面(只读):/panel/events?scope= 按 category 聚合 domain_events,每行带跳票锚点(单条可跳票)。
 * 扫描 ≤limit 条(≤500,面板 5 秒轮询,每请求全表扫的读面必须带份数上限,与 /panel/audit 的 500 条口径同口径);
 * 非 full 主体与游标页同口径(§33.6):只留本人票的事件,其余(含无 subject/trigger:/actionRef:)一律不外漏。
 */
export function eventsAggregate(engine: Engine, cat: string, limit: number, scope?: ViewScope): EventsAggregate {
  const subjects = visibleSubjects(scope);
  const prefixes = cat === "ticket" ? ["ticket:"] : cat === "assign" ? ["assignment:"] : cat === "trigger" ? ["trigger:"] : cat === "actions" ? ["actionRef:"] : [];
  const rows = engine.db
    .select({ id: schema.domainEvents.id, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject })
    .from(schema.domainEvents)
    .where(prefixes.length ? or(...prefixes.map((p) => like(schema.domainEvents.subject, `${p}%`))) : undefined)
    .orderBy(desc(schema.domainEvents.id))
    .limit(limit)
    .all() as unknown as { id: number; ts: string; type: string; subject: string | null }[];
  const own = subjects === null ? null : new Set(subjects.flatMap((who) => engine.listTickets(undefined, who).map((t) => t.id)));
  const visible = rows.filter((r) => r.subject !== null && (subjects === null || (r.subject.startsWith("ticket:") && own !== null && own.has(r.subject.slice(7)))));
  // 按 subject 聚合:rows 已 id 降序,每 subject 首行=最新一条(count=条数,last_*=最新时刻)。
  const groups = new Map<string, EventGroupRow>();
  for (const r of visible) {
    if (r.subject === null) continue;
    const g = groups.get(r.subject);
    if (g) g.count += 1;
    else groups.set(r.subject, { category: eventCategory(r.subject), subject: r.subject, ticket: null, count: 1, last_id: r.id, last_ts: r.ts, last_type: r.type });
  }
  // 跳票锚点:subject → 归属票反查(assignment=派遣行 ticket_id;trigger/actionRef=派生源反查,查不到=null,不猜;反查各 ≤500 条)。
  const asgSubjects = [...groups.keys()].filter((s) => s.startsWith("assignment:"));
  if (asgSubjects.length) {
    const asgs = engine.db.select({ id: schema.assignment.id, ticket_id: schema.assignment.ticket_id })
      .from(schema.assignment).where(inArray(schema.assignment.id, asgSubjects.map((s) => s.slice("assignment:".length)))).limit(500).all() as { id: string; ticket_id: string }[];
    const m = new Map(asgs.map((a) => [a.id, a.ticket_id]));
    for (const s of asgSubjects) {
      const g = groups.get(s);
      if (g) g.ticket = m.get(s.slice("assignment:".length)) ?? null;
    }
  }
  const trgSubjects = [...groups.keys()].filter((s) => s.startsWith("trigger:"));
  if (trgSubjects.length) {
    const ts = engine.db.select({ id: schema.ticket.id, origin_trigger: schema.ticket.origin_trigger })
      .from(schema.ticket).where(inArray(schema.ticket.origin_trigger, trgSubjects.map((s) => s.slice("trigger:".length)))).limit(500).all() as { id: string; origin_trigger: string | null }[];
    const m = new Map<string, string>();
    for (const r of ts) if (r.origin_trigger !== null && !m.has(r.origin_trigger)) m.set(r.origin_trigger, r.id);
    for (const s of trgSubjects) {
      const g = groups.get(s);
      if (g) g.ticket = m.get(s.slice("trigger:".length)) ?? null;
    }
  }
  const refSubjects = [...groups.keys()].filter((s) => s.startsWith("actionRef:"));
  if (refSubjects.length) {
    const refs = engine.db.select({ action_ref: schema.execActionRef.action_ref, issue_id: schema.execActionRef.issue_id })
      .from(schema.execActionRef).where(inArray(schema.execActionRef.action_ref, refSubjects.map((s) => s.slice("actionRef:".length)))).limit(500).all() as { action_ref: string; issue_id: string }[];
    const m = new Map<string, string>();
    for (const r of refs) if (!m.has(r.action_ref)) m.set(r.action_ref, r.issue_id);
    for (const s of refSubjects) {
      const g = groups.get(s);
      if (g) g.ticket = m.get(s.slice("actionRef:".length)) ?? null;
    }
  }
  return { scope: cat, truncated: rows.length >= limit, groups: [...groups.values()] };
}

// ---------- issue#241 票树(父子链)只读面:面板画派生树用(父子链真源=ticket.parent_id,不另建表) ----------

/** 树级只读投影的份数上限(面板 5 秒轮询 + 网关 429 退让 ⇒ 每请求全表扫的读面必须带份数上限,与 /panel/audit 的 events 500 条同一口径;超限只截断不抛)。 */
const TREE_MEMBER_CAP = 200;
const TREE_STEP_CAP = 2000;

/** 票树里的一张票(父子链的一行):层深 + 当前 stage + 本票两本账 + 逐 stage 耗时。 */
export interface TreeMemberView {
  id: string;
  /** 父票 id(根票=null;面板按它画父→子层级)。 */
  parent_id: string | null;
  /** 距根票的层深(根=0;与 Engine.treeDepth 同一口径)。 */
  depth: number;
  stage: Stage;
  title: string;
  user: string;
  /** 该票 settled 本账成本(元;外报单列在 cost_external,两本账不并账,与票卡/详情同一口径)。 */
  cost: number;
  /** 该票 reported_external 本账成本(外部执行体自报,未经对账)。 */
  cost_external: number;
  /** 该票台账行数(两本账合计;只作对照,不是执法口径)。 */
  calls: number;
  /** 该票逐 stage 耗时(ms;null=该段耗时未知,不伪 0)。 */
  steps: StageStep[];
  /** 该票各段耗时之和(null=一段都算不出来=没有阶段历史,不是 0)。 */
  total_ms: number | null;
}

/** /panel/tree 的线格式:锚点票所在的整棵父子链(含根与锚点自身),按层深 + 建票时刻排(父恒在子前)。 */
export interface TreeView {
  generated_ts: string;
  /** 查询锚点(面板点开的票;可以是树里任意一层)。 */
  ticket: string;
  /** 锚点所在树的根票 id(锚点即根时=锚点自身)。 */
  root: string;
  /** 锚点距根的层深(根=0)。 */
  depth: number;
  /** 全树成员(含根与锚点自身);truncated 时只到上限份数。 */
  members: TreeMemberView[];
  /** 成员数超上限 = 树被截断展示(不是"没有子票")。 */
  truncated: boolean;
}

/**
 * issue#241 票树只读投影(面板画派生树用):沿 parent_id 走到根,再 BFS 展开全部成员。
 * 父子链真源是 `ticket.parent_id`——Engine.treeRoot/treeMembers 是它的既有反查口,面板只读复用(零新表、零新写);
 * 每成员带 stage + 两本账成本 + 逐 stage 耗时(耗时口径与 Engine.stageDurations 一致:段耗时=与上一段时刻的差值,首段未知)。
 * 非 full 主体(§33.6 最小可见面)只见本人票:跨 user 的成员不进回包。
 */
export function treeView(engine: Engine, ticketId: string, scope?: ViewScope): TreeView | null {
  const rootId = engine.treeRoot(ticketId);
  if (!engine.getTicket(rootId)) return null; // 查无此树(treeRoot 认不出锚点时回落锚点自身)→ 404,不给半棵树
  const ids = engine.treeMembers(rootId);
  const truncated = ids.length > TREE_MEMBER_CAP;
  const listed = ids.slice(0, TREE_MEMBER_CAP);
  // 逐 stage 耗时只扫树内成员(inArray 收窄,不是全表扫),行上限 2000=同一把份数闸。
  const steps = new Map<string, StageStep[]>();
  const stepRows = engine.db
    .select({ ticket_id: schema.stageHistory.ticket_id, stage: schema.stageHistory.stage, ts: schema.stageHistory.ts })
    .from(schema.stageHistory)
    .where(inArray(schema.stageHistory.ticket_id, listed))
    .orderBy(schema.stageHistory.ticket_id, schema.stageHistory.ts, schema.stageHistory.id)
    .limit(TREE_STEP_CAP)
    .all() as { ticket_id: string; stage: Stage; ts: string }[];
  const lastTs = new Map<string, string>();
  for (const r of stepRows) {
    const prev = lastTs.get(r.ticket_id);
    const step = { stage: r.stage, ms: prev === undefined ? null : Date.parse(r.ts) - Date.parse(prev) };
    const list = steps.get(r.ticket_id);
    if (list) list.push(step);
    else steps.set(r.ticket_id, [step]);
    lastTs.set(r.ticket_id, r.ts);
  }
  // 两本账分列(#31 口径):settled 与 reported_external 不并账;行数只作对照,不当执法口径。
  const costBy = new Map<string, { cost: number; external: number; calls: number }>();
  const ledger = engine.db
    .select({
      ticket: schema.usageLedger.ticket,
      basis: sql<string>`COALESCE(${schema.usageLedger.basis},'settled')`,
      calls: sql<number>`COUNT(*)`,
      cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}),0)`,
    })
    .from(schema.usageLedger)
    .where(inArray(schema.usageLedger.ticket, listed))
    .groupBy(schema.usageLedger.ticket, sql`2`)
    .all() as unknown as { ticket: string | null; basis: string; calls: number; cost: number }[];
  for (const r of ledger) {
    if (r.ticket === null) continue;
    const cell = costBy.get(r.ticket) ?? { cost: 0, external: 0, calls: 0 };
    if (r.basis === "reported_external") cell.external += r.cost;
    else cell.cost += r.cost;
    cell.calls += r.calls;
    costBy.set(r.ticket, cell);
  }
  const rows: { created_ts: string; m: TreeMemberView }[] = [];
  for (const id of listed) {
    const t = engine.getTicket(id);
    if (!t) continue;
    if (scope && !visibleTo(scope, triggerUser(t.trigger)) && !visibleTo(scope, t.consumer)) continue; // 降权主体只见本人票(§33.6)+ 被委托那个人的票
    const list = steps.get(id) ?? [];
    const cost = costBy.get(id) ?? { cost: 0, external: 0, calls: 0 };
    rows.push({
      created_ts: t.created_ts,
      m: {
        id,
        parent_id: t.parent_id,
        depth: engine.treeDepth(id),
        stage: t.stage,
        title: t.title,
        user: triggerUser(t.trigger) ?? "",
        cost: cost.cost,
        cost_external: cost.external,
        calls: cost.calls,
        steps: list,
        total_ms: list.some((s) => s.ms !== null) ? list.reduce((n, s) => n + (s.ms ?? 0), 0) : null,
      },
    });
  }
  // 层深升序 + 同层按建票时刻:父恒排在子前面,面板按 depth 缩进就能画出层级。
  rows.sort((a, b) => a.m.depth - b.m.depth || a.created_ts.localeCompare(b.created_ts));
  return {
    generated_ts: new Date().toISOString(),
    ticket: ticketId,
    root: rootId,
    depth: engine.treeDepth(ticketId),
    members: rows.map((r) => r.m),
    truncated,
  };
}

export interface HistoryEntry {
  id: string;
  title: string | null;
  stage: string | null;
  user: string | null;
  channel: string | null;
  created_ts: string | null;
  updated_ts: string | null;
  /** db=库内票行;archive=票行不在(或已回收)但 GC 归档仍可回溯。 */
  source: "db" | "archive";
  archived: boolean;
  report_length: number;
}

export interface HistoryResult {
  entries: HistoryEntry[];
  total: number;
}

/** GC 归档补丁预览(finalizeTicket 导出的自校验归档,readArchive 读回)。 */
export interface ArchivePreview {
  ticket: string;
  diff: string;
  files: { path: string; size: number; sha256: string }[];
}

export interface HistoryQuery {
  ticket?: string;
  stage?: string;
  since?: string;
  until?: string;
  limit?: number;
}

/** 终态回溯检索:库内票行(含活跃)∪ GC 归档(gc/<id>.archive),按票 id/时间/状态过滤。
 *  归档来自 finalizeTicket 的导出(读回校验格式);不改 GC 行为,只读可读面。 */
export function historyIndex(engine: Engine, q: HistoryQuery = {}, scope?: ViewScope): HistoryResult {
  const full = scope?.full ?? true;
  const subjects = visibleSubjects(scope);
  const rows = engine.db
    .select({
      id: schema.ticket.id, title: schema.ticket.title, stage: schema.ticket.stage, trigger: schema.ticket.trigger, consumer: schema.ticket.consumer,
      created_ts: schema.ticket.created_ts, updated_ts: schema.ticket.updated_ts, report: schema.ticket.report,
    })
    .from(schema.ticket)
    .orderBy(desc(schema.ticket.created_ts))
    .limit(2000)
    .all() as unknown as { id: string; title: string; stage: string; trigger: string; consumer: string | null; created_ts: string; updated_ts: string; report: string | null }[];

  // GC 归档面:<stateDir>/assets 里 gc/<id>.archive(finalizeTicket 导出)。
  const archivedIds = new Map<string, string>(); // ticket id → 归档 created_ts
  try {
    for (const m of new LocalAssetStore(join(engine.stateDir, "assets")).list("gc/")) {
      if (m.ticket) archivedIds.set(m.ticket, m.created_ts);
    }
  } catch {
    /* 归档面不可读:回退纯库内检索,不出错 */
  }

  const ownerOk = new Map(subjects === null
    ? []
    : rows.filter((t) => visibleTo(scope!, triggerUser(t.trigger)) || visibleTo(scope!, t.consumer)).map((t) => [t.id, true]));
  const entries: HistoryEntry[] = rows.map((t) => ({
    id: t.id,
    title: t.title,
    stage: t.stage,
    user: triggerUser(t.trigger),
    channel: triggerChannel(t.trigger),
    created_ts: t.created_ts,
    updated_ts: t.updated_ts,
    source: "db",
    archived: archivedIds.has(t.id),
    report_length: (t.report ?? "").length,
  }));
  const seen = new Set(rows.map((t) => t.id));
  if (full) {
    for (const [id, ts] of archivedIds) {
      if (seen.has(id)) continue;
      entries.push({ id, title: null, stage: null, user: null, channel: null, created_ts: ts, updated_ts: ts, source: "archive", archived: true, report_length: 0 });
    }
  }

  const needle = (q.ticket ?? "").trim().toLowerCase();
  const filtered = entries.filter((e) => {
    if (!full && !(e.source === "db" && ownerOk.has(e.id))) return false;
    if (needle && !e.id.toLowerCase().includes(needle)) return false;
    if (q.stage && e.stage !== q.stage) return false;
    const ts = e.updated_ts ?? e.created_ts ?? "";
    if (q.since && ts < q.since) return false;
    if (q.until && ts > q.until) return false;
    return true;
  });
  filtered.sort((a, b) => ((b.updated_ts ?? b.created_ts ?? "") < (a.updated_ts ?? a.created_ts ?? "") ? -1 : 1));
  return { entries: filtered.slice(0, q.limit ?? 200), total: filtered.length };
}

/** GC 归档补丁全文(按票 id 取;readArchive 自校验读回)。 */
export function archivePreview(engine: Engine, ticket: string): ArchivePreview | null {
  if (!isFlatName(ticket)) return null;
  try {
    const hit = new LocalAssetStore(join(engine.stateDir, "assets")).get(`gc/${ticket}.archive`);
    if (!hit) return null;
    const a = readArchive(hit.data.toString("utf8"));
    return {
      ticket: a.ticket || ticket,
      diff: a.diff,
      files: a.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
    };
  } catch {
    return null;
  }
}

// ---------- issue#84 §7 注册面盘点:cron / trigger / hook / channel(只读聚合,运行时登记面的持久与声明侧) ----------

export interface CronEntry {
  /** plugin_cron 的 schedule id(api.every 为 `<插件>#every-<秒>-<序号>`;hook schedule 为订阅名)。 */
  name: string;
  plugin: string | null;
  every_s: number | null;
  /** hook 声明的 schedule 文本(`@every 30s` 或 cron 五段);api.every 档由 every_s 表达。 */
  schedule: string | null;
  next_ts: string | null;
  source: "plugin" | "hook" | "scheduler";
  /** issue#97 分类归属 = 来源插件/资源的 category(categoryOf 归一;缺/词表外 = uncategorized 兜底,下同)。 */
  category: string;
}

export interface TriggerEntry {
  source: string;
  kind: string;
  /** 入队计数按裁决状态分列(pending/routed/ignored/failed…)。 */
  counts: Record<string, number>;
  last_ts: string | null;
  last_verdict_by: string | null;
  last_verdict: string | null;
  /** issue#97:触发来源按名归属到来源插件/资源;对不上声明面 = uncategorized(不硬猜)。 */
  category: string;
}

export interface HookEntry {
  name: string;
  /** 听什么事件(`*` = 共享总线全量订阅,运行期按 type 过滤)。 */
  events: string[];
  schedule: string | null;
  permissions: string[];
  /** 声明在场且 handler 文件存在(hook)/插件启用(plugin)。 */
  active: boolean;
  source: "hook" | "plugin";
  /** issue#97 分类归属:plugin 行 = 来源插件 category;hook 行 = HOOK.md 声明 category。 */
  category: string;
}

export interface ChannelEntry {
  name: string;
  module: string;
  /** transport 派生值:模块/来源是 http(s)/git 远端 → remote,否则 local(本地适配器)。 */
  transport: "local" | "remote";
  enabled: boolean;
  permissions: string[];
  /** issue#97 分类归属 = 来源插件的 category。 */
  category: string;
}

export interface RegistryView {
  cron: CronEntry[];
  triggers: TriggerEntry[];
  hooks: HookEntry[];
  channels: ChannelEntry[];
}

const HANDLER_FILES = ["handler.ts", "handler.js", "index.ts", "index.js"];

/** md frontmatter `category:` 值(issue#97 声明面分类;词表判定/兜底归一交 categoryOf,这里只读声明)。 */
function mdCategory(text: string): string | undefined {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  return fm.match(/^category:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
}

/** HOOK.md frontmatter 解析(与 core/subscription.ts parseSubMd 同口径的声明面字段)。 */
function hookMeta(text: string): { name?: string; events: string[]; schedule?: string; permissions: string[]; category?: string } {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  let events: string[] = [];
  const meta = fm.match(/"events"\s*:\s*\[([\s\S]*?)\]/)?.[1];
  if (meta) events = [...meta.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (!events.length) {
    const line = fm.match(/^events:\s*(.+)$/m)?.[1] ?? "";
    events = line.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  }
  const schedule = fm.match(/^schedule:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const permLine = fm.match(/^permissions:\s*(.+)$/m)?.[1] ?? "";
  return { name, events, schedule, category: mdCategory(text), permissions: permLine.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean) };
}

/** json 顶层 `category` 字段(声明面;缺字段/坏形状 = undefined,归一交 categoryOf)。 */
function jsonCategory(text: string): unknown {
  const j = JSON.parse(text) as { category?: unknown };
  return j.category;
}

/** issue#97 资源声明面 category:skill=SKILL.md frontmatter;workflow=WORKFLOW.md frontmatter 或 workflow.json 顶层;mcp=mcpServers 条目下;其余(fn 等)=json 顶层。
 *  读不出/坏文件 = undefined,展示归一交 categoryOf 兜底(webview 聚合面补 category,不改 core catalog)。 */
function declCategory(type: string, path: string, scanId: string, stateDir: string): unknown {
  const p = isAbsolute(path) ? path : join(stateDir, path);
  try {
    if (type === "skill") return mdCategory(readFileSync(p, "utf8"));
    if (type === "workflow") {
      const md = join(p, "WORKFLOW.md");
      return existsSync(md) ? mdCategory(readFileSync(md, "utf8")) : jsonCategory(readFileSync(join(p, "workflow.json"), "utf8"));
    }
    if (type === "mcp") {
      const cfg = JSON.parse(readFileSync(p, "utf8")) as { mcpServers?: Record<string, { category?: unknown }> };
      return cfg.mcpServers?.[scanId]?.category;
    }
    return jsonCategory(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}

interface PluginDecl {
  name?: string;
  module: string;
  enabled?: boolean;
  permissions?: string[];
  /** issue#97:声明面分类(市场条目 category 同词表;清单缺/词表外落 uncategorized 兜底)。 */
  category?: string;
  /** issue#101 manifest env 节:[{name,scope?,required?,desc,secret?}];无节=无要求。 */
  env?: PluginEnvDecl[];
  source?: { kind: string; ref: string; version?: string };
}

function pluginDecls(stateDir: string): PluginDecl[] {
  const p = join(stateDir, "plugins.json");
  if (!existsSync(p)) return [];
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    return Array.isArray(j) ? (j as PluginDecl[]) : [];
  } catch {
    return [];
  }
}

/** 注册盘点(只读):cron=plugin_cron 持久面 + hook schedule;trigger=trigger_queue 按(来源,类型)聚合;
 *  hook=hooks/<名>/HOOK.md 声明 + 插件 events 权限;channel=插件 channel 权限(transport 由模块引用派生)。 */
export function registryView(engine: Engine): RegistryView {
  const stateDir = engine.stateDir;

  // hook 声明面
  const hooks: HookEntry[] = [];
  const hookSchedule = new Map<string, string>();
  const hookCat = new Map<string, unknown>();
  const hooksRoot = join(stateDir, "hooks");
  if (existsSync(hooksRoot)) {
    for (const e of readdirSync(hooksRoot, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!e.isDirectory()) continue;
      const dir = join(hooksRoot, e.name);
      const md = join(dir, "HOOK.md");
      if (!existsSync(md)) continue;
      const meta = hookMeta(readFileSync(md, "utf8"));
      const name = meta.name ?? e.name;
      const active = HANDLER_FILES.some((f) => existsSync(join(dir, f)));
      hookCat.set(name, meta.category);
      hooks.push({ name, events: meta.events, schedule: meta.schedule ?? null, permissions: meta.permissions, active, source: "hook", category: categoryOf(meta.category) });
      if (meta.schedule) hookSchedule.set(name, meta.schedule);
    }
  }
  const plugins = pluginDecls(stateDir);
  // issue#97:注册条目分类归属 = 来源插件/资源的 category(声明面单一来源;cron/trigger/hook/channel 同此归类)。
  const pluginCat = new Map<string, unknown>(plugins.map((p) => [p.name ?? p.module, p.category]));
  for (const p of plugins) {
    const perms = p.permissions ?? [];
    if (!perms.includes("events")) continue;
    hooks.push({ name: p.name ?? p.module, events: ["*"], schedule: null, permissions: perms, active: p.enabled !== false, source: "plugin", category: categoryOf(pluginCat.get(p.name ?? p.module)) });
  }

  // cron:plugin_cron 持久面(api.every 的 <插件>#every-<秒>-<序号> + hook schedule 同一调度器)。
  // 该表由插件宿主懒建(没有任何调度登记过就是空表缺席):空清单是真话,不当错误。
  const cron: CronEntry[] = [];
  let cronRows: { name: string; next_ts: string }[] = [];
  try {
    cronRows = engine.db.select({ name: schema.extCron.name, next_ts: schema.extCron.next_ts }).from(schema.extCron).all() as unknown as { name: string; next_ts: string }[];
  } catch {
    cronRows = [];
  }
  for (const r of cronRows.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const m = /^([^#]+)#every-(\d+)-(\d+)$/.exec(r.name);
    cron.push({
      name: r.name,
      plugin: m ? m[1] : null,
      every_s: m ? Number(m[2]) : null,
      schedule: m ? `@every ${m[2]}s` : (hookSchedule.get(r.name) ?? null),
      next_ts: r.next_ts,
      source: m ? "plugin" : hookSchedule.has(r.name) ? "hook" : "scheduler",
      category: categoryOf(m ? pluginCat.get(m[1]) : hookCat.get(r.name)),
    });
  }

  // trigger:trigger_queue 按(来源,类型)聚合(入队规则看裁决分布)
  const grouped = engine.db
    .select({ source: schema.triggerQueue.source, kind: schema.triggerQueue.kind, status: schema.triggerQueue.status, n: sql<number>`COUNT(*)`, last: sql<string>`MAX(${schema.triggerQueue.ts})` })
    .from(schema.triggerQueue)
    .groupBy(schema.triggerQueue.source, schema.triggerQueue.kind, schema.triggerQueue.status)
    .all() as unknown as { source: string; kind: string; status: string; n: number; last: string }[];
  const byKind = new Map<string, TriggerEntry>();
  for (const g of grouped) {
    const key = `${g.source}\u0000${g.kind}`;
    let e = byKind.get(key);
    if (!e) {
      e = { source: g.source, kind: g.kind, counts: {}, last_ts: null, last_verdict_by: null, last_verdict: null, category: categoryOf(pluginCat.get(g.source) ?? hookCat.get(g.source)) };
      byKind.set(key, e);
    }
    e.counts[g.status] = (e.counts[g.status] ?? 0) + g.n;
    if (g.last && (!e.last_ts || g.last > e.last_ts)) e.last_ts = g.last;
  }
  // 每(来源,类型)取最近一条的裁决(过滤结果)
  const recent = engine.db
    .select({ source: schema.triggerQueue.source, kind: schema.triggerQueue.kind, ts: schema.triggerQueue.ts, verdict: schema.triggerQueue.verdict, verdict_by: schema.triggerQueue.verdict_by })
    .from(schema.triggerQueue)
    .orderBy(desc(schema.triggerQueue.ts))
    .limit(200)
    .all() as unknown as { source: string; kind: string; ts: string; verdict: string | null; verdict_by: string | null }[];
  for (const r of recent) {
    const e = byKind.get(`${r.source}\u0000${r.kind}`);
    if (e && e.last_verdict === null && e.last_verdict_by === null) {
      e.last_verdict_by = r.verdict_by;
      e.last_verdict = r.verdict;
    }
  }

  // channel:插件 channel 权限持有者(transport 由模块/来源引用派生:远端引用=remote)
  const channels: ChannelEntry[] = plugins
    .filter((p) => (p.permissions ?? []).includes("channel"))
    .map((p) => {
      const ref = p.source?.ref ?? p.module;
      return {
        name: p.name ?? p.module,
        module: p.module,
        transport: /^(https?:|git@|ssh:)/.test(ref) ? ("remote" as const) : ("local" as const),
        enabled: p.enabled !== false,
        permissions: p.permissions ?? [],
        category: categoryOf(pluginCat.get(p.name ?? p.module)),
      };
    });

  return {
    cron,
    triggers: [...byKind.values()].sort((a, b) => (a.source === b.source ? (a.kind < b.kind ? -1 : 1) : a.source < b.source ? -1 : 1)),
    hooks,
    channels,
  };
}

/** issue#117 失联提示的人话时长(分钟 m / 小时 h / 天 d)。 */
function agoText(iso: string, nowMs: number): string {
  const m = Math.max(1, Math.round((nowMs - Date.parse(iso)) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/**
 * issue#117 子 agent 管理面·三态投影(herdr,只读聚合):
 *  活跃工作 = exec_leases 活跃且未过期租约,或其 assignment 仍 running(executor 名双名兼容:裸 id 与 `processor:<id>`);
 *  失联 = exec_health.last_seen 空或早于 10 分钟(仅 enabled 分三态);paused/retired 生命周期态优先展示。
 *  归因 stats 从 engine.executorStats() 按双名归并(与预算帽执法同一归因口径)。
 */
export function agentsView(engine: Engine): AgentRow[] {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const staleBefore = new Date(nowMs - 10 * 60 * 1000).toISOString();
  const bare = (executor: string): string => executor.replace(/^processor:/, "");

  const leaseBy = new Map<string, number>();
  const leaseRows = engine.db
    .select({ executor: schema.execLeases.executor, n: sql<number>`COUNT(*)` })
    .from(schema.execLeases)
    .where(and(eq(schema.execLeases.status, "active"), gt(schema.execLeases.expires_ts, nowIso)))
    .groupBy(schema.execLeases.executor)
    .all() as unknown as { executor: string; n: number }[];
  for (const r of leaseRows) leaseBy.set(bare(r.executor), (leaseBy.get(bare(r.executor)) ?? 0) + r.n);

  const runningBy = new Map<string, number>();
  const runRows = engine.db
    .select({ executor: schema.execLeases.executor, n: sql<number>`COUNT(DISTINCT ${schema.assignment.id})` })
    .from(schema.execLeases)
    .innerJoin(schema.assignment, eq(schema.assignment.id, schema.execLeases.assignment_id))
    .where(eq(schema.assignment.status, "running"))
    .groupBy(schema.execLeases.executor)
    .all() as unknown as { executor: string; n: number }[];
  for (const r of runRows) runningBy.set(bare(r.executor), (runningBy.get(bare(r.executor)) ?? 0) + r.n);

  const seenBy = new Map<string, string>();
  for (const r of engine.db.select({ executor: schema.execHealth.executor, last_seen: schema.execHealth.last_seen }).from(schema.execHealth).all()) {
    const k = bare(r.executor);
    const cur = seenBy.get(k);
    if (!cur || r.last_seen > cur) seenBy.set(k, r.last_seen);
  }

  const statsBy = new Map<string, AgentRow["stats"]>();
  for (const s of engine.executorStats()) {
    const k = bare(s.executor);
    const cur = statsBy.get(k) ?? { tickets: 0, cost: 0, done: 0, failed: 0, successRate: 0 };
    cur.tickets += s.tickets;
    cur.cost += s.cost;
    cur.done += s.done;
    cur.failed += s.failed;
    cur.successRate = cur.done + cur.failed > 0 ? cur.done / (cur.done + cur.failed) : 0;
    statsBy.set(k, cur);
  }

  return processorRoster(engine.db).map((a) => {
    const leases = leaseBy.get(a.id) ?? 0;
    const running = runningBy.get(a.id) ?? 0;
    const hasWork = leases > 0 || running > 0;
    const lastSeen = seenBy.get(a.id) ?? a.lastSeen ?? null;
    const workText = [leases > 0 ? `${leases} 活跃租约` : "", running > 0 ? `${running} 任务执行中` : ""].filter(Boolean).join("·");
    let triage: AgentRow["triage"];
    let detail: string;
    if (a.state === "paused") {
      triage = "paused";
      detail = "已暂停(不派新票)";
    } else if (a.state === "retired") {
      triage = "retired";
      detail = "已退役(摘牌)";
    } else if (hasWork && (lastSeen === null || lastSeen < staleBefore)) {
      triage = "stuck";
      detail = `失联 ${lastSeen ? agoText(lastSeen, nowMs) : "·从未露面"}${workText ? `(${workText})` : ""}`;
    } else if (hasWork) {
      triage = "working";
      detail = workText;
    } else {
      triage = "idle";
      detail = "空闲";
    }
    const budgetCap = a.card?.budgetCap ?? null;
    return {
      id: a.id,
      family: a.family,
      provides: a.provides,
      state: a.state,
      ...(a.card ? { card: a.card } : {}),
      triage,
      detail,
      lastSeen,
      spend: a.spend,
      budgetCap,
      budgetUse: budgetCap !== null && budgetCap > 0 ? a.spend / budgetCap : null,
      stats: statsBy.get(a.id) ?? { tickets: 0, cost: 0, done: 0, failed: 0, successRate: 0 },
    };
  });
}

export function buildState(engine: Engine, ticketId?: string, budgets: BudgetRow[] = [], scope?: ViewScope, piExtensions: PiExtensionView[] = [], includeChat = false): PanelState {
  const full = scope?.full ?? true;
  const subjects = visibleSubjects(scope);
  // §33.6 泄漏面:chat/降权主体只见本人票;跨 user 聚合(用量/趋势/事件)对其关闭——panel/admin/legacy 全量。
  // 回合落票整改(决策 #6):kind='chat' 默认不进看板(回合票≠派工单元,默认满板=噪音);`?includeChat=1` 才含——列表与统计同口径,禁两把刀。
  const showChat = includeChat === true;
  // 过滤下推 SQL(低危#10):逐人下推,不在 JS 侧先取全量再筛(否则别人的 100 条挤掉自己的)。
  const narrowed = subjects === null
    ? engine.listTickets()
    : [...new Map(subjects.flatMap((who) => engine.listTickets(undefined, who)).map((t) => [t.id, t] as const)).values()];
  const tickets: TicketRow[] = narrowed.filter((t) => showChat || t.kind !== "chat");
  const listed = new Set(tickets.map((t) => t.id));

  const allDurations = engine.stageDurations();
  const stageDurations = allDurations.filter((r) => listed.has(r.ticket_id));
  const stepsByTicket = new Map<string, StageStep[]>();
  for (const r of allDurations) {
    if (!listed.has(r.ticket_id)) continue;
    const list = stepsByTicket.get(r.ticket_id);
    if (list) list.push({ stage: r.stage, ms: r.ms });
    else stepsByTicket.set(r.ticket_id, [{ stage: r.stage, ms: r.ms }]);
  }

  // issue#87 B2 修:票卡用量按 (ticket,basis) 分账聚合——两本账不混算(#31),不再返回跨账合计;
  // 未报(done 却零账行的派遣)显式计 UNKNOWN,三态(未报/明确零/未执行)可辨。
  const figByTicket = new Map<string, Map<string, TicketUsage>>();
  const usageRows = engine.db
    .select({
      ticket: schema.usageLedger.ticket,
      basis: sql<string>`COALESCE(${schema.usageLedger.basis},'settled')`,
      calls: sql<number>`COUNT(*)`,
      tokens_in: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_in}), 0)`,
      tokens_out: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_out}), 0)`,
      cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}), 0)`,
    })
    .from(schema.usageLedger)
    .where(isNotNull(schema.usageLedger.ticket))
    .groupBy(schema.usageLedger.ticket, sql`2`)
    .all() as unknown as (TicketUsage & { ticket: string; basis: string })[];
  for (const r of usageRows) {
    let m = figByTicket.get(r.ticket);
    if (!m) {
      m = new Map();
      figByTicket.set(r.ticket, m);
    }
    m.set(r.basis, { calls: r.calls, tokens_in: r.tokens_in, tokens_out: r.tokens_out, cost: r.cost });
  }
  // 派遣面(#31 UNKNOWN 口径):已交付却零账行的派遣=未报,保守 ≥1 call/派遣,绝不并 0。
  const asgByTicket = new Map<string, { total: number; unreported: number }>();
  const asgRows = engine.db
    .select({
      ticket_id: schema.assignment.ticket_id,
      total: sql<number>`COUNT(*)`,
      unreported: sql<number>`COALESCE(SUM(CASE WHEN ${schema.assignment.status} = 'done' AND NOT EXISTS (SELECT 1 FROM usage_ledger u WHERE u.assignment = ${schema.assignment.id}) THEN 1 ELSE 0 END), 0)`,
    })
    .from(schema.assignment)
    .groupBy(schema.assignment.ticket_id)
    .all() as unknown as { ticket_id: string; total: number; unreported: number }[];
  for (const r of asgRows) asgByTicket.set(r.ticket_id, { total: r.total, unreported: r.unreported });
  /** 两本账分列 + 三态(#31 同口径:reported_external 单列,其余口径并 settled 本账)。 */
  const usageViewOf = (ticket: string): TicketUsageView => {
    const asg = asgByTicket.get(ticket) ?? { total: 0, unreported: 0 };
    const m = figByTicket.get(ticket);
    if (!m) return { settled: null, reported_external: null, unreported_calls: asg.unreported, state: asg.total > 0 ? "unreported" : "none" };
    let settled: TicketUsage | null = null;
    let external: TicketUsage | null = null;
    for (const [basis, f] of m) {
      const target = basis === "reported_external" ? (external ??= { calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 }) : (settled ??= { calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 });
      target.calls += f.calls;
      target.tokens_in += f.tokens_in;
      target.tokens_out += f.tokens_out;
      target.cost += f.cost;
    }
    // 明确零=账行把 0 报出来了(tokens/cost 全零);与「未报」「未执行」不同义,卡片分开显示。
    const figZero = (f: TicketUsage | null): boolean => f === null || (f.tokens_in === 0 && f.tokens_out === 0 && f.cost === 0);
    return { settled, reported_external: external, unreported_calls: asg.unreported, state: figZero(settled) && figZero(external) ? "zero" : "reported" };
  };

  const views: TicketView[] = tickets.map((t) => {
    const steps = stepsByTicket.get(t.id) ?? [];
    let total = 0;
    let sawSpan = false;
    for (const s of steps) {
      if (s.ms !== null) {
        total += s.ms;
        sawSpan = true;
      }
    }
    const report = t.report ?? "";
    return {
      id: t.id,
      stage: t.stage,
      title: t.title,
      user: triggerUser(t.trigger) ?? "",
      channel: triggerChannel(t.trigger) ?? "",
      alias: t.model_alias,
      env_tier: t.env_tier,
      exec_hint: t.exec_hint,
      created_ts: t.created_ts,
      updated_ts: t.updated_ts,
      report_preview: reportPreviewOf(t),
      report_length: report.length,
      total_ms: sawSpan ? total : null,
      steps,
      usage: usageViewOf(t.id),
      blocked_reason: t.blocked_reason,
    };
  });

  const usageSummary0 = engine.usageSummary();
  const usageSummary = subjects === null ? usageSummary0 : usageSummary0.filter((g) => subjects.includes(g.identity));
  const today = startOfToday();
  const todayIso = new Date(today).toISOString();
  // issue#93:统计独立聚合(可见性条件与 listTickets 同下推),不随列表 100 行窗口缩水——
  // 总量/进行中/今日完成/失败按全表口径计数,被挤出列表的旧 queued/failed 仍计。
  const statsRow = engine.db
    .select({
      tickets: sql<number>`COUNT(*)`,
      active: sql<number>`COALESCE(SUM(CASE WHEN stage IN ('open','queued','working') THEN 1 ELSE 0 END), 0)`,
      doneToday: sql<number>`COALESCE(SUM(CASE WHEN stage IN ('ready','ended') AND updated_ts >= ${todayIso} THEN 1 ELSE 0 END), 0)`,
      failedToday: sql<number>`COALESCE(SUM(CASE WHEN stage = 'failed' AND updated_ts >= ${todayIso} THEN 1 ELSE 0 END), 0)`,
      failedTotal: sql<number>`COALESCE(SUM(CASE WHEN stage = 'failed' THEN 1 ELSE 0 END), 0)`,
    })
    .from(schema.ticket)
    // 总量与列表同源:非 includeChat 时 kind='chat' 不进行也不进位(全表口径=列表口径)。
    .where(and(
      subjects === null ? undefined : inArray(schema.ticket.consumer, subjects),
      showChat ? undefined : sql`${schema.ticket.kind} IS NOT 'chat'`,
    ))
    .get() as unknown as { tickets: number; active: number; doneToday: number; failedToday: number; failedTotal: number };
  let calls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0; // settled
  let costExternal = 0;
  for (const g of usageSummary) {
    calls += g.calls;
    tokensIn += g.tokens_in;
    tokensOut += g.tokens_out;
    if (g.basis === "reported_external") costExternal += g.cost;
    else cost += g.cost;
  }

  const recentRows = (engine.db
    .select({ id: schema.domainEvents.id, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
    .from(schema.domainEvents)
    .orderBy(desc(schema.domainEvents.id))
    .limit(50)
    .all()).filter((r: RawEventRow) => full || (r.subject !== null && r.subject.startsWith("ticket:") && listed.has(r.subject.slice(7))));

  let detail: TicketDetail | undefined;
  if (ticketId !== undefined && ticketId !== "") {
    const show = engine.ticketShow(ticketId);
    const ownerOk = subjects === null
      || (show.ticket !== null && show.ticket !== undefined && subjects.includes(show.ticket.consumer ?? ""));
    // issue#87 B2 修:详情同口径——usage 用分账视图覆盖 ticketShow 的跨账合计,卡片/详情不再两副说法。
    if (show.ticket && ownerOk) detail = { ...show, ticket: show.ticket, usage: usageViewOf(ticketId), report_view: reportView(show.ticket) };
  }

  // 近 7 日(含今日)逐日成本;issue#95:按本地自然日分日(与 dayCost/预算水位同一本地日界)。
  // 不按 substr(ts,1,10) 的 UTC 日切:本地 00:30 的账会落到前一 UTC 日,7 天出 8 格且今日偏低。
  const d0 = new Date(today);
  const trendStart = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() - 6).toISOString();
  const trendBy = new Map<string, BudgetTrendRow>();
  const trendRows = engine.db
    .select({ identity: schema.usageLedger.identity, ts: schema.usageLedger.ts, cost: schema.usageLedger.cost })
    .from(schema.usageLedger)
    .where(gte(schema.usageLedger.ts, trendStart))
    .all() as unknown as { identity: string | null; ts: string; cost: number }[];
  for (const r of trendRows) {
    const day = localDayOf(r.ts);
    if (day === null) continue;
    const user = r.identity ?? "(none)";
    const key = `${user} ${day}`;
    const cell = trendBy.get(key);
    if (cell) {
      cell.cost += r.cost;
      cell.calls += 1;
    } else trendBy.set(key, { user, day, cost: r.cost, calls: 1 });
  }
  const trendAll = [...trendBy.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const trend = subjects === null ? trendAll : trendAll.filter((r) => subjects.includes(r.user));

  // issue#15 资源面:懒登记(同 wiki 检索的惰性重扫)——扫描结果进 catalog,授权行不动;双向检测随取随算。
  const grants = new Grants(engine.db);
  grants.syncCatalog(loadResources(engine.stateDir).all);
  const catalogRows = grants.resources();
  const catalogIds = catalogRows.map((r) => r.id);
  const unassigned = grants.unassigned().map((r) => r.id);
  // issue#97:资源目录行带分类(声明面 category 聚合补齐;缺/词表外 categoryOf 归一 uncategorized 兜底)。
  // 降权口径不动(§33.6 最小可见面):非 full 只回它今天就看得到的未分配 id 集,分组可见但不加新 id 类。
  const visibleIds = new Set(unassigned);
  const resources: ResourceEntry[] = catalogRows
    .map((r) => {
      const scanId = r.id.startsWith(`${r.type}:`) ? r.id.slice(r.type.length + 1) : r.id;
      return {
        id: r.id,
        type: r.type,
        category: categoryOf(declCategory(r.type, r.path, scanId, engine.stateDir)),
        title: r.title ?? null,
        description: r.description ?? null,
      };
    })
    .filter((r) => full || visibleIds.has(r.id));

  return {
    generated_ts: new Date().toISOString(),
    stats: {
      tickets: statsRow.tickets,
      active: statsRow.active,
      done_today: statsRow.doneToday,
      failed: statsRow.failedToday,
      failed_total: statsRow.failedTotal,
      calls,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      cost,
      cost_external: costExternal,
    },
    tickets: views,
    stageDurations,
    usageSummary,
    recentEvents: recentRows.reverse().map(toEvent),
    budgets: subjects === null ? budgets : budgets.filter((b) => subjects.includes(b.user)),
    budgetTrend: trend,
    // issue#51:piExtensions 与 dangling/triggers 同口径按 full 降权裁剪(§33.6 最小可见面)。
    resources: { total: catalogIds.length, assigned: catalogIds.length - unassigned.length, unassigned, resources, dangling: full ? grants.dangling() : [], piExtensions: full ? piExtensions : [] },
    // issue#113 #8 员工档案:热读即改即见(managed.json 纪律照旧,只读展示)。
    profile: { soul: readStateDoc(engine.stateDir, "soul.md"), agents: readStateDoc(engine.stateDir, "AGENTS.md") },
    // issue#117 子 agent 管理面:全局管理面随 full 出(§33.6 最小可见面),非 full 缺席=UI 不渲染。
    ...(full ? { agents: agentsView(engine) } : {}),
    ...(full ? { triggers: engine.listTriggers(20).map(({ id, ts, source, kind, status, verdict_by, verdict, ticket_id }) => ({ id, ts, source, kind, status, verdict_by, verdict, ticket_id })) } : { triggers: [] }),
    ...(detail ? { detail } : {}),
  };
}

/** issue#101 面板 env 聚合面:存储行 + 插件 manifest env 声明 → 清单/残影/作用域/必填/过期状态(secret 全打码,值零明文)。 */
export interface EnvView {
  generated_ts: string;
  entries: EnvEntryView[];
}

/** env 聚合(只读):声明清单与存储行并列(已设/缺项/过期一目了然);分组排序归 core envEntries 单一真源。 */
export function envView(engine: Engine, extraDecls?: EnvDeclSource[]): EnvView {
  const decls = pluginDecls(engine.stateDir).map((p) => ({ plugin: p.name ?? p.module, enabled: p.enabled, env: p.env }));
  // issue#150:技能 env 声明(无插件命名空间 → scope:shared,键名原样)并入同一聚合面,secret 键按声明打码。
  return { generated_ts: new Date().toISOString(), entries: envEntries(engine.envRows(), [...decls, ...(extraDecls ?? [])]) };
}
