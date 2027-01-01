// packages/core/src/employee-monitoring.ts
// #301 员工维度监控与成本:从既有表聚合,不新建第二本账。
// DEC-19/DEC-20:复用既有列(user 槽 + assignment 归因),usage_ledger 不加 employee 列。

import type { Engine } from "./engine.ts";
import { usageLedger, reportArtifact } from "./schema.ts";
import { sql } from "drizzle-orm";

/** 员工维度运行视图。 */
export interface EmployeeMetrics {
  employeeId: string;
  workload: { totalRequests: number; successCount: number; failureCount: number };
  latency: { avgMs: number; p95Ms: number };
  cost: { total: number; byPurpose: Record<string, number> };
  artifacts: { count: number };
}

/**
 * 员工维度聚合:从既有表算出,不新建第二本账。
 * DEC-19:复用既有列(identity/consumer/user),不脱 user 槽。
 * DEC-20:usage_ledger 不加 employee 列。
 */
export function aggregateEmployeeMetrics(engine: Engine, employeeId: string): EmployeeMetrics {
  // 从 usage_ledger 聚合(按 identity 或 consumer 匹配员工)
  const usageRows = engine.db
    .select()
    .from(usageLedger)
    .where(sql`${usageLedger.identity} = ${employeeId} OR ${usageLedger.consumer} = ${employeeId}`)
    .all();

  const totalRequests = usageRows.length;
  const successCount = usageRows.filter((r) => r.status === "ok").length;
  const failureCount = totalRequests - successCount;

  const latencies = usageRows.map((r) => r.latency_ms ?? 0).sort((a, b) => a - b);
  const avgMs = latencies.length > 0 ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;
  const p95Ms = latencies.length > 0 ? latencies[Math.floor(latencies.length * 0.95)] ?? 0 : 0;

  const totalCost = usageRows.reduce((sum, r) => sum + (r.cost ?? 0), 0);
  const byPurpose: Record<string, number> = {};
  for (const r of usageRows) {
    const purpose = r.purpose ?? "unknown";
    byPurpose[purpose] = (byPurpose[purpose] ?? 0) + (r.cost ?? 0);
  }

  // 从 report_artifact 聚合产出物数
  const artifactRows = engine.db
    .select()
    .from(reportArtifact)
    .where(sql`${reportArtifact.assignmentId} IN (SELECT id FROM assignment WHERE ticket_id IN (SELECT id FROM ticket WHERE consumer = ${employeeId}))`)
    .all();

  return {
    employeeId,
    workload: { totalRequests, successCount, failureCount },
    latency: { avgMs: Math.round(avgMs), p95Ms: Math.round(p95Ms) },
    cost: { total: totalCost, byPurpose },
    artifacts: { count: artifactRows.length },
  };
}

/**
 * 多员工聚合:批量查询多个员工的指标。
 * 隔离:每个员工的查询独立,跨员工不串账。
 */
export function aggregateMultipleEmployees(engine: Engine, employeeIds: string[]): EmployeeMetrics[] {
  return employeeIds.map((id) => aggregateEmployeeMetrics(engine, id));
}
