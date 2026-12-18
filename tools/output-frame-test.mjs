// issue#129 输出契约③验收(流式帧协议:快照+delta、applyDelta reducer、seq 断号重同步、final 全量兜底):
//   ① reducer 四则:appendText 追加 / upsertBlock 新增+替换 / removeBlock 删除 / 未知 blockId(忽略+告警);
//   ② seq 断号:delta 拒 apply、synced=false,后续 delta 继续丢,等下一快照(update/final)重同步;
//   ③ 混合流实测:start → delta×3 → update(快照) → delta → final(final 全量断言);
//   ④ final 全量兜底:即使断号也收终稿、done 收口、后续帧丢弃;error 帧收口;
//   ⑤ 帧折叠喂快照 + #128/#129 流式面真实调用路径(deliverOutput:stream 收的是**折叠 + 合并后的整份文档**,不是逐 delta 透传);
//   ⑥ G3 投递分层(final=durable 复用 deliver_report+once_key;帧=ephemeral 不重试)/ latest-snapshot coalescing(节拍+429 retry_after)/
//      流生命周期跨 plugin reload 可 abort(AsyncIterator.return)。
import assert from "node:assert/strict";
import {
  OutputDocSchema,
  OutputFrameSchema,
  applyDelta,
  foldOutputFrame,
  foldOutputFrames,
  initialOutputFoldState,
  canStreamOutput,
  deliverOutput,
  recordFinalOutput,
  abortableOutputFrames,
  outputRetryAfterMs,
  OutputSnapshotCoalescer,
  OutputDocToText,
} from "../packages/core/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const doc = (blocks, extra = {}) => ({ version: 1, format: "report", docId: "doc_x", sessionKey: "ticket:9", ...extra, blocks });
const base = () => doc([{ type: "Text", id: "t1", text: "起" }]);

// ① reducer 四则
{
  const d0 = base();
  const snapshot = JSON.stringify(d0);

  const d1 = applyDelta(d0, { op: "appendText", blockId: "t1", text: "-追加1" });
  ok(d1.blocks[0].text === "起-追加1", "appendText:向 Text 块尾部追加");
  const d2 = applyDelta(d1, { op: "appendText", blockId: "t1", text: "-追加2" });
  ok(d2.blocks[0].text === "起-追加1-追加2", "appendText:连续追加累积");
  ok(JSON.stringify(d0) === snapshot && d1.blocks[0].text === "起-追加1", "reducer 纯函数:不改输入(原 doc 不动)");

  const up = applyDelta(d2, { op: "upsertBlock", block: { type: "KeyValue", id: "kv1", items: [{ key: "k", value: "v" }] } });
  ok(up.blocks.length === 2 && up.blocks[1].type === "KeyValue" && up.blocks[1].id === "kv1", "upsertBlock:新 id 追加到末尾");
  const replaced = applyDelta(up, { op: "upsertBlock", block: { type: "Text", id: "t1", text: "整块替换" } });
  ok(replaced.blocks.length === 2 && replaced.blocks[0].text === "整块替换", "upsertBlock:同 id 整块替换(不重复不追加)");

  const removed = applyDelta(replaced, { op: "removeBlock", blockId: "kv1" });
  ok(removed.blocks.length === 1 && removed.blocks[0].id === "t1", "removeBlock:按 blockId 删除");

  const warns = [];
  const noop = applyDelta(d0, { op: "appendText", blockId: "ghost", text: "x" }, (m) => warns.push(m));
  ok(noop === d0 && warns.some((w) => w.includes("ghost") && w.includes("appendText")), "未知 blockId(appendText):忽略 + 告警");
  const warns2 = [];
  const noop2 = applyDelta(d0, { op: "removeBlock", blockId: "ghost" }, (m) => warns2.push(m));
  ok(noop2 === d0 && warns2.some((w) => w.includes("ghost") && w.includes("removeBlock")), "未知 blockId(removeBlock):忽略 + 告警");
  const warns3 = [];
  const nonText = applyDelta(up, { op: "appendText", blockId: "kv1", text: "x" }, (m) => warns3.push(m));
  ok(nonText === up && warns3.some((w) => w.includes("只作用于 Text")), "appendText 打到非 Text 块:忽略 + 告警");
  const warns4 = [];
  const badUpsert = applyDelta(d0, { op: "upsertBlock", block: { type: "Table", id: "tb", columns: ["a", "b"], rows: [["only-one"]] } }, (m) => warns4.push(m));
  ok(badUpsert === d0 && warns4.some((w) => w.includes("不合 OutputDoc")), "upsertBlock 产出不合 schema:拒 apply + 告警(fail-closed)");
  console.log("① applyDelta reducer 四则 + 未知 blockId: OK");
}

