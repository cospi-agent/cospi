// issue#132 验收:@cospi/magpie-plugin 定位=magpie agent 适配 + page 加载 cospi panel;
// cospi 侧 modelgw 读 ~/.cospi/magpie.json 全局覆盖(worker alias),断开回退原值。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agent, connect } from "../packages/magpie-plugin/agent.js";
import { ensureGwConfig } from "../packages/modelgw/src/config-local.ts";
import { MANIFEST_NAME, TOP_LEVEL_WHITELIST } from "../packages/cli/src/manifest.ts";
import { REGISTRY_FILE, registerInstance, registryDir, unregisterInstance } from "../packages/cli/src/instances.ts";

const T = mkdtempSync(join(tmpdir(), "cospi-magpie-test-"));
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };

// ① package.json:agent 入口 + page(issue#133:声明 magpie.agent 且无 main/exports 才按 agent 适配处理)
const pkgDir = join(import.meta.dirname, "..", "packages", "magpie-plugin");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
ok(pkg.magpie?.agent === "./agent.js", "package.json 声明 magpie.agent=./agent.js");
ok(pkg.magpie?.page?.file === "page/index.html" && pkg.magpie?.page?.title, "package.json 声明 magpie.page");
ok(pkg.magpie?.options?.panel_url === "http://127.0.0.1:3470/panel", "page 默认 panel_url 可配");
ok(!("exports" in pkg) && !("main" in pkg), "package.json 不声明 exports/main(issue#133:否则宿主把导出函数当 OpenCode 插件调用)");
const agentPath = join(pkgDir, "agent.js");
const pureJs = spawnSync(process.execPath, ["--check", agentPath], { encoding: "utf8" });
ok(pureJs.status === 0, `agent.js 纯 JS 语法(node --check:${(pureJs.stderr || "").trim().split("\n")[0] || "ok"})`);

// ② agent 契约:检测锚点/配置文件/模型键/connect 返回 gateway.v1+key(Usage 按 id=cospi 即 magpie-cospi)
ok(agent.id === "cospi" && agent.name === "cospi", "agent id/name=cospi");
// issue#162:锚点=全局实例登记表专用子目录。写死 ~/.cospi 只对 personal 默认落点成立(team/plain 落任意目录 / --dir / COSPI_HOME
// 的实例永远检测不到);也不能用 ~/.local/share/cospi 本身——那里另有 qs-workspace/qs-venv 用途,会让锚点永远 Detected(假阳性)。
const anchor = (home) => join(home, ...agent.dir.slice(2).split(/[\\/]/u));
ok(agent.dir === join("~", ".local", "share", "cospi", "instances"), `检测锚点=登记表专用子目录(${agent.dir})`);
ok(agent.config === "~/.cospi/magpie.json" && agent.format === "json" && agent.model === "model", "配置键与模型键不变");
const conn = connect({ gateway: { v1: "http://127.0.0.1:3425/v1", key: "magpie-cospi" } });
ok(conn.baseUrl === "http://127.0.0.1:3425/v1" && conn.apiKey === "magpie-cospi", "connect 返回 baseUrl/apiKey");

// ②.5 检测口径(magpie detected():config 在,或锚点目录存在且至少一个非 leftover 条目):
// 实例建在**任意目录**都要 Detected,机器上没实例时必须 Missing。
{
  const homeNone = join(T, "home-none");
  const homeOne = join(T, "home-one");
  const ws = join(T, "elsewhere", "team-ws"); // 故意不在 ~/.cospi
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, MANIFEST_NAME), JSON.stringify({ version: 1, topLevel: [...TOP_LEVEL_WHITELIST], runtime: "runtime" }) + "\n");
  const entries = (home) => JSON.parse(readFileSync(join(registryDir(home), REGISTRY_FILE), "utf8")).instances;
  ok(!existsSync(join(homeNone, ".cospi", "magpie.json")) && !existsSync(anchor(homeNone)), "没有 cospi 实例 → 锚点目录不存在 → Missing(反误报:锚点不许被别的用途占住)");
  registerInstance(ws, "team", registryDir(homeOne));
  ok(existsSync(join(anchor(homeOne), REGISTRY_FILE)) && entries(homeOne).length === 1, "任意落点的实例都登记 → 锚点目录里有真条目 → Detected");
  unregisterInstance(ws, registryDir(homeOne));
  ok(!existsSync(anchor(homeOne)), "卸载/清空后登记表与专用子目录一起删 → 回 Missing(不残留假阳性)");
}

