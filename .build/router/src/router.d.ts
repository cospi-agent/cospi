import type { DatabaseSync } from "node:sqlite";
import type { ModelMessage } from "ai";
import type { Engine } from "@cospi/core";
import { type RouterMessage } from "./store.ts";
import { type ExecToolBus, type ToolAuditEntry } from "./tools.ts";
export interface ChatContext {
    session: string;
    user: string;
    channel: string;
    /** M14 委托人(identity 表解析命中时才有;派生票落 ticket.person)。 */
    person?: string;
}
export interface ChatReply {
    session: string;
    reply: string;
    tickets: string[];
    toolCalls: ToolAuditEntry[];
}
export interface RouterOptions {
    engine: Engine;
    db: DatabaseSync;
    /** Gateway base, e.g. http://127.0.0.1:3470/v1 — router model calls go through our own gw, metered like everything else. */
    gwBaseUrl: string;
    alias?: string;
    maxSteps?: number;
    historyLimit?: number;
    /** exec providers registered by worker-type ext plugins; remote_exec tool appears only when non-empty */
    execs?: ExecToolBus;
    /** 内部凭据(daemon.secret):Router 模型调用走自家网关,闸必开后必须携带(§49)。 */
    apiKey?: string;
}
/**
 * 长会话防膨胀:最近 keep 条逐字保留,更早的折成一条确定性摘要(角色+前 60 字)。
 * 零模型调用、零 token 成本;窗口(historyLimit)放大到 60 后 prompt 规模仍有硬上界。
 */
export declare function foldHistory(hist: {
    role: "user" | "assistant";
    content: string;
}[], keep: number): ModelMessage[];
export declare class Router {
    private store;
    private opts;
    constructor(opts: RouterOptions);
    history(session: string): RouterMessage[];
    chat(ctx: ChatContext, text: string): Promise<ChatReply>;
}
