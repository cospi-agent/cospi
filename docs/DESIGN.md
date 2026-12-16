# cospi 设计规范

> 本文是 `cospi-agent/cospi` 的**规范性设计文档**（spec），描述系统当前必须满足的架构与约束，而非实现流水账。  
> 历史讨论与阶段记录（原 v0.1 §0–§50 及 2026-12-15/16 演进附录）见 git 历史：`git log -- docs/DESIGN.md docs/DESIGN-EVOLUTION.md`；需求与调研见 [RESEARCH.md](./RESEARCH.md)。
>
> 用语：**必须（MUST）** = 硬约束，违反即阻断合入或运行；**禁止（MUST NOT）** = 红线；**建议（SHOULD）** = 默认遵守，偏离需在评审说明理由；**可以（MAY）** = 可选。

## 1. 定位与目标

cospi 是**个人数字员工底座**：常驻 daemon 接收事件、生成任务、调度执行体、计量成本并留下可回放审计。核心约束三条：核心不感知具体产品与渠道；一切模型调用经自有网关收口；所有副作用可追溯且幂等。

## 2. 概念主链（唯一概念集）

系统**必须**且**只**用五个核心概念串起主链：

```
Event → Trigger → Ticket → Executor → Report(+ledger)
```

- **Event**：外部或内部发生的事。source 必须属于 `manual | webhook | cron | domain | watchdog | channel`。
- **Trigger**：事件入 `trigger_queue` 后的两级过滤与去重；过滤只决定“进不进 Router”，不决定“消不消失”，ignore **必须**留痕计数。
- **Ticket**：唯一执行单元。Router 派发的一切工作（含子派遣）**必须**以 Ticket 存在；无 Ticket 的模型调用只允许用于 Router / 过滤 / 摘要这类决策与省账用途（以 `purpose` 区分）。
- **Executor**：执行派遣与租约。本地 pi、L1 VM、L2 Runner、外部 runtime、human 均属 Executor，不是新概念。
- **Report(+ledger)**：终态交付物、阶段流水与用量台账；出站副作用经 `Effects`（`once_key` 幂等）执行。

其余均为修饰词、**禁止**再造成概念：skill=注入上下文的说明；MCP=外部 tool 来源；hook=事件订阅；plugin=装载代码的容器；channel=event source + 回推；workspace=按 person 的数据目录。

**概念预算**：新增一个概念**必须**同时并掉一个（+1 merge 1）。新能力**必须**先归位到四条缝之一：`EventSource`（事件从哪来）、`Executor`（谁干活）、`Tool`（工具面）、`Storage`（存哪里）；归不进去**禁止**开新概念。

**四次合并（不变量）**：cron 全局单调度器（全部定时声明走同一 runner 与同一队列）；hooks 与 `onEvent` 共用单一事件总线；skills / MCP / workflow 由单一资源加载器一次扫描；channel 只保留 event source 与回推两种身份。

## 3. 总体架构

```mermaid
flowchart TB
  subgraph ENTRY[入口]
    CH[渠道插件 / webapp]
    T["POST /v1/trigger · CLI · cron · watchdog"]
  end
  TQ[trigger_queue]
  RT[Router 对话与分派]
  ENG[Engine 域状态机 · Policy · Effects · 审计 · 台账]
  EX["Executor 派发与租约<br/>L0 本机 pi / L1 VM / L2 Runner / external / human"]
  GW[ModelGW 唯一模型出口 · ledger · tier · 预算]
  DB[(SQLite 域表与台账)]
  EXT[magpie gateway / 模型端点]
  CH --> TQ
  T --> TQ
  TQ --> RT
  RT --> ENG
  ENG --> EX
  EX --> GW
  RT --> GW
  GW --> EXT
  ENG --> DB
  GW --> DB
```

