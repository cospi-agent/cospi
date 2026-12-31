// issue#128/#130 验收:渠道输出契约(send/stream 单形态)+ 降级三因(全非静默)+ coalescer。
//   ① 无流式源(模型侧无流式)→ 组装完整 OutputDoc 后 send(整份),不走 stream;
//   ② 渠道侧无流式(caps.stream=false / 无 stream 方法 / scope 不在 capabilities)→ 核心折叠后 send;
//   ③ 流式中途失败(error 帧 / 迭代器抛错=超时/中断)→ 渠道流式形态在位经 stream 发 error 快照收口,否则 send 显式错误文档;
//   ④ 每形态都 emit `output.degraded`,payload 带 { reason, degradeTo, sessionKey, at };
//   ⑤ coalescer 500ms 合并:积压只留最新一份整份快照(不逐 delta 直发);
//   ⑥ 空 capabilities → renderDoc(doc, []) 走纯文本(不把 OutputDoc 对象塞给纯文本渠道);
//   ⑦ 同 scope 两次 deliver 两条 effects 行(once_key 独立;同派遣重复排=去重一行)。
//   ⑨ sessionKey 缺省链(opts → doc.sessionKey → `<adapter>:<target>`,send/stream同键,#137);
//   ⑩ final durable:once_key `deliver:<ticket>:<assignment>` 幂等一行(#136);
//   ⑪ 429 retry_after 退让(effects 重排取 max(退避, retry_after))+ clearLive 中止收口(#136);
//   ⑫ kernel worker text_delta → 帧流 start→delta…→final → adapter.stream(非实时面不另开流,#135)。
// 用法: node tools/output-channel-test.mjs
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, EventBus, PURE_HOST, openDb, OutputDocToText, OutputSnapshotCoalescer } from "../packages/core/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";
import { PluginHost, StaticPluginLoader, manifestVersionAtLeast } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const box = mkdtempSync(join(tmpdir(), "output-channel-"));
const db = openDb(join(box, "cospi.db"));
const engine = new Engine(join(box, "e1"), { db, host: PURE_HOST, bus: new EventBus() });
const events = [];
const allDegraded = []; // 全流程降级事件累计(§4 三因齐备校验)
const channels = new ChannelManager({
  baseUrl: "http://127.0.0.1:1/v1",
  db,
  emit: (type, subject, data) => {
    events.push({ type, subject, data });
    if (type === "output.degraded") allDegraded.push({ subject, ...data });
    engine.emit(type, subject, data); // 同时落 domain_events(审计面可查)
  },
});

const mkDoc = (text, over = {}) => ({
  version: 1,
  format: "report",
  docId: "doc-1",
  sessionKey: "sk:u1",
  final: true,
  blocks: [{ type: "Text", id: "body", text }],
  ...over,
});
async function* frames(list) {
  for (const f of list) yield f;
}
const degOf = (e) => (e?.type === "output.degraded" ? e.data : undefined);
const lastDeg = () => degOf(events.at(-1));

// ── 适配器矩阵:live=流式形态在位;nostream=caps.stream:false;nomethod=caps.stream true 但无 stream 方法;
//    grouponly=scope 不在 capabilities;bare/emptycaps=空 capabilities(纯文本兜底) ──
const liveSends = [];
const liveStreams = [];
channels.register({
  name: "live",
  capabilities: ["dm", "group", "media"],
  caps: { stream: true, formats: ["report", "brief", "approval"], callbacks: true },
  send: async (target, output, opts) => {
    liveSends.push({ target, output, sessionKey: opts?.sessionKey });
  },
  stream: async (target, snapshots, opts) => {
    const got = [];
    for await (const d of snapshots) got.push(d);
    liveStreams.push({ target, got, sessionKey: opts?.sessionKey });
  },
  resolveTarget: (t) => ({ kind: t.startsWith("g") ? "group" : "dm", id: t }),
});
const nostreamSends = [];
const nostreamStreamCalls = [];
channels.register({
  name: "nostream",
  capabilities: ["dm"],
  caps: { stream: false, formats: ["report"] },
  send: async (target, output) => {
    nostreamSends.push({ target, output });
  },
  stream: async (target, snapshots) => {
    for await (const _ of snapshots) {
      /* 不应被调用 */
    }
    nostreamStreamCalls.push(target);
  },
  resolveTarget: (t) => ({ kind: "dm", id: t }),
});
const nomethodSends = [];
channels.register({
  name: "nomethod",
  capabilities: ["dm"],
  caps: { stream: true, formats: ["report"] }, // 声明了 stream 能力位却没有 stream 方法 → fail-closed 不走流式
  send: async (target, output) => {
    nomethodSends.push({ target, output });
  },
  resolveTarget: (t) => ({ kind: "dm", id: t }),
});
const grouponlySends = [];
const grouponlyStreamCalls = [];
channels.register({
  name: "grouponly",
  capabilities: ["group"], // dm 目标不在平台能力串里 → scope 不匹配 → 不走流式
  caps: { stream: true, formats: ["report"] },
  send: async (target, output) => {
    grouponlySends.push({ target, output });
  },
  stream: async (target, snapshots) => {
    for await (const _ of snapshots) {
      /* 不应被调用 */
    }
    grouponlyStreamCalls.push(target);
  },
  resolveTarget: (t) => ({ kind: "dm", id: t }),
});
const bareSends = [];
const emptyCapsSends = [];
channels.register({
  name: "bare",
  send: async (target, output) => {
    bareSends.push(output);
  },
  resolveTarget: (t) => ({ kind: "dm", id: t }),
});
channels.register({
  name: "emptycaps",
  capabilities: [],
  send: async (target, output) => {
    emptyCapsSends.push(output);
  },
  resolveTarget: (t) => ({ kind: "dm", id: t }),
});

