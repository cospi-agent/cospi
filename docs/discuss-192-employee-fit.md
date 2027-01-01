# Discussion #192《数字员工 / Cospi Employee System》↔ 现仓对账（开工前取证）

> 取证日期 2026-12-22。范围：`packages/{core,kernel,plugin,router,webview,modelgw,cli}/src`、`tools/*-test.mjs`、`config/`、`l3/`、`docs/DESIGN.md`、GitHub Discussion #192 全文。
> 口径：`[事实]` = 可指着代码/文档行号核对；`[推断]` = 由事实推出、开工前须复核的判断。**未运行任何测试或构建**（本文件纯取证）。

## 0. 三句结论

1. **没有"第二套系统"需要防，但有 4 个"没有生产调用方的缝"需要先接线**。#192 把 Employee Asset Layer 的缺位描述成"要新建一整套资产层"，实际缺口分两类：① 产物闭环与处理器派发**接口/表/测试都在、调用方为零**（`putArtifactLink` / `ProcessorRegistry.dispatch` 在 `packages/*/src` 零调用方）；② `employee.yaml` 这类"跨资产捆装"确实零命中。
2. **三处口径冲突**：新概念预算（`+1 必须并 1`）、`cospi.json` 的刻意空壳设计（"空壳"是刻意的 ⇒ 往它塞字段要按"改规范"走）、"主仓禁厂商专属后端"（Mastra 编排落点、以及 `workflows` 既是资源类型又是 CI 目录名）。
3. **P1→P5 六阶段依赖倒置**：P0（资产契约）与 P1（产物闭环）无相互依赖，应并行为两条线；P2（Installer）真依赖 P0+P1；P3（Panel）依赖 P2 而非 P4；P4（Workflow）与 P5（Registry）互不相干，不该串在一条链上。

## 1. #192 主张 ↔ 代码现状

