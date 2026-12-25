// AG-UI 信封 crosswalk 守卫(issue#231 / #235;零网络、零计时、零外部依赖)。
//   ① 词表:31 类 / 8 家族全反查(`familyOf` 0 命中 = 断链);`stream` = 读法,不是 kind,也不是 transport。
//   ② 键形制:`turn_ref` 整段 ≤40 才可反查(>40 必被右截 = 40 硬边界证据);`sessionKey`/`docId` 冒号 = 复合键(不剥)。
//   ③ 429:`retry_after`(秒)+ `retryAfterMs`(毫秒)双字段;退让只推迟,不提前;不快速重试。
//   ④ 幂等:`once_key = deliver:<ticketId>:<assignmentId>` 整串全等比较(重放不重复);`AG-UI-compatible` ⊥ `AG-UI`。
//   ⑤ #142 白名单守卫:未登记 provider 形态 = 引用 ⇒ 拒并点名(不给静默透传);权限键派生 ≠ 白名单。
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m);

const { createHash } = await import("node:crypto");
async function* toIter(a) { for (const x of a) yield x; }
async function drain(it) { const out = []; for await (const x of it) out.push(x); return out; }
const agui = await import("../packages/agui/src/index.ts");
const core = await import("../packages/core/src/output.ts");
const resolver = await import("../packages/core/src/resolver.ts");

// ① 词表反查(计数 = 派生数,只在这里钉,文档不抄)
ok(agui.AGUI_EVENT_TYPES.length === 31 && new Set(agui.AGUI_EVENT_TYPES).size === 31, "词表 31 类且唯一(AG-UI 1.0 §basic;漂移 = 改设计)");
ok(agui.AGUI_EVENT_FAMILIES.length === 8 && agui.AGUI_EVENT_TYPES.every((t) => agui.familyOf({ type: t }) !== null), "31 类全落 8 家族(familyOf 0 命中 = 断链)");
ok(["delta", "upsert", "remove", "final"].every((k) => agui.isAGUIStreamFrame({ kind: k })) && !["stream", "message", "call", "function-call"].some((k) => agui.isAGUIStreamFrame({ kind: k })), "`stream` 面只吃 4 kind(stream/message/call/function-call 都不是 kind)");
ok(agui.AGUI_READ_KINDS.every((k) => agui.isAGUIReadKind(k)) && !agui.isAGUIReadKind("delta") && agui.aguiTransportOf("stream") === null && agui.aguiTransportOf("sdk") === "sdk", "`stream` = 读法:不在 4 kind,也不在 transport 面(sdk 在)");
eq(agui.aguiProviders(), ["ag-ui", "AG-UI-compatible"], "provider 登记面 2 类(`AG-UI-compatible` ⊥ 协议名 `AG-UI`,不可混写)");
ok(agui.aguiChannels().length === 0, "没有第二个 provider 登记面:`aguiChannels()` 恒空(21-id 清单只是取证快照,不是登记内容)");

// ② 键形制与幂等(对照 §13/§14 口径 2)
const shortText = "hi";
const refOk = agui.turnRefOf("ag-ui:U-9", shortText);
ok(refOk === `session:ag-ui:U-9:${createHash("sha256").update(shortText).digest("hex").slice(0, 16)}`, `整段 ≤40 ⇒ 就是 turnRef,digest 段可反查: ${refOk}`);
const refCut = agui.turnRefOf("custom-channel-bridge:U-1", "07-22 网关重试窗口内 3 笔未回写(口径差 ±50)");
ok(refCut.length === 40, `整段 >40 ⇒ 从右往左截(40 硬边界 ⇒ 截后不可反查): ${refCut}`);
ok(agui.turnRefOf("ag-ui:U-9", shortText) === refOk, "同入参 ⇒ 同 turn_ref(可回放 = 幂等前提)");
eq(agui.AGUI_KEYS, { SESSION: "sessionKey", DOC: "docId", TURN_REF: "turnRef", ID: "id", CALL: "callId", TEXT: "text", CONTENT: "content", TARGET: "target", USER: "user", SUBAGENT_RUN: "subagentRunId" }, "4 把键 = 键名;`turn`/`callid`/`session`/`doc` 都不是键名");
ok(agui.sessionKeyOf("feishu", "oc_1") === "feishu:oc_1" && agui.docIdOf("t1", "a1") === "t1:a1", "冒号 = 复合键分隔(不剥:一 target 一桶 / 一 ticket 一文档)");
ok(agui.keyOf({ type: "CUSTOM", content: "x" }) === null && agui.textOf({ type: "CUSTOM", content: "x" }) === "x", "`content` 只是内容键(4 形没有 `type:\"content\"`;没有「数组 kind 叫 content」)");
ok(agui.isAGUIEventList([{ type: "TEXT_MESSAGE_CONTENT", content: "a" }]) && !agui.isAGUIEventList([{ type: "content", content: "a" }]) && !agui.isAGUIEventList([{ type: "CUSTOM", content: "a" }, 42]), "`AGUIEventList` = 数组 + 每个 type ∈ 31 词表(数字成员不算事件)");

