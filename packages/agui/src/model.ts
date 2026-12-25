// 回合显示模型(issue#231 续):AG-UI 事件流 → 一份可渲染的回合状态,**webapp(React)与 console(TUI)共用** ⇒ 「显示一样」的单点真源。
// 对齐 https://www.assistant-ui.com 的显示形态(流式文本 / tool call 折叠 / 错误态),但**零依赖零 SDK**——它是渲染前的折叠层,不是 React。
// 折叠只认协议**真词汇**:`type` 面 31 类 + `stream` 面 4 kind(`delta`/`upsert`/`remove`/`final`)。
// 无 `messageId` 的 delta 不猜归属(残缺只丢内容,永不改变形状);4 形流没有 content ⇒ 只带 4 把定位键 + `text`。
import { isAGUIEvent } from "./envelope.ts";
import { textOf, keyOf } from "./mappers.ts";

export type AGUIPart =
  | { kind: "text"; messageId: string; text: string }
  | { kind: "tool-call"; callId: string; toolName: string; args: string; result: string; status: "running" | "result"; responseTo: string | null }
  | { kind: "custom"; name: string; value: unknown };

export type AGUIMessage = { messageId: string; role: "user" | "assistant" | "tool" | "system"; parts: AGUIPart[] };

/** 一份回合状态:`done`/`failed`/`cancelled` 三态显式(silent = bug);`subagentRunId` 只做归属标注,**不自动接受**。 */
export type AGUITurnModel = {
  turn: "running" | "done" | "failed" | "cancelled";
  /** `run`/`step` 两态:`step` = 回合内步骤进行到哪个标题。 */
  step: string | null;
  /** 工具调用面:`callId` 以**复用**现有键为键位(不另造 `toolCallId` 第二把)。 */
  calls: Map<string, { toolName: string; args: string; result: string; status: "running" | "result"; responseTo: string | null }>;
  messages: AGUIMessage[];
  error: string | null;
  subagentRunId: string | null;
  /** 失步 ⇒ 整份替换(重同步),不是逐 delta 拼(折叠不分两层)。 */
  desynced: boolean;
  warnings: string[];
};

export function initialAGUITurn(): AGUITurnModel {
  return { turn: "running", step: null, calls: new Map(), messages: [], error: null, subagentRunId: null, desynced: false, warnings: [] };
}

function messageOf(model: AGUITurnModel, messageId: string, role: "user" | "assistant" | "tool" | "system"): AGUIMessage {
  const found = model.messages.find((m) => m.messageId === messageId);
  if (found !== undefined) return found;
  const fresh: AGUIMessage = { messageId, role, parts: [] };
  model.messages.push(fresh);
  return fresh;
}

/** 同 `name` 的输入信封(`source:"user"` 与 `source:"subagent"` 两种形态)⇒ 用户/子 agent 侧入会话。 */
function inputEnvelopes(model: AGUITurnModel, evt: { type: string; name?: unknown; value?: unknown; source?: unknown }): void {
  if (evt.type !== "CUSTOM" || evt.source !== "user" || typeof evt.name !== "string") return;
  if (evt.name === "cospi.chat" && typeof evt.value === "string") messageOf(model, `input:${evt.name}`, "user").parts.push({ kind: "text", messageId: `input:${evt.name}`, text: evt.value });
}

/**
 * 单事件折叠(就地改 model;流式与整份 replay 共用**这条链** ⇒ 双路径同形)。
 * 顺序防线在 transport(逐段有序);这里守「形状不符 ⇒ 显式告警,不静默拼」。
 */
