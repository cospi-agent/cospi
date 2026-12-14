import type { AssignmentRow, Engine, Stage, TicketRow } from "@cospi/core";
import { type EventRow } from "./events.ts";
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
    by_basis: {
        basis: string;
        calls: number;
        tokens_in: number;
        tokens_out: number;
        cache_read: number;
        cost: number;
    }[];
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
    /** 其中外部执行体自报(reported_external),与 settled 分列不并账(§32.4)。 */
    cost_external: number;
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
    detail?: TicketDetail;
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
export declare function buildState(engine: Engine, ticketId?: string, budgets?: BudgetRow[], scope?: {
    user: string;
    full: boolean;
}): PanelState;
