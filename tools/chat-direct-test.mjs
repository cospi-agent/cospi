// 对话式入站守卫链(与 trigger-test 入队链对偶):钉死「对话式 = 直答 chatDirect」语义——
// /v1/chat 类入站(webapp 手打 / IM 对话式 / ACP chat)不入队(不写触发队列)、不建 Ticket/执行票、
// 模型调用归因 purpose=router(无票决策类,不落 worker 台账)。
// 未来重构若把对话式悄悄改为入队或建票,本链变红(§13「无 Ticket 的模型调用只允许决策与省账用途」的守卫)。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { Router } from "../packages/router/src/router.ts";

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

const captured = [];
const gw = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const body = JSON.parse(b);
    captured.push({ body, attribution: req.headers["x-mastrap-attribution"], router: Array.isArray(body.tools) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(textResp("已答复")));
  });
});
await new Promise((r) => gw.listen(0, "127.0.0.1", r));

const state = mkdtempSync(join(tmpdir(), "chatd-"));
const engine = new Engine(state);
const router = new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${gw.address().port}/v1`, alias: "e" });

const queueRows = () => engine.listTriggers(30).length;

// A1 手打对话(webapp/CLI chat,session 键无冒号):直答 + 归因 purpose=router + 不建票不入队。
const r1 = await router.chat({ session: "web:user-a", user: "u", channel: "chat" }, "你好");
ok(r1 && JSON.stringify(r1).length > 2, `对话式 chat 应直接得到回包, got ${JSON.stringify(r1)}`);
ok(captured.length === 1, `对话式只应一次模型调用, got ${captured.length}`);
const attr1 = JSON.parse(captured[0].attribution);
ok(attr1.purpose === "router", `对话式归因应 purpose=router(无票决策类), got ${captured[0].attribution}`);
ok(queueRows() === 0, `对话式不得写触发队列(§13:无 Ticket 且不入队), got ${queueRows()}`);
ok(engine.db.$client.prepare("SELECT COUNT(*) AS c FROM ticket").get().c === 0, "对话式不得建 Ticket");

// A2 IM 投递形态的对话式(session 带冒号 = 渠道:target):同样直答不入队(会话键只做投递归属,不蕴含入队)。
const r2 = await router.chat({ session: "feishu:c1", user: "u", channel: "im" }, "在吗");
ok(r2 && captured.length === 2, "IM 形态对话式也应直答");
ok(queueRows() === 0, `带冒号会话键也不入队(入站身份与入队无关), got ${queueRows()}`);

// 对偶对照:事件式入站(非对话式)入队即时生效——证明前两段的「0 行」不是恒空表,而是对话式专属绕行。
engine.addTrigger({ source: "webhook", kind: "article", text: "某仓库 CI 挂了" });
ok(queueRows() === 1, "事件式 addTrigger 应立即入队(对照面)");

// 入队态下的对话式调用:仍绕行(队列行数不涨)。
const r3 = await router.chat({ session: "web:user-a", user: "u", channel: "chat" }, "再问一次");
ok(r3 && captured.length === 3, "入队态下对话式也应直答");
ok(queueRows() === 1, `对话式不随入队态改道(恒绕行), got ${queueRows()}`);

gw.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("chat-direct: all ok");