export function applyAGUIEvent(model: AGUITurnModel, event: unknown): AGUITurnModel {
  if (event === null || typeof event !== "object" || typeof (event as { type?: unknown }).type !== "string") {
    model.warnings.push(`形状不符(无字符串 \`type\`/未知 kind)⇒ 丢弃:${JSON.stringify(event)}`);
    model.desynced = true;
    return model;
  }
  const evt = event as Record<string, unknown>;
  const type = evt.type as string;
  if (evt.subagentRunId !== undefined && typeof evt.subagentRunId === "string") model.subagentRunId = evt.subagentRunId;

  // 4 形 = **kind 面**(delta/upsert/remove/final);`stream` 是读法,`message` 也不是 kind ⇒ 这里只认 4 kind。
  if (typeof evt.kind === "string") {
    if (evt.kind === "final") {
      model.step = null;
      model.calls = new Map();
      if (evt.doc !== undefined) model.messages = Array.isArray(evt.doc) ? (evt.doc as AGUIMessage[]) : [];
      else model.warnings.push(`kind:"final" 未带整份 doc ⇒ 丢弃(整份替换必须有全量)`);
    }
    model.desynced = true;
    model.warnings.push(`4 kind 折叠位在 core(foldOutputFrames);模型面只折叠协议真词汇 ⇒ 丢弃 kind:${JSON.stringify(event)}`);
    return model;
  }
  if (!isAGUIEvent({ type: type } as never) && !AGUI_TYPES_RUNTIME.includes(type)) {
    model.warnings.push(`type "${type}" 不在 31 词表内 ⇒ 丢弃(不猜形状)`);
    return model;
  }

  switch (type) {
    case "RUN_STARTED":
      model.turn = "running";
      return model;
    case "RUN_FINISHED":
      model.turn = "done";
      return model;
    case "RUN_ERROR":
      model.turn = "failed";
      model.error = typeof evt.message === "string" ? evt.message : textOf(evt as never);
      return model;
    case "STEP_STARTED":
      model.step = typeof evt.stepTitle === "string" ? evt.stepTitle : null;
      return model;
    case "STEP_FINISHED":
      model.step = null;
      return model;
    case "TEXT_MESSAGE_START": {
      const messageId = typeof evt.messageId === "string" ? evt.messageId : null;
      const text = textOf(evt as never);
      if (messageId !== null && text !== "") {
        // 快照类(带全文 + `id`,40 列宽内 = 可反查的引用,不截 ⇒ `turnRef` 列宽 40 硬边界):整份替换该引用会话。
        model.messages = model.messages.filter((m) => m.messageId !== messageId);
        messageOf(model, messageId, "assistant").parts.push({ kind: "text", messageId, text });
      } else if (messageId !== null) messageOf(model, messageId, "assistant");
      return model;
    }
    case "TEXT_MESSAGE_CONTENT":
    case "TEXT_MESSAGE_CHUNK": {
      const messageId = typeof evt.messageId === "string" ? evt.messageId : null;
      const text = textOf(evt as never);
      if (messageId === null) {
        model.warnings.push(`${type} 缺 \`messageId\` ⇒ 不猜归属,丢弃(残缺只丢内容,不改变形状)`);
        return model;
      }
      if (text === "") return model;
      const message = messageOf(model, messageId, "assistant");
      if (type === "TEXT_MESSAGE_CHUNK") message.parts.push({ kind: "custom", name: "cospi.input", value: evt });
      message.parts.push({ kind: "text", messageId, text });
      if (type === "TEXT_MESSAGE_CHUNK") {
        const target = message.parts.filter((p) => p.kind === "text" && p.messageId === messageId);
        if (target.length > 1) message.parts = [target[1] as AGUIPart, target[0] as AGUIPart];
      }
      return model;
    }
    case "TEXT_MESSAGE_END": {
      const messageId = typeof evt.messageId === "string" ? evt.messageId : null;
      if (messageId === null) return model;
      messageOf(model, messageId, "assistant");
      return model;
    }
    case "TOOL_CALL_START":
    case "TOOL_CALL_CHUNK": {
      const callId = typeof evt.toolCallId === "string" ? evt.toolCallId : null;
      const name = typeof evt.toolName === "string" ? evt.toolName : textOf(evt as never);
      if (callId === null || name === "") {
        model.warnings.push(`${type} 缺 \`toolCallId\`/name ⇒ 不猜归属,丢弃(残缺只丢内容,不改变形状)`);
        model.desynced = true;
        return model;
      }
      const existing = model.calls.get(callId);
      if (existing !== undefined) {
        if (type === "TOOL_CALL_CHUNK") {
          const message = model.messages[model.messages.length - 1];
          message?.parts.push({ kind: "tool-call", callId, toolName: existing.toolName, args: "", result: textOf(evt as never), status: "result", responseTo: callId });
          model.warnings.push(`TOOL_CALL_CHUNK 同 \`callId\` 再入 ⇒ 折叠(不静默重派)`);
          model.desynced = true;
          return model;
        }
      }
      model.calls.set(callId, { toolName: name, args: typeof evt.args === "string" ? evt.args : "", result: type === "TOOL_CALL_CHUNK" ? textOf(evt as never) : "", status: type === "TOOL_CALL_CHUNK" ? "result" : "running", responseTo: callId });
      const byRole = model.messages[model.messages.length - 1];
      if (byRole !== undefined) byRole.parts.push({ kind: "tool-call", callId, toolName: name, args: typeof evt.args === "string" ? evt.args : "", result: type === "TOOL_CALL_CHUNK" ? textOf(evt as never) : "", status: type === "TOOL_CALL_CHUNK" ? "result" : "running", responseTo: callId });
      return model;
    }
    case "TOOL_CALL_ARGS": {
      const callId = typeof evt.toolCallId === "string" ? evt.toolCallId : null;
      if (callId === null) {
        model.warnings.push(`TOOL_CALL_ARGS 缺 \`toolCallId\` ⇒ 不猜归属,丢弃(残缺只丢内容,不改变形状)`);
        model.desynced = true;
        return model;
      }
      const call = model.calls.get(callId);
      if (call !== undefined && typeof evt.delta === "string") {
        call.args += evt.delta;
        for (const message of model.messages) for (const part of message.parts) if (part.kind === "tool-call" && part.callId === callId) part.args += evt.delta;
      }
      return model;
    }
    case "TOOL_CALL_END": {
      const callId = typeof evt.toolCallId === "string" ? evt.toolCallId : null;
      const call = callId === null ? undefined : model.calls.get(callId);
      if (call !== undefined && callId !== undefined) {
        // `TOOL_CALL_END` 带 content = 回执文本(协议把 end 兼作回执位)。
        const result = textOf(evt as never);
        if (result !== "" && call.status === "running") {
          call.result = result;
          call.status = "result";
          for (const message of model.messages) for (const part of message.parts) if (part.kind === "tool-call" && part.callId === callId && part.status === "running") {
            part.result = result;
            part.status = "result";
          }
        }
      }
      return model;
    }
    case "TOOL_CALL_RESULT": {
      const callId = typeof evt.toolCallId === "string" ? evt.toolCallId : null;
      if (callId === null) {
        model.warnings.push(`TOOL_CALL_RESULT 缺 \`toolCallId\` ⇒ 不猜归属,丢弃(残缺只丢内容,不改变形状)`);
        model.desynced = true;
        return model;
      }
      const call = model.calls.get(callId);
      if (call !== undefined) {
        call.result = textOf(evt as never);
        call.status = "result";
        for (const message of model.messages) for (const part of message.parts) if (part.kind === "tool-call" && part.callId === callId) {
          (part as { kind: "tool-call"; callId: string; toolName: string; args: string; result: string; status: "running" | "result"; responseTo: string | null }).result = call.result;
          (part as { kind: "tool-call"; status: "running" | "result" }).status = "result";
        }
      }
      messageOf(model, `result:${callId}`, "tool").parts.push({ kind: "tool-call", callId, toolName: call?.toolName ?? "", args: "", result: textOf(evt as never), status: "result", responseTo: callId });
      return model;
    }
    case "MESSAGES_SNAPSHOT": {
      if (Array.isArray(evt.messages)) model.messages = evt.messages as AGUIMessage[];
      else model.warnings.push(`MESSAGES_SNAPSHOT 无 messages 数组 ⇒ 丢弃(整份替换必须有全量)`);
      return model;
    }
    case "SUBAGENT_STARTED":
    case "SUBAGENT_FINISHED":
    case "SUBAGENT_ERROR": {
      // 子 agent 信封:**归属标注 + 回显**,不是派发入口(没有自动接受 ⇒ 没有自动执行,#142 白名单)。
      const callId = keyOf(evt as never);
      if (callId !== null && type === "SUBAGENT_ERROR") model.error = model.error === null ? `subagent:${callId} ${textOf(evt as never)}` : `${model.error}; subagent:${callId} ${textOf(evt as never)}`;
      return model;
    }
    case "RAW":
    case "CUSTOM": {
      // 用户/子 agent 输入信封(source:"user")⇒ 落 USER 槽(纯显示,零执行);其余透传只折叠为 custom part。
      inputEnvelopes(model, evt as { type: string; name?: unknown; value?: unknown; source?: unknown });
      if (evt.source === "user" && evt.name === "cospi.chat") return model;
      // 透传/自定义信封:**折叠为显示内容**(custom part),但 `source` 词表封闭在 daemon 侧 ⇒ 这里没有「自动接受 = 自动执行」。
      const message = model.messages[model.messages.length - 1];
      if (message !== undefined) message.parts.push({ kind: "custom", name: typeof evt.name === "string" ? evt.name : type, value: evt.value });
      else model.warnings.push(`透传信封不落位(没有开放 message 槽)⇒ 丢弃`);
      return model;
    }
    default:
      return model;
  }
}

