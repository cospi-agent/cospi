import { schema, eq, sql, desc, type Db } from "@cospi/core";

export interface RouterMessage {
  role: "user" | "assistant";
  content: string;
  ts: string;
}

/** Router chat history lives in the same sqlite file as the engine (auditable, archived later by agent-git). */
export class RouterStore {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
    db.$client.exec(`CREATE TABLE IF NOT EXISTS router_message(
      session_id TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      ts         TEXT NOT NULL,
      PRIMARY KEY(session_id, seq)
    )`); // ⚠ 不可移植点
  }

  append(sessionId: string, role: RouterMessage["role"], content: string): void {
    // seq=MAX+1 的前提(§49/issue#9 P3):单写者(daemon 唯一写入方、SQLite 单连接串行)——多写者并发前必须换序列生成。
    const row = this.db
      .select({ n: sql<number>`COALESCE(MAX(${schema.routerMessage.seq}), 0) + 1` })
      .from(schema.routerMessage)
      .where(eq(schema.routerMessage.session_id, sessionId))
      .get();
    const next = row!.n; // 聚合查询恒有一行
    this.db
      .insert(schema.routerMessage)
      .values({ session_id: sessionId, seq: next, role, content, ts: new Date().toISOString() })
      .run();
  }

  /** Last `limit` messages, chronological. */
  history(sessionId: string, limit = 30): RouterMessage[] {
    const rows = this.db
      .select({ role: schema.routerMessage.role, content: schema.routerMessage.content, ts: schema.routerMessage.ts })
      .from(schema.routerMessage)
      .where(eq(schema.routerMessage.session_id, sessionId))
      .orderBy(desc(schema.routerMessage.seq))
      .limit(limit)
      .all() as unknown as RouterMessage[];
    return rows.reverse();
  }
}
