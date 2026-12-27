// 线格式镜像 @cospi/webview/src/state.ts 的 PanelState,字段名保持一致(改一侧两处同步)。
export type Stage = "open" | "queued" | "working" | "waiting_exec" | "waiting_human" | "ready" | "failed" | "ended" | "reopened";

// issue#104:reopened=终态复活过场(reopenTicket 原子走完,票面不停留),不设看板列;全链看阶段历史。
export const STAGES: Stage[] = ["open", "queued", "working", "waiting_exec", "waiting_human", "ready", "failed", "ended"];

export const STAGE_LABEL: Record<Stage, string> = {
  open: "待处理",
  queued: "排队",
  working: "执行中",
  waiting_exec: "等外部",
  waiting_human: "等人回",
  ready: "就绪",
  failed: "失败",
  ended: "已结束",
  reopened: "已重开",
};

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

/** issue#87 B2 修镜像(与 @cospi/webview/src/state.ts 的 TicketUsageView 同名同形;改一侧两处同步):
 *  两本账分列不混算(#31),未报显式计数不并 0,三态(未报/明确零/未执行)可辨。 */
export interface TicketUsageView {
  settled: TicketUsage | null;
  reported_external: TicketUsage | null;
  unreported_calls: number;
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

/** issue#104 看板筛选(「只看卡住」):Blocked 独立维度行级过滤,与角标同源(t.blocked_reason)。 */
export function filterBoardTickets(list: readonly TicketView[], blockedOnly: boolean): TicketView[] {
  return list.filter((t) => !blockedOnly || t.blocked_reason !== null);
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

/** issue#94 报告渲染面镜像(与 @cospi/webview/src/state.ts 的 ReportView 同名同形;改一侧两处同步)。 */
export interface ReportFindingView {
  claim: string;
  status: string | null;
  evidence: { type: string; ref: string }[];
}

export interface ReportView {
  mode: "verified" | "plain" | "unstructured";
  findings: ReportFindingView[];
  pending: { claim: string; missing: string | null }[];
  raw: string;
}

export interface TicketDetail {
  ticket: { id: string; stage: Stage; title: string; brief: string; report: string | null; user: string; channel: string; created_ts: string; updated_ts: string } | null;
  assignments: { id: string; status: string; created_ts: string; ended_ts: string | null; error: string | null; tokens_in: number; tokens_out: number; cost: number }[];
  timeline: TimelineEntry[];
  usage: TicketUsageView;
  by_basis: { basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }[];
  report_view: ReportView;
}

export interface PanelStats {
  tickets: number;
  active: number;
  done_today: number;
  failed: number;
  failed_total: number;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  cost_external: number;
}

export interface BudgetRow {
  user: string;
  used: number;
  hard: number | null;
  soft: number | null;
}

export interface BudgetTrendRow {
  user: string;
  day: string;
  cost: number;
  calls: number;
}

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

/** issue#15 资源面:悬空 grant(指向已删资源,调用拒绝,不静默)。 */
export interface DanglingGrant {
  subject: string;
  resource_id: string;
  level: string;
}

/** issue#49:已注册 pi 扩展的声明面(来源/目标 alias/readOnlySafe/required/存在状态)。 */
export interface PiExtensionView {
  name: string;
  source: string;
  aliases: string[];
  readOnlySafe: boolean;
  required: boolean;
  enabled: boolean;
  present: boolean;
}

/** issue#97:资源目录行镜像(与 @cospi/webview/src/state.ts 的 ResourceEntry 同名同形;改一侧两处同步)。 */
export interface ResourceEntry {
  id: string;
  type: string;
  /** categoryOf 归一后的分类(声明缺/词表外 = uncategorized 兜底)。 */
  category: string;
  /** issue#113 #4 人话面:title/description 来自声明面;id 降为副文本。 */
  title: string | null;
  description: string | null;
}

/** issue#113 #7 当前登录人(名/票面 scope/身份来源;镜像 state.ts PanelMe)。 */
export interface PanelMe {
  user: string;
  scope: string;
  source: string;
}

/** issue#113 #8 员工档案(soul.md/AGENTS.md 只读热读;null=文件不在;镜像 state.ts PanelProfile)。 */
export interface PanelProfile {
  soul: string | null;
  agents: string | null;
}

/** issue#113 #5 运行文件树节点(目录可折叠;slice 语义=顶层条目数)。 */
export interface FileNode {
  name: string;
  path: string;
  dir: boolean;
  children: FileNode[];
}

/** 路径列表 → 目录树(同一前缀只建一次;分隔符归一 /)。 */
export function buildFileTree(files: readonly { path: string }[]): FileNode[] {
  const root: FileNode[] = [];
  const byPath = new Map<string, FileNode>();
  const paths = files.map((f) => f.path.replace(/\\/g, "/")).sort();
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    let level = root;
    let prefix = "";
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i]!;
      prefix = prefix ? `${prefix}/${name}` : name;
      const dir = i < parts.length - 1;
      let node = byPath.get(prefix);
      if (!node) {
        node = { name, path: prefix, dir, children: [] };
        byPath.set(prefix, node);
        level.push(node);
      }
      level = node.children;
    }
  }
  return root;
}

/** 子树文件数(树化后不丢文件:Σ 顶层 countFiles === files.length)。 */
export function countFiles(node: FileNode): number {
  return node.dir ? node.children.reduce((n, c) => n + countFiles(c), 0) : 1;
}

/** 展开集扁平化为可见行(折叠目录只出一行;缩进=depth)。 */
export function flattenTree(nodes: readonly FileNode[], open: ReadonlySet<string>, depth = 0): { node: FileNode; depth: number }[] {
  const rows: { node: FileNode; depth: number }[] = [];
  for (const node of nodes) {
    rows.push({ node, depth });
    if (node.dir && open.has(node.path)) rows.push(...flattenTree(node.children, open, depth + 1));
  }
  return rows;
}

/** issue#15 资源面:catalog 覆盖状况,「资源」页消费。 */
export interface ResourceSummary {
  total: number;
  assigned: number;
  unassigned: string[];
  /** issue#97:catalog 资源目录行带分类(资源 Tab 按分类分组)。 */
  resources: ResourceEntry[];
  dangling: DanglingGrant[];
  piExtensions: PiExtensionView[];
}

export interface EventRow {
  id: number;
  ts: string;
  type: string;
  subject: string | null;
  data: unknown;
}

export interface StageDurationRow {
  ticket_id: string;
  stage: Stage;
  ms: number | null;
}

