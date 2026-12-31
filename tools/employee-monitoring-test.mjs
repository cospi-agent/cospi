#!/usr/bin/env node
// #301 员工维度监控与成本台架:从既有表聚合,跨员工不串账,隔离正确。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { aggregateEmployeeMetrics, aggregateMultipleEmployees } from "../packages/core/src/employee-monitoring.ts";
import { usageLedger } from "../packages/core/src/schema.ts";

let passed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok   ${msg}`); }
  else { console.error(`  FAIL ${msg}`); process.exitCode = 1; }
}

const state = mkdtempSync(join(tmpdir(), "employee-monitoring-"));
const engine = new Engine(state);

try {
  console.log("=== ① 员工维度聚合:从既有表算出 ===");
  // 插入测试用量数据
  const now = new Date().toISOString();
  engine.db.insert(usageLedger).values([
    { gw_request_id: "req-1", ts: now, identity: "emp-a", consumer: "emp-a", purpose: "work", status: "ok", latency_ms: 100, cost: 1.5 },
    { gw_request_id: "req-2", ts: now, identity: "emp-a", consumer: "emp-a", purpose: "work", status: "ok", latency_ms: 200, cost: 2.0 },
    { gw_request_id: "req-3", ts: now, identity: "emp-a", consumer: "emp-a", purpose: "test", status: "error", latency_ms: 50, cost: 0.5 },
  ]).run();

  const metrics = aggregateEmployeeMetrics(engine, "emp-a");
  ok(metrics.workload.totalRequests === 3, `总请求数=3(got ${metrics.workload.totalRequests})`);
  ok(metrics.workload.successCount === 2, `成功数=2(got ${metrics.workload.successCount})`);
  ok(metrics.workload.failureCount === 1, `失败数=1(got ${metrics.workload.failureCount})`);
  ok(metrics.cost.total === 4.0, `总成本=4.0(got ${metrics.cost.total})`);
  ok(metrics.cost.byPurpose.work === 3.5, `work 用途成本=3.5(got ${metrics.cost.byPurpose.work})`);
  ok(metrics.cost.byPurpose.test === 0.5, `test 用途成本=0.5(got ${metrics.cost.byPurpose.test})`);

  console.log("=== ② 多员工聚合:批量查询 ===");
  // 插入第二个员工的数据
  engine.db.insert(usageLedger).values([
    { gw_request_id: "req-4", ts: now, identity: "emp-b", consumer: "emp-b", purpose: "work", status: "ok", latency_ms: 150, cost: 1.0 },
  ]).run();

  const multi = aggregateMultipleEmployees(engine, ["emp-a", "emp-b"]);
  ok(multi.length === 2, `多员工聚合返回 2 条(got ${multi.length})`);
  ok(multi[0].employeeId === "emp-a", `第一个是 emp-a`);
  ok(multi[1].employeeId === "emp-b", `第二个是 emp-b`);
  ok(multi[0].workload.totalRequests === 3, `emp-a 请求数=3`);
  ok(multi[1].workload.totalRequests === 1, `emp-b 请求数=1`);

  console.log("=== ③ 隔离正确:A 员工读不到 B 员工的数据 ===");
  const metricsA = aggregateEmployeeMetrics(engine, "emp-a");
  const metricsB = aggregateEmployeeMetrics(engine, "emp-b");
  ok(metricsA.workload.totalRequests === 3, `emp-a 看到自己的 3 条`);
  ok(metricsB.workload.totalRequests === 1, `emp-b 看到自己的 1 条`);
  ok(metricsA.cost.total !== metricsB.cost.total, `A 和 B 成本不同(不串账)`);

  console.log("=== ④ 不新建第二本账:复用既有列 ===");
  // 验证 usage_ledger 没有新增 employee 列(简化检查:表结构不变)
  const columns = engine.db.$client.prepare("PRAGMA table_info(usage_ledger)").all();
  const hasEmployeeColumn = columns.some((c) => c.name === "employee");
  ok(!hasEmployeeColumn, `usage_ledger 无 employee 列(DEC-20)`);

  console.log(`\nemployee-monitoring-test: ${passed} passed, ${process.exitCode ? "FAILURES" : "OK"}`);
} finally {
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}