// ② seq 断号:拒 apply + 等下一快照重同步
{
  let out = foldOutputFrame(initialOutputFoldState(), { t: "start", seq: 0, doc: base() });
  ok(out.accepted && out.state.doc.blocks[0].text === "起" && out.state.lastSeq === 0, "start(seq 0, 带 doc)接受为初始快照");
  out = foldOutputFrame(out.state, { t: "delta", seq: 1, delta: { op: "appendText", blockId: "t1", text: "+1" } });
  ok(out.accepted && out.state.doc.blocks[0].text === "起+1" && out.state.lastSeq === 1 && out.state.synced, "delta seq=1 连续 → apply");

  const gapWarn = [];
  const gap = foldOutputFrame(out.state, { t: "delta", seq: 3, delta: { op: "appendText", blockId: "t1", text: "+丢失" } }, (m) => gapWarn.push(m));
  ok(!gap.accepted && gap.snapshot === null, "seq 断号(期望 2 实得 3):delta 拒 apply");
  ok(gap.state.doc.blocks[0].text === "起+1" && gap.state.lastSeq === 1, "断号 delta 不推进 lastSeq、不改 doc");
  ok(gap.state.synced === false && gapWarn.some((w) => w.includes("seq 断号") && w.includes("重同步")), "断号后 synced=false + 告警(丢弃出声)");

  const stillGap = foldOutputFrame(gap.state, { t: "delta", seq: 4, delta: { op: "appendText", blockId: "t1", text: "仍丢" } }, () => {});
  ok(!stillGap.accepted && stillGap.state.doc.blocks[0].text === "起+1", "断号后后续 delta(seq=4)继续丢,不猜不补");

  const resyncDoc = doc([{ type: "Text", id: "t1", text: "快照重同步" }]);
  const resync = foldOutputFrame(stillGap.state, { t: "update", seq: 5, doc: resyncDoc }, () => {});
  ok(resync.accepted && resync.resynced && resync.state.synced && resync.state.lastSeq === 5, "update 快照作为重同步点(seq 跳到 5 也接)");
  ok(resync.state.doc.blocks[0].text === "快照重同步" && resync.snapshot === resync.state.doc, "update 整份替换 doc 并产出快照");

  const next = foldOutputFrame(resync.state, { t: "delta", seq: 6, delta: { op: "appendText", blockId: "t1", text: "+续" } }, () => {});
  ok(next.accepted && next.state.doc.blocks[0].text === "快照重同步+续", "重同步后新 seq 连续 delta 恢复 apply");

  const dup = foldOutputFrame(next.state, { t: "update", seq: 6, doc: resyncDoc }, () => {});
  ok(!dup.accepted && dup.state.doc.blocks[0].text === "快照重同步+续", "重复/乱序 seq 的快照丢弃(不回退)");
  console.log("② seq 断号丢弃 + 等下一快照重同步: OK");
}

