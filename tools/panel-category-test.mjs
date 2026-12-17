// issue#97 面板三视图分类分组验收(自含、确定性、ok() 计分;不跑全仓套,不动 ci.yml):
//  ① 分类词表单一真源:面板消费面 = packages/core/src/categories.ts 同一文件(realpath 对账),
//     packages/webview 零词表自立(无 CATEGORY_IDS 定义),分组器/兜底桶不各立一套;
//  ② 三视图分类分组接线(App.tsx 源扫):已装清单 / 资源(目录+未分配)/ 注册面四表全部分组,
//     兜底桶显示「未分类」,「分类」词条进 terms.json 挂 Term;
//  ③ /v1/admin/plugin 真链:已装清单 category 透传(plugins.json 声明面;缺/词表外原样,归一在展示面);
//  ④ /panel/state 真链:资源目录行带 category(SKILL.md frontmatter / workflow.json / mcp 条目;缺/词表外=兜底);
//  ⑤ /panel/registry 真链:cron/trigger/hook/channel 各带分类归属(=来源插件/资源 category;trigger 按名归属);
//  ⑥ 跨视图一致性:同一插件在已装清单与其注册条目归类无分歧;三视图分类值全 ∈ 同一词表 ∪ 兜底桶;
//     分组键序 = 词表顺序 + 兜底收尾(与 CLI 同一 groupByCategory,同词表同序);
//  ⑦ 兜底 + 分权:缺/词表外 category 一律落 uncategorized(展示归一不改元数据);降权主体 id 可见面不加宽。
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine, setPrincipal, schema, Grants } from "../packages/core/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import * as cats from "../packages/core/src/categories.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const ROOT = new URL("..", import.meta.url).pathname;

// ---------- 源码收集(扫点用) ----------
function collect(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) collect(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

// ---------- 远端调用骨架(mock req/res,principal 经 setPrincipal 注入) ----------
function mockReq(method = "GET") {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  req.destroy = () => {};
  queueMicrotask(() => req.emit("end"));
  return req;
}
function mockRes() {
  const chunks = [];
  const res = {
    chunks,
    statusCode: 0,
    headers: {},
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers ?? {};
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.resolve();
    },
  };
  res.done = new Promise((r) => (res.resolve = r));
  return res;
}
async function panelCall(panel, path, principal) {
  const req = mockReq();
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  const handled = panel(req, res, new URL(path, "http://panel.local"));
  await res.done;
  const raw = Buffer.concat(res.chunks);
  return { handled, status: res.statusCode, text: raw.toString("utf8"), json: () => JSON.parse(raw.toString("utf8")) };
}
async function adminCall(engine, path, principal) {
  const req = mockReq();
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  await adminRouter(engine, undefined, req, res, new URL(path, "http://admin.local"), undefined, undefined);
  await res.done;
  const raw = Buffer.concat(res.chunks);
  return { status: res.statusCode, text: raw.toString("utf8"), json: () => JSON.parse(raw.toString("utf8")) };
}

// ---------- ① 词表单一真源 ----------
console.log("① 分类词表单一真源:面板吃 @cospi/core categories.ts 同一文件,零自立词表");
{
  const coreCats = realpathSync(join(ROOT, "packages/core/src/categories.ts"));
  const uiCatsText = readFileSync(join(ROOT, "packages/webview/ui/src/categories.ts"), "utf8");
  const importPath = uiCatsText.match(/from\s+"([^"]+)"/)?.[1] ?? "";
  ok(importPath.length > 0, `ui categories 模块直取 core categories 源文件(${importPath || "无 import"})`);
  const target = join(ROOT, "packages/webview/ui/src", importPath.endsWith(".ts") ? importPath : `${importPath}.ts`);
  ok(realpathSync(target) === coreCats, "realpath 对账:ui 分组词表与 @cospi/core categories.ts 是同一文件(不另抄一份)");
  const webviewFiles = [...collect(join(ROOT, "packages/webview/src")), ...collect(join(ROOT, "packages/webview/ui/src"))];
  const leak = webviewFiles.filter((f) => /(?:export\s+)?const\s+CATEGORY_IDS\s*=/.test(readFileSync(f, "utf8")));
  ok(leak.length === 0, `packages/webview 零 CATEGORY_IDS 自立(命中:${leak.map((f) => f.split("/").pop()).join(",") || "无"})`);
  const stateText = readFileSync(join(ROOT, "packages/webview/src/state.ts"), "utf8");
  ok(/\bcategoryOf\b/.test(stateText) && stateText.includes('from "@cospi/core"'), "webview/src 聚合面经 @cospi/core 吃 categoryOf 归一(同词表)");
}

