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
- **Trigger**：事件入 `trigger_queue` 后的两级过滤与去重；过滤只决定“进不进 Router”，不决定“消不消失”，ignore **必须**留痕计数。**只有入队型入站经过本节点**：观察源 / cron / 手动 / admin submit（`POST /v1/trigger` 与 `POST /v1/admin/submit`）；对话式文本（渠道 / webapp → `POST /v1/chat` → 包进 `engine.execInline` 的 `router.runTurn`，回合外**不入队**）**不入队**，因此不经两级过滤与 60s 文本签名去重——对话要求即时，窗口聚合与去重只对观测 / 巡检型事件有意义。不入队不等于不落票:默认每个对话回合落一张 `kind=chat` 回合票(有票面/阶段/台账/审计;`config/chat.json` 缺文件=开,`ticket:false`=回滚为无票直答)。`ev.sessionKey`（= `ticket.channel`）只做投递归属键，不是会话本体。
- **Ticket**：唯一执行单元。Router 派发的一切工作（含子派遣）**必须**以 Ticket 存在；无 Ticket 的模型调用只允许用于 Router / 过滤 / 摘要这类决策与省账用途（以 `purpose` 区分）。
- **Executor**：执行派遣与租约。本地 pi、L1 VM、L2 Runner、外部 runtime、human 均属 Executor，不是新概念。
- **Report(+ledger)**：终态交付物、阶段流水与用量台账；出站副作用经 `Effects`（`once_key` 幂等）执行。

其余均为修饰词、**禁止**再造成概念：skill=注入上下文的说明；MCP=外部 tool 来源；hook=事件订阅；plugin=装载代码的容器；channel=event source + 回推；workspace=按 person 的数据目录。

**会话三名（#187 同词双读清零）**：「会话 / session」裸写**禁止**，必须指名是三者之一——① **执行会话**（assignment 粒度，五件套=资产版本 + 模型引用 + 工具权限快照 + 消息与工具调用记录 + 恢复检查点；落点 SQLite `session_meta`/`session_event` + `workers/<id>/session/*`）；② **投递归属键 `sessionKey`**（= `trigger_msg.channel`，按 DEC-34 从 `ticket.origin_trigger` 反查，只决定投递并入哪张 live 卡，**不是**会话本体；DEC-33 后 `ticket.channel` 列已退场）；③ **会话历史桶 `router_message`**（键 = `(consumer ?? legacy:<anonymous>):<session>` 两段复合 + `seq`，按桶回放）。②③ 都不蕴含 ①，① 也不蕴含 ②③；跨人不互串由 ③ 的 `person` 段与 ① 的 `session_dir` 隔离各自独立成立，**禁止**用「同会话键 = 同桶 = 同一会话」推权限。

**Artifact 三义（#185 同上）**：`Artifact` 作**内容面**时 = 可核验整体，判据三问全才是：① 完整可具名（有边界 + 稳定 digest）② 事后可被 `fetch(引用)` 校验（摘要不符 = 点名拒，不静默）③ 可脱离对话存在（回合结束仍在）。§5.2 的破坏性档 `artifact`（评审即审批）是**风险档名**，与内容面同名不同义——引用文档**必须**写「`artifact` 档」或「Artifact（产物）」之一，不留双读；档名本身是否改名属待点，改名前以本段的限定写法为准。**delta / 片段 = 流式原料，非 artifact、不入关联面**。

**概念预算**：新增一个概念**必须**同时并掉一个（+1 merge 1）。新能力**必须**先归位到四条缝之一：`EventSource`（事件从哪来）、`Executor`（谁干活）、`Tool`（工具面）、`Storage`（存哪里）；归不进去**禁止**开新概念。

**四次合并（不变量）**：cron 全局单调度器（全部定时声明走同一 runner 与同一队列）；hooks 与 `onEvent` 共用单一事件总线；`loadResources` 单一资源扫描（扫描面 = `catalog.ts` 里 `loadResources` 的返回集：skills / workflows / MCP / functions 四类，**不在本文抄清单**；hook 由 `subscription.ts` 自扫订阅目录，不走这条）；channel 只保留 event source 与回推两种身份。清单只在本节列一次，**禁止**在其它文档另抄一份副本（副本 = 漂移源）。


