import { type FinishReason, type ModelMessage, type ToolSet } from "ai";
import type { LanguageModelUsage } from "ai";
/**
 * OpenAI wire ⇄ AI SDK translation.
 * pi (and any OpenAI-compatible client) talks wire-in/wire-out; the AI SDK
 * speaks its own message/tool model in between (DESIGN §3.1 metering choke point).
 */
export interface OpenAiToolCallSpec {
    id?: string;
    type?: string;
    function?: {
        name?: string;
        arguments?: string;
    };
}
export interface OpenAiToolSpec {
    type?: string;
    function?: {
        name?: string;
        description?: string;
        parameters?: unknown;
    };
}
/** OpenAI messages[] → AI SDK ModelMessage[]; system messages hoist to the instructions option. */
export declare function toModelMessages(rawMessages: unknown[]): {
    messages: ModelMessage[];
    system: string | undefined;
};
/** OpenAI tools[] → AI SDK ToolSet (no execute: calls surface as tool-call parts, client executes). */
export declare function toToolSet(rawTools: unknown): ToolSet | undefined;
export declare function toToolChoice(raw: unknown, hasTools: boolean): "auto" | "none" | "required" | {
    type: "tool";
    toolName: string;
} | undefined;
export declare function mapFinishReason(reason: FinishReason): string;
export interface OpenAiUsageJson {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details: {
        cached_tokens: number;
    };
    completion_tokens_details: {
        reasoning_tokens: number;
    };
}
export declare function toOpenAiUsage(usage: LanguageModelUsage): OpenAiUsageJson;