/** issue#241 票树一行(镜像 @cospi/webview/src/state.ts 的 TreeMemberView,改一侧两处同步):每子 stage + 每子两本账成本 + 逐 stage 耗时。 */
export interface TreeMemberView {
  id: string;
  parent_id: string | null;
  /** 距根票的层深(根=0)。 */
  depth: number;
  stage: Stage;
  title: string;
  user: string;
  /** 该票 settled 本账成本(元;外报单列在 cost_external,两本账不并账)。 */
  cost: number;
  cost_external: number;
  /** 该票台账行数(两本账合计;只作对照)。 */
  calls: number;
  /** 该票逐 stage 耗时(ms;null=该段耗时未知,不伪 0)。 */
  steps: StageStep[];
  /** 该票各段耗时之和(null=一段都算不出来)。 */
  total_ms: number | null;
}

/** issue#241 票树(父子链)线格式(镜像 state.ts 的 TreeView,改一侧两处同步)。 */
export interface TreeView {
  generated_ts: string;
  /** 查询锚点(点开的票;可以是树里任意一层)。 */
  ticket: string;
  /** 锚点所在树的根票 id。 */
  root: string;
  /** 锚点距根的层深(根=0)。 */
  depth: number;
  members: TreeMemberView[];
  /** 成员数超上限 = 树被截断展示(不是"没有子票")。 */
  truncated: boolean;
}

/** 审批行镜像(与 @cospi/webview/src/state.ts 的 ApprovalRow 同名同形;改一侧两处同步)。 */
export interface ApprovalRow {
  id: string;
  kind: string;
  person_id: string;
  path: string;
  status: string;
  created_ts: string;
}

/** issue#117 子 agent 管理面行(镜像 @cospi/webview/src/state.ts 的 AgentRow,改一侧两处同步)。 */
export interface AgentCardView {
  name?: string;
  endpoint: string;
  auth: string;
  modelTier?: string;
  version?: string;
  budgetCap?: number;
  priority?: number;
}

export interface AgentRow {
  id: string;
  family: string;
  provides: string[];
  state: "enabled" | "paused" | "retired";
  card?: AgentCardView;
  /** herdr 三态 + 生命周期态:working/stuck/idle/paused/retired。 */
  triage: "working" | "stuck" | "idle" | "paused" | "retired";
  detail: string;
  lastSeen: string | null;
  spend: number;
  budgetCap: number | null;
  budgetUse: number | null;
  stats: { tickets: number; cost: number; done: number; failed: number; successRate: number };
}

export interface PanelState {
  /** issue#77 审批面:admin/panel 视角才有数据(服务端按 principal 出面)。 */
  approvals?: { pending: ApprovalRow[]; stuck: ApprovalRow[] };
  /** issue#81:对外宣告地址(与 state.ts 同名同形)。 */
  public_url?: string;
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
  /** issue#113 #7 当前登录人(服务端按 principal 出)。 */
  me?: PanelMe;
  /** issue#113 #8 员工档案(soul.md/AGENTS.md)。 */
  profile?: PanelProfile;
  /** issue#117 子 agent 管理面(full 主体才出;服务端按 principal 出面)。 */
  agents?: AgentRow[];
}

/** 401 = 未登录(面板 HTML 壳豁免,数据面要 cookie/Bearer)。 */
export class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized");
  }
}

/** issue#77:审计包导出 URL(M10 契约不动,面板票行/详情直接给入口,不再手拼 URL)。 */
export function auditUrl(ticket: string, format: "json" | "jsonl"): string {
  return `/panel/audit?ticket=${encodeURIComponent(ticket)}&format=${format}`;
}

/** issue#84:审计包 jsonl 文本地址(查看器渲染「审计行」用;导出深链另走 auditUrl)。 */
export function auditTextUrl(ticket: string): string {
  return `/panel/audit?ticket=${encodeURIComponent(ticket)}&format=jsonl`;
}

// ---------- 投递账(产物投递账,只读渲染层;数据源 = /panel/audit,auditBundle 同源) ----------

/** 投递账一行 = 一条投递记录(产物 → 目标):一条产物投了哪些目标、哪些没投、投了几次,在此分列可辨。 */
export interface DeliverRow {
  /** 产物引用(asset key) */
  artifact: string;
  /** 投递目标("" = 不指向具体目标) */
  target: string;
  /** 哪个派遣投的("" = 票级关联,不经派遣) */
  assignment: string;
  /** deliver_report 队列态(pending/running/done/failed);null = 无投递效果(没投) */
  effect: string | null;
  /** 投递尝试次数(>1 = 重投) */
  attempts: number;
  /** im 出站回执:sent = 已发,claim = 占位(在途),none = 无回执 */
  notify: "sent" | "claim" | "none";
  /** 投递状态:delivered = 已投,inflight = 在途,failed = 投递失败,none = 未投 */
  state: "delivered" | "inflight" | "failed" | "none";
}

/** /panel/audit?format=json 回包里投递账要用的三类行(镜像 Engine.auditBundle;缺类 = 空集,不当错误)。
 *  各型 ≤500 条由服务端 clamp(面板 5 秒轮询 + 429 限流 ⇒ 每请求全表扫的读面带份数上限,与 /panel/audit 的 events.slice(0,500) 同口径)。 */
export interface AuditBundleView {
  artifact_links?: { assignment_id: string; artifact_ref: string; target: string; ticket_id: string }[];
  im_notify?: { ticket_id: string; assignment_id: string; sent_ts: string | null; claim_ts: string | null }[];
  effects?: { kind: string; payload: string; status: string; attempts: number; once_key: string | null }[];
}

/** 投递账装配(纯函数,可测):产物关联行 × deliver_report 队列行 × im 回执 → 一行一投递记录。
 *  归属:effects 只看 kind=deliver_report(launch_worker 等不是投递回执);队列行按 payload.assignmentId 与关联行对齐,
 *  payload 坏 JSON/缺键时退回 once_key `deliver:<ticket>:<assignment>` 两段键反查(与 effects.once_key 幂等键同形,不混 actionRef: 词表)。
 *  状态:回执 sent_ts 在 或 队列行 done ⇒ 已投;failed ⇒ 失败;其余有行 ⇒ 在途;无行无回执 ⇒ 未投。 */