**引用形态（ref）与传输形态分家（#186）**：`env:VAR` / `cospienv://` / `file:` / `git:` / `digest:` / `mcp:<id>` 这类引用串**禁止**同时承担「身份」与「路由」两职——资源 id 不随 transport 或 URL 改写而漂移（#158 的根因就是这个双用），provider 名 + key 与 transport URL 分两段书写。**新增 provider 必须登记入表**（未登记 = 显式 fail-closed 拒，对齐下面 MCP 工具登记表同口径）**并同步链测试**：只注入不接线 = 僵尸注入（#148 B 路 → #169 教训），「解析得出但没人调」不算接上。AG-UI（agent→人 流式信封，8 家族 / 31 类）⊥ A2A（agent↔agent）⊥ MCP（外部 tool 来源）：信封 crosswalk 的词表真源在 `packages/agui`（草稿区，零运行时依赖;**已入 publish 拓扑**(`PUBLISH_ORDER`,适配层位=紧邻 channel 簇)；折叠不在信封层复刻——「没有第二份文档折叠」）；若将来接真协议要向 `ResolverRegistry` 登记 `ag-ui` provider 名，走本条登记 + 链测试纪律，现状 = 未登记 ⇒ 引用被拒并点名。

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
  CH -->|/v1/chat 对话式入站·不入队·落回合票| RT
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

**代码布局（锁步发布的 `@cospi/*` 包）**：发布拓扑序的单一真源是 `tools/publish-order.mjs`（`core → repofs → plugin → kernel → modelgw → channel → router → webview → magpie-plugin → cli`），任何位置**禁止**另写一份列表。主仓 `plugins/` **仅允许**保留与内核同生命周期的 `webapp` 与 `console`；其余一律归 `cospi-agent/marketplace`。

**核心零具体来源名**：`packages/core` 的文件名与内容**禁止**出现具体产品/来源词（`feishu / qqbot / telegram / deepwiki / openclaw / webapp / hooks`），由 `tools/concept-audit.mjs` 扫描，命中即失败。平台对接**必须**写成插件。

**单进程单写者**（单写 = 同进程串行 + 跨进程 `write.lock` 互斥）：一程写者**已执法**——`cospi fn`（run/invoke/deploy/remove）、`cospi runner`（写档取锁，list/health 只读不取）、`cospi processor scan` 在 daemon 持锁时**直接拒写退出**（fail-closed，不等锁、不丢写）。`cospi grant`（`list`/`add`/`remove`）**已收编同一条写链**（不再有「daemon 活着时 grant 直写会丢写」这个缺口）：daemon 可达 ⇒ 一律走 `POST /v1/admin/grants` 管理面，读到的也是 daemon 的**生效面**（与磁盘真源不一致时命令点名打印并以非 0 退出）；daemon 不可达 ⇒ 才回退离线直写，回退前先取 `write.lock`（拿不到锁 = 当场拒写退出，fail-closed），而 403/404 这类「daemon 明确拒」**一律不回退**离线写；Engine 是 SQLite 的唯一写者；插件**必须**通过 PluginApi 与 Effects/租约边界交互，**禁止**直接 import 内核内部模块。

## 4. 扩展面规范

### 4.1 插件（plugin v2）

- 形态：`plugins/<name>/` 或单文件 `plugins/<name>.ts`，默认导出 `setup(api: PluginApi, config)`；可选导出 `provides()`。
- **权限硬闸**：`permissions` 白名单，未声明即抛。合法权限集：`channel / cron / effect / events / exec / http / knowledge / log_sink / pi_extension / submit / sync / trigger`。缺省仅 `submit / cron / channel / trigger`，其余**必须**显式声明。
- **依赖拓扑**：`requires` 决定装载序，依赖方经 `api.deps.<name>` 取用；缺依赖、成环或自身抛错只使该子树失败，daemon **禁止**因此崩溃。
- **模块解析（发布包）**：`@cospi/<name>` 与包名引用**必须**按“随包 `builtin/` 与 `stateDir/plugins/` → 项目 `node_modules`（`createRequire(stateDir)` 锚定）→ fail-closed 可行动报错”三层执行，**禁止**回退读取源码仓路径。
- **事件与副作用**：`api.onEvent` **必须**返回退订函数并由 `PluginHost.stop` 回收；插件 `effect` / `onEffect` 的 kind 自动加 `<插件名>:` 命名空间；`launch_worker` / `deliver_report` 为内核保留字，插件注册或投递**必须**抛错。

### 4.2 技能、Hook、Workflow、MCP

