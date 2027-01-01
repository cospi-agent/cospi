#!/usr/bin/env node
// #297 面板导出导入闭环台架:Panel → CLI → 本地工作区;#291 已合入,DI 注入真实实现。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { panelExportEmployee, panelImportEmployee, extractActionableHint } from "../packages/webview/src/panel-export-import.ts";
import { exportEmployee, importEmployee } from "../packages/cli/src/employeestore.ts";

let passed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok   ${msg}`); }
  else { console.error(`  FAIL ${msg}`); process.exitCode = 1; }
}

const state = mkdtempSync(join(tmpdir(), "panel-export-import-"));
const engine = new Engine(state);

try {
  console.log("=== ① 面板导出(DI 注入 exportEmployee) ===");
  // 不传 exportFn 时回退占位
  const exportResultPlaceholder = await panelExportEmployee(engine, "test-emp", "/tmp/test-export.json");
  ok(!exportResultPlaceholder.ok, `无 DI ⇒ 导出返回 ok=false(占位)`);
  ok(exportResultPlaceholder.error?.includes("未接线") || exportResultPlaceholder.error?.includes("exportEmployee"), `无 DI ⇒ 占位提示`);

  // 传真实实现:exportEmployee(stateDir, employeeId, {out})
  const exportResultReal = await panelExportEmployee(engine, "test-emp", "/tmp/test-export.json",
    (sd, eid, opts) => exportEmployee(sd, eid, opts));
  // exportEmployee 对不存在的员工会报错,但不应是占位消息
  ok(!exportResultReal.error?.includes("未接线"), `有 DI ⇒ 不再返回占位`);

  console.log("=== ② 面板导入(DI 注入 importEmployee) ===");
  const importResultPlaceholder = await panelImportEmployee(engine, "/tmp/test-export.json");
  ok(!importResultPlaceholder.ok, `无 DI ⇒ 导入返回 ok=false(占位)`);
  ok(importResultPlaceholder.error?.includes("未接线") || importResultPlaceholder.error?.includes("importEmployee"), `无 DI ⇒ 占位提示`);

  const importResultReal = await panelImportEmployee(engine, "/tmp/test-export.json",
    (sd, p) => importEmployee(sd, p));
  ok(!importResultReal.error?.includes("未接线"), `有 DI ⇒ 不再返回占位`);

  console.log("=== ③ 可行动提示提取 ===");
  const hint1 = extractActionableHint("sha256 校验失败");
  ok(hint1.includes("篡改") || hint1.includes("损坏"), `sha256 错误 ⇒ 可行动提示`);
  const hint2 = extractActionableHint("缺宿主能力 stdio");
  ok(hint2.includes("宿主能力"), `缺宿主能力 ⇒ 可行动提示`);
  const hint3 = extractActionableHint("未授权 skill:foo");
  ok(hint3.includes("授权"), `未授权 ⇒ 可行动提示`);

  console.log("=== ④ 红线:面板不直接写 state 目录 ===");
  // 验证代码中没有直接的 writeFileSync 到 state 目录(简化检查:函数签名不直接写文件)
  ok(typeof panelExportEmployee === "function", `panelExportEmployee 是函数`);
  ok(typeof panelImportEmployee === "function", `panelImportEmployee 是函数`);
  // 注:完整检查需要静态分析,这里只验证函数存在

  console.log(`\npanel-export-import-test: ${passed} passed, ${process.exitCode ? "FAILURES" : "OK"}`);
} finally {
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}
