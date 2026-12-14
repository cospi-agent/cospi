/** Router chat history lives in the same sqlite file as the engine (auditable, archived later by agent-git). */
export class RouterStore {
    db;
    constructor(db) {
        this.db = db;
        db.exec(`CREATE TABLE IF NOT EXISTS router_message(
      session_id TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      ts         TEXT NOT NULL,
      PRIMARY KEY(session_id, seq)
    )`);
    }
    append(sessionId, role, content) {
        // seq=MAX+1 的前提(§49/issue#9 P3):单写者(daemon 唯一写入方、SQLite 单连接串行)——多写者并发前必须换序列生成。
        const next = this.db
            .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM router_message WHERE session_id = ?")
            .get(sessionId).n;
        this.db
            .prepare("INSERT INTO router_message(session_id, seq, role, content, ts) VALUES(?,?,?,?,?)")
            .run(sessionId, next, role, content, new Date().toISOString());
    }
    /** Last `limit` messages, chronological. */
    history(sessionId, limit = 30) {
        const rows = this.db
            .prepare("SELECT role, content, ts FROM router_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?")
            .all(sessionId, limit);
        return rows.reverse();
    }
}
