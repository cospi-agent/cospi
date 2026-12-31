// M15 隔离面验收:wiki ACL 检索期过滤 / 群聊票输出侧摘要 / 面板与 HTTP 路由按 principal 收窄(§33.5/§33.6)。
// 活体段=真 daemon+具名 chat 票,负向用例逐条对撞泄漏面清单。CI 常跑。
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";
import { buildState } from "../packages/webview/src/state.ts";
import { buildManifest } from "../packages/cli/src/manifest.ts";

const ROOT = join(import.meta.dirname, "..");
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = mkdtempSync(join(tmpdir(), "acl-"));
const engine = new Engine(state);

// ---- 1) wiki ACL:一份索引,谓词在宿主 ----
mkdirSync(join(state, "wiki", "demo"), { recursive: true });
writeFileSync(join(state, "wiki", "demo", "pub.md"), "# pub\nzeta public page body\n");
writeFileSync(join(state, "wiki", "demo", "priv.md"), "# priv\nzeta private page body\n");
engine.wiki.setAcl("demo", "priv.md", ["alice"]);
ok(engine.wiki.search("zeta", {}).map((h) => h.path).join() === "pub.md", "匿名只见 public");
ok(engine.wiki.search("zeta", { person: "bob" }).length === 1, "bob 查不到 alice 私有页(负向核心)");
ok(engine.wiki.search("zeta", { person: "alice" }).length === 2, "alice 见全部");
ok(engine.wiki.search("zeta", { all: true }).length === 2, "admin all 旁路");
ok(engine.wiki.search("zeta", { all: true }).every((h) => h.source === "local"), "hit 带 source 标注");
ok(engine.wiki.tree({ person: "bob" })[0].pages.length === 1 && engine.wiki.tree({ all: true })[0].pages.length === 2, "tree 同步过滤(私有页名不泄)");
ok(engine.wiki.viewable("demo", "priv.md", "alice") && !engine.wiki.viewable("demo", "priv.md", "bob"), "viewable 取页前鉴权");
engine.wiki.setAcl("demo", "priv.md", "public");
ok(engine.wiki.search("zeta", {}).length === 2, "改回 public 全员可见");
engine.wiki.setAcl("demo", "priv.md", ["alice"]);

// ---- 2) 输出侧隔离:群票非 public 只发一句摘要 ----
const sent = [];
const mgr = new ChannelManager({ baseUrl: "http://127.0.0.1:1", db: engine.db });
mgr.register({
  name: "qqbot",
  send: async (target, text) => sent.push({ target, text }),
  resolveTarget: (t) => ({ kind: t.startsWith("group:") ? "group" : "dm", id: t.slice(6) }),
});
const mk = (channel, pub) => {
  const r = engine.submit({ text: "排障产物", trigger: "@local/qqbot/alice", replyTo: channel, public: pub });
  engine.db.$client.prepare("UPDATE ticket SET report='TOP-SECRET-REPORT', stage='ready' WHERE id=?").run(r.ticketId);
  return engine.getTicket(r.ticketId);
};
await mgr.notify(mk("qqbot:group:g1", false));
ok(sent.length === 1 && !sent[0].text.includes("TOP-SECRET-REPORT") && sent[0].text.includes("完整报告见面板"), "群票(owner 可见域)群内只发状态摘要");
await mgr.notify(mk("qqbot:group:g2", true));
ok(sent[1].text.includes("TOP-SECRET-REPORT"), "显式 public 群票发全文");
await mgr.notify(mk("qqbot:c2c:u9", false));
ok(sent[2].text.includes("TOP-SECRET-REPORT"), "私聊票全文照发");

// ---- 3) buildState scope:chat 主体只见本人 ----
const tBob = engine.submit({ text: "bob 的活", trigger: "@local/cli/bob", consumer: "bob" });
const tAl = engine.submit({ text: "alice 的活", trigger: "@local/cli/carol", consumer: "alice" });
engine.recordLedger({ gw_request_id: "r1", ts: new Date().toISOString(), trigger: "@local/chat/alice", identity: "alice", consumer: "alice", purpose: "chat", ticket: null, assignment: null, provider: "p", model_id: "m", model_class: "s", tokens_in: 100, tokens_out: 10, cache_read: 0, reasoning: 0, transport: "remote", status: "ok", latency_ms: 1, http_status: 200, cost: 0.5 });
const bobS = buildState(engine, undefined, [{ user: "alice", used: 0.5, hard: null, soft: null }], { user: "bob", full: false });
ok(bobS.tickets.map((t) => t.id).join() === tBob.ticketId, "chat scope 票列表=仅本人(consumer 命中)");
ok(bobS.usageSummary.every((g) => g.identity === "bob") && bobS.budgets.length === 0 && bobS.triggers.length === 0, "跨 user 聚合(用量/水位/trigger)对 chat 关闭");
ok(bobS.recentEvents.every((e) => String(e.subject).startsWith("ticket:") === false || String(e.subject) === `ticket:${tBob.ticketId}`), "域事件流只含本人票");
ok(buildState(engine, tAl.ticketId, [], { user: "bob", full: false }).detail === undefined, "chat 拉他人票详情=不存在");
const admS = buildState(engine, tAl.ticketId, [], { user: "local", full: true });
ok(admS.tickets.length > bobS.tickets.length && admS.detail !== undefined, "admin/legacy 全量照旧");

