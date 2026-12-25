// AG-UI 信封 ↔ cospi 内部信封:词表、键形制与 provider 登记面的**唯一真源**(issue #231 / #235)。
//
// 口径(为什么放在这里):
//  - 信封 = **跨边界传输层**,内容形态 ≠ 内部文档形态。AG-UI 与内部 `OutputDoc` / `OutputFrame` 正交,
//    不是第四种文档形态,也**不与四次合并冲突**:它没有第二个事件总线、没有第二份文档折叠、没有第二个 provider 登记面。
//  - AG-UI 不是工具协议(⊥ MCP `tools/list`+`tools/call`),也不是 agent↔agent 协作协议(⊥ A2A `message/send`)。
//  - 本包只翻译 + 登记:无 fetch、无 SDK、无 `@ag-ui/*` 运行时依赖 ⇒ 新增子包但 0 条运行时依赖边(§13 + cpal)。
//  - 「`stream` 面只吃 4 形(delta/upsert/remove/final)」与「4 类主仓自验直读」两条**在本检出里 0 命中**,
//    引用前先回代码反查,别照抄取证记录。
//
// 词表真源 = AG-UI 1.0 事件模型(`docs.ag-ui.com/spec/1.0/basic`:8 个家族 / 31 个事件类型)。
// 抄在这份文件里是为了让「两侧词表互不复抄」有可断言物;改协议版本 = 改这里 + 同步 tools/ 下的对账链。

/** 信封协议版本(与 cospi 自身 `version:1` 同步起算;不一致 = 不兼容,显式拒,不做版本协商)。 */
export const AGUI_ENVELOPE_VERSION = 1 as const;

/** AG-UI 规范族版本(1.0);登记面写 `AG-UI-compatible`,协议名是 `AG-UI`。 */
export const AGUI_PROTOCOL_VERSION = "1.0" as const;

/** 8 个家族(§basic)。 */
export const AGUI_EVENT_FAMILIES = [
  "lifecycle",
  "text",
  "tool",
  "reasoning",
  "state",
  "activity",
  "subagent",
  "passthrough",
] as const;

export type AGUIEventFamily = (typeof AGUI_EVENT_FAMILIES)[number];

/** 31 个事件类型(§basic 表;逐个对齐 `AGUI_EVENT_FAMILIES` 的家族归属)。 */
export const AGUI_EVENT_TYPES = [
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
  "STEP_STARTED",
  "STEP_FINISHED",
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_CONTENT",
  "TEXT_MESSAGE_END",
  "TEXT_MESSAGE_CHUNK",
  "TOOL_CALL_START",
  "TOOL_CALL_ARGS",
  "TOOL_CALL_END",
  "TOOL_CALL_CHUNK",
  "TOOL_CALL_RESULT",
  "REASONING_START",
  "REASONING_MESSAGE_START",
  "REASONING_MESSAGE_CONTENT",
  "REASONING_MESSAGE_END",
  "REASONING_MESSAGE_CHUNK",
  "REASONING_ENCRYPTED_VALUE",
  "REASONING_END",
  "STATE_SNAPSHOT",
  "STATE_DELTA",
  "MESSAGES_SNAPSHOT",
  "ACTIVITY_SNAPSHOT",
  "ACTIVITY_DELTA",
  "SUBAGENT_STARTED",
  "SUBAGENT_FINISHED",
  "SUBAGENT_ERROR",
  "RAW",
  "CUSTOM",
] as const;

export type AGUIEventType = (typeof AGUI_EVENT_TYPES)[number];

