#!/usr/bin/env node
// 能力矩阵事实表生成器:
// 直接从代码真源抽取事实并生成 `docs/capabilities.generated.md`,文档正文只引用本生成物,不手抄派生数。
// 数据真源:
//   1) `tools/publish-order.mjs` + `packages/*/package.json` (发布包拓扑序)
//   2) `packages/plugin/src/index.ts` + `manager.ts` + `packages/core/src/perms.ts` + `plugins/*.ts` (插件 manifest / inspect 能力面)
//   3) `packages/cli/src/main.ts` (CLI 命令注册表)
//   4) `packages/core/src/engine.ts` (`DEFAULT_STAGE_TRANSITIONS` 状态转移表)
//   5) `packages/core/src/schema.ts` (SQLite / Drizzle 数据表结构)
//   6) `packages/cli/src/routes.ts` (`WEB_MCP_TOOLS` 单面登记表)
//   7) `packages/webview/ui/src/App.tsx` (控制面板 `<TabsList>` 页签清单)
//   8) `tools/*-test.mjs` + `.github/workflows/ci.yml` (可执行规格台架清单)
//
// 用法:
//   node tools/gen-capabilities.mjs           # 生成并写入 docs/capabilities.generated.md
//   node tools/gen-capabilities.mjs --check   # 校验磁盘产物是否与代码真源一致(漂移即退出 1)
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PUBLISH_ORDER } from "./publish-order.mjs";

const root = new URL("..", import.meta.url).pathname;
export const OUTPUT_REL = "docs/capabilities.generated.md";

const read = (rel) => readFileSync(join(root, rel), "utf8");

/** 1. 发布包拓扑序 */
export function extractPackages() {
  return PUBLISH_ORDER.map((dir) => {
    const pkg = JSON.parse(read(`packages/${dir}/package.json`));
    return {
      dir: `packages/${dir}`,
      name: pkg.name ?? `@cospi/${dir}`,
      description: String(pkg.description ?? "").trim(),
    };
  });
}

/** 2. 插件 manifest / inspect 能力面与内置插件 */
export function extractPluginSurface() {
  const pluginIndex = read("packages/plugin/src/index.ts");
  const managerSrc = read("packages/plugin/src/manager.ts");
  const permsSrc = read("packages/core/src/perms.ts");

  const extractStringArray = (src, constName) => {
    const m = src.match(new RegExp(`export const ${constName}[^=]*=\\s*\\[([\\s\\S]*?)\\]`));
    if (!m) return [];
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  };

  const hostCapabilities = extractStringArray(pluginIndex, "HOST_CAPABILITIES");
  const manifestVersion = Number(pluginIndex.match(/export const MANIFEST_VERSION\s*=\s*(\d+)/)?.[1] ?? 0);
  const channelManifestVersion = Number(pluginIndex.match(/export const CHANNEL_MANIFEST_VERSION\s*=\s*(\d+)/)?.[1] ?? 0);

  const domains = extractStringArray(permsSrc, "DOMAINS");
  const roles = extractStringArray(permsSrc, "ROLES");
  const legacyPermissions = extractStringArray(permsSrc, "PERMISSIONS");

  const roleDomainsBlock = permsSrc.match(/export const ROLE_DOMAINS[\s\S]*?=\s*\{([\s\S]*?)\n\};/)?.[1] ?? "";
  const roleDomains = {};
  for (const m of roleDomainsBlock.matchAll(/^\s*([a-z_]+)\s*:\s*\[([^\]]*)\]/gm)) {
    roleDomains[m[1]] = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  }

  // PluginEntry 接口字段(cospi plugin inspect 核验的 manifest 声明字段)
  const entryBlock = managerSrc.match(/export interface PluginEntry\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  const manifestFields = [];
  for (const m of entryBlock.matchAll(/^\s*([a-z_][a-z0-9_]*)\??\s*:\s*([^;]+);/gm)) {
    manifestFields.push({ field: m[1], type: m[2].trim().replace(/\s+/g, " ") });
  }

  // 主仓内置插件
  const builtinPlugins = readdirSync(join(root, "plugins"))
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => {
      const src = read(`plugins/${f}`);
      const channelName = src.match(/api\.channel\(\{\s*name:\s*"([^"]+)"/)?.[1] ?? "-";
      const mv = src.match(/manifest_version:\s*(\d+)/)?.[1] ?? "-";
      return { file: `plugins/${f}`, channel: channelName, manifestVersion: mv };
    });

  return {
    hostCapabilities,
    manifestVersion,
    channelManifestVersion,
    domains,
    roles,
    roleDomains,
    legacyPermissions,
    manifestFields,
    builtinPlugins,
  };
}