// ───────────────────────── ① 无流式源(模型侧无流式)→ 组装完整 OutputDoc 后 send ─────────────────────────
{
  events.length = 0;
  liveSends.length = 0;
  liveStreams.length = 0;
  const full = mkDoc("第一份整份文档", { docId: "full-1" });
  await channels.deliverOutput("live", "u1", full, { sessionKey: "sk:u1", subject: "ticket:t1" });
  ok(liveSends.length === 1 && liveStreams.length === 0, "①无流式源(模型侧无流式)→ 走 send,不走 stream");
  const sent = liveSends[0]?.output;
  ok(sent && typeof sent === "object" && sent.docId === "full-1" && sent.blocks[0].text === "第一份整份文档", "①整份 OutputDoc 原样投递(scope ∈ capabilities 且 caps.formats 覆盖)");
  ok(liveSends[0].sessionKey === "sk:u1", "①sessionKey 透传给适配器");
  const d = lastDeg();
  ok(
    events.length === 1 && d?.reason === "no-stream-source" && d?.degradeTo === "send" && d?.sessionKey === "sk:u1" && typeof d?.at === "string",
    `①降级事件 output.degraded {reason:no-stream-source, degradeTo:send}:${JSON.stringify(d)}`,
  );
  // 纯文本直通:message 不是降级输出,不虚报 output.degraded
  await channels.deliverOutput("live", "u1", "纯文本消息", { sessionKey: "sk:u1" });
  ok(liveSends.at(-1)?.output === "纯文本消息" && events.length === 1, "①纯文本直通 send,不虚报降级");
}

// ───────────────────────── ② 渠道侧无流式(caps.stream=false / 无方法 / scope 不匹配)→ 折叠后 send ─────────────────────────
const okFrames2 = [
  { t: "start", seq: 0, doc: mkDoc("v1", { docId: "s2" }) },
  { t: "update", seq: 1, doc: mkDoc("v2", { docId: "s2" }) },
  { t: "final", seq: 2, doc: mkDoc("终稿 v3", { docId: "s2" }) },
];
{
  events.length = 0;
  nostreamSends.length = 0;
  await channels.deliverOutput("nostream", "u1", frames(okFrames2), { sessionKey: "sk:u2", subject: "ticket:t2" });
  ok(nostreamStreamCalls.length === 0 && nostreamSends.length === 1, "②caps.stream=false → 不走 stream,整份 send");
  ok(nostreamSends[0]?.output?.blocks?.[0]?.text === "终稿 v3", "②核心折叠出终稿整份文档后 send");
  const d = lastDeg();
  ok(d?.reason === "channel-no-stream" && d?.degradeTo === "send" && d?.sessionKey === "sk:u2", `②降级事件 output.degraded {reason:channel-no-stream, degradeTo:send}:${JSON.stringify(d)}`);

  // caps.stream 位 true 但无 stream 方法 → fail-closed 同样整份 send
  events.length = 0;
  await channels.deliverOutput("nomethod", "u1", frames(okFrames2), { sessionKey: "sk:u3" });
  ok(nomethodSends.length === 1 && nomethodSends[0]?.output?.blocks?.[0]?.text === "终稿 v3" && lastDeg()?.reason === "channel-no-stream", `②无 stream 方法(fail-closed)→ 整份 send + channel-no-stream:${JSON.stringify(lastDeg())}`);

  // scope 不在平台 capabilities → 不走流式且不投 OutputDoc 对象(renderDoc 纯文本兜底)
  events.length = 0;
  grouponlySends.length = 0;
  await channels.deliverOutput("grouponly", "u1", frames(okFrames2), { sessionKey: "sk:u4" });
  ok(grouponlyStreamCalls.length === 0 && grouponlySends.length === 1 && typeof grouponlySends[0]?.output === "string" && grouponlySends[0].output.includes("终稿 v3"), "②scope ∉ capabilities → 不走 stream,纯文本 send");
  ok(lastDeg()?.reason === "channel-no-stream" && lastDeg()?.degradeTo === "text", `②scope 不匹配降级 degradeTo:text:${JSON.stringify(lastDeg())}`);
}