/** 事件 → 家族(§basic 的 8 行归属表;`subagentRunId` 只在归属面上有用)。 */
const FAMILY_BY_TYPE: Record<AGUIEventType, AGUIEventFamily> = {
  RUN_STARTED: "lifecycle",
  RUN_FINISHED: "lifecycle",
  RUN_ERROR: "lifecycle",
  STEP_STARTED: "lifecycle",
  STEP_FINISHED: "lifecycle",
  TEXT_MESSAGE_START: "text",
  TEXT_MESSAGE_CONTENT: "text",
  TEXT_MESSAGE_END: "text",
  TEXT_MESSAGE_CHUNK: "text",
  TOOL_CALL_START: "tool",
  TOOL_CALL_ARGS: "tool",
  TOOL_CALL_END: "tool",
  TOOL_CALL_CHUNK: "tool",
  TOOL_CALL_RESULT: "tool",
  REASONING_START: "reasoning",
  REASONING_MESSAGE_START: "reasoning",
  REASONING_MESSAGE_CONTENT: "reasoning",
  REASONING_MESSAGE_END: "reasoning",
  REASONING_MESSAGE_CHUNK: "reasoning",
  REASONING_ENCRYPTED_VALUE: "reasoning",
  REASONING_END: "reasoning",
  STATE_SNAPSHOT: "state",
  STATE_DELTA: "state",
  MESSAGES_SNAPSHOT: "state",
  ACTIVITY_SNAPSHOT: "activity",
  ACTIVITY_DELTA: "activity",
  SUBAGENT_STARTED: "subagent",
  SUBAGENT_FINISHED: "subagent",
  SUBAGENT_ERROR: "subagent",
  RAW: "passthrough",
  CUSTOM: "passthrough",
};

/**
 * 整份快照类信封(与增量信封分家):发这些 = 整份替换。
 * 折叠/重同步落点:`snapshot-delta` = 流式信封,走 core 的单一 `applyDelta`;
 * `full` = 整份文档信封,走**同一处** `applyDelta`(不是第二处)⇒ 折叠不分两层。
 */
export const AGUI_FULL_TYPES = ["TEXT_MESSAGE_END", "MESSAGES_SNAPSHOT", "STATE_SNAPSHOT"] as const;

export type AGUIFullType = (typeof AGUI_FULL_TYPES)[number];

/** 这 4 个带 `subagentRunId` 归属面(其余 run-scoped / 会话整体事件不带)。 */
export const AGUI_ATTRIBUTED_TYPES = [
  "TEXT_MESSAGE_CHUNK",
  "TOOL_CALL_CHUNK",
  "SUBAGENT_STARTED",
  "SUBAGENT_FINISHED",
  "SUBAGENT_ERROR",
] as const;

export type AGUIAttributedType = (typeof AGUI_ATTRIBUTED_TYPES)[number];

/** 要登记的两个 provider 名(`AG-UI-compatible` 是登记面拼写;`AG-UI` 是协议名 ⇒ ⊥ 不可混写;`copilotkit/channels` 带斜杠不是合法 provider 名)。 */
export const AGUI_PROVIDERS = ["ag-ui", "AG-UI-compatible"] as const;

export type AGUIProvider = (typeof AGUI_PROVIDERS)[number];

/** npm 包名真值(适配器 `package.json` 层;`@cospi/agui` **不依赖**这些包 —— 无 SDK 原则)。 */
export const AGUI_SDK_PACKAGES = ["@copilotkit/channels", "@ag-ui/client", "@ag-ui/core", "@ag-ui/editor"] as const;

/** 合法 transport(信封**传输形式**;`stream` = 流式信封读法,不在这里;`message`/`call`/`function-call` 是 kind/内容形态,也不在这里)。 */
export const AGUI_TRANSPORTS = ["http", "ws", "sdk"] as const;

export type AGUITransport = (typeof AGUI_TRANSPORTS)[number];

/**
 * 参照清单(21 个 channel + 2 个 provider,**不是**要登记的内容):抄自取证快照,会腐。
 * 已核实:**没有第二个 provider 登记面** ⇒ `AGUI_PROVIDERS` 不进任何清单,`aguiChannels()` 只返回 `[]`。
 */
export const AGUI_CHANNELS = [
  "ag-ui",
  "approval-im",
  "custom-channel-bridge",
  "feishu",
  "googlechat",
  "imessage",
  "line",
  "local-runner",
  "mattermost",
  "matrix",
  "msteams",
  "opencompute-runner",
  "qqbot",
  "signal",
  "slack",
  "sms",
  "telegram",
  "twitch",
  "wecom",
  "wechat",
  "whatsapp",
  "x",
] as const;

export type AGUIChannel = (typeof AGUI_CHANNELS)[number];

