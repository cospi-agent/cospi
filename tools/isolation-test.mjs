// Router 侧对等隔离验收(§33.5/§33.6):task_status 主体过滤 / (person, session) 会话键 /
// wiki.tree(person) 盘点 / MCP 工具面(HTTP /v1/mcp,issue#151 单面)主体过滤。两 person(alice/bob)对撞泄漏面;
// 工具面段打真 Engine+createGwServer+真鉴权闸(负向核心:他人票 404 同形、列表滤掉他人票)。CI 常跑。
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { Router } from "../packages/router/src/router.ts";
import { createRouterTools } from "../packages/router/src/tools.ts";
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
const tAlice = engine.submit({ text: "alice 的活", trigger: "@local/cli/alice", consumer: "alice" });
const tBob = engine.submit({ text: "bob 的私活", trigger: "@local/cli/bob", consumer: "bob" });
const tPub = engine.submit({ text: "公开的活", trigger: "@local/cli/bob", consumer: "bob", public: true });

const toolsA = createRouterTools(engine, "alice", "cli", [], "alice");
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
const idsB = idsOf(await createRouterTools(engine, "bob", "cli", [], "bob").task_status.execute({}));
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
ok(legacyPrompt.includes("LEGACY-MSG-1") && !legacyPrompt.includes("ALICE-SECRET-MSG"), "同一未认领 user 共享 legacy:<user> 命名空间,只见自己的历史");
// issue#155 洞②:同组两个未认领的人(不同发送方)分桶——guestA 的历史不得出现在 guestB 的请求里(负向核心)
await router.chat({ session: "default", user: "guestA", channel: "qq:g1" }, "GUEST-A-SECRET");
await router.chat({ session: "default", user: "guestB", channel: "qq:g1" }, "GUEST-B-ASK");
const guestBPrompt = JSON.stringify(captured.at(-1).messages);
ok(!guestBPrompt.includes("GUEST-A-SECRET"), "同组未认领 guest 桶隔离:guestA 历史不进 guestB 的 prompt(负向核心)");
await router.chat({ session: "default", user: "guestA", channel: "qq:g1" }, "guestA 再问");
ok(JSON.stringify(captured.at(-1).messages).includes("GUEST-A-SECRET"), "guestA 本人历史在自己的 legacy:<user> 桶延续");
ok(router.history(undefined, "default", "guestA").length === 4 && router.history(undefined, "default", "guestB").length === 2, "未认领按发送方分桶互不可见(history 取数)");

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

// ---- 4) MCP 工具面(HTTP /v1/mcp,issue#151 单面):主体过滤负向核心(他人票=404 同形;匿名 401) ----
{
  const { createGwServer, makeAuthGate } = await import("../packages/modelgw/src/index.ts");
  const { adminRouter } = await import("../packages/cli/src/routes.ts");
  const web = createGwServer({
    config: { aliases: {} },
    reload: () => ({ aliases: {} }),
    recordLedger: () => {},
    auth: makeAuthGate(() => [], () => ({
      "alice-tok": { user: "alice", scope: "chat" },
      "bob-tok": { user: "bob", scope: "chat" },
      "admin-tok": { user: "root", scope: "admin" },
    })),
    admin: (req, res, url) => adminRouter(engine, undefined, req, res, url),
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const wbase = `http://127.0.0.1:${web.address().port}`;
  let seq = 0;
  const mcpCall = async (token, name, args) => {
    const r = await fetch(`${wbase}/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args ?? {} } }),
    });
    const body = await r.json().catch(() => null);
    return { status: r.status, isError: body?.result?.isError === true, text: (body?.result?.content ?? []).map((c) => c.text).join("") };
  };
  // 工具面按票面主体收窄:他人票与不存在同形 404(负向核心);本人票可见;列表滤掉他人票;匿名 401。
  const own = await mcpCall("alice-tok", "ticket_query", { ticket_id: tAlice.ticketId });
  ok(!own.isError && own.text.includes(tAlice.ticketId), "工具面 ticket_query 本人票可见");
  const other = await mcpCall("alice-tok", "ticket_query", { ticket_id: tBob.ticketId });
  const missing = await mcpCall("alice-tok", "ticket_query", { ticket_id: "tkt_missing" });
  ok(other.isError && other.text.includes("no such ticket") && !other.text.includes(tBob.ticketId) && other.text === missing.text, "工具面 ticket_query 他人票=404 同形脱敏(负向核心)");
  const ls = await mcpCall("alice-tok", "ticket_query", {});
  const ids = (JSON.parse(ls.text).tickets ?? []).map((t) => t.id);
  ok(ids.includes(tAlice.ticketId) && !ids.includes(tBob.ticketId), "工具面 ticket_query 列表只含本人票(滤掉他人私票)");
  const asAdmin = await mcpCall("admin-tok", "ticket_query", {});
  const adminIds = (JSON.parse(asAdmin.text).tickets ?? []).map((t) => t.id);
  ok(adminIds.includes(tBob.ticketId), "工具面 admin ticket_query 全量(对照组)");
  const anon = await mcpCall("", "ticket_query", {});
  ok(anon.status === 401, "工具面匿名 401(无票整面拒)");
  web.close();
}
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nisolation-test: all green");