| #192 位置 | 稿中主张 | 代码现状 | 判定 |
| --- | --- | --- | --- |
| §1 | 已具备 Engine/Router/Kernel/Plugin/ModelGW/Channel/Skill/Template/Version/Deploy | 四层契约（Version/Deploy/Sync/Session）已落，`tools/four-layer-test.mjs` 在跑；Deploy = `packages/core/src/deploy.ts` + `stores.ts` + `upgrade.ts` | ✅ 成立，但 §5 的 `tests/` 目录不在 create 白名单（见 §3.3） |
| §3.2 | Workflow 与 Skill 必须分离 | 分离**早已成立**：Skill 面禁脚本（DESIGN §4.2），Workflow 走 `ProcessorFamily = "function"\|"workflow"\|"agent"`（`packages/core/src/processor.ts`） | ✅ 成立，但"分离"不等于"要新建编排"（见 §3.2 冲突） |
| §3.2 | `ProcessorFamily.workflow` 停在注册接口 | 准确：`processor.ts` 只有族名 + `compat()` 装载期探测 + `invoke` 槽；`@mastra/core` 全仓只有 2 个 import（`packages/router/src/router.ts` `Agent`、`tools.ts` `createTool`），**无 createWorkflow/graph** | ✅ 描述正确（少数"稿子比代码乐观"的反例） |
| §3.1/§3.3 | Skills/Tools/Plugins/Memory 复用现成 | `loadResources()` 单一扫描口扫 skills + workflows + mcp + fns（`packages/core/src/catalog.ts`）；装配唯一真源 = `resource_catalog` + `resource_grant`，键 `<type>:<id>`（`packages/core/src/grants.ts:195,338-342`） | ✅ 复用面存在，**但 §4 的新 `packages/core/src/employee/` 与 §11 的 `router/employee-resolver/` 与它平行** ⇒ 最大架构冲突 |
| §3.3 | Capability Bundle 要有独立 Manifest 与版本 | `Capability` 是代码里的**既有词表**：`plugin.provides(): Capability[]`、`decideNext(caps, healthy, owner)`（`packages/core/src/decision.ts`）、`api.requireCapability()`（`packages/plugin/src/index.ts`）。`CATEGORY_IDS` 才是"官方分类词表"（`packages/core/src/categories.ts`），且其头注要求**跨仓对账**（`marketplace/categories.json` + `skills/categories.json` 镜像 + 各仓 `validate.mjs`） | ⚠️ 名字撞词表；"独立 manifest + 版本"与"全依赖精确锁版 + create 白名单 + 单一扫描口"对撞 |
| §4 | `employee.yaml` 装 identity/instructions/model/budget/tools/permissions/artifacts/memory/policies | 这些字段**各有真源**：model → `gw.json` + `config/routes.json`（scene 链）；budget → `principals.json` 票面 `hard_cny/soft_cny` + `scene.budget`；permissions → `config/grants.json`（`{version:1, grants[], groups}`）+ plugin `permissions` 白名单 + per-ticket `caps`；memory → `vfs_node(person_id, path, kind, content_hash, rev)` | ⚠️ 不"撞车"，但**复制 = 制造第二份真源**，正是 §6 口径纪律要防的漂移源 |
| §4.1 | Manifest / Package / Instance 三者分离 | `cospi.json` 是**刻意空壳**：`{version, createdAt, topLevel, runtime, node_id, role}`（`packages/cli/src/manifest.ts`）；其唯一作用是 state 根标记 + 节点身份，`resolveStateDir` 靠"哪个目录树里有 `cospi.json`"判根（`packages/cli/src/manifest.ts`） | ⚠️ 空壳是刻意的：往它塞 `packages`/`permissions` 属改规范，须与 `RuntimeContext{home,runtime,node}`（`packages/core/src/runtime.ts`）一起裁定层位 |
| §4.2 | 5 层配置继承（系统→Template→Manifest→Instance→管理员批准的运行时覆盖） | 模型/预算侧已有 **4+1 级**：`显式 --scene/--model-alias > personal scene > purpose scene > default`（`SceneLevel:382` + `resolveSceneName:421-457`），另有 magpie 托管 4 层（`config-local.ts`）| ⚠️ 前提不完整：**已有 4 层解析链 + 无 template default 层**，且"管理员批准的运行时覆盖"不统一（只有 `env_kv` 带过期 + `ResourceResolver.can()` + scene 级 `override.explicit_alias`，后者只服务模型选链）；`resolverKeysFromConfig` 还要求 env 键 ↔ 资源 id **同名同语义**（`packages/core/src/resolver.ts`）⇒ 加层前先决定压在哪一层 |
| §6.2/§6.5 | Registry 要支持 Git/HTTP/Local，不许写死 GitHub | 三形态**已共存**：`packages/cli/src/template.ts` 支持内置短名 / 官方索引 / `https://…git`、`git@…`、`github:o/r[/subdir][#ref]`、`./local-kit`；HTTP 索引（`COSPI_TEMPLATES_URL` 可覆写）；多源 + 默认源指针（`packages/plugin/src/manager.ts` `state/sources.json`） | ⚠️ 缺的是**统一 command/service 面**，不是协议支持 |
| §6.8 | 安装要校验 SHA256 | Skill 面已 fail-closed（`packages/cli/src/skillstore.ts` + 整目录 `dirHash`）；**plugin 面允许无 sha256 全新安装放行**（`packages/plugin/src/manager.ts`） | ⚠️ 差一档：不是"缺校验能力"，是允许 40 位 sha1 与"无摘要 + 警告"两种降级 |
| §2.5/§8.4 | Reporter 描述 / Artifact 存储 / OutputDoc 呈现三者不能混 | 三面分离**是 DESIGN 宪法而非待建**：§2「Artifact 三义」+ §5.2「三面分离（#185）」；实现 `assets.ts`（S3 形 put/get/head/list/delete/sweep + `safeKey` 拒穿越）+ `artifactlink.ts`（引用 = asset key + sha256 + `scope:<id>`，缺省不公开）+ `output.ts`（`OutputDoc` = 一条可寻址文档，`deliver:<ticketId>:<assignmentId>` 幂等） | ❌ 前提在代码里**不成立**：真正的缺口是"没有生产调用方"，见 §2 表 A 段 |
| §5 | Package 目录树（`assets/` `capabilities/` `tests/` `package.lock`） | `TOP_LEVEL_WHITELIST = [hooks, skills, workflows, config, workspaces, plugins, functions, tests, bundles]` = 9 项（`packages/cli/src/manifest.ts`）；`VERSIONED_DIRS = [config, skills, workflows, plugins, functions, tests, bundles]` = 7 项（`packages/core/src/paths.ts`） | ⚠️ `tests/` 已在白名单**内**（`assets/`、`workers/` 仍**外**）；`assets/` 语义是"运行时产出"不是"分发物"（见 §3.3） |
| §7 | Panel 三种导航 EMPLOYEES/RUNTIME/SYSTEM | `packages/webview/ui/src/App.tsx` 是**单条平铺 TabsList（16 条恒显 + `approvals`/`identity` 2 条条件渲染；条数属派生数 ⇒ 别抄，现查该文件的 `<TabsList>`）**，无 sidebar/nav/router；但存在注册式旁路：插件 `api.page` → `PluginHttpRegistry.pages` → `/panel/plugins/pages` + `/v1/plugin/<名>/<路径>`（`packages/plugin/src/index.ts`、`packages/webview/src/index.ts`），且 **pages 不参与 Tab 身份唯一性守卫**（`lsp`/`docs-anchor` 面） | ⚠️ 「页内可以，导航栏不行」：走 plugin-page 通道可不动 TabsList；走导航重构 = 动 2500 行单文件 |
| §12 P4 | "Mastra Workflow Integration"，`packages/plugin/processor` + `core/artifact` 落点 | AGENTS §2：L2 沙箱与固化函数保持**平台中立**，厂商后端一律进 marketplace；`docs/capabilities.md` 已把"workflow 语义在宿主执法，不在编排"记为既定口径 | ❌ 冲突：把 `workflow:"mastra"` 写进主仓包 = 同时撞"主仓零具体来源名"与"L2 去厂商化"两条线 |
| §9.2 | 每个 Package 带 `tests/{scenarios,capability-tests,acceptance}.yaml` | `l3/cases/*.json` 5 个场景 = 真模型重放台架（`tools/l3-replay.mjs`，**注意它不以 `-test.mjs` 结尾 ⇒ 不受 `ci-test-manifest` 管辖**）；`tools/*-test.mjs` 条数属派生数 ⇒ 现查 `node tools/ci-test-manifest.mjs`（它与 `.github/workflows/ci.yml` 双向对账） | ⚠️ 可复用台架；但 4 层（M1-M4）与 5 层（L1-L5）是**不同分族**，别把 `l3/*` 当 L3 层的实现 |

