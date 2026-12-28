// 分发源完整性守卫(issue#288):插件市场 / 技能 / 模板三面的"当前生效源"必须可覆写、可查询、不可静默回落。
//
// 为什么要有这条链:内网部署的验收口径是「一字节官方源都不访问」。但"配了内网源"与"实际在打官方源"
// 过去**长得一模一样** —— `marketUrl()` 的 `?? DEFAULT_MARKETPLACE_URL` 缺省回落与 `readSources()` 缺省注入的
// `official` 源都会把请求送回 raw.githubusercontent.com,且无人报错。本守卫把这条口径钉成可跑的断言。
//
// 三面源常量是**模块级**的(装载时求值一次)⇒ 每个用例必须在**干净子进程**里跑并给定 env,
// 同进程内改 process.env 不算(会测到已求值完的旧常量 = 假绿)。
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const CLI = join(ROOT, "packages/cli/src/main.ts");
const LOOP = "http://127.0.0.1:8099";
const OFFICIAL_HOSTS = ["raw.githubusercontent.com", "github.com"];

const box = mkdtempSync(join(tmpdir(), "asset-feed-"));
let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL ${label}`);
  }
};

/** 在干净子进程里按给定 env 解析三面源;返回 [{face, envKey, url, overridden, official}]。 */
function resolveFeeds(env, tag) {
  const probe = join(box, `probe-${tag}.mjs`);
  writeFileSync(
    probe,
    `import { activeFeeds, isOfficialFeed } from ${JSON.stringify(join(ROOT, "packages/cli/src/assetfeed.ts"))};
import { marketUrl } from ${JSON.stringify(join(ROOT, "packages/plugin/src/manager.ts"))};
import { DEFAULT_SKILLS_URL } from ${JSON.stringify(join(ROOT, "packages/cli/src/skillstore.ts"))};
import { DEFAULT_TEMPLATES_URL } from ${JSON.stringify(join(ROOT, "packages/cli/src/template.ts"))};
const stateDir = ${JSON.stringify(box)};
const f = activeFeeds(marketUrl(stateDir), DEFAULT_SKILLS_URL, DEFAULT_TEMPLATES_URL);
console.log(JSON.stringify(f.map((x) => ({ ...x, official: isOfficialFeed(x.url) }))));
`,
  );
  const r = spawnSync(process.execPath, [probe], { encoding: "utf8", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`探针 ${tag} 跑挂了:${(r.stderr ?? "").slice(0, 300)}`);
  return JSON.parse(r.stdout.trim());
}

const official = (f) => OFFICIAL_HOSTS.some((h) => f.url.includes(h));
const onLoop = (f) => f.url.startsWith(LOOP);

// ---- ① 基线:三个键都不设 ⇒ 三面都指官方(证明"缺省=官方"本身是可查的,不是假设) ----
const base = resolveFeeds({ COSPI_MARKETPLACE_URL: "", COSPI_SKILLS_URL: "", COSPI_TEMPLATES_URL: "" }, "default");
ok(base.length === 3 && base.every((f) => official(f) && !f.overridden), `① 缺省态三面全指官方(${base.map((f) => `${f.face}=${f.url}`).join(" ")})`);

// ---- ② 全覆写:三键全指 loopback ⇒ 零官方域名(issue 验收原话) ----
const all = resolveFeeds({ COSPI_MARKETPLACE_URL: `${LOOP}/marketplace.json`, COSPI_SKILLS_URL: `${LOOP}/skills.json`, COSPI_TEMPLATES_URL: `${LOOP}/templates.json` }, "all");
ok(all.every((f) => onLoop(f) && !official(f) && f.overridden), `② 三键全覆写后零官方域名(${all.map((f) => `${f.face}=${f.url}`).join(" ")})`);

// ---- ③ 逐面独立:只覆写市场面 ⇒ 技能/模板仍指官方(覆写不是一键全切,漏一面要看得出来) ----
const half = resolveFeeds({ COSPI_MARKETPLACE_URL: `${LOOP}/marketplace.json` }, "half");
ok(half.find((f) => f.face === "市场")?.overridden === true && !official(half.find((f) => f.face === "市场")), "③ 只覆写市场面 ⇒ 市场面脱离官方");
ok(half.filter((f) => f.face !== "市场").every((f) => official(f) && !f.overridden), "③ 未覆写的技能/模板面仍指官方(= 逐面独立,不是一键全切)");

// ---- ④ 意外回落检测:键设了但值仍指官方域名 ⇒ overridden ∧ official 必须同时为真(doctor 靠这对组合点名) ----
const typo = resolveFeeds({ COSPI_MARKETPLACE_URL: "https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json" }, "typo");
const typoMarket = typo.find((f) => f.face === "市场");
ok(typoMarket?.overridden === true && typoMarket?.official === true, "④ 覆写值仍指官方域名 ⇒ 必须同时报 overridden+official(否则 doctor 点不出名)");

// ---- ⑤ 端到端:cospi doctor 的「分发源」行给的是**生效源**,不是内置缺省 ----
const home = join(box, "demo");
const created = spawnSync(process.execPath, [CLI, "create", home, "--no-install", "--template", "plain"], { encoding: "utf8", env: { ...process.env, COSPI_HOME: "" } });
ok(created.status === 0 && existsSync(join(home, "cospi.db")), `⑤ 前置工程建好了吗(create 退出码 ${created.status})`);
if (created.status === 0) {
  const env = { COSPI_HOME: home, COSPI_MARKETPLACE_URL: `${LOOP}/marketplace.json`, COSPI_SKILLS_URL: `${LOOP}/skills.json`, COSPI_TEMPLATES_URL: `${LOOP}/templates.json` };
  const d = spawnSync(process.execPath, [CLI, "doctor"], { encoding: "utf8", env, cwd: home });
  const line = (d.stdout ?? "").split("\n").find((l) => l.includes("分发源")) ?? "";
  // 不看退出码:--no-install 建出来的工程没有 node_modules,doctor 会因"依赖未安装"判 1(既有行为,与本链无关)。
  ok(line !== "", "⑤ doctor 输出了「分发源」行(查得到才谈得上可运维)");
  ok(line.includes(LOOP) && !OFFICIAL_HOSTS.some((h) => line.includes(h)), `⑤ doctor 的「分发源」行报的是生效 loopback 源(${line.trim().slice(0, 120) || "整行缺失"})`);
  // 覆写生效的旁证:市场不可达 ⇒ "过期插件"检查拿不到官方索引,不该报出 2 个内置插件
  ok(!/过期插件\s+2 个/.test(d.stdout ?? ""), "⑤ 覆写后不再从官方市场索引取数(仍取到 2 个 = 覆写没生效)");
}

rmSync(box, { recursive: true, force: true });
console.log(fail === 0 ? `asset-feed-test: OK(${pass} passed)` : `asset-feed-test: ${fail} FAIL(${pass} passed)`);
if (fail) process.exit(1);
