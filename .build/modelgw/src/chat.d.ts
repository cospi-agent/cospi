import type http from "node:http";
import { type LedgerRecord } from "@cospi/core";
import type { GwConfig } from "./config.ts";
export interface Attribution {
    user?: string;
    channel?: string;
    purpose?: string;
    ticket?: string;
    assignment?: string;
}
export interface ChatDeps {
    config: GwConfig;
    recordLedger: (rec: LedgerRecord) => void;
    /** M9 执法依赖:某人今日累计成本(元)。给了才可能触发 hard 预算拒单。 */
    dayCost?: (user: string) => number;
    /** M12 票级硬顶:传票 id,超限返回拒因(429),未超返回 null。 */
    ticketOverBudget?: (ticket: string) => string | null;
}
export declare function chatRoute(deps: ChatDeps): (req: http.IncomingMessage, res: http.ServerResponse, bodyBuf: Buffer) => Promise<void>;
