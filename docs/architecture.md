# 总体架构

本页给**心智模型**：一条任务怎么流过整个系统、每段代码住在哪、哪些约束不能破坏。逐条规范条文见 [设计宪法](/DESIGN)；机器生成的事实矩阵（包拓扑序、插件 manifest 字段、CLI 命令注册表、状态转移表、数据表、MCP 工具清单、面板页签）在 [能力事实矩阵](/capabilities.generated)，本页不重抄——**抄一份 = 第二份真源 = 一定会腐**。

---

## 1. 五词主链

系统只用五个概念串起主链，其余都是修饰词：

```
Event → Trigger → Ticket → Executor → Report(+ledger)
```

```mermaid
flowchart LR
  E[Event 发生的事] -->|入队| T[Trigger 两级过滤]
  T -->|放行| R[Router 判断]
  R -->|派发| K[Ticket 工单]
  K -->|派遣| X[Executor 执行体]
  X -->|模型调用| G[ModelGW 唯一出口]
  G --> L[(ledger 台账)]
  X -->|交付| P[Report]
  R -->|直答| G
```

| 概念 | 是什么 | 边界 |
| --- | --- | --- |
| **Event** | 外部或内部发生的事。source 词表封闭：`manual / webhook / cron / domain / watchdog / channel` | 只有**入队型**入站经过 Trigger 过滤；对话式文本走 `/v1/chat` 直进 `router.runTurn`，要求即时，不做窗口聚合 |
| **Trigger** | 入队后的两级过滤与去重 | 过滤只决定"进不进 Router"，不决定"消不消失"；ignore 必须留痕计数 |
| **Ticket** | 唯一执行单元 | Router 派发的一切工作都必须以工单存在。无工单的模型调用只允许是决策与摘要类（按 `purpose` 区分） |
| **Executor** | 执行派遣与租约：本机 pi、L1 VM、L2 Runner、外部 runtime、人 | 换执行体不换概念 |
| **Report(+ledger)** | 终态交付物、阶段流水、用量台账 | 出站副作用经 `Effects`（`once_key` 幂等）执行 |

**skill / MCP / hook / plugin / channel / workspace 是修饰词，不是新概念**：skill = 注入上下文的说明文档；MCP = 外部 tool 来源；hook = 事件订阅；plugin = 装载代码的容器；channel = 事件源 + 回推；workspace = 按 person 的数据目录。

**概念预算 `+1` 必须并 `1`**。新能力先归位到四条缝之一：`EventSource`（事件从哪来）、`Executor`（谁干活）、`Tool`（工具面）、`Storage`（存哪里）。归不进去就不许开新概念。

---

## 2. 两棵树

cospi 的"Git 为真源"具体指**两棵目录树**，一次解析、全员共用同一份（`resolveRuntime`）。

```
<工程根>/                      ← 资产树（home，git 真源）
├── cospi.json                 落点标记 + 节点身份（node_id / role）
├── cospi.db                   SQLite：工单、台账、域事件、wiki 索引、effects、身份
├── config/                    stages / routes / output / chat / grants / mcp / managed …
├── hooks/                     文件夹承载的自动化钩子
├── skills/                    只读技能文档
├── workflows/                 工作流
├── workspaces/                按 person 的数据目录
├── plugins/                   用户插件（本地或市场安装）
├── functions/                 固化函数代码面
├── tests/ · bundles/
└── runtime/                   ← 运行树（COSPI_RUNTIME 可外置，**不进 git**）
    ├── sessions/ logs/ cache/ wiki/      常驻区
    ├── worktrees/                        半持久：每票 worktree 残件
    ├── tmp/                             一次性
    └── repos/                           托管仓克隆副本
```

**为什么必须分开**：`cospi.json` 的 `topLevel` 白名单就是资产树该有什么的定义；`runtime/` 整棵是过程产物，删了不影响账目，所以它不进 Git、不进备份。

### 耐久性三档（备份与 GC 的统一口径）

| 档 | 内容 | 丢了会怎样 |
| --- | --- | --- |
| **persistent** | `cospi.db`、`config/`、`workspaces/` | 不可重建，备份必收 |
| **rebuildable** | `wiki/`、`runtime/repos/` | 名义上可重扫 / 重克隆，但**未推送的分支不可重建** ⇒ 备份仍收 `repos/`，restore 时校验分支头 |
| **scratch** | `runtime/tmp/`、`runtime/cache/`、`runtime/worktrees/`、`workers/` | 终态即删或可由分支重建 ⇒ **永不备份**（会话 transcript 可能带明文密钥，随包外流等于密钥二次扩散） |

---

## 3. 分层

