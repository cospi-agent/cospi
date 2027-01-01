# 文档 ↔ 代码 漂移台账（有状态任务表）

> 用途：把文档与代码的漂移从一次性取证快照转为**可追踪、可清账的状态任务表**。
> 与 `docs/capability-audit.md` 区分：本表每条必须带 **`owner` / `判定（真缺口 | 假引用 | 已修）` / `issue`** 三列；文中不抄派生数字（包数、Tab 数、测试数一律指回 `docs/capabilities.generated.md`）。

## 0. 状态口径与例行清账规程

| 判定 | 含义 | 清账动作 |
| --- | --- | --- |
| `真缺口` | 描述与代码事实一致，确实缺少代码或能力 | 挂 issue 排期改代码，合入后标 `已修` |
| `假引用` | 文档指不到真物（不存在 / 已删 / 名字抄错 / 已在别处实现） | 改文档指回真源或删除假引用，合入后标 `已修` |
| `已修` | 对应代码或文档已收口并过 CI 守卫 | 保留历史记录（或按周归档），禁止再抄旧口径 |

**例行清账规程**：
- **每周批量收口**：每周固定开 1 个清账 issue（例：`docs: weekly drift cleanup YYYY-WW`），集中把本表中 `owner = unassigned` 或状态未闭合的条目批量转 PR 收口。
- **PR 自动追加**：PR 触发 `.github/workflows/docs-drift-comment.yml` 时，bot 自动运行 `tools/gen-capabilities.mjs --check`、`tools/docs-anchor-test.mjs`、`tools/spec-anchor-test.mjs`，把新发现的漂移以本表行格式贴到 PR 评论区，不再靠人工记忆补录。

## 1. A 簇：概念错配 / 架构缺口任务表