- **Skill**：纯 `SKILL.md` 指示文档，**禁止**夹带可执行脚本与明文密钥；来源为 `cospi-agent/skills`，安装落盘 `skills/<name>/` 并登记 `config/skills.lock.json`，整目录 sha256 不匹配**必须** fail-closed 拒装。frontmatter `scope`（缺省=全档）声明所需最低票面档，`skill_list`/`skill_run` 按票面 scope 过滤（#119；词表外按最高档兜底，不降档）。跨实例 skill 消费的取数窄门 = 只读 REST 面 `GET /v1/skills`（清单：name/path/dirHash sha256/files）与 `GET /v1/skills/<id>/<path>`（正文；带文件 sha256）：scope 档位闸 **且** grants 闸（`skill:<id>` read），不可见/不存在/越界一律 404 同形，符号链接不入包（#148 A 路）。
- **Hook**：`hooks/<name>/HOOK.md`（frontmatter：`name`、`events`、`schedule`、`permissions`）加 `handler.ts`；handler **必须**只拿声明过的能力与 `AbortSignal`，超时后写口物理封锁。声明 `schedule` **必须**持有 `cron` 权限，occurrence 幂等。
- **Workflow**：`workflows/<name>/` 文件夹承载（`WORKFLOW.md` 或 `workflow.json`），**禁止**另立调度概念。
- **MCP 边界**：daemon HTTP `POST /v1/mcp` 是**唯一** MCP 工具面（issue#151：stdio 门面已退场 ⇒ 不再有第二个**运行时工具面**；本仓**不维护第二份工具清单文档**，清单以代码为真源：`modelgw/src/auth.ts` 的 `workerAllowed()` + `SCOPE_RANK` + `rankOfPath()`（worker 档白名单 = 一份封闭路径清单，**本文不抄**：现查 `workerAllowed()`，含 `/mcp-proxy/<name>` 回环代理与 `/v1/tickets` 落票口，**不含** `/v1/mcp`）+ `cli/src/routes.ts` 的 `WEB_MCP_TOOLS`（工具级档位矩阵）+ `core/src/resolver.ts` 的 `ResolverRegistry`/`defaultResolvers()`（4 个缺省 handle：`env:`/`cospienv://`/`sha256:`/`gitsha1:`）），**仅**暴露登记清单内的工具。新增工具**必须**同步代码内登记表与 `tools/mcp-smoke-test.mjs`。cospi **禁止**自建 MCP 商店，外部 MCP 接入推荐走 magpie（客户端片段见 `docs/mcp.example.json`：url 形 + Bearer 票面）。
- **magpie 插件**：`@cospi/magpie-plugin` 是 **magpie 侧** agent 适配（Agents 页管理 cospi：magpie 写 `~/.cospi/magpie.json`；cospi ModelGW 以高优先级覆盖 `worker` alias，断开回退，不污染 `gw.json`）+ page 加载 cospi 面板；旧 providers/skills/MCP 资源导出定位已废弃。
- **ACP 入口**：`cospi acp` 仅限本机 stdio 回环，**禁止**扩展为远端协议；跨机协同**必须**走 agent-mesh 插件。

**MCP 工具登记表**（HTTP 唯一面 `POST /v1/mcp`；新增工具必入本表并同步 `tools/mcp-smoke-test.mjs`，未登记工具一律不暴露）：

> **口径（#151 单面 / #159 已定 / #152）**：
> ① **单面 = daemon HTTP `POST /v1/mcp`**：stdio 门面已退场（#151），不再有第二个运行时工具面，也不维护第二份工具清单（清单真源 = 代码内 `workerAllowed()`/`SCOPE_RANK`（`modelgw/src/auth.ts`）+ `WEB_MCP_TOOLS`（`cli/src/routes.ts`）+ `ResolverRegistry`（`core/src/resolver.ts`））。daemon 自身的 MCP 工具面 `POST /v1/mcp` **对 worker 档不可达**（worker 档白名单 = `workerAllowed()` + `SCOPE_RANK` + `rankOfPath()` 三处同源，清单只在代码里有一份 ⇒ 本文不抄；`/mcp-proxy/` 是给 worker 侧外呼**上游** MCP server 的回环代理，与 daemon 自身的 `/v1/mcp` 工具面不同物，别拿它当「worker 能调 `/v1/mcp`」的反证；早期文档抄过的「§82」这类节号在本文 **0 命中**、**does not exist**——本文只到 §13，故一律改写为回代码真源查）。
> ② **`tools/list` 按票面档位收窄**，可见集与 `tools/call` 准入读同一份声明（`cli/src/routes.ts` 的 `WEB_MCP_TOOLS[].scopes`，未声明 = `WEB_TOOL_ALL_SCOPES` 缺省）——看不到=调不到，不留「列得出调不到」半洞；grants 不参与清单收窄，资源级 `skill:<id>` 只在 call 期出 404 同形。
> ③ **原 `task_status` 已退场**：由 `ticket_query` 覆盖（给 `ticket_id`=单票全链详情；不给=列自己的票）。`submit_task` 建票语义与 `/v1/admin/submit` 同口径：归属=票面 Bearer 主体（自报作废）、不给 alias 覆盖、预算走既有闸。

