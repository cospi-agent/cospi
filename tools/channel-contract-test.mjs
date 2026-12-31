// issue#86 channel 面收口聚焦验收(契约 #1/#2/#3/#4/#6):
//   ① turn 报错 → channel 错误态(worker 报告面):注入 StreamProviderError 形错误 → 渠道收到显式错误态
//      (OutputDoc error 形 {kind,message} 已脱敏、正文显式非空),Report 数据(report_json)带同一错误,
//      worker-report 事件体带 ticketId/body/sessionKey 归属;纯文本适配器收到显式错误文案(不空卡不静默);
//      #128/#130:单形态 send(OutputDoc|string) 无 card 中间形;每次降级 emit output.degraded(reason+degradeTo+sessionKey+at);
//   ② 构造注入失败 provider(真 Router + 死端点)→ chat turn 报错 → channel 错误态;
//      生产形(error: string)与空回复(0 字)同样走错误态,不再静默;
//   ③ toolTrace 新结构渲染:{tool,ok,durationMs},未知时长=null 不伪 0;
//   ④ worker-report 并入 session live 文档(同 sessionKey=同一张 live 文档整份替换帧,doc.replace,#128);
//   ⑥ reload 压测:连续 N 次(含并发)零双投递(事件/worker-report/路由)、零端口占用、onStop 每实例恰好一次。
// 用法: node tools/channel-contract-test.mjs
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/index.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";
import { Router } from "../packages/router/src/router.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const box = mkdtempSync(join(tmpdir(), "chan-contract-"));
const freePort = async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
};

// ───────────────────────── ①/③ worker turn 报错 → 错误态 + 结构化 toolTrace ─────────────────────────
const engine = new Engine(join(box, "e1"));
const delivered = [];
const degraded = []; // #130 降级事件捕获(reason+degradeTo+sessionKey+at)
const channels = new ChannelManager({
  baseUrl: "http://127.0.0.1:1/v1",
  db: engine.db,
  emit: (type, subject, data) => {
    if (type === "output.degraded") degraded.push({ subject, ...data });
  },
});
channels.register({
  name: "im",
  send: async (target, text) => delivered.push({ target, text }),
  resolveTarget: (t) => ({ kind: "dm", id: t }),
});
channels.register({ name: "imtext", send: async (target, text) => delivered.push({ target, text }) });
engine.onReport = async (t, asg) => {
  await channels.notify(t, asg ?? undefined); // 生产同款接线
};

const reports = [];
const stopEvents = engine.onEvent((e) => {
  if (e.type === "worker-report") reports.push(e);
});

const sub = engine.submit({ text: "写个脚本", trigger: "@local/im/alice", replyTo: "im:u1" });
const ticketId = sub.ticketId;
engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_c1", ticketId, new Date().toISOString(), "running");
engine.logTool("asg_c1", 1, "write", true, 123);
engine.logTool("asg_c1", 2, "bash", false, null); // 起点没见到=未知时长,不伪 0(issue#86 #4)
// turn 报错(issue#86 #3):注入 StreamProviderError 形错误(失败 provider 的错误形态)
engine.finishAssignment("asg_c1", false, { error: "XML syntax error on line 101: unexpected EOF", errorKind: "StreamProviderError" });
for (let i = 0; i < 20 && !delivered.some((d) => (d.text ?? "").includes("XML syntax error")); i++) {
  engine.tick();
  await sleep(20);
}
const errHit = delivered.find((d) => (d.text ?? "").includes("XML syntax error"));
const errText = errHit?.text ?? "";
ok(!!errHit, "失败 turn 也回流渠道(不再静默)");
ok(errText.includes("执行出错(StreamProviderError): XML syntax error on line 101: unexpected EOF"), `错误态显式渲染 {kind,message}:${errText.slice(0, 120)}`);
ok(errText.includes("XML syntax error") && errText.trim().length > 0, `错误正文显式非空(不再 0 字空卡):${errText.slice(0, 120)}`);
const errDeg = degraded.find((d) => d.subject === `ticket:${ticketId}`);
ok(errDeg?.sessionKey === "im:u1", `sessionKey 归属同源 replyTo:${errDeg?.sessionKey}`);
ok(errDeg?.reason === "stream-error" && typeof errDeg?.degradeTo === "string" && typeof errDeg?.at === "string", `降级事件 output.degraded {reason,degradeTo,sessionKey,at}(#130):${JSON.stringify(errDeg)}`);
// 结构化 toolTrace:经 OutputDoc ToolTrace 块渲染 {tool,ok,durationMs};未知时长=null 不伪 0(issue#86 #4)
ok(
  errText.includes("✓ write (123ms)") && errText.includes("✗ bash") && !errText.includes("✗ bash (") && !errText.includes("(0ms)"),
  `toolTrace 新结构渲染 {tool,ok,durationMs}(未知时长=null 不伪 0):${errText}`,
);
const reportJson = JSON.parse(engine.getTicket(ticketId).report_json ?? "{}");
ok(!!reportJson.error && reportJson.error.kind === "StreamProviderError" && reportJson.error.message.includes("XML syntax"), `turn 错误成为 Report 数据一部分:${JSON.stringify(reportJson.error)}`);
const wr = reports.at(-1);
ok(wr?.type === "worker-report" && wr.data.ticketId === ticketId && wr.data.sessionKey === "im:u1" && wr.data.ok === false && wr.data.error?.kind === "StreamProviderError", `worker-report 事件体带 ticketId/body/sessionKey 归属:${JSON.stringify(wr?.data)}`);