/** 3. CLI 顶层命令注册表 */
export function extractCliCommands() {
  const mainSrc = read("packages/cli/src/main.ts");
  const start = mainSrc.indexOf('switch (cmd ?? (process.stdin.isTTY ? "tui" : ""))');
  if (start < 0) return [];
  const end = mainSrc.indexOf("\n}\n", start);
  const block = mainSrc.slice(start, end > start ? end : start + 6000);

  const commands = [];
  let pendingAliases = [];
  for (const line of block.split(/\r?\n/)) {
    const cm = line.match(/^\s*case\s+"([^"]+)":/);
    if (cm) {
      pendingAliases.push(cm[1]);
      continue;
    }
    if (pendingAliases.length && /\b(cmd[A-Za-z0-9_]+)\s*\(/.test(line)) {
      const handler = line.match(/\b(cmd[A-Za-z0-9_]+)\s*\(/)?.[1] ?? "";
      for (const name of pendingAliases) commands.push({ name, handler });
      pendingAliases = [];
    } else if (pendingAliases.length && /^\s*break;/.test(line)) {
      for (const name of pendingAliases) commands.push({ name, handler: "-" });
      pendingAliases = [];
    }
  }
  return commands;
}

/** 4. Engine 出厂状态转移表(DEFAULT_STAGE_TRANSITIONS) */
export function extractStageTransitions() {
  const engineSrc = read("packages/core/src/engine.ts");
  const block = engineSrc.match(/export const DEFAULT_STAGE_TRANSITIONS[\s\S]*?=\s*\{([\s\S]*?)\n\};/)?.[1] ?? "";
  const rows = [];
  for (const m of block.matchAll(/^\s*([a-z_]+)\s*:\s*\[([^\]]*)\]/gm)) {
    const targets = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    rows.push({ from: m[1], to: targets });
  }
  return rows;
}

/** 5. SQLite / Drizzle 表结构(packages/core/src/schema.ts) */
export function extractSchemaTables() {
  const schemaSrc = read("packages/core/src/schema.ts");
  const tables = [];
  const re = /export const (\w+)\s*=\s*sqliteTable\(\s*"([^"]+)",\s*\{([\s\S]*?)\n\s*\}(?:\s*,|\s*\))/g;
  for (const m of schemaSrc.matchAll(re)) {
    const symbol = m[1];
    const table = m[2];
    const body = m[3];
    const columns = [];
    for (const cm of body.matchAll(/^\s*([a-zA-Z0-9_]+)\s*:\s*(?:text|integer|real|blob)\(([^)]*)\)/gm)) {
      const explicit = cm[2].match(/^"([^"]+)"/)?.[1];
      columns.push(explicit ?? cm[1]);
    }
    tables.push({ symbol, table, columns });
  }
  return tables;
}

/** 6. MCP HTTP 单面登记工具(packages/cli/src/routes.ts WEB_MCP_TOOLS) */
export function extractMcpTools() {
  const routesSrc = read("packages/cli/src/routes.ts");
  const block = routesSrc.match(/const WEB_MCP_TOOLS[\s\S]*?=\s*\[([\s\S]*?)\n\];/)?.[1] ?? "";
  const tools = [];
  // 按顶级对象块拆分(不依赖属性声明顺序)
  const chunks = block.split(/\n  \{\n/).slice(1);
  for (const raw of chunks) {
    const body = raw.split(/\n  \},/)[0] ?? raw;
    const name = body.match(/\bname:\s*"([^"]+)"/)?.[1];
    if (!name) continue;
    const title = body.match(/\btitle:\s*"([^"]+)"/)?.[1] ?? "-";
    const write = body.match(/\bwrite:\s*(true|false)/)?.[1] === "true";
    const scopesMatch = body.match(/\bscopes:\s*\[([^\]]*)\]/);
    const scopes = scopesMatch ? [...scopesMatch[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
    const skillLevel = body.match(/\bskillLevel:\s*"([^"]+)"/)?.[1] ?? "";
    tools.push({ name, title, write, scopes, skillLevel });
  }
  return tools;
}

