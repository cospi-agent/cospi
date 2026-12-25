// 回合折叠状态机自验(issue#231 续):流式逐事件与整份 replay **共用 `applyAGUIEvent`** ⇒ 断言全走 `foldAGUITurn` = 断言双路径同形。
// 形状 = AG-UI 协议真词汇:`TEXT_MESSAGE_*`/`TOOL_CALL_*` = `type` 面(可带 `messageId`/`content`);
// `stream` 面 4 形 = **kind 面**(delta/upsert/remove/final)且**无 content 键**;折叠位在 core,不在模型面。
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { foldAGUITurn } from "../src/model.ts";

const texts = (model) => model.messages.flatMap((m) => m.parts.filter((p) => p.kind === "text").map((p) => p.text));
const content = (messageId, text) => ({ type: "TEXT_MESSAGE_CONTENT", messageId, content: text });

test("交错流不并槽:不同 messageId 的交错 delta 各自折叠(跨面 interleaving 不混排)", () => {
  const model = foldAGUITurn([content("m-1", "a"), content("m-2", "B"), content("m-1", "b")]);
  assert.deepEqual(model.messages.map((m) => [m.messageId, textsOfMessage(m)]), [["m-1", "ab"], ["m-2", "B"]]);
  assert.equal(texts(model).join(""), "abB");
});

test("无 `messageId` 的 delta 不猜归属、不并槽:丢弃 + 留痕(残缺只丢内容,不改变形状)", () => {
  const model = foldAGUITurn([content("m-1", "known"), { type: "TEXT_MESSAGE_CONTENT", content: "游离文本" }]);
  assert.equal(model.messages.length, 1);
  assert.equal(texts(model).join(""), "known");
  assert.ok(model.warnings.some((w) => w.includes("messageId")));
});

test("`callId` 复用现有键:ARGS/END/RESULT 都折回同一调用(对照主仓 `callId` 键位,不是另一把 `toolCallId`)", () => {
  const model = foldAGUITurn([
    content("m-0", "before"),
    { type: "TOOL_CALL_START", toolCallId: "c-1", toolName: "web.search" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c-1", delta: '{"q":' },
    { type: "TOOL_CALL_ARGS", toolCallId: "c-1", delta: '"cospi"}' },
    { type: "TOOL_CALL_END", toolCallId: "c-1" },
    { type: "TOOL_CALL_RESULT", toolCallId: "c-1", content: "07-22" },
  ]);
  assert.equal(model.calls.get("c-1").args, '{"q":"cospi"}');
  assert.equal(model.calls.get("c-1").status, "result");
  assert.ok(model.messages.some((m) => m.role === "tool" && m.parts.some((p) => p.kind === "tool-call" && p.result === "07-22")));
});

test("重放与流式同形(幂等):同事件数组两次折叠 ⇒ 同一形状 ⇒ 可回放对账", () => {
  const events = [
    { type: "RUN_STARTED" },
    content("m-1", "x".repeat(200)),
    content("m-1", "tail"),
    { type: "RUN_FINISHED" },
  ];
  const one = foldAGUITurn(events);
  const two = foldAGUITurn(events);
  assert.deepEqual(structuredClone(one), structuredClone(two));
  assert.equal(one.messages[0].parts.map((p) => p.text).join("").length, 204, "同 messageId 两段折叠 ⇒ 一槽两位(渲染层按槽 join = 204);双路径同形");
  assert.equal(one.turn, "done");
});

test("`stream` 面 4 形(kind 面)不进模型折叠 ⇒ 显式失步 + 重同步留痕", () => {
  const model = foldAGUITurn([
    { kind: "delta", blockId: "text:body", slot: 0, text: "第一段" },
    { kind: "final", slot: 0, doc: null },
  ]);
  assert.equal(model.desynced, true, "4 kind 折叠位在 core(foldOutputFrames),不在模型面");
  assert.equal(model.messages.length, 0, "非协议词汇信封不落显示槽");
  assert.ok(model.warnings.length > 0, "降级要留痕(silent = bug)");
});

test("#142 白名单不绕:透传/子 agent 信封只落显示,**没有自动接受 ⇒ 没有自动执行**", () => {
  const model = foldAGUITurn([
    content("m-1", "query"),
    { type: "CUSTOM", source: "subagent", subagentRunId: "r-7", value: { toolName: "exec" } },
  ]);
  assert.equal(model.calls.size, 0, "透传不建立工具调用");
  assert.equal(model.subagentRunId, "r-7", "subagentRunId = 归属/审计标注(信封上,不是派发入口)");
  assert.ok(model.messages.some((m) => m.parts.some((p) => p.kind === "custom")), "透传可显示(不丢),但执行面不存在");
});

test("错误态显式(不静默):RUN_ERROR 顶置错误 + 词表外形状留痕", () => {
  const model = foldAGUITurn([
    { type: "RUN_ERROR", message: "timeout" },
    { type: "SUBAGENT_ERROR", callId: "c-9", content: "sub-error" },
    { type: "content", content: "错形状" },
  ]);
  assert.equal(model.turn, "failed");
  assert.match(model.error, /timeout/);
  assert.match(model.error, /sub-error/, "子 agent 错误不能顶掉回合主错误(两错都留痕 = 不静默)");
  assert.ok(model.warnings.some((w) => w.includes("31 词表")));
});

test("整份回放:START(带全文)= 同槽替换(重同步点) ⇒ 草稿不进最终显示", () => {
  const model = foldAGUITurn([content("m-1", "草稿"), { type: "TEXT_MESSAGE_START", messageId: "m-1", content: "终稿" }]);
  assert.equal(texts(model).join(""), "终稿");
});

function textsOfMessage(m) { return m.parts.filter((p) => p.kind === "text").map((p) => p.text).join(""); }