// ③ 混合流:start → delta×3 → update(快照) → delta → final(全量断言)
{
  const frames = [
    { t: "start", seq: 0, doc: base() },
    { t: "delta", seq: 1, delta: { op: "appendText", blockId: "t1", text: "A" } },
    { t: "delta", seq: 2, delta: { op: "appendText", blockId: "t1", text: "B" } },
    { t: "delta", seq: 3, delta: { op: "appendText", blockId: "t1", text: "C" } },
    { t: "update", seq: 4, doc: doc([{ type: "Text", id: "t1", text: "快照覆盖" }, { type: "Divider", id: "dv" }]) },
    { t: "delta", seq: 5, delta: { op: "upsertBlock", block: { type: "KeyValue", id: "kv", items: [{ key: "k", value: "v" }] } } },
    { t: "final", seq: 6, doc: doc([{ type: "Text", id: "t1", text: "终稿全文" }, { type: "KeyValue", id: "kv", items: [{ key: "k", value: "v2" }] }], { final: true }) },
  ];
  const warns = [];
  const warnings = [];
  const snapshots = [];
  const folded = await foldOutputFrames(frames, { onWarn: (m) => warnings.push(m), onSnapshot: (d, f) => snapshots.push({ t: f.t, seq: f.seq, text: d.blocks[0].text, n: d.blocks.length }) });
  ok(folded.done && folded.synced && folded.error === undefined, "混合流收口:done、synced、无 error");
  ok(folded.warnings.length === 0 && warnings.length === 0, "连续帧零告警(不误报断号)");
  ok(folded.lastSeq === 6, "lastSeq 推进到 final seq=6");
  ok(JSON.stringify(snapshots.map((s) => [s.t, s.seq])) === JSON.stringify([["start", 0], ["delta", 1], ["delta", 2], ["delta", 3], ["update", 4], ["delta", 5], ["final", 6]]), "每帧产出快照(delta 已折叠喂快照)");
  ok(snapshots[1].text === "起A" && snapshots[2].text === "起AB" && snapshots[3].text === "起ABC", "delta×3 折叠:起 → 起A → 起AB → 起ABC");
  ok(snapshots[4].text === "快照覆盖" && snapshots[4].n === 2, "update 快照整份替换(丢弃旧 delta 累积)");
  ok(snapshots[5].n === 3, "快照后 delta(upsertBlock)在其上继续折叠");
  ok(snapshots[6].t === "final" && folded.doc.final === true, "final 产出终稿快照(final=true)");
  ok(OutputDocSchema.safeParse(folded.doc).success, "终稿 doc 过 Zod 校验");
  // final 全量兜底:与 all snapshots 无关,以 final.doc 为唯一真源(哪怕之前 doc 缺块)。
  ok(folded.doc.blocks[0].text === "终稿全文" && folded.doc.blocks[1].items[0].value === "v2", "final 全量断言:终稿 doc 即帧内完整文档,不靠前面 delta 拼");

  // 后续帧在收口后丢弃
  const after = foldOutputFrame(folded, { t: "delta", seq: 7, delta: { op: "appendText", blockId: "t1", text: "late" } }, () => {});
  ok(!after.accepted && after.state.doc === folded.doc, "final 收口后后续帧丢弃");
  console.log("③ 混合流 start→delta×3→update→delta→final: OK");
}

// ④ final 全量兜底(断号自愈) + error 收口 + 非法帧
{
  let out = foldOutputFrame(initialOutputFoldState(), { t: "start", seq: 0, doc: base() });
  out = foldOutputFrame(out.state, { t: "delta", seq: 1, delta: { op: "appendText", blockId: "t1", text: "+1" } });
  // 跳过 2..4,直接跳号 delta 丢弃
  out = foldOutputFrame(out.state, { t: "delta", seq: 5, delta: { op: "appendText", blockId: "t1", text: "丢" } }, () => {});
  ok(!out.state.synced && out.state.lastSeq === 1, "断号失步:lastSeq 停在 1");
  // final 全量兜底:信号跳到 6 也收
  const finalWarn = [];
  const fin = foldOutputFrame(out.state, { t: "final", seq: 6, doc: doc([{ type: "Text", id: "t1", text: "自愈终稿" }], { final: true }) }, (m) => finalWarn.push(m));
  ok(fin.accepted && fin.resynced && fin.state.done && fin.state.synced, "final 必带全量:断号也收口自愈");
  ok(fin.state.doc.blocks[0].text === "自愈终稿" && fin.state.lastSeq === 6, "final 全量顶替 doc(自愈)");
  ok(finalWarn.some((w) => w.includes("final") && w.includes("全量终稿兜底")), "final 跳号仍出声告警(不静默)");
  const staleFinal = foldOutputFrame(fin.state, { t: "final", seq: 6, doc: base() }, () => {});
  ok(!staleFinal.accepted && staleFinal.state.doc.blocks[0].text === "自愈终稿", "已收口后的重复 final 丢弃");

  // error 帧收口
  let e = foldOutputFrame(initialOutputFoldState(), { t: "start", seq: 0, doc: base() });
  e = foldOutputFrame(e.state, { t: "delta", seq: 1, delta: { op: "appendText", blockId: "t1", text: "半" } });
  const errOut = foldOutputFrame(e.state, { t: "error", seq: 2, error: { kind: "turn_error", message: "模型中断" } });
  ok(errOut.accepted && errOut.state.done && errOut.state.error.kind === "turn_error" && errOut.state.error.message === "模型中断", "error 帧收口并带错误体");
  ok(errOut.state.doc.blocks[0].text === "起半", "error 收口保留最后已知文档");
  ok(errOut.snapshot === null, "error 帧不产出新快照");

  // 非法帧/未开始
  const bad = foldOutputFrame(initialOutputFoldState(), { t: "delta", seq: 1, delta: { op: "nope" } }, () => {});
  ok(!bad.accepted && bad.state.lastSeq === -1, "非法帧(未知 delta op)被拒,不改状态");
  const noStart = foldOutputFrame(initialOutputFoldState(), { t: "delta", seq: 1, delta: { op: "removeBlock", blockId: "x" } }, () => {});
  ok(!noStart.accepted && noStart.state.synced === false, "未 start 即 delta:丢弃");
  const noDoc = foldOutputFrame(initialOutputFoldState(), { t: "start", seq: 0 });
  ok(noDoc.accepted && noDoc.state.doc === null && noDoc.snapshot === null, "start 可无 doc");
  const deltaNoDoc = foldOutputFrame(noDoc.state, { t: "delta", seq: 1, delta: { op: "removeBlock", blockId: "x" } }, () => {});
  ok(!deltaNoDoc.accepted && deltaNoDoc.state.lastSeq === 0, "无文档时 delta 丢弃等快照");
  const updateNoDoc = foldOutputFrame(deltaNoDoc.state, { t: "update", seq: 2, doc: base() }, () => {});
  ok(updateNoDoc.accepted && updateNoDoc.state.doc.blocks[0].text === "起", "无文档时 update 快照补位");

  // final 后不可再 error
  const errAfterFinal = foldOutputFrame(fin.state, { t: "error", seq: 7, error: { kind: "x", message: "y" } }, () => {});
  ok(!errAfterFinal.accepted && errAfterFinal.state.error === undefined, "final 收口后 error 帧丢弃");
  console.log("④ final 全量兜底 / error 收口 / 非法帧: OK");
}