## 2. 先接线、别新建（4 个无调用方的缝）

DESIGN §13「落点审计法」问三问：**谁调（生产调用方，不是测试里自己 `new`）/ 谁测（哪条 `tools/*-test.mjs` 在 CI 跑它）/ 能否删**；"只注入不接线 = 僵尸注入（#148 B 路 → #169 教训）"、"解析得出但没人调**不算**接上"。#192 想加的层，正好压在这 4 个缝上：

| 缝 | 现状 | 缺的那一环 |
| --- | --- | --- |
| `report_artifact` 表 + `putArtifactLink/listArtifactLinks/auditArtifactLinks/purgeArtifactLinks`（`packages/core/src/artifactlink.ts`） | 表有 PK 与形状、4 个纯函数、`tools/artifactlink-test.mjs` 13 条断言 | **全仓唯一调用面 = `packages/core/src/index.ts` 再导出 + 那条测试** ⇒ 产物闭环第 1、3 环断 |
| `Supervisor.launch`（`packages/kernel/src/supervisor.ts`） | 成功/失败/超时三条收口只把 `finalText` + token 计数交给 `engine.finishAssignment` | worker 写的文件留在 `workers/<ticket>/` 或 worktree，**30 天后整目录删**（`packages/core/src/engine.ts`）⇒ "产物自动捕获"从零开始 |
| `ProcessorRegistry.select/dispatch(need: caps[])`（`packages/core/src/processor.ts`） | 能力∩ + 活性 + 预算帽 + 派发后 `exec_health` 回写 | `packages/*/src` 与 `plugins/` **零调用方**；`host.processors.register()` 只在装载期登记（`packages/plugin/src/index.ts`） |
| `ChannelManager.deliver/deliverOutput`（`packages/channel/src/index.ts`） | 幂等 `deliver:<ticketId>:<assignmentId>` 两段键 + `im_notify` 走 `exec_action_ref` | **单目标**；`report_artifact` 主键含 `target` 是为"一产物 N deliver"预留 ⇒ §8.4 的多目标交付没落地 |