| 工具 | 读/写 | 返回面（token 分权，#77） |
| --- | --- | --- |
| `submit_task` | 写 | 以票面 Bearer 主体建票并派工（自报 user 作废、不给 alias 覆盖，预算走既有 ledger/闸）；admin/panel/chat 可调，worker 档在 HTTP 面不可达（#159） |
| `ticket_query` | 读 | admin/legacy 全量；普通票仅本人票（buildState 降权裁剪同口径）；跨票 404 同形（给 `ticket_id`=单票全链，不给=列自己的票，#159） |
| `usage_query` | 读 | admin/legacy 全量或指定 user；普通票仅本人——跨 user 查询与聚合 403 |
| `event_query` | 读 | admin/legacy 全量；普通票仅本人票事件（面板 eventsPage 同口径） |
| `registry_query` | 读 | 注册面（cron/trigger/hook/channel，与 `/panel/registry` 同源）：admin/legacy 全量；普通票 403（配置聚合面无本人切面） |
| `effect_query` | 读 | admin/legacy 全量；普通票仅本人票效果行（effect 队列只读） |
| `format_list` | 读 | 输出契约清单（id+简介，无 schema）：缺省全表；给 channel 或 ticket_id（取其票面渠道）按渠道偏好/能力位收窄；普通票仅本人票（跨票 404 同形，#134） |
| `format_get` | 读 | 单个输出 format 的 description + 完整 JSON Schema；渠道外/未注册=404 同形；普通票仅本人票可查（跨票 404，#134） |
| `drift_inspect` | 写 | admin-only（触发漂移巡检）：非 admin 403 |
| `skill_list` | 读 | 场景 skill 元数据（id/name/description/category/scope，无正文）：scope 档位闸 **且** grants 闸（`skill:<id>` read，ResourceResolver）；不可见不列出（#146/#147） |
| `skill_get` | 读 | 单个 skill 的 description + meta + SKILL.md 全文；不可见与不存在同形 404（#147） |
| `skill_run` | 写 | 以票面身份建票派发场景 skill（简报=SKILL.md 全文），回 ticket_id；需 grants `skill:<id>` use；不可见/无权=404 同形（#119/#147） |
| `wiki_search` | 读 | 知识索引检索（wiki_acl 按主体收窄）；admin/legacy 全量（#147） |

HTTP 面（`/v1/mcp`，**无状态** MCP Streamable HTTP，对齐 MCP 2026-07-28 修订 —— issue#152）：无 protocol session（不发/不校验 `Mcp-Session-Id`）、无 GET 长连接（`GET /v1/mcp` 一律 405，修订已移除 GET stream）、无心跳保活；每个 POST 自包含（单 JSON 对象为默认，`Accept` 要求 SSE 时只回该请求作用域的单帧 SSE 流、发完即关）；身份每请求按 Bearer 现算（无 cookie/session），`initialize` 幂等可重发、未 initialize 也可直接 `tools/call`，daemon 重启后客户端直接继续。写工具与技能面工具按档收窄（`registry_query`/`drift_inspect` = admin 专属，`submit_task`/`skill_run` = admin/panel/chat，其余读工具 admin/panel/chat 同名同档，worker 整面 405/403 不可达）；读工具回包统一过 `vault.redact` 出口脱敏。`tools/list` 与 `tools/call` 同源读同一张档位矩阵，拒时落 `mcp.tool_denied` 审计。

## 5. 执行、状态与一致性

### 5.1 阶段与租约

- Ticket 阶段序列**必须**为：`open → queued → working → waiting_exec | waiting_human → ready | failed`（终态外）。不再另造中断机制。
- **拉取协议**（中心永不主动连执行体）：`poll`（空数组=正常）→ `claim`（单行 CAS，冲突必须返回 409）→ `heartbeat`（续租，失效 410）→ `report`（迟到 409 并写 `exec.late_report` 域事件）。租约过期由 watchdog 回收并递增 `attempt`，超限转 `failed` 并通知 owner。
- **能力硬闸**：任务声明的 caps（未声明按最小集）**必须** ⊆ 执行体 caps 且执行体健康且在允许的 owner 范围内，任一不满足转 `waiting_exec`，禁止静默降级放行。

### 5.2 人在回路与破坏性分级

- 反问**必须**给候选选项；回执**必须**属于候选；超时按默认选项继续并标 `assumed`。
- human 执行票超时**禁止**代答，必须 `failed` 升级。
- 破坏性四档：`readonly`（无审批）、`artifact`（评审即审批；**风险档名**，≠ §13 产物域的 Artifact）、`reversible`（窄接口审批）、`irreversible`（**必须** dry-run 清单 + 人批，审批超时 fail-closed 按拒绝处理）。
- 互审**必须**更换执行体（重写或评审的 alias 相同即拒），写者不能审自己的产出。
- **三面分离（#185）**：内容面（Artifact，1 unit = 1 份可核验整体）≠ 投递动作（deliver = 一次「发给谁 + 用的哪份内容 + 从哪条链派来」，有状态：待投 / 已投 / 重放 / 429 退让 / 超时）≠ 投递方式（pull 模式，§4.2 与 #137/#180 已收口到关联面）。**行数 = artifact 数 × target 数**，整包对外 = 1 unit、各自独立 = 各自计数；同一 `(assignment, ref, target)` 重放 = `deduped` 不新增行（关联面主键形制，与 `effects.once_key` 两段全等串互不替换）。scratch（运行中途耗、终态后不再被引用）不入关联面 = 0 行。

