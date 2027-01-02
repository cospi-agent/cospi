// 数据库对接层(ORM):openDb 吐 drizzle 实例(同步语义)——数据面查询一律走 query builder,
// 换底层库(如 PostgreSQL)只换驱动与本文件 DDL。不可移植点(仅此三类,调用处标 ⚠):
//   1) PRAGMA;2) DDL(建表/索引,F5 之类虚拟表);3) 事务括号(BEGIN IMMEDIATE 等)——走 db.$client 裸通道。
// issue#74 驱动适配层:node:sqlite 不再是本文件硬依赖——SqliteDriver 是极薄同步面(exec/prepare),
// node:sqlite 只是默认本地实现(sqlite-node.ts);内存驱动与 Durable Object `ctx.storage.sql` 同形可注入。
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import * as schema from "./schema.ts";

export type SqlParam = string | number | bigint | Uint8Array | null;

/** 极薄同步语句面(node:sqlite 与 DO storage.sql 同构)。 */
export interface SqliteStmt {
  run(...params: SqlParam[]): unknown;
  get(...params: SqlParam[]): unknown;
  all(...params: SqlParam[]): unknown;
  /** drizzle node-sqlite 会话按位置数组映射行,进查询前必调;替代驱动须等价实现(开=行以数组返回)。 */
  setReturnArrays(toggle: boolean): void;
}

/** 极薄驱动面:exec(裸 SQL/PRAGMA/DDL)+ prepare(语句)+ close(生命周期;内存/DO 驱动给空实现)。 */
export interface SqliteDriver {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStmt;
  close(): void;
}

/** 数据面实例:drizzle 同步查询面 + 裸通道($client=驱动本体;PRAGMA/DDL/事务走它)。 */
export type Db = NodeSQLiteDatabase<typeof schema> & { $client: SqliteDriver };

/** Drizzle 实例工厂(issue#74 驱动缝):替代驱动(内存/DO storage.sql)结构等价即等价运行。 */
export function drizzleFrom(driver: SqliteDriver): Db {
  // drizzle 的 node-sqlite 会话只用 exec/prepare/setReturnArrays 同步面;受控缝:契约形状就是本文件的
  // SqliteDriver(非外部数据),此处一次适配其 client 形参。
  const factory = drizzle as unknown as (cfg: { client: SqliteDriver; schema: typeof schema }) => Db;
  return factory({ client: driver, schema });
}

