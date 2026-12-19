import { schema, eq, sql, desc, type Db } from "@cospi/core";

export interface RouterMessage {
  role: "user" | "assistant";
  content: string;
  ts: string;
}

/**
 * Router chat history lives in the same sqlite file as the engine (auditable, archived later by agent-git).
 * 会话按 (person, session) 复合键分命名空间(§33.5 对等隔离):HTTP 默认会话名 default 不再把
 * 所有人的对话并进同一段历史;person 缺省(未认领主体)按发送方 user 归 "legacy:<user>:" 命名空间
 * (issue#155 洞②:不再让同组未认领的不同人共用同一个 legacy 桶)。
 */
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

  /** 复合键 (person, session) = `(person ?? "legacy:<user>") + ":" + session`,进 session_id 列,表结构零迁移。
   *  issue#155 洞②:未认领主体(person 缺省)按发送方 user 分桶——同组两个未认领的人不再互相可见/共用上下文。 */
  private static key(person: string | undefined, session: string, user?: string): string {
    return `${person ?? (user ? `legacy:${user}` : "legacy")}:${session}`;
  }

  append(person: string | undefined, session: string, role: RouterMessage["role"], content: string, user?: string): void {
    const sessionId = RouterStore.key(person, session, user);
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

  /** Last `limit` messages of one (person, session) namespace, chronological (unbound: per sender user). */
  history(person: string | undefined, session: string, limit = 30, user?: string): RouterMessage[] {
    const sessionId = RouterStore.key(person, session, user);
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
