// webapp 默认渠道验收:真实 plugins/webapp.ts + 真实 ChannelManager + PluginHttpRegistry 挂真 HTTP 服务器。
// 链路:①GET events(SSE)hello → ②POST inbound → bus.ingest → fake /chat(session=web:tab1,user=webuser)
// → adapter.send → 同一条 SSE 收到回复帧;③engine 报告 notify(ticket 渠道 web:tab1)→ live 文档整份替换帧
// (doc.replace,#128 OutputDoc)且恰好一次;③b worker-report(问题#86 #2)并入同一会话 live 文档;
// ④入站校验(缺 text/坏 session 400);⑤未声明 http 权限 → 路由不装载(404)。全程无 LLM、无 daemon。
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Engine } from "../packages/core/src/index.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dir = mkdtempSync(join(tmpdir(), "webchan-"));
const engine = new Engine(join(dir, "engine")); // 真 Engine:worker-report 走单一事件总线(engine.emit → bus)
const chats = []; // fake router 收到的 body
let replyText = "pong";

const httpReg = new PluginHttpRegistry();
const srv = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/v1/chat") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const parsed = JSON.parse(body);
      chats.push(parsed);
      await sleep(30); // 模拟 Router 思考:回复必定晚于 inbound 的 202
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ reply: `${replyText}:${parsed.message}`, tickets: [] }));
    });
    return;
  }
  void Promise.resolve(httpReg.handle(req, res, url)).then((handled) => {
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const base = `http://127.0.0.1:${port}`;

const channels = new ChannelManager({ baseUrl: `${base}/v1`, db: engine.db });

function stateWith(entry) {
  const s = join(dir, `state-${entry.__tag}`);
  mkdirSync(s, { recursive: true });
  const { __tag, ...rest } = entry;
  writeFileSync(join(s, "plugins.json"), JSON.stringify([rest]));
  return s;
}
const webappModule = join(process.cwd(), "plugins/webapp.ts");
const stateOk = join(dir, "state-ok");
mkdirSync(stateOk, { recursive: true });
writeFileSync(
  join(stateOk, "plugins.json"),
  JSON.stringify([{ module: webappModule, name: "webapp", enabled: true, permissions: ["channel", "http"], config: { user: "webuser" } }]),
);

const host = PluginHost.fromConfig({ stateDir: stateOk, engine, channels, http: httpReg });
await host.start();

// SSE 帧读取器
function frameReader(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  return async (wantKind, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rest = deadline - Date.now();
      if (rest <= 0) fail(`SSE 帧 ${wantKind} 超时,已收:${buf}`);
      const m = /data: (.*)\n\n/.exec(buf);
      if (m) {
        buf = buf.slice(m.index + m[0].length);
        const j = JSON.parse(m[1]);
        if (j.kind === wantKind) return j;
        continue;
      }
      const { value, done } = await Promise.race([reader.read(), new Promise((_, rej) => setTimeout(() => rej(new Error("read timeout")), rest))]);
      if (done) fail("SSE 提前结束");
      buf += dec.decode(value, { stream: true });
    }
  };
}

// ① hello
const ac = new AbortController();
const sseRes = await fetch(`${base}/v1/plugin/webapp/events?session=tab1`, { signal: ac.signal });
assert(sseRes.status === 200 && String(sseRes.headers.get("content-type")).includes("text/event-stream"), "SSE 流建立");
const next = frameReader(sseRes);
const hello = await next("hello");
assert(hello.target === "tab1", "hello 携带 target");

// ② inbound → 渠道 ingest → fake chat → send 回同一条 SSE
const ack = await fetch(`${base}/v1/plugin/webapp/inbound`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ session: "tab1", text: "hi" }),
});
assert(ack.status === 202, `inbound 202 受理(实际 ${ack.status})`);
const reply = await next("message");
assert(reply.text === "pong:hi", `SSE 收到路由回复:${reply.text}`);
assert(chats.length === 1 && chats[0].session === "web:tab1" && chats[0].user === "webuser" && chats[0].channel === "web:tab1", `ingest 归属:${JSON.stringify(chats[0])}`);

