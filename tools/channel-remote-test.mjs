// issue#75 验收:Channel 双形(本地 + 远端/Webhook Worker)。
//   ① 本地与远端适配器同构注册;远端 notify() 经签名 HTTP 投递 { target, text, card?, visibility, redacted };
//   ② 群聊非 public 票:发出前完成摘要降级——远端拿不到未脱敏全文(报告/进度/工具名都不出信封);
//   ③ 远端投递失败=释放 im_notify 占位并抛错交 Effects 退避重试(同派遣重试不重发;恢复后恰好一次);
//   ④ serviceBinding 形(Workers 装配代打)在本地装配=可行动报错,不静默吞。
//   ⑤ 卡契约(issue#86):sessionKey 归属(同源 ticket.channel)+ toolTrace 结构化 {tool,ok,durationMs}(未知=null)。
// 用法: node tools/channel-remote-test.mjs
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const box = mkdtempSync(join(tmpdir(), "channel-remote-"));
const db = openDb(join(box, "cospi.db"));

// 假 Router(/v1/chat)——ingest 入站回路;本地适配器=同进程函数对象(双形对照组)。
const router = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ reply: "pong", tickets: [] }));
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
    res.writeHead(remoteMode === "ok" ? 200 : 500, { "content-type": "application/json" });
    res.end(remoteMode === "ok" ? JSON.stringify({ ok: true }) : JSON.stringify({ error: "boom" }));
  });
});
await new Promise((r) => remote.listen(0, "127.0.0.1", r));

const channels = new ChannelManager({ baseUrl: `http://127.0.0.1:${router.address().port}/v1`, db });
const localSent = [];
channels.register({ name: "local", send: async (target, text) => localSent.push({ target, text }), resolveTarget: (t) => ({ kind: "dm", id: t }) });
channels.register({
  name: "tg",
  endpointUrl: `http://127.0.0.1:${remote.address().port}/push`,
  auth: { header: "x-sign", value: "sig-v1" },
  resolveTarget: (t) => ({ kind: t.startsWith("g") ? "group" : "dm", id: t }),
  capabilities: ["dm", "group"],
});

await channels.ingest("local", "u1", "alice", "hi");
ok(localSent.length === 1 && localSent[0].text === "pong", "本地适配器入站回路照旧(本地/远端同构注册共存)");

const ticket = (over) => ({
  id: over.id ?? `tkt_${envelopes.length}_${Math.random().toString(36).slice(2, 8)}`,
  created_ts: "2026-01-01T00:00:00.000Z",
  updated_ts: "2026-01-01T00:00:00.000Z",
  stage: "ready",
  title: "标题",
  brief: "摘要",
  user: "alice",
  channel: "tg:g1",
  report: "SECRET FULL REPORT 正文",
  report_ts: "2026-01-01T00:01:00.000Z",
  visibility: "owner",
  model_alias: "worker",
  env_tier: "l0",
  ...over,
});

// ① 群聊 public:全文 + 卡随信封投递
envelopes.length = 0;
await channels.notify(ticket({ channel: "tg:g1", visibility: "public" }));
ok(envelopes.length === 1, "远端投递一次");
const pub = envelopes[0];
ok(pub.sign === "sig-v1", `签名头随信封(${pub.sign})`);
ok(pub.body.target === "g1" && pub.body.redacted === false && pub.body.visibility === "public", "信封载荷形 { target, text, card?, visibility, redacted }");
ok(pub.body.text.includes("SECRET FULL REPORT"), "public 票群内全文(降级不误伤)");
ok(pub.body.card && pub.body.card.body.includes("SECRET FULL REPORT"), "public 票卡面全文");
ok(pub.body.card && pub.body.card.sessionKey === "tg:g1", "卡带 sessionKey 归属(issue#86 #1,同源 ticket.channel)");

// ② 群聊非 public:发出前摘要降级——远端拿不到未脱敏全文
envelopes.length = 0;
await channels.notify(ticket({ channel: "tg:g2" }));
const red = envelopes[0];
ok(red.body.redacted === true && red.body.visibility === "owner", "非 public 票标 redacted");
ok(!JSON.stringify(red.body).includes("SECRET FULL REPORT"), "远端信封零全文(报告不出信封)");
ok(red.body.card && red.body.card.progressLines.length === 0 && red.body.card.toolTrace.length === 0, "卡面进度/工具痕迹清空(群隔离)");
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
remoteMode = "ok";
envelopes.length = 0;
await channels.notify(t3); // 同票同派遣重试:首次送达
await channels.notify(t3); // 再试:不重发
ok(envelopes.length === 1 && claimRows(t3.id).length === 1, "恢复后恰好一次(同派遣重试不重发)");

// ⑤ 结构化 toolTrace(issue#86 #4):{tool,ok,durationMs} 渲染归渠道;未知时长=null 不伪 0
const t5 = ticket({ channel: "tg:g5", visibility: "public" });
db.$client.prepare("INSERT INTO assignment (id, ticket_id, created_ts, status) VALUES (?,?,?,?)").run("asg_t5", t5.id, "2026-01-01T00:00:00.000Z", "done");
db.$client.prepare("INSERT INTO tool_history (assignment_id, seq, tool, ok, duration_ms, ts) VALUES (?,?,?,?,?,?)").run("asg_t5", 1, "write", 1, 123, "2026-01-01T00:00:01.000Z");
db.$client.prepare("INSERT INTO tool_history (assignment_id, seq, tool, ok, duration_ms, ts) VALUES (?,?,?,?,?,?)").run("asg_t5", 2, "bash", 0, null, "2026-01-01T00:00:02.000Z");
envelopes.length = 0;
await channels.notify(t5);
const trace = envelopes[0]?.body.card?.toolTrace;
ok(
  Array.isArray(trace) && trace.length === 2
    && trace[0].tool === "write" && trace[0].ok === true && trace[0].durationMs === 123
    && trace[1].tool === "bash" && trace[1].ok === false && trace[1].durationMs === null,
  `toolTrace 结构化 {tool,ok,durationMs}(issue#86 #4):${JSON.stringify(trace)}`,
);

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
db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(fails ? `channel-remote-test: ${fails} 项失败` : "channel-remote-test: 双形契约 ✓");
if (fails) process.exitCode = 1;