**代码布局（11 个锁步发布的 `@cospi/*` 包）**：发布拓扑序的单一真源是 `tools/publish-order.mjs`（`core → repofs → plugin → kernel → modelgw → channel → router → mcp → webview → magpie-plugin → cli`），任何位置**禁止**另写一份列表。主仓 `plugins/` **仅允许**保留与内核同生命周期的 `webapp` 与 `console`；其余一律归 `cospi-agent/marketplace`。

**核心零具体来源名**：`packages/core` 的文件名与内容**禁止**出现具体产品/来源词（`feishu / qqbot / telegram / deepwiki / openclaw / webapp / hooks`），由 `tools/concept-audit.mjs` 扫描，命中即失败。平台对接**必须**写成插件。

**单进程单写者**：Engine 是 SQLite 的唯一写者；插件**必须**通过 PluginApi 与 Effects/租约边界交互，**禁止**直接 import 内核内部模块。

## 4. 扩展面规范

### 4.1 插件（plugin v2）

- 形态：`plugins/<name>/` 或单文件 `plugins/<name>.ts`，默认导出 `setup(api: PluginApi, config)`；可选导出 `provides()`。
- **权限硬闸**：`permissions` 白名单，未声明即抛。合法权限集：`channel / cron / effect / events / exec / http / knowledge / pi_extension / submit / trigger`。缺省仅 `submit / cron / channel`，其余**必须**显式声明。
- **依赖拓扑**：`requires` 决定装载序，依赖方经 `api.deps.<name>` 取用；缺依赖、成环或自身抛错只使该子树失败，daemon **禁止**因此崩溃。
- **模块解析（发布包）**：`@cospi/<name>` 与包名引用**必须**按“随包 `builtin/` 与 `stateDir/plugins/` → 项目 `node_modules`（`createRequire(stateDir)` 锚定）→ fail-closed 可行动报错”三层执行，**禁止**回退读取源码仓路径。
- **事件与副作用**：`api.onEvent` **必须**返回退订函数并由 `PluginHost.stop` 回收；插件 `effect` / `onEffect` 的 kind 自动加 `<插件名>:` 命名空间；`launch_worker` / `deliver_report` 为内核保留字，插件注册或投递**必须**抛错。

### 4.2 技能、Hook、Workflow、MCP

- **Skill**：纯 `SKILL.md` 指示文档，**禁止**夹带可执行脚本与明文密钥；来源为 `cospi-agent/skills`，安装落盘 `skills/<name>/` 并登记 `config/skills.lock.json`，整目录 sha256 不匹配**必须** fail-closed 拒装。
- **Hook**：`hooks/<name>/HOOK.md`（frontmatter：`name`、`events`、`schedule`、`permissions`）加 `handler.ts`；handler **必须**只拿声明过的能力与 `AbortSignal`，超时后写口物理封锁。声明 `schedule` **必须**持有 `cron` 权限，occurrence 幂等。
- **Workflow**：`workflows/<name>/` 文件夹承载（`WORKFLOW.md` 或 `workflow.json`），**禁止**另立调度概念。
- **MCP 边界**：`@cospi/mcp` 是 stdio 窄门，**仅**暴露登记清单内的工具（当前为 `submit_task` / `task_status` / `wiki_search` / `usage_query`）；新增工具**必须**同步登记表与 `tools/mcp-smoke-test.mjs`。cospi **禁止**自建 MCP 商店，外部 MCP 接入推荐走 magpie。
- **magpie 插件**：`@cospi/magpie-plugin` 与 `@cospi/mcp` 职责分离；前者按 drop 目录的 `version` 同步资源 bundle，**禁止**硬链接引用可变 skills，必须复制断硬链且 MCP 配置合并非覆盖。
- **ACP 入口**：`cospi acp` 仅限本机 stdio 回环，**禁止**扩展为远端协议；跨机协同**必须**走 agent-mesh 插件。

## 5. 执行、状态与一致性

### 5.1 阶段与租约