```mermaid
flowchart TB
  subgraph L1["① 访问面（渠道皆插件；事件面归内核）"]
    A1["面板 / webapp 渠道"]
    A2["IM 机器人插件"]
    A3["任意 webhook 渠道"]
    A4["MCP 门面（magpie 反向接入）"]
  end
  CH["标准渠道面 inbound() / send() / 事件流"]
  subgraph L2["② 决策与执行内核"]
    R["Router 常驻会话：折叠 · 工具面"]
    E["Engine：SQLite 域表状态机 · slot 并发 · 崩溃恢复 · GC"]
    W["Worker 三档算力：L0 worktree · L1 VM · L2 Runner"]
    R -->|submit| E
    E -->|dispatch| W
  end
  subgraph L3["③ 模型流量单点"]
    GW["ModelGW：alias→provider · 具名票 · 硬预算 429 · purpose 标注"]
    LD["ledger：user × channel × purpose × class × transport"]
    GW --> LD
  end
  subgraph L4["④ 扩展宿主"]
    EX["插件 = primitives 拼装，权限显式声明，依赖拓扑装载"]
  end
  subgraph L5["⑤ 自动化资产层"]
    AS["托管仓 → wiki 检索 · 会话归档 · 虚拟分支"]
  end
  A1 & A2 & A3 --> CH
  A4 -.-> R
  CH --> R
  R --> GW
  W --> GW
  EX -.-> L1
  EX -.-> L2
  AS -->|检索 / 盘点| R
```

三处值得单独记的取舍：

- **Router 的会话折叠**：最近 12 条逐字 + 确定性纪要，零模型成本。
- **ModelGW 是唯一模型出口**。不经网关的调用 = 计量盲区，属缺陷而非优化。
- **Engine 是 SQLite 的唯一写者**。同进程串行 + 跨进程 `write.lock` 互斥；`cospi fn` / `runner` / `processor scan` / `grant` 在 daemon 持锁时**直接拒写退出**，不等锁、不丢写。

---

## 4. 组件 ↔ 代码对照

:::tip 怎么查验收
测试链清单的唯一真源是 `.github/workflows/ci.yml` 与 `tools/ci-test-manifest.mjs`（双向登记，漏登与悬空引用双向判红）。**文档里不抄链名**——抄了就会腐。要验某个组件有没有验收覆盖，去那两个真源反查。
:::

| 组件 | 代码位置 |
| --- | --- |
| 标准渠道面 + 内置 webapp / console 渠道 | `packages/channel`、`plugins/`、`packages/cli/builtin/` |
| Router（会话折叠 / eval / 盘点注入） | `packages/router` |
| Engine 状态机、恢复、GC、权限闸 | `packages/core`（`engine.ts`、`db.ts`、`schema.ts`）、`packages/kernel` |
| L0 / L1 / L2 三档算力 | `packages/kernel`（VM 与 9p）、`packages/core/src/functions.ts`（Runner 协议） |
| ModelGW + ledger | `packages/modelgw` |
| 扩展宿主 | `packages/plugin` |
| 面板 | `packages/webview` |
| MCP 工具面（HTTP 单面） | `packages/cli/src/routes.ts`（`WEB_MCP_TOOLS`）、`packages/modelgw/src/auth.ts`（`workerAllowed`） |
| 两棵树与写边界 | `packages/core/src/paths.ts`（`PathGuard`、`runtimeLayout`）、`packages/core/src/runtime.ts`（`resolveRuntime`、`DURABILITY`） |
| 状态目录解析 | `packages/cli/src/manifest.ts` 的 `resolveStateDir` |
| 权限词表与角色模板 | `packages/core/src/perms.ts`（`PERMISSIONS`、`DOMAINS`、`ROLES`、`ROLE_DOMAINS`） |
| 数字员工体系 | `packages/cli/src/employeestore.ts`（export/import）、`packages/core/src/assembly.ts`（依赖解析）、`packages/webview/src/panel-export-import.ts`（面板 DI）、`tools/employee-*-test.mjs`（台架） |
| 不可自改清单 | `packages/core/src/selfdev.ts` 的 `DENY_PATHS` |

**包布局**：`@cospi/*` 锁步发布，拓扑序的唯一真源是 `tools/publish-order.mjs` 的 `PUBLISH_ORDER`。主仓 `plugins/` 只保留与内核同生命周期的 `webapp` 与 `console`，其余渠道 / 算力 / 集成插件一律归 [marketplace](https://github.com/cospi-agent/marketplace)。

---

## 5. 不能破坏的约束

- **`packages/core` 零具体来源名**。文件名与内容不得出现 `feishu / qqbot / telegram / deepwiki / openclaw / webapp / hooks` 这类产品或来源词，`tools/concept-audit.mjs` 硬拦。平台对接一律写成插件。
- **两本账不并账**。`usage_ledger.basis` 分 `settled`（网关实测）与 `reported_external`（外部自报）；任何汇总必须按 basis 分列，unreported 单独计数，**禁止并入 0**。预算执法只认 `settled`。
- **密钥永不同步、永不回显**。所有导出面过 `vault.redact`；`credentials.json` / `session_maps.json` / `values.json` 不入版本层；`env:` 引用的变量缺失 = 加载即拒。
- **权限是白名单**。`permissions` 没声明的 `api.*` 调用抛错，不静默降权。词表封闭、只增不改。
- **fail-closed 优先于静默回退**。缺 `cospi.json` 直接报错；配置文件坏了报错而不是退回默认值；能力不满足就明着跳过并告警，不降级硬装。