// 纯文本适配器:显式错误文案(不空卡不静默)
const sub2 = engine.submit({ text: "再来一个", trigger: "@local/imtext/alice", replyTo: "imtext:u2" });
engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_c2", sub2.ticketId, new Date().toISOString(), "running");
engine.finishAssignment("asg_c2", false, { error: "boom at line 2", errorKind: "StreamProviderError" });
for (let i = 0; i < 20 && !delivered.some((d) => d.text?.includes("boom at line 2")); i++) {
  engine.tick();
  await sleep(20);
}
const textHit = delivered.find((d) => d.text?.includes("boom at line 2"));
ok(!!textHit && textHit.text.includes("执行出错(StreamProviderError)"), `纯文本渠道显式错误:${textHit?.text}`);
ok(delivered.every((d) => (d.text ?? "").trim().length > 0), "零 0 字投递(正文皆非空;无 card 中间形)");

// ───────────────────────── ② 注入失败 provider → chat turn 报错 → 错误态 ─────────────────────────
let chatMode = "router";
const deadPort = await freePort(); // 死端点=注入失败 provider(构造注入失败 provider 的测试)
const chatRouter = new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${deadPort}`, alias: "router" });
const chatSrv = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (chatMode === "string-error") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "StreamProviderError: boom" }));
      return;
    }
    if (chatMode === "empty") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ reply: "", tickets: [] }));
      return;
    }
    if (chatMode === "with-context") {
      // #145:daemon 随回复带 footer 原料(context)——渠道收到 opts.context,正文里一个字都不掺
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ reply: "带 footer 原料的回复", context: { model: "deepseek/deepseek-c", alias: "router", tokensIn: 150, tokensOut: 30, costCny: 0.002 } }));
      return;
    }
    const body = JSON.parse(raw);
    chatRouter
      .chat({ session: body.session, user: body.user, channel: body.channel }, body.message)
      .then((r) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(r));
      })
      .catch((e) => {
        res.statusCode = 502;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { kind: e?.name || "Error", message: e?.message || String(e) } }));
      });
  });
});
await new Promise((r) => chatSrv.listen(0, "127.0.0.1", r));
const chatBase = `http://127.0.0.1:${chatSrv.address().port}/v1`;
const chatDegraded = [];
const chatChannels = new ChannelManager({
  baseUrl: chatBase,
  db: engine.db,
  emit: (type, subject, data) => {
    if (type === "output.degraded") chatDegraded.push({ subject, ...data });
  },
});
const chatGot = [];
chatChannels.register({
  name: "im",
  send: async (target, text, opts) => chatGot.push({ target, text, opts }),
});

