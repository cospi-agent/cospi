# Executor 接入契约与企业系统集成面

> **#302 收口**(执行单:产出契约,不写实现)。按 `docs/design-decisions.md` **DEC-26** 写成**一份**文档:第一小节外部 Executor 接入,第二小节企业系统集成,**共用幂等与分账口径**;按 **DEC-27** **逐面点名** fail-closed / 留痕回落,**不统一成一种纪律**(台账 A5:#287 已拍「三种纪律并存是刻意的」)。
>
> 红线:**主仓不写厂商专属后端**,厂商后端一律进 `cospi-agent/marketplace`(AGENTS §2 + DESIGN §7:L2 沙箱与固化函数保持平台中立)。主仓只落**原语**(同步 / 租约 / 资源扫描);具体协议与网络面归 marketplace 插件(`node-sync` / `agent-mesh`,见 `docs/multi-node.md` 插件分工表)。
>
> 本文引用的每个路径都实存(台架 `tools/executor-contract-test.mjs` 逐条解析断言);**模板资产**(`packages/cli/templates/…`)与**仓根 / 运行时 state**(`config/…`)分别写清,不混写(仓根 `config/` 只有 `grants.json` 与 `repos.json`)。

## 1. 外部 Executor 接入

外部 Executor = 主仓名册之外、能接活并回写结果的执行主体。主仓提供**名册 + 租约 + 能力投影**三件原语;接入协议与厂商后端归 marketplace。

### 1.1 接什么(名册与能力)

| 面 | 原语 / 真源 | 纪律(DEC-27 逐面点名) |
| --- | --- | --- |
| 执行体名册 | `config/executors.json`(`ExecRegistry` 热读,`packages/core/src/host.ts`) | **fail-closed**:名册缺失 = 空名册 = 闸门关闭(不静默放行) |
| 能力声明投影 | 票面 `ticket.caps`(`packages/core/src/schema.ts`)单向只读投影到名册 `caps`(DEC-01) | **fail-closed**:名册存在却无人覆盖声明能力 ⇒ `waiting_exec` + `exec.unavailable` |
| 处理器登记 | `ProcessorRegistry.register()`(`packages/core/src/processor.ts`),落 `resource_catalog`(`type="processor"`)+ `exec_health` | **fail-closed**:`agent` 族缺 `endpoint`/`auth` 拒注册;ACP 远端端点拒注册 |
| 固化函数 | `functions/<name>/fn.json`(`FunctionManifest`,`packages/core/src/functions.ts`) | **fail-closed**:`maxArtifactBytes` 越界 / 入口代码超限 / 文件超限即拒 |

### 1.2 能接什么(执行形态词表)

`ProcessorFamily = "function" | "workflow" | "agent"`(`packages/core/src/processor.ts`);`flavor?: "acp" | "mesh" | "external"`。