// ───────────────────────── ③ 流式中途失败 → error 形态收口 ─────────────────────────
const errFrames = [
  { t: "start", seq: 0, doc: mkDoc("半程快照", { docId: "s3" }) },
  { t: "update", seq: 1, doc: mkDoc("半程快照2", { docId: "s3" }) },
  { t: "error", seq: 2, error: { kind: "stream_timeout", message: "timeout waiting provider" } },
];
{
  // 3a 渠道流式(error 块形态)在位 → 经 stream 发 error 快照收口
  events.length = 0;
  liveStreams.length = 0;
  liveSends.length = 0;
  await channels.deliverOutput("live", "u1", frames(errFrames), { sessionKey: "sk:u5", subject: "ticket:t5" });
  ok(liveStreams.length === 1 && liveSends.length === 0, "③流式中途失败 + 渠道流式形态在位 → 经 stream 收口(不走 send)");
  const closed = liveStreams[0]?.got ?? [];
  ok(closed.length === 1 && closed[0]?.error?.kind === "stream_timeout" && closed[0]?.final === true, "③stream 收到一份 error 快照收口(error 帧形态)");
  ok(
    closed[0]?.blocks?.some((b) => b.type === "Text" && b.text.includes("执行出错(stream_timeout): timeout waiting provider"))
      && closed[0]?.blocks?.some((b) => b.type === "Text" && b.text.includes("半程快照2")),
    "③错误正文显式非空且保留半程快照内容(不静默丢)",
  );
  const d = lastDeg();
  ok(d?.reason === "stream-error" && d?.degradeTo === "stream" && d?.sessionKey === "sk:u5", `③降级事件 output.degraded {reason:stream-error, degradeTo:stream}:${JSON.stringify(d)}`);

  // 3b 非流式渠道 → send 一份 error 文档(纯文本显式错误)
  events.length = 0;
  bareSends.length = 0;
  await channels.deliverOutput("bare", "u1", frames(errFrames), { sessionKey: "sk:u6", subject: "ticket:t6" });
  ok(typeof bareSends[0] === "string" && bareSends[0].includes("执行出错(stream_timeout): timeout waiting provider"), `③非流式渠道 → send 一份 error 文档:${String(bareSends[0]).slice(0, 80)}`);
  ok(lastDeg()?.reason === "stream-error" && lastDeg()?.degradeTo === "text", `③非流式 error 收口降级事件:${JSON.stringify(lastDeg())}`);

  // 3c 迭代器中途抛错(超时/中断)→ 同样 error 形态收口
  async function* broken() {
    yield { t: "start", seq: 0, doc: mkDoc("中断前快照", { docId: "s7" }) };
    throw new Error("provider interrupted (timeout)");
  }
  events.length = 0;
  liveStreams.length = 0;
  await channels.deliverOutput("live", "u1", broken(), { sessionKey: "sk:u7" });
  const got = liveStreams[0]?.got ?? [];
  ok(liveStreams.length === 1 && got.length === 1 && got[0]?.error?.kind === "stream_error" && got[0].blocks.some((b) => b.text.includes("provider interrupted (timeout)")), "③流中断(迭代器抛错)→ stream 发 error 快照收口且保留已有内容");
  ok(lastDeg()?.reason === "stream-error" && lastDeg()?.degradeTo === "stream", `③流中断降级事件 stream-error:${JSON.stringify(lastDeg())}`);
}

// ───────────────────────── ④ 每形态都 emit output.degraded 且 payload 带 reason+degradeTo ─────────────────────────
{
  const degs = allDegraded;
  ok(
    degs.length >= 6 && degs.every((d) => typeof d.reason === "string" && typeof d.degradeTo === "string" && typeof d.sessionKey === "string" && !Number.isNaN(Date.parse(d.at))),
    `④每形态 emit output.degraded 且 payload 带 {reason,degradeTo,sessionKey,at}(${degs.length} 条)`,
  );
  const reasons = new Set(degs.map((d) => d.reason));
  ok(reasons.has("no-stream-source") && reasons.has("channel-no-stream") && reasons.has("stream-error"), `④降级三因齐全:${[...reasons].join(",")}`);
  ok(["stream", "send", "text"].every((t) => degs.some((d) => d.degradeTo === t)), "④三落点(stream/send/text)均出现在降级事件里");
}

// ───────────────────────── ⑤ coalescer 500ms 合并(不逐 delta 直发)─────────────────────────
{
  // 5a 流式成功:5 份快照(含 delta→update 折叠)合并为最新一份整份快照投给 stream
  const okFrames = [
    { t: "start", seq: 0, doc: mkDoc("s8 v0", { docId: "s8" }) },
    { t: "update", seq: 1, doc: mkDoc("s8 v1", { docId: "s8" }) },
    { t: "update", seq: 2, doc: mkDoc("s8 v2", { docId: "s8" }) },
    { t: "update", seq: 3, doc: mkDoc("s8 v3", { docId: "s8" }) },
    { t: "final", seq: 4, doc: mkDoc("s8 终稿", { docId: "s8" }) },
  ];
  events.length = 0;
  liveStreams.length = 0;
  liveSends.length = 0;
  await channels.deliverOutput("live", "u1", frames(okFrames), { sessionKey: "sk:u8" });
  ok(liveStreams.length === 1 && liveStreams[0].got.length === 1 && liveStreams[0].got[0].blocks[0].text === "s8 终稿", `⑤coalescer 合并:5 份快照只投最新一份整份快照(实投 ${liveStreams[0]?.got?.length})`);
  ok(liveSends.length === 0 && events.length === 0, "⑤流式成功:不走降级 send,不 emit 降级事件");

  // 5b coalescer 单槽 500ms 节拍:积压只留最新(旧快照被覆盖丢弃)
  let clock = 0;
  const waits = [];
  const co = new OutputSnapshotCoalescer({ minGapMs: 500, now: () => clock, sleep: async (ms) => { waits.push(ms); clock += ms; } });
  const a = mkDoc("A", { docId: "a" });
  const b = mkDoc("B", { docId: "b" });
  const c = mkDoc("C", { docId: "c" });
  co.put(a);
  const first = await co.take();
  co.put(b);
  co.put(c); // 节拍等待期间被更新快照覆盖 → 只留最新
  const second = await co.take();
  ok(first?.docId === "a" && second?.docId === "c" && co.coalesced === 1, `⑤coalescer 单槽:积压只留最新一份(合并丢弃 ${co.coalesced} 份旧快照)`);
  ok(waits.length === 1 && waits[0] === 500, `⑤coalescer 500ms 默认节拍(take 间等待 ${waits[0]}ms)`);
}

