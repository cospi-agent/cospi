// 数据面 schema(drizzle,issue ORM 对接):列名保持 snake_case = 现 SQL 行形状零漂移。
// 唯一真相源:换底层库(如 PostgreSQL)时由本文件重生成 DDL;散落的 PRAGMA/FTS5/事务括号除外(db.ts 注释标为不可移植点)。
import { sqliteTable, text, integer, real, uniqueIndex, index, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const triggerMsg = sqliteTable("trigger_msg", {
  id: text().primaryKey(),
  ts: text().notNull(),
  source: text().notNull(),
  channel: text(),
  sender: text(),
  text: text().notNull(),
});

export const ticket = sqliteTable("ticket", {
  id: text().primaryKey(),
  created_ts: text().notNull(),
  updated_ts: text().notNull(),
  stage: text().notNull(),
  // issue#104 Blocked 独立维度(可空):不混 stage——置阻/解卡不跳阶段,解卡原地复活。
  blocked_reason: text(),
  // issue#104 外部单据引用(`github:pr#N`/`tapd:xxx`)+ 来源枚举(github/tapd/channel/manual);`origin`(渠道来源)不动。
  external_ref: text(),
  source: text(),
  title: text().notNull(),
  brief: text().notNull(),
  // issue#321 票面主体①「从哪来」= `@<instance>/<lane>/<identity>` 三段串；派生视图走 trigger.ts 的解析口，不另存列。
  trigger: text().notNull(),
  origin_trigger: text(),
  model_alias: text().notNull().default("worker"),
  env_tier: text().notNull().default("l0"),
  repo: text(),
  report: text(),
  report_ts: text(),
  exec_hint: text(),
  caps: text(),
  exec_attempts: integer().notNull().default(0),
  kind: text(),
  budget_calls: integer(),
  budget_tokens: integer(),
  // 对话回合落票整改:priority=派工插队档(0=常规,>0=高优;tick 认领排序键);turn_ref=回合/幂等关联键(回合票与派生票归因用)。
  priority: integer().notNull().default(0),
  turn_ref: text(),
  report_json: text(),
  human: text(),
  // issue#321 票面主体②「为谁做」= person id（= waiting_human 的收件人）。不再从 identity 反推。
  consumer: text(),
  visibility: text().notNull().default("owner"),
  origin: text(),
  destructive: text().notNull().default("readonly"),
  review_of: text(),
  dryrun: text(),
  // issue#13 票面资产版本(commit SHA + dirty 标记,dirty 闸按档执法)
  asset_sha: text(),
  asset_dirty: integer().notNull().default(0),
  // issue#20 执行授权=绑定计划哈希:批准只认批准时刻的清单,清单变更旧批准即失效。
  plan_hash: text(),
  // issue#52 跨节点委派防环:hop_count=委派链跳数(超上限 fail-closed 拒建单);origin_node=来源节点。
  hop_count: integer().notNull().default(0),
  origin_node: text(),
  // issue#115 票树:父子关联(review_of 长成父子;子票完整走五词链,结果汇回主票)+ 子票策略(聚合/失败升级,配置声明)。
  parent_id: text(),
  sub_policy: text(),
  // issue#116 on-behalf-of(防 confused deputy):委托人 person_id+有效 scope+请求 id,签名授权上下文贯穿派生链;权威只来自传输层。
  // issue#321 委托授权上下文(JSON:{scope?,request?})：不再存 person（恒等于 consumer = 重复真源）；沿票链单调降权。
  delegation: text(),
  // issue#131 回执链:派生/触发本票的那条动作回执引用;按它反查"这条回执是不是已经生效过"(同引用重发=查重)。
  // issue#289 DEC-06:多目标投递清单(JSON 数组,`channel:address` 形);缺省 null = 不指向具体目标。
  deliver_targets: text(),
  action_ref: text(),
});

export const assignment = sqliteTable(
  "assignment",
  {
    id: text().primaryKey(),
    ticket_id: text().notNull(),
    created_ts: text().notNull(),
    started_ts: text(),
    ended_ts: text(),
    status: text().notNull(),
    cwd: text(),
    session_dir: text(),
    pid: integer(),
    result: text(),
    error: text(),
    tokens_in: integer().notNull().default(0),
    tokens_out: integer().notNull().default(0),
    cost: real().notNull().default(0),
    // issue#131 回执链:本派遣由哪条动作回执触发(审计反查与 usage_ledger 计费反推都用它)。
    action_ref: text(),
  },
  (t) => [index("idx_assign_ticket").on(t.ticket_id)],
);

export const stageHistory = sqliteTable("stage_history", {
  id: integer().primaryKey({ autoIncrement: true }),
  ticket_id: text().notNull(),
  stage: text().notNull(),
  // issue#104 from→to 显式留痕(行序隐含 from 不够:复活过场 reopened 要能还原全链);首行(建票)为 null。
  from_stage: text(),
  ts: text().notNull(),
  note: text(),
});

// issue#106 Inbox 生命周期覆盖层:投影面不建表(items=查询投影),这里只存已读/延后/归档覆盖态。
export const inboxState = sqliteTable("inbox_state", {
  key: text().primaryKey(),
  read_ts: text(),
  snooze_until: text(),
  archived_ts: text(),
});

// issue#106 per-agent 静音(scope=来源前缀;until_ts 到期自动解音)。
export const inboxMute = sqliteTable("inbox_mute", {
  scope: text().primaryKey(),
  until_ts: text().notNull(),
});

// issue#107 决策留痕:漏斗全路径可回放(决策点/输入状态/模式/决策/置信/逐层路径);定期归档(archive 族)。
export const decisionLog = sqliteTable("decision_log", {
  id: integer().primaryKey({ autoIncrement: true }),
  ts: text().notNull(),
  point: text().notNull(),
  subject: text(),
  input: text().notNull(),
  mode: text().notNull(),
  decision: text().notNull(),
  confidence: real(),
  funnel: text().notNull(),
  conflict: integer().notNull().default(0),
}, (t) => [index("idx_decision_ts").on(t.ts)]);

export const effects = sqliteTable(
  "effects",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    kind: text().notNull(),
    payload: text().notNull(),
    status: text().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    next_ts: text().notNull(),
    last_error: text(),
    // 幂等键:出站回写同一逻辑效果至多一行,失败重试复用原行(NULL 互不撞,与原 partial unique 等价)
    once_key: text(),
    // 派工排队档:tick 出队按 (priority desc, id) 排序——高优派工插队,只改认领顺序不动并发/退避。
    priority: integer().notNull().default(0),
  },
  (t) => [uniqueIndex("idx_effects_once").on(t.once_key), index("idx_effects_due").on(t.status, t.next_ts)],
);