- Ticket 阶段序列**必须**为：`open → queued → working → waiting_exec | waiting_human → ready | failed`（终态外）。不再另造中断机制。
- **拉取协议**（中心永不主动连执行体）：`poll`（空数组=正常）→ `claim`（单行 CAS，冲突必须返回 409）→ `heartbeat`（续租，失效 410）→ `report`（迟到 409 并写 `exec.late_report` 域事件）。租约过期由 watchdog 回收并递增 `attempt`，超限转 `failed` 并通知 owner。
- **能力硬闸**：任务声明的 caps（未声明按最小集）**必须** ⊆ 执行体 caps 且执行体健康且在允许的 owner 范围内，任一不满足转 `waiting_exec`，禁止静默降级放行。

### 5.2 人在回路与破坏性分级

- 反问**必须**给候选选项；回执**必须**属于候选；超时按默认选项继续并标 `assumed`。
- human 执行票超时**禁止**代答，必须 `failed` 升级。
- 破坏性四档：`readonly`（无审批）、`artifact`（评审即审批）、`reversible`（窄接口审批）、`irreversible`（**必须** dry-run 清单 + 人批，审批超时 fail-closed 按拒绝处理）。
- 互审**必须**更换执行体（重写或评审的 alias 相同即拒），写者不能审自己的产出。

## 6. 计量、审计、身份与隔离

- **唯一模型出口**：所有模型调用（含 Router、过滤、摘要、外部服务）**必须**经 ModelGW；token 以 provider 响应 usage 为准。漏出即计量盲区，属缺陷。
- **两本账**：`usage_ledger.basis` 区分 `settled` 与 `reported_external`；任何汇总**必须**按 basis 分列，unreported 单独计数，**禁止**并入 0。预算执法只认 `settled`。
- **预算**：hard 预算在网关转发前预检并 429 拒绝；soft 预算每人每天至多一条 `budget.soft` 域事件。
- **审计**：`domain_events` 只追加；`auditBundle` 按 `ticket:<id>` 及其 assignment / trigger 收口，**禁止**混入无关事件；会话 JSONL 原样入 archive。
- **身份**：`person` 与 `identity` 多对一；解析 fail-closed（未映射或已解绑一律无授权，无模糊匹配）。授权收敛在 `Policy.decide` 单点。
- **检索隔离**：`wiki_acl` 旁表，无行视为 public，坏值 fail-closed；检索 SQL **必须**带 principal 谓词，禁止 per-person 复制索引。
- **输出隔离**：`ticket.visibility` 默认 `owner`；群聊且非 public **必须**只发状态摘要，全文留面板与私聊。
- **鉴权**：daemon 启动生成 0600 本地凭据 `daemon.secret`，同机 CLI/MCP 自动携带，闸**必须**开启；仅 `/admin/health` 与面板零数据 HTML 豁免。

## 7. 执行环境与沙箱

- **L0** 本机目录（信任）；**L1** microVM（半信任，网络默认 deny，仅放行自家网关）；**L2** 平台中立远端 Runner（不受信与突发算力）。
- L2 去厂商化：主仓**禁止**出现厂商专属 CLI 或分支，统一为 `functions/` 资产契约与 `cospi fn / runner`；厂商后端作为 marketplace `runners` 插件按 `ephemeral` / `deployed` 档位接入。
- Worker 会话本体永远跑在 daemon 内，L1/L2 只改变工具执行落点。

## 8. 外部集成

- **magpie 资源边界**：magpie 管“有哪些资源”（providers / skills / MCP 合并），cospi 管“谁能用”（permissions / policy）；真相源永远是 cospi。
- **GitHub issue 双向同步**：入站必须验签并吞掉 bot 自身回声；回写复用 Effects 幂等；冲突优先级固定：执行中内部为准，外部 close 只作用于未落地票，字段类外部恒赢。
- **OTLP 出库**：traces / metrics / logs 三流独立成败、各自游标；导出失败不得拖垮 daemon；配置在 `<stateDir>/otlp.json`。
- **对账**：ledger 是事实层，外部结算为对账参考；超阈值出 `recon.diff` 事件，禁止静默改账。

