// Router 侧对等隔离验收(§33.5/§33.6):task_status 主体过滤 / (person, session) 会话键 /
// wiki.tree(person) 盘点 / MCP 门面 person 显式随行。两 person(alice/bob)对撞泄漏面;
// 门面段走 mock daemon(故意不收窄,验门面侧过滤兜底)。CI 常跑。
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { Router } from "../packages/router/src/router.ts";
import { createRouterTools } from "../packages/router/src/tools.ts";

const ROOT = join(import.meta.dirname, "..");
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const textResp = (content) => ({
  id: "c", object: "chat.completion", created: 0, model: "iso",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const state = mkdtempSync(join(tmpdir(), "iso-"));
const engine = new Engine(state);

// ---- 1) task_status 主体过滤:他人票脱敏、本人/public 可见 ----
const tAlice = engine.submit({ text: "alice 的活", user: "alice", person: "alice" });
const tBob = engine.submit({ text: "bob 的私活", user: "bob", person: "bob" });
const tPub = engine.submit({ text: "公开的活", user: "bob", person: "bob", public: true });

const toolsA = createRouterTools(engine, "alice", "cli", [], undefined, "alice");
const bobView = await toolsA.task_status.execute({ ticket_id: tBob.ticketId });
const missView = await toolsA.task_status.execute({ ticket_id: "tkt_missing" });
ok(
  bobView.error === `no ticket ${tBob.ticketId}` && missView.error === "no ticket tkt_missing",
  "task_status 他人票=脱敏,与不存在同形(负向核心)",
);
const ownView = await toolsA.task_status.execute({ ticket_id: tAlice.ticketId });
ok(ownView.ticket?.id === tAlice.ticketId && ownView.report === null && Array.isArray(ownView.timeline), "task_status 本人票全量(timeline/usage/report)");
const pubView = await toolsA.task_status.execute({ ticket_id: tPub.ticketId });
ok(pubView.ticket?.id === tPub.ticketId, "task_status public 票全员可见");
const idsOf = (r) => (r.tickets ?? []).map((t) => t.id);
const idsA = idsOf(await toolsA.task_status.execute({}));
ok(idsA.includes(tAlice.ticketId) && idsA.includes(tPub.ticketId) && !idsA.includes(tBob.ticketId), "task_status 列表=本人+public,无他人私票");
const idsB = idsOf(await createRouterTools(engine, "bob", "cli", [], undefined, "bob").task_status.execute({}));
ok(idsB.includes(tBob.ticketId) && idsB.includes(tPub.ticketId) && !idsB.includes(tAlice.ticketId), "task_status 列表对 bob 对称");
const idsAnon = idsOf(await createRouterTools(engine, "u", "c", [], undefined, undefined).task_status.execute({}));
ok(idsAnon.join() === tPub.ticketId, "未认领主体只见 public(降权)");

// ---- 2) (person, session) 会话键:同名 default 会话按人分命名空间 ----
const captured = [];
const gw = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    captured.push(JSON.parse(b));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(textResp("好的")));
  });
});
await new Promise((r) => gw.listen(0, "127.0.0.1", r));
const router = new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${gw.address().port}/v1`, alias: "iso" });
await router.chat({ session: "default", user: "alice", channel: "cli", person: "alice" }, "ALICE-SECRET-MSG");
await router.chat({ session: "default", user: "bob", channel: "cli", person: "bob" }, "bob 来问");
ok(!JSON.stringify(captured[1].messages).includes("ALICE-SECRET-MSG"), "同名 default 会话:他人历史不进 prompt(负向核心)");
await router.chat({ session: "default", user: "alice", channel: "cli", person: "alice" }, "再问一句");
ok(JSON.stringify(captured[2].messages).includes("ALICE-SECRET-MSG"), "本人历史按命名空间延续");
ok(router.history("alice", "default").length === 4 && router.history("bob", "default").length === 2, "history 按 (person, session) 取数互不可见");
await router.chat({ session: "default", user: "x", channel: "cli" }, "LEGACY-MSG-1");
await router.chat({ session: "default", user: "x", channel: "cli" }, "LEGACY-MSG-2");
const legacyPrompt = JSON.stringify(captured[4].messages);
ok(legacyPrompt.includes("LEGACY-MSG-1") && !legacyPrompt.includes("ALICE-SECRET-MSG"), "未认领主体共享 legacy 命名空间,只见 legacy 自己的历史");

// ---- 3) wiki.tree(person) 盘点:私有页不进他人盘点,shared/public 可见 ----
mkdirSync(join(state, "wiki", "demo"), { recursive: true });
mkdirSync(join(state, "wiki", "secretrepo"), { recursive: true });
writeFileSync(join(state, "wiki", "demo", "pub.md"), "# pub\npublic page body\n");
writeFileSync(join(state, "wiki", "demo", "alice.md"), "# a\nalice private page\n");
writeFileSync(join(state, "wiki", "demo", "bob.md"), "# b\nbob private page\n");
writeFileSync(join(state, "wiki", "demo", "shared.md"), "# s\nshared page for both\n");
writeFileSync(join(state, "wiki", "secretrepo", "s.md"), "# secret\nonly alice\n");
engine.wiki.setAcl("demo", "alice.md", ["alice"]);
engine.wiki.setAcl("demo", "bob.md", ["bob"]);
engine.wiki.setAcl("demo", "shared.md", ["alice", "bob"]);
engine.wiki.setAcl("secretrepo", "s.md", ["alice"]);
const paths = (t) => t.flatMap((r) => r.pages.map((p) => `${r.repo}/${p.path}`)).sort();
ok(paths(engine.wiki.tree({ person: "alice" })).join() === "demo/alice.md,demo/pub.md,demo/shared.md,secretrepo/s.md", "tree(alice)=本人+shared+public,无他人私页");
ok(paths(engine.wiki.tree({ person: "bob" })).join() === "demo/bob.md,demo/pub.md,demo/shared.md", "tree(bob) 对称");
ok(paths(engine.wiki.tree()).join() === "demo/pub.md", "tree() 未认领只见 public(与 search 同谓词)");
ok(paths(engine.wiki.tree({ all: true })).length === 5, "tree(all) 管理旁路见全部");

// Router 盘点注入也按主体收窄:他人私有仓库整仓不进 prompt
await router.chat({ session: "inv", user: "alice", channel: "cli", person: "alice" }, "有哪些托管项目?");
const invAlice = JSON.stringify(captured.at(-1).messages[0]);
await router.chat({ session: "inv", user: "bob", channel: "cli", person: "bob" }, "有哪些托管项目?");
const invBob = JSON.stringify(captured.at(-1).messages[0]);
ok(invAlice.includes("secretrepo (1 pages)") && invAlice.includes("demo (3 pages)"), "盘点(alice):本人私有仓库在场");
ok(!invBob.includes("secretrepo") && invBob.includes("demo (3 pages)"), "盘点(bob):他人私有仓库整仓不泄(负向)");
gw.close();

// ---- 4) MCP 门面:person 显式随行 + 门面侧主体过滤(mock daemon 故意不收窄) ----
const seen = [];
const daemon = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    seen.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), body: body ? JSON.parse(body) : null });
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/v1/admin/submit") {
      res.end(JSON.stringify({ ok: true, ticketId: "tkt_new" }));
    } else if (url.pathname === "/v1/admin/tickets") {
      // 泄漏面模拟:daemon 未按 person 收窄,全量返回——门面必须自己滤
      res.end(JSON.stringify({ tickets: [{ id: tAlice.ticketId, person: "alice", visibility: "owner" }, { id: tBob.ticketId, person: "bob", visibility: "owner" }] }));
    } else if (url.pathname === "/v1/admin/ticket") {
      const id = url.searchParams.get("id");
      res.end(JSON.stringify({ ticket: id === tBob.ticketId ? { id, person: "bob", visibility: "owner" } : { id, person: "alice", visibility: "owner" } }));
    } else if (url.pathname === "/v1/usage") {
      res.end(JSON.stringify({ rows: [{ user: "alice", calls: 1, cost: 0.1 }, { user: "bob", calls: 9, cost: 9 }] }));
    } else if (url.pathname === "/v1/wiki/search") {
      res.end(JSON.stringify({ hits: [] }));
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no route " + url.pathname }));
    }
  });
});
await new Promise((r) => daemon.listen(0, "127.0.0.1", r));
const child = spawn(process.execPath, ["packages/mcp/src/main.ts"], {
  cwd: ROOT,
  env: { ...process.env, COSPI_URL: `http://127.0.0.1:${daemon.address().port}/v1`, COSPI_MCP_PERSON: "alice", COSPI_TOKEN: "iso-tok" },
  stdio: ["pipe", "pipe", "inherit"],
});
const pending = new Map();
let buf = "";
child.stdout.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});
let seq = 0;
const rpc = (method, params, notify = false) => {
  const id = ++seq;
  const payload = { jsonrpc: "2.0", method, params };
  if (notify) delete payload.id;
  else payload.id = id;
  child.stdin.write(JSON.stringify(payload) + "\n");
  if (notify) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("rpc timeout " + method)), 8000);
    pending.set(id, (m) => {
      clearTimeout(t);
      resolve(m);
    });
  });
};
const textOf = (res) => res.result.content.map((c) => c.text).join("");

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "iso", version: "0" } });
await rpc("notifications/initialized", {}, true);