// Report↔Artifact 关联面(issue#180):一产物 N deliver = N 行 ⇒ 主键含 target(不含 deliver 键,
// effects.once_key 单目标语义不动)。缺 scope 列 = 缺省不公开;引用只存 asset key + sha256。
export const reportArtifact = sqliteTable(
  "report_artifact",
  {
    assignmentId: text("assignment_id").notNull(),
    artifactRef: text("artifact_ref").notNull(),
    target: text().notNull(),
    ticketId: text("ticket_id").notNull(),
    kind: text(),
    sha256: text(),
    scope: text(),
    ts: text("ts").notNull(),
    // #289 DEC-07:投递确认时间戳(可空);采集时落 N 行,投递确认后 UPDATE 落 sent_ts ⇒ 幂等凭据 = 该行已有 sent_ts
    sentTs: text("sent_ts"),
  },
  (t) => [primaryKey({ columns: [t.assignmentId, t.artifactRef, t.target] }), index("idx_report_artifact_ticket").on(t.ticketId), index("idx_report_artifact_ref").on(t.artifactRef)],
);

export const domainEvents = sqliteTable("domain_events", {
  id: integer().primaryKey({ autoIncrement: true }),
  ts: text().notNull(),
  type: text().notNull(),
  subject: text(),
  data: text(),
});

export const usageLedger = sqliteTable(
  "usage_ledger",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    gw_request_id: text().notNull(),
    ts: text().notNull(),
    // issue#321 三个不同事实,不合并:trigger=从哪来(整条串,跨机审计用) / identity=谁的预算(等值键) / consumer=为谁做。
    // 把 identity 折进 trigger 会让预算闸退化成前导通配 LIKE(用不上索引),且同一人跨两道会拆成两个桶 —— 与单键桶纪律相反。
    trigger: text(),
    identity: text(),
    consumer: text(),
    purpose: text(),
    ticket: text(),
    assignment: text(),
    provider: text(),
    model_id: text(),
    model_class: text(),
    tokens_in: integer(),
    tokens_out: integer(),
    cache_read: integer(),
    reasoning: integer(),
    transport: text(),
    status: text(),
    latency_ms: integer(),
    http_status: integer(),
    cost: real().notNull().default(0),
    // 两本账口径:settled / reported_external / unreported——汇总不得把 unreported 当 0
    basis: text().notNull().default("settled"),
    // issue#87 A2 调用↔回合:回合或触发 ID ↔ gw_request_id 的映射(可信调用路径写入);null=未关联(历史缺失)。
    turn_ref: text(),
    // issue#124 场景路由:触发侧与网关侧共用的归因键(路由/预算主体);null=未归属场景(空配置=历史行零破坏)。
    scene: text(),
    // issue#127 输出面:产出格式身份 = `spec:<specId>` 或 `<插件>:<id>`(自定前缀不保留);null=纯文本简写。
    format: text(),
  },
  (t) => [index("idx_ledger_ticket").on(t.ticket), index("idx_ledger_identity_day").on(t.identity, t.ts), index("idx_ledger_scene_day").on(t.scene, t.ts)],
);

export const triggerQueue = sqliteTable(
  "trigger_queue",
  {
    id: text().primaryKey(),
    ts: text().notNull(),
    source: text().notNull(),
    kind: text().notNull(),
    key: text(),
    text: text().notNull(),
    status: text().notNull().default("pending"),
    verdict: text(),
    verdict_by: text(),
    ticket_id: text(),
    next_ts: text(),
  },
  (t) => [index("idx_trigger_pending").on(t.status, t.next_ts)],
);

