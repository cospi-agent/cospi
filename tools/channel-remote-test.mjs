// issue#75 + issue#128/#130 验收:Channel 双形(本地 + 远端/Webhook Worker)+ 输出契约/降级证据。
//   ① 本地与远端适配器同构注册;远端 notify() 经签名 HTTP 投递信封 { target, text, doc?, format?, scope, visibility, redacted, sessionKey?, degraded? };
//   ② 群聊非 public 票:发出前完成摘要降级——远端拿不到未脱敏全文(报告/工具名都不出信封);
//   ③ 远端投递失败=释放 im_notify 占位并抛错交 Effects 退避重试(同派遣重试不重发;恢复后恰好一次);
//   ④ serviceBinding 形(Workers 装配代打)在本地装配=可行动报错,不静默吞;
//   ⑤ 输出契约(#128):单形态 send(OutputDoc|string) 无 card 中间形;sessionKey 同源 ticket.channel;
//      toolTrace 经 OutputDoc ToolTrace 块渲染 {tool,ok,durationMs}(未知时长=null 不伪 0);
//   ⑥ 降级三因(#130):每次降级 emit `output.degraded` {reason, degradeTo, sessionKey, at},
//      落 domain_events 审计面(auditBundle.output_events 三入口 0→1)。
// 用法: node tools/channel-remote-test.mjs
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, EventBus, PURE_HOST, openDb, OutputDocToText } from "../packages/core/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const box = mkdtempSync(join(tmpdir(), "channel-remote-"));
const db = openDb(join(box, "cospi.db"));
const engine = new Engine(join(box, "e1"), { db, host: PURE_HOST, bus: new EventBus() });

// 假 Router(/v1/chat)——ingest 入站回路;本地适配器=同进程函数对象(双形对照组)。
const router = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    // #145:daemon 随回复带 footer 原料(本地 opts / 远端信封同字段,都不拼进 text)
    res.end(JSON.stringify({ reply: "pong", tickets: [], context: { alias: "router", model: "deepseek/deepseek-c", tokensIn: 150, tokensOut: 30, costCny: 0.002 } }));
  });
});
await new Promise((r) => router.listen(0, "127.0.0.1", r));

// 远端端点(Webhook Worker 形):记录信封,可切换故障模式。
const envelopes = [];
let remoteMode = "ok";
const remote = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    envelopes.push({ sign: req.headers["x-sign"] ?? null, body: JSON.parse(body) });
    if (remoteMode === "429") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
      res.end(JSON.stringify({ error: "rate limited" }));
      return;
    }
    res.writeHead(remoteMode === "ok" ? 200 : 500, { "content-type": "application/json" });
    res.end(remoteMode === "ok" ? JSON.stringify({ ok: true }) : JSON.stringify({ error: "boom" }));
  });
});
await new Promise((r) => remote.listen(0, "127.0.0.1", r));

// #130 降级证据走 Engine.emit(domain_events 可审计 + 总线可订阅)。
const channels = new ChannelManager({
  baseUrl: `http://127.0.0.1:${router.address().port}/v1`,
  db,
  emit: (type, subject, data) => engine.emit(type, subject, data),
});
const localSent = [];
channels.register({ name: "local", send: async (target, text, opts) => localSent.push({ target, text, opts }), resolveTarget: (t) => ({ kind: "dm", id: t }) });
channels.register({
  name: "tg",
  endpointUrl: `http://127.0.0.1:${remote.address().port}/push`,
  auth: { header: "x-sign", value: "sig-v1" },
  resolveTarget: (t) => ({ kind: t.startsWith("g") ? "group" : "dm", id: t }),
  capabilities: ["dm", "group"],
});

await channels.ingest("local", "u1", "alice", "hi");
ok(localSent.length === 1 && localSent[0].text === "pong", "本地适配器入站回路照旧(本地/远端同构注册共存)");
// #145:本地 opts.context / 远端信封 context 同源同字段;两处都不拼进 text
ok(localSent[0]?.opts?.context?.model === "deepseek/deepseek-c" && localSent[0].opts.context.alias === "router" && localSent[0].opts.context.costCny === 0.002, `#145 本地入站:footer 原料随 opts 带出(${JSON.stringify(localSent[0]?.opts?.context)})`);
await channels.ingest("tg", "u1", "alice", "hi");
const lastEnv = envelopes.at(-1)?.body;
ok(lastEnv?.text === "pong" && lastEnv?.context?.model === "deepseek/deepseek-c" && lastEnv?.context?.tokensIn === 150, `#145 远端信封同带 footer 原料且不混正文(${JSON.stringify({ text: lastEnv?.text, context: lastEnv?.context })})`);

