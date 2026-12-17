// issue#97 验收:技能/插件分类化(CLI 浏览面 + 安装闸 + 生成期 + 词表单一真源)。零网络:本地裸仓 + 本地静态索引/市场:
//  ① 词表模块:@cospi/core categories(isCategory/categoryOf/groupByCategory 词表顺序 + 兜底收尾);
//  ② cospi skill market:按分类分组输出 + --category/--search 过滤 + 未分类兜底 + 词表外可行动报错;
//  ③ cospi plugin market(默认源/--all):同词表分组过滤;
//  ④ 安装闸:缺 category / 词表外拒装(可行动报错点名词表),合法 category 正常装;
//  ⑤ cospi create:--skills/--market-plugins category:<词> 过滤(契约内展开)与词表外/零命中报错;
//  ⑥ 词表单一真源对账:marketplace 与 skills 镜像 == core 真源,两仓 validate.mjs 同词表绿,坏样本双侧拒。
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const cli = resolve("packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "cospi-skill-cat-"));
const run = (args, env) =>
  new Promise((res) => {
    const p = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    const t = setTimeout(() => p.kill("SIGKILL"), 120_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      res({ status: code, out });
    });
  });
const dirHash = (base) => {
  const rels = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) rels.push(r);
    }
  };
  walk("");
  const h = createHash("sha256");
  for (const rel of rels.sort()) {
    h.update(rel);
    h.update("\0");
    h.update(readFileSync(join(base, rel)));
    h.update("\0");
  }
  return h.digest("hex");
};

// ---- ① 词表模块(core 单一真源的消费面) ----
const cats = await import("../packages/core/src/categories.ts");
ok(cats.isCategory("devtools") && !cats.isCategory("bogus") && !cats.isCategory(undefined), "isCategory 词表判定(词表外/缺=否)");
ok(cats.categoryOf("devtools") === "devtools" && cats.categoryOf(undefined) === "uncategorized" && cats.categoryOf("bogus") === "uncategorized", "categoryOf 词表内透传/兜底归一");
const groups = cats.groupByCategory([{ c: "productivity" }, { c: undefined }, { c: "devtools" }, { c: "knowledge" }], (x) => x.c);
ok(JSON.stringify(groups.map(([k]) => k)) === JSON.stringify(["devtools", "knowledge", "productivity", "uncategorized"]), "groupByCategory 词表顺序分组+兜底收尾");

