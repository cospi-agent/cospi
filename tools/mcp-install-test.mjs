// 安装态 MCP 单面守卫(issue#37 + issue#151):stdio 门面退场后,daemon HTTP POST /v1/mcp 是唯一 MCP 工具面。
// 本测试守「安装态/生成工程没有 stdio 门面残影 + 发布包集合 == PUBLISH_ORDER(10 包)」:
//   ① 工程 package.json 的 dependencies/devDependencies/overrides(及 package-lock、node_modules 若存在)无已退场的门面包;
//   ② config/mcp.json(若存在)可解析:无自指向 `cospi` 条目、无 stdio `command/args` 条目、只认 url 形 + env:/${} 引用;
//   ③ --staged <dir>(缺省 /tmp/cospi-publish,存在才验):暂存发布包集合 == PUBLISH_ORDER,无 cospi-mcp。
// 用法:node tools/mcp-install-test.mjs [工程根](缺省 /tmp/demo) [--staged <dir>]
// 真 HTTP /v1/mcp 行为(initialize/tools/list/tools/call + 405/401)由 tools/mcp-smoke-test.mjs 与 CI e2e 覆盖。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PUBLISH_ORDER } from "./publish-order.mjs";

let home = "/tmp/demo";
let staged = "/tmp/cospi-publish";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--staged") {
    staged = resolve(argv[++i] ?? "");
    continue;
  }
  if (!argv[i].startsWith("--")) home = resolve(argv[i]);
}
home = resolve(home);

const failures = [];
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures.push(name);
    console.error(`  ✗ ${name}`);
  }
};
const retiredMcp = ["@cospi", "mcp"].join("/");

// ① 工程依赖面:stdio 门面包已退场(不得被 create/升级重新声明或钉住)
const pkgPath = join(home, "package.json");
ok(existsSync(pkgPath), `工程存在 package.json: ${pkgPath}`);
if (existsSync(pkgPath)) {
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.overrides ?? {}) };
  ok(!(retiredMcp in all), "工程声明/overrides 无已退场的 stdio 门面包(#151)");
  const lockPath = join(home, "package-lock.json");
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    ok(!(`node_modules/${retiredMcp}` in (lock.packages ?? {})), "lockfile 无已退场的 stdio 门面包(#151)");
  }
  const nmPath = join(home, "node_modules", ...retiredMcp.split("/"));
  ok(!existsSync(nmPath), "node_modules 无已退场的 stdio 门面包(#151)");
}

// ② config/mcp.json 形制闸(平台 MCP 资源清单;自指向/stdio 形一律不留)
const cfgPath = join(home, "config", "mcp.json");
ok(existsSync(cfgPath), "工程存在 config/mcp.json(平台 MCP 资源清单)");
if (existsSync(cfgPath)) {
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  ok(!("cospi" in (cfg.mcpServers ?? {})), "config/mcp.json 无自指向 cospi 条目(自引用被拒)");
  let urlOnly = true;
  let envOnly = true;
  for (const [, s] of Object.entries(cfg.mcpServers ?? {})) {
    if (!s || typeof s !== "object" || typeof s.url !== "string" || s.url === "" || "command" in s || "args" in s) urlOnly = false;
    for (const [, hv] of Object.entries(s?.headers ?? {})) {
      if (!(hv === "" || String(hv).startsWith("env:") || String(hv).startsWith("${"))) envOnly = false;
    }
  }
  ok(urlOnly, "config/mcp.json 条目只认 streamable-HTTP url 形(无 stdio command/args)");
  ok(envOnly, "config/mcp.json headers 凭据只走 env:/${} 引用(不落明文)");
}

// ③ 暂存发布集合(存在才验):== PUBLISH_ORDER(10 包),无 cospi-mcp
if (existsSync(staged)) {
  const names = [];
  for (const d of readdirSync(staged)) {
    const p = join(staged, d, "package.json");
    if (!existsSync(p)) continue;
    const m = JSON.parse(readFileSync(p, "utf8"));
    if (typeof m.name === "string" && m.name.startsWith("@cospi/")) names.push(m.name);
  }
  const want = PUBLISH_ORDER.map((p) => `@cospi/${p}`);
  ok(!names.includes(retiredMcp), "暂存发布集合无已退场的 stdio 门面包(#151)");
  ok(
    JSON.stringify(names.sort()) === JSON.stringify(want.sort()),
    `暂存发布集合 == PUBLISH_ORDER(${want.length} 包): 实得 ${names.length} 个`,
  );
}

if (failures.length) {
  console.error(`mcp-install-test: 失败 ${failures.length} 项`);
  process.exit(1);
}
console.log("mcp-install-test: 安装态单面守卫 ✓");