## 3. 三处口径冲突（不解决会在 P2/P4 卡住）

### 3.1 概念预算：`+1` 必须并 `1`，且必须先归位四缝

DESIGN §2 只承认 5 个概念（`Event → Trigger → Ticket → Executor → Report(+ledger)`），其余一律算**修饰词**，**禁止再造概念**；`Capability/Artifact/Session` 都已经是"已占用词"。#192 引入 7 个对象，其中 5 个撞上既有真源，**必须并/改名**（§14 表里的「Template Registry」「Employee Test Suite」两条尤其别照抄）：

| #192 新词 | 撞上的既有真源 | 处置建议 |
| --- | --- | --- |
| `Employee Instance` | `person` 表（`packages/core/src/schema.ts`，DEC-33 后 `ticket.consumer` 替代了旧 `ticket.person`）+ `identity` 多对一 + `vfs_node(person_id,…)` | 并掉 `person`，或明写"Instance = Package 在某 state 根的部署，`person` 留给人" |
| `Capability Bundle` | `Capability[]` 词表（`api.requireCapability` / `decideNext(caps, healthy, owner)` / `packages/plugin/src/index.ts`）；`CATEGORY_IDS` 才是"官方分类"词表（`packages/core/src/categories.ts`，头注要求与 `marketplace/categories.json` + `skills/categories.json` 镜像对账，漂移 = FAIL） | 改名 `CapabilitySet` / `SkillKit` / `Toolset` 之一，并先回答它归哪条缝 |
| `Employee Manifest` | `cospi.json` 空壳标记文件 | 新 kind + 新文件名，或明确"扩 `cospi.json` = 改规范" |
| `Employee Resolver`（§11 `router/employee-resolver/`） | `ResourceResolver` = 授权闸（`packages/core/src/grants.ts`）；`resolver.ts` = 引用形态解析（与授权**两职分家**，#186 拆开的） | 换名 + 明确插在 `submit → launch_worker` 派发**之前**，不造第二个派发口 |
| `Template Registry`（§6.6 `RegistryIndex` + §7 `Registry Settings`） | **「注册面」在本仓 = cron/trigger/hook/channel 四类只读聚合**：`/panel/registry`（`webview/src/state.ts` `registryView()`）+ MCP 工具 `registry_query` + `packages/cli/src/openapi.ts` 同口径；`resource_catalog.state` 的注释也写"注册面"（`packages/core/src/schema.ts`） | 换名 `MarketplaceSource` / `AssetChannel` / `AssetFeed`，否则 `/panel/registry` 与 `registry_query` 立刻双读 |
| `Capability Center`（§7 菜单项） | 与 §2.2 `CapabilityResolver` 同命：装配真源在 `resource_catalog` + `resource_grant`，面板已有「资源」tab 与 `agentsView` 只读投影（`webview/src/state.ts` `registryView()`/`agentsView`） | 做成**只读投影**可 0 新概念；做成可编辑面 = 第二个装配真源 ⇒ 必红 |

