// 对话回合落票配置(config/chat.json)解析:纯函数、零宿主依赖(不 import node:fs,保持可搬运性口径)。
// 口径与 parseOutputConfig 同形:缺失/空白 → 出厂默认;非法 JSON/schema 不通过 → 抛(fail-closed,调用方 400)。
import { z } from "zod";

/** 对话回合落票配置:`ticket`=回合是否落 `kind='chat'` 回合票(缺省开);`maxCalls`/`maxTokens`=可选票级帽(缺省不设,执法点在网关 429)。 */
export interface ChatConfig {
  ticket: boolean;
  maxCalls?: number;
  maxTokens?: number;
}

const ChatConfigSchema = z.object({
  ticket: z.boolean().optional(),
  maxCalls: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
});

/** 解析 config/chat.json 原文:`null`(缺文件/空串)→ `{ ticket: true }`(默认开:对话是数字员工主链入口,默认必须有票);非法 JSON/schema 不通过 → 抛(fail-closed)。 */
export function parseChatConfig(text: string | null): ChatConfig {
  if (text === null || text.trim() === "") return { ticket: true };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("config/chat.json 非法:不是合法 JSON(对话落票 fail-closed,不静默兜底)");
  }
  const parsed = ChatConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`config/chat.json 非法:${issue?.path.join(".") || "根"} ${issue?.message ?? "schema 不通过"}`);
  }
  return {
    ticket: parsed.data.ticket ?? true,
    ...(parsed.data.maxCalls !== undefined ? { maxCalls: parsed.data.maxCalls } : {}),
    ...(parsed.data.maxTokens !== undefined ? { maxTokens: parsed.data.maxTokens } : {}),
  };
}