// ---------- ② 三视图分组接线(源扫) ----------
console.log("② 三视图分类分组接线:已装清单 / 资源 / 注册面四表 + 兜底显示 + 词条挂载");
{
  const appText = readFileSync(join(ROOT, "packages/webview/ui/src/App.tsx"), "utf8");
  const terms = JSON.parse(readFileSync(join(ROOT, "packages/webview/ui/src/terms.json"), "utf8"));
  ok(/from "@\/categories"/.test(appText) && appText.includes("groupByCategory"), "App.tsx 分组器来自 @/categories(= core categories 同源)");
  ok(/groupedTableRows\(data\?\.installed/.test(appText), "① plugins Tab 已装清单按分类分组");
  ok(/GroupedIdBadges ids=\{summary\.resources\.map/.test(appText), "② 资源 Tab 资源目录按分类分组");
  ok(/GroupedIdBadges ids=\{summary\.unassigned\}/.test(appText), "② 资源 Tab 未分配资源按分类分组");
  for (const kind of ["cron", "triggers", "hooks", "channels"]) {
    ok(new RegExp(`groupedTableRows\\([^\\n]*view\\?\\.${kind}`).test(appText), `③ 注册面 ${kind} 按分类分组`);
  }
  ok(/cat === UNCATEGORIZED \? "未分类" : cat/.test(appText), "未分类兜底桶显示「未分类」");
  const term = terms.find((t) => t.id === "category");
  ok(!!term && term.term === "分类" && Array.isArray(term.where) && term.where.length > 0, "terms.json 挂「分类」词条(id=category)");
  ok(/<Term id="category"/.test(appText), "「分类」词条挂 Term(分组标题挂载)");
  ok(/CategoryHeading/.test(appText) && /groupedTableRows/.test(appText) && /GroupedIdBadges/.test(appText), "三视图共用同一分组渲染器(不各写一套)");
  ok((appText.match(/groupByCategory\(/g) ?? []).length >= 1 && /groupByCategory\(items, category\)/.test(appText), "表格分组器 = core groupByCategory(词表顺序、兜底收尾)");
}

// ---------- 造数:插件声明 + hook + 资源 + 调度 + 触发 ----------
const sandbox = mkdtempSync(join(tmpdir(), "cospi-panel-cat-"));
const stateDir = join(sandbox, "state");
for (const d of ["skills", join("workflows", "w1"), join("workflows", "w2"), "config", join("hooks", "demo"), join("hooks", "plain")]) {
  mkdirSync(join(stateDir, d), { recursive: true });
}
// 已装插件声明:分类齐备(channels/devtools)、缺 category、词表外各一;webhook 同名事件源插件(trigger 归属造数)
writeFileSync(
  join(stateDir, "plugins.json"),
  JSON.stringify([
    { module: "x/alpha.ts", name: "alpha", enabled: true, permissions: ["channel", "events"], category: "channels" },
    { module: "x/beta.ts", name: "beta", enabled: true, permissions: ["channel"], category: "devtools" },
    { module: "x/bare.ts", name: "bare", enabled: true, permissions: ["channel"] },
    { module: "x/weird.ts", name: "weird", enabled: true, permissions: ["events"], category: "zzz" },
    { module: "x/webhook.ts", name: "webhook", enabled: true, permissions: ["submit"], category: "automation" },
  ]),
);
// hook 声明:demo 带 category + schedule;plain 缺 category
writeFileSync(join(stateDir, "hooks", "demo", "HOOK.md"), "---\nname: demo\nevents: stage.changed\nschedule: @every 30s\npermissions: submit\ncategory: automation\n---\n# demo\n");
writeFileSync(join(stateDir, "hooks", "demo", "handler.ts"), "export default {};\n");
writeFileSync(join(stateDir, "hooks", "plain", "HOOK.md"), "---\nname: plain\nevents: ticket.ended\npermissions: submit\n---\n# plain\n");
// 资源声明:skill frontmatter / workflow 两形 / mcp 条目
writeFileSync(join(stateDir, "skills", "deploy.md"), "---\nname: deploy\ncategory: devtools\n---\n# deploy\n");
writeFileSync(join(stateDir, "skills", "notes.md"), "---\nname: notes\n---\n# notes\n");
writeFileSync(join(stateDir, "skills", "bogus.md"), "---\nname: bogus\ncategory: zzz\n---\n# bogus\n");
writeFileSync(join(stateDir, "workflows", "w1", "WORKFLOW.md"), "---\nname: w1\ncategory: automation\n---\n# w1\n");
writeFileSync(join(stateDir, "workflows", "w2", "workflow.json"), JSON.stringify({ name: "w2", category: "productivity" }));
writeFileSync(join(stateDir, "config", "mcp.json"), JSON.stringify({ mcpServers: { github: { command: "mcp-github", category: "knowledge" }, bare: { command: "mcp-bare" } } }));

const engine = openEngine(stateDir);
const panel = mountPanel(engine);
const ADMIN = { user: "root", scope: "admin" };
const ALICE = { user: "alice", scope: "chat" };

// 本地市场夹具(零外网;/v1/admin/plugin GET 走它,顺带对账市场浏览面 category)
const market = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      name: "test market",
      plugins: [
        { name: "alpha", version: "1.0.0", description: "渠道插件", permissions: ["channel"], category: "channels" },
        { name: "beta", version: "1.0.0", description: "开发工具", permissions: ["channel"], category: "devtools" },
        { name: "onlymarket", version: "1.0.0", description: "未装", permissions: ["submit"], category: "productivity" },
      ],
    }),
  );
});
await new Promise((r) => market.listen(0, "127.0.0.1", r));
writeFileSync(join(stateDir, "sources.json"), JSON.stringify({ default: "official", sources: [{ name: "official", url: `http://127.0.0.1:${market.address().port}/marketplace.json`, official: true }] }));

