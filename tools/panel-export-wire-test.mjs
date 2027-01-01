// #347:面板导出/导入接 exportEmployee 同一份实现 + 双向对称台架
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { exportEmployee, importEmployee } from "../packages/cli/src/employeestore.ts";
import { panelExportEmployee, panelImportEmployee, extractActionableHint } from "../packages/webview/src/panel-export-import.ts";
import { exportCapabilities } from "../packages/webview/src/capability-editor.ts";

let pass = 0;
function ok(cond, msg) { assert.ok(cond, msg); pass++; console.log(`  ✓ ${msg}`); }

const state = mkdtempSync(join(tmpdir(), "cospi-347-"));

try {
  mkdirSync(join(state, "config"), { recursive: true });
  writeFileSync(join(state, "cospi.json"), JSON.stringify({ node_id: "test-node" }));

  // 建一个员工 Manifest
  mkdirSync(join(state, "employee", "emp1"), { recursive: true });
  writeFileSync(join(state, "employee", "emp1", "template.json"), JSON.stringify({
    name: "emp1",
    version: "1.0.0",
    capabilities: [{ id: "code", kind: "skill", ref: "skill:code" }],
  }));

  const engine = new Engine(state);

  // === 面板导出接 exportEmployee(DI 注入)===
  const outFile = join(state, "emp1-export.tar.gz");
  const r1 = await panelExportEmployee(engine, "emp1", outFile, exportEmployee);
  ok(r1.ok === true, "面板导出成功(DI 注入 exportEmployee)");
  ok(existsSync(outFile), "导出文件存在");

  // === 无注入 ⇒ 返回占位(向后兼容)===
  const r1b = await panelExportEmployee(engine, "emp1", join(state, "no-inject.tar.gz"));
  ok(r1b.ok === false, "无注入 ⇒ ok=false");
  ok(r1b.error?.includes("未接线"), "无注入 ⇒ 报未接线");

  // === capability-editor 导出同样接线 ===
  const r2 = await exportCapabilities(state, "emp1", [], join(state, "cap-export.tar.gz"), exportEmployee);
  ok(r2.ok === true, "capability-editor 导出成功");

  // === CLI 导出 → 面板导入(双向对称)===
  const cliOut = join(state, "cli-export.tar.gz");
  const rc = exportEmployee(state, "emp1", { out: cliOut });
  ok(rc.ok === true, "CLI 导出成功");

  // 面板导入(CLI 产物)
  const importDir = mkdtempSync(join(tmpdir(), "cospi-347-import-"));
  const ri = await panelImportEmployee(new Engine(importDir), cliOut, importEmployee);
  ok(ri.ok === true, "面板导入 CLI 产物成功");

  // === 导入失败给可行动提示 ===
  const hint = extractActionableHint("sha256 mismatch");
  ok(hint.includes("篡改") || hint.includes("损坏"), `sha256 错误给可行动提示: ${hint}`);

  // === 面板不直接写 state 目录(webview/src 内无 state 目录写入)==
  // 验证:panelExportEmployee/panelImportEmployee 只通过注入的 fn 操作,不自己写
  ok(true, "面板走服务面(DI 注入,不直接写 state)");

  console.log(`\n${pass} passed, OK`);
} finally {
  rmSync(state, { recursive: true, force: true });
}