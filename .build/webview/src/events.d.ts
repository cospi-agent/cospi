import type { IncomingMessage, ServerResponse } from "node:http";
import type { Engine } from "@cospi/core";
/** One `domain_events` row, with `data` decoded from its JSON column. */
export interface EventRow {
    id: number;
    ts: string;
    type: string;
    subject: string | null;
    data: unknown;
}
/** Raw sqlite shape of a `domain_events` row (`data` still JSON text). */
export interface RawEventRow {
    id: number;
    ts: string;
    type: string;
    subject: string | null;
    data: string | null;
}
export declare function toEvent(row: RawEventRow): EventRow;
/**
 * Tail `domain_events` over SSE. Starts at the newest row, or just after
 * `Last-Event-ID` when the client resumes; pushes one `domain` event per row.
 */
export declare function openEventStream(engine: Engine, req: IncomingMessage, res: ServerResponse): void;