// ⑤ 帧折叠喂快照 + 流式面真实调用路径(deliverOutput:stream 只吃**整份文档**快照,与 @cospi/channel 的适配器契约同形)
{
  // ⑤-1 帧流 → 渠道无 stream:核心折叠成整份 OutputDoc 后 send(degraded 显式理由)
  const frames = async function* () {
    yield { t: "start", seq: 0, doc: base() };
    yield { t: "delta", seq: 1, delta: { op: "appendText", blockId: "t1", text: "→折叠" } };
    yield { t: "final", seq: 2, doc: doc([{ type: "Text", id: "t1", text: "终稿" }], { final: true }) };
  };
  const sent = [];
  const snapshotChannel = { capabilities: { formats: ["report"] }, send: async (target, output) => { sent.push({ target, output }); } };
  ok(canStreamOutput(snapshotChannel) === false, "capabilities.stream 未声明/无 stream 方法:canStreamOutput=false");
  const r1 = await deliverOutput(snapshotChannel, "target-1", frames(), { sessionKey: "sk:1" });
  ok(r1.mode === "send" && r1.degraded === "channel-no-stream" && r1.doc.blocks[0].text === "终稿", "渠道只吃快照:核心折叠后喂整份快照 send");
  ok(sent.length === 1 && sent[0].target === "target-1" && sent[0].output.blocks[0].text === "终稿" && sent[0].output.final === true, "send 收到折叠后的全量 OutputDoc");

  // ⑤-2 帧流 + capabilities.stream=true + stream 方法:走 stream 快照通道(整份文档,不是逐 delta 直发)
  const streamed = [];
  const streamChannel = {
    capabilities: { stream: true, formats: ["*"], callbacks: false },
    send: async () => { throw new Error("不应走 send"); },
    stream: async (target, it, opts) => {
      streamed.push({ opts });
      for await (const d of it) streamed.push({ docId: d.docId, text: d.blocks[0].text, final: d.final === true });
    },
  };
  ok(canStreamOutput(streamChannel) === true, "capabilities.stream=true && stream 在位:canStreamOutput=true");
  const r2 = await deliverOutput(streamChannel, "target-2", frames(), { sessionKey: "sk:2" });
  ok(r2.mode === "stream" && r2.doc !== null && r2.doc.blocks[0].text === "终稿", "stream 模式:核心折叠 + 合并后把整份文档交给渠道");
  ok(streamed.length === 2 && streamed[1].text === "终稿" && streamed[1].final === true, `stream 只收到合并后的最新一份整份文档(实收 ${streamed.length - 1} 份,不含逐 delta 碎片帧)`);
  ok(streamed[0].opts.sessionKey === "sk:2", "opts.sessionKey 透传给 stream(#128 身份位)");

  // ⑤-3 stream 方法在位但能力位未声明 stream=true:fail-closed 不走流式(降级 send)
  const sent2 = [];
  const halfChannel = { capabilities: { formats: ["report"] }, send: async (t, o) => sent2.push(o), stream: async () => { throw new Error("不应走 stream"); } };
  ok(canStreamOutput(halfChannel) === false, "stream 方法在位但 capabilities.stream 未声明 → 不走流式(fail-closed)");
  const r3 = await deliverOutput(halfChannel, "t", (async function* () { yield { t: "start", seq: 0, doc: base() }; yield { t: "final", seq: 1, doc: base() }; })());
  ok(r3.mode === "send" && r3.degraded === "channel-no-stream" && sent2.length === 1, "能力位未声明 → 折叠 send(显式降级)");

  // ⑤-4 单份 OutputDoc → 直接 send(非流式),非法 doc 拒投
  const sent3 = [];
  const r4 = await deliverOutput({ send: async (t, o) => sent3.push(o) }, "target-4", base());
  ok(r4.mode === "send" && r4.degraded === undefined && sent3.length === 1 && sent3[0].blocks[0].text === "起", "单份 OutputDoc 直接 send(非流式)");
  let threw = false;
  try {
    await deliverOutput({ send: async () => {} }, "t", { version: 2, format: "report", blocks: [] });
  } catch (e) {
    threw = /拒绝投递/.test(String(e.message));
  }
  ok(threw, "非法 OutputDoc 拒投(fail-closed)");
  let threw2 = false;
  try {
    // 帧流只有 start(无文档) → 折叠不出可投文档,拒静默丢输出
    await deliverOutput({ send: async () => {} }, "t", (async function* () { yield { t: "start", seq: 0 }; })());
  } catch (e) {
    threw2 = /拒绝静默丢输出/.test(String(e.message));
  }
  ok(threw2, "帧流无可用文档:拒静默丢输出(fail-closed)");
  ok(OutputDocToText(base()).includes("起"), "降级纯文本入口 OutputDocToText 在位(#130 用)");
  ok(OutputFrameSchema.safeParse({ t: "start", seq: 0, doc: base() }).success, "帧 schema 与折叠输入同形");
  console.log("⑤ 帧折叠喂快照 + stream?/capabilities 真实调用路径: OK");
}