export const execLeases = sqliteTable(
  "exec_leases",
  {
    id: text().primaryKey(),
    ticket_id: text().notNull(),
    executor: text().notNull(),
    created_ts: text().notNull(),
    expires_ts: text().notNull(),
    assignment_id: text(),
    status: text().notNull().default("active"),
  },
  (t) => [index("idx_lease_ticket").on(t.ticket_id, t.status), index("idx_lease_expiry").on(t.status, t.expires_ts)],
);

// issue#131 actionRef:可交互动作(Approval/Form 动作)的不透明回调引用。两道闸——
// ① 幂等:once_key 非空 + (once_key, action_type) 组合唯一(同键重放=复用原行,不重铸);
// ② 时效:expires_ts(null=不过期)。state: open/consumed/failed——consumed=用满失效,failed=作废/过期收口。
// count=已消费次数;cost=该引用累计花费(与 usage_ledger 两本账分列,不在此混算);kind=指向的产出格式(#127 的 format)。
export const execActionRef = sqliteTable(
  "exec_action_ref",
  {
    action_ref: text().primaryKey(),
    // 挂票 id(ticket.id;可空=不挂票):auditBundle.output_events(issue#130/#131)按它把该票的 actionRef 事件收口进来。
    issue_id: text(),
    action_type: text().notNull(),
    once_key: text().notNull(),
    state: text().notNull().default("open"),
    count: integer().notNull().default(0),
    max_uses: integer().notNull().default(1),
    used_by: text(),
    cost: real().notNull().default(0),
    kind: text(),
    error: text(),
    session_key: text(),
    ts: text().notNull(),
    expires_ts: text(),
  },
  (t) => [uniqueIndex("idx_action_ref_once").on(t.once_key, t.action_type), index("idx_action_ref_expiry").on(t.state, t.expires_ts)],
);

export const execHealth = sqliteTable("exec_health", {
  executor: text().primaryKey(),
  last_seen: text().notNull(),
});

// P0-5 执行体工作票面:daemon 启动铸的 worker 凭据(scope 只到任务面),exec claim 返回的租约绑定票。
export const workerToken = sqliteTable("worker_token", {
  token: text().primaryKey(),
  user: text().notNull(),
  scope: text().notNull().default("worker"),
  lease_id: text(),
  // issue#31 归因随绑定:派遣/租约绑定的票面才可信——换自报 header 不能换账。
  assignment_id: text(),
  created_ts: text().notNull(),
});

// M14 身份基座:委托人 + 多对一身份映射 + 一次性认领码。
export const person = sqliteTable("person", {
  id: text().primaryKey(),
  display: text(),
  role: text().notNull().default("user"),
  created_ts: text().notNull(),
});

export const identity = sqliteTable(
  "identity",
  {
    provider: text().notNull(),
    external_id: text().notNull(),
    person_id: text(),
    note: text(),
    claimed_ts: text(),
    revoked_ts: text(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.external_id] }), index("idx_identity_person").on(t.person_id)],
);

export const claimCode = sqliteTable("claim_code", {
  code: text().primaryKey(),
  provider: text().notNull(),
  external_id: text().notNull(),
  created_ts: text().notNull(),
  expires_ts: text().notNull(),
  used_ts: text(),
});

// ---- 模块散表(原在各自模块建;schema 归一到这里,建表仍由各模块裸通道执行) ----

export const envKv = sqliteTable("env_kv", {
  key: text().primaryKey(),
  value: text().notNull(),
  updated_ts: text().notNull(),
  /** issue#101 过期时间(ISO;null=不过期):过期即失效,读取视同缺失。 */
  expires_ts: text(),
});

export const toolHistory = sqliteTable("tool_history", {
  assignment_id: text().notNull(),
  seq: integer().notNull(),
  tool: text().notNull(),
  ok: integer().notNull(),
  duration_ms: integer(),
  ts: text().notNull(),
});

export const imNotify = sqliteTable("im_notify", {
  ticket_id: text().notNull(),
  assignment_id: text().notNull(),
  sent_ts: text(),
  claim_ts: text(),
});

export const extCron = sqliteTable("plugin_cron", {
  name: text().primaryKey(),
  next_ts: text().notNull(),
});

export const routerMessage = sqliteTable("router_message", {
  session_id: text().notNull(),
  seq: integer().notNull(),
  role: text().notNull(),
  content: text().notNull(),
  ts: text().notNull(),
});

export const wikiMeta = sqliteTable("wiki_meta", {
  repo: text().notNull(),
  path: text().notNull(),
  title: text().notNull(),
  size: integer().notNull(),
  // 磁盘 mtime 毫秒数(建表 DDL 为 REAL,行值恒为 number)
  mtime: real().notNull(),
  source: text().notNull().default("local"),
});

export const wikiDoc = sqliteTable("wiki_doc", {
  repo: text().notNull(),
  path: text().notNull(),
  title: text().notNull(),
  body: text().notNull(),
});

// M15 检索期隔离(§33.5):页级 ACL。无行=public。
export const wikiAcl = sqliteTable(
  "wiki_acl",
  {
    repo: text().notNull(),
    path: text().notNull(),
    acl: text().notNull(),
    source: text().notNull().default("local"),
  },
  (t) => [primaryKey({ columns: [t.repo, t.path] })],
);

