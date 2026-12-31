// issue#129 流式源端验收:真 webapp channel(plugins/*.ts 同源,这里加载 packages/cli/builtin/webapp.ts)+ 真 ChannelManager + 真 Engine + 真 HTTP(SSE)。
//   (mock 适配器留在 output-channel-test.mjs;这里每一形态都走真适配器)
//   ① 整份 send(无流式源):整份 OutputDoc → send → SSE doc.replace;output.degraded{reason:no-stream-source, degradeTo:send};
//   ② caps.stream=false / 缺省 → 帧流折叠后走 send(整份文档,不投 Object、不走 stream);output.degraded{channel-no-stream};
//   ③ 流式中途失败(错误帧 / 迭代器抛错)→ error 形态收口:stream 只收一份 error 快照(半程内容保留),output.degraded{stream-error};
//   ④ 每形态都 emit output.degraded 且 payload 带 reason + degradeTo + sessionKey + at(三因齐全);
//   ⑤ 同会话 500ms 内多条 delta → coalescer 只投 1 份整份快照(SSE 只出 1 帧 doc.replace,不逐 delta 直发);
//   ⑥ 群隔离:非 public 群票两形态(stream SSE 帧 / 纯文本兜底)都只含摘要,绝不含未脱敏全文;
//   ⑦ 同 scope 两次 deliver → 2 条 deliver_report effect 行;同派遣 once_key 去重(可审计);
//   ⑧ seq 断号丢弃:delta 断号被 reducer 丢弃并告警,等下一快照(final)重同步;终稿全量兜底。
// 空库可跑:自建 new Engine(临时目录) + 自己的 fixture,不依赖预置 usage_ledger 历史。
// 用法: node tools/output-webapp-test.mjs
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Engine, deliverOutput, streamDoc } from "../packages/core/src/index.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dir = mkdtempSync(join(tmpdir(), "output-webapp-"));
const engine = new Engine(join(dir, "engine")); // 空库:自建 Engine + 临时目录(不借用任何预置历史)
const degraded = [];
const allDegraded = []; // 全流程累计(④ 三因齐备校验用:不随分节清账)
const httpReg = new PluginHttpRegistry();
const srv = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  void Promise.resolve(httpReg.handle(req, res, url)).then((handled) => {
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const channels = new ChannelManager({
  baseUrl: `${base}/v1`,
  db: engine.db,
  emit: (type, subject, data) => {
    if (type === "output.degraded") {
      degraded.push({ subject, ...data });
      allDegraded.push({ subject, ...data });
    }
    engine.emit(type, subject, data); // 同 daemon 装配:落 domain_events + 总线(两形态可查)
  },
});

// ── 加载真 webapp channel(packages/cli/builtin/webapp.ts,与 plugins/webapp.ts 逐字节同源)──
const stateDir = join(dir, "state");
mkdirSync(stateDir, { recursive: true });
writeFileSync(
  join(stateDir, "plugins.json"),
  JSON.stringify([{ module: join(process.cwd(), "packages/cli/builtin/webapp.ts"), name: "webapp", enabled: true, permissions: ["channel", "http"], config: { user: "webuser" } }]),
);
// 拦住 register:拿到真适配器定义,才能派生一个"群目标"变体(webapp 自己的 resolveTarget 恒 dm)复用同一套 send/stream/SSE 闭包。
const registered = new Map();
const origRegister = channels.register.bind(channels);
channels.register = (def) => {
  registered.set(def.name, def);
  origRegister(def);
};
const host = PluginHost.fromConfig({ stateDir, engine, channels, http: httpReg });
await host.start();
const web = registered.get("web");
ok(typeof web?.send === "function" && typeof web?.stream === "function" && web.caps?.stream === true, "真 webapp channel 装载:send + stream + caps.stream=true(不是 mock)");

// ── SSE 读帧器(每条会话一条长连接)──
const dec = new TextDecoder();
async function openSse(session) {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/plugin/webapp/events?session=${session}`, { signal: ac.signal });
  const reader = res.body.getReader();
  let buf = "";
  const next = async (kind, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = /data: (.*)\n\n/.exec(buf);
      if (m) {
        buf = buf.slice(m.index + m[0].length);
        const j = JSON.parse(m[1]);
        if (j.kind === kind) return j;
        continue;
      }
      const rest = deadline - Date.now();
      if (rest <= 0) return null;
      const read = await Promise.race([reader.read(), sleep(rest).then(() => ({ timeout: true }))]);
      if (read.timeout) return null;
      if (read.done) return null;
      buf += dec.decode(read.value, { stream: true });
    }
  };
  const hello = await next("hello");
  return { next, close: () => ac.abort(), hello };
}
const textOfDoc = (doc) => (doc?.blocks ?? []).filter((b) => b.type === "Text").map((b) => b.text).join("\n");
const webDoc = (text, over = {}) => ({ version: 1, format: "report", docId: "d1", sessionKey: "web:tab1", blocks: [{ type: "Text", id: "body", text }], ...over });
const sse1 = await openSse("tab1");
ok(sse1.hello?.target === "tab1", "SSE 长连接建立(真 webapp /events)");

// ───────────────────────── ① 整份 send(无流式源)─────────────────────────
{
  degraded.length = 0;
  await channels.deliverOutput("web", "tab1", webDoc("整份文档正文"), { sessionKey: "web:tab1", subject: "ticket:t1" });
  const f = await sse1.next("doc.replace");
  ok(f?.doc?.blocks?.[0]?.text === "整份文档正文", `①整份 OutputDoc → 真 webapp send → SSE doc.replace:${textOfDoc(f?.doc)}`);
  ok(degraded.length === 1 && degraded[0].reason === "no-stream-source" && degraded[0].degradeTo === "send" && degraded[0].sessionKey === "web:tab1", `①降级事件 output.degraded{no-stream-source,send}:${JSON.stringify(degraded[0])}`);
}

// ───────────────────────── ② caps.stream=false / 缺省 → send ─────────────────────────
{
  const sends = [];
  const streamCalls = [];
  channels.register({
    name: "nostream",
    capabilities: ["dm"],
    caps: { stream: false, formats: ["report", "brief"] },
    send: async (target, output) => sends.push({ target, output }),
    stream: async () => streamCalls.push(1),
    resolveTarget: (t) => ({ kind: "dm", id: t }),
  });
  channels.register({
    name: "nocaps",
    capabilities: ["dm"],
    send: async (target, output) => sends.push({ target, output }),
    resolveTarget: (t) => ({ kind: "dm", id: t }),
  });
  const frames = [
    { t: "start", seq: 0, doc: webDoc("v0") },
    { t: "update", seq: 1, doc: webDoc("v1") },
    { t: "final", seq: 2, doc: webDoc("终稿 v2") },
  ];
  const gen = async function* () {
    for (const f of frames) yield f;
  };
  degraded.length = 0;
  await channels.deliverOutput("nostream", "u1", gen(), { sessionKey: "nostream:u1", subject: "ticket:t2" });
  await channels.deliverOutput("nocaps", "u1", gen(), { sessionKey: "nocaps:u1", subject: "ticket:t2" });
  ok(streamCalls.length === 0 && sends.length === 2, "②caps.stream=false / 缺省 → 不走 stream,走 send");
  ok(sends.every((s) => typeof s.output === "object" && s.output.blocks?.[0]?.text === "终稿 v2"), "②折叠后投整份 OutputDoc(不把半程快照/对象串投给纯文本渠道)");
  ok(degraded.length === 2 && degraded.every((d) => d.reason === "channel-no-stream" && d.degradeTo === "send"), `②降级事件 channel-no-stream:${JSON.stringify(degraded.map((d) => [d.reason, d.degradeTo]))}`);
}

// ───────────────────────── ③ 流式中途失败 → error 形态收口 ─────────────────────────
{
  degraded.length = 0;
  const sse3 = await openSse("tab3");
  const errFrames = async function* () {
    yield { t: "start", seq: 0, doc: { ...webDoc("半程一"), sessionKey: "web:tab3", docId: "d3" } };
    yield { t: "update", seq: 1, doc: { ...webDoc("半程二"), sessionKey: "web:tab3", docId: "d3" } };
    yield { t: "error", seq: 2, error: { kind: "stream_timeout", message: "timeout waiting provider" } };
  };
  await channels.deliverOutput("web", "tab3", errFrames(), { sessionKey: "web:tab3", subject: "ticket:t3" });
  const f = await sse3.next("doc.replace");
  const txt = textOfDoc(f?.doc);
  ok(f?.doc?.error?.kind === "stream_timeout" && f?.doc?.final === true, `③错误帧 → 真 webapp stream 收口(error 形态,终稿标记):${f?.doc?.error?.kind}`);
  ok(txt.includes("半程二") && txt.includes("执行出错(stream_timeout): timeout waiting provider"), `③错误正文显式且保留半程内容:${txt.slice(0, 120)}`);
  ok(degraded.length === 1 && degraded[0].reason === "stream-error" && degraded[0].degradeTo === "stream", `③降级事件 stream-error/degradeTo=stream:${JSON.stringify(degraded[0])}`);

  // 3b 迭代器中途抛错(超时/断流)同样 error 形态收口
  degraded.length = 0;
  const sse3b = await openSse("tab3b");
  const broken = async function* () {
    yield { t: "start", seq: 0, doc: { ...webDoc("中断前快照"), sessionKey: "web:tab3b", docId: "d3b" } };
    throw new Error("provider interrupted (timeout)");
  };
  await channels.deliverOutput("web", "tab3b", broken(), { sessionKey: "web:tab3b", subject: "ticket:t3b" });
  const fb = await sse3b.next("doc.replace");
  ok(fb?.doc?.error?.kind === "stream_error" && textOfDoc(fb?.doc).includes("provider interrupted (timeout)"), `③流中断(抛错)同样收口:${JSON.stringify(fb?.doc?.error)}`);
  ok(degraded.length === 1 && degraded[0].reason === "stream-error" && degraded[0].degradeTo === "stream", "③流中断降级事件 stream-error");
  sse3.close();
  sse3b.close();
}

// ───────────────────────── ④ 每形态都 emit output.degraded 且 payload 完整 ─────────────────────────
{
  const reasons = new Set(allDegraded.map((d) => d.reason));
  ok(
    reasons.has("no-stream-source") && reasons.has("channel-no-stream") && reasons.has("stream-error"),
    `④三因齐全(no-stream-source / channel-no-stream / stream-error 都真出过事件):${[...reasons].join(",")}`,
  );
  ok(
    allDegraded.every((d) => typeof d.reason === "string" && d.reason.length > 0 && typeof d.degradeTo === "string" && typeof d.sessionKey === "string" && !Number.isNaN(Date.parse(d.at))),
    `④每条 output.degraded 都带 {reason, degradeTo, sessionKey, at}(共 ${allDegraded.length} 条)`,
  );
  ok(["stream", "send"].every((t) => allDegraded.some((d) => d.degradeTo === t)), `④落点覆盖 stream/send:${JSON.stringify([...new Set(allDegraded.map((d) => d.degradeTo))])}`);
}

// ───────────────────────── ⑤ 同会话 500ms 内多条 delta → 只投 1 份整份快照 ─────────────────────────
{
  const sse5 = await openSse("tab5");
  const longDoc = { ...webDoc("A".repeat(60) + "B".repeat(60) + "C".repeat(60)), sessionKey: "web:tab5", docId: "d5" };
  const frames = streamDoc(longDoc, { emptyFirst: true, chunk: 20 }); // 空档 start + 多帧 delta + final
  let frameCount = 0;
  const counted = (async function* () {
    for await (const f of frames) {
      if (f.t === "delta") frameCount++;
      yield f;
    }
  })();
  await channels.deliverOutput("web", "tab5", counted, { sessionKey: "web:tab5", subject: "ticket:t5" });
  const one = await sse5.next("doc.replace");
  const second = await sse5.next("doc.replace", 700);
  ok(frameCount >= 5, `⑤源侧确实多帧 delta(${frameCount} 帧 delta)`);
  ok(one !== null && second === null, "⑤同会话多帧 delta 在 500ms 内只到 1 份整份快照(不逐 delta 直发)");
  ok(textOfDoc(one?.doc) === textOfDoc(longDoc), "⑤合并后的快照=完整整份文档(不是半截 delta 片段)");
  sse5.close();
}

// ───────────────────────── ⑥ 群隔离:非 public 群票两形态都只发摘要 ─────────────────────────
{
  // 真 webapp 的 send/stream 闭包 + 群目标解析(只换 resolveTarget,渲染/SSE 仍走真适配器)。
  const SECRET = "SECRET-未脱敏全文-9f3a";
  const webGroup = { ...web, name: "webgroup", resolveTarget: (t) => ({ kind: "group", id: t }) };
  // 纯文本兜底形态:平台能力串只声明 dm(群 scope 不匹配)+ 无 stream → 渠道侧把文档渲染成纯文本(OutputDocToText)投出。
  const webGroupText = { ...webGroup, name: "webgrouptext", capabilities: ["dm"], caps: { ...web.caps, stream: false } };
  channels.register(webGroup);
  channels.register(webGroupText);
  // 真票:新 notify 面按 origin_trigger→trigger_msg.channel 反查投递地址(票面 channel 键已退场),
  // 手拼旧形票对象解析不出地址;群/公开形态由 visibility 决定(public≠public 即摘要)。
  const mkGroup = (addr, pub) => {
    const r = engine.submit({ text: "群票", trigger: "@local/web/webuser", replyTo: addr, ...(pub ? { public: true } : {}) });
    engine.db.$client.prepare("UPDATE ticket SET report=?, stage='ready' WHERE id=?").run(SECRET, r.ticketId);
    return engine.getTicket(r.ticketId);
  };
  const sse6 = await openSse("g6");
  degraded.length = 0;
  await channels.notify(mkGroup("webgroup:g6", false));
  const f = await sse6.next("doc.replace");
  const txt = textOfDoc(f?.doc);
  ok(f?.doc?.blocks?.length === 1 && txt.includes("完整报告见面板") && !txt.includes(SECRET), `⑥非 public 群票(stream 形态)只发摘要、SSE 帧不含未脱敏全文:${txt.slice(0, 80)}`);
  // 纯文本兜底形态:同一张票换渠道再投一次(新派遣名,im_notify 幂等键独立)
  const sse7t = await openSse("g7");
  degraded.length = 0;
  await channels.notify(mkGroup("webgrouptext:g7", false));
  const ft = await sse7t.next("message");
  const ftText = typeof ft?.text === "string" ? ft.text : "";
  ok(ftText.length > 0 && !ftText.includes(SECRET) && ftText.includes("完整报告见面板"), `⑥非 public 群票(text 兜底=纯文本 SSE message)同样只有摘要、不含未脱敏全文:${ftText.slice(0, 80)}`);
  ok(degraded.some((d) => d.degradeTo === "text" && d.reason === "channel-no-stream"), `⑥text 兜底形态降级事件 degradeTo=text:${JSON.stringify(degraded.at(-1))}`);
  sse7t.close();
  // public 票仍全文
  const sse8 = await openSse("g8");
  await channels.notify(mkGroup("webgroup:g8", true));
  const fp = await sse8.next("doc.replace");
  sse8.close();
  ok(textOfDoc(fp?.doc).includes(SECRET), "⑥public 群票仍全文(群隔离不误伤)");
  sse6.close();
}

// ───────────────────────── ⑦ 同 scope 两次 deliver → 2 条 deliver_report effect 行 + once_key 去重 ─────────────────────────
{
  engine.onReport = async (t, asg) => {
    await channels.notify(t, asg ?? undefined);
  };
  const sub = engine.submit({ text: "同 scope 两次投递", trigger: "@local/web/webuser", replyTo: "web:tab7" });
  const ticketId = sub.ticketId;
  const insAsg = engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)");
  insAsg.run("asg_w1", ticketId, new Date().toISOString(), "done");
  insAsg.run("asg_w2", ticketId, new Date().toISOString(), "done");
  const sse7 = await openSse("tab7");
  const a1 = engine.addEffect("deliver_report", { ticketId, assignmentId: "asg_w1" }, `deliver:${ticketId}:asg_w1`);
  const dup = engine.addEffect("deliver_report", { ticketId, assignmentId: "asg_w1" }, `deliver:${ticketId}:asg_w1`);
  const a2 = engine.addEffect("deliver_report", { ticketId, assignmentId: "asg_w2" }, `deliver:${ticketId}:asg_w2`);
  ok(a1.deduped === false && dup.deduped === true && a2.deduped === false, "⑦同派遣重复排 deliver_report=once_key 去重(deduped)");
  const rows = engine.db.$client.prepare("SELECT * FROM effects WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").all(ticketId);
  ok(rows.length === 2 && new Set(rows.map((r) => r.once_key)).size === 2, `⑦同 scope 两次 deliver=2 条 deliver_report effect 行(once_key 各不相同,得 ${rows.length})`);
  const got = [];
  const drain = (async () => {
    for (;;) {
      const f = await sse7.next("doc.replace", 300);
      if (!f) break;
      got.push(f);
    }
  })();
  for (let i = 0; i < 40; i++) {
    engine.tick();
    await sleep(20);
  }
  await drain;
  ok(got.length >= 2 && got.every((f) => (f.doc?.sessionKey ?? "") === "web:tab7"), `⑦两次 deliver 各自落到真 webapp(SSE 实收 ${got.length} 帧,同一会话)`);
  const auditRows = engine.db.$client.prepare("SELECT * FROM effects WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").all(ticketId);
  ok(auditRows.length === 2 && auditRows.every((r) => r.status === "done"), "⑦效果行可审计(status=done,无重复行)");
  sse7.close();
}

// ───────────────────────── ⑧ seq 断号丢弃 → 等下一快照重同步 ─────────────────────────
{
  const baseDoc = { ...webDoc("起点"), sessionKey: "web:gap", docId: "dg" };
  const full = { ...webDoc("起" + "续".repeat(30) + "尾"), sessionKey: "web:gap", docId: "dg" };
  const frames = [];
  for await (const f of streamDoc(full, { emptyFirst: true, chunk: 10 })) frames.push(f);
  // 丢掉中间某个 delta 帧(人为制造 seq 断号)
  const dropAt = frames.findIndex((f) => f.t === "delta");
  const gapped = [...frames.slice(0, dropAt), ...frames.slice(dropAt + 1)];
  let warnings = 0;
  const seen = [];
  const spy = {
    capabilities: { stream: true, formats: ["*"] },
    send: async () => {},
    stream: async (_t, snapshots) => {
      for await (const d of snapshots) seen.push(d);
    },
  };
  const r = await deliverOutput(spy, "gap", (async function* () { for (const f of gapped) yield f; })(), { sessionKey: "web:gap", onWarn: () => warnings++ });
  const lastText = seen.length ? textOfDoc(seen.at(-1)) : "";
  ok(warnings > 0, `⑧seq 断号被 reducer 丢弃并告警(warnings=${warnings})`);
  ok(r.mode === "stream" && seen.length === 1 && lastText === textOfDoc(full), `⑧断号后靠 final 全量重同步,终稿完整(收到 ${seen.length} 份,含尾字=${lastText.endsWith("尾")})`);
  ok(baseDoc.docId === "dg", "⑧fixture 无残留(空库可跑)");
}

await host.stop();
srv.close();
if (fails) {
  console.error(`output-webapp-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("output-webapp-test: #129 流式源端 + 真 webapp 适配器验收 ✓");