## 6. 计量、审计、身份与隔离

- **唯一模型出口**：所有模型调用（含 Router、过滤、摘要、外部服务）**必须**经 ModelGW；token 以 provider 响应 usage 为准。漏出即计量盲区，属缺陷。
- **两本账**：`usage_ledger.basis` 区分 `settled` 与 `reported_external`；任何汇总**必须**按 basis 分列，unreported 单独计数，**禁止**并入 0。预算执法只认 `settled`。
- **预算**：hard 预算在网关转发前预检并 429 拒绝；soft 预算每场景每天至多一条 `budget.soft` 域事件。
- **场景路由**：`config/routes.json` 的场景 = 路由与预算唯一主体（`usage_ledger.scene`；无场景不设帽只记账）；`routing:"order"` 组内顺序降级（每跳留账，全链尽 fail-closed，场景帽 429 不跳链）；触发人只记 `usage_ledger.user` 不拦截（按人限=同名个人场景）；`principals.json` 的 `hard_cny/soft_cny` 仅作同名个人场景的兼容预算回退（场景配了 budget 则场景优先）。
- **审计**：`domain_events` 只追加；`auditBundle` 按 `ticket:<id>` 及其 assignment / trigger 收口，**禁止**混入无关事件；执行会话 JSONL（工作区文件，= §13 落位四格里的「工作区」格，不是账本格）原样入 archive。
- **身份**：`person` 与 `identity` 多对一；解析 fail-closed（未映射或已解绑一律无授权，无模糊匹配）；**两条认人路径认同一份吊销账**——`identity` 那行被吊销过 ⇒ `claim_map` 白名单也不再放行（吊销 ≠ 暂停，否则「吊销」只关掉两条门里的一条）。执行授权收敛在 `ResourceResolver`（`packages/core/src/grants.ts`）单点，跨身份只读的收窄判定在 `packages/core/src/access.ts` 的 `visibleTo` / `visibleSubjects`；`Policy.decide` 全仓 0 命中（旧文档抄写的假引用，别再照它判断「授权归谁」）。
- **档位真源 = `person.role`（issue#259/#263）**：票面 `scope` 只能**收窄**于它，不能扩出去——角色降级当场吊销该人该档票面，签发时 `user` 又必须对得上成员档案（`person` 表为空 ⇒ 单人实例照发；`local` 别名除外）。两头都堵：不堵签发那头，「只看本人」会静默收窄到一个不存在的名字上（什么都看不到，而管理档的账还记到不存在的身份上）；不堵降级那头，就会出现「角色降了、票还是 admin」。
- **跨身份只读**：档位答「够不够得着这个面」，不看「能看多少」——后者是第二个问题。非管理档默认只看本人数据；要跨身份读必须**显式持有**权限项，真源与技能/MCP 授权同一张授权清单（`resource_grant` ⇄ `config/grants.json`），**禁止**为此另建第二份清单或把它降回档位。权限项只有两种形状：`perm:read.all` = 全量，`perm:read.person:<personId>` = 按人委托只读（一条委托 = 一行授权，故可撤销、可过期、记授予者，且恒不算悬空）；两者都只答「能看多少」，**不扩 `Principal.scope` 值域、不新增档位**。收窄判定式只写一遍（`access.ts` 的 `visibleTo` / `visibleSubjects`），消费方（面板只读面 / daemon 路由 / 问答取数）一律读这里，**禁止**在各自文件里再抄一份 `user === scope.user` 比较——漏一个只读面就从「看一个人的票」漏成「看一个人的全部账」。默认关闭：`*` 通配主体与 `defaultPolicy: "public"` 的 read 基线都**不算**持有（否则「默认关闭」等于「默认全开」）；资源侧 `*` 通配行答成「全量」，**不**混进按人委托集合（否则持有清单查出来是空、实际却全量可见 = 审计空洞）。撤销或到期即时收回，持有清单本身要查得到「谁持有 / 谁给的 / 何时过期」。按人委托有**两条**口，读写的都是同一张清单：管理档的持有清单面 `/v1/admin/permissions`，与**本人自管面** `/v1/delegations`（非管理档只查得到、只写得出**自己名下**那几条 = 自己决定「谁能读我的票、谁能动我的票」；碰他人名下 = 403，读者 = 被读者一律 400 ⇒ 「给自己发跨身份权限」在两条口上都没有口子，而「放开自己的数据」不必等一个审批人）。**看与动是两条权限项**：`perm:read.person:<id>` 只放开读，`perm:op.person:<id>` 才放开动手（流转 / 审批回复 / 派单）；只持前者仍动不了他人的票，两条互不蕴含，且都只落到**具体的人**（资源通配 `*` 不算写委托，不给「对所有人的票都能动手」这种可授予的通配态）。
- **检索隔离**：`wiki_acl` 旁表，无行视为 public，坏值 fail-closed；检索 SQL **必须**带 principal 谓词，禁止 per-person 复制索引。
- **输出隔离**：`ticket.visibility` 默认 `owner`；群聊且非 public **必须**只发状态摘要，全文留面板与私聊。
- **鉴权**：daemon 启动生成 0600 本地凭据 `daemon.secret`，同机 CLI/MCP 自动携带，闸**必须**开启；豁免只给「登录前就必须可达」的零数据面——`/admin/health`、面板零数据 HTML 壳与其哈希产物、`/openapi.json`、一次性登录票兑换口（`/v1/auth/exchange|pair|claim`、`/v1/auth/passkey/login/*`），以及 `GET /panel/login`（登录面清单探针）与 `GET /v1/oidc/*`。探针豁免的理由与静态壳同一条：登录框本身在闸内数据面回 401 之后才渲染，探针若也压在闸内就永远问不到「这台部署开没开 OIDC」= 自锁。豁免 ≠ 无门：`/panel/login` 只回 `{oidc}` 一个布尔（不带身份、路径或票面），`/v1/oidc/*` 的 fail-closed 由 `handleOidc` 自己扛。豁免也只答「还没登录时够不够得着」，不答「登录后够不够得着」。**没有「免登录面」这种东西**：一台机器上可能跑着多个互不相干的实例，环回端口因此不是「本机 = 可信」的边界——任何能连上这个端口的进程都能冒充别人。