export const syncCursor = sqliteTable("sync_cursor", {
  source: text().primaryKey(),
  cursor: text().notNull(),
  ts: text().notNull(),
});

// ---- issue#52 跨节点只读事实导入:幂等键 (origin_node, entity_type, entity_id, seq) ----
// 落独立表,永不同步 cospi.db 本体、也永不覆盖本地主状态机(工单/消息/事件/台账只出不进)。
export const syncRecord = sqliteTable(
  "sync_record",
  {
    origin_node: text().notNull(),
    entity_type: text().notNull(),
    entity_id: text().notNull(),
    seq: integer().notNull(),
    payload: text().notNull(),
    ts: text().notNull(),
  },
  (t) => [uniqueIndex("idx_sync_record_key").on(t.origin_node, t.entity_type, t.entity_id, t.seq)],
);

// ---- issue#12 个人工作区:memory 类按人入库(vfs_node + FTS5);curate 审批队列 ----

export const vfsNode = sqliteTable(
  "vfs_node",
  {
    person_id: text().notNull(),
    path: text().notNull(),
    kind: text().notNull(),
    content: text().notNull(),
    summary: text(),
    tags: text(),
    rev: integer().notNull().default(1),
    content_hash: text().notNull(),
    created_at: text().notNull(),
    updated_at: text().notNull(),
  },
  (t) => [uniqueIndex("idx_vfs_person_path").on(t.person_id, t.path)],
);

export const workspacePending = sqliteTable("workspace_pending", {
  id: text().primaryKey(),
  person_id: text().notNull(),
  path: text().notNull(),
  kind: text().notNull(),
  content: text().notNull(),
  summary: text(),
  tags: text(),
  status: text().notNull().default("pending"),
  created_ts: text().notNull(),
  decided_ts: text(),
  decided_by: text(),
  // issue#26 落地状态机(approved → applying → applied|failed):失败留因,可重试。
  apply_error: text(),
});

// ---- issue#15 资源授权:catalog 单份 + grant 独立关系 + 组;资源不复制进个人目录 ----

export const resourceCatalog = sqliteTable("resource_catalog", {
  id: text().primaryKey(),
  type: text().notNull(),
  path: text().notNull(),
  title: text(),
  description: text(),
  version: text(),
  created_ts: text().notNull(),
  updated_ts: text().notNull(),
  // issue#117 处理器生命周期(IBM FR-01):enabled/paused/retired(缺省 enabled;注册面 state,仅 processor 条目消费)。
  state: text(),
  // issue#117 Agent Card 声明面(JSON:{endpoint,auth,modelTier?,version?,budgetCap?,priority?};注册即落库,面板/审计消费)。
  card: text(),
});

export const resourceGrant = sqliteTable(
  "resource_grant",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    subject: text().notNull(),
    resource_id: text().notNull(),
    level: text().notNull(),
    created_ts: text().notNull(),
    // 权限项(如 perm:read.all)带的两个字段:过期时刻(ISO,缺省=不过期)与授予者(审计要能答「谁给的」)。
    expires_ts: text(),
    granted_by: text(),
    note: text(),
  },
  (t) => [uniqueIndex("idx_grant_subject_resource").on(t.subject, t.resource_id)],
);

export const personGroup = sqliteTable(
  "person_group",
  {
    person_id: text().notNull(),
    group_name: text().notNull(),
    created_ts: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.person_id, t.group_name] })],
);

// ---- Phase 2: EventSource & Trigger System (issue #373) ----

export const eventSource = sqliteTable(
  "event_source",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    type: text().notNull(), // "webhook" | "gitlab" | "github" | "timer" | "api" | "custom"
    config: text().notNull(), // JSON: endpoint URL, secrets, auth config
    status: text().notNull().default("active"), // "active" | "paused" | "disabled"
    verification: text(), // JSON: signature verification, IP whitelist
    created_at: integer().notNull(),
    created_by: text().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [index("idx_event_source_type").on(t.type), index("idx_event_source_status").on(t.status)],
);

export const event = sqliteTable(
  "event",
  {
    id: text().primaryKey(),
    source_id: text().notNull(),
    event_type: text().notNull(), // "merge_request.open" | "timer.tick" etc
    payload: text().notNull(), // JSON: event data
    headers: text(), // JSON: HTTP headers (for Webhook)
    idempotency_key: text().unique(), // Idempotency key for deduplication
    fingerprint: text(), // Event fingerprint for deduplication
    status: text().notNull().default("received"), // "received" | "processed" | "failed" | "dead"
    processed_at: integer(),
    error_message: text(),
    trigger_rule_id: text(), // Matched TriggerRule
    ticket_id: text(), // Created Ticket
    received_at: integer().notNull(),
  },
  (t) => [
    index("idx_event_source").on(t.source_id),
    index("idx_event_type").on(t.event_type),
    index("idx_event_status").on(t.status),
    index("idx_event_fingerprint").on(t.fingerprint),
  ],
);