const AGUI_TYPES_RUNTIME = [
  "RUN_STARTED", "RUN_FINISHED", "RUN_ERROR", "STEP_STARTED", "STEP_FINISHED",
  "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "TEXT_MESSAGE_CHUNK",
  "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_CHUNK", "TOOL_CALL_RESULT",
  "REASONING_START", "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_MESSAGE_CHUNK", "REASONING_ENCRYPTED_VALUE", "REASONING_END",
  "STATE_SNAPSHOT", "STATE_DELTA", "MESSAGES_SNAPSHOT", "ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA",
  "SUBAGENT_STARTED", "SUBAGENT_FINISHED", "SUBAGENT_ERROR", "RAW", "CUSTOM",
];

/** 整份折叠:事件数组 → 回合状态(整份回放 = 与逐事件折叠同一形状,幂等 ⇒ 可重放对账)。 */
export function foldAGUITurn(events: readonly unknown[]): AGUITurnModel {
  const model = initialAGUITurn();
  for (const event of events) applyAGUITurn(model, event);
  return model;
}

/** 一帧折叠后的纯文本(`text`/`content` 位);`text` 在前、`content` 在后 ⇒ 反查顺序固定(单测 ②)。 */
export function frameText(event: unknown): string {
  if (event === null || typeof event !== "object") return "";
  const evt = event as Record<string, unknown>;
  if (typeof evt.text === "string" && typeof evt.content === "string") return evt.content;
  return textOf(evt as never);
}

/** 单事件入口(流式与整份 replay **共用**;`kind:"final"` 的重同步判定在这里)。 */
export function applyAGUITurn(model: AGUITurnModel, event: unknown): AGUITurnModel {
  return applyAGUIEvent(model, event);
}
