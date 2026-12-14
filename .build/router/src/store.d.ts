import type { DatabaseSync } from "node:sqlite";
export interface RouterMessage {
    role: "user" | "assistant";
    content: string;
    ts: string;
}
/** Router chat history lives in the same sqlite file as the engine (auditable, archived later by agent-git). */
export declare class RouterStore {
    private db;
    constructor(db: DatabaseSync);
    append(sessionId: string, role: RouterMessage["role"], content: string): void;
    /** Last `limit` messages, chronological. */
    history(sessionId: string, limit?: number): RouterMessage[];
}