export const triggerRule = sqliteTable(
  "trigger_rule",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    automation_id: text().notNull(), // Associated Automation
    source_id: text(), // Limited event source (NULL = all sources)
    event_types: text().notNull(), // JSON: matching event types list
    filters: text(), // JSON: filter conditions (project, branch, etc)
    employee_selector: text().notNull(), // JSON: employee selection strategy
    routing_policy: text(), // JSON: routing policy
    priority: integer().notNull().default(0),
    enabled: integer().notNull().default(1), // Boolean: 0=false, 1=true
    created_at: integer().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    index("idx_trigger_rule_automation").on(t.automation_id),
    index("idx_trigger_rule_source").on(t.source_id),
    index("idx_trigger_rule_enabled").on(t.enabled),
  ],
);

// ---- Phase 2: Automation System (issue #374) ----

export const automation = sqliteTable(
  "automation",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    description: text(),

    // Employee binding
    employee_selector: text().notNull(), // JSON: employee selection strategy
    employee_scope: text().notNull(), // "personal" | "project" | "team" | "enterprise"

    // Trigger configuration
    trigger_config: text().notNull(), // JSON: trigger rule reference or inline config

    // Execution configuration
    execution_mode: text().notNull(), // "autonomous" | "approval_required" | "manual"
    max_retries: integer().notNull().default(3),
    timeout_seconds: integer(),
    budget_limit: real(), // USD

    // Permission configuration
    permissions: text().notNull(), // JSON: permission list

    // Reporting configuration
    reporting_config: text().notNull(), // JSON: reporting targets and frequency

    // Status
    enabled: integer().notNull().default(0),
    status: text().notNull().default("draft"), // "draft" | "testing" | "active" | "paused" | "archived"

    // Version management
    version: integer().notNull().default(1),
    previous_version_id: text(), // Points to previous version

    // Run statistics
    total_runs: integer().notNull().default(0),
    successful_runs: integer().notNull().default(0),
    failed_runs: integer().notNull().default(0),
    last_run_at: integer(),
    total_cost: real().notNull().default(0),

    created_at: integer().notNull(),
    created_by: text().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    index("idx_automation_enabled").on(t.enabled),
    index("idx_automation_status").on(t.status),
    index("idx_automation_scope").on(t.employee_scope),
  ],
);

export const automationRun = sqliteTable(
  "automation_run",
  {
    id: text().primaryKey(),
    automation_id: text().notNull(),
    automation_version: integer().notNull(),

    // Trigger information
    trigger_event_id: text(), // Triggered event ID (if event-driven)
    trigger_type: text().notNull(), // "event" | "timer" | "manual" | "retry"

    // Execution information
    ticket_id: text().notNull(), // Created Ticket
    employee_id: text().notNull(),

    // Status
    status: text().notNull().default("running"), // "running" | "completed" | "failed" | "timeout" | "cancelled"
    started_at: integer().notNull(),
    completed_at: integer(),

    // Result
    result_summary: text(),
    artifacts: text(), // JSON: Artifact ID list
    cost: real(),

    // Error information
    error_message: text(),
    retry_count: integer().notNull().default(0),
  },
  (t) => [
    index("idx_automation_run_automation").on(t.automation_id),
    index("idx_automation_run_status").on(t.status),
    index("idx_automation_run_started").on(t.started_at),
  ],
);

// ---- Phase 2: Employee Event Binding (issue #375) ----

export const employeeEventBinding = sqliteTable(
  "employee_event_binding",
  {
    id: text().primaryKey(),

    // Binding target
    employee_id: text().notNull(),
    automation_id: text().notNull(),

    // Binding type
    binding_type: text().notNull(), // "primary" | "fallback" | "specialist"

    // Match conditions
    match_conditions: text().notNull(), // JSON: match conditions (project, repository, labels, etc)

    // Priority
    priority: integer().notNull().default(0),

    // Status
    enabled: integer().notNull().default(1),

    // Statistics
    total_assigned: integer().notNull().default(0),
    last_assigned_at: integer(),

    created_at: integer().notNull(),
    created_by: text().notNull(),
  },
  (t) => [
    index("idx_employee_event_binding_employee").on(t.employee_id),
    index("idx_employee_event_binding_automation").on(t.automation_id),
    index("idx_employee_event_binding_type").on(t.binding_type),
    index("idx_employee_event_binding_enabled").on(t.enabled),
  ],
);

// ---- Phase 2: Employee Autonomy Policy (issue #376) ----

export const employeeAutonomyPolicy = sqliteTable(
  "employee_autonomy_policy",
  {
    id: text().primaryKey(),
    employee_id: text().notNull(),

    // Autonomy level
    autonomy_level: text().notNull(), // "L0" | "L1" | "L2" | "L3"

    // Permission configuration
    allowed_operations: text().notNull(), // JSON: allowed operations list
    forbidden_operations: text(), // JSON: forbidden operations list

    // Constraints
    constraints: text().notNull(), // JSON: constraint conditions

    // Approval rules
    approval_rules: text(), // JSON: operations requiring approval

    // Status
    enabled: integer().notNull().default(1),

    created_at: integer().notNull(),
    created_by: text().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    index("idx_employee_autonomy_policy_employee").on(t.employee_id),
    index("idx_employee_autonomy_policy_level").on(t.autonomy_level),
    index("idx_employee_autonomy_policy_enabled").on(t.enabled),
  ],
);