// ③ 双射:摊分 → 折叠(缺信封只丢内容,永不改变形状)
const docShort = { version: 1, format: "digest", blocks: [{ id: "text:body", type: "Text", text: "short" }] };
const docLong = { version: 1, format: "digest", blocks: [{ id: "text:body", type: "Text", text: "x".repeat(200) }] };
const foldText = (evs) => agui.aguiToChannelMessage(evs).content;
for (const [name, doc] of [["短", docShort], ["长 200", docLong]]) {
  const evs = agui.streamDoc(doc, { chunk: 80 });
  ok(foldText(evs) === doc.blocks[0].text, `${name}:streamDoc → aguiToChannelMessage 双射(长文档 = 3 事件,折叠 = 200 字原文)`);
  ok(foldText(evs.slice(1, evs.length - 1)).length < doc.blocks[0].text.length, `${name}:缺信封只丢内容(形状不重建 = 残缺永不出站)`);
}
{
  const sink = agui.loopbackSink();
  const r = await core.deliverOutput(sink.channel, "U-1", core.streamDoc(docShort, { emptyFirst: true, chunk: 80 }), { sessionKey: "ag-ui:U-9", coalesceMs: 0 });
  ok(r.mode === "stream" && r.desynced === false, `真 stream 面:收的是已折叠快照 ${JSON.stringify(sink.snapshots)}, desynced=${r.desynced}`);
  const gapArr = await drain(core.streamDoc(docLong, { emptyFirst: true, chunk: 80 }));
  ok(gapArr.length === 5, `core streamDoc 摊分 = start + 3×delta + final(200 字 / chunk 80):${gapArr.length} 帧`);
  const sink2 = agui.loopbackSink();
  const r2 = await core.deliverOutput(sink2.channel, "U-1", toIter(gapArr.slice(0, 2).concat(gapArr.slice(3))), { sessionKey: "ag-ui:U-9", coalesceMs: 0 });
  ok(r2.warnings.some((w) => w.includes("seq 断号")), `断号 = 丢弃 + 留痕(不静默补):${r2.warnings.length} 条告警`);
  const sink3 = agui.loopbackSink();
  const r3 = await core.deliverOutput(sink3.channel, "U-1", core.streamDoc(docShort, { emptyFirst: true, chunk: 80 }), { sessionKey: "ag-ui:U-9", coalesceMs: 500 });
  ok(r3.mode === "stream" && r3.desynced === false, `coalesceMs=500 只是节拍上限,真投递时长不等(跑通 = 断言)`);
}

// ④ 429(双字段 + 只推迟不提前)
ok(core.outputRetryAfterMs({ retry_after: 30 }) === 30000 && core.outputRetryAfterMs({ retryAfterMs: 500 }) === 500, "429 双字段:retry_after(秒)+ retryAfterMs(毫秒)");
{
  let now = 0;
  const slept = [];
  const pump = new core.OutputSnapshotCoalescer({ minGapMs: 10, now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; } });
  pump.put(docShort);
  await pump.take();
  pump.put(docShort);
  pump.noteRetryAfter(5000);
  const before = now;
  await pump.take();
  ok(now - before === 5000, "退让只推迟,不提前(backoffUntil 后延 5000,其间照常收新快照)");
}

