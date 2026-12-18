// issue#119 审计同留痕:MCP 工具调用(含被拒)入 domain_events——mcp.tool_called / mcp.tool_denied,
// 载荷带 tool/scope/user,主体 user:<user> 与 REST 侧 token.* 事件同表同形,消费端零特判。
// 写口只在 <stateDir>/cospi.db 已在(daemon 建库)时开,不替 daemon 建库;审计写失败绝不拖垮工具面
// (daemon 日志 fan-out 同纪律)。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openDb, schema, type Db } from "@cospi/core";

let db: Db | undefined;

export interface McpAuditData {
  tool: string;
  scope: string | null;
  user: string | null;
  /** 拒因(如 requires scope: admin|panel|chat / 401 文案);放行调用无此字段。 */
  reason?: string;
}

export function auditMcp(stateDir: string, type: "mcp.tool_called" | "mcp.tool_denied", data: McpAuditData): void {
  try {
    if (db === undefined) {
      const file = join(stateDir, "cospi.db");
      if (!existsSync(file)) return; // 门面先于 daemon 起步:无库不落痕,不建库
      db = openDb(file);
    }
    db.insert(schema.domainEvents)
      .values({ ts: new Date().toISOString(), type, subject: data.user ? `user:${data.user}` : null, data: JSON.stringify(data) })
      .run();
  } catch {
    /* 审计写失败不拖垮工具面 */
  }
}