// ───────────────────────── ⑥ 空 capabilities → renderDoc(doc, []) 纯文本兜底 ─────────────────────────
{
  events.length = 0;
  bareSends.length = 0;
  emptyCapsSends.length = 0;
  const d6 = mkDoc("空能力文档", { docId: "d6" });
  await channels.deliverOutput("bare", "u9", d6, { sessionKey: "sk:u9", subject: "ticket:t9" });
  ok(typeof bareSends.at(-1) === "string" && bareSends.at(-1) === OutputDocToText(d6), "⑥缺省 capabilities → renderDoc(doc, []) 纯文本兜底(不塞 OutputDoc 对象)");
  ok(lastDeg()?.reason === "channel-no-stream" && lastDeg()?.degradeTo === "text", `⑥空 capabilities 降级事件:${JSON.stringify(lastDeg())}`);
  await channels.deliverOutput("emptycaps", "u9", d6, { sessionKey: "sk:u10" });
  ok(typeof emptyCapsSends.at(-1) === "string" && emptyCapsSends.at(-1) === OutputDocToText(d6), "⑥capabilities: [] → 同样 renderDoc(doc, []) 纯文本兜底");
}

// ───────────────────────── ⑦ 同 scope 两次 deliver 两条 effects 行 ─────────────────────────
{
  const imSent = [];
  channels.register({
    name: "im",
    send: async (target, text, opts) => {
      imSent.push({ target, text, sessionKey: opts?.sessionKey });
    },
    resolveTarget: (t) => ({ kind: "dm", id: t }),
  });
  engine.onReport = async (t, asg) => {
    await channels.notify(t, asg ?? undefined);
  };
  const sub = engine.submit({ text: "同 scope 两次投递", trigger: "@local/im/alice", replyTo: "im:u7" });
  const ticketId = sub.ticketId;
  const asg1 = "asg_scope_1";
  const asg2 = "asg_scope_2";
  const insAsg = engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)");
  insAsg.run(asg1, ticketId, new Date().toISOString(), "done");
  insAsg.run(asg2, ticketId, new Date().toISOString(), "done");
  engine.addEffect("deliver_report", { ticketId, assignmentId: asg1 }, `deliver:${ticketId}:${asg1}`);
  engine.addEffect("deliver_report", { ticketId, assignmentId: asg2 }, `deliver:${ticketId}:${asg2}`);
  const dup = engine.addEffect("deliver_report", { ticketId, assignmentId: asg1 }, `deliver:${ticketId}:${asg1}`);
  ok(dup.deduped === true, "⑦同派遣重复排 deliver_report=once_key 去重(deduped)");
  const effRows = engine.db.$client.prepare("SELECT * FROM effects WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").all(ticketId);
  ok(effRows.length === 2, `⑦同 scope 两次 deliver 两条 effects 行(得 ${effRows.length})`);
  for (let i = 0; i < 80 && imSent.length < 2; i++) {
    engine.tick();
    await sleep(20);
  }
  ok(imSent.length === 2, `⑦两次 deliver 各自投递一次(sent ${imSent.length})`);
  ok(imSent.every((m) => m.target === "u7" && m.text.includes("同 scope 两次投递") && m.sessionKey === "im:u7"), "⑦同 scope=同通道同目标,内容完整且 sessionKey 同源");
  const outputEvents = engine.auditBundle(ticketId).output_events;
  ok(outputEvents.length === 2 && outputEvents.every((e) => e.type === "output.degraded"), `⑦审计面 output_events 可见两次降级(${outputEvents.length})`);
  // 同派遣再 notify:im_notify 认领已确认 → 不重发(幂等收口)
  await channels.notify(engine.getTicket(ticketId), asg1);
  ok(imSent.length === 2, "⑦同派遣重投不重发(im_notify 恰好一次)");
}

// ───────────────────────── ⑨ #137 sessionKey 缺省链(opts → doc.sessionKey → `<adapter>:<target>`)─────────────────────────
{
  liveSends.length = 0;
  liveStreams.length = 0;
  const docWithKey = mkDoc("带归属文档", { docId: "sk-doc", sessionKey: "sk:from-doc" });
  await channels.deliverOutput("live", "u11", docWithKey, {}); // 不给 opts.sessionKey → 取 doc.sessionKey
  ok(liveSends.at(-1)?.sessionKey === "sk:from-doc", `⑨sessionKey 缺省取 doc.sessionKey(适配器 opts 实收 ${liveSends.at(-1)?.sessionKey})`);
  const docNoKey = mkDoc("无归属文档", { docId: "sk-none" });
  delete docNoKey.sessionKey;
  await channels.deliverOutput("live", "u11", docNoKey, {});
  ok(liveSends.at(-1)?.sessionKey === "live:u11", `⑨doc 亦无 sessionKey → 缺省 <adapter>:<target>(实收 ${liveSends.at(-1)?.sessionKey})`);
  await channels.deliverOutput("live", "u11", frames(okFrames2), { sessionKey: "sk:stream-key" });
  ok(liveStreams.at(-1)?.sessionKey === "sk:stream-key", `⑨stream 同口径 sessionKey 落到 adapter stream opts(live 卡 upsert 同键,实收 ${liveStreams.at(-1)?.sessionKey})`);
}