export const executionConstraint = sqliteTable(
  "execution_constraint",
  {
    id: text().primaryKey(),
    automation_id: text().notNull(),

    // Constraint type
    constraint_type: text().notNull(), // "budget" | "time" | "retry" | "delegation_depth" | "custom"

    // Constraint value
    max_value: real(), // Maximum value (budget, time, etc)
    max_count: integer(), // Maximum count (retries, delegation depth, etc)

    // Stop condition
    stop_condition: text(), // JSON: stop condition expression

    created_at: integer().notNull(),
  },
  (t) => [
    index("idx_execution_constraint_automation").on(t.automation_id),
    index("idx_execution_constraint_type").on(t.constraint_type),
  ],
);

// ---- Phase 2: Reporter Integration (issue #377) ----

export const reportPolicy = sqliteTable(
  "report_policy",
  {
    id: text().primaryKey(),
    automation_id: text().notNull(),

    // Report targets
    targets: text().notNull(), // JSON: report targets list

    // Report level
    report_level: text().notNull(), // "immediate" | "on_completion" | "digest" | "exception_only"

    // Report format
    format: text().notNull().default("auto"), // "auto" | "text" | "card" | "digest"

    // Trigger conditions
    trigger_conditions: text(), // JSON: conditions that trigger reporting

    // Status
    enabled: integer().notNull().default(1),

    created_at: integer().notNull(),
    created_by: text().notNull(),
  },
  (t) => [
    index("idx_report_policy_automation").on(t.automation_id),
    index("idx_report_policy_level").on(t.report_level),
    index("idx_report_policy_enabled").on(t.enabled),
  ],
);

export const report = sqliteTable(
  "report",
  {
    id: text().primaryKey(),
    automation_id: text().notNull(),
    ticket_id: text().notNull(),

    // Report content
    title: text().notNull(),
    summary: text().notNull(),
    details: text(), // JSON: detailed content

    // Artifact references
    artifacts: text(), // JSON: Artifact ID list

    // Report target
    target_type: text().notNull(), // "user" | "workspace" | "channel" | "external"
    target_id: text().notNull(),

    // Status
    status: text().notNull().default("pending"), // "pending" | "sent" | "failed" | "read"
    sent_at: integer(),
    read_at: integer(),

    // Error information
    error_message: text(),

    created_at: integer().notNull(),
  },
  (t) => [
    index("idx_report_automation").on(t.automation_id),
    index("idx_report_ticket").on(t.ticket_id),
    index("idx_report_status").on(t.status),
  ],
);

// ---- Phase 2: GitLab Integration (issue #378) ----

export const gitlabMrTracking = sqliteTable(
  "gitlab_mr_tracking",
  {
    id: text().primaryKey(),

    // GitLab information
    project_id: text().notNull(),
    mr_iid: integer().notNull(), // MR IID (unique within project)
    mr_url: text().notNull(),

    // Last processed commit
    last_processed_commit_sha: text().notNull(),
    last_processed_at: integer().notNull(),

    // Processing status
    status: text().notNull().default("tracking"), // "tracking" | "completed" | "closed"

    // Related information
    automation_id: text().notNull(),
    primary_ticket_id: text().notNull(), // Primary Ticket
    employee_id: text().notNull(),

    // Statistics
    total_commits_processed: integer().notNull().default(0),
    total_reviews_generated: integer().notNull().default(0),
    total_issues_found: integer().notNull().default(0),

    created_at: integer().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    uniqueIndex("idx_gitlab_mr_tracking_project_mr").on(t.project_id, t.mr_iid),
    index("idx_gitlab_mr_tracking_project").on(t.project_id),
    index("idx_gitlab_mr_tracking_status").on(t.status),
  ],
);

export const gitlabMrReview = sqliteTable(
  "gitlab_mr_review",
  {
    id: text().primaryKey(),
    tracking_id: text().notNull(),

    // Commit information
    commit_sha: text().notNull(),
    commit_message: text(),
    author: text(),

    // Review content
    review_type: text().notNull(), // "initial" | "incremental" | "recheck"
    findings: text().notNull(), // JSON: list of found issues
    summary: text().notNull(),

    // Risk level
    risk_level: text().notNull(), // "low" | "medium" | "high" | "critical"

    // Actions taken
    actions_taken: text(), // JSON: actions executed (comment, create issue, etc)

    // Status
    status: text().notNull().default("completed"), // "completed" | "failed" | "pending_approval"

    // Error information
    error_message: text(),

    created_at: integer().notNull(),
  },
  (t) => [
    index("idx_gitlab_mr_review_tracking").on(t.tracking_id),
    index("idx_gitlab_mr_review_commit").on(t.commit_sha),
    index("idx_gitlab_mr_review_status").on(t.status),
  ],
);

// ---- Phase 2: Scheduled Automation (issue #379) ----

