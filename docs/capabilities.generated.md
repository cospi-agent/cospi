<!-- AUTO-GENERATED FILE — DO NOT EDIT MANUALLY. -->
<!-- Run `node tools/gen-capabilities.mjs` to regenerate; CI checks drift via `--check`. -->

# 能力事实矩阵（自动生成）

> 本文件由 `tools/gen-capabilities.mjs` 直接从代码真源抽取生成，**禁止手工修改**。文档正文引用事实与能力清单时统一指回本页锚点，避免手抄数字与名称腐化。

## 目录

- [发布包拓扑序](#packages)
- [插件 Manifest 与能力面](#plugin-manifest)
- [CLI 命令注册表](#cli-commands)
- [Engine 状态转移表](#stage-transitions)
- [SQLite / Drizzle 数据表结构](#schema-tables)
- [MCP HTTP 单面登记工具](#mcp-tools)
- [控制面板页签清单](#panel-tabs)
- [可执行规格台架清单](#spec-tests)

<a id="packages"></a>
## 发布包拓扑序

真源：`tools/publish-order.mjs`（`PUBLISH_ORDER`）与各 `packages/*/package.json`。

| 序号 | 目录 | npm 包名 | 说明 |
| --- | --- | --- | --- |
| 1 | `packages/core` | `@cospi/core` | - |
| 2 | `packages/repofs` | `@cospi/repofs` | - |
| 3 | `packages/plugin` | `@cospi/plugin` | - |
| 4 | `packages/kernel` | `@cospi/kernel` | - |
| 5 | `packages/modelgw` | `@cospi/modelgw` | - |
| 6 | `packages/channel` | `@cospi/channel` | - |
| 7 | `packages/agui` | `@cospi/agui` | AG-UI envelope crosswalk (issue #231 / #235): 31 类事件词表 + 三面向映射 + 回合显示模型 + 测试替身。零运行时依赖(无 fetch、无 @ag-ui/* SDK);在 publish 拓扑(PUBLISH_ORDER,0 依赖边)。 |
| 8 | `packages/router` | `@cospi/router` | - |
| 9 | `packages/webview` | `@cospi/webview` | - |
| 10 | `packages/magpie-plugin` | `@cospi/magpie-plugin` | magpie plugin for cospi: an Agents-page adapter that points cospi at magpie's gateway (Usage attributed as magpie-cospi) plus a page that loads the cospi panel |
| 11 | `packages/cli` | `@cospi/cli` | cospi — 省 token 的个人数字员工平台:cospi init 初始化目录,cospi start 起 daemon,全程可查可管可迁移 |

<a id="plugin-manifest"></a>
## 插件 Manifest 与能力面

真源：`packages/plugin/src/index.ts`、`packages/plugin/src/manager.ts`、`packages/core/src/perms.ts`、`plugins/`。

- **Manifest 版本**：`MANIFEST_VERSION = 1` · 渠道输出契约 `CHANNEL_MANIFEST_VERSION = 2`
- **宿主能力词表（`HOST_CAPABILITIES`）**：`long-connection` / `local-process` / `stdio`
- **七域词表（`DOMAINS`）**：`event` / `trigger` / `ticket` / `executor` / `report` / `env` / `model`
- **兼容老权限词表（`PERMISSIONS`）**：`channel` / `cron` / `effect` / `events` / `exec` / `http` / `knowledge` / `log_sink` / `pi_extension` / `submit` / `sync` / `trigger`

### 角色域模板（`ROLE_DOMAINS`）

| 角色（`role`） | 默认授予域（`env` 恒由 manifest 声明决定） |
| --- | --- |
| `channel` | `event`, `report` |
| `source` | `event`, `ticket`, `report` |
| `executor` | `executor`, `ticket` |
| `provider` | `model` |
| `tool` | `event`, `trigger`, `ticket`, `executor`, `report` |

### `PluginEntry` Manifest 声明字段（`cospi plugin inspect` 核验面）

| 字段 | 类型 |
| --- | --- |
| `module` | `string` |
| `name` | `string` |
| `enabled` | `boolean` |
| `permissions` | `string[]` |
| `config` | `unknown` |
| `requires` | `string[]` |
| `only_on` | `"primary" \| "satellite"` |
| `requires_host` | `string[]` |
| `min_core_version` | `string` |
| `manifest_version` | `number` |
| `pi_extensions` | `PiExtensionMeta[]` |
| `env` | `PluginEnvDecl[]` |
| `source` | `PluginSource` |
| `role` | `Role` |

### 主仓内置插件（`plugins/`）

| 文件 | 渠道名 | 输出契约 `manifest_version` |
| --- | --- | --- |
| `plugins/console.ts` | `console` | `2` |
| `plugins/webapp.ts` | `web` | `2` |

<a id="cli-commands"></a>
## CLI 命令注册表

真源：`packages/cli/src/main.ts` 顶层命令分发 `switch`。

| 命令 | 入口函数 |
| --- | --- |
| `cospi processor` | `cmdProcessorScan` |
| `cospi token` | `cmdToken` |
| `cospi panel` | `cmdPanel` |
| `cospi create` | `cmdCreate` |
| `cospi init` | `cmdCreate` |
| `cospi start` | `cmdStart` |
| `cospi stop` | `cmdStop` |
| `cospi submit` | `cmdSubmit` |
| `cospi chat` | `cmdChat` |
| `cospi trigger` | `cmdTrigger` |
| `cospi triage` | `cmdTriage` |
| `cospi ls` | `cmdLs` |
| `cospi show` | `cmdShow` |
| `cospi usage` | `cmdUsage` |
| `cospi env` | `cmdEnv` |
| `cospi assets` | `cmdAssets` |
| `cospi wiki` | `cmdWiki` |
| `cospi format` | `cmdFormat` |
| `cospi repo` | `cmdRepo` |
| `cospi integrate` | `cmdIntegrate` |
| `cospi acp` | `cmdAcp` |
| `cospi tui` | `cmdTui` |
| `cospi fn` | `cmdFn` |
| `cospi runner` | `cmdRunner` |
| `cospi identity` | `cmdIdentity` |
| `cospi reconcile` | `cmdReconcile` |
| `cospi uninstall` | `cmdUninstall` |
| `cospi service` | `cmdService` |
| `cospi curate` | `cmdCurate` |
| `cospi review` | `cmdReview` |
| `cospi pending` | `cmdPending` |
| `cospi hooks` | `cmdHooks` |
| `cospi doctor` | `cmdDoctor` |
| `cospi upgrade` | `cmdUpgrade` |
| `cospi managed-replay` | `cmdManagedReplay` |
| `cospi audit` | `cmdAudit` |
| `cospi backup` | `cmdBackup` |
| `cospi restore` | `cmdRestore` |
| `cospi plugin` | `cmdPlugin` |
| `cospi skill` | `cmdSkill` |
| `cospi template` | `cmdTemplate` |
| `cospi employee` | `cmdEmployee` |
| `cospi grant` | `cmdGrant` |

<a id="stage-transitions"></a>
## Engine 状态转移表

真源：`packages/core/src/engine.ts`（`DEFAULT_STAGE_TRANSITIONS`；运行时可由 `<stateDir>/config/stages.json` 整表覆盖）。

| 当前阶段（`from`） | 允许目标阶段（`to`） |
| --- | --- |
| `open` | `queued`, `ended`, `failed` |
| `queued` | `working`, `waiting_exec`, `waiting_human`, `ended`, `failed` |
| `working` | `queued`, `waiting_exec`, `waiting_human`, `ready`, `ended`, `failed` |
| `waiting_exec` | `queued`, `working`, `ended`, `failed` |
| `waiting_human` | `queued`, `working`, `ended`, `failed` |
| `ready` | `reopened` |
| `failed` | `reopened` |
| `ended` | `reopened` |
| `reopened` | `queued`, `working`, `waiting_exec`, `waiting_human`, `ended`, `failed` |

<a id="schema-tables"></a>
## SQLite / Drizzle 数据表结构

真源：`packages/core/src/schema.ts`（`sqliteTable` 声明）。

| 表名 | Schema 符号 | 字段 |
| --- | --- | --- |
| `trigger_msg` | `triggerMsg` | `id`, `ts`, `source`, `channel`, `sender`, `text` |
| `ticket` | `ticket` | `id`, `created_ts`, `updated_ts`, `stage`, `blocked_reason`, `external_ref`, `source`, `title`, `brief`, `trigger`, `origin_trigger`, `model_alias`, `env_tier`, `repo`, `report`, `report_ts`, `exec_hint`, `caps`, `exec_attempts`, `kind`, `budget_calls`, `budget_tokens`, `priority`, `turn_ref`, `report_json`, `human`, `consumer`, `visibility`, `origin`, `destructive`, `review_of`, `dryrun`, `asset_sha`, `asset_dirty`, `plan_hash`, `hop_count`, `origin_node`, `parent_id`, `sub_policy`, `delegation`, `deliver_targets`, `action_ref` |
| `assignment` | `assignment` | `id`, `ticket_id`, `created_ts`, `started_ts`, `ended_ts`, `status`, `cwd`, `session_dir`, `pid`, `result`, `error`, `tokens_in`, `tokens_out`, `cost`, `action_ref` |
| `stage_history` | `stageHistory` | `id`, `ticket_id`, `stage`, `from_stage`, `ts`, `note` |
| `inbox_state` | `inboxState` | `key`, `read_ts`, `snooze_until`, `archived_ts` |
| `inbox_mute` | `inboxMute` | `scope`, `until_ts` |
| `decision_log` | `decisionLog` | `id`, `ts`, `point`, `subject`, `input`, `mode`, `decision`, `confidence`, `funnel`, `conflict` |
| `effects` | `effects` | `id`, `kind`, `payload`, `status`, `attempts`, `next_ts`, `last_error`, `once_key`, `priority` |
| `report_artifact` | `reportArtifact` | `assignment_id`, `artifact_ref`, `target`, `ticket_id`, `kind`, `sha256`, `scope`, `ts`, `sent_ts` |
| `domain_events` | `domainEvents` | `id`, `ts`, `type`, `subject`, `data` |
| `usage_ledger` | `usageLedger` | `id`, `gw_request_id`, `ts`, `trigger`, `identity`, `consumer`, `purpose`, `ticket`, `assignment`, `provider`, `model_id`, `model_class`, `tokens_in`, `tokens_out`, `cache_read`, `reasoning`, `transport`, `status`, `latency_ms`, `http_status`, `cost`, `basis`, `turn_ref`, `scene`, `format` |
| `trigger_queue` | `triggerQueue` | `id`, `ts`, `source`, `kind`, `key`, `text`, `status`, `verdict`, `verdict_by`, `ticket_id`, `next_ts` |
| `exec_leases` | `execLeases` | `id`, `ticket_id`, `executor`, `created_ts`, `expires_ts`, `assignment_id`, `status` |
| `exec_action_ref` | `execActionRef` | `action_ref`, `issue_id`, `action_type`, `once_key`, `state`, `count`, `max_uses`, `used_by`, `cost`, `kind`, `error`, `session_key`, `ts`, `expires_ts` |
| `exec_health` | `execHealth` | `executor`, `last_seen` |
| `worker_token` | `workerToken` | `token`, `user`, `scope`, `lease_id`, `assignment_id`, `created_ts` |
| `person` | `person` | `id`, `display`, `role`, `created_ts` |
| `identity` | `identity` | `provider`, `external_id`, `person_id`, `note`, `claimed_ts`, `revoked_ts` |
| `claim_code` | `claimCode` | `code`, `provider`, `external_id`, `created_ts`, `expires_ts`, `used_ts` |
| `env_kv` | `envKv` | `key`, `value`, `updated_ts`, `expires_ts` |
| `tool_history` | `toolHistory` | `assignment_id`, `seq`, `tool`, `ok`, `duration_ms`, `ts` |
| `im_notify` | `imNotify` | `ticket_id`, `assignment_id`, `sent_ts`, `claim_ts` |
| `plugin_cron` | `extCron` | `name`, `next_ts` |
| `router_message` | `routerMessage` | `session_id`, `seq`, `role`, `content`, `ts` |
| `wiki_meta` | `wikiMeta` | `repo`, `path`, `title`, `size`, `mtime`, `source` |
| `wiki_doc` | `wikiDoc` | `repo`, `path`, `title`, `body` |
| `wiki_acl` | `wikiAcl` | `repo`, `path`, `acl`, `source` |
| `sync_cursor` | `syncCursor` | `source`, `cursor`, `ts` |
| `sync_record` | `syncRecord` | `origin_node`, `entity_type`, `entity_id`, `seq`, `payload`, `ts` |
| `vfs_node` | `vfsNode` | `person_id`, `path`, `kind`, `content`, `summary`, `tags`, `rev`, `content_hash`, `created_at`, `updated_at` |
| `workspace_pending` | `workspacePending` | `id`, `person_id`, `path`, `kind`, `content`, `summary`, `tags`, `status`, `created_ts`, `decided_ts`, `decided_by`, `apply_error` |
| `resource_catalog` | `resourceCatalog` | `id`, `type`, `path`, `title`, `description`, `version`, `created_ts`, `updated_ts`, `state`, `card` |
| `resource_grant` | `resourceGrant` | `id`, `subject`, `resource_id`, `level`, `created_ts`, `expires_ts`, `granted_by`, `note` |
| `person_group` | `personGroup` | `person_id`, `group_name`, `created_ts` |
| `event_source` | `eventSource` | `id`, `name`, `type`, `config`, `status`, `verification`, `created_at`, `created_by`, `updated_at` |
| `event` | `event` | `id`, `source_id`, `event_type`, `payload`, `headers`, `idempotency_key`, `fingerprint`, `status`, `processed_at`, `error_message`, `trigger_rule_id`, `ticket_id`, `received_at` |
| `trigger_rule` | `triggerRule` | `id`, `name`, `automation_id`, `source_id`, `event_types`, `filters`, `employee_selector`, `routing_policy`, `priority`, `enabled`, `created_at`, `updated_at` |
| `automation` | `automation` | `id`, `name`, `description`, `employee_selector`, `employee_scope`, `trigger_config`, `execution_mode`, `max_retries`, `timeout_seconds`, `budget_limit`, `permissions`, `reporting_config`, `enabled`, `status`, `version`, `previous_version_id`, `total_runs`, `successful_runs`, `failed_runs`, `last_run_at`, `total_cost`, `created_at`, `created_by`, `updated_at` |
| `automation_run` | `automationRun` | `id`, `automation_id`, `automation_version`, `trigger_event_id`, `trigger_type`, `ticket_id`, `employee_id`, `status`, `started_at`, `completed_at`, `result_summary`, `artifacts`, `cost`, `error_message`, `retry_count` |
| `employee_event_binding` | `employeeEventBinding` | `id`, `employee_id`, `automation_id`, `binding_type`, `match_conditions`, `priority`, `enabled`, `total_assigned`, `last_assigned_at`, `created_at`, `created_by` |
| `employee_autonomy_policy` | `employeeAutonomyPolicy` | `id`, `employee_id`, `autonomy_level`, `allowed_operations`, `forbidden_operations`, `constraints`, `approval_rules`, `enabled`, `created_at`, `created_by`, `updated_at` |
| `execution_constraint` | `executionConstraint` | `id`, `automation_id`, `constraint_type`, `max_value`, `max_count`, `stop_condition`, `created_at` |
| `report_policy` | `reportPolicy` | `id`, `automation_id`, `targets`, `report_level`, `format`, `trigger_conditions`, `enabled`, `created_at`, `created_by` |
| `report` | `report` | `id`, `automation_id`, `ticket_id`, `title`, `summary`, `details`, `artifacts`, `target_type`, `target_id`, `status`, `sent_at`, `read_at`, `error_message`, `created_at` |
| `gitlab_mr_tracking` | `gitlabMrTracking` | `id`, `project_id`, `mr_iid`, `mr_url`, `last_processed_commit_sha`, `last_processed_at`, `status`, `automation_id`, `primary_ticket_id`, `employee_id`, `total_commits_processed`, `total_reviews_generated`, `total_issues_found`, `created_at`, `updated_at` |
| `gitlab_mr_review` | `gitlabMrReview` | `id`, `tracking_id`, `commit_sha`, `commit_message`, `author`, `review_type`, `findings`, `summary`, `risk_level`, `actions_taken`, `status`, `error_message`, `created_at` |
| `scheduled_automation` | `scheduledAutomation` | `id`, `automation_id`, `schedule_type`, `cron_expression`, `interval_seconds`, `fixed_time`, `timezone`, `retry_policy`, `timeout_seconds`, `enabled`, `next_run_at`, `last_run_at`, `total_runs`, `successful_runs`, `failed_runs`, `created_at`, `created_by`, `updated_at` |
| `scheduled_run` | `scheduledRun` | `id`, `scheduled_automation_id`, `scheduled_for`, `started_at`, `completed_at`, `status`, `ticket_id`, `result_summary`, `cost`, `error_message`, `retry_count`, `previous_run_id`, `created_at` |
| `task_followup` | `taskFollowup` | `id`, `ticket_id`, `employee_id`, `followup_type`, `target_type`, `target_identifier`, `followup_policy`, `status`, `check_count`, `last_check_at`, `next_check_at`, `progress_notes`, `created_at`, `updated_at` |
| `followup_check` | `followupCheck` | `id`, `followup_id`, `checked_at`, `result`, `status_changed`, `actions_taken`, `should_continue`, `next_check_at`, `created_at` |
| `mesh_automation` | `meshAutomation` | `id`, `automation_id`, `source_node_id`, `target_node_id`, `delegation_policy`, `routing_rules`, `enabled`, `total_delegations`, `successful_delegations`, `failed_delegations`, `created_at`, `created_by`, `updated_at` |
| `mesh_delegation_run` | `meshDelegationRun` | `id`, `mesh_automation_id`, `event_id`, `source_ticket_id`, `target_ticket_id`, `source_employee_id`, `target_employee_id`, `status`, `result_artifacts`, `result_summary`, `cost`, `duration_seconds`, `error_message`, `created_at`, `completed_at` |
| `external_identity` | `externalIdentity` | `id`, `provider`, `subject`, `tenant`, `display_name`, `created_at`, `updated_at` |
| `identity_mapping` | `identityMapping` | `id`, `external_identity_id`, `principal_id`, `mapping_type`, `trusted_channel_id`, `status`, `created_by`, `created_at`, `revoked_at` |
| `channel_trust` | `channelTrust` | `id`, `channel_id`, `issuer`, `identity_field`, `trust_enabled`, `mapping_strategy`, `unknown_user_policy`, `signature_verified`, `replay_protection`, `created_at`, `updated_at` |
| `pairing_session` | `pairingSession` | `id`, `code`, `principal_id`, `channel_id`, `status`, `expires_at`, `used_at`, `confirmed_at`, `created_at` |
| `device` | `device` | `id`, `principal_id`, `device_type`, `device_name`, `channel_trust_id`, `status`, `last_seen_at`, `created_at` |
| `device_credential` | `deviceCredential` | `id`, `device_id`, `credential_type`, `credential_ref`, `scopes`, `expires_at`, `revoked_at`, `created_at` |
| `authentication_session` | `authenticationSession` | `id`, `principal_id`, `authentication_method`, `channel_id`, `external_identity_id`, `trusted_channel_id`, `device_id`, `context`, `expires_at`, `created_at` |

<a id="mcp-tools"></a>
## MCP HTTP 单面登记工具

真源：`packages/cli/src/routes.ts`（`WEB_MCP_TOOLS`，daemon `POST /v1/mcp` 无状态单面）。

| 工具名 | 标题 | admin 写闸（`write`） | 附加 scope / skillLevel 约束 |
| --- | --- | --- | --- |
| `ticket_query` | 查询票 | no | - |
| `usage_query` | 查账(用量台账) | no | - |
| `event_query` | 查事件(domain_events) | no | - |
| `registry_query` | 查注册面 | no | scopes: admin |
| `effect_query` | 查 effect 队列(只读) | no | - |
| `drift_inspect` | 触发漂移巡检 | yes | scopes: admin |
| `format_list` | 查询输出契约(format 清单) | no | - |
| `format_get` | 读取单个输出契约(带 schema) | no | - |
| `skill_list` | 列出场景技能 | no | skillLevel: read |
| `skill_get` | 读取技能正文 | no | skillLevel: read |
| `submit_task` | 投递任务(建票) | no | scopes: admin/panel/chat |
| `skill_run` | 跑场景技能 | no | skillLevel: use |
| `wiki_search` | 检索项目 wiki | no | - |

<a id="panel-tabs"></a>
## 控制面板页签清单

真源：`packages/webview/ui/src/App.tsx`（`<TabsList>` 内联声明）。

| `value` | 显示名 | 渲染条件 |
| --- | --- | --- |
| `board` | 看板 | 常驻 |
| `history` | 历史 | 常驻 |
| `env` | 环境变量 | 常驻 |
| `events` | 事件 | 常驻 |
| `triggers` | 触发 | 常驻 |
| `registry` | 注册 | 常驻 |
| `usage` | 用量 | 常驻 |
| `compare` | 对比 | 常驻 |
| `recon` | 对账 | 常驻 |
| `otlp` | OTLP 出库 | 常驻 |
| `logs` | 日志 | 常驻 |
| `skills` | 技能 | 常驻 |
| `pluginpages` | 插件页 | 常驻 |
| `plugins` | 插件 | 常驻 |
| `resources` | 资源 | 常驻 |
| `runs` | 运行文件 | 常驻 |
| `approvals` | 审批 | 条件渲染(full 视图且有审批数据时) |
| `identity` | 身份 | 常驻 |
| `members` | 成员 | 条件渲染(仅 admin scope) |

<a id="spec-tests"></a>
## 可执行规格台架清单

真源：`.github/workflows/ci.yml` 与 `tools/*-test.mjs`（由 `tools/ci-test-manifest.mjs` 双向守卫）。

- `tools/access-test.mjs`
- `tools/acl-test.mjs`
- `tools/acp-test.mjs`
- `tools/action-callback-test.mjs`
- `tools/agent-mesh-a2a-test.mjs`
- `tools/agui-envelope-test.mjs`
- `tools/artifactlink-test.mjs`
- `tools/ask-panel-test.mjs`
- `tools/asset-capture-test.mjs`
- `tools/asset-face-test.mjs`
- `tools/asset-feed-test.mjs`
- `tools/assets-test.mjs`
- `tools/audit-test.mjs`
- `tools/auth-test.mjs`
- `tools/automation-test.mjs`
- `tools/autonomous-followup-test.mjs`
- `tools/autonomy-policy-test.mjs`
- `tools/backup-test.mjs`
- `tools/capability-editor-test.mjs`
- `tools/capability-registration-test.mjs`
- `tools/channel-audit-test.mjs`
- `tools/channel-contract-test.mjs`
- `tools/channel-remote-test.mjs`
- `tools/chat-direct-test.mjs`
- `tools/chat-ticket-test.mjs`
- `tools/clean-deploy-e2e-test.mjs`
- `tools/concept-test.mjs`
- `tools/cpal-test.mjs`
- `tools/create-home-test.mjs`
- `tools/create-test.mjs`
- `tools/decision-test.mjs`
- `tools/deliver-multi-target-test.mjs`
- `tools/deliver-test.mjs`
- `tools/devassist-test.mjs`
- `tools/dispatch-chain-test.mjs`
- `tools/dispatch-route-test.mjs`
- `tools/distribution-integrity-test.mjs`
- `tools/docker-test.mjs`
- `tools/docs-anchor-test.mjs`
- `tools/docs-impact-test.mjs`
- `tools/drift-test.mjs`
- `tools/employee-credentials-test.mjs`
- `tools/employee-deps-test.mjs`
- `tools/employee-event-binding-test.mjs`
- `tools/employee-export-import-test.mjs`
- `tools/employee-lifecycle-test.mjs`
- `tools/employee-monitoring-test.mjs`
- `tools/env-test.mjs`
- `tools/event-runtime-test.mjs`
- `tools/event-source-test.mjs`
- `tools/event-unsubscribe-test.mjs`
- `tools/evolve-test.mjs`
- `tools/exec-live-test.mjs`
- `tools/exec-test.mjs`
- `tools/executor-contract-test.mjs`
- `tools/external-integration-test.mjs`
- `tools/external-sync-test.mjs`
- `tools/four-layer-test.mjs`
- `tools/gc-mem-test.mjs`
- `tools/gc-test.mjs`
- `tools/gen-capabilities-test.mjs`
- `tools/gitlab-integration-test.mjs`
- `tools/grant-cli-test.mjs`
- `tools/grant-lock-test.mjs`
- `tools/grant-test.mjs`
- `tools/hooks-test.mjs`
- `tools/host-config-test.mjs`
- `tools/identity-test.mjs`
- `tools/identity-trust-test.mjs`
- `tools/inbox-test.mjs`
- `tools/isolation-test.mjs`
- `tools/knowledge-test.mjs`
- `tools/l3-employee-test.mjs`
- `tools/lock-parse-test.mjs`
- `tools/logs-tail-test.mjs`
- `tools/logsink-test.mjs`
- `tools/magpie-plugin-test.mjs`
- `tools/marketresolve-test.mjs`
- `tools/mcp-auth-test.mjs`
- `tools/mcp-proxy-test.mjs`
- `tools/mcp-smoke-test.mjs`
- `tools/mesh-automation-test.mjs`
- `tools/multi-node-fault-drills-test.mjs`
- `tools/multi-node-primitives-test.mjs`
- `tools/multi-target-deliver-test.mjs`
- `tools/node-resolution-test.mjs`
- `tools/obs-features-test.mjs`
- `tools/observability-test.mjs`
- `tools/oidc-test.mjs`
- `tools/onboard-test.mjs`
- `tools/openapi-test.mjs`
- `tools/otlp-test.mjs`
- `tools/outbox-test.mjs`
- `tools/output-action-test.mjs`
- `tools/output-artifact-ref-test.mjs`
- `tools/output-channel-test.mjs`
- `tools/output-frame-test.mjs`
- `tools/output-test.mjs`
- `tools/output-webapp-test.mjs`
- `tools/panel-agents-test.mjs`
- `tools/panel-auth-test.mjs`
- `tools/panel-bugs-test.mjs`
- `tools/panel-category-test.mjs`
- `tools/panel-employees-test.mjs`
- `tools/panel-export-import-test.mjs`
- `tools/panel-export-wire-test.mjs`
- `tools/panel-login-test.mjs`
- `tools/panel-perf-test.mjs`
- `tools/panel-skills-test.mjs`
- `tools/panel-ux-test.mjs`
- `tools/passkey-test.mjs`
- `tools/pi-extension-import-test.mjs`
- `tools/pi-extension-plugin-test.mjs`
- `tools/plan-hash-test.mjs`
- `tools/playbook-test.mjs`
- `tools/plugin-api-test.mjs`
- `tools/plugin-env-test.mjs`
- `tools/plugin-module-test.mjs`
- `tools/plugin-page-test.mjs`
- `tools/plugin-reload-test.mjs`
- `tools/plugin-static-test.mjs`
- `tools/plugin-test.mjs`
- `tools/plugin-upgrade-test.mjs`
- `tools/plugin-v2-test.mjs`
- `tools/portable-core-test.mjs`
- `tools/principal-test.mjs`
- `tools/processor-lifecycle-test.mjs`
- `tools/processor-test.mjs`
- `tools/qqbot-mock-test.mjs`
- `tools/quota-test.mjs`
- `tools/read-all-test.mjs`
- `tools/release-pipeline-test.mjs`
- `tools/repofs-test.mjs`
- `tools/reporter-integration-test.mjs`
- `tools/resolver-test.mjs`
- `tools/review-followup-test.mjs`
- `tools/router-eval-test.mjs`
- `tools/router-fold-test.mjs`
- `tools/routes-test.mjs`
- `tools/runner-fn-test.mjs`
- `tools/scene-budget-test.mjs`
- `tools/scene-chain-test.mjs`
- `tools/scene-dispatch-test.mjs`
- `tools/scheduled-automation-test.mjs`
- `tools/secret-redaction-test.mjs`
- `tools/secrets-test.mjs`
- `tools/selfdev-test.mjs`
- `tools/session-read-test.mjs`
- `tools/skill-category-test.mjs`
- `tools/skill-store-test.mjs`
- `tools/skill-wiring-test.mjs`
- `tools/skills-rest-test.mjs`
- `tools/spec-anchor-test.mjs`
- `tools/stage-machine-test.mjs`
- `tools/subagent-perm-test.mjs`
- `tools/sync-test.mjs`
- `tools/template-feed-test.mjs`
- `tools/template-test.mjs`
- `tools/ticket-tree-test.mjs`
- `tools/token-selfservice-test.mjs`
- `tools/token-test.mjs`
- `tools/toplevel-guard-test.mjs`
- `tools/triage-test.mjs`
- `tools/trigger-test.mjs`
- `tools/trigger-window-test.mjs`
- `tools/trust-test.mjs`
- `tools/tui-test.mjs`
- `tools/uninstall-test.mjs`
- `tools/version-test.mjs`
- `tools/webapp-channel-test.mjs`
- `tools/workspace-test.mjs`
