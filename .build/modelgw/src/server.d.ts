import http from "node:http";
import type { LedgerRecord } from "@cospi/core";
import type { GwConfig } from "./config.ts";
export type { Attribution } from "./chat.ts";
import type { AuthGate } from "./auth.ts";
export interface GwDeps {
    config: GwConfig;
    reload: () => GwConfig;
    recordLedger: (rec: LedgerRecord) => void;
    /** M9 hard-budget enforcement input (see ChatDeps). */
    dayCost?: (user: string) => number;
    /** M12 票级硬顶 enforcement input (see ChatDeps). */
    ticketOverBudget?: (ticket: string) => string | null;
    /** Extra routes (daemon admin API). Return true when the request was handled. */
    admin?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>;
    /** Optional static-Bearer gate covering every route except /admin/health (model endpoints included — an open gateway invites token burn). */
    auth?: AuthGate;
}
export declare function createGwServer(deps: GwDeps): http.Server;