// 调度持久面(与 PluginHost 同款 DDL)+ 触发队列造数
engine.db.$client.exec("CREATE TABLE IF NOT EXISTS plugin_cron(name TEXT PRIMARY KEY, next_ts TEXT NOT NULL)");
engine.db.insert(schema.extCron).values({ name: "alpha#every-60-0", next_ts: "2030-01-01T00:00:00.000Z" }).run();
engine.db.insert(schema.extCron).values({ name: "demo", next_ts: "2030-01-01T00:00:00.000Z" }).run();
engine.db.insert(schema.extCron).values({ name: "plain", next_ts: "2030-01-01T00:00:00.000Z" }).run();
engine.db.insert(schema.extCron).values({ name: "ghost#every-5-0", next_ts: "2030-01-01T00:00:00.000Z" }).run();
engine.addTrigger({ source: "webhook", kind: "cat.check", text: "注册面分类造数" });
engine.addTrigger({ source: "manual", kind: "cat.check", text: "对不上声明面的触发来源" });
// 一条 grant 让 skill:deploy 成为「已分配」(降权口径断言用:非 full 不得新见已分配 id)
new Grants(engine.db).grant("user:alice", "skill:deploy", "read");

// ---------- ③ /v1/admin/plugin 真链 ----------
console.log("③ /v1/admin/plugin:已装清单 category 声明透传(缺/词表外原样,归一在展示面)");
const a1 = await adminCall(engine, "/v1/admin/plugin", ADMIN);
ok(a1.status === 200, "admin/plugin GET 200");
const pj = a1.json();
const installed = new Map((pj.installed ?? []).map((p) => [p.name, p]));
ok(installed.get("alpha")?.category === "channels", "已装清单 category 声明透传(alpha=channels)");
ok(installed.get("beta")?.category === "devtools", "已装清单 category 透传(beta=devtools)");
ok(installed.get("bare")?.category === undefined, "缺 category 原样透传(展示兜底不改元数据)");
ok(installed.get("weird")?.category === "zzz", "词表外 category 原样透传(归一交给 categoryOf)");
const marketRows = new Map((pj.market ?? []).map((m) => [m.name, m]));
ok(marketRows.get("alpha")?.category === "channels", "市场浏览面 category 透传(alpha)");
ok(cats.categoryOf(marketRows.get("alpha")?.category) === cats.categoryOf(installed.get("alpha")?.category), "市场浏览=已装清单归类无分歧(alpha)");