// 投递地址进 trigger_msg.channel(notify 面按 origin_trigger 反查;票面 channel 键已退场),手拼票对象须带 origin_trigger。
let trgSeq = 0;
const ticket = ({ channel = "tg:g1", ...over } = {}) => {
  const trgId = `trg_remote_${++trgSeq}_${Math.random().toString(36).slice(2, 8)}`;
  engine.db.$client.prepare("INSERT INTO trigger_msg (id, ts, source, channel, sender, text) VALUES (?,?,?,?,?,?)")
    .run(trgId, new Date().toISOString(), channel.split(":")[0], channel, "alice", "标题");
  return {
    id: over.id ?? `tkt_${envelopes.length}_${Math.random().toString(36).slice(2, 8)}`,
    created_ts: "2026-01-01T00:00:00.000Z",
    updated_ts: "2026-01-01T00:00:00.000Z",
    stage: "ready",
    title: "标题",
    brief: "摘要",
    trigger: `@local/${channel.split(":")[0]}/alice`,
    origin_trigger: trgId,
    report: "SECRET FULL REPORT 正文",
    report_ts: "2026-01-01T00:01:00.000Z",
    visibility: "owner",
    model_alias: "worker",
    env_tier: "l0",
    ...over,
  };
};
const outEvents = (id) => engine.auditBundle(id).output_events;
const hasDegraded = (evs, reason) => {
  const rows = evs.filter((e) => e.type === "output.degraded");
  if (rows.length === 0) return false;
  const d = JSON.parse(rows.at(-1).data ?? "{}");
  return typeof d.at === "string" && typeof d.sessionKey === "string" && (reason === undefined || d.reason === reason) && typeof d.degradeTo === "string";
};

// ① 群聊 public:整份文档渲染全文随信封投递(无 card 中间形)
const t1 = ticket({ channel: "tg:g1", visibility: "public" });
ok(outEvents(t1.id).length === 0, "①投递前 ticket 审计面零 output.degraded(计数 0)");
envelopes.length = 0;
await channels.notify(t1);
ok(envelopes.length === 1, "远端投递一次");
const pub = envelopes[0];
ok(pub.sign === "sig-v1", `签名头随信封(${pub.sign})`);
ok(
  pub.body.target === "g1" && pub.body.redacted === false && pub.body.visibility === "public" && pub.body.scope === "group",
  `信封载荷形 { target, text, doc?, format?, scope, visibility, redacted, sessionKey?, degraded? }:${JSON.stringify(Object.keys(pub.body))}`,
);
// #137 跨形态一致:doc/format 随信封(远端可自行渲染),text 保留本地渲染兜底且与 doc 同源。
ok(
  pub.body.doc && pub.body.doc.format === "report" && pub.body.format === "report" && pub.body.text === OutputDocToText(pub.body.doc),
  `#137 信封携带整份 doc/format 且 text=本地渲染(跨形态一致):format=${pub.body.format} docBlocks=${pub.body.doc?.blocks?.length}`,
);
ok(!("card" in pub.body), "信封无 card 中间形(issue#128 单形态)");
ok(pub.body.text.includes("SECRET FULL REPORT"), "public 票群内全文(降级不误伤)");
ok(pub.body.sessionKey === "tg:g1", `sessionKey 归属同源 ticket.channel(issue#86 #1):${pub.body.sessionKey}`);
ok(pub.body.degraded === "channel-no-stream", `远端(无 stream)降级标注 degraded=${pub.body.degraded}`);
ok(outEvents(t1.id).length === 1 && hasDegraded(outEvents(t1.id), "channel-no-stream"), `①降级事件落审计面且 0→1:${JSON.stringify(outEvents(t1.id).map((e) => e.data))}`);

// ② 群聊非 public:发出前摘要降级——远端拿不到未脱敏全文(报告/工具名都不出信封)
const t2 = ticket({ channel: "tg:g2" });
envelopes.length = 0;
await channels.notify(t2);
const red = envelopes[0];
ok(red.body.redacted === true && red.body.visibility === "owner", "非 public 票标 redacted");
ok(!JSON.stringify(red.body).includes("SECRET FULL REPORT"), "远端信封零全文(报告不出信封)");
// #137 脱敏后文档同形随信封(doc 内无未脱敏全文,text 与 doc 渲染一致 → 群隔离不退化)。
ok(
  red.body.doc && !JSON.stringify(red.body.doc).includes("SECRET FULL REPORT") && red.body.text === OutputDocToText(red.body.doc) && red.body.format === red.body.doc.format,
  `#137 脱敏文档同形信封且 text=渲染(doc.format=${red.body.doc?.format})`,
);
ok(hasDegraded(outEvents(t2.id), "channel-no-stream") && red.body.degraded === "channel-no-stream", `②非 public 群票降级可见(output.degraded,0→1 + 信封 degraded 标注):${JSON.stringify(outEvents(t2.id).map((e) => e.data))}`);
ok(red.body.text.includes("完整报告见面板"), "降级摘要指向面板");