| # | 项 | owner | 判定 | issue | 依据（引用前先回代码反查）与处置 |
| --- | --- | --- | --- | --- | --- |
| A1 | `OutputDoc` 缺少 doc 级 artifact 引用位 | maintainer | `已修` | `#282` | #282 闭合：`core/src/output.ts` 加 doc 级 `refs`（不进 Block 判别联合），字段名与 `artifactlink.ts` 的 `ArtifactLink` 同形；生产者 `assets/capture.ts` 与读端 `artifactlink.ts` 之间自此有引用位可填 ⇒ 可见性判定仍只在 `auditArtifactLinks` 一处，`OutputDocToText` 只渲染不判 |
| A2 | `SessionStore` 无生产调用方 | maintainer | `已修` | `#317` `#299` | 前提要改写：工具调用记录**早有生产写读两端**（`engine.ts` 的 `logTool()` 写 `tool_history`、`toolHistory()` 读），缺的是**读面与 p50/p95** ⇒ #284 补 `Engine.sessionView()` + daemon `GET /v1/sessions/:assignment`，真源仍是 `tool_history` 一份。⛔ ⇒ 判定改回真缺口:#284 只补了 `tool_history` 侧的读面,`SqliteSessionStore` 无生产构造点(`tools/four-layer-test.mjs` 里有测试构造,断言「旧代次迟到写入拒」)。⇒ 按 `docs/design-decisions.md` **DEC-28** 整面退场:`SqliteSessionStore` / `SessionStore` 接口 / `session_meta` + `session_event` 两条裸 DDL / `core/src/index.ts` 导出 一并移除,不保留、不接消费方、不作测试替身。**按 DEC-29** 会话层防双写唯一归口 = `sessionHot` 冷却,`assertGeneration` 随之退场;HTTP 410 属**租约面**(HTTP 拉取协议),与会话层冷却分口径,不混写。别把 `session_event(kind:"tool")` 接成第二份工具台账(DESIGN §2 会话三名 ⇒ 同一事实两个真源)。✅ **#317 已落地**:`SqliteSessionStore` / `SessionStore` 接口 / `session_meta` + `session_event` 两条裸 DDL / `index.ts` 导出 一并移除,`four-layer-test` 会话断言同步删除(保留 Effects once_key 幂等段),`sessionHot` 冷却为会话层防双写唯一归口(未动);与 #299(在飞 PR #313)同批收口 |
| A2b | `VersionStore` 零生产调用方 | unassigned | `假引用` | - | `engine.ts` `host.asset.stamp()` → `paths.ts` `createLocalFace` 已 `new DirVersionStore(...)`，`evolve.ts` 亦调用 `checkAssetStamp` ⇒ `docs/capability-audit.md` Storage 表须与 `SessionStore` 分开写 |
| A3 | `ProcessorRegistry.select()` / `dispatch()` 无生产调用方 | unassigned | `已修` | `#317` `#318` | 原判「已修」的理由答错了题:§3-4 拍的是**两条执行侧并存**,没答**`processor.ts` 侧有没有生产调用方** —— 没有。`PluginHost` 只在装载期 `host.processors.register(def, {plugin})` 写入,`select()` / `dispatch()` 无生产调用方(`tools/processor-test.mjs` 里是自测)⇒ 与 `functions/` 侧(`runFunction()` 由 `cospi fn` 驱动)不对等。缺的不是「再找一个调用方」,而是**没有产生 `need` 的地方**:`decision.ts` 的 `DECISION_POINTS` 里 `dispatch.route` 已在(chain = `rule → system_one → system_two → human`,`fallback = waiting_human`),`runDecision()` 的生产调用方只有 `router/src/triage.ts`(point `trigger.filter`)⇒ 派发链的**起点**不存在。起点与收件人已由 `docs/design-decisions.md` **DEC-01 … DEC-05** 写定(能力声明单份 + 单向只读投影、收件人 = 本票 consumer、空 `need` 落人工、`submitMeshHandoff` 不接生产)⇒ #318 = 起点 + 决策点喂入,#283 = 执行体接线,**是先后不是互斥**;⛔ 不要先接 `dispatch()` 再倒推谁调 |
| A4 | `grant` 与 daemon 共用 `withGrants`（单写者） | maintainer | `已修` | `#146` | 已在 main 闭合（`grant-lock-test.mjs` 在 CI 常跑）：daemon 可达走 `POST /v1/admin/grants`，不可达取 `WriteLock` 拒并发写；`docs/DESIGN.md` §3 已同步 |
| A5 | `sources.json` 静默降级 vs `skillstore` fail-closed | maintainer | `已修` | `#287` | #287 拍板**不统一**（三种纪律并存是刻意的）：`docs/plugin-market.md` §8 落成文边界表，并把多源回落从静默改成**留痕**（`findOnMarket` 带回被跳过的源 ⇒ `InstallResult.warnings` / `UpgradeResult.warnings` 点名「实际取自哪个源」，CLI 与面板都渲染） |
| A6 | plugin 安装无 `sha256` 时的策略表述偏差 | maintainer | `已修` | `#287` | 措辞已收：无 `sha256` 的两条警告分别标出「首装放行 ≠ 同名再装拒」与「手动升级放行 ≠ 自动升级一律拒」⇒ 不再暗示「可放心升级」（`tools/distribution-integrity-test.mjs` 断言文案不越界） |
| A7 | `deliver` 单目标 vs `report_artifact.target` 多目标 | unassigned | `已修` | `#180` `#289` `#342` | 前提三处指不到真物，回代码反查后改判：① `im_notify` **有** PK —— `schema.ts` 的 `imNotify` 声明里没有，但 `channel/src/index.ts` 的裸 DDL 建表时带 `PRIMARY KEY(ticket_id, assignment_id)`，且上方有一段自愈迁移按 `PRAGMA table_info` 查 `assignment_id` 在不在来决定 DROP 重建 ⇒ 往 CREATE 里加 `target` 列**对既有库不生效**（检查通过 ⇒ 不重建），会得到同一逻辑表两套 PK 形制且无人报错，这才是真陷阱。② `deliver:` 幂等串的构造点只有 `agui/src/mappers.ts`，`testkit.ts` 注明它是**全等**断言 ⇒ 不存在「两长度混用」。③ channel 侧的 403/404 在 `routes.ts` / `openapi.ts` 里是票据归属闸与委托写，与 deliver 无关。⇒ 多目标**已由关联面承载**（`report_artifact` PK `(assignment_id, artifact_ref, target)`，行数 = artifact 数 × target 数），DESIGN §2 三面分离与 `capability-audit` 已拍「`effects.once_key` 两段全等串与关联面主键**互不替换**，改键形制 = 拆 #89 守卫 + 让 channel 全等查落空 ⇒ 弃」。#289 原验收要求「一次动齐 PK + 幂等串」= 重开这条已拍板 ⇒ 已按 `docs/design-decisions.md` **DEC-06 … DEC-11** 改写为「`targets` 由派发侧透传 + `report_artifact` 加可空 `sent_ts` + `im_notify` 不动 + `once_key` 两段不动」；PR #310 的改键路线不复活 |
| A8 | `Principal`/`identity` 无 `kind` | unassigned | `假引用` | - | `Principal.assignment` 已存在，员工票可走 worker 档 + 每 workspace 一票，无需扩枚举 ⇒ 同步 `employee-system` 文档注明可用 `assignment` 侧车绕开 |
| A9 | `submitMeshHandoff()` 无生产调用方 | unassigned | `已修` | `#318` | A2A 跨机派子票入口，生产侧无调用方（只有 `tools/agent-mesh-a2a-test.mjs` 调）。原「#283 的验收允许两解（接生产 / 记为「仅 API 面，不接生产」）」已按 `docs/design-decisions.md` **DEC-05** 收口 = **仅 API 面，不接生产**：跨机派发的需求来源未定义，起点未定时接生产 = 给跨机面开一扇没人要的自动门。本行判定由 `待定` 转 `已修`（口径已写定，不是代码缺口）；要重开得先定义「谁产生跨机派发需求」，不在 #318 / #283 里夹带 |