### 3.2 Workflow 落点 = P4 与仓库宪法正面相撞

三件事叠加 ⇒ P4 不是"填一个适配器"，而是**要不要引入编排层**的产品决策：

1. `workflows/<name>/` 承载 cron + hook + 程序流程，**禁止另立调度概念**（AGENTS §2 / DESIGN §4.2）；
2. `loadResources()` 是**唯一资源扫描口**（skills + mcp + workflow + fn 一次扫完），#192 的 `Workflow Resolver` + `workflow.yaml` + 每 Package 自测文件必须在它之上长；
3. `docs/capabilities.md` 已把"workflow 语义在**宿主**执法，不在编排"记为现状，AGENTS §2 要求厂商后端一律进 marketplace ⇒ `@mastra/core` 编排引擎若入主仓包 = 同撞"主仓零具体来源名"与"去厂商化"。

**取舍**：(a) Workflow 归 `functions/` 抽象 + marketplace 后端（守约束，砍掉 §12-P4 的"主仓 Mastra 集成"）；(b) 建独立编排引擎（= 重写 Kernel + 破 2 条红线，且需 §13 类变更文档）。

### 3.3 分发面 vs 运行时的边界缺口（真 bug 面）

`packages/core/src/grants.ts` 的资源键派生**只认** `/(?:^|\/)(skills|workflows|config)\/(.+)$/`（+ `resources/<id>` 派生形）。新增 `assets/` 或 `capabilities/` 顶层资产目录而不同改这里 ⇒ 该面**拿不到资源键**，`ResourceResolver.can()` 与 `resolverKeysFromConfig` 两条闸都**不参与** [推断：动手前先在真机复现"资产可寻址但授权不参与"，再改代码]。配套三处：

- `TOP_LEVEL_WHITELIST`（`packages/cli/src/manifest.ts`，9 项）：`create` 白名单**写死** ⇒ `tests/`/`bundles/` 已在内，`assets/` 与 `workers/` 不在内 ⇒ #192 §5 的 `assets/` 落不进 `create` 树；
- `isTemplateConfigPath()` + `TEMPLATE_PROTECTED`（`packages/cli/src/template.ts`）：受保护面 5 个名字写死，新分发形态没有"已存在=拒"清单 = 绕过 fail-closed；
- `VERSIONED_DIRS`（`packages/core/src/paths.ts`，7 项）：不在名单 = `AssetVersion` manifest 覆盖不到，回滚面留洞。

## 4. 开工切片（2026-12-22 决定已记录在此）

**已拍板**：① Employee 主键 = **三缝 3/4 混合**；② 工作凭据 + 独立预算桶 = **要开**（连带 3 处改造，见线 C）；③ Workflow = **走 `functions/` 抽象**，主仓不建编排；④ Artifact = **落 `packages/core/src/assets/`**；⑤ 验证 = **扩 l3 台架**，不新起 test 链。

**三缝 3/4 是什么**（唯一真源在此，其它文档引用本段）：**声明面** = 1 份 `employee.yaml`（新 kind，**不是新概念**）+ **运行态** = 只作 `assignment` 的属性（executor 标签 + 权限/预算快照来源，**不独立持租约**）+ **能力引用** = 复用现有 `<type>:<id>` 形制。

**已开单（2026-12-22）**：#193 总纲（三态分离 + 主键 + 撞名术语）· #194 产物闭环接线（= 线 A）· #195 装配面（= 线 C 的 Resolver 部分）· #196 Package 目录与配置层位 · #197 分发面统一 · #198 验证台架（= 线 B）· #199 CLI 与 Panel 落点（= 线 D/E）。**动手前先读对应单，别在本档复制第二份清单。**


### 线 A｜P1 产物闭环（可立即开工）

