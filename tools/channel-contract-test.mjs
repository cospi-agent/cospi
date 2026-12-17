// issue#86 channel 面收口聚焦验收(契约 #1/#2/#3/#4/#6):
//   ① turn 报错 → channel 错误态(worker 报告面):注入 StreamProviderError 形错误 → 渠道收到 kind:"error"
//      卡(结果体 error 形 {kind,message} 已脱敏、正文显式非空),Report 数据(report_json)带同一错误,
//      worker-report 事件体带 ticketId/body/sessionKey 归属;纯文本适配器收到显式错误文案(不空卡不静默);
//   ② 构造注入失败 provider(真 Router + 死端点)→ chat turn 报错 → channel 错误态;
//      生产形(error: string)与空回复(0 字)同样走错误态,不再静默;
//   ③ toolTrace 新结构渲染:{tool,ok,durationMs},未知时长=null 不伪 0;
//   ④ worker-report 并入 session live 卡(同 sessionKey=同一张 live 卡更新帧,card.replace);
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

// ───────────────────────── ①/③ worker turn 报错 → 错误态卡 + 结构化 toolTrace ─────────────────────────
const engine = new Engine(join(box, "e1"));
const delivered = [];
const channels = new ChannelManager({ baseUrl: "http://127.0.0.1:1/v1", db: engine.db });
channels.register({
  name: "im",
  send: async (target, text) => delivered.push({ target, text }),
  sendCard: async (target, card) => delivered.push({ target, card }),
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

const sub = engine.submit({ text: "写个脚本", user: "alice", channel: "im:u1" });
const ticketId = sub.ticketId;
engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_c1", ticketId, new Date().toISOString(), "running");
engine.logTool("asg_c1", 1, "write", true, 123);
engine.logTool("asg_c1", 2, "bash", false, null); // 起点没见到=未知时长,不伪 0(issue#86 #4)
// turn 报错(issue#86 #3):注入 StreamProviderError 形错误(失败 provider 的错误形态)
engine.finishAssignment("asg_c1", false, { error: "XML syntax error on line 101: unexpected EOF", errorKind: "StreamProviderError" });
for (let i = 0; i < 20 && !delivered.some((d) => d.card); i++) {
  engine.tick();
  await sleep(20);
}
const card = delivered.find((d) => d.card)?.card;
ok(!!card, "失败 turn 也回流渠道(不再静默)");
ok(card?.kind === "error", `错误态卡 kind=error:${card?.kind}`);
ok(!!card?.error && card.error.kind === "StreamProviderError" && card.error.message === "XML syntax error on line 101: unexpected EOF", `结果体 error 形 {kind,message}:${JSON.stringify(card?.error)}`);
ok(typeof card?.body === "string" && card.body.includes("XML syntax error") && card.body.trim().length > 0, `错误正文显式非空(不再 0 字空卡):${card?.body}`);
ok(card?.sessionKey === "im:u1", `sessionKey 归属同源 ticket.channel:${card?.sessionKey}`);
ok(
  Array.isArray(card?.toolTrace) && card.toolTrace.length === 2
    && card.toolTrace[0].tool === "write" && card.toolTrace[0].ok === true && card.toolTrace[0].durationMs === 123
    && card.toolTrace[1].tool === "bash" && card.toolTrace[1].ok === false && card.toolTrace[1].durationMs === null,
  `toolTrace 新结构渲染 {tool,ok,durationMs}:${JSON.stringify(card?.toolTrace)}`,
);
const reportJson = JSON.parse(engine.getTicket(ticketId).report_json ?? "{}");
ok(!!reportJson.error && reportJson.error.kind === "StreamProviderError" && reportJson.error.message.includes("XML syntax"), `turn 错误成为 Report 数据一部分:${JSON.stringify(reportJson.error)}`);
const wr = reports.at(-1);
ok(wr?.type === "worker-report" && wr.data.ticketId === ticketId && wr.data.sessionKey === "im:u1" && wr.data.ok === false && wr.data.error?.kind === "StreamProviderError", `worker-report 事件体带 ticketId/body/sessionKey 归属:${JSON.stringify(wr?.data)}`);

// 纯文本适配器:显式错误文案(不空卡不静默)
const sub2 = engine.submit({ text: "再来一个", user: "alice", channel: "imtext:u2" });
engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_c2", sub2.ticketId, new Date().toISOString(), "running");
engine.finishAssignment("asg_c2", false, { error: "boom at line 2", errorKind: "StreamProviderError" });
for (let i = 0; i < 20 && !delivered.some((d) => d.text?.includes("boom at line 2")); i++) {
  engine.tick();
  await sleep(20);
}
const textHit = delivered.find((d) => d.text?.includes("boom at line 2"));
ok(!!textHit && textHit.text.includes("执行出错(StreamProviderError)"), `纯文本渠道显式错误:${textHit?.text}`);
ok(delivered.every((d) => (d.card ? d.card.body.trim().length > 0 : (d.text ?? "").trim().length > 0)), "零 0 字投递(卡/文本正文皆非空)");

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
const chatChannels = new ChannelManager({ baseUrl: chatBase, db: engine.db });
const chatGot = [];
chatChannels.register({
  name: "im",
  send: async (target, text) => chatGot.push({ target, text }),
  sendCard: async (target, card) => chatGot.push({ target, card }),
});

chatMode = "router";
await chatChannels.ingest("im", "u1", "alice", "查一下任务");
const errCard = chatGot.at(-1)?.card;
ok(errCard?.kind === "error", `注入失败 provider → channel 错误态卡:${JSON.stringify(chatGot.at(-1))}`);
ok(!!errCard?.error && errCard.error.kind.length > 0 && /fetch|connect|ECONNREFUSED/i.test(errCard.error.message), `错误态结果带 {kind,message}:${JSON.stringify(errCard?.error)}`);
ok(errCard.body.trim().length > 0, "错误正文显式非空(不再 0 字)");
ok(chatGot.every((g) => (g.card ? g.card.body.trim().length > 0 : (g.text ?? "").trim().length > 0)), "chat 回路零 0 字投递");

chatMode = "string-error";
await chatChannels.ingest("im", "u1", "alice", "再问一次");
const strErr = chatGot.at(-1)?.card;
ok(strErr?.kind === "error" && strErr.error?.kind === "turn_error" && strErr.error?.message === "StreamProviderError: boom", `生产形 error:string 同样归一 {kind,message}:${JSON.stringify(strErr?.error)}`);

chatMode = "empty";
await chatChannels.ingest("im", "u1", "alice", "空回复场景");
const emptyErr = chatGot.at(-1)?.card;
ok(emptyErr?.kind === "error" && emptyErr.error?.kind === "empty_result", `0 字静默不可接受→错误态:${JSON.stringify(emptyErr?.error)}`);

// ───────────────────────── ④ worker-report 并入 session live 卡(真 webapp 渲染面) ─────────────────────────
const stateWeb = join(box, "state-web");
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

const sub3 = engine.submit({ text: "web 票", user: "webuser", channel: "web:tab9" });
engine.db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_c3", sub3.ticketId, new Date().toISOString(), "running");
engine.logTool("asg_c3", 1, "read", true, 7);
await webChannels.notify({ id: sub3.ticketId, channel: "web:tab9", stage: "ready", title: "web 票", report: "整卡内容", user: "webuser" }, "asg_c3");
const live1 = await nextFrame("card.replace");
ok(live1.card.sessionKey === "web:tab9" && live1.card.body === "整卡内容", `live 卡首帧:${live1.card.body}`);
ok(live1.card.toolTrace?.[0]?.tool === "read" && live1.card.toolTrace[0].durationMs === 7, `渲染方拿到结构化 toolTrace:${JSON.stringify(live1.card.toolTrace)}`);

engine.emit("worker-report", "ticket:wr", { ticketId: "wr", assignmentId: "asg_wr", sessionKey: "web:tab9", ok: true, body: "并入 live 卡的报告" });
const merged = await nextFrame("card.replace");
ok(merged.card.sessionKey === "web:tab9" && merged.card.body === "并入 live 卡的报告", `worker-report 并入 session live 卡:${merged.card.body}`);

// 无归属退回独立卡(既有行为不回归):sessionKey 缺 `<渠道>:` 前缀不加帧
let leaked = false;
engine.emit("worker-report", "ticket:x", { ticketId: "x", assignmentId: null, sessionKey: "", ok: true, body: "无归属" });
try {
  await nextFrame("card.replace", 400);
  leaked = true;
} catch {
  /* 期望超时:无归属不并卡 */
}
ok(!leaked, "无归属 worker-report 退回独立卡(不并卡不加帧)");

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
  api.channel({ name: "fx", send: async () => {}, onWorkerReport: () => { mark("report"); } });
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
