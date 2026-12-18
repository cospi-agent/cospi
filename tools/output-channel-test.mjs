// issue#128/#130 验收:渠道输出契约(send/stream 单形态)+ 降级三因(全非静默)+ coalescer。
//   ① 无流式源(模型侧无流式)→ 组装完整 OutputDoc 后 send(整份),不走 stream;
//   ② 渠道侧无流式(caps.stream=false / 无 stream 方法 / scope 不在 capabilities)→ 核心折叠后 send;
//   ③ 流式中途失败(error 帧 / 迭代器抛错=超时/中断)→ 渠道流式形态在位经 stream 发 error 快照收口,否则 send 显式错误文档;
//   ④ 每形态都 emit `output.degraded`,payload 带 { reason, degradeTo, sessionKey, at };
//   ⑤ coalescer 500ms 合并:积压只留最新一份整份快照(不逐 delta 直发);
//   ⑥ 空 capabilities → renderDoc(doc, []) 走纯文本(不把 OutputDoc 对象塞给纯文本渠道);
//   ⑦ 同 scope 两次 deliver 两条 effects 行(once_key 独立;同派遣重复排=去重一行)。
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
  const sub = engine.submit({ text: "同 scope 两次投递", user: "alice", channel: "im:u7" });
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

engine.stopLoop();
db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(fails ? `output-channel-test: ${fails} 项失败` : "output-channel-test: #128/#130 契约 ✓");
if (fails) process.exitCode = 1;
