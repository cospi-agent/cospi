#!/usr/bin/env node
// #296 能力组合编辑器台架:选择→校验→预览→导出闭环 + 冲突点名 + 越权写入被拒。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { listCapabilities, validateCapabilities, previewCapabilities, checkAuthorizationWriteAttempt } from "../packages/webview/src/capability-editor.ts";
import { resourceCatalog } from "../packages/core/src/schema.ts";

let passed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok   ${msg}`); }
  else { console.error(`  FAIL ${msg}`); process.exitCode = 1; }
}

const state = mkdtempSync(join(tmpdir(), "capability-editor-"));
const engine = new Engine(state);

try {
  console.log("=== ① 能力选择器数据源:从 resource_catalog 读,不另建清单 ===");
  // 插入测试能力到 resource_catalog
  engine.db.insert(resourceCatalog).values([
    { id: "skill-a", type: "skill", path: "skills/a.md", title: "Skill A", created_ts: new Date().toISOString(), updated_ts: new Date().toISOString() },
    { id: "skill-b", type: "skill", path: "skills/b.md", title: "Skill B", created_ts: new Date().toISOString(), updated_ts: new Date().toISOString() },
    { id: "mcp-c", type: "mcp", path: "mcp/c.json", title: "MCP C", created_ts: new Date().toISOString(), updated_ts: new Date().toISOString() },
  ]).run();

  const caps = listCapabilities(engine);
  ok(caps.length === 3, `读到 3 个能力(got ${caps.length})`);
  ok(caps[0].kind === "skill", `第一个是 skill`);
  ok(caps[2].kind === "mcp", `第三个是 mcp`);

  console.log("=== ② 实时校验:冲突点名到具体条目 ===");
  const selected = [
    { id: "dup", kind: "skill", ref: "skill:dup-v1" },
    { id: "dup", kind: "skill", ref: "skill:dup-v2" }, // 冲突:同一能力两个版本
  ];
  const validation = validateCapabilities(engine, selected);
  ok(!validation.ok, `校验失败(有冲突)`);
  ok(validation.conflicts.includes("dup"), `冲突点名到 dup`);

  console.log("=== ③ 预览:展示最终解析出的引用集与落点位置 ===");
  const preview = previewCapabilities([
    { id: "skill-a", kind: "skill", ref: "skill:a" },
    { id: "mcp-c", kind: "mcp", ref: "mcp:c" },
  ]);
  ok(preview.refs.length === 2, `预览 2 个引用`);
  ok(preview.refs[0] === "skill:a", `第一个引用=skill:a`);
  ok(preview.landing[0].includes("employee/<id>/resources"), `落点包含 employee/<id>/resources`);

  console.log("=== ④ 红线:面板不能直接改授权 ===");
  const authCheck = checkAuthorizationWriteAttempt();
  ok(!authCheck.ok, `授权写入被拒`);
  ok(authCheck.reason.includes("resource_grant"), `拒因包含 resource_grant`);
  ok(authCheck.reason.includes("cospi grant"), `引导到 cospi grant`);

  console.log(`\ncapability-editor-test: ${passed} passed, ${process.exitCode ? "FAILURES" : "OK"}`);
} finally {
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}
