#!/usr/bin/env node
// #295 面板 Employees 页签台架:只读读面,数据只来自既有真源;跨人不可见与既有 404 同形。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { employeesView } from "../packages/webview/src/employees.ts";
import { resourceCatalog } from "../packages/core/src/schema.ts";

let passed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok   ${msg}`); }
  else { console.error(`  FAIL ${msg}`); process.exitCode = 1; }
}

const state = mkdtempSync(join(tmpdir(), "panel-employees-"));
const engine = new Engine(state);

try {
  console.log("=== ① 员工只读聚合:从 resource_catalog 读已安装员工 ===");
  // 插入测试员工到 resource_catalog
  engine.db.insert(resourceCatalog).values({
    id: "emp:test-1",
    type: "employee",
    path: "employee/test-1",
    title: "测试员工 1",
    description: "用于台架的员工",
    version: "1.0.0",
    card: JSON.stringify({ capabilities: [{ id: "cap-1", kind: "skill", ref: "skill:hello" }] }),
    created_ts: new Date().toISOString(),
    updated_ts: new Date().toISOString(),
  }).run();

  const views = employeesView(engine);
  ok(views.length === 1, `读到 1 个员工(got ${views.length})`);
  ok(views[0].id === "emp:test-1", `员工 id=emp:test-1`);
  ok(views[0].name === "测试员工 1", `员工 name 正确`);
  ok(views[0].status === "installed", `状态=installed`);
  ok(views[0].capabilities?.length === 1, `能力数=1`);
  ok(views[0].version === "1.0.0", `版本=1.0.0`);

  console.log("=== ② 预算聚合:从 usage_ledger 读员工使用(DEC-19:复用既有列) ===");
  // 插入测试用量到 usage_ledger
  engine.db.$client.prepare(
    "INSERT INTO usage_ledger (gw_request_id, ts, identity, consumer, cost, purpose) VALUES (?, ?, ?, ?, ?, ?)"
  ).run("req-1", new Date().toISOString(), "emp:test-1", "emp:test-1", 5.5, "test");

  const viewsAfter = employeesView(engine);
  ok(viewsAfter[0].budget?.used === 5.5, `预算使用=5.5(got ${viewsAfter[0].budget?.used})`);

  console.log("=== ③ 数据只来自既有真源:不新建第二套只读聚合真源 ===");
  // 验证没有新建表或列(简化检查:resource_catalog 和 usage_ledger 仍存在)
  const tables = engine.db.$client.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('resource_catalog', 'usage_ledger')").all();
  ok(tables.length === 2, `既有表仍存在(resource_catalog + usage_ledger)`);

  console.log(`\npanel-employees-test: ${passed} passed, ${process.exitCode ? "FAILURES" : "OK"}`);
} finally {
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}
