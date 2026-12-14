import { jsonSchema } from "ai";
function textContent(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .filter((p) => typeof p === "object" && p !== null)
            .filter((p) => p.type === "text" && typeof p.text === "string")
            .map((p) => p.text)
            .join("");
    }
    return "";
}
function parseArgs(raw) {
    if (!raw)
        return {};
    try {
        const v = JSON.parse(raw);
        return v && typeof v === "object" ? v : { value: v };
    }
    catch {
        return { __raw: raw };
    }
}
/** OpenAI messages[] → AI SDK ModelMessage[]; system messages hoist to the instructions option. */
export function toModelMessages(rawMessages) {
    const messages = [];
    const toolNames = new Map();
    const systems = [];
    if (!Array.isArray(rawMessages))
        return { messages, system: undefined };
    for (const item of rawMessages) {
        if (!item || typeof item !== "object")
            continue;
        const m = item;
        const role = m.role;
        if (role === "system" || role === "developer") {
            const text = textContent(m.content);
            if (text)
                systems.push(text);
        }
        else if (role === "user") {
            messages.push({ role: "user", content: textContent(m.content) });
        }
        else if (role === "assistant") {
            const parts = [];
            const text = textContent(m.content);
            if (text)
                parts.push({ type: "text", text });
            const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
            for (const call of calls) {
                const id = call.id ?? `call_${toolNames.size}`;
                const name = call.function?.name ?? "unknown";
                toolNames.set(id, name);
                parts.push({ type: "tool-call", toolCallId: id, toolName: name, input: parseArgs(call.function?.arguments) });
            }
            messages.push({ role: "assistant", content: parts });
        }
        else if (role === "tool") {
            const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "unknown";
            messages.push({
                role: "tool",
                content: [{
                        type: "tool-result",
                        toolCallId: id,
                        toolName: toolNames.get(id) ?? (typeof m.name === "string" ? m.name : "unknown"),
                        output: { type: "text", value: textContent(m.content) },
                    }],
            });
        }
    }
    return { messages, system: systems.length > 0 ? systems.join("\n\n") : undefined };
}
/** OpenAI tools[] → AI SDK ToolSet (no execute: calls surface as tool-call parts, client executes). */
export function toToolSet(rawTools) {
    if (!Array.isArray(rawTools) || rawTools.length === 0)
        return undefined;
    const set = {};
    for (const item of rawTools) {
        const spec = item?.function;
        if (!spec?.name)
            continue;
        const schema = (spec.parameters ?? { type: "object" });
        set[spec.name] = {
            description: spec.description ?? "",
            inputSchema: jsonSchema(schema),
        };
    }
    return Object.keys(set).length > 0 ? set : undefined;
}
export function toToolChoice(raw, hasTools) {
    if (!hasTools)
        return undefined;
    if (raw === "none" || raw === "auto" || raw === "required")
        return raw;
    if (raw && typeof raw === "object") {
        const o = raw;
        if (o.type === "function") {
            const fn = o.function;
            if (typeof fn?.name === "string")
                return { type: "tool", toolName: fn.name };
        }
    }
    return "auto";
}
export function mapFinishReason(reason) {
    switch (reason) {
        case "tool-calls": return "tool_calls";
        case "length": return "length";
        case "content-filter": return "content_filter";
        default: return "stop";
    }
}
export function toOpenAiUsage(usage) {
    const prompt = usage.inputTokens ?? 0;
    const completion = usage.outputTokens ?? 0;
    return {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: usage.totalTokens ?? prompt + completion,
        prompt_tokens_details: { cached_tokens: usage.inputTokenDetails?.cacheReadTokens ?? 0 },
        completion_tokens_details: { reasoning_tokens: usage.outputTokenDetails?.reasoningTokens ?? 0 },
    };
}