// ---- 市场夹具:本地裸仓 + 本地静态索引(分类齐备 + 缺 category + 词表外各一) ----
const market = join(sandbox, "market");
const put = (name, text) => {
  mkdirSync(join(market, "skills", name), { recursive: true });
  writeFileSync(join(market, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n# ${name}\n`);
};
const FIXTURE_SKILLS = ["good-dev", "no-cat", "bogus-cat", "prod-skill", "know-skill", "weekly-report", "meeting-notes", "project-retro", "daily-brief", "reading-digest", "spec-interview"];
for (const n of FIXTURE_SKILLS) put(n);
const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
git(market, "init", "-q");
git(market, "add", "-A");
git(market, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "skills");
git(market, "tag", "v1");
const bare = join(sandbox, "market.git");
git(sandbox, "clone", "-q", "--bare", market, bare);
const entry = (name, category, description) => ({
  name,
  version: "1.0.0",
  description,
  path: `skills/${name}`,
  sha256: dirHash(join(market, "skills", name)),
  ...(category ? { category } : {}),
  repo: `file://${bare}`,
  ref: "v1",
});
const skillIndex = {
  name: "cat fixtures",
  skills: [
    entry("good-dev", "devtools", "开发工具类示例技能"),
    entry("no-cat", undefined, "缺分类示例技能"),
    entry("bogus-cat", "bogus", "词表外分类示例技能"),
    entry("prod-skill", "productivity", "效率类示例技能"),
    entry("know-skill", "knowledge", "知识类示例技能"),
    entry("weekly-report", "productivity", "把本周工单与台账整理成周报"),
    entry("meeting-notes", "productivity", "会议纪要三段式"),
    entry("project-retro", "productivity", "项目复盘时间线"),
    entry("daily-brief", "productivity", "晨报与晚间收口"),
    entry("reading-digest", "knowledge", "长文拆解摘要卡"),
    entry("spec-interview", "knowledge", "需求收敛访谈"),
  ],
};
const pluginMarket = {
  name: "cat fixtures",
  plugins: [
    { name: "alpha", version: "1.0.0", description: "渠道插件示例 alpha", category: "channels", permissions: ["channel"] },
    { name: "beta", version: "1.0.0", description: "开发工具插件示例 beta", category: "devtools", permissions: ["events"] },
    { name: "gamma", version: "1.0.0", description: "缺分类插件示例 gamma", permissions: ["cron"] },
  ],
};
const kitMarket = {
  name: "kit fixtures",
  plugins: [
    { name: "archive", version: "1.0.0", description: "归档插件", category: "automation", permissions: ["cron"] },
    { name: "self-review", version: "1.0.0", description: "自复盘插件", category: "productivity", permissions: ["cron"] },
    { name: "skill-distill", version: "1.0.0", description: "技能提炼插件", category: "automation", permissions: ["events"] },
    { name: "local-notes-sync", version: "1.0.0", description: "笔记同步插件", category: "automation", permissions: ["events"] },
    { name: "node-sync", version: "1.0.0", description: "多机同步插件", category: "devtools", permissions: ["events"] },
  ],
};
const staticSrv = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  const body = req.url === "/marketplace.json" ? pluginMarket : req.url === "/kit.json" ? kitMarket : skillIndex;
  res.end(JSON.stringify(body));
});
await new Promise((r) => staticSrv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${staticSrv.address().port}`;
const home = join(sandbox, "home");
mkdirSync(home, { recursive: true });
const env = { ...process.env, COSPI_HOME: home, COSPI_SKILLS_URL: `${base}/skills.json`, COSPI_MARKETPLACE_URL: `${base}/kit.json` };
const sh = (args) => run(args, env);

// ---- ② skill market:分组输出 + --category/--search + 未分类兜底 ----
let r = await sh(["skill", "market"]);
for (const g of ["devtools(1):", "knowledge(3):", "productivity(5):", "未分类(uncategorized)(2):"]) ok(r.out.includes(g), `skill market 分组输出含 ${g}`);
ok(r.out.indexOf("devtools(1):") < r.out.indexOf("knowledge(3):") && r.out.indexOf("knowledge(3):") < r.out.indexOf("productivity(5):") && r.out.indexOf("productivity(5):") < r.out.indexOf("未分类(uncategorized)(2):"), "分组按词表顺序,未分类收尾");
r = await sh(["skill", "market", "--category", "devtools"]);
ok(r.out.includes("good-dev") && !r.out.includes("prod-skill") && r.out.includes("devtools(1):"), "skill market --category 过滤");
r = await sh(["skill", "market", "--category", "未分类"]);
ok(r.out.includes("no-cat") && r.out.includes("bogus-cat"), "--category 未分类=兜底桶(缺/词表外都落兜底展示)");
r = await sh(["skill", "market", "--search", "开发工具类"]);
ok(r.out.includes("good-dev") && !r.out.includes("prod-skill"), "--search 名称/描述匹配");
r = await sh(["skill", "market", "--category", "devtools", "--search", "效率类"]);
ok(r.out.includes("(无匹配)"), "category+search 组合零命中给出提示");
r = await sh(["skill", "market", "--category", "nope"]);
ok(r.status !== 0 && r.out.includes("词表外") && r.out.includes("channels/automation"), `--category 词表外=可行动报错(${r.out.trim().split("\n").pop()})`);

// ---- ③ plugin market:同词表分组过滤(默认源 + --all) ----
r = await sh(["plugin", "market", "--from", `${base}/marketplace.json`]);
for (const g of ["channels(1):", "devtools(1):", "未分类(uncategorized)(1):"]) ok(r.out.includes(g), `plugin market 分组输出含 ${g}`);
r = await sh(["plugin", "market", "--from", `${base}/marketplace.json`, "--category", "channels"]);
ok(r.out.includes("alpha") && !r.out.includes("beta"), "plugin market --category 过滤");
r = await sh(["plugin", "market", "--from", `${base}/marketplace.json`, "--search", "gamma"]);
ok(r.out.includes("gamma") && !r.out.includes("alpha"), "plugin market --search 名称/描述匹配");
r = await sh(["plugin", "market", "--from", `${base}/marketplace.json`, "--category", "zzz"]);
ok(r.status !== 0 && r.out.includes("词表外"), "plugin market --category 词表外=可行动报错");
const homeAll = join(sandbox, "home-all");
mkdirSync(homeAll, { recursive: true });
// sources.json 自带 official 条目=替换内置官方源(readSources 语义),--all 全程零网络。
writeFileSync(join(homeAll, "sources.json"), JSON.stringify({ default: "catfix", sources: [{ name: "official", url: `${base}/marketplace.json` }, { name: "catfix", url: `${base}/marketplace.json` }] }));
r = await run(["plugin", "market", "--all"], { ...process.env, COSPI_HOME: homeAll });
ok(r.out.includes("channels(1):") && r.out.includes("devtools(1):") && r.out.includes("未分类(uncategorized)(1):") && r.out.includes("gamma") && r.out.includes("@catfix"), "plugin market --all 同样按分类分组");

// ---- ④ 安装闸:缺 category / 词表外拒装(可行动报错),合法 category 正常装 ----
r = await sh(["skill", "install", "no-cat"]);
ok(r.status !== 0 && r.out.includes("缺 category") && r.out.includes("词表:") && !existsSync(join(home, "skills", "no-cat")), `缺 category 拒装+可行动报错(${r.out.trim().split("\n").pop()})`);
r = await sh(["skill", "install", "bogus-cat"]);
ok(r.status !== 0 && r.out.includes("不在封闭词表") && !existsSync(join(home, "skills", "bogus-cat")), "词表外 category 拒装零残留");
r = await sh(["skill", "install", "good-dev"]);
ok(r.status === 0 && existsSync(join(home, "skills", "good-dev", "SKILL.md")), "合法 category 正常安装");

// ---- ⑤ create:--skills/--market-plugins category:<词> 过滤(契约内展开) ----
const demo1 = join(sandbox, "demo1");
r = await run(["create", demo1, "--no-install", "--pm", "npm", "--template", "personal", "--skills", "category:productivity"], env);
const picked = ["weekly-report", "meeting-notes", "project-retro", "daily-brief"];
ok(r.status === 0 && picked.every((n) => existsSync(join(demo1, "skills", n, "SKILL.md"))) && !existsSync(join(demo1, "skills", "reading-digest")), `create --skills category:productivity 契约内同分类全选(${r.out.trim().split("\n").pop()})`);
const lock1 = JSON.parse(readFileSync(join(demo1, "config", "skills.lock.json"), "utf8"));
ok(Object.keys(lock1).sort().join(",") === [...picked].sort().join(","), "lock 只登记 category 命中的技能");
const demo2 = join(sandbox, "demo2");
r = await run(["create", demo2, "--no-install", "--pm", "npm", "--template", "personal", "--skills", "category:knowledge"], env);
ok(r.status === 0 && existsSync(join(demo2, "skills", "reading-digest")) && existsSync(join(demo2, "skills", "spec-interview")) && !existsSync(join(demo2, "skills", "daily-brief")), "category:knowledge 命中另外两个契约技能");
const demo3 = join(sandbox, "demo3");
r = await run(["create", demo3, "--no-install", "--pm", "npm", "--template", "personal", "--skills", "category:channels"], env);
ok(r.status !== 0 && r.out.includes("未命中契约可选项") && !existsSync(demo3), "category: 命中零契约条目=可行动报错零写入");
const demo4 = join(sandbox, "demo4");
r = await run(["create", demo4, "--no-install", "--pm", "npm", "--template", "personal", "--skills", "category:nope"], env);
ok(r.status !== 0 && r.out.includes("词表外") && !existsSync(demo4), "category: 词表外=可行动报错");
const demo5 = join(sandbox, "demo5");
r = await run(["create", demo5, "--no-install", "--pm", "npm", "--template", "personal", "--market-plugins", "category:automation"], env);
const plugins5 = JSON.parse(readFileSync(join(demo5, "plugins.json"), "utf8"));
const names5 = plugins5.map((p) => p.name);
ok(r.status === 0 && ["archive", "skill-distill", "local-notes-sync"].every((n) => names5.includes(n)) && !names5.includes("self-review") && !names5.includes("node-sync"), `create --market-plugins category:automation 契约内展开(${names5.join(",")})`);

// ---- ⑥ 词表单一真源对账(marketplace 与 skills 校验用同一份;检出发现:env 或同级仓) ----
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const findRepo = (envKey, name) => process.env[envKey] ?? (existsSync(join(repoRoot, "..", name, "tools", "validate.mjs")) ? join(repoRoot, "..", name) : undefined);
const mkRepo = findRepo("COSPI_MARKETPLACE_REPO", "marketplace");
const skRepo = findRepo("COSPI_SKILLS_REPO", "skills");
if (mkRepo && skRepo) {
  const canonical = [...cats.CATEGORY_IDS];
  const mkCats = JSON.parse(readFileSync(join(mkRepo, "categories.json"), "utf8")).categories;
  const skCats = JSON.parse(readFileSync(join(skRepo, "categories.json"), "utf8")).categories;
  ok(JSON.stringify(canonical) === JSON.stringify(mkCats) && JSON.stringify(canonical) === JSON.stringify(skCats), "词表单一真源:core CATEGORY_IDS == marketplace 镜像 == skills 镜像");
  // 两仓 validate.mjs(COSPI_REPO 显式指向同一真源)分类面绿——同一份词表驱动两侧校验。
  const venv = { ...process.env, COSPI_REPO: repoRoot };
  let v = spawnSync(process.execPath, [join(mkRepo, "tools", "validate.mjs")], { encoding: "utf8", env: venv });
  ok(v.status === 0 && v.stdout.includes("分类词表与真源一致"), `marketplace validate.mjs 绿(${(v.stdout || v.stderr).trim().split("\n").pop()})`);
  v = spawnSync(process.execPath, [join(skRepo, "tools", "validate.mjs")], { encoding: "utf8", env: venv });
  ok(v.status === 0 && v.stdout.includes("分类词表与真源一致"), `skills validate.mjs 绿(${(v.stdout || v.stderr).trim().split("\n").pop()})`);
  // 坏样本(拷贝上改,原仓不动):词表外/缺 category 双侧 fail-closed 拒。
  const cpRepo = (src, name) => {
    const dest = join(sandbox, name);
    cpSync(src, dest, { recursive: true, filter: (s) => { const rel = relative(src, s); return rel !== ".git" && !rel.startsWith(".git" + sep); } });
    return dest;
  };
  const skBad = cpRepo(skRepo, "skills-copy");
  const idxPath = join(skBad, "skills.json");
  const idx = JSON.parse(readFileSync(idxPath, "utf8"));
  const victim = idx.skills[0].name;
  idx.skills[0].category = "bogus";
  writeFileSync(idxPath, JSON.stringify(idx, null, 2) + "\n");
  v = spawnSync(process.execPath, [join(skBad, "tools", "validate.mjs")], { encoding: "utf8", env: venv });
  ok(v.status !== 0 && v.stdout.includes("不在封闭词表"), `skills 校验门:词表外 category 拒(${victim})`);
  const skBad2 = cpRepo(skRepo, "skills-copy2");
  const fm = join(skBad2, "skills", victim, "SKILL.md");
  writeFileSync(fm, readFileSync(fm, "utf8").replace(/^category:.*\n/m, ""));
  v = spawnSync(process.execPath, [join(skBad2, "tools", "validate.mjs")], { encoding: "utf8", env: venv });
  ok(v.status !== 0 && v.stdout.includes("frontmatter 缺 category"), "skills 校验门:frontmatter 缺 category 拒");
  const mkBad = cpRepo(mkRepo, "marketplace-copy");
  const miPath = join(mkBad, "marketplace.json");
  const mi = JSON.parse(readFileSync(miPath, "utf8"));
  mi.plugins[0].category = "bogus";
  writeFileSync(miPath, JSON.stringify(mi, null, 2) + "\n");
  v = spawnSync(process.execPath, [join(mkBad, "tools", "validate.mjs")], { encoding: "utf8", env: venv });
  ok(v.status !== 0 && v.stdout.includes("category 必填且词表内"), "marketplace 校验门:词表外 category 拒");
} else {
  console.log("提示:未发现 marketplace/skills 检出(COSPI_MARKETPLACE_REPO/COSPI_SKILLS_REPO 或同级仓),跨仓词表对账软跳过");
}

staticSrv.close();
rmSync(sandbox, { recursive: true, force: true });
if (fails) {
  console.error(`skill-category-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("skill-category-test: 分组过滤/安装闸/create 分类面/词表单一真源 ✓");
