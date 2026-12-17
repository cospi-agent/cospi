// 线格式镜像 @cospi/webview/src/state.ts 的 PanelState,字段名保持一致(改一侧两处同步)。
export type Stage = "open" | "queued" | "working" | "waiting_exec" | "waiting_human" | "ready" | "failed" | "ended";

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

export interface TicketDetail {
  ticket: { id: string; stage: Stage; title: string; brief: string; report: string | null; user: string; channel: string; created_ts: string; updated_ts: string } | null;
  assignments: { id: string; status: string; created_ts: string; ended_ts: string | null; error: string | null; tokens_in: number; tokens_out: number; cost: number }[];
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

/** issue#15 资源面:catalog 覆盖状况,「资源」页消费。 */
export interface ResourceSummary {
  total: number;
  assigned: number;
  unassigned: string[];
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

/** 审批行镜像(与 @cospi/webview/src/state.ts 的 ApprovalRow 同名同形;改一侧两处同步)。 */
export interface ApprovalRow {
  id: string;
  kind: string;
  person_id: string;
  path: string;
  status: string;
  created_ts: string;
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

/** issue#77 审批面:curate→review 的批准/拒绝(破坏性四档同通道;admin 视角)。 */
export async function reviewPending(id: string, decision: "approve" | "reject", by = "panel"): Promise<boolean> {
  const r = await fetch("/v1/admin/workspace/review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, decision, by }),
  });
  return r.ok;
}

export async function login(token: string): Promise<boolean> { const r = await fetch("/v1/auth", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ token }),
});
return r.ok; }

export async function fetchState(ticket?: string): Promise<PanelState> {
  const url = ticket ? `/panel/state?ticket=${encodeURIComponent(ticket)}` : "/panel/state";
  const r = await fetch(url);
  if (r.status === 401) throw new UnauthorizedError();
  if (!r.ok) throw new Error(`panel/state ${r.status}`);
  return (await r.json()) as PanelState;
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
  return `${Math.floor(m / 60)}h${m % 60}m`;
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
