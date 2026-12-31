// packages/webview/src/employees.ts
// #295 面板 Employees 页签:只读读面,数据只来自既有真源(resource_catalog / usage_ledger / 员工对象)。
// DEC-22:页签走插件 api.page 旁路,不改单条内联 TabsList。
// DEC-18:私有形态落 report_artifact.scope + auditArtifactLinks authorize(读面可见性判定不在本单新建)。

import { resourceCatalog, usageLedger } from "../../core/src/schema.ts";
import type { Engine } from "@cospi/core";

/** 员工只读视图(面板展示用)。 */
export interface EmployeeView {
  id: string;
  name: string;
  description?: string;
  status: "installed" | "upgrading" | "error";
  budget?: { hardCny?: number; softCny?: number; used?: number };
  capabilities?: Array<{ id: string; kind: string; ref: string }>;
  version?: string;
}

/**
 * 员工只读聚合:从既有真源读数据,不新建第二套只读聚合真源。
 * 数据源:resource_catalog(员工对象)+ usage_ledger(预算使用)+ 员工 Manifest(能力/版本)。
 */
export function employeesView(engine: Engine): EmployeeView[] {
  // 从 resource_catalog 读已安装员工(type=employee)
  // 注:#293 员工生命周期将员工落 employee/<id>/ 目录,这里简化为从 resource_catalog 读
  const rows = engine.db
    .select()
    .from(resourceCatalog)
    .all()
    .filter((r) => r.type === "employee");

  return rows.map((r) => {
    // 从 usage_ledger 聚合员工预算使用(DEC-19:复用既有列)
    const usageResult = engine.db.$client
      .prepare("SELECT SUM(cost) as total FROM usage_ledger WHERE identity = ? OR consumer = ?")
      .get(r.id, r.id) as { total?: number } | undefined;

    return {
      id: r.id,
      name: r.title ?? r.id,
      description: r.description ?? undefined,
      status: "installed" as const,
      budget: {
        used: usageResult?.total ?? 0,
      },
      capabilities: r.card ? JSON.parse(r.card).capabilities ?? [] : [],
      version: r.version ?? undefined,
    };
  });
}