5 条改动：① `packages/kernel/src/supervisor.ts` 三条收口路径 + `finishAssignment` 入 `report_artifact`，主键 `(assignmentId, artifactRef, target)`（§5.2 三面分离已定形状）；② 复用 `deliver_report` 的 `once_key` 形状，**不**在关联面另建幂等；③ `AssetStore.get/list/delete` 加 HTTP 出口（现在只有 `/panel/history?archive=<id>` 与 `/panel/report`，`archive` 只在本地面；`/v1/admin/ignored-files/download` 服务的是 runtime 目录被 git-ignore 的文件，不是 AssetStore key）；④ `ArtifactLink.scope` 缺省不公开 + `purgeArtifactLinks` 与 `AssetStore.sweep` 同生命周期；⑤ `PathGuard`/`assertLogicalPath` 加 `assets/` 段。
新增链**必须登记进 `.github/workflows/ci.yml` 的 `run:`**，否则 `tools/ci-test-manifest.mjs` 判红。

### 线 B｜l3 台架扩成"带执行面的验证台架"

现状 3 缺：`rounds[].report` 手写注入且**全程 `assignment: null`**（不启动执行体，`supervisor.launch` 不在这条链上）；`corpus` 每例 2 个文件（`l3/cases/*.json` 实测）；只有 `.json` 没有 `.yaml`。
扩法：加 `assignment/executor/bundle` 三字段 + `expectedArtifacts` 摘要对账 + 离线 `script` 模式（CI 必跑）/ `real-model` 模式（默认跳过、非 0 退出、`L3_STRICT=1` 才判分）；`l3-replay.mjs` 改名 `-test.mjs` 或改登记形状，让它回到双向守卫里。

### 线 C｜身份、凭据与预算（依赖 A 的产物面先落地）