export function buildDeliverRows(b: AuditBundleView): DeliverRow[] {
  const links = b.artifact_links ?? [];
  const notifies = b.im_notify ?? [];
  const effects = (b.effects ?? []).filter((e) => e.kind === "deliver_report");
  const effectFor = (ticketId: string, asg: string) =>
    effects.find((e) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(e.payload);
      } catch { /* 坏 payload = 不猜 */ }
      if (payload && typeof payload === "object" && "assignmentId" in payload) return payload.assignmentId === asg;
      return e.once_key === `deliver:${ticketId}:${asg}`;
    }) ?? null;
  return links.map((l) => {
    const ef = l.assignment_id ? effectFor(l.ticket_id, l.assignment_id) : null;
    const nt = notifies.find((n) => n.assignment_id === l.assignment_id) ?? null;
    const state: DeliverRow["state"] = nt?.sent_ts || ef?.status === "done" ? "delivered" : ef?.status === "failed" ? "failed" : ef || nt ? "inflight" : "none";
    return {
      artifact: l.artifact_ref,
      target: l.target,
      assignment: l.assignment_id,
      effect: ef?.status ?? null,
      attempts: ef?.attempts ?? 0,
      notify: !nt ? "none" : nt.sent_ts ? "sent" : "claim",
      state,
    };
  });
}

/** 投递账取数口(GET /panel/audit?ticket=&format=json):点开票详情时拉一次,不在 5 秒轮询里(与 fetchTree 同形,避开 429 退让与全表扫)。 */
export async function fetchDeliver(ticket: string): Promise<DeliverRow[]> {
  const r = await fetch(`/panel/audit?ticket=${encodeURIComponent(ticket)}&format=json`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/audit ${r.status}`);
  return buildDeliverRows((await r.json()) as AuditBundleView);
}

/** issue#84:report 全文线格式(GET /panel/report 契约 {ticket,text};查无票 404 {error})。 */
export interface ReportText {
  ticket: string;
  text: string;
}

/** issue#84:drift 全量 diff 线格式(GET /panel/drift 契约 {ticket,diff,files};镜像 @cospi/webview/src/state.ts DriftSnapshotView,改一侧两处同步)。 */
export interface DriftSnapshotView {
  ticket: string;
  diff: string;
  files: { path: string; status: string }[];
}

/** issue#84:事件表「加载更多」游标页线格式(镜像 state.ts EventsPage;since=已加载最早一条 id,向更旧翻页)。 */
export interface EventsPage {
  events: EventRow[];
  nextSince: number;
  eof: boolean;
}

/** issue#84:report 全文查看器数据源(截断预览点开取全文)。 */
export async function fetchReport(ticket: string): Promise<ReportText> {
  const r = await fetch(`/panel/report?ticket=${encodeURIComponent(ticket)}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/report ${r.status}`);
  return (await r.json()) as ReportText;
}

/** issue#84:drift 全量 diff 查看器数据源(SSE 快照里 truncated 的走这里)。 */
export async function fetchDrift(ticket: string): Promise<DriftSnapshotView> {
  const r = await fetch(`/panel/drift?ticket=${encodeURIComponent(ticket)}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/drift ${r.status}`);
  return (await r.json()) as DriftSnapshotView;
}

/** issue#241:票树(父子链)取数口(GET /panel/tree?ticket=)。点开票详情时拉一次,不在 5 秒轮询里,不给 429 加量。 */
export async function fetchTree(ticket: string): Promise<TreeView> {
  const r = await fetch(`/panel/tree?ticket=${encodeURIComponent(ticket)}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/tree ${r.status}`);
  return (await r.json()) as TreeView;
}

/** issue#84:事件表「加载更多」(GET /panel/events?since=&limit=;since= 游标(不含)向更旧翻页)。 */
export async function fetchEventsPage(since: number, limit = 100): Promise<EventsPage> {
  const r = await fetch(`/panel/events?since=${since}&limit=${limit}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/events ${r.status}`);
  return (await r.json()) as EventsPage;
}

// ---------- issue#84 §6 终态回溯 / §7 注册盘点(线格式镜像 @cospi/webview/src/state.ts,改一侧两处同步) ----------

export interface HistoryEntry {
  id: string;
  title: string | null;
  stage: string | null;
  user: string | null;
  channel: string | null;
  created_ts: string | null;
  updated_ts: string | null;
  source: "db" | "archive";
  archived: boolean;
  report_length: number;
}

export interface HistoryResult {
  entries: HistoryEntry[];
  total: number;
}

export interface ArchivePreview {
  ticket: string;
  diff: string;
  files: { path: string; size: number; sha256: string }[];
}

export interface CronEntry {
  name: string;
  plugin: string | null;
  every_s: number | null;
  schedule: string | null;
  next_ts: string | null;
  source: "plugin" | "hook" | "scheduler";
  /** issue#97 分类归属 = 来源插件/资源的 category(categoryOf 归一;缺/词表外 = uncategorized 兜底,下同)。 */
  category: string;
}

export interface TriggerEntry {
  source: string;
  kind: string;
  counts: Record<string, number>;
  last_ts: string | null;
  last_verdict_by: string | null;
  last_verdict: string | null;
  /** issue#97:触发来源按名归属到来源插件/资源;对不上声明面 = uncategorized(不硬猜)。 */
  category: string;
}

export interface HookEntry {
  name: string;
  events: string[];
  schedule: string | null;
  permissions: string[];
  active: boolean;
  source: "hook" | "plugin";
  /** issue#97 分类归属:plugin 行 = 来源插件 category;hook 行 = HOOK.md 声明 category。 */
  category: string;
}

export interface ChannelEntry {
  name: string;
  module: string;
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

/** issue#84 §6:终态回溯检索(GET /panel/history?ticket=&stage=&since=&until=&limit=)。 */
export async function fetchHistory(q: { ticket?: string; stage?: string; since?: string; until?: string; limit?: number } = {}): Promise<HistoryResult> {
  const p = new URLSearchParams();
  if (q.ticket) p.set("ticket", q.ticket);
  if (q.stage) p.set("stage", q.stage);
  if (q.since) p.set("since", q.since);
  if (q.until) p.set("until", q.until);
  if (q.limit) p.set("limit", String(q.limit));
  const r = await fetch(`/panel/history?${p.toString()}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/history ${r.status}`);
  return (await r.json()) as HistoryResult;
}

/** issue#84 §6:GC 归档补丁全文(GET /panel/history?archive=<id>;查无 404 {error})。 */
export async function fetchArchivePreview(ticket: string): Promise<ArchivePreview> {
  const r = await fetch(`/panel/history?archive=${encodeURIComponent(ticket)}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/history archive ${r.status}`);
  return (await r.json()) as ArchivePreview;
}

/** issue#84 §7:注册盘点(GET /panel/registry;cron/trigger/hook/channel 四类只读聚合)。 */
export async function fetchRegistry(): Promise<RegistryView> {
  const r = await fetch("/panel/registry");
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/registry ${r.status}`);
  return (await r.json()) as RegistryView;
}

