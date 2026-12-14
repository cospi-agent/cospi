import type { IncomingMessage, ServerResponse } from "node:http";
import type { Engine } from "@cospi/core";
export type PanelRouter = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;
/**
 * Router for the task-flow panel under `/panel`: the single-page UI, its JSON
 * snapshot and the SSE event tail. Returns false for anything else so the host
 * server can keep handling its own routes.
 */
export declare function mountPanel(engine: Engine, opts?: {
    budgets?: () => {
        user: string;
        used: number;
        hard: number | null;
        soft: number | null;
    }[];
}): PanelRouter;
export type { EventRow, RawEventRow } from "./events.ts";
export type { PanelState, PanelStats, TicketView, TicketDetail, UsageGroup, StageDurationRow, TriggerView, BudgetRow, BudgetTrendRow } from "./state.ts";
