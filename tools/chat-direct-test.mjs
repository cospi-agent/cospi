// 对话式入站守卫链(与 trigger-test 入队链对偶):钉死「对话式 = 直答 chatDirect」语义——
// /v1/chat 类入站(webapp 手打 / IM 对话式 / ACP chat)**不入队**(不写触发队列,不经两级过滤与 60s 去重——及时性前提)。
// 回合落票整改(§4.2 改版):默认配置下每回合落一张 kind='chat' 回合票(execInline 带票+派遣跑,抑制渠道回推);
// `config/chat.json {"ticket": false}` = 回滚老直答(0 票、归因头无票/派遣键)——回滚护栏与「默认落票」两条都钉死。
// 未来重构若把对话式悄悄改为入队、或悄悄挪动默认落票/开关语义,本链变红(§13 守卫 + 决策 #1/#2 护栏)。
// 运行:node tools/chat-direct-test.mjs(自含、确定性,CI 常跑)。
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { Router } from "../packages/router/src/router.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const textResp = (content) => ({
  id: "c", object: "chat.completion", created: 0, model: "e",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

// 夹具:假网关(回放 chat.completion 脚本 + 记录每次入站的归因头)+ 只挂 adminRouter 的薄壳 daemon。
// script 元素 = 上游应答;undef/null = 上游 500(失败回合夹具)。
async function harness({ script = [], chatJson } = {}) {
  const captured = [];
  const gw = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const body = JSON.parse(b);
      captured.push({ body, attribution: req.headers["x-mastrap-attribution"], router: Array.isArray(body.tools) });
      const resp = script.shift();
      if (resp === undefined || resp === null) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream exploded" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-gw-request-id": `gw-${captured.length}` });
      res.end(JSON.stringify(resp));
    });
  });
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));

  const state = mkdtempSync(join(tmpdir(), "chatd-"));
  mkdirSync(join(state, "config"), { recursive: true });
  if (chatJson !== undefined) writeFileSync(join(state, "config", "chat.json"), chatJson);
  const engine = new Engine(state);
  const router = new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${gw.address().port}/v1`, alias: "e" });
  // 薄壳 daemon:所有请求原样交给 adminRouter(与真 daemon 同一入口函数;鉴权不在本链职责)。
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://daemon");
      const handled = await adminRouter(engine, router, req, res, url);
      if (!handled) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "no route" }));
      }
    })().catch((e) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message ?? e) }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const queueRows = () => engine.listTriggers(30).length;
  const chat = async (message, { session = "default", channel = "chat", user = "local" } = {}) => {
    const r = await fetch(`${base}/v1/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message, session, channel, user }),
    });
    return { status: r.status, body: await r.json() };
  };
  const chatTickets = () => engine.db.$client.prepare("SELECT id, stage, kind, turn_ref FROM ticket").all();
  const deliverCount = () => engine.db.$client.prepare("SELECT COUNT(*) AS c FROM effects WHERE kind='deliver_report'").get().c;
  const reportEventCount = () => engine.db.$client.prepare("SELECT COUNT(*) AS c FROM domain_events WHERE type='worker-report'").get().c;
  const close = () => {
    server.close();
    server.closeAllConnections?.();
    gw.close();
    gw.closeAllConnections?.();
    engine.db.$client.close();
    rmSync(state, { recursive: true, force: true });
  };
  return { engine, router, captured, queueRows, chat, chatTickets, deliverCount, reportEventCount, close };
}