await rpc("tools/call", { name: "submit_task", arguments: { text: "办件事" } });
const subBody = seen.filter((r) => r.path === "/v1/admin/submit").pop().body;
ok(subBody.person === "alice" && subBody.user === "alice", "submit 显式带 person,归因标签默认落 person");
const d = await rpc("tools/call", { name: "task_status", arguments: { ticket_id: tAlice.ticketId } });
ok(!d.result.isError && textOf(d).includes(tAlice.ticketId), "门面 task_status 本人票可见");
const x = await rpc("tools/call", { name: "task_status", arguments: { ticket_id: tBob.ticketId } });
ok(x.result.isError && textOf(x).includes("no such ticket") && !textOf(x).includes(tBob.ticketId), "门面 task_status 他人票=404 脱敏(负向核心)");
const ls = await rpc("tools/call", { name: "task_status", arguments: {} });
ok(textOf(ls).includes(tAlice.ticketId) && !textOf(ls).includes(tBob.ticketId), "门面 task_status 列表滤掉他人票");
const u = await rpc("tools/call", { name: "usage_query", arguments: {} });
ok(textOf(u).includes('"user": "alice"') && !textOf(u).includes('"user": "bob"'), "门面 usage_query 只剩本人行");
await rpc("tools/call", { name: "wiki_search", arguments: { query: "登录" } });
ok(seen.filter((r) => r.path === "/v1/wiki/search").pop().query.person === "alice", "wiki_search 显式带 person");
ok(seen.every((r) => (r.body ? r.body.person === "alice" : r.query.person === "alice")), "每笔请求都显式带 person(§33.5)");

child.stdin.end();
child.kill();
daemon.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nisolation-test: all green");
