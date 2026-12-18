// issue#132 验收:@cospi/magpie-plugin 定位=magpie agent 适配 + page 加载 cospi panel;
// cospi 侧 modelgw 读 ~/.cospi/magpie.json 全局覆盖(worker alias),断开回退原值。
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, connect } from "../packages/magpie-plugin/agent.ts";
import { ensureGwConfig } from "../packages/modelgw/src/config-local.ts";

const T = mkdtempSync(join(tmpdir(), "cospi-magpie-test-"));
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };

// ① package.json:agent 入口 + page(旧 exports["./server"] 清除)
const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "packages", "magpie-plugin", "package.json"), "utf8"));
ok(pkg.magpie?.agent === "./agent.js", "package.json 声明 magpie.agent=./agent.js");
ok(pkg.magpie?.page?.file === "page/index.html" && pkg.magpie?.page?.title, "package.json 声明 magpie.page");
ok(pkg.magpie?.options?.panel_url === "http://127.0.0.1:3470/panel", "page 默认 panel_url 可配");
ok(!pkg.exports?.["./server"], "旧资源导出入口 exports[./server] 已移除");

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
rmSync(T, { recursive: true, force: true });
if (fails) { console.error(`magpie-plugin: ${fails} 项失败`); process.exit(1); }
console.log("magpie-plugin: 全链路 ✓");