export const scheduledAutomation = sqliteTable(
  "scheduled_automation",
  {
    id: text().primaryKey(),
    automation_id: text().notNull(),

    // Schedule configuration
    schedule_type: text().notNull(), // "cron" | "interval" | "fixed_time"
    cron_expression: text(), // Cron expression (if cron type)
    interval_seconds: integer(), // Interval in seconds (if interval type)
    fixed_time: text(), // Fixed time HH:MM (if fixed_time type)
    timezone: text().notNull().default("UTC"), // Timezone

    // Execution configuration
    retry_policy: text(), // JSON: retry policy
    timeout_seconds: integer(),

    // Status
    enabled: integer().notNull().default(0),
    next_run_at: integer(), // Next run time
    last_run_at: integer(),

    // Statistics
    total_runs: integer().notNull().default(0),
    successful_runs: integer().notNull().default(0),
    failed_runs: integer().notNull().default(0),

    created_at: integer().notNull(),
    created_by: text().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    index("idx_scheduled_automation_automation").on(t.automation_id),
    index("idx_scheduled_automation_enabled").on(t.enabled),
    index("idx_scheduled_automation_next_run").on(t.next_run_at),
  ],
);

export const scheduledRun = sqliteTable(
  "scheduled_run",
  {
    id: text().primaryKey(),
    scheduled_automation_id: text().notNull(),

    // Execution information
    scheduled_for: integer().notNull(), // Scheduled execution time
    started_at: integer(),
    completed_at: integer(),

    // Status
    status: text().notNull().default("pending"), // "pending" | "running" | "completed" | "failed" | "skipped"

    // Result
    ticket_id: text(), // Created Ticket
    result_summary: text(),
    cost: real(),

    // Error information
    error_message: text(),
    retry_count: integer().notNull().default(0),

    // Context passing
    previous_run_id: text(), // Previous run ID (for context passing)

    created_at: integer().notNull(),
  },
  (t) => [
    index("idx_scheduled_run_automation").on(t.scheduled_automation_id),
    index("idx_scheduled_run_status").on(t.status),
    index("idx_scheduled_run_scheduled").on(t.scheduled_for),
  ],
);

// ---- Phase 2: Autonomous Follow-up (issue #380) ----

export const taskFollowup = sqliteTable(
  "task_followup",
  {
    id: text().primaryKey(),
    ticket_id: text().notNull(), // Related main task
    employee_id: text().notNull(),

    // Follow-up type
    followup_type: text().notNull(), // "watch" | "monitor" | "iterate" | "escalate"

    // Tracking target
    target_type: text().notNull(), // "event" | "commit" | "comment" | "status" | "custom"
    target_identifier: text().notNull(), // Target identifier (e.g., MR IID, Commit SHA)

    // Follow-up policy
    followup_policy: text().notNull(), // JSON: follow-up policy configuration

    // Status
    status: text().notNull().default("active"), // "active" | "paused" | "completed" | "cancelled"

    // Statistics
    check_count: integer().notNull().default(0),
    last_check_at: integer(),
    next_check_at: integer(),

    // Progress tracking
    progress_notes: text(), // JSON: progress notes array

    created_at: integer().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    index("idx_task_followup_ticket").on(t.ticket_id),
    index("idx_task_followup_employee").on(t.employee_id),
    index("idx_task_followup_status").on(t.status),
    index("idx_task_followup_next_check").on(t.next_check_at),
  ],
);

export const followupCheck = sqliteTable(
  "followup_check",
  {
    id: text().primaryKey(),
    followup_id: text().notNull(),

    // Check information
    checked_at: integer().notNull(),

    // Check result
    result: text().notNull(), // JSON: check result
    status_changed: integer().notNull().default(0), // Boolean: 0=false, 1=true

    // Actions taken
    actions_taken: text(), // JSON: list of actions executed

    // Whether to continue follow-up
    should_continue: integer().notNull().default(1), // Boolean: 0=false, 1=true

    // Next check time
    next_check_at: integer(),

    created_at: integer().notNull(),
  },
  (t) => [
    index("idx_followup_check_followup").on(t.followup_id),
    index("idx_followup_check_time").on(t.checked_at),
  ],
);

// ---- Phase 2: Mesh Automation (issue #381) ----

export const meshAutomation = sqliteTable(
  "mesh_automation",
  {
    id: text().primaryKey(),
    automation_id: text().notNull(),

    // Source node information
    source_node_id: text().notNull(),

    // Target node information
    target_node_id: text().notNull(),

    // Delegation policy
    delegation_policy: text().notNull(), // JSON: delegation policy configuration

    // Routing rules
    routing_rules: text().notNull(), // JSON: routing rules (project, repository, etc)

    // Status
    enabled: integer().notNull().default(0),

    // Statistics
    total_delegations: integer().notNull().default(0),
    successful_delegations: integer().notNull().default(0),
    failed_delegations: integer().notNull().default(0),

    created_at: integer().notNull(),
    created_by: text().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    index("idx_mesh_automation_automation").on(t.automation_id),
    index("idx_mesh_automation_source").on(t.source_node_id),
    index("idx_mesh_automation_target").on(t.target_node_id),
    index("idx_mesh_automation_enabled").on(t.enabled),
  ],
);

export const meshDelegationRun = sqliteTable(
  "mesh_delegation_run",
  {
    id: text().primaryKey(),
    mesh_automation_id: text().notNull(),

    // Event information
    event_id: text().notNull(), // Source node event ID

    // Delegation information
    source_ticket_id: text().notNull(), // Source node Ticket
    target_ticket_id: text(), // Target node Ticket (if created)

    // Employee information
    source_employee_id: text().notNull(),
    target_employee_id: text(),

    // Status
    status: text().notNull().default("pending"), // "pending" | "delegated" | "completed" | "failed" | "timeout"

    // Result information
    result_artifacts: text(), // JSON: result Artifact list
    result_summary: text(),

    // Cost information
    cost: real(),
    duration_seconds: integer(),

    // Error information
    error_message: text(),

    created_at: integer().notNull(),
    completed_at: integer(),
  },
  (t) => [
    index("idx_mesh_delegation_run_automation").on(t.mesh_automation_id),
    index("idx_mesh_delegation_run_status").on(t.status),
  ],
);