// ---------- ④ /panel/state 真链:资源目录带分类 ----------
console.log("④ /panel/state:资源目录行带 category(声明面 frontmatter/json;缺/词表外=兜底)");
const s1 = await panelCall(panel, "/panel/state", ADMIN);
ok(s1.status === 200, "panel/state admin 200");
const st = s1.json();
const resById = new Map(st.resources.resources.map((r) => [r.id, r]));
ok(resById.get("skill:deploy")?.category === "devtools", "SKILL.md frontmatter category → devtools");
ok(resById.get("skill:notes")?.category === "uncategorized", "缺 category 技能 → 未分类兜底");
ok(resById.get("skill:bogus")?.category === "uncategorized", "词表外 category 技能 → 未分类兜底");
ok(resById.get("workflow:w1")?.category === "automation", "WORKFLOW.md frontmatter → automation");
ok(resById.get("workflow:w2")?.category === "productivity", "workflow.json category → productivity");
ok(resById.get("mcp:github")?.category === "knowledge", "mcp 条目 category → knowledge");
ok(resById.get("mcp:bare")?.category === "uncategorized", "mcp 缺 category → 未分类兜底");
ok(st.resources.resources.length === st.resources.total, "目录行与 catalog 总数一致");

// ---------- ⑤ /panel/registry 真链:四类各归分类 ----------
console.log("⑤ /panel/registry:cron/trigger/hook/channel 分类归属 = 来源插件/资源 category");
const r1 = await panelCall(panel, "/panel/registry", ADMIN);
ok(r1.status === 200, "registry admin 200");
const rj = r1.json();
const cron = new Map(rj.cron.map((c) => [c.name, c]));
ok(cron.get("alpha#every-60-0")?.category === "channels", "cron(api.every)归类 = 来源插件 category");
ok(cron.get("demo")?.category === "automation", "cron(hook schedule)归类 = HOOK.md category");
ok(cron.get("plain")?.category === "uncategorized", "hook 缺 category → 兜底");
ok(cron.get("ghost#every-5-0")?.category === "uncategorized", "未声明插件的调度不硬猜 → 兜底");
const hooks = new Map(rj.hooks.map((h) => [`${h.source}:${h.name}`, h]));
ok(hooks.get("plugin:alpha")?.category === "channels", "plugin onEvent 归类 = 插件 category");
ok(hooks.get("plugin:weird")?.category === "uncategorized", "词表外插件 category → 兜底");
ok(hooks.get("hook:demo")?.category === "automation", "hook 归类 = HOOK.md category");
ok(hooks.get("hook:plain")?.category === "uncategorized", "hook 缺 category → 兜底");
const chans = new Map(rj.channels.map((c) => [c.name, c]));
ok(chans.get("alpha")?.category === "channels", "channel 归类 = 来源插件 category(alpha)");
ok(chans.get("beta")?.category === "devtools", "channel 归类 = 来源插件 category(beta)");
ok(chans.get("bare")?.category === "uncategorized", "channel 缺 category → 兜底");
ok(rj.triggers.find((t) => t.source === "webhook")?.category === "automation", "trigger 按来源名归属插件 category(webhook 插件)");
ok(rj.triggers.find((t) => t.source === "manual")?.category === "uncategorized", "trigger 对不上声明面 → 兜底(不硬猜)");