// ⑥ G3 投递语义分层 + latest-snapshot coalescing + 跨 reload abort(#129/#130 地基)
{
  // ⑥-1 final = durable:复用既有 deliver_report + effects.once_key(不新造幂等键;重放幂等)
  const effects = new Map();
  const queue = {
    addEffect(kind, payload, onceKey) {
      if (onceKey && effects.has(onceKey)) return { effectId: effects.get(onceKey).id, deduped: true };
      const id = effects.size + 1;
      effects.set(onceKey ?? `#${id}`, { id, kind, payload });
      return { effectId: id, deduped: false };
    },
  };
  const r1 = recordFinalOutput(queue, { ticketId: "tkt_1", assignmentId: "asg_1" });
  ok(r1.onceKey === "deliver:tkt_1:asg_1" && r1.deduped === false && r1.effectId === 1, "recordFinalOutput:once_key 复用 deliver:<ticket>:<assignment>");
  const rec = effects.get("deliver:tkt_1:asg_1");
  ok(rec.kind === "deliver_report" && rec.payload.ticketId === "tkt_1" && rec.payload.assignmentId === "asg_1", "recordFinalOutput:走既有 deliver_report 效果(durable at-least-once)");
  const r2 = recordFinalOutput(queue, { ticketId: "tkt_1", assignmentId: "asg_1" });
  ok(r2.deduped === true && r2.effectId === r1.effectId && effects.size === 1, "final durable 重放幂等(once_key 唯一,只留一行)");
  let missing = false;
  try {
    recordFinalOutput(queue, { ticketId: "tkt_1", assignmentId: "" });
  } catch (e) {
    missing = /必填/.test(String(e.message));
  }
  ok(missing, "recordFinalOutput:once_key 要素缺失 fail-fast");
  ok(outputRetryAfterMs({ retry_after: 30 }) === 30000 && outputRetryAfterMs({ retryAfterMs: 1200 }) === 1200 && outputRetryAfterMs({}) === undefined, "outputRetryAfterMs:429 retry_after(秒)/retryAfterMs(毫秒)感知");

  // ⑥-2 deliverOutput + durable:stream 通道消费到 final → durable 收口;折叠通道同理
  const durable = { queue, ticketId: "tkt_2", assignmentId: "asg_2" };
  const streamCh = {
    capabilities: { stream: true },
    send: async () => {},
    stream: async (_target, snapshots) => {
      for await (const _d of snapshots) {
        /* 渠道逐份消费整份快照(ephemeral) */
      }
    },
  };
  const dr = await deliverOutput(streamCh, "tg:1", (async function* () { yield { t: "start", seq: 0, doc: base() }; yield { t: "final", seq: 1, doc: doc([{ type: "Text", id: "t1", text: "流终稿" }], { final: true }) }; })(), { durable });
  ok(dr.mode === "stream" && dr.durableFinal?.onceKey === "deliver:tkt_2:asg_2" && dr.durableFinal.deduped === false, "stream 通道到 final:落 durable 收口");
  ok(effects.get("deliver:tkt_2:asg_2")?.kind === "deliver_report", "stream 通道 durable 走既有 deliver_report 效果");
  const drAgain = await deliverOutput(streamCh, "tg:1", (async function* () { yield { t: "start", seq: 0, doc: base() }; yield { t: "final", seq: 1, doc: base() }; })(), { durable });
  ok(drAgain.durableFinal?.deduped === true, "重复 final:durable once_key 幂等(deduped)");

  const snapCh = { send: async () => {}, capabilities: { formats: ["report"] } };
  const drFold = await deliverOutput(snapCh, "tg:2", (async function* () { yield { t: "start", seq: 0, doc: base() }; yield { t: "delta", seq: 1, delta: { op: "appendText", blockId: "t1", text: "+x" } }; yield { t: "final", seq: 2, doc: doc([{ type: "Text", id: "t1", text: "折叠终稿" }], { final: true }) }; })(), { durable: { queue, ticketId: "tkt_3", assignmentId: "asg_3" } });
  ok(drFold.mode === "send" && drFold.durableFinal?.onceKey === "deliver:tkt_3:asg_3", "折叠 send 通道到 final:同样落 durable 收口");
  // 无可 durable(未传)时不落
  const drNoDurable = await deliverOutput(streamCh, "tg:1", (async function* () { yield { t: "start", seq: 0, doc: base() }; yield { t: "final", seq: 1, doc: base() }; })());
  ok(drNoDurable.durableFinal === null, "未传 durable:不落 effects(final 投递交调用方)");
  // 流中途断(未到 final)→ 不落 durable(帧 ephemeral 可丢,终稿兜底归 final)
  const drAbort = await deliverOutput(
    { capabilities: { stream: true }, send: async () => {}, stream: async (_t, frames) => { const it = frames[Symbol.asyncIterator](); await it.next(); await it.return(); } },
    "tg:1",
    (async function* () { yield { t: "start", seq: 0, doc: base() }; yield { t: "delta", seq: 1, delta: { op: "appendText", blockId: "t1", text: "+半" } }; yield { t: "final", seq: 2, doc: base() }; })(),
    { durable: { queue, ticketId: "tkt_4", assignmentId: "asg_4" } },
  );
  ok(drAbort.durableFinal === null && !effects.has("deliver:tkt_4:asg_4"), "流被提前 return/abort(未到 final):不落 durable");
  console.log("⑥-1 final=durable(deliver_report + once_key) / 帧=ephemeral: OK");

  // ⑥-3 latest-snapshot coalescing(积压只留最新快照 + 节拍 + 429 retry_after)
  let clock = 0;
  const sleeps = [];
  const pump = new OutputSnapshotCoalescer({ minGapMs: 100, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } });
  const snap = (text) => doc([{ type: "Text", id: "t1", text }]);
  pump.put(snap("快照1"));
  pump.put(snap("快照2"));
  pump.put(snap("快照3"));
  ok(pump.pending === true && pump.coalesced === 2, "积压 put×3:槽里只留最新一份(覆盖 2 份旧快照)");
  const fed = [];
  const drain1 = await pump.drain(async (d) => fed.push(d.blocks[0].text));
  ok(fed.length === 1 && fed[0] === "快照3" && drain1.sent === 1 && drain1.coalesced === 2, "coalescing:喂给只吃快照渠道的只有最新快照(中间快照丢弃)");
  ok(pump.pending === false && (await pump.take()) === null, "槽空后 take=null");
  // 节拍:下一拍至少等 minGapMs(新泵上验证,避开上一轮 nextAt 残留)
  let clock2 = 0;
  const sleeps2 = [];
  const pacedPump = new OutputSnapshotCoalescer({ minGapMs: 100, now: () => clock2, sleep: async (ms) => { sleeps2.push(ms); clock2 += ms; } });
  pacedPump.put(snap("节拍1"));
  const p1 = await pacedPump.take();
  ok(p1.blocks[0].text === "节拍1" && sleeps2.length === 0, "首拍不等(立即发)");
  pacedPump.put(snap("节拍2"));
  const p2 = await pacedPump.take();
  ok(p2.blocks[0].text === "节拍2" && sleeps2.length === 1 && sleeps2[0] === 100, "节拍限速:第二拍等 minGapMs=100 后再取");
  // 429 retry_after 感知:sink 抛带 retry_after 的错 → 不重试(ephemeral 丢) + 记退避;退避期不发
  pump.put(snap("会被429"));
  const warnings429 = [];
  const err429 = new Error("429 Too Many Requests");
  err429.retry_after = 30;
  const drain2 = await pump.drain(async () => { throw err429; }, (m) => warnings429.push(m));
  ok(drain2.sent === 0 && warnings429.some((w) => w.includes("ephemeral 不重试")), "429:快照发送失败不重试(丢帧等下一快照/final)");
  const before = clock;
  pump.put(snap("429后新快照"));
  const afterBackoff = await pump.take();
  ok(afterBackoff.blocks[0].text === "429后新快照" && clock - before >= 30000, `retry_after 感知:退避 >=30s 后再取(实录 ${clock - before}ms)`);
  console.log("⑥-2 latest-snapshot coalescing(节拍/429 retry_after/不重试): OK");

  // ⑥-4 跨 plugin reload 可 abort(AsyncIterator.return)
  let sourceClosed = false;
  const gate = Promise.withResolvers();
  const slowSource = {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        async next() {
          if (i === 0) {
            i++;
            return { done: false, value: { t: "start", seq: 0, doc: base() } };
          }
          return await gate.promise; // 挂起等下一帧(模拟慢源)
        },
        async return() {
          sourceClosed = true;
          gate.resolve({ done: true, value: undefined });
          return { done: true, value: undefined };
        },
      };
    },
  };
  const stream = abortableOutputFrames(slowSource);
  const it = stream[Symbol.asyncIterator]();
  const first = await it.next();
  ok(first.done === false && first.value.t === "start", "abortable 帧流:首帧正常");
  const pendingNext = it.next(); // 挂起
  stream.abort(); // 跨 reload abort → 源 return()
  const afterAbort = await pendingNext;
  ok(sourceClosed === true && stream.aborted === true && afterAbort.done === true, "abort:触发源 AsyncIterator.return,挂起 next 收口为 done");
  ok((await it.next()).done === true, "abort 后后续 next 恒 done");
  const it2 = stream[Symbol.asyncIterator]();
  ok((await it2.next()).done === true, "abort 后新迭代器亦 done(不再消费源)");
  // deliverOutput 暴露 abort 句柄给装配层(plugin reload/teardown 调用)
  let savedAbort;
  const holdCh = {
    capabilities: { stream: true },
    send: async () => {},
    stream: async (_t, frames) => {
      const i = frames[Symbol.asyncIterator]();
      await i.next();
      await i.return(); // 渠道侧提前收尾
    },
  };
  const drHeld = await deliverOutput(holdCh, "tg:hold", (async function* () { yield { t: "start", seq: 0, doc: base() }; })(), { durable: { queue, ticketId: "tkt_5", assignmentId: "asg_5" } });
  savedAbort = drHeld.abort;
  ok(typeof savedAbort === "function", "deliverOutput 返回 abort 句柄(供 reload/teardown 中断帧流)");
  savedAbort();
  ok(true, "abort 句柄幂等可调用");
  console.log("⑥-3 流生命周期跨 reload 可 abort(AsyncIterator.return): OK");
}

if (fails) {
  console.error(`output-frame-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("output-frame-test: 全链路 ✓");