/** 会话/文档/回合/工具调用四把键的**键名**信封面(值形制见同名函数)。 */
export const AGUI_KEYS = {
  SESSION: "sessionKey",
  DOC: "docId",
  TURN_REF: "turnRef",
  ID: "id",
  CALL: "callId",
  TEXT: "text",
  CONTENT: "content",
  TARGET: "target",
  USER: "user",
  SUBAGENT_RUN: "subagentRunId",
} as const;

/** `turn_ref` 列宽(varchar(40) = 硬边界):整段 ≤40 才是 `turnRef` 的合法长度;超长**从右往左截**(对照 `resourceId.ts`)。 */
export const TURN_REF_WIDTH = 40 as const;

/** `stream` 面只吃 4 kind(`e.kind` 面;`stream` 本身是读法不是 kind;`message` 也不在这里)。 */
export const AGUI_FRAME_KINDS = ["delta", "upsert", "remove", "final"] as const;

export type AGUIFrameKind = (typeof AGUI_FRAME_KINDS)[number];

/** 4 类主仓自验直读(§37.3 真源在 npm `@copilotkit/channels`,**不在本仓代码/文档**):`stream` 不是 kind。 */
export const AGUI_READ_KINDS = ["stream", "http", "sdk", "message"] as const;

export type AGUIReadKind = (typeof AGUI_READ_KINDS)[number];

/** 8 个文档家族(§35.1 全列):kind 4 种 + **type 另有 3 种**(文档面,不进 stream 4 形)。 */
export const AGUI_DOC_TYPES = ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "TEXT_MESSAGE_CHUNK", "STATE_SNAPSHOT", "STATE_DELTA", "ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA"] as const;

export type AGUIDocType = (typeof AGUI_DOC_TYPES)[number];

/** 会话级信封 4 把定位键(§37.3:键 = `turnRef` + `callId` + `sessionKey` + `docId`,**不是** `turn`/`callid`/`session`/`doc`)。 */
/** 4 形没有 `content` 键,但有 4 把定位键 + 4 个内容键位:`keyOf`/`textOf` 的反查清单。 */
export const AGUI_LOCATION_KEYS = [AGUI_KEYS.ID, AGUI_KEYS.CALL, "toolCallId", "blockId"] as const;

export const AGUI_CONTENT_KEYS = [AGUI_KEYS.TEXT, "delta", "value", AGUI_KEYS.CONTENT] as const;

/** 会话级引用信封的 4 把键(`sessionKey` + `docId` 必填;`turnRef` + `callId` 要么在要么省略)。 */
export const AGUI_REF_KEYS = [AGUI_KEYS.SESSION, AGUI_KEYS.DOC, AGUI_KEYS.TURN_REF, AGUI_KEYS.CALL] as const;

/** 通用事件信封(`BaseEvent`:type 必带;其余 4 个可选键位都**缺省即省略**,不写 `null`)。 */
export type AGUIBaseEvent = {
  type: AGUIEventType;
  timestamp?: number;
  rawEvent?: unknown;
  metadata?: Record<string, unknown>;
  subagentRunId?: string;
};

/**
 * 一个 AG-UI 事件:通用信封 4 键 + 每类事件自己的定位键 + 内容键。
 * 内容键按家族分家(`text` / `content` / `value` / `delta` / `snapshot` / `state`)⇒ 没有「一个 kind 叫 content」。
 */
export type AGUIEvent = AGUIBaseEvent & { [key: string]: unknown };

/** `AGUIEvent` 数组;`kind:"call"` = 工具调用/执行回传,`kind:"message"` = 用户文本。 */
export type AGUIEventList = AGUIEvent[];

/** 内部投递信封形制(§37.3 面 B 入侧):**不是** AG-UI 形态,由 `aguiMessageToChannelMessage` 产/喂。 */
export type AGUIInboundMessage = {
  target: string;
  user: string;
  text: string;
  raw?: AGUIEvent[];
  ref?: string;
};

/** kind 是不是 `stream` 面 4 形之一(`stream` 不是 kind;`message`/`call`/`function-call` 都不算)。 */
export function isAGUIFrameKind(kind: unknown): kind is AGUIFrameKind {
  return typeof kind === "string" && (AGUI_FRAME_KINDS as readonly string[]).includes(kind);
}

