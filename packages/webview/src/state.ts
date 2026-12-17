import { Grants, loadResources, schema, sql, desc, isNotNull, type AssignmentRow, type Engine, type Stage, type TicketRow } from "@cospi/core";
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
  usage: TicketUsage;
}

export interface StageDurationRow {
  ticket_id: string;
  stage: Stage;
  ms: number | null;
}

export interface UsageGroup {
  user: string;
  channel: string;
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

/** Wire shape of one ticket's detail (`Engine.ticketShow`) as the panel renders it. */
export interface TicketDetail {
  ticket: TicketRow | null;
  assignments: AssignmentRow[];
  timeline: TimelineEntry[];
  usage: TicketUsage;
  by_basis: { basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }[];
}

export interface PanelStats {
  tickets: number;
  active: number;
  done_today: number;
  failed: number;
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

/** issue#15 资源面:catalog 覆盖状况,面板「资源」页消费。 */
export interface ResourceSummary {
  total: number;
  assigned: number;
  unassigned: string[];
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

const ACTIVE_STAGES: Stage[] = ["open", "queued", "working"];
const REPORT_PREVIEW = 240;

/** Local calendar day boundary (ms since epoch) for "today" counters. */
function startOfToday(): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function isSameDay(iso: string, sinceMs: number): boolean {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= sinceMs;
}

export function buildState(engine: Engine, ticketId?: string, budgets: BudgetRow[] = [], scope?: { user: string; full: boolean }, piExtensions: PiExtensionView[] = []): PanelState {
  const full = scope?.full ?? true;
  // §33.6 泄漏面:chat/降权主体只见本人票;跨 user 聚合(用量/趋势/事件)对其关闭——panel/admin/legacy 全量。
  const tickets: TicketRow[] = full
    ? engine.listTickets()
    : engine.listTickets(undefined, scope!.user); // 过滤下推 SQL(低危#10):不再被别人的 100 条挤掉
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

  const usageByTicket = new Map<string, TicketUsage>();
  const usageRows = engine.db
    .select({
      ticket: schema.usageLedger.ticket,
      calls: sql<number>`COUNT(*)`,
      tokens_in: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_in}), 0)`,
      tokens_out: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_out}), 0)`,
      cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}), 0)`,
    })
    .from(schema.usageLedger)
    .where(isNotNull(schema.usageLedger.ticket))
    .groupBy(schema.usageLedger.ticket)
    .all() as unknown as (TicketUsage & { ticket: string })[];
  for (const r of usageRows) {
    usageByTicket.set(r.ticket, { calls: r.calls, tokens_in: r.tokens_in, tokens_out: r.tokens_out, cost: r.cost });
  }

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
      user: t.user,
      channel: t.channel,
      alias: t.model_alias,
      env_tier: t.env_tier,
      exec_hint: t.exec_hint,
      created_ts: t.created_ts,
      updated_ts: t.updated_ts,
      report_preview: report.length > REPORT_PREVIEW ? `${report.slice(0, REPORT_PREVIEW)}…` : report,
      report_length: report.length,
      total_ms: sawSpan ? total : null,
      steps,
      usage: usageByTicket.get(t.id) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 },
    };
  });

  const usageSummary0 = engine.usageSummary();
  const usageSummary = full ? usageSummary0 : usageSummary0.filter((g) => g.user === scope!.user);
  const today = startOfToday();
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
    const ownerOk = full || (show.ticket !== null && show.ticket !== undefined && (show.ticket.user === scope!.user || show.ticket.person === scope!.user));
    if (show.ticket && ownerOk) detail = { ...show, ticket: show.ticket };
  }

  // 近 7 日(含今日)逐日成本;本地日界,与水位同一时间语义
  const trendAll = engine.budgetTrend(new Date(today - 6 * 86_400_000).toISOString());
  const trend = full ? trendAll : trendAll.filter((r) => r.user === scope!.user);

  // issue#15 资源面:懒登记(同 wiki 检索的惰性重扫)——扫描结果进 catalog,授权行不动;双向检测随取随算。
  const grants = new Grants(engine.db);
  grants.syncCatalog(loadResources(engine.stateDir).all);
  const catalogIds = grants.resources().map((r) => r.id);
  const unassigned = grants.unassigned().map((r) => r.id);

  return {
    generated_ts: new Date().toISOString(),
    stats: {
      tickets: views.length,
      active: views.filter((t) => ACTIVE_STAGES.includes(t.stage)).length,
      done_today: views.filter((t) => (t.stage === "ready" || t.stage === "ended") && isSameDay(t.updated_ts, today)).length,
      failed: views.filter((t) => t.stage === "failed" && isSameDay(t.updated_ts, today)).length,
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
    budgets: full ? budgets : budgets.filter((b) => b.user === scope!.user),
    budgetTrend: trend,
    // issue#51:piExtensions 与 dangling/triggers 同口径按 full 降权裁剪(§33.6 最小可见面)。
    resources: { total: catalogIds.length, assigned: catalogIds.length - unassigned.length, unassigned, dangling: full ? grants.dangling() : [], piExtensions: full ? piExtensions : [] },
    ...(full ? { triggers: engine.listTriggers(20).map(({ id, ts, source, kind, status, verdict_by, verdict, ticket_id }) => ({ id, ts, source, kind, status, verdict_by, verdict, ticket_id })) } : { triggers: [] }),
    ...(detail ? { detail } : {}),
  };
}