## 7. 执行环境与沙箱

- **L0** 本机目录（信任）；**L1** microVM（半信任，网络默认 deny，仅放行自家网关）；**L2** 平台中立远端 Runner（不受信与突发算力）。
- L2 去厂商化：主仓**禁止**出现厂商专属 CLI 或分支，统一为 `functions/` 资产契约与 `cospi fn / runner`；厂商后端作为 marketplace `runners` 插件按 `ephemeral` / `deployed` 档位接入。
- Worker 会话本体永远跑在 daemon 内，L1/L2 只改变工具执行落点。

## 8. 外部集成

- **magpie 边界**：magpie 管“用哪个模型”（Agents 页写入 `~/.cospi/magpie.json`，按 agent id `cospi` 计账，key 名 `magpie-cospi`）；cospi 管“谁能用与怎么执行”（permissions / policy / 台账）；真相源永远是 cospi。
- **GitHub issue 双向同步**：入站必须验签并吞掉 bot 自身回声；回写复用 Effects 幂等；冲突优先级固定：执行中内部为准，外部 close 只作用于未落地票，字段类外部恒赢。
- **OTLP 出库**：traces / metrics / logs 三流独立成败、各自游标；导出失败不得拖垮 daemon；配置在 `<stateDir>/otlp.json`。
- **日志出库（LogSink）**：daemon 运行日志流可插拔出库——`LogSink` 契约（`append(batch)` / `flush`）多 sink 并存，失败统一指数退避（超上限丢弃并计数）、单 sink 失败不拖垮 daemon；出进程前统一过脱敏收口（`vault.redact` 同口径），凭据不出去；OTLP logs 只是内置 sink 之一，与外部 sink 并存互不干扰。
- **对账**：ledger 是事实层，外部结算为对账参考；超阈值出 `recon.diff` 事件，禁止静默改账。

## 9. 不可自改清单（硬拦）

以下清单里的路径**禁止**由自进化或自动流程修改，改动**必须**人工评审合并（文件级硬拦 + 词法规范化由 `DENY_PATHS` + `checkPatchPaths` 执行，fail-closed）：

**清单只有一份真源** = `packages/core/src/selfdev.ts` 的 `DENY_PATHS`（正则数组按路径前缀硬拦；`checkPatchPaths` 先做词法规范化 ⇒ `./`、`../` 绕不过）。**本文不抄这份清单**：抄一份 = 第二份真源 ⇒ 改代码不会回流文档。这段此前抄的是一条旧清单，与代码早已不一致（缺 cli `routes`/`audit`/`lock` 等条目）⇒ 照本文判断「能不能自改」会漏拦，所以判「能不能自改」一律回 `DENY_PATHS` 查，别信任何文档里的副本。

概念边界对应：策略 / 守卫 / 台账并入 `engine.ts`，Effects 表结构与迁移并入 `db.ts`，清单自身为 `selfdev.ts`，鉴权为 modelgw `auth/oauth.ts` + cli `routes`/`audit`/`lock`（HTTP 写口与单写者锁同列）。

## 10. 验证与合入