chatMode = "router";
await chatChannels.ingest("im", "u1", "alice", "查一下任务");
const firstErr = chatGot.at(-1)?.text ?? "";
const firstErrMatch = /^执行出错\(([^)]+)\): ([\s\S]+)$/.exec(firstErr);
ok(firstErr.startsWith("执行出错("), `注入失败 provider → channel 错误态显式:${JSON.stringify(chatGot.at(-1))}`);
ok(!!firstErrMatch && firstErrMatch[1].length > 0 && /fetch|connect|ECONNREFUSED/i.test(firstErrMatch[2]), `错误态正文带 {kind,message}:${firstErr.slice(0, 160)}`);
ok(firstErr.trim().length > 0, "错误正文显式非空(不再 0 字)");
ok(chatGot.every((g) => (g.text ?? "").trim().length > 0), "chat 回路零 0 字投递");
ok(chatDegraded.some((d) => d.reason === "stream-error" && d.sessionKey === "im:u1" && typeof d.degradeTo === "string"), `chat 错误态降级事件 output.degraded(stream-error):${JSON.stringify(chatDegraded.at(-1))}`);

chatMode = "string-error";
await chatChannels.ingest("im", "u1", "alice", "再问一次");
const strErr = chatGot.at(-1)?.text ?? "";
ok(strErr.includes("执行出错(turn_error): StreamProviderError: boom"), `生产形 error:string 同样归一 {kind,message}:${strErr.slice(0, 120)}`);

chatMode = "empty";
await chatChannels.ingest("im", "u1", "alice", "空回复场景");
const emptyErr = chatGot.at(-1)?.text ?? "";
ok(emptyErr.includes("执行出错(empty_result):"), `0 字静默不可接受→错误态:${emptyErr.slice(0, 120)}`);

// #145:chat 回复带 footer 原料 → 渠道收到 opts.context;原料**不入正文**(分栏,不拼文本)
chatMode = "with-context";
await chatChannels.ingest("im", "u1", "alice", "带 footer 的回复");
const withCtx = chatGot.at(-1);
ok(withCtx?.text === "带 footer 原料的回复" && !withCtx.text.includes("deepseek") && !withCtx.text.includes("0.002"), `#145 footer 原料不入正文:${JSON.stringify(withCtx?.text)}`);
ok(
  withCtx?.opts?.context?.model === "deepseek/deepseek-c" && withCtx.opts.context.alias === "router" && withCtx.opts.context.tokensIn === 150 && withCtx.opts.context.tokensOut === 30 && withCtx.opts.context.costCny === 0.002,
  `#145 渠道收到 footer 原料(opts.context):${JSON.stringify(withCtx?.opts?.context)}`,
);
ok(chatGot.filter((g) => g.opts?.context === undefined).length >= 3, `无 context 回复老行为不回归(前 3 条错误态 opts.context 皆缺省,共 ${chatGot.filter((g) => g.opts?.context === undefined).length} 条)`);

// #144/#145:整份文档降级成纯文本(capabilities 不含 scope / caps.formats 不含 format)时,doc.context 不能丢 → 随 opts.context 带出
const fbGot = [];
const fbChannels = new ChannelManager({ baseUrl: "http://127.0.0.1:1/v1", db: engine.db, coalesceMs: 0, emit: () => {} });
fbChannels.register({ name: "fb", send: async (target, output, opts) => fbGot.push({ target, output, opts }) });
await fbChannels.deliverOutput(
  "fb",
  "u1",
  {
    version: 1,
    format: "report",
    docId: "ctx-fb",
    sessionKey: "fb:u1",
    final: true,
    blocks: [{ type: "Text", id: "b", text: "降级正文" }],
    context: { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-fb", tokensIn: 150, tokensOut: 30, costCny: 0.002 },
  },
  { sessionKey: "fb:u1" },
);
const fbHit = fbGot.at(-1);
ok(typeof fbHit?.output === "string" && fbHit.output.includes("降级正文"), "无 capabilities 渠道:整份文档降级成纯文本 send");
ok(
  fbHit?.opts?.context?.ticketId === "tkt-fb" && fbHit.opts.context.model === "deepseek/deepseek-c" && fbHit.opts.context.alias === "router" && fbHit.opts.context.tokensIn === 150 && fbHit.opts.context.tokensOut === 30 && fbHit.opts.context.costCny === 0.002,
  `#144 降级成纯文本仍带 doc.context 原料(opts.context):${JSON.stringify(fbHit?.opts?.context)}`,
);

// ───────────────────────── ④ worker-report 并入 session live 文档(真 webapp 渲染面,#128 doc 整份替换) ─────────────────────────
const stateWeb = join(box, "state-web"); // plugins/webapp.ts 声明 manifest_version:2 + caps{stream,formats,callbacks} + capabilities(dm/group/media)
mkdirSync(stateWeb, { recursive: true });
writeFileSync(join(stateWeb, "plugins.json"), JSON.stringify([{ module: join(process.cwd(), "plugins/webapp.ts"), name: "webapp", enabled: true, permissions: ["channel", "http"], config: { user: "webuser" } }]));
const httpReg = new PluginHttpRegistry();
const webSrv = createServer((req, res) => {
  void Promise.resolve(httpReg.handle(req, res, new URL(req.url, "http://127.0.0.1"))).then((handled) => {
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
});
await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));
const webBase = `http://127.0.0.1:${webSrv.address().port}`;
const webChannels = new ChannelManager({ baseUrl: `${webBase}/v1`, db: engine.db });
const webHost = PluginHost.fromConfig({ stateDir: stateWeb, engine, channels: webChannels, http: httpReg, bus: engine.bus });
await webHost.start();

const sse = await fetch(`${webBase}/v1/plugin/webapp/events?session=tab9`);
const reader = sse.body.getReader();
const dec = new TextDecoder();
let buf = "";
const nextFrame = async (wantKind, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rest = deadline - Date.now();
    if (rest <= 0) ok(false, `SSE 帧 ${wantKind} 超时,已收:${buf}`);
    const m = /data: (.*)\n\n/.exec(buf);
    if (m) {
      buf = buf.slice(m.index + m[0].length);
      const j = JSON.parse(m[1]);
      if (j.kind === wantKind) return j;
      continue;
    }
    const { value, done } = await Promise.race([reader.read(), new Promise((_, rej) => setTimeout(() => rej(new Error("read timeout")), rest))]);
    if (done) ok(false, "SSE 提前结束");
    buf += dec.decode(value, { stream: true });
  }
};
await nextFrame("hello");

