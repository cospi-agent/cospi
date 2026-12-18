// 安装态 MCP 门面验收(issue#37):发布包只交付 dist/(npm 装完不存在 src/main.ts),
// 因此「按新工程生成的 config/mcp.json 起得来门面」才是真判据。本测试做三件事:
//   ① 读工程根 config/mcp.json,把它声明的 command/args 按工程根 cwd 解析成实际入口(和 MCP 客户端同款解析);
//   ② 断言入口存在、是 .js(不是 .ts:node 不给 node_modules 里的 .ts 剥类型)、且 @cospi/mcp 已随工程装上;
//   ③ 真 spawn 该入口,跑 initialize + tools/list,断言窄门工具面(=DESIGN §4.2 登记表 stdio 行)。
// 用法:node tools/mcp-install-test.mjs [工程根](缺省 /tmp/demo)。回环 mock 不需要真 daemon。
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { spawn } from "node:child_process";

const home = resolve(process.argv[2] ?? "/tmp/demo");
const failures = [];
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures.push(name);
    console.error(`  ✗ ${name}`);
  }
};

const cfgPath = join(home, "config", "mcp.json");
if (!existsSync(cfgPath)) {
  console.error(`FAIL: 没有 ${cfgPath}(先在该工程根跑 cospi create)`);
  process.exit(1);
}
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const server = cfg.mcpServers?.cospi;
if (!server) {
  console.error("FAIL: config/mcp.json 缺 mcpServers.cospi");
  process.exit(1);
}
const args = server.args ?? [];
const entryRel = args.find((a) => String(a).includes("@cospi/mcp"));
if (!entryRel) {
  console.error(`FAIL: args 里没有 @cospi/mcp 入口:${JSON.stringify(args)}`);
  process.exit(1);
}

// ① 入口解析:工程根相对路径 + 工程根为 cwd(与真实 MCP 客户端一致)
const entry = isAbsolute(entryRel) ? entryRel : resolve(home, entryRel);
console.log(`① mcp.json 入口(工程根解析): ${entryRel}`);
ok(!isAbsolute(entryRel), "入口相对工程根解析(不写死绝对路径)");
ok(entryRel.endsWith(".js"), `入口必须是发布态 .js(发布包不含 src/):${entryRel}`);
ok(existsSync(entry), `入口文件存在:${entryRel}`);
if (existsSync(entry)) ok(statSync(entry).isFile(), "入口是普通文件");

// ② 工程依赖面:@cospi/mcp 随工程安装才谈得上「安装态可跑」
const pkgPath = join(home, "node_modules", "@cospi", "mcp", "package.json");
ok(existsSync(pkgPath), "工程内装有 @cospi/mcp(create 的 devDependencies 生效)");
if (existsSync(pkgPath)) {
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const dot = typeof pkg.exports === "string" ? pkg.exports : (pkg.exports?.["."] ?? "");
  const def = typeof dot === "object" ? String(dot.default ?? "") : String(dot);
  ok(def.includes("dist/"), `@cospi/mcp exports 指 dist:${def || "(无)"}`);
}

// ③ 真起进程:initialize + tools/list
const child = spawn(process.execPath, [entry], { cwd: home, env: { ...process.env, COSPI_HOME: home }, stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
let buf = "";
let listDone = false;
let seq = 0;

function finish(code) {
  if (listDone) return;
  listDone = true;
  child.stdin.end();
  child.kill();
  for (const t of pending.values()) clearTimeout(t);
  if (code === 0 && failures.length === 0) console.log("mcp-install-test: 安装态门面起得来,窄门工具在册 ✓");
  else console.error(`mcp-install-test: 失败 ${failures.length} 项${code !== undefined ? ` · exit ${code}` : ""}`);
  process.exit(code ?? 1);
}

child.stdout.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return finish(undefined);
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const settle = pending.get(msg.id);
      pending.delete(msg.id);
      settle(msg);
    }
  }
});
child.on("exit", (code) => {
  if (!listDone) finish(code ?? 1);
});

const rpc = (method, params, id) => {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, 15000);
    pending.set(id, (m) => {
      clearTimeout(t);
      resolve(m);
    });
  });
};

setTimeout(() => finish(undefined), 30000);

(async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ci", version: "0" } }, ++seq);
  ok(init?.result?.serverInfo?.name === "cospi", `initialize 握手:${JSON.stringify(init ?? {}).slice(0, 120)}`);
  await rpc("notifications/initialized", {}, ++seq);
  const list = await rpc("tools/list", {}, ++seq);
  const names = (list?.result?.tools ?? []).map((t) => t.name).sort();
  ok(JSON.stringify(names) === JSON.stringify(["format_get", "format_list", "skill_list", "skill_run", "submit_task", "task_status", "usage_query", "wiki_search"]), `tools/list 返回窄门工具面(登记表 stdio 行):${names.join(",") || "(空)"}`);
  finish(0);
})();