/** 7. Webview 控制面板 Tabs(packages/webview/ui/src/App.tsx) */
export function extractPanelTabs() {
  const appSrc = read("packages/webview/ui/src/App.tsx");
  const block = appSrc.match(/<TabsList>([\s\S]*?)<\/TabsList>/)?.[1] ?? "";
  const tabs = [];
  for (const m of block.matchAll(/(\{[^}]*\?\s*)?<TabsTrigger\s+value="([^"]+)">([^<]+)<\/TabsTrigger>/g)) {
    const condRaw = (m[1] ?? "").trim();
    let condition = "常驻";
    if (condRaw.includes("approvals")) condition = "条件渲染(full 视图且有审批数据时)";
    else if (condRaw.includes("admin")) condition = "条件渲染(仅 admin scope)";
    else if (condRaw) condition = "条件渲染";
    tabs.push({ value: m[2], label: m[3].trim(), condition });
  }
  return tabs;
}

/** 8. CI 已登记可执行规格测试链(tools/*-test.mjs) */
export function extractSpecTests() {
  const ci = read(".github/workflows/ci.yml");
  const files = readdirSync(join(root, "tools"))
    .filter((f) => f.endsWith("-test.mjs"))
    .sort();
  return files.filter((f) => ci.includes(`node tools/${f}`));
}

