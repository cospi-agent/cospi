import { DatabaseSync } from "node:sqlite";

export function openDb(file: string, opts: { readOnly?: boolean } = {}): DatabaseSync {
  const db = new DatabaseSync(file, opts.readOnly ? { readOnly: true } : {});
  if (opts.readOnly) {
    db.exec("PRAGMA busy_timeout=5000;");
    return db;
  }
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
  migrate(db);
  return db;
}

export function migrate(db: DatabaseSync): void {
  db.exec(`
  CREATE TABLE IF NOT EXISTS trigger_msg (
    id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT NOT NULL,
    channel TEXT, sender TEXT, text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ticket (
    id TEXT PRIMARY KEY, created_ts TEXT NOT NULL, updated_ts TEXT NOT NULL,
    stage TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL,
    user TEXT NOT NULL, channel TEXT NOT NULL, origin_trigger TEXT,
    model_alias TEXT NOT NULL DEFAULT 'worker', env_tier TEXT NOT NULL DEFAULT 'l0',
    repo TEXT, report TEXT, report_ts TEXT
  );
  CREATE TABLE IF NOT EXISTS assignment (
    id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id),
    created_ts TEXT NOT NULL, started_ts TEXT, ended_ts TEXT,
    status TEXT NOT NULL, cwd TEXT, session_dir TEXT, pid INTEGER,
    result TEXT, error TEXT,
    tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS stage_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL,
    stage TEXT NOT NULL, ts TEXT NOT NULL, note TEXT
  );
  CREATE TABLE IF NOT EXISTS effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
    payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, next_ts TEXT NOT NULL, last_error TEXT
  );
  CREATE TABLE IF NOT EXISTS domain_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
    type TEXT NOT NULL, subject TEXT, data TEXT
  );
  CREATE TABLE IF NOT EXISTS usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT, gw_request_id TEXT NOT NULL, ts TEXT NOT NULL,
    user TEXT, channel TEXT, purpose TEXT, ticket TEXT, assignment TEXT,
    provider TEXT, model_id TEXT, model_class TEXT,
    tokens_in INTEGER, tokens_out INTEGER, cache_read INTEGER, reasoning INTEGER,
    transport TEXT, status TEXT, latency_ms INTEGER, http_status INTEGER,
    cost REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS trigger_queue (
    id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
    key TEXT, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    verdict TEXT, verdict_by TEXT, ticket_id TEXT, next_ts TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_trigger_pending ON trigger_queue(status, next_ts);
  CREATE INDEX IF NOT EXISTS idx_assign_ticket ON assignment(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_ledger_ticket ON usage_ledger(ticket);
  CREATE INDEX IF NOT EXISTS idx_ledger_user_day ON usage_ledger(user, ts);
  CREATE INDEX IF NOT EXISTS idx_effects_due ON effects(status, next_ts);
  CREATE TABLE IF NOT EXISTS exec_leases (
    id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id),
    executor TEXT NOT NULL, created_ts TEXT NOT NULL, expires_ts TEXT NOT NULL,
    assignment_id TEXT, status TEXT NOT NULL DEFAULT 'active'
  );
  CREATE INDEX IF NOT EXISTS idx_lease_ticket ON exec_leases(ticket_id, status);
  CREATE INDEX IF NOT EXISTS idx_lease_expiry ON exec_leases(status, expires_ts);
  CREATE TABLE IF NOT EXISTS exec_health (
    executor TEXT PRIMARY KEY, last_seen TEXT NOT NULL
  );
  -- M14 身份基座(§33.2):委托人 + 多对一身份映射 + 一次性认领码。
  CREATE TABLE IF NOT EXISTS person (
    id TEXT PRIMARY KEY, display TEXT, role TEXT NOT NULL DEFAULT 'user', created_ts TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS identity (
    provider TEXT NOT NULL, external_id TEXT NOT NULL, person_id TEXT,
    note TEXT, claimed_ts TEXT, revoked_ts TEXT,
    PRIMARY KEY (provider, external_id)
  );
  CREATE INDEX IF NOT EXISTS idx_identity_person ON identity(person_id);
  CREATE TABLE IF NOT EXISTS claim_code (
    code TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL,
    created_ts TEXT NOT NULL, expires_ts TEXT NOT NULL, used_ts TEXT
  );
  `);
  // 旧库加列:CREATE IF NOT EXISTS 不补新字段,PRAGMA 探测后补。
  const cols = db.prepare("PRAGMA table_info(ticket)").all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "repo")) db.exec("ALTER TABLE ticket ADD COLUMN repo TEXT");
  // M11 拉取面:external 派单提示 / 能力声明 / 尝试计数;两本账 basis 列。
  if (!cols.some((c) => c.name === "exec_hint")) {
    db.exec("ALTER TABLE ticket ADD COLUMN exec_hint TEXT");
    db.exec("ALTER TABLE ticket ADD COLUMN caps TEXT");
    db.exec("ALTER TABLE ticket ADD COLUMN exec_attempts INTEGER NOT NULL DEFAULT 0");
  }
  // M12 排障链:票种 / 票级硬顶 / 结构化报告 / 人回合堆栈。
  if (!cols.some((c) => c.name === "kind")) {
    db.exec("ALTER TABLE ticket ADD COLUMN kind TEXT");
    db.exec("ALTER TABLE ticket ADD COLUMN budget_calls INTEGER");
    db.exec("ALTER TABLE ticket ADD COLUMN budget_tokens INTEGER");
    db.exec("ALTER TABLE ticket ADD COLUMN report_json TEXT");
    db.exec("ALTER TABLE ticket ADD COLUMN human TEXT");
  }
  const lcols = db.prepare("PRAGMA table_info(usage_ledger)").all() as unknown as { name: string }[];
  if (!lcols.some((c) => c.name === "basis")) {
    db.exec("ALTER TABLE usage_ledger ADD COLUMN basis TEXT NOT NULL DEFAULT 'settled'");
  }
  // M14:票面委托人(未映射=null,降权语义由呈现/检索侧执法)。
  if (!cols.some((c) => c.name === "person")) db.exec("ALTER TABLE ticket ADD COLUMN person TEXT");
  // M15:输出侧隔离(§33.5)——默认 owner,群内只发摘要;public 才允许全文外发。
  if (!cols.some((c) => c.name === "visibility")) db.exec("ALTER TABLE ticket ADD COLUMN visibility TEXT NOT NULL DEFAULT 'owner'");
  // M16 外部同步(§43):origin=外部来源引用(github:owner/repo#N),双来源归并/回写定位用。
  if (!cols.some((c) => c.name === "origin")) db.exec("ALTER TABLE ticket ADD COLUMN origin TEXT");
  // issue#13 资产版本票面记录:asset_sha=资产 commit SHA(CAS),asset_dirty=工作区脏标;dirty 闸按档执法。
  if (!cols.some((c) => c.name === "asset_sha")) {
    db.exec("ALTER TABLE ticket ADD COLUMN asset_sha TEXT");
    db.exec("ALTER TABLE ticket ADD COLUMN asset_dirty INTEGER NOT NULL DEFAULT 0");
  }
  // effects.once_key=幂等键:出站回写同一逻辑效果至多一行,失败重试复用原行(回写失败重试不重复生效)。
  const ec = db.prepare("PRAGMA table_info(effects)").all() as unknown as { name: string }[];
  if (!ec.some((c) => c.name === "once_key")) {
    db.exec("ALTER TABLE effects ADD COLUMN once_key TEXT");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_effects_once ON effects(once_key) WHERE once_key IS NOT NULL");
  }
  // M18 07 单(§46):破坏性四档 + review 换执行体 + dry-run 状态机(plan/awaiting/approved/rejected)。
  if (!cols.some((c) => c.name === "destructive")) db.exec("ALTER TABLE ticket ADD COLUMN destructive TEXT NOT NULL DEFAULT 'readonly'");
  if (!cols.some((c) => c.name === "review_of")) db.exec("ALTER TABLE ticket ADD COLUMN review_of TEXT");
  if (!cols.some((c) => c.name === "dryrun")) db.exec("ALTER TABLE ticket ADD COLUMN dryrun TEXT");
}