1. **`person.role` 分支**：现默认 `"user"` ⇒ 加 `employee` 值；`identity` 主键 `(provider, external_id)` + `person_id` 可空 + `claimCode` 一次性认领码 ⇒ 数字员工若要认领/解绑，**复用**这三件，不新造第二套身份映射。
**2026-12-23 已定 = 本条整段成立**：员工就是 person ⇒ 复用 `person.role` + `identity` 三件；绑定形态待定（一人一票 vs 每 workspace 各一票）。
2. **预算桶不挂在 person 上**：`usage_ledger` 主键 = `id INTEGER PRIMARY KEY AUTOINCREMENT`（`packages/core/src/db.ts`），`user`/`scene`/`assignment`/`turn_ref` 都是**列**，`(user, ts)` 与 `(scene, ts)` 只是索引 ⇒ "加 employee 列"不触主键也不触索引；聚合两条 = `dayCostByBasis(user)` + `sceneDayCost(scene)`（`packages/core/src/engine.ts`）；`loadPrincipals` 的主键分隔符刚在 `7977491` 由裸 NUL 改成 `\\u0000` 转义 ⇒ "给 employee 独立预算桶" **不是加字段**。**2026-12-23 已定 = 开桶** ⇒ 走 `usage_ledger` 加 `employee` **列**（不进主键，动主键 = #140 写放大）+ `scene.budget.scope` 加 `employee` / `employee:<id>` 两形态。**每 employee 一个 scene 仍不可取**：`sceneName = kind|purpose|category[:name]`，但 `sceneOf` 是纯 own-property 查表（`packages/core/src/routes.ts`）——**不吃 `t:`/`c:` 前缀**（这两个前缀在 `packages/*/src` 0 命中，别再抄）；4 级链在 `resolveSceneName`（`packages/core/src/routes.ts`）⇒ 往 scene 名单塞身份仍会把"路由"与"身份"焊成一根，但阻止手段不是"绕前缀解析"。
3. **凭据面（2026-12-23 已定 = 每员工自己的一张票）**：`Principal` **没有 `kind` 字段**、`identity` **没有 `kind` 列** ⇒ "复用 `agent` 槽"在本仓指不到真物；真身份闸 = `makeAuthGate` + `SCOPE_RANK`/`workerAllowed()`/`rankOfPath()`（`packages/modelgw/src/auth.ts`）+ `sceneBudgetOf` 的 `principalByUser` 回退（`packages/core/src/routes.ts`）；那 4 个函数名（`resolvePrincipal`/`matchForMessage`/`matchForContext`/`workerPrincipal`）**0 命中** = 抄自 magpie；员工占 `person` 槽 ⇒ **4 处人维隔离一处都不扩**（`session_meta`/`session_event` 的派遣级键、`workspaces/<person>/<rel>` + `_shared/` 工作区面 + `workspace_pending`、`vfs_node(person_id,…)`/`wiki_acl(person 维度)` 检索隔离 ⇒ 会话面按**派遣**不按 person，别把它算进"人维隔离"）。**落点详见 `docs/employee-system.md` §4/§12，本档不重抄。**
4. **4 类扫描面**（`loadResources` 返回 `skills/workflows/mcp/fns`）+ resolver 引用形态 = `RefKind` 4 类（`content|secret|endpoint|provider`）× 2 层（`ledger|stream`），登记表 = `ResolverRegistry` + `defaultResolvers()` 4 个 handle ⇒ **MCP 服务不在 4 类扫描面里**（它走 magpie 客户端 + daemon `POST /v1/mcp` 单一工具面），也**不存在"4 档授权"**（档 = `env_tier` 3 档，由 `kind:name[:@version]` 派生）⇒ `CapabilitySetRef.kind` 若要照 kind 词表抄，只有 `skill|mcp|processor` 可选，**别把 `plugin`/`workflow` 当成缺省项**。新增 kind 或授权档 = **3 处必须同步**（resolver 登记面 `defaultResolvers()` + `ResourceResolver.idForPath` 的路径→资源 id 派生 + `tools/resolver-test.mjs`/`tools/grant-audit.mjs` 两条链 + DESIGN §4.2 登记面 ⇒ **链名先反查 `ci.yml`**，`grant-audit-test.mjs` 这个写法 0 命中）。§4 举例里的 `mcp:github` 与 `sha256:<40hex>` 因此各撞一条线（引用形态不许同时承担身份与路由；40 hex = SHA-1；**"命名空间不明 ⇒ 拒"已经实现了**（`resolver.ts` 的 `refParts` 只认 `sha256:`+64hex，裸 40hex 归 `gitsha1:` 且 `resolve()` 拒并点名），别再写"先补这个分支"。

### 线 D｜分发与"再应用"

已有：`packages/cli/src/template.ts` 三形态（内置短名 / 官方 `templates.json` 索引 / 任意 git 仓·子目录·本地目录）+ 4 道 fail-closed 硬闸（敏感文件、内联明文密钥、路径穿越与 symlink、只许叠加白名单面）；`state/sources.json` 多源并存 + `COSPI_TEMPLATES_URL` 可覆写 ⇒ §6.2「GitHub 只是 Git Registry 一种来源」**大体已满足**；`state/market.json` 单 URL 自动迁成 `custom` 源 = 多源雏形 + 默认源指针。
缺口 4 类：① 缺统一 `cospi registry|template` 命令面；② `packages/core/src/grants.ts` 资源键派生 + `isTemplateConfigPath`/`TEMPLATE_PROTECTED` + `TOP_LEVEL_WHITELIST` + `VERSIONED_DIRS` 四处白名单互不重合，**新顶层目录进不来**（进来也不进授权闸）；③ `packages/cli/src/template.ts` 把「对已有仓库追加应用（`cospi template apply`）」列为**非目标（后置）** ⇒ 想"重复用"要先重开它，落点应插在 `Engine.submit → launch_worker` 之前；④ 离线前提**大体满足**，但 3 个 GitHub 端点常量 + `sources.json` 读失败**静默降级**（与 `skillstore` 的 fail-closed 不一致）= 真缺口。

### 线 E｜Panel

