#!/usr/bin/env node
// 能力矩阵生成物守卫单测:
// 1) 校验 8 组代码真源抽取器均非空且含关键不变量;
// 2) 校验 `docs/capabilities.generated.md` 与当前代码真源字节一致(漂移即红)。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  extractCliCommands,
  extractMcpTools,
  extractPackages,
  extractPanelTabs,
  extractPluginSurface,
  extractSchemaTables,
  extractSpecTests,
  extractStageTransitions,
} from "./gen-capabilities.mjs";

const root = new URL("..", import.meta.url).pathname;

// 1. 发布包拓扑序与 PUBLISH_ORDER 一致(core 第一、cli 最后)
const pkgs = extractPackages();
assert.ok(pkgs.length > 0, "packages should be non-empty");
assert.equal(pkgs[0].name, "@cospi/core");
assert.equal(pkgs[pkgs.length - 1].name, "@cospi/cli");

// 2. 插件能力面与内置插件
const plugin = extractPluginSurface();
assert.ok(plugin.hostCapabilities.includes("long-connection"));
assert.ok(plugin.domains.includes("ticket"));
assert.ok(plugin.roles.includes("channel"));
assert.ok(plugin.manifestFields.some((f) => f.field === "requires_host"));
assert.ok(plugin.builtinPlugins.some((p) => p.file === "plugins/webapp.ts"));
assert.ok(plugin.builtinPlugins.some((p) => p.file === "plugins/console.ts"));

// 3. CLI 命令表
const cmds = extractCliCommands();
assert.ok(cmds.some((c) => c.name === "create"));
assert.ok(cmds.some((c) => c.name === "plugin"));
assert.ok(cmds.some((c) => c.name === "doctor"));

// 4. Engine 状态转移表
const stages = extractStageTransitions();
assert.ok(stages.some((s) => s.from === "open" && s.to.includes("queued")));
assert.ok(stages.some((s) => s.from === "ready" && s.to.includes("reopened")));

// 5. SQLite / Drizzle 表结构
const tables = extractSchemaTables();
assert.ok(tables.some((t) => t.table === "ticket" && t.columns.includes("stage")));
assert.ok(tables.some((t) => t.table === "usage_ledger" && t.columns.includes("basis")));

// 6. MCP 单面工具
const mcpTools = extractMcpTools();
assert.ok(mcpTools.some((t) => t.name === "ticket_query"));
assert.ok(mcpTools.some((t) => t.name === "skill_run"));

// 7. 控制面板 Tabs
const tabs = extractPanelTabs();
assert.ok(tabs.some((t) => t.value === "board"));
assert.ok(tabs.some((t) => t.value === "identity"));

// 8. 可执行规格测试链
const specs = extractSpecTests();
assert.ok(specs.includes("docs-anchor-test.mjs"));
assert.ok(specs.includes("spec-anchor-test.mjs"));
assert.ok(specs.includes("gen-capabilities-test.mjs"));

// 9. 生成物与磁盘字节一致(--check 模式)
const out = execFileSync(process.execPath, [join(root, "tools", "gen-capabilities.mjs"), "--check"], { encoding: "utf8" });
assert.match(out, /gen-capabilities: clean/);

console.log(`gen-capabilities-test: clean(${pkgs.length} 包 / ${cmds.length} 命令 / ${stages.length} 阶段 / ${tables.length} 表 / ${mcpTools.length} MCP 工具 / ${tabs.length} 面板页签)`);