/** issue#101 env 条目线格式(镜像 @cospi/core envdecl.ts 的 EnvEntryView,改一侧两处同步;值零明文)。 */
export interface EnvEntryView {
  key: string;
  name: string;
  plugin: string | null;
  scope: "private" | "shared" | "legacy";
  declared: boolean;
  required: boolean;
  secret: boolean;
  desc: string | null;
  set: boolean;
  hint: string | null;
  updated_ts: string | null;
  expires_ts: string | null;
  expired: boolean;
  remaining_ms: number | null;
}

/** issue#101 面板 env 聚合(镜像 @cospi/webview/src/state.ts 的 EnvView,改一侧两处同步)。 */
export interface EnvView {
  generated_ts: string;
  entries: EnvEntryView[];
}

/** issue#101 env 清单(GET /panel/env:清单/残影/作用域/必填/过期状态;secret 全打码零明文)。 */
export async function fetchEnvView(): Promise<EnvView> {
  const r = await fetch("/panel/env");
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/env ${r.status}`);
  return (await r.json()) as EnvView;
}

/** issue#101 设置 env(POST /panel/env;secret 永不回显明文,响应只给残影/打码)。 */
export async function setEnv(key: string, value: string, expires?: string): Promise<{ ok: boolean; hint?: string; error?: string }> {
  const r = await fetch("/panel/env", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, value, ...(expires ? { expires } : {}) }),
  });
  return (await r.json()) as { ok: boolean; hint?: string; error?: string };
}

/** issue#101 删除 env(DELETE /panel/env)。 */
export async function rmEnv(key: string): Promise<void> {
  await fetch(`/panel/env?key=${encodeURIComponent(key)}`, { method: "DELETE" });
}

/** issue#150 面板「技能」tab(镜像 @cospi/webview/src/index.ts 的 PanelSkillsView 等;改一侧两处同步)。 */
export interface PanelSkillEnvRequirement {
  key: string;
  required: boolean;
  secret: boolean;
  set: boolean;
}
export interface PanelSkillRow {
  name: string;
  description: string;
  category: string;
  scope: string | null;
  relPath: string;
  version: string | null;
  sha256: string | null;
  source: string | null;
  env: PanelSkillEnvRequirement[];
  /** grant 覆盖(谁可用):subject=票面上的 person/组名,level=read|use(镜像 server 侧;改一侧两处同步)。 */
  grants: { subject: string; level: string }[];
}
export interface PanelSkillsView {
  generated_ts: string;
  installed: PanelSkillRow[];
  hint?: string;
}
export interface PanelMarketRow {
  name: string;
  description: string;
  category: string;
  version: string;
  installed: boolean;
  updatable: boolean;
}
export interface PanelMarketView {
  source: string;
  entries: PanelMarketRow[];
  error?: string;
}

/** 已装技能清单(按票面过滤;env 需求只给键名+设/未设,值零明文)。 */
export async function fetchSkills(): Promise<PanelSkillsView> {
  const r = await fetch("/panel/skills");
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/skills ${r.status}`);
  return (await r.json()) as PanelSkillsView;
}

/** 市场浏览(搜索/分类过滤;安装/更新/移除是 admin 写)。 */
export async function fetchSkillMarket(q: { search?: string; category?: string; source?: string } = {}): Promise<PanelMarketView> {
  const qs = new URLSearchParams();
  if (q.search) qs.set("search", q.search);
  if (q.category) qs.set("category", q.category);
  if (q.source) qs.set("source", q.source);
  const tail = qs.toString();
  const r = await fetch(`/panel/skills/market${tail ? `?${tail}` : ""}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/skills/market ${r.status}`);
  return (await r.json()) as PanelMarketView;
}

/** issue#153:插件页面区域(插件 api.page 声明;panel iframe 渲染,默认不发 Bearer)。 */
export interface PanelPluginPage {
  plugin: string;
  name: string;
  title: string;
  path: string;
}