// ③ 任务报告经 notify 恰好一次回推同一通道(#128:OutputDoc 整份替换帧 doc.replace,带 sessionKey 归属)
const textOf = (doc) => doc?.blocks?.find((b) => b.type === "Text")?.text ?? "";
// 真票:新 notify 面按 origin_trigger→trigger_msg.channel 反查投递地址(票面 channel 键已退场),手拼旧形票对象解析不出地址。
const t9 = engine.submit({ text: "跑个数", trigger: "@local/web/webuser", replyTo: "web:tab1" });
engine.db.$client.prepare("UPDATE ticket SET report='结果是 42', stage='ready' WHERE id=?").run(t9.ticketId);
await channels.notify(engine.getTicket(t9.ticketId));
const rep = await next("doc.replace");
assert(rep.doc?.final === true && rep.doc.sessionKey === "web:tab1" && textOf(rep.doc).includes("结果是 42"), `报告文档:${JSON.stringify(rep.doc)}`);
const traceBlocks = (rep.doc?.blocks ?? []).filter((b) => b.type === "ToolTrace");
assert(traceBlocks.every((b) => b.entries.every((x) => typeof x === "object" && "tool" in x && "ok" in x && "durationMs" in x)), "toolTrace 结构化 {tool,ok,durationMs}(issue#86 #4)");

// ③b worker-report 并入同一会话 live 文档(issue#86 #2:同 sessionKey=同一 live 文档,整份替换帧)
engine.emit("worker-report", "ticket:tkt_9", { ticketId: "tkt_9", assignmentId: "asg_wr", sessionKey: "web:tab1", ok: true, body: "并入 live 卡的增量报告" });
const merged = await next("doc.replace");
assert(merged.doc.sessionKey === "web:tab1" && textOf(merged.doc) === "并入 live 卡的增量报告", `worker-report 并入 live 文档:${textOf(merged.doc)}`);

// 幂等键=(票,派遣)(中危#10):dry-run 重跑=新派遣=第二份报告必须照发
engine.db.$client.prepare("UPDATE ticket SET report='重跑后的最终结果 43' WHERE id=?").run(t9.ticketId);
await channels.notify(engine.getTicket(t9.ticketId), "asg_2");
const rerun = await next("doc.replace");
assert(textOf(rerun.doc).includes("重跑后的最终结果 43"), `重跑二次投递:${textOf(rerun.doc)}`);
await channels.notify(engine.getTicket(t9.ticketId));
let leaked = false;
try {
  await next("doc.replace", 400);
  leaked = true;
} catch {
  /* 期望超时:无第二帧 */
}
assert(!leaked, "im_notify 恰好一次——报告未重复推送");

// ④ 入站校验
const bad1 = await fetch(`${base}/v1/plugin/webapp/inbound`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: "tab1" }) });
assert(bad1.status === 400, "缺 text → 400");
const bad2 = await fetch(`${base}/v1/plugin/webapp/inbound`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
assert(bad2.status === 400, "坏 JSON → 400");
const bad3 = await fetch(`${base}/v1/plugin/webapp/events?session=${encodeURIComponent("../etc")}`);
assert(bad3.status === 400, "坏 session → 400");

// ⑤ 未声明 http 权限:路由整体不装载(插件装载失败,注册表空 → 404)
const stateNoHttp = stateWith({ __tag: "nohttp", module: webappModule, name: "webapp", enabled: true, permissions: ["channel"] });
const reg2 = new PluginHttpRegistry();
const host2 = PluginHost.fromConfig({ stateDir: stateNoHttp, engine, channels, http: reg2 });
await host2.start();
// handle 只读 req.method + url.pathname,直接最窄对象探测空注册表
const denied = await reg2.handle({ method: "GET" }, null, new URL("http://x/v1/plugin/webapp/events?session=t"));
assert(denied === false, "权限不足 → 插件装载失败 → 路由不存在");
const miss = await httpReg.handle({ method: "GET" }, null, new URL("http://x/v1/plugin/webapp/nope"));
assert(miss === false, "未知路径返回 false 交还外层链");

ac.abort();
host.stop();
srv.close();
console.log("webapp-channel: all ok");