// ───────────────────────── ⑩ #136 final durable:once_key deliver:<ticket>:<assignment> 幂等收口 ─────────────────────────
{
  const effDb = openDb(join(box, "cospi-dur.db"));
  const e10 = new Engine(join(box, "e-dur"), { db: effDb, host: PURE_HOST, bus: new EventBus() });
  const qCalls = [];
  const q = {
    addEffect: (kind, payload, onceKey) => {
      const r = e10.addEffect(kind, payload, onceKey);
      qCalls.push({ kind, payload, onceKey, deduped: r.deduped });
      return r;
    },
  };
  const ch10 = new ChannelManager({ baseUrl: "http://127.0.0.1:1/v1", db: effDb, effects: q });
  const sent10 = [];
  ch10.register({ name: "im2", send: async (t, txt, o) => sent10.push({ t, txt, sk: o?.sessionKey }), resolveTarget: (t) => ({ kind: "dm", id: t }) });
  e10.onReport = async (t, asg) => { await ch10.notify(t, asg ?? undefined); };
  const sub10 = e10.submit({ text: "durable 终稿", trigger: "@local/im2/alice", replyTo: "im2:u10" });
  const tid10 = sub10.ticketId;
  const aid10 = "asg_dur_1";
  e10.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run(aid10, tid10, new Date().toISOString(), "done");
  e10.addEffect("deliver_report", { ticketId: tid10, assignmentId: aid10 }, `deliver:${tid10}:${aid10}`);
  for (let i = 0; i < 80 && sent10.length < 1; i++) {
    e10.tick();
    await sleep(20);
  }
  ok(sent10.length === 1, `⑩deliver_report 投递一次(sent ${sent10.length})`);
  ok(
    qCalls.length === 1 && qCalls[0].kind === "deliver_report" && qCalls[0].onceKey === `deliver:${tid10}:${aid10}` && qCalls[0].deduped === true,
    `⑩final durable 收口走 once_key deliver:<ticket>:<assignment> 且幂等(得 ${JSON.stringify(qCalls.map((c) => ({ onceKey: c.onceKey, deduped: c.deduped })))})`,
  );
  await ch10.notify(e10.getTicket(tid10), aid10);
  await ch10.notify(e10.getTicket(tid10), aid10);
  const rows10 = effDb.$client.prepare("SELECT * FROM effects WHERE once_key=?").all(`deliver:${tid10}:${aid10}`);
  ok(sent10.length === 1 && rows10.length === 1, `⑩重复投递去重:消息 ${sent10.length} 条, effects once_key 行 ${rows10.length} 条`);
  e10.stopLoop();
  effDb.$client.close();
}