// ---- 4) 活体:真 daemon 上 chat 票对 wiki/审计/事件流全负向 ----
const gw = JSON.parse(readFileSync(join(ROOT, "docs", "gw.example.json"), "utf8"));
const home = mkdtempSync(join(tmpdir(), "acl-live-"));
// issue#52/#53 语义:daemon 启动=已创建仓库的形态(cospi.json;缺 manifest 报错即预期 fail-closed)——活体夹具建最小 manifest。
writeFileSync(join(home, "cospi.json"), JSON.stringify(buildManifest("runtime"), null, 2) + "\n");
mkdirSync(join(home, "wiki", "demo"), { recursive: true });
writeFileSync(join(home, "wiki", "demo", "pub.md"), "# pub\nzeta public page body\n");
writeFileSync(join(home, "wiki", "demo", "priv.md"), "# priv\nzeta private page body\n");
gw.port = await new Promise((r) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
writeFileSync(join(home, "gw.json"), JSON.stringify(gw));
writeFileSync(join(home, "principals.json"), JSON.stringify({ "chat-tok": { user: "bob", scope: "chat" } }));
const boot = new Engine(home);
boot.wiki.setAcl("demo", "priv.md", ["alice"]);
const tAl2 = boot.submit({ text: "alice 活体票", trigger: "@local/cli/alice", consumer: "alice" });
boot.db.$client.close();
const proc = spawn(process.execPath, ["packages/cli/src/main.ts", "start"], { cwd: ROOT, env: { ...process.env, COSPI_HOME: home, COSPI_TOKEN: "root-tok" }, stdio: "ignore" });
const BASE = `http://127.0.0.1:${gw.port}`;
const hdr = (t) => ({ authorization: `Bearer ${t}`, "content-type": "application/json" });
let up = false;
for (let i = 0; i < 60 && !up; i++) { await sleep(500); up = await fetch(`${BASE}/admin/health`).then((r) => r.ok).catch(() => false); }
if (!up) { console.error("daemon 未起"); proc.kill(); process.exit(1); }
const j = async (p, t) => { const r = await fetch(BASE + p, { headers: hdr(t) }); return { s: r.status, b: await r.json().catch(() => null) }; };
ok((await j("/v1/wiki/search?q=zeta", "chat-tok")).b.hits.length === 1, "活体 wiki search:chat 票 1 hit");
ok((await j("/v1/wiki/search?q=zeta", "root-tok")).b.hits.length === 2, "活体 legacy 2 hits");
ok((await j("/v1/wiki/page?repo=demo&path=priv.md", "chat-tok")).s === 403, "活体私有页正文 403(fail-closed)");
ok((await j("/v1/admin/ticket?id=" + tAl2.ticketId, "chat-tok")).s === 404, "活体他人票详情=404");
const sub = await fetch(`${BASE}/v1/admin/submit`, { method: "POST", headers: hdr("chat-tok"), body: JSON.stringify({ text: "bob 活体票", consumer: "bob" }) });
const tBob2 = (await sub.json()).ticketId;
const st = await j("/panel/state", "chat-tok");
ok(st.b.tickets.map((t) => t.id).join() === tBob2, "活体 panel state:chat 票只见自己");
ok((await j(`/panel/audit?ticket=${tAl2.ticketId}`, "chat-tok")).s === 403, "活体审计包他人票 403");
ok((await j(`/panel/audit?ticket=${tBob2}`, "chat-tok")).s === 200, "本人票审计包放行");
ok((await j("/panel/events", "chat-tok")).s === 403, "实时事件流要求 panel scope");
proc.kill();

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
rmSync(home, { recursive: true, force: true });
if (fails) { console.log(`\n${fails} FAILURES`); process.exit(1); }
console.log("\nacl-test: all green");