// ⑤ 幂等:once_key 整串全等(重放 = dedup,不是新行)
{
  const queue = agui.makeEffectsQueue();
  queue.addEffect("deliver_report", { x: 1 }, "deliver:t1:a1");
  queue.addEffect("deliver_report", { x: 1 }, "deliver:t1:a1");
  queue.addEffect("deliver_report", { x: 1 }, "deliver:t1:a2");
  ok(queue.rows.size === 2 && [...queue.rows.keys()].join(",") === "deliver:t1:a1,deliver:t1:a2", "once_key 整串全等比较(deliver:<ticketId>:<assignmentId>)");
  const durable = await core.deliverOutput({ send: async () => {} }, "U-1", docShort, { durable: { queue, ticketId: "t9", assignmentId: "a9" }, coalesceMs: 0 });
  const durable2 = await core.deliverOutput({ send: async () => {} }, "U-1", docShort, { durable: { queue, ticketId: "t9", assignmentId: "a9" }, coalesceMs: 0 });
  ok(durable.durableFinal?.deduped === false && durable2.durableFinal?.deduped === true, "两次投递 = 一条 effect(重放不重复)");
}

// ⑥ 非 public 只 digest + `redacted` 标 + `subagentRunId` 只做归属标注(不自动接受)
{
  const envs = agui.channelMessageToAguiMessage(docLong, { sessionKey: "custom-channel-bridge:G-1", docId: "t9:a9", public: false, redacted: true, digest: "【摘要】网关重试窗口 3 笔未回写" });
  ok(envs.length === 1 && !JSON.stringify(envs).includes("x".repeat(200)) && envs[0].redacted === true, "非 public ⇒ 整份 200 字不进 text 面(只 digest,1 个摘要信封)+ redacted 标随信封");
  const pub = agui.channelMessageToAguiMessage(docLong, { sessionKey: "custom-channel-bridge:G-1", docId: "t9:a9" });
  ok(pub.length > 1 && JSON.stringify(pub).includes("x".repeat(200)), "public ⇒ 摊分信封带全文(双射反证:同入参非 public 才截)");
  const sub = agui.channelMessageToAguiMessage("hi", { sessionKey: "custom-channel-bridge:G-1", subagentRunId: "r-1" });
  ok(sub[0].subagentRunId === "r-1", "subagentRunId = 归属/审计标注(本包不自建派发入口,也不自动接受)");
}

// ⑦ #142 白名单守卫(跨包形状对账):引用形态 ⊥ 权限键 ⊥ 白名单
{
  const ref = "token@ag-ui:3471/threads";
  ok(!resolver.defaultResolvers().has("ag-ui") && !resolver.defaultResolvers().has("AG-UI-compatible"), "当前登记面没有 ag-ui / AG-UI-compatible(0 命中 = 现状,不是要删的东西)");
  ok(resolver.resolverRefPath("ag-ui:3471") === null, "裸 transport 名 `ag-ui:3471` 不是引用(引用 = 带 `@` 的端点形制)");
  eq(resolver.danglingResolverDecls({ endpoint: ref }), [ref], "自定义 transport 端点形制 = 引用 ⇒ 未登记 = 悬空 ⇒ 审计点名(fail-closed,不静默透传)");
  const registered = new resolver.ResolverRegistry(resolver.pluginResolvers("ag-ui", ["ag-ui"]));
  ok(registered.has("ag-ui") && registered.resolve(ref).ok === true, "登记面 = 这一处:加了 provider 名 ⇒ 同一处可解析(要登记的是它,不是 21 个 channel id)");
  eq(resolver.resolverKeysFromConfig({ endpoint: ref }, registered), ["resolver:ag-ui"], "权限键派生与登记无关(dangling 为空 ≠ 白名单完成)");
}
process.exit(fails === 0 ? 0 : 1);