- **L0/L1/L2** 与**外部拉取执行体**并列;Employee(#290)是 `Executor` 缝上可安装可配置的形态,不是新执行层。
- **不新建 `processor:"workflow"` 执行适配器**、**不引入 `@mastra/core` workflow 层**(AGENTS §2 + DESIGN §7):新能力写成 `FunctionDef` 派发给 `ProcessorRegistry.dispatch()`;函数式后端进 marketplace。

### 1.3 怎么接(协议与租约)

| 面 | 协议 / 真源 | 纪律 |
| --- | --- | --- |
| Runner 协议 | `RunnerLike { run(input): Promise<FnRunResult>; deploy?(fn) }`(`packages/core/src/functions.ts`) | 平台中立:主仓只定接口,后端实现在 marketplace |
| 租约 | `exec_leases(id, ticket_id, executor, created_ts, expires_ts, assignment_id, status)`(`packages/core/src/schema.ts`) | 租约到期即失效;执行体持租约干活 |
| 心跳 / 410 | `POST /v1/exec/heartbeat`(`packages/cli/src/routes.ts`)→ `engine.execHeartbeat()` | **fail-closed**:租约过期 ⇒ **410**(租约面 / HTTP 拉取协议);所有权不符 ⇒ 403。**410 = 租约面**,与会话层 `sessionHot` 冷却分工(DEC-29),不混写 |
| 结果回写 | `dispatch()` 后回写 `exec_health` + `decision_log`(`packages/core/src/processor.ts` / `decision.ts`) | 留痕可回放(`decisionReplay({point})`) |

> **对外展示面**:`waiting_human` 的收件人 = 本票 `ticket.consumer`(解析序 = 委托方 → `ticket.consumer` → 都没有 ⇒ `recipient=none` 留痕,DEC-02);**不取票树根、不重建 `rootPrincipal()` 等价物**(DEC-33 已退场)。

## 2. 企业系统集成

企业系统(Jira / TAPD / 企微 / GitLab 等)双向同步落在**这一面**。主仓提供**同步原语 + 幂等分账**;具体厂商适配器进 marketplace。

### 2.1 主仓提供什么原语

| 原语 | 真源 | 职责 |
| --- | --- | --- |
| 增量导出 | `SyncStore.exportDelta(cursor)`(`packages/core/src/sync.ts`) | 按游标导出脱敏后的工单 / 消息 / 事件 / 台账 / 对话行级摘要 |
| 幂等导入 | `SyncStore.importRecords(records)`(`packages/core/src/sync.ts`) | 按 `(origin_node, entity_type, entity_id, seq)` 幂等导入远端只读事实 |
| 已部署对账 | `sync_deploy` 裸 DDL + `markDeployed()` / `receivedNotDeployed()`(`packages/core/src/sync.ts`) | 「已收到」与「已生效」分账 |
| 来源映射(模板) | `packages/cli/templates/config/sync-map.json` | github / tapd / a2a 的 stage↔status 映射(**模板资产**,非仓根 `config/`) |

**主仓开放给 marketplace 的 3 个通用原语**(`docs/multi-node.md`):`api.node`(节点身份)、`api.sync.*`(同步面)、`api.submit` / `api.effect`(派单 / 副作用)。插件无需绕过内核直接读写 SQLite 内部表。

### 2.2 marketplace 提供什么后端

| 插件 | 职责(`docs/multi-node.md` 分工表) |
| --- | --- |
| `node-sync` | 多机声明面同步(版本对象传输)、公共工具 / skill / MCP 清单分发、离线事实合回 |
| `agent-mesh` | 主从节点注册、SSE 下行指令流、任务委派、反向沟通(遇阻 / 审批 / 跨团队知识) |

厂商专属后端(Jira / TAPD / 企微 / GitLab 适配器)**一律进 marketplace**;主仓 `packages/core/src` 只保留**通用来源枚举**(`TicketSource = "github" | "tapd" | "channel" | "manual" | "mesh"`,`packages/core/src/engine.ts`)与外部单据引用形(`github:pr#N` / `tapd:xxx`)——这些是**来源标识符**,不是厂商后端实现。

### 2.3 双向同步的幂等与分账口径(写死)

两层幂等,各管一段,**不串账**:

| 层 | 键 | 真源 | 管什么 |
| --- | --- | --- | --- |
| **received(已收到)** | `(origin_node, entity_type, entity_id, seq)` 唯一索引 | `sync_record`(`packages/core/src/schema.ts`) | 远端事实**到了**:`importRecords` 幂等导入,重复 ⇒ `duplicates` 计数,只增不改 |
| **deployed(已生效)** | 同键 + `generation`(执行代次) | `sync_deploy`(`packages/core/src/sync.ts` 裸 DDL) | 远端事实**生效了**:`markDeployed` 落代次,过期代次拒(会话防双写同口径) |

- **对账面**:`receivedNotDeployed()` = `sync_record` 里无对应 `sync_deploy` 的行 ⇒ 「已收到未部署」(远端事实到了但没生效)。两侧计数**可解释地不等**(received ≥ deployed)。
- **红线(同步面)**:永不同步 `cospi.db` 本体 / `.env` / `env_kv` / `daemon.secret` / `workers/`;导入永不覆盖本地主状态机;出口脱敏单一收口 `vault.redact`(`packages/core/src/sync.ts` 头注)。
- **投递幂等(另一段,不混)**:`effects.once_key` 两段形 `deliver:<ticketId>:<assignmentId>` 管「这次派遣只入队一行」;产物 × 目标的关联行(`report_artifact`,主键含 `target`)管「这个产物投给了这个目标」(#289)。

### 2.4 逐面纪律汇总(DEC-27:并存是刻意的)

| 纪律 | 面 | 例 |
| --- | --- | --- |
| **fail-closed**(拒,零写入) | 模板加载四道安全闸、资源登记(未登记即拒)、`skillstore`(缺 sha256 即拒)、`executors.json` 缺失、ACP 远端端点、grant 判定 | `packages/cli/src/template.ts` / `packages/core/src/grants.ts` |
| **留痕回落**(跳过 / 警告但继续) | 渠道能力不满足跳过、`compatWarn` 兼容探测、`sources.json` 多源探活跳过源 | `packages/cli/src/template.ts`(`skipped`)/ `packages/core/src/processor.ts`(`compat`)|

> 三种纪律**并存是刻意的**(#287 已拍,台账 A5);契约层**不**偷偷统一成一种。模板源不可达时**不静默回落**官方源:`findOnMarket` 带回被跳过的源 ⇒ `InstallResult.warnings` / `UpgradeResult.warnings` 点名「实际取自哪个源」(#300)。

## 3. 验收锚点

- 外部 Executor:接什么(名册 / 能力 / 登记 / 函数)、能接什么(`ProcessorFamily` 词表)、怎么接(`RunnerLike` + `exec_leases` + 410 心跳)⇒ 每面点名 fail-closed / 留痕回落。
- 企业系统:主仓原语(`SyncStore` / `sync_record` / `sync_deploy` / 3 个 `api.*`)vs marketplace 后端(`node-sync` / `agent-mesh`)分工,对标 `docs/multi-node.md` 插件分工表。
- 幂等分账:`sync_record`(received)vs `sync_deploy`(deployed)两侧不串账(台架断言)。
- 红线:主仓不写厂商专属后端;`packages/core/src` 的 `tapd`/`github` 仅为**来源标识符**(`TicketSource` 枚举),非后端实现。