## 2. B 簇：能力矩阵缺口任务表（对照 `docs/capabilities.md` §B）

| # | 项 | owner | 判定 | issue | 要点与处置 |
| --- | --- | --- | --- | --- | --- |
| B1 | ModelGW 无 fallback / 多端点 / tier 路由 | maintainer | `已修` | `#125` | `modelgw/src/chat.ts` 已有候选链逐跳 + `SceneRouting` + `class_cap`（`scene-chain-test.mjs`）；中英文 `docs/capabilities.md` 与 `docs/en/capabilities.md` §B 第 6 行均已拉齐；真残余仅流式短路单跳 + 无动态 provider 注册位 |
| B2 | 面板决策回放 / 调用链 / 4 缺位视图 | unassigned | `真缺口` | `#236` / `#237` / `#238` | Decision 理由链、Replay、`tool_history` 读面、执行体健康租约、成本瀑布、产物投递账、票树与 CSV/p50-p95 均已拆为设计单跟踪 |
| B3 | 面板 Tab 数手抄写死成 9（已腐） | maintainer | `已修` | - | 已由 `tools/gen-capabilities.mjs` 自动抽取至 `docs/capabilities.generated.md#panel-tabs`，不再在正文手抄数字 |
| B4 | 注入防护描述过宽（「未解」） | unassigned | `假引用` | - | 出口侧已有 `sanitizeReport` / `scrubOut` / `hasInlineSecrets`；仅入口侧 prompt-injection 未建 ⇒ 文档改为「入口面未建」 |
| B5 | 多机协同（#52）后端实现位置 | unassigned | `假引用` | `#52` | 主仓 `core/src/sync.ts` 与 `processor.ts` 原语已齐（`multi-node-primitives-test.mjs`）；厂商/网络后端归 `cospi-agent/marketplace` |
| B6 | 降级演练脚本自动化 | unassigned | `真缺口` | - | `tools/l3-replay.mjs` 与 `l3/cases/*.json` 已在 CI；尚缺 magpie 进程 kill 降级演练自动化剧本 |
| B7 | 飞书渠道验收测试 | unassigned | `假引用` | - | 主仓无飞书适配器代码（仅测试夹具），适配器与验收归 `cospi-agent/marketplace` 仓开单 |
| B8 | README / 组织主页易变包清单漂移（缺 `agui`、误写包数） | maintainer | `已修` | - | `README.md` / `README.zh-CN.md` 已分层只保留稳定承诺与仓库表，包清单与能力事实统一指向 `docs/capabilities.generated.md` |

