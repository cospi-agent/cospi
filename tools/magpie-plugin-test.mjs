// issue#132 验收:@cospi/magpie-plugin 定位=magpie agent 适配 + page 加载 cospi panel;
// cospi 侧 modelgw 读 ~/.cospi/magpie.json 全局覆盖(worker alias),断开回退原值。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agent, connect } from "../packages/magpie-plugin/agent.js";
import { ensureGwConfig } from "../packages/modelgw/src/config-local.ts";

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
ok(agent.dir === "~/.cospi" && agent.config === "~/.cospi/magpie.json" && agent.format === "json" && agent.model === "model", "agent 检测锚点与配置键");
const conn = connect({ gateway: { v1: "http://127.0.0.1:3425/v1", key: "magpie-cospi" } });
ok(conn.baseUrl === "http://127.0.0.1:3425/v1" && conn.apiKey === "magpie-cospi", "connect 返回 baseUrl/apiKey");

// ③ page:HTML 含 panel iframe;app.js 按 options.panel_url 设置 src(非法值回退默认)
const pageHtml = readFileSync(join(import.meta.dirname, "..", "packages", "magpie-plugin", "page", "index.html"), "utf8");
ok(pageHtml.includes('id="panel"') && pageHtml.includes("<iframe") && pageHtml.includes("_magpie/bridge.js"), "page 含 panel iframe 与 bridge");
const appSrc = readFileSync(join(import.meta.dirname, "..", "packages", "magpie-plugin", "page", "app.js"), "utf8");
const runPage = async (opts) => {
  const els = { panel: { src: "" }, open: { href: "" }, url: { textContent: "" } };
  const ctx = {
    globalThis: { magpie: { options: { get: async () => opts } } },
    document: { getElementById: (id) => els[id] },
    URL,
  };
  // document 同时挂到全局,匹配页面脚本里的 document 引用
  ctx.document = ctx.document;
  const vm = await import("node:vm");
  vm.runInNewContext(appSrc, ctx);
  await new Promise((r) => setTimeout(r, 0));
  return els;
};
const withOpt = await runPage({ panel_url: "http://127.0.0.1:9999/panel" });
ok(withOpt.panel.src === "http://127.0.0.1:9999/panel" && withOpt.open.href === withOpt.panel.src, "page 按 options.panel_url 加载 panel");
const badOpt = await runPage({ panel_url: "javascript:alert(1)" });
ok(badOpt.panel.src === "http://127.0.0.1:3470/panel", "page panel_url 非法协议回退默认");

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