/** 建表(⚠ DDL 不可移植点):破坏性更新无迁移链——结构以 schema.ts 为准,这里与之逐列对齐。 */
export function migrate(db: Db): void {
  db.$client.exec(`
  CREATE TABLE IF NOT EXISTS trigger_msg (
    id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT NOT NULL,
    channel TEXT, sender TEXT, text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ticket (
    id TEXT PRIMARY KEY, created_ts TEXT NOT NULL, updated_ts TEXT NOT NULL,
    stage TEXT NOT NULL, blocked_reason TEXT,
    external_ref TEXT, source TEXT,
    title TEXT NOT NULL, brief TEXT NOT NULL,
    trigger TEXT NOT NULL, origin_trigger TEXT,
    model_alias TEXT NOT NULL DEFAULT 'worker', env_tier TEXT NOT NULL DEFAULT 'l0',
    repo TEXT, report TEXT, report_ts TEXT,
    exec_hint TEXT, caps TEXT, exec_attempts INTEGER NOT NULL DEFAULT 0,
    kind TEXT, budget_calls INTEGER, budget_tokens INTEGER, priority INTEGER NOT NULL DEFAULT 0, turn_ref TEXT, report_json TEXT, human TEXT,
    consumer TEXT, visibility TEXT NOT NULL DEFAULT 'owner', origin TEXT,
    destructive TEXT NOT NULL DEFAULT 'readonly', review_of TEXT, dryrun TEXT,
    asset_sha TEXT, asset_dirty INTEGER NOT NULL DEFAULT 0, plan_hash TEXT,
    hop_count INTEGER NOT NULL DEFAULT 0, origin_node TEXT,
    parent_id TEXT, sub_policy TEXT, delegation TEXT,
    -- issue#131 回执链:派生本票的那条动作回执引用(与 schema.ts 逐列对齐)。
    action_ref TEXT
  );
  CREATE TABLE IF NOT EXISTS assignment (
    id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL,
    created_ts TEXT NOT NULL, started_ts TEXT, ended_ts TEXT,
    status TEXT NOT NULL, cwd TEXT, session_dir TEXT, pid INTEGER,
    result TEXT, error TEXT,
    tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    action_ref TEXT
  );
  CREATE TABLE IF NOT EXISTS stage_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL,
    stage TEXT NOT NULL, from_stage TEXT, ts TEXT NOT NULL, note TEXT
  );
  -- issue#106 Inbox 生命周期覆盖层(投影面不建表;只存已读/延后/归档)+ per-agent 静音。
  CREATE TABLE IF NOT EXISTS inbox_state (
    key TEXT PRIMARY KEY, read_ts TEXT, snooze_until TEXT, archived_ts TEXT
  );
  CREATE TABLE IF NOT EXISTS inbox_mute (
    scope TEXT PRIMARY KEY, until_ts TEXT NOT NULL
  );
  -- issue#107 决策留痕:漏斗全路径可回放;定期归档(archive 族)。
  CREATE TABLE IF NOT EXISTS decision_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
    point TEXT NOT NULL, subject TEXT, input TEXT NOT NULL,
    mode TEXT NOT NULL, decision TEXT NOT NULL, confidence REAL,
    funnel TEXT NOT NULL, conflict INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_decision_ts ON decision_log(ts);
  CREATE TABLE IF NOT EXISTS effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
    payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, next_ts TEXT NOT NULL, last_error TEXT,
    once_key TEXT, priority INTEGER NOT NULL DEFAULT 0
  );
  /* 一产物 N deliver:主键含 target(= 单目标 deliver 一行的关联面);deliver 幂等键形状保持两段。 */
  CREATE TABLE IF NOT EXISTS report_artifact (
    assignment_id TEXT NOT NULL, artifact_ref TEXT NOT NULL, target TEXT NOT NULL,
    ticket_id TEXT NOT NULL, kind TEXT, sha256 TEXT, scope TEXT, ts TEXT NOT NULL,
    PRIMARY KEY(assignment_id, artifact_ref, target)
  );
  CREATE INDEX IF NOT EXISTS idx_report_artifact_ticket ON report_artifact(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_report_artifact_ref ON report_artifact(artifact_ref);

  CREATE TABLE IF NOT EXISTS domain_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
    type TEXT NOT NULL, subject TEXT, data TEXT
  );
  CREATE TABLE IF NOT EXISTS usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT, gw_request_id TEXT NOT NULL, ts TEXT NOT NULL,
    trigger TEXT, identity TEXT, consumer TEXT, purpose TEXT, ticket TEXT, assignment TEXT,
    provider TEXT, model_id TEXT, model_class TEXT,
    tokens_in INTEGER, tokens_out INTEGER, cache_read INTEGER, reasoning INTEGER,
    transport TEXT, status TEXT, latency_ms INTEGER, http_status INTEGER,
    cost REAL NOT NULL DEFAULT 0,
    basis TEXT NOT NULL DEFAULT 'settled',
    turn_ref TEXT,
    scene TEXT,
    format TEXT
  );
  CREATE TABLE IF NOT EXISTS trigger_queue (
    id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
    key TEXT, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    verdict TEXT, verdict_by TEXT, ticket_id TEXT, next_ts TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_trigger_pending ON trigger_queue(status, next_ts);
  CREATE INDEX IF NOT EXISTS idx_assign_ticket ON assignment(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_ledger_ticket ON usage_ledger(ticket);
  -- issue#124 场景日预算:按 (scene, ts) 聚合当日 settled 花费;与 (identity, ts) 人级索引并存(人只记录，不并口径)。
  CREATE INDEX IF NOT EXISTS idx_ledger_identity_day ON usage_ledger(identity, ts);
  CREATE INDEX IF NOT EXISTS idx_ledger_scene_day ON usage_ledger(scene, ts);
  CREATE INDEX IF NOT EXISTS idx_effects_due ON effects(status, next_ts);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_effects_once ON effects(once_key);
  CREATE TABLE IF NOT EXISTS exec_leases (
    id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL,
    executor TEXT NOT NULL, created_ts TEXT NOT NULL, expires_ts TEXT NOT NULL,
    assignment_id TEXT, status TEXT NOT NULL DEFAULT 'active'
  );
  CREATE INDEX IF NOT EXISTS idx_lease_ticket ON exec_leases(ticket_id, status);
  CREATE INDEX IF NOT EXISTS idx_lease_expiry ON exec_leases(status, expires_ts);
  -- M19/issue#131 actionRef(可交互动作的不透明回调引用):幂等(once_key+action_type 组合唯一)+ 时效(expires_ts)两道闸。
  -- 与 packages/core/src/schema.ts execActionRef 逐列对齐(真相源);老库经此 IF NOT EXISTS 建齐,新库同路。
  CREATE TABLE IF NOT EXISTS exec_action_ref (
    action_ref TEXT PRIMARY KEY, issue_id TEXT, action_type TEXT NOT NULL, once_key TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open', count INTEGER NOT NULL DEFAULT 0, max_uses INTEGER NOT NULL DEFAULT 1,
    used_by TEXT, cost REAL NOT NULL DEFAULT 0, kind TEXT, error TEXT, session_key TEXT,
    ts TEXT NOT NULL, expires_ts TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_action_ref_once ON exec_action_ref(once_key, action_type);
  CREATE INDEX IF NOT EXISTS idx_action_ref_expiry ON exec_action_ref(state, expires_ts);
  CREATE TABLE IF NOT EXISTS exec_health (
    executor TEXT PRIMARY KEY, last_seen TEXT NOT NULL
  );
  -- P0-5 执行体工作票面(worker scope 只到任务面;宿主票随 daemon 单份,租约票随收口作废)。
  CREATE TABLE IF NOT EXISTS worker_token (
    token TEXT PRIMARY KEY, user TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'worker', lease_id TEXT, assignment_id TEXT, created_ts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_worker_token_lease ON worker_token(lease_id);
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
  CREATE TABLE IF NOT EXISTS env_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL, expires_ts TEXT);
  -- issue#12 个人工作区:memory 按人入库;curate 审批队列。
  CREATE TABLE IF NOT EXISTS vfs_node (
    person_id TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
    content TEXT NOT NULL, summary TEXT, tags TEXT,
    rev INTEGER NOT NULL DEFAULT 1, content_hash TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_vfs_person_path ON vfs_node(person_id, path);
  CREATE TABLE IF NOT EXISTS workspace_pending (
    id TEXT PRIMARY KEY, person_id TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
    content TEXT NOT NULL, summary TEXT, tags TEXT,
    status TEXT NOT NULL DEFAULT 'pending', created_ts TEXT NOT NULL,
    decided_ts TEXT, decided_by TEXT, apply_error TEXT
  );
  -- issue#15 资源授权:catalog / grant / 组;grant 独立于资源与人(资源增删不动授权)。
  CREATE TABLE IF NOT EXISTS resource_catalog (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, path TEXT NOT NULL,
    title TEXT, description TEXT, version TEXT,
    created_ts TEXT NOT NULL, updated_ts TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS resource_grant (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL, resource_id TEXT NOT NULL, level TEXT NOT NULL,
    created_ts TEXT NOT NULL, expires_ts TEXT, granted_by TEXT, note TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_grant_subject_resource ON resource_grant(subject, resource_id);
  CREATE TABLE IF NOT EXISTS person_group (
    person_id TEXT NOT NULL, group_name TEXT NOT NULL, created_ts TEXT NOT NULL,
    PRIMARY KEY (person_id, group_name)
  );
  -- wiki 检索(schema.ts 为真相源,迁移必须建齐):meta/FTS5/ACL/游标 —— 与 wiki.ts ensure 同形,懒建不再缺席。
  CREATE TABLE IF NOT EXISTS wiki_meta(repo TEXT, path TEXT, title TEXT, size INTEGER, mtime REAL, source TEXT NOT NULL DEFAULT 'local', PRIMARY KEY(repo,path));
  CREATE VIRTUAL TABLE IF NOT EXISTS wiki_doc USING fts5(repo UNINDEXED, path UNINDEXED, title, body, tokenize='trigram');
  CREATE TABLE IF NOT EXISTS wiki_acl (repo TEXT, path TEXT, acl TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'local', PRIMARY KEY (repo, path));
  CREATE TABLE IF NOT EXISTS sync_cursor(source TEXT PRIMARY KEY, cursor TEXT NOT NULL, ts TEXT NOT NULL);
  -- issue#52 跨节点只读事实导入:幂等键 (origin_node, entity_type, entity_id, seq),独立表不碰主状态机。
  CREATE TABLE IF NOT EXISTS sync_record (
    origin_node TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, seq INTEGER NOT NULL,
    payload TEXT NOT NULL, ts TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_record_key ON sync_record(origin_node, entity_type, entity_id, seq);
  -- Router 会话历史(issue#53 sync chat 面要读它):建表语句与 packages/router/src/store.ts 完全一致,
  -- 两处都 IF NOT EXISTS——core 率先建,sync 面不必等 Router 初始化(结构真相源仍是 schema.ts)。
  CREATE TABLE IF NOT EXISTS router_message(
    session_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    role       TEXT NOT NULL,
    content    TEXT NOT NULL,
    ts         TEXT NOT NULL,
    PRIMARY KEY(session_id, seq)
  );
  -- Phase 2: EventSource & Trigger System (issue #373)
  CREATE TABLE IF NOT EXISTS event_source (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    config TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    verification TEXT,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_event_source_type ON event_source(type);
  CREATE INDEX IF NOT EXISTS idx_event_source_status ON event_source(status);
  
  CREATE TABLE IF NOT EXISTS event (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    headers TEXT,
    idempotency_key TEXT UNIQUE,
    fingerprint TEXT,
    status TEXT NOT NULL DEFAULT 'received',
    processed_at INTEGER,
    error_message TEXT,
    trigger_rule_id TEXT,
    ticket_id TEXT,
    received_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_event_source ON event(source_id);
  CREATE INDEX IF NOT EXISTS idx_event_type ON event(event_type);
  CREATE INDEX IF NOT EXISTS idx_event_status ON event(status);
  CREATE INDEX IF NOT EXISTS idx_event_fingerprint ON event(fingerprint);
  
  CREATE TABLE IF NOT EXISTS trigger_rule (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    automation_id TEXT NOT NULL,
    source_id TEXT,
    event_types TEXT NOT NULL,
    filters TEXT,
    employee_selector TEXT NOT NULL,
    routing_policy TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trigger_rule_automation ON trigger_rule(automation_id);
  CREATE INDEX IF NOT EXISTS idx_trigger_rule_source ON trigger_rule(source_id);
  CREATE INDEX IF NOT EXISTS idx_trigger_rule_enabled ON trigger_rule(enabled);

  CREATE TABLE IF NOT EXISTS automation (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    employee_selector TEXT NOT NULL,
    employee_scope TEXT NOT NULL,
    trigger_config TEXT NOT NULL,
    execution_mode TEXT NOT NULL,
    max_retries INTEGER NOT NULL DEFAULT 3,
    timeout_seconds INTEGER,
    budget_limit REAL,
    permissions TEXT NOT NULL,
    reporting_config TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    version INTEGER NOT NULL DEFAULT 1,
    previous_version_id TEXT,
    total_runs INTEGER NOT NULL DEFAULT 0,
    successful_runs INTEGER NOT NULL DEFAULT 0,
    failed_runs INTEGER NOT NULL DEFAULT 0,
    last_run_at INTEGER,
    total_cost REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_automation_enabled ON automation(enabled);
  CREATE INDEX IF NOT EXISTS idx_automation_status ON automation(status);
  CREATE INDEX IF NOT EXISTS idx_automation_scope ON automation(employee_scope);

  CREATE TABLE IF NOT EXISTS automation_run (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    automation_version INTEGER NOT NULL,
    trigger_event_id TEXT,
    trigger_type TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    result_summary TEXT,
    artifacts TEXT,
    cost REAL,
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_automation_run_automation ON automation_run(automation_id);
  CREATE INDEX IF NOT EXISTS idx_automation_run_status ON automation_run(status);
  CREATE INDEX IF NOT EXISTS idx_automation_run_started ON automation_run(started_at);

  CREATE TABLE IF NOT EXISTS employee_event_binding (
    id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL,
    automation_id TEXT NOT NULL,
    binding_type TEXT NOT NULL,
    match_conditions TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    total_assigned INTEGER NOT NULL DEFAULT 0,
    last_assigned_at INTEGER,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_employee_event_binding_employee ON employee_event_binding(employee_id);
  CREATE INDEX IF NOT EXISTS idx_employee_event_binding_automation ON employee_event_binding(automation_id);
  CREATE INDEX IF NOT EXISTS idx_employee_event_binding_type ON employee_event_binding(binding_type);
  CREATE INDEX IF NOT EXISTS idx_employee_event_binding_enabled ON employee_event_binding(enabled);

  CREATE TABLE IF NOT EXISTS employee_autonomy_policy (
    id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL,
    autonomy_level TEXT NOT NULL,
    allowed_operations TEXT NOT NULL,
    forbidden_operations TEXT,
    constraints TEXT NOT NULL,
    approval_rules TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_employee_autonomy_policy_employee ON employee_autonomy_policy(employee_id);
  CREATE INDEX IF NOT EXISTS idx_employee_autonomy_policy_level ON employee_autonomy_policy(autonomy_level);
  CREATE INDEX IF NOT EXISTS idx_employee_autonomy_policy_enabled ON employee_autonomy_policy(enabled);

  CREATE TABLE IF NOT EXISTS execution_constraint (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    constraint_type TEXT NOT NULL,
    max_value REAL,
    max_count INTEGER,
    stop_condition TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_execution_constraint_automation ON execution_constraint(automation_id);
  CREATE INDEX IF NOT EXISTS idx_execution_constraint_type ON execution_constraint(constraint_type);

  CREATE TABLE IF NOT EXISTS report_policy (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    targets TEXT NOT NULL,
    report_level TEXT NOT NULL,
    format TEXT NOT NULL DEFAULT 'auto',
    trigger_conditions TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_report_policy_automation ON report_policy(automation_id);
  CREATE INDEX IF NOT EXISTS idx_report_policy_level ON report_policy(report_level);
  CREATE INDEX IF NOT EXISTS idx_report_policy_enabled ON report_policy(enabled);

  CREATE TABLE IF NOT EXISTS report (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    details TEXT,
    artifacts TEXT,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    sent_at INTEGER,
    read_at INTEGER,
    error_message TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_report_automation ON report(automation_id);
  CREATE INDEX IF NOT EXISTS idx_report_ticket ON report(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_report_status ON report(status);

  CREATE TABLE IF NOT EXISTS gitlab_mr_tracking (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    mr_iid INTEGER NOT NULL,
    mr_url TEXT NOT NULL,
    last_processed_commit_sha TEXT NOT NULL,
    last_processed_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'tracking',
    automation_id TEXT NOT NULL,
    primary_ticket_id TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    total_commits_processed INTEGER NOT NULL DEFAULT 0,
    total_reviews_generated INTEGER NOT NULL DEFAULT 0,
    total_issues_found INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_gitlab_mr_tracking_project_mr ON gitlab_mr_tracking(project_id, mr_iid);
  CREATE INDEX IF NOT EXISTS idx_gitlab_mr_tracking_project ON gitlab_mr_tracking(project_id);
  CREATE INDEX IF NOT EXISTS idx_gitlab_mr_tracking_status ON gitlab_mr_tracking(status);

  CREATE TABLE IF NOT EXISTS gitlab_mr_review (
    id TEXT PRIMARY KEY,
    tracking_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    commit_message TEXT,
    author TEXT,
    review_type TEXT NOT NULL,
    findings TEXT NOT NULL,
    summary TEXT NOT NULL,
    risk_level TEXT NOT NULL,
    actions_taken TEXT,
    status TEXT NOT NULL DEFAULT 'completed',
    error_message TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gitlab_mr_review_tracking ON gitlab_mr_review(tracking_id);
  CREATE INDEX IF NOT EXISTS idx_gitlab_mr_review_commit ON gitlab_mr_review(commit_sha);
  CREATE INDEX IF NOT EXISTS idx_gitlab_mr_review_status ON gitlab_mr_review(status);

  CREATE TABLE IF NOT EXISTS scheduled_automation (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    schedule_type TEXT NOT NULL,
    cron_expression TEXT,
    interval_seconds INTEGER,
    fixed_time TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    retry_policy TEXT,
    timeout_seconds INTEGER,
    enabled INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    last_run_at INTEGER,
    total_runs INTEGER NOT NULL DEFAULT 0,
    successful_runs INTEGER NOT NULL DEFAULT 0,
    failed_runs INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_scheduled_automation_automation ON scheduled_automation(automation_id);
  CREATE INDEX IF NOT EXISTS idx_scheduled_automation_enabled ON scheduled_automation(enabled);
  CREATE INDEX IF NOT EXISTS idx_scheduled_automation_next_run ON scheduled_automation(next_run_at);

  CREATE TABLE IF NOT EXISTS scheduled_run (
    id TEXT PRIMARY KEY,
    scheduled_automation_id TEXT NOT NULL,
    scheduled_for INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    ticket_id TEXT,
    result_summary TEXT,
    cost REAL,
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    previous_run_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_scheduled_run_automation ON scheduled_run(scheduled_automation_id);
  CREATE INDEX IF NOT EXISTS idx_scheduled_run_status ON scheduled_run(status);
  CREATE INDEX IF NOT EXISTS idx_scheduled_run_scheduled ON scheduled_run(scheduled_for);

  CREATE TABLE IF NOT EXISTS task_followup (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    followup_type TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_identifier TEXT NOT NULL,
    followup_policy TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    check_count INTEGER NOT NULL DEFAULT 0,
    last_check_at INTEGER,
    next_check_at INTEGER,
    progress_notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_task_followup_ticket ON task_followup(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_task_followup_employee ON task_followup(employee_id);
  CREATE INDEX IF NOT EXISTS idx_task_followup_status ON task_followup(status);
  CREATE INDEX IF NOT EXISTS idx_task_followup_next_check ON task_followup(next_check_at);

  CREATE TABLE IF NOT EXISTS followup_check (
    id TEXT PRIMARY KEY,
    followup_id TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    result TEXT NOT NULL,
    status_changed INTEGER NOT NULL DEFAULT 0,
    actions_taken TEXT,
    should_continue INTEGER NOT NULL DEFAULT 1,
    next_check_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_followup_check_followup ON followup_check(followup_id);
  CREATE INDEX IF NOT EXISTS idx_followup_check_time ON followup_check(checked_at);

  CREATE TABLE IF NOT EXISTS external_identity (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    tenant TEXT,
    display_name TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_external_identity_provider_subject ON external_identity(provider, subject);

  CREATE TABLE IF NOT EXISTS identity_mapping (
    id TEXT PRIMARY KEY,
    external_identity_id TEXT NOT NULL REFERENCES external_identity(id),
    principal_id TEXT NOT NULL,
    mapping_type TEXT NOT NULL,
    trusted_channel_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_identity_mapping_external ON identity_mapping(external_identity_id);
  CREATE INDEX IF NOT EXISTS idx_identity_mapping_principal ON identity_mapping(principal_id);

  CREATE TABLE IF NOT EXISTS channel_trust (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    issuer TEXT NOT NULL,
    identity_field TEXT NOT NULL,
    trust_enabled INTEGER NOT NULL DEFAULT 0,
    mapping_strategy TEXT NOT NULL DEFAULT 'pre_registered',
    unknown_user_policy TEXT NOT NULL DEFAULT 'reject',
    signature_verified INTEGER NOT NULL DEFAULT 0,
    replay_protection INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_trust_channel_issuer ON channel_trust(channel_id, issuer);

  CREATE TABLE IF NOT EXISTS pairing_session (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    principal_id TEXT NOT NULL,
    channel_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at TEXT NOT NULL,
    used_at TEXT,
    confirmed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_pairing_session_code ON pairing_session(code);
  CREATE INDEX IF NOT EXISTS idx_pairing_session_principal ON pairing_session(principal_id);

  CREATE TABLE IF NOT EXISTS device (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    device_type TEXT NOT NULL,
    device_name TEXT,
    channel_trust_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    last_seen_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_device_principal ON device(principal_id);

  CREATE TABLE IF NOT EXISTS device_credential (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES device(id),
    credential_type TEXT NOT NULL,
    credential_ref TEXT NOT NULL,
    scopes TEXT,
    expires_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_device_credential_device ON device_credential(device_id);

  CREATE TABLE IF NOT EXISTS authentication_session (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    authentication_method TEXT NOT NULL,
    channel_id TEXT,
    external_identity_id TEXT,
    trusted_channel_id TEXT,
    device_id TEXT,
    context TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_auth_session_principal ON authentication_session(principal_id);

  CREATE TABLE IF NOT EXISTS mesh_automation (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    source_node_id TEXT NOT NULL,
    target_node_id TEXT NOT NULL,
    delegation_policy TEXT NOT NULL,
    routing_rules TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    total_delegations INTEGER NOT NULL DEFAULT 0,
    successful_delegations INTEGER NOT NULL DEFAULT 0,
    failed_delegations INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mesh_automation_automation ON mesh_automation(automation_id);
  CREATE INDEX IF NOT EXISTS idx_mesh_automation_source ON mesh_automation(source_node_id);
  CREATE INDEX IF NOT EXISTS idx_mesh_automation_target ON mesh_automation(target_node_id);
  CREATE INDEX IF NOT EXISTS idx_mesh_automation_enabled ON mesh_automation(enabled);

  CREATE TABLE IF NOT EXISTS mesh_delegation_run (
    id TEXT PRIMARY KEY,
    mesh_automation_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    source_ticket_id TEXT NOT NULL,
    target_ticket_id TEXT,
    source_employee_id TEXT NOT NULL,
    target_employee_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    result_artifacts TEXT,
    result_summary TEXT,
    cost REAL,
    duration_seconds INTEGER,
    error_message TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_mesh_delegation_run_automation ON mesh_delegation_run(mesh_automation_id);
  CREATE INDEX IF NOT EXISTS idx_mesh_delegation_run_status ON mesh_delegation_run(status);
  `);
  // 增量补列(老库无迁移链,⚠ 不可移植点):列已存在即忽略——结构真相源仍是 schema.ts。
  for (const alter of [
    "ALTER TABLE ticket ADD COLUMN plan_hash TEXT",
    "ALTER TABLE ticket ADD COLUMN hop_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE ticket ADD COLUMN origin_node TEXT",
    "ALTER TABLE worker_token ADD COLUMN assignment_id TEXT",
    "ALTER TABLE workspace_pending ADD COLUMN apply_error TEXT",
    "ALTER TABLE usage_ledger ADD COLUMN turn_ref TEXT",
    "ALTER TABLE usage_ledger ADD COLUMN scene TEXT",
    "ALTER TABLE usage_ledger ADD COLUMN format TEXT",
    "ALTER TABLE env_kv ADD COLUMN expires_ts TEXT",
    "ALTER TABLE ticket ADD COLUMN blocked_reason TEXT",
    "ALTER TABLE ticket ADD COLUMN external_ref TEXT",
    "ALTER TABLE ticket ADD COLUMN source TEXT",
    "ALTER TABLE stage_history ADD COLUMN from_stage TEXT",
  "ALTER TABLE ticket ADD COLUMN parent_id TEXT",
  "ALTER TABLE ticket ADD COLUMN sub_policy TEXT",
  "ALTER TABLE ticket ADD COLUMN action_ref TEXT",
  "ALTER TABLE ticket ADD COLUMN priority INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE ticket ADD COLUMN turn_ref TEXT",
  "ALTER TABLE effects ADD COLUMN priority INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE assignment ADD COLUMN action_ref TEXT",
  "ALTER TABLE resource_catalog ADD COLUMN state TEXT",
  "ALTER TABLE resource_catalog ADD COLUMN card TEXT",
  "ALTER TABLE resource_grant ADD COLUMN expires_ts TEXT",
  "ALTER TABLE resource_grant ADD COLUMN granted_by TEXT",
  "ALTER TABLE report_artifact ADD COLUMN sent_ts TEXT",
  "ALTER TABLE ticket ADD COLUMN deliver_targets TEXT",
 ]) {
    try {
      db.$client.exec(alter);
    } catch { /* 列已存在 */ }
  }
}