const sub3 = engine.submit({ text: "web 票", trigger: "@local/web/webuser", replyTo: "web:tab9" });
engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_c3", sub3.ticketId, new Date().toISOString(), "running");
engine.db.$client.prepare("UPDATE ticket SET report='整卡内容', stage='ready' WHERE id=?").run(sub3.ticketId);
engine.logTool("asg_c3", 1, "read", true, 7);
await webChannels.notify(engine.getTicket(sub3.ticketId), "asg_c3");
const live1 = await nextFrame("doc.replace");
const live1Text = live1.doc?.blocks?.find((b) => b.type === "Text")?.text ?? "";
ok(live1.doc?.sessionKey === "web:tab9" && live1Text.includes("整卡内容"), `live 文档首帧(#128 doc.replace 整份替换):${live1Text}`);
const live1Trace = live1.doc?.blocks?.find((b) => b.type === "ToolTrace")?.entries?.[0];
ok(live1Trace?.tool === "read" && live1Trace.ok === true && live1Trace.durationMs === 7, `渲染方拿到结构化 toolTrace(#128 OutputDoc ToolTrace 块):${JSON.stringify(live1Trace)}`);

engine.emit("worker-report", "ticket:wr", { ticketId: "wr", assignmentId: "asg_wr", sessionKey: "web:tab9", ok: true, body: "并入 live 卡的报告" });
const merged = await nextFrame("doc.replace");
const mergedText = merged.doc?.blocks?.find((b) => b.type === "Text")?.text ?? "";
ok(merged.doc?.sessionKey === "web:tab9" && mergedText === "并入 live 卡的报告", `worker-report 并入 session live 文档:${mergedText}`);

// 无归属退回独立卡(既有行为不回归):sessionKey 缺 `<渠道>:` 前缀不加帧
let leaked = false;
engine.emit("worker-report", "ticket:x", { ticketId: "x", assignmentId: null, sessionKey: "", ok: true, body: "无归属" });
try {
  await nextFrame("doc.replace", 400);
  leaked = true;
} catch {
  /* 期望超时:无归属不并文档 */
}
ok(!leaked, "无归属 worker-report 不并入 live 文档(不加帧)");