// Issue #396: Identity Trust & Pairing System
// 统一身份认证:ExternalIdentity/IdentityMapping/ChannelTrust/PairingSession/Device


/** 外部身份(enterprise IM open_id / chat-app user_id / community-app id 等) */
export const externalIdentity = sqliteTable("external_identity", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(), // identity provider id(enterprise-im/chat-app/community-app/…)
  subject: text("subject").notNull(), // 平台内唯一 id(open_id/user_id/…)
  tenant: text("tenant"), // 多租户场景(飞书 tenant_key / Slack team_id)
  displayName: text("display_name"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

/** 外部身份 → COSPI Principal 映射(与 ChannelTrust 分开:信任来源 ≠ 自动创建用户) */
export const identityMapping = sqliteTable("identity_mapping", {
  id: text("id").primaryKey(),
  externalIdentityId: text("external_identity_id").notNull().references(() => externalIdentity.id),
  principalId: text("principal_id").notNull(), // COSPI Principal(user/employee/service)
  mappingType: text("mapping_type").notNull(), // pairing / trusted_channel / manual / admin_bind
  trustedChannelId: text("trusted_channel_id"), // 经哪个 trusted channel 映射
  status: text("status").notNull().default("active"), // active / revoked / pending
  createdBy: text("created_by"), // 谁创建的映射(user_id / admin)
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  revokedAt: text("revoked_at"),
});

/** Channel 信任配置(信任哪个身份来源,不是信任任意 user_id) */
export const channelTrust = sqliteTable("channel_trust", {
  id: text("id").primaryKey(),
  channelId: text("channel_id").notNull(), // channel plugin id
  issuer: text("issuer").notNull(), // 身份声明来源标识(enterprise-im / chat-app-bot)
  identityField: text("identity_field").notNull(), // 从消息提取身份的字段(open_id / from.id)
  trustEnabled: integer("trust_enabled", { mode: "boolean" }).notNull().default(false),
  mappingStrategy: text("mapping_strategy").notNull().default("pre_registered"), // pre_registered / auto_create / reject
  unknownUserPolicy: text("unknown_user_policy").notNull().default("reject"), // reject / prompt_pairing / anonymous
  signatureVerified: integer("signature_verified", { mode: "boolean" }).notNull().default(false), // webhook 签名已验证
  replayProtection: integer("replay_protection", { mode: "boolean" }).notNull().default(false), // 时间戳+nonce 防重放
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

/** 配对会话(一次性、短时、限流) */
export const pairingSession = sqliteTable("pairing_session", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(), // 8XK-29PQ 格式,不可预测
  principalId: text("principal_id").notNull(), // 发起配对的目标用户
  channelId: text("channel_id"), // 预期 Channel(可选,Panel 发起时用户还没在 IM 输入)
  status: text("status").notNull().default("pending"), // pending / confirmed / expired / revoked
  expiresAt: text("expires_at").notNull(), // 短时有效(5-15 分钟)
  usedAt: text("used_at"), // 单次使用
  confirmedAt: text("confirmed_at"), // Panel 最终确认时间
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

/** 已配对设备(Channel Account Pairing ≠ Device Pairing,数据模型区分) */
export const device = sqliteTable("device", {
  id: text("id").primaryKey(),
  principalId: text("principal_id").notNull(),
  deviceType: text("device_type").notNull(), // channel_account / desktop / mobile / cli
  deviceName: text("device_name"),
  channelTrustId: text("channel_trust_id"), // 若为 channel_account,关联的信任配置
  status: text("status").notNull().default("active"), // active / disabled / revoked
  lastSeenAt: text("last_seen_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

/** 设备认证凭证(Device Credential,独立于 Channel Bot Token) */
export const deviceCredential = sqliteTable("device_credential", {
  id: text("id").primaryKey(),
  deviceId: text("device_id").notNull().references(() => device.id),
  credentialType: text("credential_type").notNull(), // api_key / oauth_token / certificate
  credentialRef: text("credential_ref").notNull(), // secret:// 引用,不内联明文
  scopes: text("scopes"), // JSON array: ["chat", "calendar.read"]
  expiresAt: text("expires_at"),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

/** 认证会话(当前请求的认证上下文,短期,不永久存储) */
export const authenticationSession = sqliteTable("authentication_session", {
  id: text("id").primaryKey(),
  principalId: text("principal_id").notNull(),
  authenticationMethod: text("authentication_method").notNull(), // anonymous / pairing / trusted_channel / device_credential
  channelId: text("channel_id"),
  externalIdentityId: text("external_identity_id"),
  channelTrustId: text("trusted_channel_id"),
  deviceId: text("device_id"),
  context: text("context"), // JSON: {user_id, workspace_id, channel_id, task_id}
  expiresAt: text("expires_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});
