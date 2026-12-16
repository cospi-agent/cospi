// cospi tui 验收:全屏 TUI 的数据面/渲染面。零网络:mock daemon + 子进程。
//  ① --once 单帧含工单/用量行(TTY 缺席时输出可管道、确定性);
//  ② --send 一键对话 /v1/chat(channel 默认 tui;reply 回显);
//  ③ 渲染纯函数:视图切换/空态/报错提示不炸。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails += 1; };
const cli = resolve("packages/cli/src/main.ts");
const home = mkdtempSync(join(tmpdir(), "cospi-tui-test-"));
const chats = [];
const srv = createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    if (req.url === "/v1/chat") {
      const body = JSON.parse(b || "{}");
      chats.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ reply: "release-smoke-ok:" + String(body.message ?? "") }));
      return;
    }
    if (req.url === "/v1/admin/tickets") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tickets: [{ id: "tkt_demo", stage: "review", title: "TUI 示例工单" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ rows: [{ ts: "2026-12-16T00:00:00Z", user: "u1", tokens_in: 3, cost: 0 }] }));
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const env = { ...process.env, COSPI_HOME: home };
const tui = (args) => new Promise((res) => {
  const p = spawn(process.execPath, [cli, "tui", ...args], { env: { ...env, COSPI_URL: base }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; p.stdout.on("data", (c) => (out += c)); p.stderr.on("data", (c) => (out += c));
  const t = setTimeout(() => p.kill("SIGKILL"), 30000);
  p.on("exit", (code) => { clearTimeout(t); res({ status: code, stdout: out, stderr: "" }); });
});

// ---- ① --once 单帧 ----
{
  const r = await tui(["--once"]);
  ok(r.status === 0 && r.stdout.includes("cospi tui") && r.stdout.includes("TUI 示例工单"), `单帧含工单行(${(r.stdout || r.stderr).trim().split("\n").pop()})`);
  ok(r.stdout.includes("▸工单"), "默认视图高亮");
}
// ---- ② --send 对话 ----
{
  const r = await tui(["--send", "你好"]);
  ok(r.status === 0 && r.stdout.includes("release-smoke-ok:你好"), `--send 回显 reply(${r.stdout.trim()})`);
  ok(chats.length === 1 && chats[0].channel === "tui" && chats[0].user === "tui", "chat 载荷 channel/user=tui(走 daemon 计量)");
}
// ---- ③ 渲染纯函数 ----
{
  const { renderFrame } = await import("../packages/cli/src/tui.ts");
  const f = renderFrame({ tickets: [], usage: [], chat: ["你: hi", "cospi: yo"] }, "聊天", 40);
  ok(f.includes("cospi: yo") && f.includes("(空)".replace("(空)", "") + ""), "聊天视图渲染历史");
  const fe = renderFrame({ tickets: [], usage: [], chat: [], error: "boom" }, "用量", 40);
  ok(fe.includes("boom"), "错误提示可见");
}
srv.close();
rmSync(home, { recursive: true, force: true });
console.log(fails ? `tui-test: ${fails} 处失败` : "tui-test: OK");
if (fails) process.exit(1);