// ③ page:HTML 含 panel iframe;app.js 按 options.panel_url 设置 src(非法/空值回退默认且有告警非静默)
const pageDir = join(pkgDir, "page");
const pageHtml = readFileSync(join(pageDir, "index.html"), "utf8");
ok(pageHtml.includes('id="panel"') && pageHtml.includes("<iframe") && pageHtml.includes("_magpie/bridge.js"), "page 含 panel iframe 与 bridge");
ok(pkg.magpie?.page?.icon === "page/icon.svg" && existsSync(join(pageDir, "icon.svg")), "page 声明 icon 且文件在 page/ 内(issue#138②)");
const appSrc = readFileSync(join(pageDir, "app.js"), "utf8");
const runPage = async (opts) => {
  const warnings = [];
  const els = { panel: { src: "" }, open: { href: "" }, url: { textContent: "" }, notice: { textContent: "", hidden: true } };
  const ctx = {
    globalThis: { magpie: { options: { get: async () => opts } } },
    document: { getElementById: (id) => els[id] },
    console: { warn: (...a) => warnings.push(a.join(" ")) },
    URL,
  };
  const vm = await import("node:vm");
  vm.runInNewContext(appSrc, ctx);
  await new Promise((r) => setTimeout(r, 0));
  return { els, warnings };
};
const withOpt = await runPage({ panel_url: "http://127.0.0.1:9999/panel" });
ok(withOpt.els.panel.src === "http://127.0.0.1:9999/panel" && withOpt.els.open.href === withOpt.els.panel.src && withOpt.warnings.length === 0 && withOpt.els.notice.hidden, "page 按 options.panel_url 加载 panel(合法值无告警)");
const badOpt = await runPage({ panel_url: "javascript:alert(1)" });
ok(badOpt.els.panel.src === "http://127.0.0.1:3470/panel" && badOpt.warnings.length > 0 && !badOpt.els.notice.hidden, "page panel_url 非法协议回退默认+告警非静默");
const emptyOpt = await runPage({ panel_url: "   " });
ok(emptyOpt.els.panel.src === "http://127.0.0.1:3470/panel" && emptyOpt.warnings.length > 0 && !emptyOpt.els.notice.hidden, "page panel_url 空值回退默认+告警非静默");
const noOpt = await runPage({});
ok(noOpt.els.panel.src === "http://127.0.0.1:3470/panel" && noOpt.warnings.length === 0 && noOpt.els.notice.hidden, "page panel_url 未设置静默用默认");

// ④ modelgw 覆盖:magpie.json 优先级高于 gw.json(覆盖 worker alias);断开回退原值
const state = join(T, "state");
mkdirSync(state, { recursive: true });
const gwPath = join(state, "gw.json");
const magpiePath = join(state, "magpie.json");
const baseGw = {
  port: 3470,
  default_alias: "worker",
  aliases: {
    worker: { base: "http://127.0.0.1:3425/v1", key: "", model: "auto/deepseek-flash", class: "m", transport: "gateway" },
    local: { base: "http://127.0.0.1:8081/v1", key: "", model: "local", class: "s", transport: "local" },
  },
};
writeFileSync(gwPath, JSON.stringify(baseGw));
writeFileSync(magpiePath, JSON.stringify({ baseUrl: "http://127.0.0.1:3425/v1", apiKey: "magpie-cospi", model: "magpie/group/omlx-mimo" }));
const over = ensureGwConfig(gwPath, magpiePath);
ok(over.aliases.worker.model === "magpie/group/omlx-mimo" && over.aliases.worker.key === "magpie-cospi" && over.aliases.worker.base === "http://127.0.0.1:3425/v1", "magpie.json 覆盖 worker alias 模型/地址/key");
ok(over.aliases.local.model === "local", "其他 alias 不受覆盖影响");
rmSync(magpiePath);
const restored = ensureGwConfig(gwPath, magpiePath);
ok(restored.aliases.worker.model === "auto/deepseek-flash" && restored.aliases.worker.key === "", "断开(magpie.json 移除)回退 gw.json 原值");
writeFileSync(magpiePath, "{bad json");
const savedErr = console.error; console.error = () => {};
const fallback = ensureGwConfig(gwPath, magpiePath);
console.error = savedErr;
ok(fallback.aliases.worker.model === "auto/deepseek-flash", "坏 magpie.json 忽略并回退(不崩 daemon)");