/** 入侧 4 类主仓自验直读(stream/http/sdk/message);`stream` 是**读法**不是 kind。 */
export function isAGUIReadKind(v: unknown): v is AGUIReadKind {
  return typeof v === "string" && (AGUI_READ_KINDS as readonly string[]).includes(v);
}

/** 4 把键都在?`sessionKey`/`docId` 必填 + `turnRef`/`callId` 要么在要么**省略**(写 `null` 不合规)。 */
export function hasAGUIKeys(e: AGUIEvent): boolean {
  return AGUI_REF_KEYS.every((key) => key in e && e[key] !== null && e[key] !== "");
}

/** 这条信封走不走 `stream` 面(只吃 4 形);非 4 形 = 直读面,调用方自己标降级理由。 */
export function isAGUIStreamEnv(e: AGUIEvent): boolean {
  return isAGUIFrameKind(e.kind);
}

/** 事件类型是不是 AG-UI 词表里的(词表 = 数组;`kind`/`stream` 都不是协议名)。 */
export function isAGUIEvent(v: unknown): v is AGUIEvent {
  return typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string" &&
    (AGUI_EVENT_TYPES as readonly string[]).includes((v as { type: string }).type);
}

/** `AGUIEventList` 判别:数组 + 每个成员都在词表里。 */
export function isAGUIEventList(v: unknown): v is AGUIEventList {
  return Array.isArray(v) && v.every((e) => isAGUIEvent(e));
}

/** 某事件属于哪个家族(不在 8 家族内 ⇒ `null`;不在 31 词表内 ⇒ `null`)。 */
export function familyOf(event: AGUIEvent): AGUIEventFamily | null {
  return FAMILY_BY_TYPE[event.type as AGUIEventType] ?? null;
}

/** 整份文档信封?真 = 整份替换,false = 增量(走 core 单一 `applyDelta` 折叠)。 */
export function isAGUIFullDoc(event: AGUIEvent): boolean {
  return (AGUI_FULL_TYPES as readonly string[]).includes(event.type);
}

/** provider 登记面取值(登记 = `AG-UI-compatible` ⊥ 协议名 `AG-UI`;`copilotkit/channels` 带斜杠不是合法 provider 名)。 */
export function aguiProviders(): AGUIProvider[] {
  return [...AGUI_PROVIDERS];
}

/**
 * transport 面:`AGUI_TRANSPORTS` = `http`/`ws`/`sdk`(**信封传输形式**,不是内容形态)。
 * `stream`(= 流式信封)与 `message`/`call`/`function-call`(= 内容形态)都**不在** transport 面上;
 * 只有 `stream` 落在 `aguiTransportOf` 的返回里(它确实是 transport 类),`message`/`call`/`function-call` 一律 `null`。
 */
export function aguiTransportOf(v: string): AGUITransport | null {
  return (AGUI_TRANSPORTS as readonly string[]).includes(v) ? (v as AGUITransport) : null;
}

/**
 * 当前没有 provider 登记面 ⇒ 恒 `[]`。
 * 若将来要跑真 `@ag-ui/*` 协议:要改的是这一处(加登记条目 + 配套对账链),**不是**抄 21 个 channel id 清单。
 */
export function aguiChannels(): AGUIChannel[] {
  return [];
}

/** 是不是 `AG-UI-compatible` provider 名(登记面写法;大小写与连字符都敏感)。 */
export function isAGUIProvider(v: unknown): v is AGUIProvider {
  return typeof v === "string" && (AGUI_PROVIDERS as readonly string[]).includes(v);
}

/** 会话归属键 = `<channel>:<target>`(不是裸 `target`;对照内部 `docId = <ticketId>:<assignmentId>`)。 */
export function sessionKeyOf(channel: string, target: string): string {
  return `${channel}:${target}`;
}

/** 文档键 = `<ticketId>:<assignmentId>`(与内部 `docId` 同形,与 `sessionKey` 分家:一个定归属,一个定位文档)。 */
export function docIdOf(ticketId: string, assignmentId: string): string {
  return `${ticketId}:${assignmentId}`;
}
