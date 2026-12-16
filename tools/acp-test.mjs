// issue#67 验收:cospi acp(ACP v1 stdio 薄 channel 适配器)。零网络:
// 本地 mock daemon(HTTP)+ 子进程运行 cospi acp,逐行 JSON-RPC 2.0 断言 stdout 零杂音。
//  ① initialize 版本协商(1→1、99→1)与 stdout 零杂音;② prompt 全链;③ cancel 真实取消;
//  ④ close 后再 prompt 报错;⑤ 安全红线五项。
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const cli = resolve("packages/cli/src/main.ts");
const home = mkdtempSync(join(tmpdir(), "cospi-acp-test-"));
writeFileSync(join(home, "daemon.secret"), "acp-token");

const chats = [];
const cancels = [];
const srv = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const body = JSON.parse(b || "{}");
    if (req.url === "/v1/chat/cancel") {
      cancels.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, cancelled: true }));
      return;
    }
    chats.push(body);
    const text = body.message.includes("SLOW")
      ? new Promise((r) => setTimeout(() => r(`echo:${body.message}`), 3000))
      : Promise.resolve(body.message.includes("LEAK") ? "echo:sk-live-abcdef1234567890" : `echo:${body.message}`);
    text.then((t) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ reply: t }));
    });
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;

const child = spawn(process.execPath, [cli, "acp"], {
  env: { ...process.env, COSPI_URL: `http://127.0.0.1:${port}`, COSPI_TOKEN: "acp-token", COSPI_HOME: home },
  stdio: ["pipe", "pipe", "pipe"],
});
const lines = [];
let buf = "";
child.stdout.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const l = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (l) lines.push(l);
  }
});
const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
const wait = (pred, ms = 8000) =>
  new Promise((res) => {
    const t0 = Date.now();
    const tick = setInterval(() => {
      if (pred() || Date.now() - t0 > ms) {
        clearInterval(tick);
        res(pred());
      }
    }, 25);
  });
const resultOf = (id) => {
  for (const l of lines) {
    try {
      const m = JSON.parse(l);
      if (m.id === id) return m;
    } catch {}
  }
  return null;
};

send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 99 } });
send("not-json-at-all");
await wait(() => resultOf(1));
const init = resultOf(1);
ok(init?.result?.protocolVersion === 1 && init?.result?.agentInfo?.name === "cospi", "initialize 版本协商 99→1 + agentInfo");
ok(init?.result?.agentCapabilities?.loadSession === false && init?.result?.agentCapabilities?.promptCapabilities?.embeddedContext === true, "capabilities 与契约一致");

send({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
await wait(() => resultOf(2));
const sid = resultOf(2)?.result?.sessionId;
ok(typeof sid === "string" && sid.length > 8, "session/new 返回 sessionId");
send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "你好" }, { type: "resource", resource: { text: "附注甲" } }] } });
await wait(() => resultOf(3));
ok(resultOf(3)?.result?.stopReason === "end_turn", "prompt → stopReason end_turn");
const chunk = lines.map((l) => JSON.parse(l)).find((m) => m.method === "session/update");
ok(chunk?.params?.update?.sessionUpdate === "agent_message_chunk" && String(chunk?.params?.update?.content?.text).includes("你好"), "回复经 session/update(agent_message_chunk)");
ok(chats.length === 1 && chats[0].message.includes("你好") && chats[0].message.includes("附注甲") && chats[0].channel === "acp" && chats[0].session === sid, "chat 面 message/session/channel 齐(channel=acp)");
ok(!("person" in (chats[0] ?? {})), "未配 person → 不带 person(降权)");

send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "SLOW 慢问" }] } });
await wait(() => chats.length >= 2, 3000);
send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
await wait(() => resultOf(4));
ok(resultOf(4)?.result?.stopReason === "cancelled", "在途 prompt 回 cancelled");
await wait(() => cancels.length >= 1, 3000);
ok(cancels.length >= 1 && cancels[0].session === sid, "触发 daemon /v1/chat/cancel(真实取消)");

// ---- ④ close 后再 prompt = 标准 JSON-RPC 错误 ----
send({ jsonrpc: "2.0", id: 5, method: "session/close", params: { sessionId: sid } });
await wait(() => resultOf(5));
ok(resultOf(5)?.result && !resultOf(5)?.error, "session/close 返回成功(进程不退出)");
send({ jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "还活着?" }] } });
await wait(() => resultOf(6));
ok(resultOf(6)?.error?.code === -32602, "已关闭会话再 prompt → -32602 unknown session");

// ---- ⑤ 安全红线 ----
// file:// 不读取 + 只消费内联文本
send({ jsonrpc: "2.0", id: 7, method: "session/new", params: {} });
await wait(() => resultOf(7));
const sid2 = resultOf(7)?.result?.sessionId;
const before = chats.length;
send({ jsonrpc: "2.0", id: 8, method: "session/prompt", params: { sessionId: sid2, prompt: [{ type: "resource_link", uri: "file:///etc/passwd" }, { type: "text", text: "只看内联" }] } });
await wait(() => resultOf(8));
const c8 = chats.slice(before).map((c) => c.message).join("\n");
ok(!c8.includes("root:") && c8.includes("只看内联"), "file:// 未内联资源不读取,只消费内联文本");

// 出口脱敏:mock 回 sk-live-… → update 文本不含明文
send({ jsonrpc: "2.0", id: 9, method: "session/prompt", params: { sessionId: sid2, prompt: [{ type: "text", text: "LEAK 泄漏面" }] } });
await wait(() => resultOf(9));
const leakUpdate = lines.map((l) => JSON.parse(l)).filter((m) => m.method === "session/update").pop();
ok(!String(leakUpdate?.params?.update?.content?.text).includes("sk-live-abcdef1234567890"), "出口文本脱敏(密钥打码后才回客户端)");

// hop_count 超限 → refusal(防环)
const chatCountBefore = chats.length;
send({ jsonrpc: "2.0", id: 10, method: "session/prompt", params: { sessionId: sid2, hop_count: 3, prompt: [{ type: "text", text: "三跳了" }] } });
await wait(() => resultOf(10));
ok(resultOf(10)?.result?.stopReason === "refusal" && chats.length === chatCountBefore, "hop_count 超限 → refusal 且不发 chat(防环)");

child.stdin.end();
child.kill();
srv.close();

// stdout 零杂音:全部输出行都是合法 JSON-RPC
const allJson = lines.every((l) => {
  try {
    const m = JSON.parse(l);
    return m.jsonrpc === "2.0";
  } catch {
    return false;
  }
});
ok(allJson, "stdout 零杂音(每行皆 JSON-RPC 2.0)");

// ---- 安全红线:非本机 COSPI_URL 拒启 ----
const bad = spawn(process.execPath, [cli, "acp"], {
  env: { ...process.env, COSPI_URL: "https://example.com:8443", COSPI_TOKEN: "x", COSPI_HOME: home },
  stdio: ["ignore", "pipe", "pipe"],
});
let badErr = "";
bad.stderr.on("data", (c) => (badErr += c));
const badCode = await new Promise((r) => bad.on("exit", r));
ok(badCode !== 0 && badErr.includes("仅允许本机回环"), `非本机 COSPI_URL 拒启(${badErr.trim().split("\n").pop()})`);

rmSync(home, { recursive: true, force: true });
console.log(fails ? `acp-test: ${fails} 处失败` : "acp-test: all green");
if (fails) process.exit(1);