// ⑤ magpie 真装(issue#133):临时 HOME + 假 bun 跑 `magpie plugin add`/`magpie ls`。
// 假 bun 不启动插件宿主(不下载真 bun),但 agent 前置解析走 magpie 本身:缺入口/TS 语法错会真炸。
// 假 bun 看不到宿主侧 OpenCode 插件调用(那由上面的 exports/main 静态牙与暂存清单断言守)。
const magpieOk = spawnSync("magpie", ["--version"], { encoding: "utf8" }).status === 0;
if (!magpieOk) {
  console.log("skip magpie 真装(本机未安装 magpie;静态牙仍生效)");
} else {
  const home = mkdtempSync(join(tmpdir(), "cospi-magpie-home-"));
  try {
    mkdirSync(join(home, ".cospi"), { recursive: true });
    writeFileSync(
      join(home, ".cospi", "magpie.json"),
      JSON.stringify({ baseUrl: "http://127.0.0.1:3425/v1", apiKey: "magpie-cospi", model: "magpie/group/omlx-mimo" }),
    );
    const fakeBun = join(home, "fake-bun");
    writeFileSync(fakeBun, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeBun, 0o755);
    const env = { ...process.env, HOME: home, MAGPIE_BUN: fakeBun };
    const add = spawnSync("magpie", ["plugin", "add", pkgDir], { encoding: "utf8", env, timeout: 30_000 });
    const addOut = `${add.stdout ?? ""}${add.stderr ?? ""}`;
    ok(add.status === 0 && addOut.includes("✓ added") && !addOut.includes("didn't load"), "magpie plugin add 本地路径安装成功且无 didn't load");
    const ls = spawnSync("magpie", ["ls"], { encoding: "utf8", env, timeout: 30_000 });
    const lsOut = `${ls.stdout ?? ""}${ls.stderr ?? ""}`;
    ok(!lsOut.includes("didn't load"), "magpie ls 无 agent plugin didn't load");
    ok(/^\s*cospi\s/m.test(lsOut), "magpie ls 检测到 cospi 行(锚点 ~/.cospi)");
    // issue#138 acceptance: `magpie cospi <model>` writes ~/.cospi/magpie.json; `magpie cospi default` resets to `{}` → gw.json fallback.
    const set = spawnSync("magpie", ["cospi", "test/model"], { encoding: "utf8", env, timeout: 30_000 });
    const written = JSON.parse(readFileSync(join(home, ".cospi", "magpie.json"), "utf8"));
    ok(set.status === 0 && written.model === "test/model", `magpie cospi <model> 写入 ~/.cospi/magpie.json(model=${written.model})`);
    const reset = spawnSync("magpie", ["cospi", "default"], { encoding: "utf8", env, timeout: 30_000 });
    const resetJson = JSON.parse(readFileSync(join(home, ".cospi", "magpie.json"), "utf8"));
    ok(reset.status === 0 && resetJson && typeof resetJson === "object" && !resetJson.model, `magpie cospi default 断开后无 model 覆盖(残余:${JSON.stringify(resetJson)})`);
    const gwHome = join(home, "gw");
    mkdirSync(gwHome, { recursive: true });
    writeFileSync(join(gwHome, "gw.json"), JSON.stringify(baseGw));
    const errs = [];
    const origErr = console.error;
    console.error = (...a) => errs.push(a.join(" "));
    try {
      const resetCfg = ensureGwConfig(join(gwHome, "gw.json"), join(home, ".cospi", "magpie.json"));
      ok(resetCfg.aliases.worker.model === baseGw.aliases.worker.model && errs.length === 0, "magpie cospi default 后 modelgw 静默回退 gw.json(空对象不当坏文件)");
    } finally {
      console.error = origErr;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  // 真 bun 可用时再跑一遍插件宿主加载(动态验证不被当 OpenCode 插件调用)。
  const findBun = () => {
    const which = spawnSync("which", ["bun"], { encoding: "utf8" });
    if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
    const root = join(homedir(), ".cache", "magpie", "bun");
    if (!existsSync(root)) return null;
    for (const name of readdirSync(root)) {
      const p = join(root, name, "magpie-bun");
      if (existsSync(p)) return p;
    }
    return null;
  };
  const realBun = findBun();
  if (!realBun) {
    console.log("skip magpie 真装(真 bun):插件宿主加载未实测(静态牙仍生效)");
  } else {
    const home = mkdtempSync(join(tmpdir(), "cospi-magpie-home-"));
    try {
      mkdirSync(join(home, ".cospi"), { recursive: true });
      const env = { ...process.env, HOME: home, MAGPIE_BUN: realBun };
      const add = spawnSync("magpie", ["plugin", "add", pkgDir], { encoding: "utf8", env, timeout: 30_000 });
      const ls = spawnSync("magpie", ["ls"], { encoding: "utf8", env, timeout: 30_000 });
      const out = `${add.stdout ?? ""}${add.stderr ?? ""}${ls.stdout ?? ""}${ls.stderr ?? ""}`;
      const loadedPath = join(home, ".config", "magpie", "plugin-loaded.json");
      const loaded = existsSync(loadedPath) ? JSON.parse(readFileSync(loadedPath, "utf8")) : null;
      const loadErr = loaded?.plugins?.some((p) => p.error);
      ok(!out.includes("didn't load") && !loadErr, "magpie 真装(真 bun)插件宿主加载无错误");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}
rmSync(T, { recursive: true, force: true });
if (fails) { console.error(`magpie-plugin: ${fails} 项失败`); process.exit(1); }
console.log("magpie-plugin: 全链路 ✓");
