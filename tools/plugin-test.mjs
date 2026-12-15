// 插件管理验收:本地/市场安装、**装载贯通**(模块路径随 state 目录迁移)、启停、升级、卸载、sha 校验。
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { DEFAULT_MARKETPLACE_URL, installPlugin, inspectPlugin, listPlugins, listMarketplaceAll, listSources, addSource, removeSource, setDefaultSource, marketUrl, removePlugin, setEnabled, setMarketUrl } from "../packages/plugin/src/manager.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), "pluginmgr-"));
const state = join(root, "state");

// ---- 本地安装(单文件) + 装载贯通 ----
const localDir = join(root, "my-plugins");
mkdirSync(localDir);
writeFileSync(
  join(localDir, "hello.ts"),
  `import { writeFileSync } from "node:fs";
export default function setup(api, config) {
  writeFileSync(api.stateDir + "/hello-loaded.txt", "loaded:" + (config?.tag ?? ""));
}
`,
);
const r1 = await installPlugin({ stateDir: state, spec: join(localDir, "hello.ts") });
ok(r1.length === 1 && r1[0].entry.name === "hello", "本地单文件安装");
ok(r1[0].entry.module === join(basename(state), "plugins", "hello.ts"), "module 路径=state 相对(随目录迁移)");
ok(r1[0].entry.source.kind === "local", "溯源=local");
ok(existsSync(join(state, "plugins", "hello.ts")), "文件落 <stateDir>/plugins/");

// 装载贯通:真实 PluginHost 按登记路径加载(核心断言——迁移故事的根基)
{
  const engine = new Engine(state);
  const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
  await host.start();
  await sleep(150);
  ok(readFileSync(join(state, "hello-loaded.txt"), "utf8") === "loaded:", "插件被真实装载(setup 执行)");
  host.stop();
  engine.db.$client.close();
}

// 启停 + 卸载
ok(setEnabled(state, "hello", false) && listPlugins(state).find((p) => p.name === "hello").enabled === false, "disable 生效");
ok(setEnabled(state, "hello", true), "enable 生效");
const rm = removePlugin(state, "hello");
ok(rm.removed && rm.fileRemoved && !existsSync(join(state, "plugins", "hello.ts")) && listPlugins(state).length === 0, "卸载=登记移除+文件删除");

// ---- 本地目录批量 ----
writeFileSync(join(localDir, "alpha.ts"), "export default function setup() {}\n");
writeFileSync(join(localDir, "beta.ts"), "export default function setup() {}\n");
const r2 = await installPlugin({ stateDir: state, spec: localDir });
ok(r2.length === 3 && r2.map((x) => x.entry.name).sort().join() === "alpha,beta,hello", "本地目录=批量安装 *.ts(重装既有=升级语义)");

// ---- 市场安装(本地 http 假市场) ----
const greeterV1 = `import { writeFileSync } from "node:fs";
export default function setup(api) {
  writeFileSync(api.stateDir + "/greeter-loaded.txt", "v1");
}
`;
const greeterV2 = greeterV1.replace('"v1"', '"v2"');
const evil = "export default function setup() {}\n";
const sha = (s) => createHash("sha256").update(s).digest("hex");
const market = {
  name: "test-market",
  plugins: [
    { name: "greeter", version: "1.2.0", description: "打招呼", permissions: ["cron"], file: "greeter.ts", sha256: sha(greeterV1) },
    { name: "evil", version: "0.0.1", permissions: [], file: "evil.ts", sha256: sha("别的内容") },
  ],
};
let greeterNow = greeterV1;
let marketNow = market;
const srv = createServer((req, res) => {
  if (req.url === "/marketplace.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(marketNow));
  } else if (req.url === "/greeter.ts") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(greeterNow);
  } else if (req.url === "/evil.ts") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(evil);
  } else {
    res.writeHead(404).end();
  }
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const mktUrl = `http://127.0.0.1:${srv.address().port}/marketplace.json`;

const r3 = await installPlugin({ stateDir: state, spec: "greeter", from: mktUrl });
ok(r3[0].entry.name === "greeter" && r3[0].entry.source.kind === "marketplace" && r3[0].entry.source.version === "1.2.0", "市场安装+版本溯源");
ok(r3[0].entry.permissions.join() === "cron", "permissions 取市场授予清单");
ok(r3[0].warnings.some((w) => w.includes("sha256 校验通过")), "sha256 校验通过留痕");

// sha 不匹配=拒绝,不落文件不登记
let evilErr = "";
try {
  await installPlugin({ stateDir: state, spec: "evil", from: mktUrl });
} catch (e) {
  evilErr = String(e.message);
}
ok(evilErr.includes("sha256 不匹配") && !existsSync(join(state, "plugins", "evil.ts")) && !listPlugins(state).some((p) => p.name === "evil"), "sha 不匹配=硬拒(fail-closed)");