export async function fetchPluginPages(): Promise<PanelPluginPage[]> {
  const r = await fetch("/panel/plugins/pages");
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/plugins/pages ${r.status}`);
  return ((await r.json()) as { pages?: PanelPluginPage[] }).pages ?? [];
}

/** 技能操作(install/update/remove 以及 grant-add/grant-remove;admin 门,非 admin 403 → 返回 error 文案)。 */
export async function skillAction(body: { op: "install" | "update" | "remove" | "grant-add" | "grant-remove"; name: string; source?: string; subject?: string; level?: "read" | "use" }): Promise<{ ok?: boolean; error?: string; installed?: string[]; removed?: string[]; kept?: string[]; message?: string }> {
  const r = await fetch("/panel/skills", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json()) as { ok?: boolean; error?: string; installed?: string[]; removed?: string[]; kept?: string[]; message?: string };
}

/** issue#117 子 agent 生命周期操作(POST /v1/admin/agents/lifecycle;retire=摘牌+存量票迁移,调用方先确认)。 */
export async function agentLifecycle(id: string, action: "pause" | "resume" | "retire"): Promise<{ ok: boolean; error?: string; migrated?: number }> {
  const r = await fetch("/v1/admin/agents/lifecycle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, action }),
  });
  if (r.status === 401) throw new UnauthorizedError();
  return (await r.json()) as { ok: boolean; error?: string; migrated?: number };
}

/** issue#77 审批面:curate→review 的批准/拒绝(破坏性四档同通道;admin 视角)。 */
export async function reviewPending(id: string, decision: "approve" | "reject", by = "panel"): Promise<boolean> {
  const r = await fetch("/v1/admin/workspace/review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, decision, by }),
  });
  return r.ok;
}

/** issue#96 问一问回包线格式(镜像 @cospi/webview/src/ask.ts 的 AskResult,改一侧两处同步)。 */
export interface AskResult {
  ticket_id: string;
  stage: Stage;
  refused: boolean;
  /** 结论全文(=票报告同文;拒绝=结构化拒绝+可行动原因;失败=错误态一行)。 */
  conclusion: string;
}

/** issue#96 问一问:POST /panel/ask {text}——建票(purpose=analysis,归属提问者)当轮执行,结论挂票下回贴。 */
export async function submit(text: string): Promise<AskResult> {
  const r = await fetch("/panel/ask", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (r.status === 401) throw new UnauthorizedError();
  const body = (await r.json()) as AskResult & { error?: string };
  if (!r.ok) throw new Error(body.error ?? `panel/ask ${r.status}`);
  return body;
}

/** issue#112 一次性登录票兑换/配对/受邀认领(匿名口;成功=Set-Cookie 落设备票,票即焚)。 */
export interface LoginResult {
  ok: boolean;
  user?: string;
  scope?: string;
  error?: string;
}

async function postAuth(path: string, body: Record<string, string>): Promise<LoginResult> {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json()) as { ok?: boolean; user?: string; scope?: string; error?: string };
  return r.ok ? { ok: true, user: j.user, scope: j.scope } : { ok: false, error: j.error ?? `兑换失败(${r.status})` };
}

export async function exchangeLogin(code: string): Promise<LoginResult> {
  return postAuth("/v1/auth/exchange", { code });
}

/** remember=勾选「记住此设备 30 天」:发 720h 设备票;不勾=10 分钟会话票(过期即 401,不再静默空转到 30 天)。 */
export async function pairLogin(code: string, remember = false): Promise<LoginResult> {
  return postAuth("/v1/auth/pair", { code, ...(remember ? { remember: "true" } : {}) });
}

export async function claimInvite(code: string, person: string, remember = false): Promise<LoginResult> {
  return postAuth("/v1/auth/claim", { code, person, ...(remember ? { remember: "true" } : {}) });
}

/** issue#161:本地 passkey(WebAuthn)注册/登录——仅 http://localhost:<port> 可用(RP ID=localhost)。 */
export async function passkeyRegisterOptions(person: string): Promise<Record<string, unknown>> {
  const r = await fetch("/v1/auth/passkey/register/options", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ person }) });
  const j = (await r.json()) as Record<string, unknown>;
  if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : `passkey options ${r.status}`);
  return j;
}

export async function passkeyRegisterVerify(person: string, response: unknown): Promise<LoginResult> {
  const r = await fetch("/v1/auth/passkey/register/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ person, response }) });
  const j = (await r.json()) as { ok?: boolean; error?: string };
  return r.ok && j.ok ? { ok: true } : { ok: false, error: j.error ?? `passkey verify ${r.status}` };
}

export async function passkeyLoginOptions(person?: string): Promise<Record<string, unknown>> {
  const r = await fetch("/v1/auth/passkey/login/options", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(person ? { person } : {}) });
  const j = (await r.json()) as Record<string, unknown>;
  if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : `passkey options ${r.status}`);
  return j;
}

export async function passkeyLoginVerify(response: unknown): Promise<LoginResult> {
  const r = await fetch("/v1/auth/passkey/login/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response }) });
  const j = (await r.json()) as { ok?: boolean; user?: string; scope?: string; error?: string };
  return r.ok && j.ok ? { ok: true, user: j.user, scope: j.scope } : { ok: false, error: j.error ?? `passkey login ${r.status}` };
}

/**
 * issue#260 登录面清单:登录页该渲染哪些登录入口,由后端答(GET /panel/login),UI 只渲染结果。
 * 形状镜像 @cospi/webview/src/index.ts 的同名接口(那边恒答 `local`,这里可缺:问不到 = 当作没有),改一侧两处同步。
 */
export interface PanelLoginView {
  /** true=这台部署配了 oidc.json ⇒ OIDC 主 CTA 上板;false/问不到=这条门不存在。 */
  oidc: boolean;
  /** OIDC 授权入口前缀;`oidc:false` 时后端不给,按钮也就不渲染。 */
  oidc_url?: string;
  /**
   * issue#277 本机免登录门此刻存不存在(环回绑定 ∧ 名单里有那把会话票 ∧ 名单 0600)。
   * 缺省/`false` 同档 = 这条门不存在 ⇒ 登录页不渲染免登录 CTA,也不自己从主机名猜「这台部署大概有免登录」。
   */
  local?: boolean;
}

/** 每请求现读,HTTP 响应也不落缓存:热改 oidc.json 刷新即见,不留「改了但缓存里还写着开过」的口子。 */
export async function fetchLoginView(): Promise<PanelLoginView> {
  const r = await fetch("/panel/login", { cache: "no-store" });
  if (!r.ok) return { oidc: false, local: false };
  return (await r.json()) as PanelLoginView;
}

/**
 * issue#277 本机免登录:POST /v1/auth/local 把「本机那把会话票」换成 cospi_token cookie(免的是每次抄凭据)。
 * 这条面只在环回监听上存在(非环回 404),所以能不能点由 `fetchLoginView` 的 `local` 决定,不由 UI 猜。
 */
export async function localLogin(): Promise<{ ok: boolean; error?: string }> {
  const r = await fetch("/v1/auth/local", { method: "POST", cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as { error?: string };
  return r.ok ? { ok: true } : { ok: false, error: j.error ?? `local login ${r.status}` };
}

/** issue#112 已信任设备面(admin):票面=设备(cookie 本体);吊销即 401。 */
export interface DeviceRow {
  token: string;
  user: string;
  scope: string;
  label: string | null;
  created_ts: string | null;
}

export async function fetchDevices(): Promise<DeviceRow[]> {
  const r = await fetch("/v1/admin/tokens");
  if (!r.ok) throw new Error(`devices ${r.status}`);
  return (await r.json()) as DeviceRow[];
}

export async function revokeDevice(who: string): Promise<void> {
  const r = await fetch("/v1/admin/tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke", who }) });
  if (!r.ok) throw new Error(`revoke ${r.status}`);
}

/** issue#112 受邀邀请面(owner 生成;认领码一次性+10 分钟,重发废旧)。 */
export interface InviteRow {
  code: string;
  external_id: string;
  expires_ts: string;
}

export async function fetchInvites(): Promise<InviteRow[]> {
  const r = await fetch("/v1/admin/invites");
  if (!r.ok) throw new Error(`invites ${r.status}`);
  return (await r.json()) as InviteRow[];
}

export async function issueInvite(externalId: string): Promise<InviteRow & { link: string }> {
  const r = await fetch("/v1/admin/invites", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ external_id: externalId }) });
  if (!r.ok) throw new Error(`invite ${r.status}`);
  return (await r.json()) as InviteRow & { link: string };
}

/**
 * issue#260 成员管理面(POST /v1/admin/identity 的五个 op)。
 * 成员档案真源=`person` 表,`identity` 表只做绑定 ⇒ 这里只搬运后端给的结果,不在面板里判权限。
 */

/** 成员角色词表(镜像 `packages/core/src/engine.ts` 的 `Engine.PERSON_ROLES`,改一侧两处同步):非 admin 一律按 chat 档。 */
export const PERSON_ROLES = ["admin", "user"] as const;

export type PersonRole = (typeof PERSON_ROLES)[number];

export interface PersonRow {
  id: string;
  display: string | null;
  /** 角色词表只有 admin|user 两档,与票面档位同源。 */
  role: string;
}

export interface IdentityBinding {
  provider: string;
  external_id: string;
  /** null=还没认领(挂在待认领清单上)。 */
  person_id: string | null;
  claimed_ts: string | null;
  revoked_ts: string | null;
}

export interface PendingIdentity {
  provider: string;
  external_id: string;
  note: string | null;
}

/** 成员名册 = op:"list" 的一次回包(成员 ∪ 已绑定身份 ∪ 待认领)。 */
export interface IdentityRoster {
  persons: PersonRow[];
  identities: IdentityBinding[];
  pending: PendingIdentity[];
}

/** 五个 op 同一条口;非 2xx 一律把后端 `error` 原样抛给调用方(不静默当成功)。 */
async function identityOp(body: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await fetch("/v1/admin/identity", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* 非 JSON 错误体按状态码处理 */
  }
  if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : `identity ${r.status}`);
  return j;
}

export async function fetchRoster(): Promise<IdentityRoster> {
  const j = await identityOp({ op: "list" });
  return {
    persons: (j.persons ?? []) as PersonRow[],
    identities: (j.identities ?? []) as IdentityBinding[],
    pending: (j.pending ?? []) as PendingIdentity[],
  };
}

/** 建成员:重名幂等但不静默,`existed:true` 要原样报给操作者。 */
export async function createPerson(person: string, role: string, display?: string): Promise<{ existed: boolean }> {
  const j = await identityOp({ op: "person", person, role, ...(display ? { display } : {}) });
  return { existed: j.existed === true };
}

/** 改角色:从 admin 降下来时后端当场吊销该成员名下 admin 档票面,回包带 `revoked` 清单。 */
export async function setPersonRole(person: string, role: string): Promise<{ revoked: string[] }> {
  const j = await identityOp({ op: "role", person, role });
  return { revoked: (j.revoked ?? []) as string[] };
}

/** 发认领码:一次性 + 10 分钟,重发即废旧码(与 `cospi identity issue` 同一条口)。 */
export async function issueClaim(provider: string, externalId: string): Promise<{ code: string; expiresTs: string }> {
  const j = await identityOp({ op: "issue", provider, external_id: externalId });
  return { code: String(j.code ?? ""), expiresTs: String(j.expiresTs ?? "") };
}

/** 绑身份:认领码一次性 + 10 分钟;非管理档只许绑本人。 */
export async function bindIdentity(code: string, person: string): Promise<void> {
  await identityOp({ op: "bind", code, person });
}

export async function unbindIdentity(provider: string, externalId: string): Promise<void> {
  await identityOp({ op: "revoke", provider, external_id: externalId });
}

/**
 * 跨身份只读权限项(read.all)的持有行:一条 = 一行 resource_grant(subject → perm:read.all)。
 * 线格式镜像 /v1/admin/permissions 的回包(改一侧两处同步):`granted_by`=谁给的,`expires_ts`=何时过期。
 */
export interface ReadAllHolder {
  subject: string;
  level: "read" | "use";
  granted_by: string | null;
  granted_ts: string;
  /** null = 不过期。 */
  expires_ts: string | null;
  /** 此刻是否还在效(过期行照列,但已不生效)。 */
  active: boolean;
}

export async function fetchReadAll(): Promise<ReadAllHolder[]> {
  const r = await fetch("/v1/admin/permissions");
  if (!r.ok) throw new Error(`permissions ${r.status}`);
  const body = (await r.json()) as { holders?: ReadAllHolder[] };
  return body.holders ?? [];
}

export async function grantReadAll(subject: string, expires?: string): Promise<void> {
  const body: Record<string, string> = { action: "grant", subject };
  if (expires) body.expires = expires;
  const r = await fetch("/v1/admin/permissions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`grant ${r.status}`);
}

export async function revokeReadAll(subject: string): Promise<void> {
  const r = await fetch("/v1/admin/permissions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke", subject }) });
  if (!r.ok) throw new Error(`revoke ${r.status}`);
}

/**
 * issue#255 按人委托:一条 = 一行 resource_grant(subject=读者 → perm:read.person:<被读者>)。
 * 与 perm:read.all 同一条子句,只是范围收到**一个人**;非管理档只看得见自己名下的(= 谁能读我的)。
 * 线格式镜像 /v1/delegations 的回包(改一侧两处同步)。
 */
export interface DelegationRow {
  subject: string;
  /** 被读者 = 数据属于谁。 */
  person: string;
  level: "read" | "use";
  granted_by: string | null;
  granted_ts: string;
  /** null = 不过期。 */
  expires_ts: string | null;
  /** 此刻是否还在效(过期行照列,但已不生效)。 */
  active: boolean;
}

export async function fetchDelegations(): Promise<DelegationRow[]> {
  const r = await fetch("/v1/delegations");
  if (!r.ok) throw new Error(`delegations ${r.status}`);
  const body = (await r.json()) as { delegations?: DelegationRow[] };
  return body.delegations ?? [];
}

/**
 * 一条委托的两档:read = 放开「看」(跨身份只读),use = 放开「动手」(流转 / 审批回复 / 派单)。
 * 只持 read 只许读;要让人动手必须给 use。
 */
export type DelegationTier = "read" | "use";

/** person 缺省 = 放开**我自己**的数据;写别人的名字要管理档,否则 403。 */
export async function grantDelegation(subject: string, person?: string, expires?: string, tier: DelegationTier = "read"): Promise<void> {
  const body: Record<string, string> = { action: "grant", subject, level: tier };
  if (person) body.person = person;
  if (expires) body.expires = expires;
  const r = await fetch("/v1/delegations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`grant ${r.status}`);
}

export async function revokeDelegation(subject: string, person: string): Promise<void> {
  const r = await fetch("/v1/delegations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke", subject, person }) });
  if (!r.ok) throw new Error(`revoke ${r.status}`);
}

export async function login(token: string): Promise<boolean> { const r = await fetch("/v1/auth", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ token }),
});
return r.ok; }

export async function fetchState(ticket?: string): Promise<PanelState> {
  const url = ticket ? `/panel/state?ticket=${encodeURIComponent(ticket)}` : "/panel/state";
  // 401 风暴止血:会话过期后 30s 兜底 timer + SSE 事件触发的刷新,60s 窗内超过 10 次就不再打服务器(与 detail 抽屉同一把 graceOk)。
  if (!graceOk(`state:${url}`)) throw new UnauthorizedError();
  const r = await fetch(url);
  if (r.status === 401) throw new UnauthorizedError();
  if (r.status === 403) throw new Error(`panel/state ${r.status}(无本人切面,非权威)`);
  if (!r.ok) throw new Error(`panel/state ${r.status}`);
  return (await r.json()) as PanelState;
}

/** 401/403 冷却:同一 key 每 60s 窗口 ≤10 请求(面板常驻每 250ms debounce + 30s 兜底 timer,会话过期后不再 20 tab 量级白打;403 与 500 同形走 error)。 */
const grace = new Map<string, { until: number; n: number }>();
function graceOk(key: string): boolean {
  const now = Date.now();
  let hit = grace.get(key);
  if (!hit || hit.until <= now) {
    grace.clear(); // 窗口滚动即清空:与 /v1/exec 同纪律,重复请求不会棘轮
    hit = { until: now + 60_000, n: 1 };
    grace.set(key, hit);
    return true;
  }
  if (hit.n >= 10) return false;
  hit.n++;
  return true;
}

/**
 * issue#92 票详情取数编排:详情恒属当前选中票——切票/关闭立即清旧值(加载态,不留上一票),
 * 迟到响应按序号作废(A/B 逆序返回不得覆盖),整板刷新带当前票重拉(抽屉打开中
 * 执行中→就绪 要同步出报告)。纯编排不绑 React,回归测试可直接驱动延迟响应。
 */
export interface DetailLoader {
  select(ticket: string | null): void;
  /** 整板刷新完成:快照已带当前选中票详情则直接采信,否则按票重拉。 */
  refreshed(snapshot: PanelState): void;
}

export function createDetailLoader(load: (ticket: string) => Promise<PanelState>, emit: (detail: PanelState | null) => void): DetailLoader {
  let seq = 0;
  let selected: string | null = null;
  const pull = (): void => {
    const ticket = selected;
    if (!ticket) return;
    // 会话过期后详情抽屉也停cooldown内不再白打(与 fetchState 同一把 graceOk,窗口 60s×10)。
    if (!graceOk(`detail:${ticket}`)) return;
    const mine = ++seq;
    load(ticket).then(
      (s) => {
        if (mine === seq && selected === ticket) emit(s);
      },
      () => {
        if (mine === seq && selected === ticket) emit(null);
      },
    );
  };
  return {
    select(ticket) {
      selected = ticket;
      seq++;
      emit(null);
      pull();
    },
    refreshed(snapshot) {
      if (!selected) return;
      if (snapshot.detail?.ticket?.id === selected) {
        seq++;
        emit(snapshot);
      } else {
        pull();
      }
    },
  };
}

/**
 * SSE 域事件 + 轮询兜底。服务端发的是具名事件 `event: domain`,`onmessage` 只收未命名事件,
 * 必须显式 addEventListener;SSE 事件密集时合并成一次整板刷新(250ms 窗口),
 * 避免每条域事件都重建一次 /panel/state 导致面板卡顿。
 */
export function subscribeRefresh(onChange: () => void): () => void {
  const es = new EventSource("/panel/events");
  let pending: ReturnType<typeof setTimeout> | null = null;
  const schedule = (): void => {
    if (pending !== null) return;
    pending = setTimeout(() => {
      pending = null;
      onChange();
    }, 250);
  };
  es.addEventListener("domain", schedule);
  // 兜底:SSE 断线/代理吞流时仍然刷新(30s,降低整板重建压力)。
  const timer = setInterval(onChange, 30_000);
  return () => {
    es.removeEventListener("domain", schedule);
    if (pending !== null) clearTimeout(pending);
    es.close();
    clearInterval(timer);
  };
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function fmtCost(n: number): string {
  return `¥${n.toFixed(n < 1 ? 4 : 2)}`;
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString("zh-CN", { hour12: false }) : iso;
}

// ---------- issue#34 运行文件面板(被忽略文件 + drift 提示条) ----------

export type IgnoredCategory = "logs" | "cache" | "artifacts" | "worktrees-tmp" | "mirrors" | "db-sessions" | "other";

export const IGNORED_CATEGORY_LABEL: Record<IgnoredCategory, string> = {
  logs: "日志",
  cache: "缓存",
  artifacts: "制品",
  "worktrees-tmp": "工单分区(worktrees/tmp)",
  mirrors: "托管仓库镜像",
  "db-sessions": "数据库与会话",
  other: "其他",
};

export interface IgnoredFileRow {
  path: string;
  size: number;
  mtime: string;
  category: IgnoredCategory;
  /** 敏感红线(daemon.secret/*.secret/principals.json/oauth.json/私钥/库原始):列表仅元信息,预览/下载一律拒。 */
  sensitive: boolean;
  /** 清理安全可删项(仅 cache/、已终态 tmp/、过期日志、孤立无主)。 */
  deletable: boolean;
  reason?: string;
}

export interface IgnoredCategoryTotal {
  category: IgnoredCategory;
  count: number;
  bytes: number;
}

export interface IgnoredListing {
  files: IgnoredFileRow[];
  categories: IgnoredCategoryTotal[];
  totalBytes: number;
  truncated: boolean;
}

export interface LogTail {
  path: string;
  lines: string[];
  totalLines: number;
  nextOffset: number;
  eof: boolean;
  windowed: boolean;
}

export interface CleanResult {
  ok: boolean;
  deleted: { path: string; bytes: number }[];
  rejected: { path: string; reason: string }[];
  freed_bytes: number;
}

export interface DriftScanView {
  ok: boolean;
  drift: boolean;
  action: string;
  archived: boolean;
  restored: boolean;
  branch: string | null;
  proposal: { ok: boolean; branch?: string; reason?: string } | null;
  notice: string;
  snapshot?: {
    ticket: string;
    ts: string;
    files: { path: string; status: string }[];
    diff: string;
    truncated: boolean;
  } | null;
}

export async function fetchIgnoredFiles(): Promise<IgnoredListing> {
  const r = await fetch("/v1/admin/ignored-files");
  if (!r.ok) throw new Error(`ignored-files ${r.status}`);
  return (await r.json()) as IgnoredListing;
}

export async function fetchLogTail(path: string, limit = 200, offset = 0): Promise<LogTail> {
  const r = await fetch(`/v1/admin/ignored-files/tail?path=${encodeURIComponent(path)}&limit=${limit}&offset=${offset}`);
  if (!r.ok) throw new Error(`tail ${r.status}:${await r.text()}`);
  return (await r.json()) as LogTail;
}

/** issue#84 日志 Tab:daemon.log 只读尾窗(GET /v1/admin/logs/tail?limit=&offset=;
 *  契约与 ignored-files/tail 的 tailText 同形 {path,lines,totalLines,nextOffset,eof,windowed};
 *  offset=从尾部跳过的行数,「上翻更旧」用 nextOffset 续页;行已过出口脱敏;admin 门 403。 */
export async function fetchDaemonLogTail(limit = 200, offset = 0): Promise<LogTail> {
  const r = await fetch(`/v1/admin/logs/tail?limit=${limit}&offset=${offset}`);
  if (!r.ok) throw new Error(`logs tail ${r.status}`);
  return (await r.json()) as LogTail;
}

export async function cleanIgnored(paths: string[]): Promise<CleanResult> {
  const r = await fetch("/v1/admin/ignored-files/clean", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paths }),
  });
  if (!r.ok) throw new Error(`clean ${r.status}`);
  return (await r.json()) as CleanResult;
}

export function downloadIgnored(path: string): void {
  const a = document.createElement("a");
  a.href = `/v1/admin/ignored-files/download?path=${encodeURIComponent(path)}`;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export async function driftScan(): Promise<DriftScanView> {
  const r = await fetch("/v1/admin/drift/scan", { method: "POST" });
  if (!r.ok) throw new Error(`drift scan ${r.status}`);
  return (await r.json()) as DriftScanView;
}

// ---------- issue#87 观测收尾(A5 OTLP 配置面 / B1 用量对比 / B2 两本账对账 / C3 全局搜索) ----------

/** A5 配置回显线格式(GET/PUT /v1/admin/otlp/config;headers 只回键名,凭据值不出进程)。 */
export interface OtlpConfigView {
  configured: boolean;
  config: { enabled: boolean; endpoint: string; service_name: string; interval_s: number; traces: boolean; metrics: boolean; logs: boolean } | null;
  header_keys: string[];
  parse_error: string | null;
  /** 生效语义:restart=保存后重启 daemon 生效(daemon 启动时载入 otlp.json,不静默假装已生效)。 */
  effective: "restart";
  note: string;
}

/** A5 单流发送状态(GET /v1/admin/otlp/status;游标=core 出库水位,失败计数/最近成功=daemon flush 侧车)。 */
export interface OtlpStreamStatus {
  enabled: boolean;
  /** 出库游标水位(logs=事件行 id;traces=stage_history id;metrics 累计口径无游标=null) */
  cursor: number | null;
  /** 待出库积压(metrics 累计重算无积压=null,不是 0) */
  pending: number | null;
  result: string | null;
  failures: number;
  last_success: string | null;
  last_error: string | null;
  last_ts: string | null;
}

export interface OtlpStatusView {
  configured: boolean;
  cursor: { ev: number; tkt: number; v: number };
  streams: { traces: OtlpStreamStatus; metrics: OtlpStreamStatus; logs: OtlpStreamStatus };
}

export async function fetchOtlpConfig(): Promise<OtlpConfigView> {
  const r = await fetch("/v1/admin/otlp/config");
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`otlp config ${r.status}`);
  return (await r.json()) as OtlpConfigView;
}

export interface OtlpConfigDraft {
  endpoint: string;
  enabled?: boolean;
  traces?: boolean;
  metrics?: boolean;
  logs?: boolean;
  interval_s?: number;
  service_name?: string;
}

export async function saveOtlpConfig(draft: OtlpConfigDraft): Promise<OtlpConfigView> {
  const r = await fetch("/v1/admin/otlp/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(draft),
  });
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`otlp config ${r.status}:${await r.text()}`);
  return (await r.json()) as OtlpConfigView;
}

export async function fetchOtlpStatus(): Promise<OtlpStatusView> {
  const r = await fetch("/v1/admin/otlp/status");
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`otlp status ${r.status}`);
  return (await r.json()) as OtlpStatusView;
}

/** B1/B2 用量聚合值(两本账口径分列,任何汇总禁止并账)。 */
export interface UsageFig {
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

export interface ComparePeriod {
  start: string;
  end: string;
  byDay: ({ day: string; basis: string } & UsageFig)[];
  total: ({ basis: string } & UsageFig)[];
}

/** B1 周期对比线格式(GET /v1/admin/usage/compare;本地自然日界,近 N 日对前 N 日)。 */
export interface UsageCompareView {
  days: number;
  cur: ComparePeriod;
  prev: ComparePeriod;
  delta: ({ basis: string } & UsageFig)[];
  dims: Record<string, { key: string; basis: string; cur: UsageFig; prev: UsageFig; delta: UsageFig }[]>;
}

export async function fetchUsageCompare(days = 7): Promise<UsageCompareView> {
  const r = await fetch(`/v1/admin/usage/compare?days=${days}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`usage compare ${r.status}`);
  return (await r.json()) as UsageCompareView;
}

