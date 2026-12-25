// AG-UI 信封 ↔ 内部形制 的 crosswalk + 三面向映射(issue #231 / #235)。纯函数:无 IO、无 fetch、无 `@ag-ui/*` 运行时依赖。
//   · 词表真源 = AG-UI 1.0 事件模型(8 家族 / 31 类,`docs.ag-ui.com/spec/1.0/basic`,见 `envelope.ts` 顶部注释)。
//   · 内部流式面真源 = `@cospi/core` 的 `OutputFrameSchema`(t: start|update|delta|final|error)——**折叠不重抄**:`foldDocText` 只做跨语言对照,
//     真折叠仍走 core 的 `foldOutputFrames`(§2 四次合并:「没有第二份文档折叠」)。
import { createHash } from "node:crypto";
import { AGUI_KEYS, AGUI_LOCATION_KEYS, AGUI_CONTENT_KEYS, AGUI_EVENT_TYPES, TURN_REF_WIDTH, isAGUIFullDoc } from "./envelope.ts";
import type { AGUIEvent, AGUIEventList } from "./envelope.ts";

/** 流式信封 4 kind(`stream` 面只吃这 4 个;`stream` 本身是读法不是 kind;`message`/`call`/`function-call` 都不在这 4 里)。 */
/** 入侧一条消息:4 把键 + 内容;`kind:"call"` 另带 `callId`(复用现有键,不另造)。 */
export type AGUIChannelMessage = {
  kind: "message" | "call";
  content: string;
  callId?: string;
  subagentRunId?: string;
};

export type AGUIOutputBlock = { id: string; type: string; text?: string };

/** 内部文档(镜像 `@cospi/core/output.ts` 的 `OutputDoc` 形制:version 恒 1 + format + blocks;context 与正文**分栏**)。 */
export type AGUIOutputDoc = {
  version: number;
  format: string;
  blocks: AGUIOutputBlock[];
  docId?: string;
  sessionKey?: string;
  context?: Record<string, string | null>;
  error?: { kind: string; message: string };
  subagentRunId?: string;
};

/** 文本 4 形(§35.1 的 `{kind:"delta"}` 4 形):`Text`/`Quote`/`Code`/`Error`;其余 4 形走 `CUSTOM` 转发,不假装能折叠。 */
const TEXT_TYPES = new Set(["Text", "Quote", "Code", "Error"]);

