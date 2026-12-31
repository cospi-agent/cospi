// ACP 渠道验收(issue#67):零网络——本地 mock daemon + 子进程拉起 `cospi acp`(stdio JSON-RPC 2.0)。
// 五组:①initialize 版本协商(1→1、99→1)+ stdout 零杂音;②session/new→prompt(text+内联 resource)
// → session/update(agent_message_chunk)+ stopReason end_turn(归属缺省 user=acp/channel=acp、无 consumer=降权);
// ③session/cancel 与 $/cancel_request 真实取消(在途 HTTP 中止 + daemon /v1/chat/cancel 收到且 daemon 侧
// 工单真取消——mock 只认 cancel 调用才算取消,只断连接不算);④session/close 后 prompt 返回标准 JSON-RPC
// 错误且进程不退出;⑤安全红线:非回环 COSPI_URL 拒启、客户端伪造 consumer/user 无效、file:// 不读取、
// 出口脱敏(token/sk- 密钥)、hop_count 透传递增+超限 refusal。
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = "TESTTOKEN-abcdef123456"; // 已知凭据:出口脱敏的 known-value 用例
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

// ---- mock daemon:/v1/chat + /v1/chat/cancel。cancel 语义:只有显式 /v1/chat/cancel 才算
// "daemon 侧真实取消"(客户端断连不触发),用来区分「真实取消」与「只断连接」。 ----
const seen = []; // { path, body }
const cancelCalls = [];
const hangs = []; // 挂起的 /v1/chat:{session, cancelled}
let mode = "reply"; // reply | hang | error
let replyText = "pong";
let hang = null;
let base = ""; // mock daemon 地址(listen 后回填)

const daemon = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    const parsed = body ? JSON.parse(body) : {};
    seen.push({ path: url.pathname, body: parsed, auth: req.headers.authorization ?? "" });
    if (url.pathname === "/v1/chat/cancel") {
      cancelCalls.push(parsed);
      const target = hangs.find((h) => h.session === parsed.session && !h.cancelled);
      if (target) {
        target.cancelled = true; // daemon 侧在途工单真实取消
        target.res.destroy();
        if (hang === target) hang = null;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/v1/chat") {
      if (mode === "hang") {
        const h = { res, session: parsed.session, cancelled: false };
        hangs.push(h);
        hang = h; // 只有收到 /v1/chat/cancel 才收工——纯断连不会停掉这里的工作
        return;
      }
      res.writeHead(mode === "error" ? 502 : 200, { "content-type": "application/json" });
      res.end(
        mode === "error"
          ? JSON.stringify({ error: `upstream boom ${replyText}` })
          : JSON.stringify({ reply: replyText, tickets: ["tkt_x"], toolCalls: [] }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "no route " + url.pathname }));
  });
});

// ---- 子进程客户端:逐行解析 stdout(JSON-RPC),保留原始行做「零杂音」总检。 ----
const clients = [];
function makeClient(env) {
  const child = spawn(process.execPath, ["packages/cli/src/main.ts", "acp"], {
    env: { ...process.env, COSPI_URL: base, COSPI_TOKEN: TOKEN, COSPI_MAX_HOPS: "3", COSPI_ACP_CONSUMER: "", COSPI_ACP_USER: "", COSPI_ACP_CHANNEL: "", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const raw = []; // 原始 stdout 行(零杂音断言面)
  const msgs = []; // 解析成功的 JSON-RPC 消息
  const stderr = [];
  const waiters = [];
  let buf = "";
  let seq = 0;
  let lastSentId = 0;
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      raw.push(line);
      let m = null;
      try {
        m = JSON.parse(line);
      } catch {
        /* 保留 raw 供零杂音断言 */
      }
      if (m && typeof m === "object") {
        msgs.push(m);
        if (m.id !== undefined && pending.has(m.id)) {
          pending.get(m.id)(m);
          pending.delete(m.id);
        }
        for (const w of [...waiters]) {
          if (w.pred(m)) {
            waiters.splice(waiters.indexOf(w), 1);
            clearTimeout(w.t);
            w.resolve(m);
          }
        }
      }
    }
  });
  child.stderr.on("data", (c) => stderr.push(c.toString()));
  const rpc = (method, params, notify = false) => {
    const payload = { jsonrpc: "2.0", method, params };
    if (notify) {
      child.stdin.write(JSON.stringify(payload) + "\n");
      return Promise.resolve(null);
    }
    lastSentId = ++seq;
    payload.id = lastSentId;
    child.stdin.write(JSON.stringify(payload) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("rpc timeout " + method)), 8000);
      pending.set(lastSentId, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  const waitMsg = (pred, ms = 8000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("waitMsg timeout")), ms);
      waiters.push({ pred, resolve, t });
    });
  };
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  const c = {
    child,
    rpc,
    raw,
    msgs,
    stderr,
    waitMsg,
    lastId: () => lastSentId,
    exited,
    close: () => {
      child.stdin.end();
      return exited;
    },
  };
  clients.push(c);
  return c;
}