/** B2 逐日对账行:settled 与 reported_external 分列对照,差额只展示不并账。 */
export interface ReconRow {
  day: string;
  settled: UsageFig | null;
  reported_external: UsageFig | null;
  other: ({ basis: string } & UsageFig)[];
  diff: number;
}

export interface ReconView {
  days: number;
  start: string;
  end: string;
  rows: ReconRow[];
  totals: { settled: UsageFig | null; reported_external: UsageFig | null; other: ({ basis: string } & UsageFig)[]; diff: number };
  recon_diffs: { id: number; ts: string; type: string; subject: string | null; data: unknown }[];
}

export async function fetchUsageRecon(days = 7): Promise<ReconView> {
  const r = await fetch(`/v1/admin/usage/recon?days=${days}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`usage recon ${r.status}`);
  return (await r.json()) as ReconView;
}

/** C3 全局搜索线格式(GET /v1/admin/search;票/事件/日志跨面,direct=搜 id 直达)。 */
export interface SearchView {
  q: string;
  tickets: { id: string; title: string; stage: string; user: string | null; updated_ts: string }[];
  events: { id: number; ts: string; type: string; subject: string | null; data: unknown }[];
  logs: { lines: { line: number; text: string }[]; windowed: boolean };
  direct: { kind: "ticket" | "event"; id: string } | null;
}

export async function fetchSearch(q: string, limit = 20): Promise<SearchView> {
  const r = await fetch(`/v1/admin/search?q=${encodeURIComponent(q)}&limit=${limit}`);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`search ${r.status}`);
  return (await r.json()) as SearchView;
}

/** 域事件订阅(drift 提示条事件驱动):具名 `domain` 帧逐条回调,坏帧吞掉不外溢。 */
export function subscribeDomainEvents(onEvent: (e: EventRow) => void): () => void {
  const es = new EventSource("/panel/events");
  const handler = (ev: MessageEvent<string>): void => {
    try {
      onEvent(JSON.parse(ev.data) as EventRow);
    } catch {
      /* 坏帧不外溢 */
    }
  };
  es.addEventListener("domain", handler);
  return () => {
    es.removeEventListener("domain", handler);
    es.close();
  };
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