## 3. 四个既有架构拍板（2026-12-23 已答）

1. **grant 面 = 转发**：已实现 `main.ts` 三入口转发（daemon 在跑 ⇒ POST `/v1/admin/grants`，读侧答真源、写侧先重导真源再写；不可达/停机 ⇒ 回退离线直写 + 2s 超时）⇒ 单写者不破。
2. **4 处白名单 = 同步**：`RESOLVER_KEYS` 不存在；新顶层目录必须同改的白名单只有 4 处：`TOP_LEVEL_WHITELIST` · `EXTRA_OVERLAY_DIRS` · `VERSIONED_DIRS` · `TEMPLATE_PROTECTED`（文件名单，与目录名单不同维度）。`resolverRefPath` / `resolverKeysFromConfig` 解析引用串，不是目录名白名单；工具面 `grant-audit.mjs` 靠 `resolverKeysFromConfig` 反查，改词表须同步。
   另有**第 5 个名单**，维度不同别混：`ASSET_DIRS`（`packages/core/src/asset-dirs.ts`）= **授权面**（`ResourceResolver.idForPath` 认哪些目录前缀），不是"可生成面/版本层"。#285 的实缺口在这里：`resource_catalog.path` 一列混了三种形状（绝对路径 / 仓内相对 / 裸 family 名），而 `idForPath` 原先把目录名写成字面量 ⇒ `functions/` 与 `pi-extensions/` 里的资产**登记进 catalog 却在授权面归不了位**，`canPath()` 恒 false 且与「未授权」同形。⇒ 不变量 **登记面 ⊆ 授权面**，由 `tools/asset-face-test.mjs` 按行为断言（不是文本比对）守。
3. **SessionStore = 接**：会话档不进 `resource_catalog`/`resource_grant` ⇒ 接线落点 = 会话读取口 + p50/p95；新开 HTTP 数据口前先拍鉴权形制。
4. **PR-5 执行侧 = 两条并存**：`functions/` 管固化函数（平台中立 + marketplace 后端），`processor.ts` 管 ACP/A2A 卡片侧，不再要求强行合一。

## 4. 反查纪律（写文档 / 开单前）

- 本表与 `docs/capability-audit.md` 不是设计宪法：设计裁定真源在 `docs/DESIGN.md` + 代码，`MEMORY.md` 只作索引。
- 派生事实统一查 `docs/capabilities.generated.md`（由 `tools/gen-capabilities.mjs --check` 在 CI 把关）；测试链登记真源 = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs`。
- 既有黑名单（以下均为 0 命中历史假引用，条目本身已记录防再犯，禁止重新引用）：`upgrade-test.mjs`、`cf-runner-test.mjs`、`test:unit`、`RESOLVER_KEYS`、`sessionEventLog`、`AssetKind`、`t:`/`c:` 前缀、`resolvePrincipal` 四读口、§25 / §31–§38 / §82 假锚点。`§11-8` 已移出豁免（DESIGN §11 只有 4 条）。
- 键形事实两段制：`router_message` 主键 `(session_id, seq)`；410 只属拉取 HTTP 面，会话层防双写是 `assertGeneration` 抛错 + `sessionHot` 冷却。
- 物理路径反查在 `ResourceResolver.idForPath`（按 `catalog.type` 反查，不按目录名字符串）；`resolverRefPath` 只解析引用串（缺省 handle 真值见 `packages/core/src/resolver.ts` `defaultResolvers()`）。