// ───────────────────────── ⑥ reload 压测:零双投递、零端口占用 ─────────────────────────
const fxPort = await freePort();
const marks = join(box, "reload-marks.txt");
writeFileSync(marks, "");
const fxFile = join(box, "fx.ts");
writeFileSync(
  fxFile,
  `import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const mark = (s) => appendFileSync(${JSON.stringify(marks)}, s + "\\n");
export default function setup(api) {
  const server = createServer((req, res) => { mark("http"); res.end("ok"); });
  server.on("error", (e) => mark("listen-error:" + (e.code ?? e.message)));
  server.listen(${fxPort}, "127.0.0.1");
  api.channel({ name: "fx", manifest_version: 2, send: async () => {}, onWorkerReport: () => { mark("report"); } });
  api.http({ method: "GET", path: "p", handler: (req, res) => { mark("route"); res.end("v"); return true; } });
  api.onEvent(() => { mark("evt"); });
  api.onStop(() => new Promise((resolve) => { mark("stop"); server.close(() => resolve()); }));
}
`,
);
const stateFx = join(box, "state-fx");
mkdirSync(stateFx, { recursive: true });
writeFileSync(join(stateFx, "plugins.json"), JSON.stringify([{ module: fxFile, name: "fx", enabled: true, permissions: ["channel", "http", "events"] }]));
const engineFx = new Engine(join(box, "e-fx"));
const httpFx = new PluginHttpRegistry();
const fxChannels = { register() {}, unregister() {}, ingest: async () => {} };
const fxHost = PluginHost.fromConfig({ stateDir: stateFx, engine: engineFx, channels: fxChannels, http: httpFx, bus: engineFx.bus });
await fxHost.start();
// 路由面单独一台 HTTP 服务器(与插件自带 ingress 端口分开,互不串扰)
const fxSrv = createServer((req, res) => {
  void Promise.resolve(httpFx.handle(req, res, new URL(req.url, "http://127.0.0.1"))).then((handled) => {
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
});
await new Promise((r) => fxSrv.listen(0, "127.0.0.1", r));
const fxBase = `http://127.0.0.1:${fxSrv.address().port}`;

const countMark = (s) => readFileSync(marks, "utf8").split("\n").filter((l) => l === s).length;
const N = 5;
let reloads = 0;
for (let i = 0; i < N; i++) {
  if (await fxHost.reload("fx")) reloads++;
}
const concurrent = await Promise.all([fxHost.reload("fx"), fxHost.reload("fx"), fxHost.reload("fx")]);
if (concurrent.every(Boolean)) reloads += concurrent.length;

ok(reloads === N + 3, `连续 ${N} 次 + 并发 3 次 reload 全成功(端口复用,${reloads}/${N + 3})`);
ok(readFileSync(marks, "utf8").split("\n").every((l) => !l.startsWith("listen-error:")), "零端口占用/端口冲突(每次重载都绑上同一端口)");
ok(countMark("stop") === reloads, `onStop 每实例恰好一次(收尾 ${countMark("stop")} = 实例数 ${reloads},无残留重复)`);
writeFileSync(marks, "");

engineFx.emit("test.ping", "s", {});
await sleep(60);
ok(countMark("evt") === 1, `事件零双投递(N 次重载后 emit 一次只触发一个监听:${countMark("evt")})`);

engineFx.emit("worker-report", "ticket:fx", { ticketId: "fx", assignmentId: "asg_fx", sessionKey: "fx:s1", ok: true, body: "r" });
await sleep(60);
ok(countMark("report") === 1, `worker-report 零双投递(渠道钩子单注册:${countMark("report")})`);

await fetch(`http://127.0.0.1:${fxPort}/ingest`).then((r) => r.text());
ok(countMark("http") === 1, `durable ingress 零双投递(一次请求一次回调:${countMark("http")})`);
await fetch(`${fxBase}/v1/plugin/fx/p`).then((r) => r.text());
ok(countMark("route") === 1, `ingress 路由单例(同路由替换,一次请求一次派发:${countMark("route")})`);

await fxHost.stop();
ok(countMark("stop") === 1, `全局 stop 只跑在册实例的 onStop 一次(残留 ${countMark("stop") - 1} 个旧钩子=双收尾)`);
const probe = createServer();
await new Promise((resolve, reject) => {
  probe.once("error", reject);
  probe.listen(fxPort, "127.0.0.1", resolve);
});
await new Promise((r) => probe.close(r));
ok(true, "停机后端口零占用(可重新绑定)");

stopEvents();
await webHost.stop();
chatSrv.close();
webSrv.close();
fxSrv.close();
engine.stopLoop();
console.log(fails ? `channel-contract-test: ${fails} 项失败` : "channel-contract-test: issue#86 契约 ✓");
if (fails) process.exitCode = 1;