// A1 默认配置(无 chat.json = 落票开):每回合一票 kind='chat'(§4.2 翻转断言)+ 直答 + 不入队 + 归因 purpose=router(带票/派遣键)。
{
  const h = await harness({ script: [textResp("已答复"), textResp("再答一次"), textResp("在的")] });
  const r1 = await h.chat("你好", { session: "web:user-a" });
  ok(r1.status === 200 && typeof r1.body.reply === "string" && r1.body.reply.length > 0, `A1 默认配置 /v1/chat 应直答回包, got ${JSON.stringify(r1)}`);
  const ts1 = h.chatTickets();
  ok(ts1.length === 1 && ts1[0].kind === "chat" && ts1[0].stage === "ready", `A1 默认配置每回合一票 kind='chat' 且当轮收口(§4.2 翻转), got ${JSON.stringify(ts1)}`);
  ok(h.captured[0].attribution.includes('"purpose":"router"'), `A1 对话式归因 purpose=router(口径不变), got ${h.captured[0].attribution}`);
  ok(h.captured[0].attribution.includes('"ticket"') && h.captured[0].attribution.includes('"assignment"'), `A1 归因头带 ticket/assignment(台账可按票对账), got ${h.captured[0].attribution}`);
  ok(h.queueRows() === 0, `A1 对话式不得写触发队列(§13:不入队), got ${h.queueRows()}`);
  ok(h.deliverCount() === 0 && h.reportEventCount() === 0, "A1 直答零投递副作用(无 deliver_report/worker-report)");

  // 对偶对照:事件式入站入队即时生效——「0 行」不是恒空表,而是对话式专属绕行;入队态下的对话式仍绕行(队列行数不涨)。
  h.engine.addTrigger({ source: "webhook", kind: "article", text: "某仓库 CI 挂了" });
  ok(h.queueRows() === 1, "A1 事件式 addTrigger 应立即入队(对照面)");
  const r2 = await h.chat("再问一次", { session: "web:user-a" });
  ok(r2.status === 200 && h.queueRows() === 1, `入队态下对话式不随入队态改道(恒绕行), got queue=${h.queueRows()}`);
  ok(h.chatTickets().length === 2, `入队态下第二回合照旧落票(两链互不干涉), got ${JSON.stringify(h.chatTickets())}`);
  h.close();
}

// A2 开关关闭面(chat.json {"ticket": false} = 回滚护栏):0 票、无票/派遣归因(原「对话式不得建 Ticket」语义保留为回滚形态)。
{
  const h = await harness({ script: [textResp("在的")], chatJson: '{"ticket": false}' });
  const r = await h.chat("在吗", { session: "feishu:c1", channel: "im" });
  ok(r.status === 200 && typeof r.body.reply === "string", `A2 开关关闭应仍直答, got ${JSON.stringify(r)}`);
  ok(h.chatTickets().length === 0, `A2 开关关闭时 0 票(回滚护栏), got ${JSON.stringify(h.chatTickets())}`);
  ok(r.body.ticket_id === undefined && r.body.assignment_id === undefined, "A2 直答形态响应体无 ticket_id/assignment_id");
  const attr = JSON.parse(h.captured[0].attribution);
  ok(attr.purpose === "router" && attr.ticket === undefined && attr.assignment === undefined, `A2 直答形态归因无票/派遣键(口径不变), got ${h.captured[0].attribution}`);
  ok(h.queueRows() === 0, "A2 开关关闭也不入队");
  h.close();
}

// A3 配置非法 = 400 fail-closed(不猜开关,零副作用)。
{
  const h = await harness({ script: [textResp("非法配置应 400 短路,消费不到这条")], chatJson: "not json" });
  const r = await h.chat("你好", { session: "s" });
  ok(r.status === 400 && String(r.body.error).includes("chat.json"), `A3 非法 chat.json 应 400(fail-closed), got ${JSON.stringify(r)}`);
  ok(h.chatTickets().length === 0 && h.captured.length === 0, "A3 非法配置下零副作用(未建票、未调模型)");
  h.close();
}

// A4 薄壳回滚入口:直调 router.chat()(无 ids)= 无票上下文——webview ask/triage/测试等既有调用方零破坏(直答语义不变)。
{
  const h = await harness({ script: [textResp("好的")] });
  const r = await h.router.chat({ session: "s", user: "u", channel: "chat" }, "你好");
  ok(r && typeof r.reply === "string" && r.reply.length > 0, "A4 薄壳 chat() 直调应同形直答(现有调用方零破坏)");
  ok(h.chatTickets().length === 0, "A4 薄壳直调(回滚形态)不建票");
  ok(h.queueRows() === 0, "A4 薄壳直调不入队");
  h.close();
}

console.log("chat-direct: all ok");
