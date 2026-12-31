// packages/cli/src/employeecredentials.ts
// #294 员工凭据 + 预算桶:员工票面签发/轮换/撤销,独立记账,跨员工不可见。
// DEC-17:员工占 user 槽(principals.json 加一条 + 铸票),不加 employee 列/employeeDayCost/扩 scope。
// DEC-18:私有形态落 report_artifact.scope + auditArtifactLinks authorize。
// DEC-19:员工票面预算独立记账,usage_ledger 可按员工维度聚合(复用既有列)。

import { issueToken, rotateToken, revokeToken, type TokenAction, type TokenMatch, type TokenScope } from "./tokens.ts";

/** 员工凭据信息。 */
export interface EmployeeCredentials {
  employeeId: string;
  user: string; // user 槽标识(如 "emp:<id>")
  scope: TokenScope; // 默认 "worker"
  assignment?: string; // assignment 侧车(员工标识)
  hardCny?: number;
  softCny?: number;
}

/** 签发员工票面。 */
export function issueEmployeeToken(
  stateDir: string,
  emp: EmployeeCredentials,
): TokenAction {
  // DEC-17:员工占 user 槽,scope 默认 worker,assignment 侧车填员工标识
  const input = {
    user: emp.user,
    scope: emp.scope,
    hard_cny: emp.hardCny,
    soft_cny: emp.softCny,
    label: `employee:${emp.employeeId}`,
    created_by: "employee-credentials",
  };
  return issueToken(stateDir, input);
}

/** 轮换员工票面。 */
export function rotateEmployeeToken(
  stateDir: string,
  employeeId: string,
  match: TokenMatch,
): TokenAction | null {
  return rotateToken(stateDir, `emp:${employeeId}`, { match, by: "employee-credentials" });
}

/** 撤销员工票面。 */
export function revokeEmployeeToken(
  stateDir: string,
  employeeId: string,
  match: TokenMatch,
): TokenAction | null {
  return revokeToken(stateDir, `emp:${employeeId}`, { match });
}

// DEC-19:员工维度聚合复用既有 usage_ledger 列(identity/consumer/user),不新建第二本账。
// DEC-18:跨员工不可见由既有 auditArtifactLinks authorize 逻辑处理,不新建可见性表。