- **L1 契约**（CI 阻断）：判定式必须抽纯函数并断言；typecheck 是底线。
- **L2 集成**（CI 阻断）：新能力**必须**附带真链测试脚本（`tools/*-test.mjs`），不得只靠 mock。
- **L3 回归**：真实模型重放只看趋势不阻断（`L3_STRICT=1` 才判红）；快照落盘前**必须**过 `redactPii`。
- **L4 场景人验** 与 **L5 哨兵**（smoke 与域事件哨兵）必须存在。
- 提交前**必须**跑：`pnpm typecheck`、`node tools/concept-audit.mjs`、`node tools/spec-anchor-test.mjs`（§ 锚点 / en↔zh 镜像 / 字面量计数）、`node tools/ci-test-manifest.mjs`（测试链 ↔ `ci.yml` 双向登记）、`node tools/docs-anchor-test.mjs`（文档抄写的链名 / 扫描数 ↔ 真源），所改模块对应的 `tools/*-test.mjs`，发布相关改动另跑 `node tools/release-pipeline-test.mjs`。

## 11. 分发、发布与升级

- **四仓职责**：主仓 = 内核与 CLI；`cospi-agent/marketplace` = 官方插件、L2 后端与多机协同；`cospi-agent/skills` = 只读技能商店；`cospi-agent/templates` = 官方 Starter Kit 模板。
- **双轨版本**：`PUBLISH_ORDER` 清单内 npm 包锁步数字 semver `patch+1`；GitHub Release/tag 用日期名 `vYYYY.MM.DD[.N]`；纯文档提交加 `[skip-release]`。发布循环**必须**按 `PUBLISH_ORDER` 拓扑序，并发互斥、原子推送、发布后完整性终检。
- **文档口径**：对外命令统一写 `npx @cospi/cli <命令>`，**禁止**写不存在的 `npx cospi`；源码开发口径单独标注。
- **全链路精确锁版**：主仓各包依赖、发布产物（`workspace:*` 改写）与 `cospi create` 生成工程（含 `@cospi/*` 与第三方依赖、`overrides`、`.npmrc save-exact`、lockfile 入库）**必须**写精确版本，CI 强制 `pnpm install --frozen-lockfile`（#73）。
- **升级系统**：用户主路径为 `npx @cospi/cli@latest upgrade`，六步原子流水线：预检 → 计划预览（`--dry-run` 零写入）→ 停服与快照备份 → 锁步更新 → 重放受管文件（`applyManagedFiles`，用户已改文件保留并报告）→ 零模型调用健康探针 + `doctor`，失败自动回滚且仍返回非零退出码；`doctor` / `upgrade status` **必须**同时校验 `@cospi/*` 四层一致与第三方依赖树同 lockfile 一致（#72/#73）。该流水线即 Deploy 层首个实现（四层契约见 §13）。
- **不变量**：缺 `cospi.json` 直接报错，不回退兼容；受管文件受 `config/managed.json` 哈希保护；**禁止**自动合并主干。

## 12. 已知边界与后置

- 向量符号索引暂不建（ripgrep + 结构约定足够），触发条件为单查询 p95 超 500ms。
- 跨机协同、L2 轻量沙箱厂商后端、渠道插件真实平台端到端验收（marketplace#6）为后续工作。
- 本文只写“现状必须如此”；若需改变任何 MUST，**必须**先改本文件并走评审，再改实现。

## 13. 变更、部署、同步与会话（四层职责分层）

**判据**：架构判断不看“Git 能不能搬上运行时”，看**不依赖本地 Git 进程时**，版本追溯、部署回滚、同步对账、会话恢复是否仍然成立。四层是**职责分层 + Storage 缝接口族**（`VersionStore` / `DeployStore` / `CursorStore` / `SessionStore`）+ Report 留痕；**禁止**为此立新概念（不触碰概念预算）。可选的是 Git 这个实现，**不是**它承载的能力——能力不可丢。