// ---------- ⑥ 跨视图一致性:同一分类三视图归类无分歧 ----------
console.log("⑥ 跨视图一致性:已装清单/资源/注册面同词表同归类,分组键序同序");
{
  // 已装清单 vs 注册面:同一插件名的每条注册项归类都与清单一致(显示归一后)
  const regCats = new Map();
  const add = (name, cat) => {
    if (!regCats.has(name)) regCats.set(name, new Set());
    regCats.get(name).add(cat);
  };
  for (const c of rj.cron) if (c.plugin) add(c.plugin, c.category);
  for (const h of rj.hooks) if (h.source === "plugin") add(h.name, h.category);
  for (const c of rj.channels) add(c.name, c.category);
  for (const t of rj.triggers) if (installed.has(t.source)) add(t.source, t.category);
  ok(regCats.size >= 4, `注册面按来源归出 ${regCats.size} 个插件的条目`);
  for (const [name, set] of regCats) {
    const want = cats.categoryOf(installed.get(name)?.category);
    ok(set.size === 1 && set.has(want), `已装清单=注册面归类无分歧:${name} → ${[...set].join("|")}(清单 ${want})`);
  }
  // 同一分类值三视图共用词表:全部 ∈ CATEGORY_IDS ∪ {uncategorized}
  const vocab = new Set([...cats.CATEGORY_IDS, cats.UNCATEGORIZED]);
  const allCats = [
    ...[...installed.values()].map((p) => cats.categoryOf(p.category)),
    ...st.resources.resources.map((r) => r.category),
    ...rj.cron.map((c) => c.category),
    ...rj.triggers.map((t) => t.category),
    ...rj.hooks.map((h) => h.category),
    ...rj.channels.map((c) => c.category),
  ];
  ok(allCats.length > 0 && allCats.every((c) => vocab.has(c)), "三视图分类值全部 ∈ 同一词表 ∪ 兜底桶(与 CLI 同词表)");
  // 分组键序 = 词表顺序 + 兜底收尾(与 CLI 同一 groupByCategory;三视图同序)
  for (const [label, rows] of [
    ["资源", st.resources.resources],
    ["cron", rj.cron],
    ["trigger", rj.triggers],
    ["hook", rj.hooks],
    ["channel", rj.channels],
  ]) {
    const keys = cats.groupByCategory(rows, (r) => r.category).map(([k]) => k);
    const expect = [...cats.CATEGORY_IDS].filter((k) => keys.includes(k)).concat(keys.includes(cats.UNCATEGORIZED) ? [cats.UNCATEGORIZED] : []);
    ok(JSON.stringify(keys) === JSON.stringify(expect), `${label} 分组键序 = 词表顺序 + 兜底收尾(${keys.join(",")})`);
  }
}

// ---------- ⑦ 兜底 + 分权口径不动 ----------
console.log("⑦ 兜底归一不改元数据 + 降权主体 id 可见面不加宽");
{
  // 兜底只在展示面:插件声明的词表外值原样留着(上面对账),聚合面 categoryOf 归一
  ok(cats.categoryOf("zzz") === "uncategorized" && cats.categoryOf(undefined) === "uncategorized", "categoryOf:词表外/缺 → uncategorized 兜底");
  // 降权(chat)不新见已分配 id:skill:deploy 有 grant 覆盖,只在 full 面可见
  const fullIds = new Set(st.resources.resources.map((r) => r.id));
  const s2 = await panelCall(panel, "/panel/state", ALICE);
  const chatIds = new Set(s2.json().resources.resources.map((r) => r.id));
  ok(fullIds.has("skill:deploy") && !chatIds.has("skill:deploy"), "降权面不新见已分配资源 id(分权口径不动)");
  ok([...chatIds].every((id) => s2.json().resources.unassigned.includes(id)), "降权面目录 ⊆ 今天就可见的未分配 id 集(可见面零加宽)");
  ok(s2.json().resources.resources.every((r) => typeof r.category === "string"), "降权面分组字段照常(同一词表)");
}

market.close();
if (failures) {
  console.error(`panel-category-test: ${failures} 项失败`);
  process.exit(1);
}
console.log("panel-category-test: 全部通过");