const escCell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function generateCapabilitiesMarkdown() {
  const packages = extractPackages();
  const plugin = extractPluginSurface();
  const cliCommands = extractCliCommands();
  const stageTransitions = extractStageTransitions();
  const tables = extractSchemaTables();
  const mcpTools = extractMcpTools();
  const panelTabs = extractPanelTabs();
  const specTests = extractSpecTests();

  const lines = [
    "<!-- AUTO-GENERATED FILE — DO NOT EDIT MANUALLY. -->",
    "<!-- Run `node tools/gen-capabilities.mjs` to regenerate; CI checks drift via `--check`. -->",
    "",
    "# 能力事实矩阵（自动生成）",
    "",
    "> 本文件由 `tools/gen-capabilities.mjs` 直接从代码真源抽取生成，**禁止手工修改**。文档正文引用事实与能力清单时统一指回本页锚点，避免手抄数字与名称腐化。",
    "",
    "## 目录",
    "",
    "- [发布包拓扑序](#packages)",
    "- [插件 Manifest 与能力面](#plugin-manifest)",
    "- [CLI 命令注册表](#cli-commands)",
    "- [Engine 状态转移表](#stage-transitions)",
    "- [SQLite / Drizzle 数据表结构](#schema-tables)",
    "- [MCP HTTP 单面登记工具](#mcp-tools)",
    "- [控制面板页签清单](#panel-tabs)",
    "- [可执行规格台架清单](#spec-tests)",
    "",
    "<a id=\"packages\"></a>",
    "## 发布包拓扑序",
    "",
    "真源：`tools/publish-order.mjs`（`PUBLISH_ORDER`）与各 `packages/*/package.json`。",
    "",
    "| 序号 | 目录 | npm 包名 | 说明 |",
    "| --- | --- | --- | --- |",
    ...packages.map((p, i) => `| ${i + 1} | \`${p.dir}\` | \`${p.name}\` | ${escCell(p.description || "-")} |`),
    "",
    "<a id=\"plugin-manifest\"></a>",
    "## 插件 Manifest 与能力面",
    "",
    "真源：`packages/plugin/src/index.ts`、`packages/plugin/src/manager.ts`、`packages/core/src/perms.ts`、`plugins/`。",
    "",
    `- **Manifest 版本**：\`MANIFEST_VERSION = ${plugin.manifestVersion}\` · 渠道输出契约 \`CHANNEL_MANIFEST_VERSION = ${plugin.channelManifestVersion}\``,
    `- **宿主能力词表（\`HOST_CAPABILITIES\`）**：${plugin.hostCapabilities.map((c) => `\`${c}\``).join(" / ")}`,
    `- **七域词表（\`DOMAINS\`）**：${plugin.domains.map((d) => `\`${d}\``).join(" / ")}`,
    `- **兼容老权限词表（\`PERMISSIONS\`）**：${plugin.legacyPermissions.map((p) => `\`${p}\``).join(" / ")}`,
    "",
    "### 角色域模板（`ROLE_DOMAINS`）",
    "",
    "| 角色（`role`） | 默认授予域（`env` 恒由 manifest 声明决定） |",
    "| --- | --- |",
    ...plugin.roles.map((r) => `| \`${r}\` | ${(plugin.roleDomains[r] ?? []).map((d) => `\`${d}\``).join(", ")} |`),
    "",
    "### `PluginEntry` Manifest 声明字段（`cospi plugin inspect` 核验面）",
    "",
    "| 字段 | 类型 |",
    "| --- | --- |",
    ...plugin.manifestFields.map((f) => `| \`${f.field}\` | \`${escCell(f.type)}\` |`),
    "",
    "### 主仓内置插件（`plugins/`）",
    "",
    "| 文件 | 渠道名 | 输出契约 `manifest_version` |",
    "| --- | --- | --- |",
    ...plugin.builtinPlugins.map((p) => `| \`${p.file}\` | \`${p.channel}\` | \`${p.manifestVersion}\` |`),
    "",
    "<a id=\"cli-commands\"></a>",
    "## CLI 命令注册表",
    "",
    "真源：`packages/cli/src/main.ts` 顶层命令分发 `switch`。",
    "",
    "| 命令 | 入口函数 |",
    "| --- | --- |",
    ...cliCommands.map((c) => `| \`cospi ${c.name}\` | \`${c.handler}\` |`),
    "",
    "<a id=\"stage-transitions\"></a>",
    "## Engine 状态转移表",
    "",
    "真源：`packages/core/src/engine.ts`（`DEFAULT_STAGE_TRANSITIONS`；运行时可由 `<stateDir>/config/stages.json` 整表覆盖）。",
    "",
    "| 当前阶段（`from`） | 允许目标阶段（`to`） |",
    "| --- | --- |",
    ...stageTransitions.map((r) => `| \`${r.from}\` | ${r.to.map((t) => `\`${t}\``).join(", ")} |`),
    "",
    "<a id=\"schema-tables\"></a>",
    "## SQLite / Drizzle 数据表结构",
    "",
    "真源：`packages/core/src/schema.ts`（`sqliteTable` 声明）。",
    "",
    "| 表名 | Schema 符号 | 字段 |",
    "| --- | --- | --- |",
    ...tables.map((t) => `| \`${t.table}\` | \`${t.symbol}\` | ${t.columns.map((c) => `\`${c}\``).join(", ")} |`),
    "",
    "<a id=\"mcp-tools\"></a>",
    "## MCP HTTP 单面登记工具",
    "",
    "真源：`packages/cli/src/routes.ts`（`WEB_MCP_TOOLS`，daemon `POST /v1/mcp` 无状态单面）。",
    "",
    "| 工具名 | 标题 | admin 写闸（`write`） | 附加 scope / skillLevel 约束 |",
    "| --- | --- | --- | --- |",
    ...mcpTools.map((t) => {
      const gate = [
        t.scopes.length ? `scopes: ${t.scopes.join("/")}` : "",
        t.skillLevel ? `skillLevel: ${t.skillLevel}` : "",
      ].filter(Boolean).join("; ") || "-";
      return `| \`${t.name}\` | ${escCell(t.title)} | ${t.write ? "yes" : "no"} | ${escCell(gate)} |`;
    }),
    "",
    "<a id=\"panel-tabs\"></a>",
    "## 控制面板页签清单",
    "",
    "真源：`packages/webview/ui/src/App.tsx`（`<TabsList>` 内联声明）。",
    "",
    "| `value` | 显示名 | 渲染条件 |",
    "| --- | --- | --- |",
    ...panelTabs.map((t) => `| \`${t.value}\` | ${escCell(t.label)} | ${escCell(t.condition)} |`),
    "",
    "<a id=\"spec-tests\"></a>",
    "## 可执行规格台架清单",
    "",
    "真源：`.github/workflows/ci.yml` 与 `tools/*-test.mjs`（由 `tools/ci-test-manifest.mjs` 双向守卫）。",
    "",
    ...specTests.map((f) => `- \`tools/${f}\``),
    "",
  ];

  return lines.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const checkMode = process.argv.includes("--check");
  const outPath = join(root, OUTPUT_REL);
  const generated = generateCapabilitiesMarkdown();
  if (checkMode) {
    if (!existsSync(outPath)) {
      console.error(`gen-capabilities: ✗ 缺少生成物 ${OUTPUT_REL}(运行 \`node tools/gen-capabilities.mjs\` 生成)`);
      process.exit(1);
    }
    const existing = readFileSync(outPath, "utf8");
    if (existing !== generated) {
      console.error(`gen-capabilities: ✗ ${OUTPUT_REL} 与代码真源不一致(请运行 \`node tools/gen-capabilities.mjs\` 重新生成并提交)`);
      process.exit(1);
    }
    console.log(`gen-capabilities: clean(${OUTPUT_REL} 与代码真源字节一致)`);
  } else {
    writeFileSync(outPath, generated, "utf8");
    console.log(`gen-capabilities: wrote ${OUTPUT_REL}`);
  }
}