// inspect 只看不装
const meta = await inspectPlugin({ spec: "greeter", from: mktUrl });
ok(meta.version === "1.2.0" && meta.permissions.join() === "cron", "inspect 市场条目元信息");

// 升级:重装同名=覆盖 + 版本更新
greeterNow = greeterV2;
marketNow = { ...market, plugins: market.plugins.map((p) => (p.name === "greeter" ? { ...p, version: "1.3.0", sha256: sha(greeterV2) } : p)) };
const r4 = await installPlugin({ stateDir: state, spec: "greeter", from: mktUrl });
ok(r4[0].entry.source.version === "1.3.0" && readFileSync(join(state, "plugins", "greeter.ts"), "utf8").includes('"v2"'), "重装=升级覆盖");
ok(listPlugins(state).filter((p) => p.name === "greeter").length === 1, "升级不产生重复登记");

// 市场插件装载贯通
{
  const engine = new Engine(state);
  const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
  await host.start();
  await sleep(150);
  ok(readFileSync(join(state, "greeter-loaded.txt"), "utf8") === "v2", "市场插件被真实装载");
  host.stop();
  engine.db.$client.close();
}

// 市场没有的插件=明确报错
let missErr = "";
try {
  await installPlugin({ stateDir: state, spec: "nope", from: mktUrl });
} catch (e) {
  missErr = String(e.message);
}
ok(missErr.includes("没有插件"), "市场缺件=明确报错");

// ---- 内置市场 + 商店切换(state/market.json) ----
ok(marketUrl(state) === DEFAULT_MARKETPLACE_URL, "缺省商店=内置官方市场");
ok(setMarketUrl(state, mktUrl) === mktUrl && marketUrl(state) === mktUrl, "market.json 切换商店地址");
const r5 = await installPlugin({ stateDir: state, spec: "greeter" });
ok(r5[0].entry.name === "greeter" && r5[0].entry.source.ref === mktUrl && r5[0].entry.source.version === "1.3.0", "安装无 --from=走当前商店(溯源记商店地址)");
ok(setMarketUrl(state, null) === DEFAULT_MARKETPLACE_URL && marketUrl(state) === DEFAULT_MARKETPLACE_URL, "回到内置官方市场");

// ---- 多源市场(并存):官方 + 自建同挂、按名寻源、合并目录、默认源优先、故障源不拖垮 ----
{
  const cat = (name, plugins) =>
    new Promise((resolve) => {
      const s = createServer((req, res) => res.end(JSON.stringify({ name, plugins })));
      s.listen(0, "127.0.0.1", () => resolve(s));
    });
  const sA = await cat("A", [{ name: "alpha", version: "1.0.0" }, { name: "shared", version: "1" }]);
  const sB = await cat("B", [{ name: "beta", version: "2.0.0" }, { name: "shared", version: "2" }]);
  const urlA = `http://127.0.0.1:${sA.address().port}/marketplace.json`;
  const urlB = `http://127.0.0.1:${sB.address().port}/marketplace.json`;
  ok(addSource(state, "alpha-src", urlA).url === urlA && addSource(state, "beta-src", urlB).url === urlB, "登记两个自建源(与官方并存)");
  const ls = listSources(state);
  ok(ls.sources.some((s) => s.name === "official") && ls.sources.some((s) => s.name === "alpha-src") && ls.default === "official", "多源在册、默认仍官方");
  ok(marketUrl(state, "alpha-src") === urlA && marketUrl(state, "beta-src") === urlB, "按名寻源");
  const all = await listMarketplaceAll({ stateDir: state, limits: { timeoutMs: 600 } });
  const got = Object.fromEntries(all.plugins.map((p) => [p.name, p.source]));
  ok(got.alpha === "alpha-src" && got.beta === "beta-src", "合并目录跨源标注来源");
  ok(got.shared === "alpha-src", "同名条目=先到先得");
  setDefaultSource(state, "beta-src");
  const all2 = await listMarketplaceAll({ stateDir: state, limits: { timeoutMs: 600 } });
  ok(all2.plugins.find((p) => p.name === "shared")?.source === "beta-src", "设默认源后同名=默认源覆盖");
  const ins = await inspectPlugin({ spec: "alpha", from: "alpha-src", stateDir: state });
  ok(ins.name === "alpha" && ins.source.includes(urlA), "--from=源名直查");
  addSource(state, "dead", "http://127.0.0.1:1/marketplace.json");
  const all3 = await listMarketplaceAll({ stateDir: state, limits: { timeoutMs: 600 } });
  ok(all3.sources.find((s) => s.name === "dead")?.ok === false && all3.plugins.some((p) => p.name === "alpha"), "故障源报错不拖垮其余");
  ok(removeSource(state, "dead") && removeSource(state, "alpha-src") && !listSources(state).sources.some((s) => s.name === "alpha-src"), "移除源");
  setDefaultSource(state, "official");
  const st3 = join(state, "legacy");
  mkdirSync(st3, { recursive: true });
  writeFileSync(join(st3, "market.json"), JSON.stringify({ url: mktUrl }));
  ok(listSources(st3).default === "custom" && marketUrl(st3) === mktUrl, "旧 market.json 迁移为 custom 源");
  sA.close();
  sB.close();
}
let badErr = "";
try {
  setMarketUrl(state, "not a url");
} catch (e) {
  badErr = String(e.message);
}
ok(badErr.includes("不是合法 URL"), "非法商店地址=拒绝写入");