// ───────────────────────── ⑪ #136 429 retry_after 退让 + abort 收口 ─────────────────────────
{
  // ⑪-a 429:send 抛带 retryAfterMs 的错误 → effects 重排 next_ts 至少推后 retry_after(不快速重试);窗口后照常投递一次
  const effDb = openDb(join(box, "cospi-429.db"));
  const e11 = new Engine(join(box, "e-429"), { db: effDb, host: PURE_HOST, bus: new EventBus() });
  const ch11 = new ChannelManager({ baseUrl: "http://127.0.0.1:1/v1", db: effDb, effects: e11 });
  let tries = 0;
  const sent11 = [];
  ch11.register({
    name: "rl",
    resolveTarget: (t) => ({ kind: "dm", id: t }),
    send: async (t, out) => {
      tries++;
      if (tries === 1) throw Object.assign(new Error("HTTP 429 retry_after"), { retryAfterMs: 120_000 });
      sent11.push(out);
    },
  });
  e11.onReport = async (t, asg) => { await ch11.notify(t, asg ?? undefined); };
  const sub11 = e11.submit({ text: "429 退让", trigger: "@local/rl/alice", replyTo: "rl:u11" });
  const tid11 = sub11.ticketId;
  const aid11 = "asg_429_1";
  e11.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run(aid11, tid11, new Date().toISOString(), "done");
  e11.addEffect("deliver_report", { ticketId: tid11, assignmentId: aid11 }, `deliver:${tid11}:${aid11}`);
  for (let i = 0; i < 30 && tries < 1; i++) {
    e11.tick();
    await sleep(20);
  }
  for (let i = 0; i < 20; i++) await sleep(20); // 等失败分支写回 effects 行
  const row11 = effDb.$client.prepare("SELECT status, next_ts, last_error FROM effects WHERE once_key=?").get(`deliver:${tid11}:${aid11}`);
  const wait11 = Date.parse(row11?.next_ts ?? "") - Date.now();
  ok(
    tries === 1 && row11?.status === "pending" && wait11 > 100_000 && String(row11?.last_error).includes("429"),
    `⑪429 retry_after 退让:pending 重排 next_ts 推后 ≥120s(wait=${wait11}ms, 不快速重试)`,
  );
  // 退让窗口后:照常送达,且同派遣重投不重发(恰好一次)
  effDb.$client.prepare("UPDATE effects SET next_ts=? WHERE once_key=?").run(new Date(Date.now() - 1000).toISOString(), `deliver:${tid11}:${aid11}`);
  for (let i = 0; i < 40 && sent11.length < 1; i++) {
    e11.tick();
    await sleep(20);
  }
  await ch11.notify(e11.getTicket(tid11), aid11);
  ok(tries === 2 && sent11.length === 1, `⑪退让后 final 照常送达且恰好一次(tries=${tries}, sent=${sent11.length})`);
  e11.stopLoop();
  effDb.$client.close();
}
{
  // ⑪-b abort 收口:在途流被 clearLive 中断 → 源迭代器 return 被调 + 投递收口不悬挂
  let returned = false;
  let releasePending = () => {};
  const src = {
    [Symbol.asyncIterator]() {
      let sent = false;
      return {
        async next() {
          if (!sent) {
            sent = true;
            return { done: false, value: { t: "start", seq: 0, doc: mkDoc("流式开始", { docId: "ab1" }) } };
          }
          const { promise, resolve } = Promise.withResolvers();
          releasePending = resolve;
          await promise;
          return { done: true, value: undefined };
        },
        async return() {
          returned = true;
          releasePending?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
  events.length = 0;
  const p = channels.deliverOutput("live", "u-ab", src, { sessionKey: "sk:ab", subject: "ticket:ab" });
  await sleep(30);
  await channels.clearLive("live:u-ab");
  const settled = await Promise.race([p.then(() => true, () => true), sleep(1000).then(() => false)]);
  ok(settled && returned, `⑪abort 后 stream 停止并收口(源 return=${returned}, 投递 settled=${settled})`);
  ok(lastDeg()?.reason === "stream-error" && lastDeg()?.degradeTo === "stream", `⑪abort 收口非静默(降级事件 ${JSON.stringify(lastDeg())})`);
}
{
  // ⑪-c 帧丢弃不重试:流源中途断号 → reducer 丢帧不重试,靠 final 全量快照重同步(adapter.stream 只收终稿一份)
  const gapFrames = [
    { t: "start", seq: 0, doc: mkDoc("起", { docId: "gap1" }) },
    { t: "delta", seq: 1, delta: { op: "appendText", blockId: "body", text: "+1" } },
    { t: "delta", seq: 3, delta: { op: "appendText", blockId: "body", text: "+丢" } },
    { t: "final", seq: 4, doc: mkDoc("重同步终稿", { docId: "gap1" }) },
  ];
  liveStreams.length = 0;
  events.length = 0;
  await channels.deliverOutput("live", "u-gap", frames(gapFrames), { sessionKey: "sk:gap" });
  const gapGot = liveStreams[0]?.got ?? [];
  ok(
    liveStreams.length === 1 && gapGot.length === 1 && gapGot[0]?.blocks?.[0]?.text === "重同步终稿",
    `⑪断号帧丢弃不重试:adapter.stream 只收终稿一份重同步快照(实收 ${gapGot.length} 份:${gapGot[0]?.blocks?.[0]?.text})`,
  );
}

// ───────────────────────── ⑫ #135 G1 源端接流:kernel worker text_delta → 帧流(start→delta…→final)→ adapter.stream ─────────────────────────
{
  const liveGot = [];
  channels.register({
    name: "liveout",
    capabilities: ["dm"],
    caps: { stream: true, formats: ["report", "brief", "approval"] },
    send: async () => {},
    stream: async (target, snapshots) => {
      for await (const d of snapshots) liveGot.push({ target, doc: d });
    },
    resolveTarget: (t) => ({ kind: "dm", id: t }),
  });
  const stop = channels.attachLiveOutputs((fn) => engine.onEvent(fn));
  const sub12 = engine.submit({ text: "流式源工单", trigger: "@local/liveout/alice", replyTo: "liveout:u12" });
  const tid12 = sub12.ticketId;
  // #140:源端一律走 emitEphemeral(只过总线,不落 domain_events)——与 kernel supervisor 的 text_delta 出口同形
  engine.emitEphemeral("output.delta", "assignment:asg_live", { assignmentId: "asg_live", ticketId: tid12, index: 0, text: "第一段" });
  engine.emitEphemeral("output.delta", "assignment:asg_live", { assignmentId: "asg_live", ticketId: tid12, index: 0, text: "第二段" });
  engine.emit("assignment.process_closed", "assignment:asg_live", {});
  for (let i = 0; i < 50 && liveGot.length < 1; i++) await sleep(20);
  const doc12 = liveGot[0]?.doc;
  ok(
    liveGot.length === 1 && doc12?.final === true && doc12?.docId === "live:asg_live" && doc12?.sessionKey === "liveout:u12" && doc12?.blocks?.[0]?.text === "第一段第二段",
    `⑫kernel worker text_delta 聚帧(start→delta×2→final)→ adapter.stream 收到完整终稿(文本 "${doc12?.blocks?.[0]?.text}")`,
  );
  ok(
    doc12?.context?.ticketId === tid12 && doc12?.context?.alias === "worker",
    `⑫终稿带 context(footer 原料,与 notify 整份文档同源):${JSON.stringify(doc12?.context)}`,
  );
  // #140:一条长回答 = 几百段 delta。源端只走总线(不落 domain_events),但内容一段都不能丢。
  const bigGot = [];
  channels.register({
    name: "livebig",
    capabilities: ["dm"],
    caps: { stream: true, formats: ["report", "brief", "approval"] },
    send: async () => {},
    stream: async (target, snapshots) => {
      for await (const d of snapshots) bigGot.push({ target, doc: d });
    },
    resolveTarget: (t) => ({ kind: "dm", id: t }),
  });
  // 同一条订阅要能同时服务多个渠道:states 按派遣分键,不是按渠道分键
  const sub17 = engine.submit({ text: "长回答流式票", trigger: "@local/livebig/alice", replyTo: "livebig:u17" });
  const n100 = Array.from({ length: 100 }, (_, i) => `片段${i}`);
  for (const [i, t] of n100.entries()) engine.emitEphemeral("output.delta", "assignment:asg_u17", { assignmentId: "asg_u17", ticketId: sub17.ticketId, index: i, text: t });
  engine.emit("assignment.process_closed", "assignment:asg_u17", {});
  for (let i = 0; i < 80 && !(bigGot.length > 0 && bigGot.at(-1)?.doc?.final === true); i++) await sleep(20);
  const deltaRows = engine.db.$client.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE type='output.delta'").get().n;
  const last17 = bigGot.at(-1)?.doc;
  ok(deltaRows === 0, `⑭100 段 delta 全走总线:domain_events 里 output.delta=${deltaRows} 行(不被挤爆)`);
  ok(
    bigGot.length > 0 && last17?.blocks?.[0]?.text === n100.join(""),
    `⑭聚合不丢字:stream 终稿含全部 100 段(实收 ${bigGot.length} 份,终稿长度 ${last17?.blocks?.[0]?.text?.length ?? 0}/${n100.join("").length})`,
  );
  // 无实时面的渠道不另开流(不重复投递;报告仍走 notify 整份投递)
  const sub13 = engine.submit({ text: "无实时面工单", trigger: "@local/bare/alice", replyTo: "bare:u13" });
  bareSends.length = 0;
  events.length = 0;
  engine.emitEphemeral("output.delta", "assignment:asg_live2", { assignmentId: "asg_live2", ticketId: sub13.ticketId, index: 0, text: "无流式渠道的增量" });
  engine.emit("assignment.process_closed", "assignment:asg_live2", {});
  await sleep(60);
  ok(
    bareSends.length === 0 && events.filter((e) => e.type === "output.degraded").length === 0,
    `⑫无实时面的渠道不另开流(不重复、不虚报降级;报告仍走 notify,sends=${bareSends.length},degraded=${events.filter((e) => e.type === "output.degraded").length})`,
  );
  stop();
}

// ───────────────────────── ⑬ #139 群隔离:非 public 群票不进直播面(全文出群=事故)─────────────────────────
{
  const grpGot = [];
  channels.register({
    name: "grp",
    capabilities: ["dm", "group"], // 群面能力齐备:能流式,所以"不进直播面"这条决定真的有牙
    caps: { stream: true, formats: ["report", "brief", "approval"] },
    send: async () => {},
    stream: async (target, snapshots) => {
      for await (const d of snapshots) grpGot.push({ target, doc: d });
    },
    resolveTarget: (t) => ({ kind: t.startsWith("g") ? "group" : "dm", id: t }),
  });
  const stop = channels.attachLiveOutputs((fn) => engine.onEvent(fn));
  // ① 群 + owner(非 public)票:整条直播面不许开,降级事件也不虚报(摘要文档留给 notify 投)
  const sub14 = engine.submit({ text: "群聊机密票", trigger: "@local/grp/alice", replyTo: "grp:g14" });
  events.length = 0;
  engine.emitEphemeral("output.delta", "assignment:asg_g14", { assignmentId: "asg_g14", ticketId: sub14.ticketId, index: 0, text: "机密全文-不应出群" });
  engine.emitEphemeral("output.delta", "assignment:asg_g14", { assignmentId: "asg_g14", ticketId: sub14.ticketId, index: 1, text: "(续)" });
  engine.emit("assignment.process_closed", "assignment:asg_g14", {});
  await sleep(80);
  ok(
    grpGot.filter((x) => x.target === "g14").length === 0 && events.filter((e) => e.type === "output.degraded").length === 0,
    `⑬群 + 非 public 票 → 直播面 0 调用且不虚报降级(实得 stream=${grpGot.filter((x) => x.target === "g14").length},degraded=${events.filter((e) => e.type === "output.degraded").length})`,
  );
  // ② 同群 public 票:照常开流(证明不是把整条流式面掐死)
  const sub15 = engine.submit({ text: "群聊公开票", trigger: "@local/grp/alice", replyTo: "grp:g15", public: true });
  engine.emitEphemeral("output.delta", "assignment:asg_g15", { assignmentId: "asg_g15", ticketId: sub15.ticketId, index: 0, text: "公开全文" });
  engine.emit("assignment.process_closed", "assignment:asg_g15", {});
  await sleep(80);
  const got15 = grpGot.filter((x) => x.target === "g15");
  ok(
    got15.length === 1 && got15[0].doc?.blocks?.[0]?.text === "公开全文" && got15[0].doc?.context?.ticketId === sub15.ticketId,
    `⑬public 群票照常开流且终稿带 context(stream=${got15.length},doc=${JSON.stringify(got15[0]?.doc?.blocks?.[0]?.text)})`,
  );
  // ③ 私聊 owner 票:不受影响(§33.5 只掐群面)
  const sub16 = engine.submit({ text: "私聊票", trigger: "@local/grp/alice", replyTo: "grp:u16" });
  engine.emitEphemeral("output.delta", "assignment:asg_u16", { assignmentId: "asg_u16", ticketId: sub16.ticketId, index: 0, text: "私聊全文" });
  engine.emit("assignment.process_closed", "assignment:asg_u16", {});
  await sleep(80);
  const got16 = grpGot.filter((x) => x.target === "u16");
  ok(got16.length === 1 && got16[0].doc?.blocks?.[0]?.text === "私聊全文", `⑬私聊 owner 票照常进直播面(stream=${got16.length})`);
  stop();
}

// ───────────────────────── ⑧ 渠道契约装载闸(manifest_version,#128)─────────────────────────
{
  ok(manifestVersionAtLeast({ manifest_version: 2 }, 2) === true, "⑧manifestVersionAtLeast:2>=2 放行");
  ok(manifestVersionAtLeast({ manifest_version: 1 }) === false, "⑧manifestVersionAtLeast:旧 v1 拒");
  ok(manifestVersionAtLeast({}) === false && manifestVersionAtLeast(undefined) === false, "⑧manifestVersionAtLeast:未声明=fail-closed(false)");
  const registered = [];
  const fakeBus = { register: (a) => registered.push(a.name), unregister: () => {}, ingest: async () => {} };
  const manifest = [
    { module: "legacy", name: "legacy", enabled: true, permissions: ["channel"] },
    { module: "undeclared", name: "undeclared", enabled: true, permissions: ["channel"] },
    { module: "current", name: "current", enabled: true, permissions: ["channel"] },
  ];
  const modules = {
    legacy: {
      default: (api) => {
        api.channel({ name: "legacy-ch", send: async () => {}, sendCard: async () => {} });
      },
    },
    undeclared: {
      default: (api) => {
        api.channel({ name: "undeclared-ch", send: async () => {} });
      },
    },
    current: {
      default: (api) => {
        api.channel({ name: "current-ch", manifest_version: 2, send: async () => {}, caps: { stream: true, formats: ["report"] }, capabilities: ["dm"] });
      },
    },
  };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  try {
    const host = PluginHost.fromLoader(new StaticPluginLoader(manifest, modules), { stateDir: join(box, "state-gate"), engine, bus: engine.bus, channels: fakeBus });
    await host.start();
    ok(registered.length === 1 && registered[0] === "current-ch", `⑧旧契约(sendCard)/未声明版本装载期跳过,仅 v2 渠道登记(登记 ${JSON.stringify(registered)})`);
    ok(
      warns.some((w) => w.includes('channel "legacy-ch" skipped') && w.includes("sendCard"))
        && warns.some((w) => w.includes('channel "undeclared-ch" skipped') && w.includes("manifest_version")),
      `⑧跳过附可行动告警(迁移指引,不静默;daemon 不崩):${warns.filter((w) => w.includes("skipped")).length} 条`,
    );
  } finally {
    console.warn = origWarn;
  }
}

{
  // ⑬ #155 洞③:在途流槽按发送方分槽——同 sessionKey 两个发送方(g-shared 群)并发流式投递互不掐;
  //    同一发送方仍按会话槽串行(后到清前流,#143 语义保留);clearLive 前缀清场仍覆盖分槽流(reload/stop 兼容)。
  const mkHangFrames = (tag) => {
    let returned = false;
    let release = () => {};
    const it = {
      [Symbol.asyncIterator]() {
        let i = 0;
        return {
          async next() {
            i++;
            if (i === 1) return { done: false, value: { t: "start", seq: 0, doc: mkDoc(`${tag} 起`, { docId: `slot-${tag}` }) } };
            const { promise, resolve } = Promise.withResolvers();
            release = resolve;
            await promise;
            return { done: true, value: undefined };
          },
          async return() {
            returned = true;
            release?.();
            return { done: true, value: undefined };
          },
        };
      },
    };
    return { it, aborted: () => returned };
  };
  const settle = (p) => p.then(() => true, () => true);
  liveStreams.length = 0;
  events.length = 0;
  const a = mkHangFrames("A");
  const b = mkHangFrames("B");
  const pa = channels.deliverOutput("live", "g-shared", a.it, { sessionKey: "live:g-shared", sender: "alice" });
  await sleep(30);
  const pb = channels.deliverOutput("live", "g-shared", b.it, { sessionKey: "live:g-shared", sender: "bob" });
  await sleep(30);
  ok(!a.aborted(), "⑬同 sessionKey 不同 sender 新投递不中止他人在途流(不互掐,#155 洞③)");
  await channels.clearLive("live:g-shared");
  ok(await Promise.all([settle(pa), settle(pb)]).then((xs) => xs.every(Boolean) && a.aborted() && b.aborted()), "⑬clearLive 按会话前缀清场仍覆盖两条分槽流(reload/stop 兼容)");
  // 同一 sender 的后续投递仍清前流(#143 同发送方不交叠)
  const c = mkHangFrames("C");
  const d = mkHangFrames("D");
  const pc = channels.deliverOutput("live", "g-shared", c.it, { sessionKey: "live:g-shared", sender: "alice" });
  await sleep(30);
  const pd = channels.deliverOutput("live", "g-shared", d.it, { sessionKey: "live:g-shared", sender: "alice" });
  await sleep(30);
  ok(c.aborted(), "⑬同 sender 同会话后到投递仍清前流(#143 语义保留)");
  await channels.clearLive("live:g-shared");
  await Promise.all([settle(pc), settle(pd)]);
}

engine.stopLoop();
db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(fails ? `output-channel-test: ${fails} 项失败` : "output-channel-test: #128/#130 契约 ✓");
if (fails) process.exitCode = 1;