/** 4 个内容键位反查:4 形没有 `content` 键(`text`/`delta`/`value`/`content`);数组 content 不算。 */
export function textOf(e: AGUIEvent): string {
  for (const key of AGUI_CONTENT_KEYS) {
    const v = e[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}

/** 4 把定位键反查:`turnRef`/`callId`/`sessionKey`/`docId`(不是 `turn`/`callid`/`session`/`doc`)。 */
export function keyOf(e: AGUIEvent): string | null {
  for (const key of AGUI_LOCATION_KEYS) {
    const v = e[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

/** `turnRef` 完整形制 = `session:<sessionKey>:<sha256(text)[0:16]>`;整段 ≤40(40 是列宽硬边界,超长从右往左截 ⇒ 不再可反查)。 */
export function turnRefOf(sessionKey: string, text: string): string {
  const digest = sha256_16(text);
  const ref = `session:${sessionKey}:${digest}`;
  return ref.length > TURN_REF_WIDTH ? ref.slice(0, TURN_REF_WIDTH) : ref;
}

/** sha256 前 16 位(**不是** 40 位):与内部 `digest:<40hex>`/`gitsha1:<40hex>` 同算法 ⇒ 可对照(§35.2 面 A 前置)。 */
export function sha256_16(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

/**
 * 会话级引用信封(§37.3 面 A):**6 键全填**(含无值填 `""`)——`sessionKey` + `docId` + `turnRef` + `callId` + `text` + `content`。
 * `sessionKey`/`docId` 必填 + `turnRef`/`callId` 给真值(整段 >40 位 ⇒ 不再是 turnRef 形制,从右往左截 ⇒ 不可反查 ⇒ 用 `sessionMessageRef` 而不是手拼)。
 */
export function sessionMessageRef(sessionKey: string, docId: string, text: string, callId = ""): AGUIEvent {
  return {
    type: "TEXT_MESSAGE_START",
    id: docId,
    [AGUI_KEYS.SESSION]: sessionKey,
    [AGUI_KEYS.DOC]: docId,
    [AGUI_KEYS.TURN_REF]: turnRefOf(sessionKey, text),
    [AGUI_KEYS.CALL]: callId,
    [AGUI_KEYS.TEXT]: text,
    [AGUI_KEYS.CONTENT]: text,
  };
}

/** kind 是不是 `stream` 面 4 形之一(注意:`stream` 是读法;`message`/`call`/`function-call` 不在 4 kind 里)。 */
export function isAGUIStreamFrame(e: AGUIEvent): boolean {
  return typeof e.kind === "string" && (["delta", "upsert", "remove", "final"] as string[]).includes(e.kind);
}

/**
 * 摊分(内部文档 → AG-UI 信封流):`streamDoc` 与 `streamFrames` 互为反查(§35.1 双射)。
 * `emptyFirst` = 先出一帧 start;`chunk` = 摊分粒度(对照 core `streamDoc` 缺省 80;0 = 不摊分)。
 * 4 形没有 `content` 键 ⇒ 信封上 `text` 装内容;缺帧只丢内容,永不改变形状。
 */
export function streamDoc(doc: AGUIOutputDoc, opts: { chunk?: number } = {}): AGUIEventList {
  const chunk = opts.chunk ?? 80;
  const events: AGUIEventList = [];
  for (const b of doc.blocks) {
    const text = b.text ?? "";
    if (text === "") continue;
    if (b.type === "Text" || b.type === "Quote" || b.type === "Code") {
      if (chunk > 0 && text.length > chunk) {
        for (let at = 0; at < text.length; at += chunk) events.push({ type: "TEXT_MESSAGE_CONTENT", id: b.id, content: text.slice(at, at + chunk) });
      } else {
        events.push({ type: "TEXT_MESSAGE_CONTENT", id: b.id, content: text });
      }
    } else if (b.type === "Error") {
      events.push({ type: "CUSTOM", name: `cospi.block.${b.type}`, value: b });
    } else {
      events.push({ type: "CUSTOM", name: `cospi.block.${b.type}`, value: b });
    }
  }
  if (events.length === 0) events.push({ type: "CUSTOM", name: "cospi.block.empty", value: { blocks: [] } });
  return events;
}

/**
 * 折叠(AG-UI 事件 → 内部文档侧):给主仓/外部「4 类主仓自验直读」一个**对照位**。
 * 真折叠在 core(`foldOutputFrames`);这里只把事件按 4 把键 + `textOf` 摊平回字符串 ⇒ 断言双射不断链。
 */
export function foldDocText(events: AGUIEventList): string {
  const slots = new Map<string, string>();
  for (const e of events) {
    const id = keyOf(e) ?? `type:${String(e.type)}`;
    const content = textOf(e);
    if (content !== "") slots.set(id, (slots.get(id) ?? "") + content);
  }
  return [...slots.values()].join("\n");
}

/**
 * 入侧 C(整份):AG-UI 事件数组 → 内部 `AGUIChannelMessage`(整份转发半边)。
 * 4 形没有 `content` ⇒ 内容靠 `textOf` 反查;`subagentRunId` 只做归属/审计标注(**不自动接受**,#142 白名单)。
 */
export function aguiToChannelMessage(events: AGUIEventList, opts: { ticketId?: string; assignmentId?: string } = {}): AGUIChannelMessage & { onceKey?: string } {
  const text = foldDocText(events);
  const subagentRunId = events.map((e) => e[AGUI_KEYS.SUBAGENT_RUN]).find((v) => typeof v === "string") as string | undefined;
  const call = events.find((e) => e.type === "TOOL_CALL_RESULT" || e.type === "TOOL_CALL_CHUNK");
  const callId = call === undefined ? undefined : (keyOf(call) ?? undefined);
  const onceKey = opts.ticketId !== undefined && opts.assignmentId !== undefined ? `deliver:${opts.ticketId}:${opts.assignmentId}` : undefined;
  if (callId !== undefined && callId !== "") return { kind: "call", content: text, callId, ...(onceKey === undefined ? {} : { onceKey }) };
  return { kind: "message", content: text, ...(onceKey === undefined ? {} : { onceKey }), ...(subagentRunId === undefined ? {} : { subagentRunId }) };
}

/** 入侧 B(单条):AG-UI 信封 → 内部 `{kind:"message", content, callId?, subagentRunId?}`;`type` 不在 31 词表内 ⇒ 显式降级 + 标出。 */
export function aguiMessageToChannelMessage(e: AGUIEvent | AGUIEventList): { message: AGUIChannelMessage; degraded?: string } {
  const list = Array.isArray(e) ? e : [e];
  const one = list[0];
  if (list.length === 1 && one !== undefined) {
    const callId = keyOf(one);
    if (one.type === "TOOL_CALL_RESULT" || one.type === "TOOL_CALL_CHUNK") {
      return { message: { kind: "call", content: textOf(one), ...(callId === null || callId === "" ? {} : { callId: callId }) } };
    }
    if (!(AGUI_EVENT_TYPES as readonly string[]).includes(one.type)) return { message: { kind: "message", content: textOf(one) }, degraded: `type "${String(one.type)}" 不在 31 词表内 ⇒ 按用户文本降级(不猜形状)` };
    if (isAGUIFullDoc(one)) return { message: { kind: "message", content: textOf(one) }, degraded: `${one.type} 是文档形态(type 面),不是 4 kind ⇒ 折叠位另算` };
    return { message: { kind: "message", content: textOf(one), ...(callId === null || callId === "" ? {} : { callId: callId }) } };
  }
  return { message: { kind: "message", content: foldDocText(list) }, degraded: "数组 ⇒ 按整份转发处理(没有「数组 kind 叫 content」)" };
}

/**
 * 出侧 A(内部文档 → AG-UI 会话级信封):`public:false` = 非 public 只走 digest(摘要;4 形没有 `content` 键 ⇒ digest 落 `text` 位);
 * `redacted:true` ⇒ 标记位写在信封上(脱敏标记与正文同层带出,不从正文反演)。
 */
export function channelMessageToAguiMessage(
  doc: AGUIOutputDoc | string,
  opts: { sessionKey: string; docId?: string; public?: boolean; redacted?: boolean; subagentRunId?: string; chunk?: number; digest?: string },
): AGUIEventList {
  const whole = typeof doc === "string" ? doc : doc.blocks.map((b) => b.text ?? "").join("\n");
  // 非 public ⇒ 整份正文**不进** text/content 面(摘要由调用方给,本包不复制 digestText 摘要逻辑)。
  const body = opts.public === false ? (opts.digest ?? "") : whole;
  const env = sessionMessageRef(opts.sessionKey, opts.docId ?? "", body);
  if (opts.redacted === true) env.redacted = true;
  if (opts.subagentRunId !== undefined) env[AGUI_KEYS.SUBAGENT_RUN] = opts.subagentRunId;
  if (opts.public === false) return [env];
  const bodyDoc = typeof doc === "string" ? { version: 1, format: "digest", blocks: [{ id: "text:body", type: "Text", text: doc }] } : doc;
  return [env, ...streamDoc(bodyDoc, opts.chunk === undefined ? {} : { chunk: opts.chunk })];
}