const until = async (pred, ms = 8000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("until timeout");
    await sleep(20);
  }
};

const initParams = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "acp-test", version: "0" } };

daemon.listen(0, "127.0.0.1", async () => {
  base = `http://127.0.0.1:${daemon.address().port}`;
  try {
    // ---- ① initialize 版本协商 + stdout 零杂音(总检在收尾) ----
    {
      const c = makeClient({});
      const r1 = await c.rpc("initialize", initParams);
      assert(r1.result?.protocolVersion === 1, "initialize 1→1: " + JSON.stringify(r1).slice(0, 160));
      assert(r1.result?.agentInfo?.name === "cospi" && typeof r1.result?.agentInfo?.version === "string", "agentInfo: " + JSON.stringify(r1.result?.agentInfo));
      const caps = r1.result?.agentCapabilities;
      assert(
        caps?.loadSession === false && caps?.promptCapabilities?.embeddedContext === true && caps?.sessionCapabilities?.close === true,
        "agentCapabilities: " + JSON.stringify(caps),
      );
      const c2 = makeClient({});
      const r2 = await c2.rpc("initialize", { ...initParams, protocolVersion: 99 });
      assert(r2.result?.protocolVersion === 1, "initialize 99→1: " + JSON.stringify(r2).slice(0, 160));
      const s2 = await c2.rpc("session/new", {});
      assert(typeof s2.result?.sessionId === "string", "协商后照常可用: " + JSON.stringify(s2).slice(0, 120));
      void c.close();
      void c2.close();
    }

    // ---- ② session/new → prompt(text+内联 resource)→ session/update + end_turn ----
    {
      const c = makeClient({});
      await c.rpc("initialize", initParams);
      const sid = (await c.rpc("session/new", {})).result.sessionId;
      const before = seen.length;
      const pr = await c.rpc("session/prompt", {
        sessionId: sid,
        prompt: [
          { type: "text", text: "hello-文本" },
          { type: "resource", resource: { uri: "memo://n1", text: "inline-资源文本" } },
        ],
        // 客户端伪造身份:不得采信、不得透传
        consumer: "admin",
        user: "root",
      });
      assert(pr.result?.stopReason === "end_turn", "stopReason end_turn: " + JSON.stringify(pr).slice(0, 160));
      const upd = await c.waitMsg((m) => m.method === "session/update");
      const u = upd.params?.update;
      assert(
        upd.params?.sessionId === sid && u?.sessionUpdate === "agent_message_chunk" && u?.content?.type === "text" && u?.content?.text === "pong",
        "session/update 形状: " + JSON.stringify(upd).slice(0, 200),
      );
      const chat = seen.slice(before).find((x) => x.path === "/v1/chat");
      assert(chat, "daemon 未收到 /v1/chat");
      assert(chat.body.message.includes("hello-文本") && chat.body.message.includes("inline-资源文本"), "text+内联 resource 拼接: " + JSON.stringify(chat.body));
      assert(chat.body.session === sid && chat.body.user === "acp" && chat.body.channel === "acp", "归属透传: " + JSON.stringify(chat.body));
      assert(!("consumer" in chat.body), "未配 consumer 必须降权(不得带 consumer): " + JSON.stringify(chat.body));
      void c.close();

      // 红线2 正面:显式配置 COSPI_ACP_CONSUMER 才带上 consumer
      const c3 = makeClient({ COSPI_ACP_CONSUMER: "alice" });
      await c3.rpc("initialize", initParams);
      const sid3 = (await c3.rpc("session/new", {})).result.sessionId;
      const before3 = seen.length;
      await c3.rpc("session/prompt", { sessionId: sid3, prompt: [{ type: "text", text: "hi" }] });
      const chat3 = seen.slice(before3).find((x) => x.path === "/v1/chat");
      assert(chat3?.body?.consumer === "alice", "显式 consumer 透传: " + JSON.stringify(chat3?.body));
      void c3.close();
    }

    // ---- ③ session/cancel 与 $/cancel_request:真实取消 + stopReason cancelled ----
    {
      const c = makeClient({});
      await c.rpc("initialize", initParams);
      const sid = (await c.rpc("session/new", {})).result.sessionId;
      mode = "hang";
      const prPromise = c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow-1" }] });
      await until(() => hang !== null);
      await c.rpc("session/cancel", { sessionId: sid }, true);
      const pr = await prPromise;
      assert(pr.result?.stopReason === "cancelled", "session/cancel → cancelled: " + JSON.stringify(pr).slice(0, 160));
      await until(() => cancelCalls.some((x) => x.session === sid)); // 取消通知异步送达,先等后判
      const h1 = hangs[hangs.length - 1];
      assert(h1.session === sid && h1.cancelled, "daemon 侧未真实取消(只断了客户端连接?): " + JSON.stringify({ cancelled: h1.cancelled }));

      // $/cancel_request:按 JSON-RPC 请求 id 取消
      const pr2Promise = c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow-2" }] });
      await until(() => hang !== null);
      const id2 = c.lastId();
      await c.rpc("$/cancel_request", { id: id2 }, true);
      const pr2 = await pr2Promise;
      assert(pr2.result?.stopReason === "cancelled", "$/cancel_request → cancelled: " + JSON.stringify(pr2).slice(0, 160));
      await until(() => cancelCalls.filter((x) => x.session === sid).length >= 2);
      const h2 = hangs[hangs.length - 1];
      assert(h2.session === sid && h2.cancelled, "daemon 侧未真实取消($/cancel_request): " + JSON.stringify({ cancelled: h2.cancelled }));
      assert(c.msgs.filter((m) => m.method === "session/update").length === 0, "取消后不得再补回复 chunk");
      void c.close();
      mode = "reply";
    }

    // ---- ④ session/close 后 prompt 返回标准 JSON-RPC 错误,进程不退出 ----
    {
      const c = makeClient({});
      await c.rpc("initialize", initParams);
      const sid = (await c.rpc("session/new", {})).result.sessionId;
      const cl = await c.rpc("session/close", { sessionId: sid });
      assert(cl.result && !cl.error, "session/close 应答: " + JSON.stringify(cl).slice(0, 160));
      const pr = await c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "hi" }] });
      assert(!pr.result && pr.error && typeof pr.error.code === "number" && typeof pr.error.message === "string" && pr.error.message.length > 0,
        "已关闭会话 prompt 必须回标准 JSON-RPC 错误: " + JSON.stringify(pr).slice(0, 200));
      const sn2 = await c.rpc("session/new", {});
      assert(typeof sn2.result?.sessionId === "string", "close 后进程不退出、可再开会话: " + JSON.stringify(sn2).slice(0, 120));
      void c.close();
    }

    // ---- ⑤a 安全红线:非本机 COSPI_URL fail-closed 拒启 ----
    {
      const c = makeClient({ COSPI_URL: "http://203.0.113.7:3470" });
      const code = await c.exited;
      assert(code !== 0, "非回环地址必须拒启(退出码非 0): " + code);
      assert(c.raw.length === 0, "拒启时 stdout 必须零输出: " + JSON.stringify(c.raw));
      assert(c.stderr.join("").includes("回环"), "拒启原因须可见(stderr 提示回环): " + c.stderr.join("").slice(0, 160));
    }

    // ---- ⑤c file:// 未内联资源绝不读取 ----
    {
      const dir = mkdtempSync(join(tmpdir(), "acp-file-"));
      const f = join(dir, "leak-secret.txt");
      writeFileSync(f, "MARKER-LOCAL-FILE-CONTENT");
      const c = makeClient({});
      await c.rpc("initialize", initParams);
      const sid = (await c.rpc("session/new", {})).result.sessionId;
      const before = seen.length;
      const pr = await c.rpc("session/prompt", {
        sessionId: sid,
        prompt: [
          { type: "text", text: "看附件" },
          { type: "resource", resource: { uri: "file://" + f } }, // 未内联(无 text):不读
          { type: "resource_link", uri: "file://" + f, name: "leak-secret.txt" }, // 链接:不读
        ],
      });
      assert(pr.result?.stopReason === "end_turn", "file:// 参照 prompt 照常: " + JSON.stringify(pr).slice(0, 160));
      const chat = seen.slice(before).find((x) => x.path === "/v1/chat");
      assert(chat && !chat.body.message.includes("MARKER-LOCAL-FILE-CONTENT"), "file:// 被读取消费了: " + JSON.stringify(chat?.body));
      assert(chat.body.message === "看附件", "只消费 text: " + JSON.stringify(chat.body));
      assert(c.stderr.join("").includes("leak-secret.txt"), "忽略未内联资源须留痕: " + c.stderr.join("").slice(0, 200));
      void c.close();
    }

    // ---- ⑤d 出口脱敏:daemon.secret(token)/ 上游密钥不落客户端 ----
    {
      const c = makeClient({});
      await c.rpc("initialize", initParams);
      const sid = (await c.rpc("session/new", {})).result.sessionId;
      mode = "reply";
      replyText = `leak ${TOKEN} and sk-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 end`;
      const pr = await c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "x" }] });
      assert(pr.result?.stopReason === "end_turn", "脱敏用例 prompt: " + JSON.stringify(pr).slice(0, 160));
      const upd = await c.waitMsg((m) => m.method === "session/update" && m.params?.update?.content?.text?.includes("end"));
      const text = upd.params.update.content.text;
      assert(!text.includes(TOKEN), "daemon.secret/token 泄漏: " + text);
      assert(!text.includes("sk-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"), "上游密钥泄漏: " + text);
      assert(text.includes("[REDACTED"), "脱敏应打码留痕: " + text);
      // 错误面同样脱敏
      mode = "error";
      replyText = TOKEN;
      const pr2 = await c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "y" }] });
      assert(pr2.error && typeof pr2.error.message === "string", "错误应答: " + JSON.stringify(pr2).slice(0, 160));
      assert(!pr2.error.message.includes(TOKEN), "错误消息泄漏 token: " + pr2.error.message);
      assert(pr2.error.message.includes("[REDACTED"), "错误消息脱敏应打码: " + pr2.error.message);
      void c.close();
      mode = "reply";
      replyText = "pong";
    }

    // ---- ⑤e hop_count 透传递增,超限 refusal(防环) ----
    {
      const c = makeClient({ COSPI_MAX_HOPS: "2" });
      await c.rpc("initialize", initParams);
      const sid = (await c.rpc("session/new", {})).result.sessionId;
      const before = seen.length;
      const pr1 = await c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "h1" }], hop_count: 1 });
      assert(pr1.result?.stopReason === "end_turn", "hop 合法照常: " + JSON.stringify(pr1).slice(0, 160));
      const chat = seen.slice(before).find((x) => x.path === "/v1/chat");
      assert(chat?.body?.hop_count === 2, "hop_count 透传递增(1→2): " + JSON.stringify(chat?.body));
      const before2 = seen.length;
      const pr2 = await c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "h2" }], hop_count: 2 });
      assert(pr2.result?.stopReason === "refusal", "hop 超限必须 refusal: " + JSON.stringify(pr2).slice(0, 160));
      assert(!seen.slice(before2).some((x) => x.path === "/v1/chat"), "超限仍打到 daemon");
      const before3 = seen.length;
      const pr3 = await c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "h3" }], hop_count: -1 });
      assert(pr3.result?.stopReason === "refusal", "非法 hop 同样 fail-closed: " + JSON.stringify(pr3).slice(0, 160));
      assert(!seen.slice(before3).some((x) => x.path === "/v1/chat"), "非法 hop 仍打到 daemon");
      void c.close();
    }

    // ---- token 两源契约:COSPI_TOKEN 缺失回落 <COSPI_HOME>/daemon.secret(§49) ----
    {
      const home = mkdtempSync(join(tmpdir(), "acp-home-"));
      writeFileSync(join(home, "daemon.secret"), "home-secret-VALUE-123456");
      const c = makeClient({ COSPI_TOKEN: "", COSPI_HOME: home });
      await c.rpc("initialize", initParams);
      const sid = (await c.rpc("session/new", {})).result.sessionId;
      const before = seen.length;
      const pr = await c.rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "auth" }] });
      assert(pr.result?.stopReason === "end_turn", "daemon.secret 凭据 prompt: " + JSON.stringify(pr).slice(0, 160));
      const chat = seen.slice(before).find((x) => x.path === "/v1/chat");
      assert(chat?.auth === "Bearer home-secret-VALUE-123456", "token 回落 daemon.secret 未生效: " + JSON.stringify({ auth: chat?.auth }));
      void c.close();
    }

    // ---- 收尾总检:所有子进程 stdout 零杂音(每行都是合法 JSON-RPC 2.0) ----
    for (const c of clients) {
      await Promise.race([c.exited, sleep(2000)]);
      c.child.kill();
      assert(c.raw.length === c.msgs.length, "stdout 出现非 JSON 行(零杂音破坏): " + JSON.stringify(c.raw.filter((l) => !c.msgs.some((m) => JSON.stringify(m) === l))).slice(0, 160));
      for (const m of c.msgs) assert(m.jsonrpc === "2.0", "stdout 非 JSON-RPC 2.0 消息: " + JSON.stringify(m).slice(0, 120));
    }
    daemon.close();
    console.log("ACP-OK groups=5 clients=" + clients.length + " chats=" + seen.filter((x) => x.path === "/v1/chat").length + " cancels=" + cancelCalls.length);
    process.exit(0);
  } catch (e) {
    fail(e instanceof Error ? e.stack ?? e.message : String(e));
  }
});

setTimeout(() => fail("TIMEOUT"), 90000);