// ③ 失败=释放占位抛错(Effects 退避重试);恢复后同派遣恰好一次(同票同派遣重试语义)
remoteMode = "boom";
let threw = false;
const t3 = ticket({ channel: "tg:g3" });
try {
  await channels.notify(t3);
} catch {
  threw = true;
}
const claimRows = (id) => db.$client.prepare("SELECT * FROM im_notify WHERE ticket_id = ?").all(id);
ok(threw, "远端投递失败抛错交 Effects 退避重试");
ok(claimRows(t3.id).length === 0, "失败释放 im_notify 占位(不留死锁占位)");
ok(outEvents(t3.id).length === 0, "失败轮不冒记输出降级(降级证据只在投递成功后落)");
remoteMode = "ok";
envelopes.length = 0;
await channels.notify(t3); // 同票同派遣重试:首次送达
await channels.notify(t3); // 再试:不重发
ok(envelopes.length === 1 && claimRows(t3.id).length === 1, "恢复后恰好一次(同派遣重试不重发)");
ok(outEvents(t3.id).length === 1, "重试恢复后降级证据恰好一次(不随重试重复)");

// ③b #136 429 退让:远端回 429 + Retry-After(秒) → 错误带 retryAfterMs=30000(effects 队列退避按它排期,不快速重试)
remoteMode = "429";
let retryMsSeen;
try {
  await channels.notify(ticket({ channel: "tg:g429", visibility: "public" }));
} catch (e) {
  retryMsSeen = e?.retryAfterMs;
}
ok(retryMsSeen === 30000, `③b 429 Retry-After 头解析为 retryAfterMs(得 ${retryMsSeen})`);
remoteMode = "ok";

// ⑤ 结构化 toolTrace(issue#86 #4):经 OutputDoc ToolTrace 块渲染 {tool,ok,durationMs};未知时长=null 不伪 0
const t5 = ticket({ channel: "tg:g5", visibility: "public" });
db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_t5", t5.id, "2026-01-01T00:00:00.000Z", "done");
db.$client.prepare("INSERT INTO tool_history (assignment_id, seq, tool, ok, duration_ms, ts) VALUES (?,?,?,?,?,?)").run("asg_t5", 1, "write", 1, 123, "2026-01-01T00:00:01.000Z");
db.$client.prepare("INSERT INTO tool_history (assignment_id, seq, tool, ok, duration_ms, ts) VALUES (?,?,?,?,?,?)").run("asg_t5", 2, "bash", 0, null, "2026-01-01T00:00:02.000Z");
envelopes.length = 0;
await channels.notify(t5);
const out5 = envelopes[0]?.body.text ?? "";
ok(
  out5.includes("✓ write (123ms)") && out5.includes("✗ bash") && !out5.includes("✗ bash (") && !out5.includes("(0ms)"),
  `toolTrace 块渲染 {tool,ok,durationMs}(issue#86 #4,未知时长=null 不伪 0):${out5}`,
);

// ⑥ 降级三因之流式中途失败(error 形态):report_json 带 turn 错误 → 显式错误文案 + reason=stream-error
const tErr = ticket({ channel: "tg:g6", visibility: "public", report_json: JSON.stringify({ error: { kind: "StreamProviderError", message: "boom at line 9" } }) });
ok(outEvents(tErr.id).length === 0, "⑥投递前零 output.degraded");
envelopes.length = 0;
await channels.notify(tErr);
const errBody = envelopes[0]?.body;
ok(!!errBody && errBody.text.includes("执行出错(StreamProviderError): boom at line 9") && errBody.degraded === "stream-error", `流式中途失败(错误态)显式收口:${errBody?.text}`);
ok(outEvents(tErr.id).length === 1 && hasDegraded(outEvents(tErr.id), "stream-error"), `⑥流式失败降级事件 reason=stream-error 且 0→1:${JSON.stringify(outEvents(tErr.id).map((e) => e.data))}`);

// ④ serviceBinding 形在本地装配=可行动报错
channels.register({ name: "bind-only", serviceBinding: "TG", resolveTarget: (t) => ({ kind: "dm", id: t }) });
threw = false;
try {
  await channels.notify(ticket({ channel: "bind-only:x" }));
} catch (e) {
  threw = /endpointUrl|Workers/.test(String(e));
}
ok(threw, "serviceBinding 形(Workers 代打)在本地装配=可行动报错,不静默");

router.close();
remote.close();
engine.stopLoop();
db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(fails ? `channel-remote-test: ${fails} 项失败` : "channel-remote-test: 双形契约 ✓");
if (fails) process.exitCode = 1;