- **资产版本层（第一层）**：`AssetVersion` manifest = 内容摘要 + 父版本 + 修改者 + 修改原因 + 条目清单（path → blob digest）+ 差异摘要，内容寻址（sha256，同 digest 恒同内容）。Git commit 只是**开发域生成 manifest 的一种来源**（云端=数据库清单 + 对象存储内容快照）；版本**必须**永远可核验（dirty 工作区也能出 manifest），HEAD sha 降级为来源元数据。范围=声明面 + 执行面（config、skills、workflows、插件声明、functions 执行代码）；knowledge / memory **不入**版本层（事实面，另有 rev + content_hash 与审批流）。
- **部署层（把版本变成运行中的系统）**：激活记录 = 资产版本 × 组件版本 × 部署配置 → 一次激活结果，状态机 `validate → prepare → activate` 并保留上一版引用。内容取用统一 `fetch(digest) → verify(hash) → materialize`，provider 可插拔（对象库 S3/R2、Git 对象库 `cat-file`、本地目录兜底）。本地激活 = 受管文件重放 + 插件重载/重启——**升级流水线（§11）收编为 Deploy 层首个实现**；云端激活 = 切绑定/生效版本，两边共享契约、不强求同一条命令。回滚 = re-activate 旧 manifest；语义明示：恢复旧版本 **不等于** 撤销已发出的消息/外部提交等副作用。
- **同步层（只传输与对账，不裁决谁生效）**：可同步=版本对象、会话检查点、审计事件（三者在主仓都走 `sync.ts` 的摘要搬运面，不按字面理解为「版本对象专用通道」）；权限、保留范围、冲突规则各异，**密钥永不同步**（红线原样保留）。`sync_record` 只记「已收到」，**必须**另记 deployed 状态面（收到 ≠ 已部署）；会话防双写 = 租约 + **执行代次**（写入携带代次号，代次不符即拒：存储层 `assertGeneration` 抛错、拉取面 heartbeat 回 410；410 只属 HTTP 拉取协议面，不属会话存储面）+ **会话目录冷却窗**（`sessionHot`：60s 内有写入 = 视作旧执行体仍活着，推迟重派而非拒写，与执行代次闸并存不互替）；单机 assignment 租约/watchdog 回收语义不变；声明面同步改为版本对象传输，Git 分支同步退回开发域工具。
- **落位四格（#187）**：**账本**（`domain_events` / `session_event` 类恒等摘要，可回放）≠ **流**（transient：live 槽、逐段 delta）≠ **工作区**（`workers/<ticket>/*`，随执行体生灭，终态后整目录清扫）≠ **产物**（终态冻结的整体，走 `report_artifact` 关联面 ref + digest，§5.2）。落位规律：并发裁决 / 事务 / 幂等键 / 回放查询 → 数据库；内容恒大或含秘 → 文件或对象存储，数据库**只存引用 + 摘要**（**禁止**二进制直入字段）。会话**入链形态 = 快照制**：每代次在终态/快照点冻结一次，digest 按快照算，**不跟 session 活文件飘**（活引用制作废：引用会随源文件继续变化而失真，且重演 #140 类写放大）；purge 只允许删工作区，**禁止**连带删掉仍被关联面引用的整体。
- **会话层（独立于归档实现）**：Session 记录五件套=当时的资产版本、模型配置引用、工具与权限快照、消息及工具调用记录、恢复检查点；查看历史 / 从检查点续跑 / 从历史节点分叉三种操作**必须**分开。出站副作用靠 Effects `once_key` 幂等，**exec 不保证幂等**，恢复后人工确认（不建重型执行痕迹系统）；会话**必须**钉住开跑时版本，新部署只影响新会话，中途切换显式记录。archive 插件（agent-git）只是 SessionStore/审计导出的一种实现，DO SQLite / R2 等实现互不绑形态。
- **Git 的定位**：开发域工具（工单分支、patch、评审合入）+ 内容 provider 之一；**不进任何运行时语义**，目标环境全程零 git 进程。Git 不删除，只是不再隐式承担全部系统职责。
- **落点审计法（#188 与 #186 共用）**：四个 Storage 缝接口（`VersionStore` / `DeployStore` / `CursorStore` / `SessionStore`）与任何 ref 解析面，各自**必须**能当场答出三问——**谁调（生产调用方，不是测试里自己 new）/ 谁测（哪条 `tools/*-test.mjs` 在 CI 跑它）/ 能否删**。答不出「谁调」= 声明空缺 ⇒ 要么接线、要么连声明带测试一起删，**禁止**吊着半成品。**链名 / 主链 id / 文件数都是派生数**：清单真源 = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs`（双向守卫），拓扑序真源 = `tools/publish-order.mjs`；文档里抄写这些派生数 = 制造 0 命中假引用。
- **同步层的事实面边界（#188）**：主仓 `sync.ts` 搬运的是**事实摘要**（ticket / message / event / ledger / chat 五类行级摘要 + 游标），不是版本对象；§13 声明面的「版本对象 / 会话检查点 / 审计事件」三种可同数据按此对号。跨机协同的网络面统一在 marketplace `agent-mesh`（AGENTS §2），主仓只维护数据原语 ⇒ **禁止**在主仓另起第二条跨机搬运面（含把 `session_event` 之类事件流直写 `sync_record` 旁路）。
- **provider / resolver 注册位（#186 前置，本条不开新面）**：新增 ref 解析 provider **必须**先分层「账本/审计 vs 流式/工作区」两语义（单表双用 = #140 写放大重演 ⇒ 拒），且**必须**登记入表——未登记 = **显式 fail-closed 拒**，不静默跳过；带凭据的 provider **必须**过 vault，出进程前统一过 `vault.redact`。