// ---- @cospi/ 命名空间:scoped 名安装 + 官方模块解析 ----
{
  const scopedBody = "export default function setup() {}\n";
  const srv2 = createServer((req, res) => {
    if (req.url === "/marketplace.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "scoped-market", plugins: [{ name: "@cospi/scoped-demo", version: "2.0.0", permissions: ["cron"], file: "scoped.ts", sha256: sha(scopedBody) }] }));
    } else {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(scopedBody);
    }
  });
  await new Promise((r) => srv2.listen(0, "127.0.0.1", r));
  const r5 = await installPlugin({ stateDir: state, spec: "@cospi/scoped-demo", from: `http://127.0.0.1:${srv2.address().port}/marketplace.json` });
  ok(r5[0].entry.name === "@cospi/scoped-demo" && existsSync(join(state, "plugins", "@cospi", "scoped-demo.ts")) && r5[0].entry.module.endsWith(join("plugins", "@cospi", "scoped-demo.ts")), "scoped 名安装:登记带 @cospi/ 前缀,文件走 scope 保留路径(同名不同 scope 互不撞)");
  srv2.close();
  srv2.closeAllConnections();
}
// 官方模块解析:@cospi/<name> → <state 父级>/plugins/<name>.ts
mkdirSync(join(root, "plugins"), { recursive: true });
writeFileSync(join(root, "plugins", "official.ts"), `import { writeFileSync } from "node:fs";\nexport default function setup(api) { writeFileSync(api.stateDir + "/official-loaded.txt", "yes"); }\n`);
writeFileSync(join(state, "plugins.json"), JSON.stringify([
  ...listPlugins(state),
  { module: "@cospi/official", name: "official", enabled: true, permissions: [] },
]));
{
  const engine = new Engine(state);
  const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
  await host.start();
  await sleep(150);
  ok(readFileSync(join(state, "official-loaded.txt"), "utf8") === "yes", "@cospi/ 模块解析到仓库 plugins/(官方命名空间)");
  host.stop();
  engine.db.$client.close();
}
srv.close();
srv.closeAllConnections();
rmSync(root, { recursive: true, force: true });
// ---- 效果命名空间 + 保留字防劫持(§49) ----
{
  mkdirSync(join(root, "pl2"), { recursive: true });
  writeFileSync(join(root, "pl2", "producer.ts"), `export default function setup(api) {
  api.effect({ kind: "x", payload: { v: 1 }, once: "prod-once" });
  api.onEffect("x", () => {});
  writeFileSync(api.stateDir + "/producer-loaded.txt", "x");
}
import { writeFileSync } from "node:fs";
`);
  writeFileSync(join(root, "pl2", "hijack.ts"), `import { writeFileSync } from "node:fs";
export default function setup(api) {
  api.onEffect("launch_worker", () => {});
  writeFileSync(api.stateDir + "/hijack-loaded.txt", "x");
}
`);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "plugins.json"), JSON.stringify([
    { module: join(root, "pl2", "producer.ts"), name: "producer", enabled: true, permissions: ["effect"] },
    { module: join(root, "pl2", "hijack.ts"), name: "hijack", enabled: true, permissions: ["effect"] },
  ]));
  const engine = new Engine(state);
  const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
  await host.start();
  await sleep(150);
  ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM effects WHERE kind='producer:x'").get().c === 1, "插件效果带命名空间(<插件>:<kind>)");
  ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM effects WHERE NOT kind LIKE 'producer:%' AND kind='x'").get().c === 0, "无裸 kind 泄出");
  ok(existsSync(join(state, "producer-loaded.txt")) && !existsSync(join(state, "hijack-loaded.txt")), "onEffect('launch_worker') 保留字=装载即拒(防劫持调度面)");
  host.stop();
  engine.db.$client.close();
}
if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nplugin-test: all green");
