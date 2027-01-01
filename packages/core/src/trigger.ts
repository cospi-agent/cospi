import { eq } from "drizzle-orm";
import * as schema from "./schema.ts";
import type { Db } from "./db.ts";

/**
 * issue#321 票面主体①「从哪来」的唯一真源。
 *
 * `trigger` 是一条**结构化串** `@<instance>/<lane>/<identity>`，不是自由文本：
 *  - `instance` = 本机节点身份（`cospi.json` 的 `node_id`）。`local` 是**保留哨兵**，表示「这台机器没有节点身份」，
 *    它**不是**一个节点身份 ⇒ 判「这条票是不是别处来的」时必须把 `local` 排除在外，否则所有 `@local/…` 票会被判成跨节点。
 *  - `lane` = 传输道 / 来源系统（某个 IM 道 / 邮件道 / `exec` / `runner` / `mcp` / `cli` / `panel`…）。
 *    **runner 与 function 的源名进这一段**，不进第三段。
 *  - `identity` = **只放身份名**。函数 / runner 自触发没有身份 ⇒ 落 `anonymous`。
 *
 * ⚠ 中段**装不下投递地址**。`<道>:<地址>` 这种「道 + 地址」复合串不在这里 —— 它在 `trigger_msg.channel`
 * （按 `ticket.origin_trigger` 反查）。从中段反推投递地址是错的。
 */

/** 无节点身份时的占位段。它**不是**一个节点身份。 */
export const TRIGGER_NO_INSTANCE = "local";

/** 无身份时的占位段（函数 / runner 自触发）。 */
export const TRIGGER_NO_IDENTITY = "anonymous";

export interface TriggerParts {
  /** 节点身份，或 `local` 哨兵。 */
  instance: string;
  /** 传输道 / 来源系统。 */
  lane: string;
  /** 身份名，或 `anonymous`。 */
  identity: string;
}

/** 拼一条 trigger。三段恒齐全：缺 instance 落 `local`，缺 identity 落 `anonymous`。 */
export function formatTrigger(t: { lane: string; instance?: string; identity?: string }): string {
  return `@${t.instance || TRIGGER_NO_INSTANCE}/${t.lane}/${t.identity || TRIGGER_NO_IDENTITY}`;
}

/**
 * issue#321/#348⑤ 投递地址（`adapter:target`）唯一反查口。`trigger` 中段只承载「道」，装不下 `道:地址` 复合串，
 * 地址在 `trigger_msg.channel`，按 `ticket.origin_trigger` 主键反查（每票一次）。
 * 查不到 = 这条票没有回推目标，**不猜、不退回中段**。返 null = 无回推目标；返 string = 地址。
 * #348⑤：与 `Engine.replyAddress()` / channel `addressOf()` 是同一段反查 —— 收到这里一份实现，两边调它，不再各写一遍。
 */
export function replyAddress(db: Db, ticket: { origin_trigger: string | null }): string | null {
  if (!ticket.origin_trigger) return null;
  // 主键查（origin_trigger 存的就是 trigger_msg.id），不扫描。
  const m = db.select({ channel: schema.triggerMsg.channel }).from(schema.triggerMsg)
    .where(eq(schema.triggerMsg.id, ticket.origin_trigger)).get() as { channel: string | null } | undefined;
  return m?.channel ?? null;
}

/** 解析一条 trigger。形状不合（缺 `@`、段数不足、有空段）一律回 `null`，不猜。 */
export function parseTrigger(s: string | null | undefined): TriggerParts | null {
  if (!s || !s.startsWith("@")) return null;
  const [instance, lane, identity] = s.slice(1).split("/");
  if (!instance || !lane || !identity) return null;
  return { instance, lane, identity };
}

/** 取传输道（中段）。拿不到 = `null`，调用方自己决定怎么回落。 */
export function triggerChannel(s: string | null | undefined): string | null {
  return parseTrigger(s)?.lane ?? null;
}

/** 取身份（第三段）。按 §6.2 只供审计，不参与授权判定。 */
export function triggerUser(s: string | null | undefined): string | null {
  return parseTrigger(s)?.identity ?? null;
}