`PluginHttpRegistry.pages`/`registerPage` 注册通道（`packages/plugin/src/index.ts` → `packages/cli/src/main.ts` `pluginPages` → `packages/webview/src/index.ts` `/panel/plugins/pages` 清单 + `/v1/plugin/<名>/<路径>` HTML 面 ⇒ 面板**没有** `TabId`/`TabDef`/`/tab/...` 动态导航这一层）。**推荐 pages 通道**：加顶层导航 = 同时撞"别叠第 20 个 tab"（`docs/employee-system.md` §5 第 5 条同一条口径）与 §2 四次合并第 3 条。

## 5. 还空着的格子（2026-12-23 更新）

**已定（2026-12-23 口径修正）**：会话档主键现状 = `session_meta(assignment)` / `session_event(assignment, seq)`，**没有 `(person, session)` 形状** ⇒ "不扩段"改成"不新增 person 维" · `workspaces/` **按 person 分**（`<person>/<rel>` + `_shared/`），不是扁平面 · `sessionEventLog` 在本仓 **0 命中** ⇒ 不是"待并入 AssetStore 的现存件"，要做得先决定建不建。
**已定（同上修正）**：会话档 = `session_meta(assignment)` / `session_event(assignment, seq)` 两层，**本仓没有 `(person, session)` 形状** ⇒ 议题是"要不要新增 person 维"而不是"不扩段"· 工作区面 = `workspaces/<person>/<rel>` + `_shared/`（**不是扁平面**）· `sessionEventLog` 在 `packages/*/src` **0 命中** ⇒ 不是"待并入 AssetStore 的现存件"；会话档**不进 `resource_catalog`/`resource_grant`** ⇒ `defaultResolvers()` 登记面不扩 · 员工占 `person` 槽 ⇒ 4 处人维隔离一处不扩。


**仍空**：

1. 配置层位：讨论稿 §4.2 的 5 层压到现有**解析链**的哪一层——现状是 4 级模型/预算链（`显式 --scene/--model-alias > personal scene > purpose scene > default`，`packages/core/src/routes.ts`）+ magpie 托管 4 层（`config-local.ts`）；缺的是 **Template default 层**与统一的**运行时覆盖层**（现只有 `env_kv` 带过期 + `ResourceResolver.can()` + 只服务模型选链的 `override.explicit_alias`）。
3. `tests/` 进不进 `TOP_LEVEL_WHITELIST`；不进则每 Package 自测文件只能寄生在 `config/` 或 `workspaces/` 之下。
4. Employee Package 允许内嵌第三方依赖 ⇒ 精确锁版 + `--frozen-lockfile` 这条线被拖进发布面（`package-lock.json` 已在 `create-test.mjs` 的断言清单里）。

## 6. 口径纪律提醒（写文档/写测试时再读一遍）

- `N files scanned` 是 `packages/core/src` **扫面数**，不是"已验证主链数"，也不是 CI 子集。
- 链名 / 主链 id / 文件数 / 拓扑序都是**派生数**：链清单真源 = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs`（双向对账，注释或 step 名里出现链名不算登记）；拓扑序真源 = `tools/publish-order.mjs`。文档里抄这些数 = 造 0 命中假引用。
- 会话三名 / `Artifact` 三义 / 破坏性四档里的 ``artifact` 档`：引用文档**必须**写「``artifact` 档`」或「Artifact（产物）」之一，不留双读。
- 「L1–L5 验证层」≠ 讨论稿 §7 的 L0/L1/L2 执行体环境；两套 L 字母共用，写"L3"必须限定是哪一层。
- 关键词表（撞名 = 语义事故）：`ResolverRegistry`/`defaultResolvers()`（旧稿写的 `RESOLVER_KEYS` 在本仓 0 命中）、`CATEGORY_IDS`、`Permission[]`、`Capability[]`、`TOP_LEVEL_WHITELIST`、`TEMPLATE_PROTECTED`、`DENY_PATHS`（真源 `packages/core/src/selfdev.ts`）。
