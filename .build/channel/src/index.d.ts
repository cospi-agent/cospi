import type { DatabaseSync } from "node:sqlite";
import type { TicketRow } from "@cospi/core";
/** One IM surface's outbound contract. Target ids are adapter-scoped (e.g. Feishu chat_id). */
export interface ChannelAdapter {
    readonly name: string;
    send(target: string, text: string): Promise<void>;
    /** 富卡片(可选,issue#9 P2):实现则 notify 发卡,未实现降级纯文本零回归。 */
    sendCard?(target: string, card: ChannelCard): Promise<void>;
    /** 无状态身份翻译(§33.4);映射归中心,插件只翻译。 */
    resolveSender?(e: unknown): {
        provider: string;
        external_id: string;
    } | null;
    resolveTarget?(target: string): {
        kind: "dm" | "group";
        id: string;
    };
    capabilities?: ("dm" | "group" | "media")[];
}
/** 卡片载荷(issue#9 P2):渠道自行渲染;progress=执行中、final=完成、error=失败。 */
export interface ChannelCard {
    kind: "progress" | "final" | "error";
    body: string;
    progressLines?: string[];
    toolTrace?: string[];
    footer?: string;
}
/** Kernel-facing surface ExtensionHost needs — ChannelManager satisfies it structurally. */
export interface ChannelBus {
    register(adapter: ChannelAdapter): void;
    ingest(adapterName: string, target: string, user: string, text: string, identity?: {
        provider: string;
        external_id: string;
    }): Promise<void>;
}
/**
 * Bridges IM channels (registered by extension plugins) with the Router chat endpoint.
 * Inbound: plugin ingest -> POST /v1/chat (session = "<adapter>:<target>") -> reply back on the same thread.
 * Outbound: engine report for a ticket whose channel is "<adapter>:<target>" -> adapter.send
 * (deduped via the im_notify claim; a failed send releases the claim so a later event retries).
 * No adapters are built in: each transport is a self-contained extension (extensions/*.ts).
 */
export declare class ChannelManager implements ChannelBus {
    private readonly adapters;
    private readonly baseUrl;
    private readonly token?;
    private readonly db;
    constructor(opts: {
        baseUrl: string;
        db: DatabaseSync;
        token?: string;
    });
    register(adapter: ChannelAdapter): void;
    /** Inbound IM message -> Router chat -> answer back to the same chat. identity=插件 resolveSender 的翻译结果。 */
    ingest(adapterName: string, target: string, user: string, text: string, identity?: {
        provider: string;
        external_id: string;
    }): Promise<void>;
    /**
     * Task ticket progressed/finished on an IM surface (channel = "<adapter>:<target>").
     * At-least-once via im_notify claim: sent_ts NULL=在途占位,2 分钟未确认按崩溃遗留回收重发(宁重勿丢);
     * failed sends release the claim so a later event retries. 有 sendCard 发卡,否则纯文本零回归。
     * §33.5 输出侧隔离:群(kind=group)且非 public 票只发一句状态摘要,全文留在面板。
     */
    notify(ticket: TicketRow, assignmentId?: string): Promise<void>;
    /** 卡片装配(issue#9 P2):stage.changed 要素齐备后这里零补查地拼 progressLines/toolTrace。 */
    private cardOf;
}
