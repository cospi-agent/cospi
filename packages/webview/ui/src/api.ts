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

/** issue#15 资源面:catalog 覆盖状况,「资源」页消费。 */
export interface ResourceSummary {
  total: number;
  assigned: number;
  unassigned: string[];
  dangling: DanglingGrant[];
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
}

/** 401 = 未登录(面板 HTML 壳豁免,数据面要 cookie/Bearer)。 */
export class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized");
  }
}

export async function login(token: string): Promise<boolean> {
  const r = await fetch("/v1/auth", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  return r.ok;
}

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