## 9. 不可自改清单（硬拦）

以下路径**禁止**由自进化或自动流程修改，改动**必须**人工评审合并（文件级硬拦 `DENY_PATHS` + `checkPatchPaths`，fail-closed）：

`packages/core/src/{engine,db,selfdev,principal,otlp}.ts`、`packages/modelgw/src/{auth,oauth}.ts`、`plugins/archive.ts`、`.github/workflows/**`、`tools/selfdev-test.mjs`。

概念边界对应：策略 / 守卫 / 台账并入 `engine.ts`，Effects 表结构与迁移并入 `db.ts`，清单自身为 `selfdev.ts`，鉴权为 modelgw `auth/oauth.ts`。

## 10. 验证与合入

- **L1 契约**（CI 阻断）：判定式必须抽纯函数并断言；typecheck 是底线。
- **L2 集成**（CI 阻断）：新能力**必须**附带真链测试脚本（`tools/*-test.mjs`），不得只靠 mock。
- **L3 回归**：真实模型重放只看趋势不阻断（`L3_STRICT=1` 才判红）；快照落盘前**必须**过 `redactPii`。
- **L4 场景人验** 与 **L5 哨兵**（smoke 与域事件哨兵）必须存在。
- 提交前**必须**跑：`pnpm typecheck`、`node tools/concept-audit.mjs`、所改模块对应的 `tools/*-test.mjs`，发布相关改动另跑 `node tools/release-pipeline-test.mjs`。

## 11. 分发、发布与升级

- **四仓职责**：主仓 = 内核与 CLI；`cospi-agent/marketplace` = 官方插件、L2 后端与多机协同；`cospi-agent/skills` = 只读技能商店；`cospi-agent/templates` = 官方 Starter Kit 模板。
- **双轨版本**：11 个 npm 包锁步数字 semver `patch+1`；GitHub Release/tag 用日期名 `vYYYY.MM.DD[.N]`；纯文档提交加 `[skip-release]`。发布循环**必须**按 `PUBLISH_ORDER` 拓扑序，并发互斥、原子推送、发布后完整性终检。
- **文档口径**：对外命令统一写 `npx @cospi/cli <命令>`，**禁止**写不存在的 `npx cospi`；源码开发口径单独标注。
- **全链路精确锁版**：主仓各包依赖、发布产物（`workspace:*` 改写）与 `cospi create` 生成工程（含 `@cospi/*` 与第三方依赖、`overrides`、`.npmrc save-exact`、lockfile 入库）**必须**写精确版本，CI 强制 `pnpm install --frozen-lockfile`（#73）。
- **升级系统**：用户主路径为 `npx @cospi/cli@latest upgrade`，六步原子流水线：预检 → 计划预览（`--dry-run` 零写入）→ 停服与快照备份 → 锁步更新 → 重放受管文件（`applyManagedFiles`，用户已改文件保留并报告）→ 零模型调用健康探针 + `doctor`，失败自动回滚且仍返回非零退出码；`doctor` / `upgrade status` **必须**同时校验 `@cospi/*` 四层一致与第三方依赖树同 lockfile 一致（#72/#73）。
- **不变量**：缺 `cospi.json` 直接报错，不回退兼容；受管文件受 `config/managed.json` 哈希保护；**禁止**自动合并主干。

## 12. 已知边界与后置

- 向量符号索引暂不建（ripgrep + 结构约定足够），触发条件为单查询 p95 超 500ms。
- 跨机协同、L2 轻量沙箱厂商后端、渠道插件真实平台端到端验收（marketplace#6）为后续工作。
- 本文只写“现状必须如此”；若需改变任何 MUST，**必须**先改本文件并走评审，再改实现。
