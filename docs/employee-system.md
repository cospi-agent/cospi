# 数字员工系统（Employee System）设计 · Draft 2

> 承接 GitHub Discussion #192（Draft 1.0 讨论稿）+ 已关闭设计单 #180/#182/#183/#184/#185/#186/#187/#188 + 现仓代码现状。
> 本文件只写「**改成什么样**」；逐条取证表在 `docs/discuss-192-employee-fit.md`（唯一真源，本文件不复制其清单）。
> 口径：`[事实]` = 可指代码/文档行号核对；`[推断]` = 由事实推出、动手前须复核。**未跑任何测试或构建。**

## 0. 先纠正两个措辞（不影响下面结论，但别照抄旧稿）

1. **magpie = 模型提供方侧**，不是编排层：AGENTS §2 原文是「MCP 接入推荐走 magpie」+ DESIGN §4.2「`@cospi/magpie-plugin` 是 magpie 侧 agent 适配；cospi 管『谁能用与怎么执行』」。
2. **「主仓禁厂商专属后端」的原文约束 = L2 沙箱与固化函数（`functions/`、`cospi fn/runner`）保持平台中立，厂商后端一律进 marketplace**（AGENTS §2 + DESIGN §7）。⇒ 它约束的是 L2 后端 provider，**不是**"禁止任何厂商库"：`@mastra/core` 已经在 `packages/router` 依赖里（`Agent` + `createTool`）。
3. 因此 Workflow 的真实约束是三条：**DESIGN §4.2 `workflows/<name>/` 承载 + 禁止另立调度概念**、**§2 四次合并第 3 条（`loadResources` 单一资源扫描）**、**§13 落点审计法（谁调 / 谁测 / 能否删）**。

## 1. 定位与三态分离

Cospi = **数字员工底座 + 管理面**：在 `cospi-agent/templates` 的 `cospi-init` 种子模板之上**往上叠**「装配 / 验证 / 分发 / 计量」，Runtime 内核不动，只加薄适配层与数据层。

| 态 | 是什么 | 落点 | 为什么不混 |
| --- | --- | --- | --- |
| **Manifest 态**（声明） | 仓库里人改的源文件 | `cospi.json` 新增 4 段：`employee` / `bundles` / `defaults` / `testProfile`（**键序不变**，`resolveStateDir` 仍靠"有没有 `cospi.json`"判 state 根） | `cospi.json` 的空壳是刻意的（`packages/cli/src/manifest.ts`） |
| **Package 态**（分发） | 自包含、可哈希、可重放的交付物 | `cospi employee export` 造 ⇒ 渠道里传 ⇒ `import` 装 | 装完要与手工拼装长得一样 |
| **Instance 态**（运行） | 某员工在某 workspace 的部署记录 | 2 张新表：`employee`（身份/预算/默认配置）+ `instance`（某 workspace 的部署 + 权限请求 + 版本绑定） | 运行态没有"每员工常驻进程" |

**关键裁定 1（身份）**：数字员工**不是 `person`**（`person` = 人类委托人，DEC-33 后 `ticket.consumer` 替代了旧 `ticket.person` + `identity` 多对一 + `vfs_node(person_id,…)` 记忆隔离），也**不是 `Principal`**（认证票据层：`Principal{user, hardCny?, softCny?, legacy?, assignment?, scope:"panel"|"chat"|"admin"|"worker"}`）。⇒ 新建 `employee` 表 + 可选 `principal_id` 绑定，**不往 隔离面 = `wiki_acl`(repo,path,acl) + `session_meta` 单列 `assignment` 主键(`packages/core/src/stores.ts`,无 person 段)里塞 `employee:<id>` 前缀**（4 处 = `workspaces/<person>/<rel>` + `_shared/` 共享面【存在，`packages/core/src/workspace.ts` ⇒ **`workspaces/` 不是扁平共享面**】 / `workspace_pending` 表【存在】 / `vfs_node(person_id,…)` FTS5【存在】 / `wiki_acl(repo,path,acl,source)`【存在】）。另：会话面不在其列——`session_meta` 主键 = 单列 `assignment`（`packages/core/src/stores.ts`），**没有 person 段**，`session_event` 主键 = `(assignment, seq)`。

**关键裁定 2（运行形态）**：Instance = `assignment` 的两个属性（`employee_id` + `instance_id`），**不是第四个主键**。理由：本仓 4 个执行形态全按 `assignment` 收口（`exec_leases` 主键 `id` + `ticket_id`/`executor` 列 + `(ticket_id,status)` 索引、`exec_action_ref` 主键 `action_ref` + UNIQUE `(once_key, action_type)`、`session_meta` 主键 `assignment`、`session_event` 主键 `(assignment, seq)`；`sessionEventLog`/`SessionEventLogOptions`/`rel_path` 在 `packages/*/src` **0 命中** ⇒ 别再当"第四个键"引用）。且 §2 已把"常驻/独立执行体"合并进 `Executor` 一词。**`identity` 表没有 `kind` 列（主键 `(provider, external_id)` + 可空 `person_id`，`packages/core/src/db.ts`），`Principal` 也没有 `kind` 字段（`{user, hardCny?, softCny?, legacy?, assignment?, scope}`，`packages/core/src/principal.ts`）⇒ 原文"复用 `identity` 的 `kind:"agent"` 槽"与"4 个读取口 `resolvePrincipal`/`matchForMessage`/`matchForContext`/`workerPrincipal`"在本仓 0 命中（那是 magpie 的形状）：要落"每员工一票"得先在 `makeAuthGate`/`workerAllowed`/`SCOPE_RANK`/`rankOfPath`（`packages/modelgw/src/auth.ts`）与 `sceneBudgetOf` 的 `principalByUser` 回退（`packages/core/src/routes.ts`）里重选落点。**

## 2. 数据面（三件已存在的 + 4 个真缺口）

**已有、必须复用（不是"新建 AssetStore"）**：

- `AssetStore`：S3 形接口，`put/get/head/list/delete/sweep`，`safeKey` 拒穿越/绝对/反斜杠，保留策略 30/90 天 + `expires_ts` 优先，`archive/` 冷存后 `get` 仍可取（`packages/core/src/assets.ts`）。生产写入方 4 处（不是 3 处）：GC 归档 patch（`packages/cli/src/main.ts` 建 `LocalAssetStore` + `sweep()`，`:346` `putFile` 写 `gc/<票号>.archive`）、`cospi assets ls|put|get|rm|sweep`（`packages/cli/src/main.ts`，**手动 CLI**）、`engine.archiveDecisionLog`/`readDecisionArchive`（`packages/core/src/engine.ts`）、`inbox.archiveRotation`/`readArchive`（`inbox.ts`）⇒ **worker 产物不在任何一处的写入面里**，这才是缺口 1 的真身。
- `report_artifact` 表：主键 `(assignment_id, artifact_ref, target)`，列 `kind/sha256/scope`，**缺省不公开**；4 个纯函数（`putArtifactLink/listArtifactLinks/auditArtifactLinks/purgeArtifactLinks`，`artifactlink.ts`）——**全仓唯一调用面 = `packages/core/src/index.ts` 再导出 + `tools/artifactlink-test.mjs`** ⇒ 按 §13 落点审计法属"答不出谁调"，**PR-1 的活是接线不是新建**。
- `session_meta`（主键 `assignment`，写带 `generation` 不符即拒）+ `session_event`（主键 `(assignment, seq)`，读带 `LIMIT 100`）= `SqliteSessionStore` 两表（`packages/core/src/stores.ts`）。⚠ 旧稿写的 `sessionEventLog` 三函数（`note/flush/backupTo`）与 `SessionEventLogOptions.dir?` 在 `packages/*/src` **0 命中** ⇒ 不是"待并入 AssetStore 的现存缝"，是**根本不存在的件**；写"第 5 格"之前先决定要不要新建。
- 单扫描口 `loadResources()` 扫 **4 类**（返回 `skills/workflows/mcp/fns` + `all`，`packages/core/src/catalog.ts`）+ 装配真源 `resource_catalog(id, type, path, title, description, version, …)`（**没有 `ref` 列**；`state`/`card` 由 `packages/core/src/db.ts` 加法迁移补上）/ `resource_grant(subject, resource_id, level)`。`type` 列**无 CHECK 白名单**且实际值已含 `pi_ext`（`packages/cli/src/main.ts` 的 `syncCatalog(..., ["skill","workflow","mcp","pi_ext"])`）与 `processor`（`processor.ts` 按 `type="processor"` 计数）⇒ "4 类"= **扫描目录形态**，不是 `type` 词表；写"4 类注册形态"必须限定是哪一层。

**4 个真缺口（PR-1 必须逐个答"谁调 / 谁测 / 能否删"）**：

**#202 收口（2026-12-23，worker 形制）**：缺口 1/2/4 已有生产者——`supervisor.launch` 三条收口路径（done / agentError / catch）改走同一采集入口 `Engine.collectWorkProducts`（采集 ⇒ putFile ⇒ putArtifactLink；scope 缺省 = 不公开 ⇒ 默认 deny 有依据；读取复用 `auditArtifactLinks` 单判定，不写第二套鉴权）；装配位点（`openEngine`/`EngineOpts.assets`）缺省注入 `LocalAssetStore`；采集同时处理 worktree（`git status --porcelain --untracked-files=all` 改动集，新目录逐文件展开）与 `workers/<工单>/`（顶层文件枚举）两种落点，且不顺手 commit/清空（失败路径留脏供续跑的注释约束保留）。缺口 3（OutputDoc 无 artifact 引用位）**#282 已收口**：`OutputDocSchema` 加 doc 级 `refs`（`OutputRefSchema`，字段名与 `ArtifactLink` 同形，不进 Block 判别联合；`scope` 缺省 = 不公开 ⇒ 判定仍只在 `auditArtifactLinks` 一处，不写第二套鉴权）。⇒ 本清单四格 = **建单时取证快照**，现状以代码主链 + `tools/l3-employee-test.mjs` worker 形制用例为准。

1. worker 产出 → AssetStore 的**自动捕获**：`packages/kernel/src/supervisor.ts` 三条收口路径只把 `finalText` + token 计数交给 `finishAssignment`；worker 写的文件留在 `workers/<ticket>/` 或 worktree；`gcWorkerSessions`（`packages/core/src/engine.ts`）30 天只删 `workers/<id>/session` 子目录，注释明写"产物目录保留" ⇒ **真缺口是"产物没有生产写入口"，不是"30 天后会被删"**。`maxArtifactBytes` 是**固化函数代码体积上限**，不是产物面（`functions.ts`）。
2. `putArtifactLink` 无生产写入口 ⇒ 关联面写了没人写。
3. **`OutputDoc` 没有 artifact 引用位**（**#282 已收口**）：`OutputDocSchema`（`packages/core/src/output.ts`）原有 version/format/docId/sessionKey/blocks/final/error/context，#282 另加 doc 级 `refs`（**不进 Block 判别联合** ⇒ 不波及所有 format 的 `superRefine` 与全部渠道渲染器）⇒ #180 里的 `artifact_ref` / `artifactRef` 自此在现仓**有落点**；反查面（#289）同样走 `auditArtifactLinks`，不在 `output.ts` 写第二套。
4. 采集/读取**没有生产者**：全仓无一处按 assignment 采集工作区改动的代码（`l3-replay.mjs` 那个 `assignment: null` 是写台账行，不是采集），采集要同时处理 worktree（`git status --porcelain` 取仓内相对路径）与 `workers/<工单>/` 两种落点 —— 且**失败路径故意留脏供续跑**（`packages/kernel/src/supervisor.ts` 上方注释原文），采集不得顺手 commit 或清空。另：无 HTTP 产物读口（面板是在 `webview/src/state.ts` **服务端直连** `new LocalAssetStore(...).list("gc/")/.get()`，不经 HTTP ⇒ 加 HTTP 读口 = 新开一扇带鉴权的数据口，不是"把本地面搬到 HTTP"；`/v1/admin/ignored-files/download`（`packages/cli/src/routes.ts`）服务的是 runtime 目录被 git-ignore 的文件，**不是 AssetStore key**）+ 投递是**单目标**（`deliver/deliverOutput` 幂等 `deliver:<ticketId>:<assignmentId>`(单目标幂等串,**形状不动**)、每票 1 个 `trigger_msg.channel`（DEC-34 反查,旧 `ticket.channel` 已退场）；`report_artifact.target` 主键是为「一产物 N deliver」**预留**）。

## 3. 四缝归位（AGENTS §2 硬门 + DESIGN §13 判据）

| 缝 | 落点 | 依据 |
| --- | --- | --- |
| `Tool` | `CapabilitySet = {id, kind: skill\|mcp\|processor, ref, description, requiresHost?, minCore?}` | 现成 `Capability{id, description?, run}` 只到 **Tool 缝**；`kind` 前缀是为复用 3 类 id，**不是新造 kind** |
| `Storage` | `AssetStore`（内容面）+ `AssetLink`（关联面）扩到 `assets/` 域 | §5.2 三面分离：**内容 ≠ 投递动作 ≠ 投递方式** |
| `EventSource` | 无新增 | 四次合并第 1 条：cron 全局单调度器 |
| `Executor` | `instance` 只作 `assignment` 属性 | 保住 `exec_leases` 单写者与租约 |

**装配面**：

- 复用 3 类引用 id：`skill:<name>`、`mcp:<server>.<tool>`（点号分词，**与 `mcp:` 引用前缀互斥**）、`processor:<id>`（复用 `processor:` 前缀）。
- **4 类真源 = 已定案**（#188 落点审计 + #186 引用形态统一面）：`loadResources` 扫 4 类 = `skills/workflows/mcp/fns`；**MCP 服务不算"注册形态"**（它走 magpie 客户端 + daemon `POST /v1/mcp` 单一工具面，#151 后无第二面 ⇒ **也不在这里维护"清单"这种对象**，新面要登记的是 DESIGN §4.2 那张表）；resolver 引用形态 = `RefKind` 4 类（`content|secret|endpoint|provider`）× `RefLayer` 2 层（`ledger|stream`），缺省登记 4 个 handle（`env:`/`cospienv://`/`sha256:`/`gitsha1:`，`packages/core/src/resolver.ts` 的 `defaultResolvers()`）；`resolverRefPath` 只回 `refParts().key`⇒ `CapabilitySetRef.kind` 照词表抄只能取 `skill|mcp|processor`，`processor:` 前缀只登记 grants 键 + 活性键，**无跨机引用语法**（`git:/digest:` 是 provider kind 不是已解析语法）。
- **登记策略（PR-2 决策）**：`employee.bundles / testProfile` 解析出的引用集 ⇒ **默认登记进 `resource_catalog`**（"引用即登记"，与 4 类形态一致）；新增键形 `capabilitySet:<id>` **没有 `RESOLVER_KEYS` 这张表可落**（全仓 0 命中：`rg -g '*.ts' -g '*.mjs' -g '*.md' 'RESOLVER_KEYS'` 只命中文档与 CHANGELOG）。真物是两条分职的缝：① `resolverKeysFromConfig`（`packages/core/src/resolver.ts`）把引用串映射成 `resolver:<handle>` 权限键；② `ResourceResolver.idForPath`（`packages/core/src/grants.ts`）把**物理路径**归位成资源 id（只认 `resources/<id>[.md]` 与 `(skills|workflows|config)/` 两类路径形）。写"新键形"之前必须先决定它进 ① 还是 ②，两缝都写 = 重开 #158 的 id/路由双用。
- **双闸模型不动**：`ResourceResolver.can()` 与 `resolverKeysFromConfig` 两条闸**并行且都要参与**；`principals` 查询**按 `assignmentId` 过滤**。**凭据已定 = 每员工自己的一张票**（不是"复用提问者票据 + 标记"）⇒ 三处连带改造：① `Principal` **没有 `kind` 字段**（`{user, hardCny?, softCny?, legacy?, assignment?, scope}`，`packages/core/src/principal.ts`）⇒ 要加"员工档"要么扩 `scope` 值域、要么给 `identity` 补 `kind` 列；改动落点在 `packages/modelgw/src/auth.ts` 的 `SCOPE_RANK`/`workerAllowed()`/`rankOfPath()`（worker 白名单 = 精确 3 条：`/v1/chat/completions`、`/v1/models`、`/v1/exec/*` 前缀）+ `sceneBudgetOf` 的 `principalByUser` 回退（`packages/core/src/routes.ts`）② `session` 键段数（见 §12-1）③ `event.source` 取值域要不要加值，还是写显式契约"这些取值指发起人的渠道、不是授权命名空间"。

**Workflow 落点（2026-12-23 已定 = (a) 走 `functions/` 抽象）**：`workflows/` 保持**声明性资产 + 测试 fixture 面**；主仓**不新建 `processor:"workflow"` 执行适配器**、**不引入 `@mastra/core` workflow 层**（全仓 `createWorkflow` 零命中，现只用 Agent 面）。新增能力一律写成 `FunctionDef{name, description, run(input, ctx): Promise<FunctionResult>}`（`packages/core/src/functions.ts` 的 `validateFunctionDef` 形状），执行时派发给 `ProcessorRegistry.dispatch()`；**函数式后端一律进 marketplace**（AGENTS §2 + DESIGN §7：L2 与固化函数保持平台中立）。

两个前置缺口（选 (a) 也要先解，否则 §13 判红）：① `ProcessorRegistry.dispatch()` 在 `packages/*/src` + `plugins/` **零生产调用方**（只有 `packages/plugin/src/index.ts` 的 `processors.register` 装载面 + `tools/panel-agents-test.mjs`、`tools/processor-lifecycle-test.mjs` 自测）；② `cospi fn` 只加载/校验 `fn.json`、不派发，`cospi trigger test` 只 dry-run 分类 ⇒ **PR-5 必须至少落 1 个真调用方**，不能让新 kind 只有测试调用方。

## 4. 配置面（五层链 + 三语义）

`system defaults → template/employee defaults（**不分层**：两处共用同一个单数文件名 `defaults.json`，层级 2 与 3 内容重合 ⇒ 讨论稿 §4.2 的"Employee Template 默认值"落回层级 2）→ instance config → 运行期覆盖`

- **defaults 不分层**：唯一真源仍是 `packages/cli/templates/<kit>/defaults.json`（**单数 `defaults.json`**；形状门 = `isTemplateConfigPath`（`packages/core/src/secrets.ts`，**本仓没有 `scanTemplateConfig` 这个函数**）+ `packages/cli/src/template.ts` 的 overlay 白名单门，只递归 `config/`）；员工侧要写默认值 ⇒ 写进 `employee/<id>/defaults.json`，**同形同层**，不新增第 3 层解析器（写进 `cospi.json.defaults` 也行，但要先重裁 `isTemplateConfigPath` 形状门 + `TEMPLATE_PROTECTED`（`packages/cli/src/template.ts` 五个名字））。
- 每字段三种语义：**`inherit` / 引用 / 值 = 整段替换**（现 4 级链 `显式 --scene/--model-alias > personal scene > purpose scene > default` 已是 `resolveSceneName()` 的单点形状，直接扩形状）。
- **4 处同步**（不是"三处"）：`resolverKeysFromConfig`（派生 `resolver:<handle>` 权限键）+ `resolverRefPath`（反查身份段）+ 双测试 `tools/resolver-test.mjs`/`tools/grant-audit.mjs`（后者不是"4 档授权"，档 = `env_tier` 3 档）+ DESIGN §4.2 登记面 ⇒ 引用形状数不漂移（现 4 类 `RefKind`，不是"4 形态"）。
预算桶 = 复用 user 槽（`principals.json` 一条 + 铸票，`principalByUser` 回退），**不是**新 subject 维度；要"绕预算帽"必须 `model` 与 `budget` 两字段都写（budget 缺省 `inherit` = 回落 scene 桶 ⇒ 只写 alias 绕不过）。

- **每员工一张凭据（已定）**：本仓**没有** magpie 那套"逐段回退"：`identity` 主键 = `(provider, external_id)` + 可空 `person_id`（**无 `kind` 列**，`packages/core/src/db.ts`）；`Principal` 无 `kind`（`packages/core/src/principal.ts`）。真读取口 = `makeAuthGate`（`packages/modelgw/src/auth.ts`：`present()` 取 Bearer/cookie → `eqSafe` 常数时间比对 → 查 `principals()`/`workerTokens()`）+ `SCOPE_RANK{worker:0,panel:1,chat:2,admin:3}` + `workerAllowed()`（只放 `/v1/chat/completions`、`/v1/models`、`/v1/exec/*`）+ `rankOfPath()`（`/panel*`→1、`ADMIN_ONLY`→3、其余→2）+ 挂载面 `principalOf`/`setPrincipal`（WeakMap，`packages/plugin/src/index.ts` 再导出）。⇒ "每员工一票"要动的是 `scope` 值域或 `identity.kind` 新列 + 上面这 5 处，**不是**改 4 个本仓不存在的函数名。**绑定形态待定**：一人一票（1 个 `person_id` + `scope:'user'`，简单但是**跨 workspace 共享桶 + 跨会话共享**）vs 每 workspace 各一票（`scope:'conversation'` + 完整 4 段键 ⇒ 桶天然不共享）。
- **独立预算桶已开 + 4 形态全要**：`usage_ledger` 加 `employee` 列（主键本就是 `id AUTOINCREMENT` ⇒ 不涉及"动主键"；`(user,ts)`/`(scene,ts)` 两个索引在 `packages/core/src/db.ts`）+ `SceneBudgetConfig` **新增 `scope?` 字段**（现只有 `{hard_cny, soft_cny?}` ⇒ 这是新建语义层：`parseRoutes` 形状门 + `sceneBudgetOf` 读取 + `packages/modelgw/src/chat.ts` 429/并发闸三处同改）；`sceneBudgetOf` 的 `principal` 回退按 `user` 名查 `principalByUser` ⇒ 员工若要独立桶，"按什么串查预算"就是这次要定的形状 ⇒ 加 employee 维要么扩 4 级链、要么并进 `ResourceResolver.can()`，**两条都要配测试**（429 拒单 + `budget.soft` 每日一条，dedup key 含 `day+level` ⇒ 单例测试会互相干扰）。
- 引用串三套并存，**必须限定词**：`digest` 面（`sha256:<64hex>` = 内容摘要命名空间；**40 hex 只能裸写**，裸写落 `gitsha1:` 且 `resolve()` 直接拒并点名"要写哪种命名空间"；`sha256:` 后面跟 40 hex = `refParts` 返回 `null` ⇒ 按**普通文本**处理，不进引用面/不进脱敏面/不派生 grants 键）· 资源 id 形 `mcp:<server>.<tool>`（点号分词）· 权限键（`skill:<id>` 无版本 @ 语法；`skill:<id>:<version>` 只作 `env_tier` 的 **provider 键段**，`resolverRefPath` 会同时把 `skill:<id>` 与 `skill:<id>:<version>` 解析成 `kind:"skill"` 的 `name` ⇒ 不是"4 形态任意之一"）。

## 5. 分发面（4 类渠道 + 3 档摘要校验）

- 渠道类型：`builtin`（随 @cospi/cli 零网络）/ `git`（整库 + 可选分支或路径前缀）/ `http`（静态 JSON index + 直链）/ `local`（本地或挂载目录）。**这 4 类 + 4 道 fail-closed 硬闸已在 `packages/cli/src/template.ts`**（内置短名 / 官方模板仓 HTTP 索引 / 任意 git 仓·子目录·本地目录 ⇒ `kind` 4 类 = builtin/registry(http)/git/local）；硬闸 = ① 敏感文件 ② 内联明文密钥 ③ 越权（禁 `..`、禁 symlink、禁覆盖底座保护文件、只许叠加白名单面 ⇒ **白名单门在这一道**）④ 初始提交一致性（叠加先于 git 初始 commit 落盘）。
- 企业内网一字节官方源不访问 = **已大体成立**：`COSPI_TEMPLATES_URL` 可覆写 + 多源 `state/sources.json` + 默认源指针 + 逐源探活（`packages/plugin/src/manager.ts`/`592-616`）。**真缺口只有 3 条**：① 3 个 GitHub 默认常量；② `COSPI_REPO` 语义是"主仓 checkout 直读链"，**复用会撞 `marketresolve.ts` 的「主仓直读 vs 主链」二分** ⇒ 内网 Git 源另开一条独立键（或按 #186 语法 `git:<repo>@<ref>` 作 config 值语法）；③ `sources.json` 读失败**静默降级**（`marketUrl()` 回落首个 enabled 源）与 skillstore 的 **fail-closed 并存两种纪律** ⇒ 统一成 fail-closed 才是真活。
- index 形制（每渠道一份，**不进运行时路径解析**）：`{apiVersion, kind, packages:[{id, kind, version, sha256, core:{min,max}, requires?}]}` —— `templates.json` 索引 + `chain.json` 兼容链 + `skills.lock.json` 逐文件哈希**已证明三者分工有效**，别合并。
- **目录形状（2026-12-23 已定 = 文件夹形式）**：Employee 声明与能力捆装落 `employee/<id>/` + `bundles/<name>/`，**template 模板包里同样放这两个文件夹**，资源清单走文件夹根的 `category.json` ⇒ **`kind` 词表不扩**（`kind` = 渠道内 package 类型；**`AssetKind` 这个类型 0 命中**，`resource_catalog.type` 也**没有 CHECK 白名单**——实际值已含 `pi_ext`（`packages/cli/src/main.ts`）与 `processor`（`processor.ts`）⇒ 它不是"4 类词表"；`RESOLVER_KEYS` 同样不存在，真名 = `ResolverRegistry` + `defaultResolvers()`）。要同步的 3 处 = ① `template.ts` 4 道 fail-closed 硬闸 ② `TOP_LEVEL_WHITELIST`（**现 6 项 + `EXTRA_OVERLAY_DIRS=["pi-extensions"]`**，真源 `packages/cli/src/manifest.ts`，不在 `grants.ts`；校验点 = `packages/cli/src/template.ts` 的 `!includes(d) && !EXTRA_OVERLAY_DIRS.includes(d) ⇒ problem`）⇒ 加 `employee/`+`bundles/`+`tests/` 是 **6→9**；③ resolver 引用面（`defaultResolvers()` 4 个 handle；`employee:`/`bundle:` 若要引用语法 = 新增 provider 登记 + 同步 `tools/resolver-test.mjs`，且 `assets/` 现在既不在 `defaultResolvers()` 也不在 `idForPath` 的两类路径形里 ⇒ **两缝都不参与**）。`category.json` **缺 `scope` ⇒ 整项不可见**（不是"默认最小权限"）⇒ 新形态**不要塞进 `templates.json` 的 kind**，写 `employee/<id>/category.json`，否则撞 3 条：kind 语义 / 4 道硬闸 / `scanTemplateConfig` 形状门。

## 6. 落位四格（#187 形状 → 一期落点）

| 格 | 键 / 主键 | 摘要处理 | 出口 |
| --- | --- | --- | --- |
| **账本** | `usage_ledger` 主键 = `id INTEGER PRIMARY KEY AUTOINCREMENT`（`packages/core/src/db.ts`），`(user,ts)`/`(scene,ts)`/`(ticket)` 只是**索引**；列含 `basis`(两本账)/`format`/`user` 归因/`cache_read`/`reasoning`/`scene`/`assignment` ⇒ 加 `employee` 列**不触主键也不触索引**；聚合口两条 = `dayCostByBasis(user)` + `sceneDayCost(scene)`（`packages/core/src/engine.ts`），429 在 `packages/modelgw/src/chat.ts` | 恒等摘要可回放 ⇒ **员工预算桶 = 复用 `user` 槽**（429 拒单 + `budget.soft` 都按 `scope:'user'` 整串查） | 429 拒单 + `budget.soft` 每日一条 + 面板水位/趋势图 |
| **流** | `deliver:<ticketId>:<assignmentId>`（**1 deliver 1 句柄 = 1 会话 1 键** ⇒ 要"1 条输出 N 目标"必扩主键 + 改 `resolveDeliverTarget`）；`sessionKey = session:<工单>:<轮次>` | delta/片段 = 流式原料，**非产物、不入关联面** | 429 退让 → 下 tick 重试 → 10000/24h 溢 = `dropped` + 事件 |
| **工作区** | `workspaces/` **按 person 分**（`workspaces/<person>/<rel>` + 首段 `_shared/` 特例，`packages/core/src/workspace.ts`）+ `workers/<工单号>/session/`（`gcWorkerSessions` 30 天只删这个子目录，`packages/core/src/engine.ts` 明写"产物目录保留" ⇒ 产物留得住但**没人登记**，不是"会被删"） + 每轮 deliver 态（`deliver:<ticketId>:<assignmentId>`，**1 deliver 1 句柄 = 1 会话 1 键** ⇒ 要"1 条输出 N 目标"必须扩主键 + 改 `resolveDeliverTarget`）| 工作区面算 digest ⇒ **要 digest 必扩 `session_meta` 主键**（`session_meta` 主键 = 单列 `assignment`，`model` 不在任何 UNIQUE 里）⇒ 会话档**不进 `resource_catalog`/`resource_grant`**，走 `SqliteSessionStore` 两表 ⇒ **`defaultResolvers()` 不扩** | 终态 + 30 天后整目录物理删；会话档走 30 天滚动 / 满 10000 条 ⇒ **不进 30/90 天 sweep** |
| **产物** | `report_artifact (assignment_id, artifact_ref, target)`；引用 = **asset key + sha256**（**不给下载 URL、不内联内容**） | 缺 `sha256` = 拒配（不是缺省全放） | `asset_list/asset_get` 类**受控读取**（现在只有本地面） |

§6 四格(会话/产物/日志/工作区)已落的部分不重复建：**四格已落**（`session_meta/session_event` + `report_artifact` + `AssetStore` 表都在，只欠 `asset:` grants 前缀），§13 缺的是 **PR-1 的 5 条改动**：① `packages/kernel/src/supervisor.ts` 三条收口 + ② `finishAssignment` 入 `report_artifact`（主键 `(assignmentId, artifactRef, target)`）+ ③ `deliver_report` 的 `once_key` 形状 (③429 双 key 口径见 §6:去重键含 `day+level`,单例测试必须错开场景名)。
**会话档主键 = `session_meta(assignment)` / `session_event(assignment, seq)` ⇒ 本仓没有 `(person, session)` 形状，`model` 是普通列不在 UNIQUE 里** ⇒ 会话按派遣分 ⇒ "给每员工一个模型"不是"扩会话主键"就能拿到的：模型解析链本身**就是** 4 级链（`显式 --scene/--model-alias > personal scene > purpose scene > default`），`sceneName` 的 `:` **不是主键分隔符**。

## 7. 验证面（讨论稿 §9 → l3 台架）

- `l3/` = **排障回路端到端重放台架**（M17 单），5 个 case（cert-expiry / dirty-evidence / disk-io / oom-kill / pool-exhaustion）+ `l3/out/` 快照落点（不进 Git）。
- 三件套**是真判据**：`decideNext`（四停止条件，**判定者不能是模型自评**）/ `resolveEvidence`（假行号判负）/ `sanitizeReport`（无证据 claim 降级）。
- **复用 ≠ 现成可用**，3 缺：① `rounds[].report` 手写注入，且 case JSON **没有 `assignment`/`executor`/`bundle` 字段**（`assignment: null` 那处是 `tools/l3-replay.mjs` 往 `usage_ledger` 写台账行，不是 case 的执行面）⇒ 台架根本不启动执行体，也不比"装了这个包会不会通过"；② `corpus` 每例 2 个文件（`l3/cases/*.json` 实测）；③ 只有 `.json`，**没有 `.yaml`**（"复用"= 复用 l3 形制 + `l3/cases/` 路径 + 脱敏 + 双模式）。
- **撞名警告**：§10 五层的**真名** = `L1 契约 / L2 集成 / L3 回归 / L4 场景人验 / L5 哨兵`（L3 还带 `L3_STRICT=1` 才判红）；讨论稿 §7 的 5 层写作 `契约/真链/回放/覆盖/审计` ⇒ **L1 与 L3 两侧同名不同义**（L3 尤其：§7 指"真模型回放"，§10 指"回归"）⇒ 全文**不许光写「L3」**，必须写「§10 L3 回归」或「§7 回放层」。链名/主链 id **禁编**（真值 = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs` ⇒ **不要在文档里抄条数**：CI 里 `run:` 步骤数与 `tools/*-test.mjs` 文件数不等价（manifest 只按 `-test.mjs` 后缀收），抄进来就是第二个会腐的派生数 ⇒ 要引用时现跑 `node tools/ci-test-manifest.mjs` 反查）。
- `l3-replay.mjs` 在 ci.yml 跑，但 `ci-test-manifest` 只匹配 `tools/<name>-test.mjs` ⇒ 它**不受双向守卫管辖**；**不要为此改名**（改名会把它拖进管辖面）⇒ 新增链直接叫 `tools/<name>-test.mjs` 并登记 `run:`。**台架 3 缺**（要补才是"带执行面的验证台架"）：① 无执行体面（case JSON 没有 `assignment`/`executor`/`bundle` 字段 ⇒ `supervisor.launch` 不在这条链上 ⇒ 要验「装了这个包会不会通过」必须新造 case 形制，不是翻开关）② `corpus` 每例 2 文件 ③ 没有 `.yaml`；**"跑 l3 台架" ≠ "在 CI 跑"**（CI 那一层是 `tools/*-test.mjs`）⇒ 验收要两者都有。
- 两模式：`script`（离线，CI 默认必跑）/ `real-model`（默认跳过 + 非 0 退出 + `L3_STRICT=1` 判分）；**禁止在 CI 必跑位调真模型**。

## 8. 模块清单（**5 处 + 1 仓**，不加包）

1. `packages/core/src/assets/`：`AssetStore`（内容面）+ `AssetLink`（关联面）。
2. `packages/core/src/processor.ts`（**不在 `packages/plugin/src/`**）：`ProcessorRegistry`(:79)/`ProcessorScanner`/`processorRoster`(:263)/`processorCatalogCount`(:245)/`ProcessorFamily` 三族**都在这个文件里**；plugin 侧只是 import + `new ProcessorRegistry(engine.db)`（`packages/plugin/src/index.ts`、`packages/cli/src/main.ts`）⇒ 落点写错包会跨包改错东西。
3. `packages/plugin/src/`：4 类扫描形态 + 双链（主仓直读链 ∥ 主链）已在这儿 ⇒ 4 类 ≠ 4 个"新" `type` 值（`resource_catalog.type` 无 CHECK，已含 `pi_ext`/`processor`）。
4. `packages/router/`：只加薄适配层（装配解析）。
5. `packages/webview/`：**1 个新 tab `Employees`**（列 / 详情滚动分区 / 9 步向导 / 从模板 / 从其他 template 创建 / 导入）；`registry` 已是 18 个 tab 之一（`App.tsx` 内联 `<TabsTrigger>`：16 无条件 + `approvals`/`identity` 2 个条件渲染；**没有 `TabId`/`TabDef` 类型**，`rg 'TabId' packages/webview` 0 命中 ⇒ 不存在"扩 `TabId` 联合类型"这一步）（与 `/panel/registry` 同源）⇒ `Registry Settings` 菜单项 = 改名或并入，别叠第 20 个。
6. `cospi-agent/marketplace`：PR-5 的 workflow 后端**落这儿**（AGENTS §2 + DESIGN §7 的"marketplace = 4 类注册形态第 4 类 + 4 道安全闸"是同一条链）。

## 9. 交付顺序（PR-0 → PR-5）

| PR | 内容 | 依赖 | 验收 |
| --- | --- | --- | --- |
| **PR-0** | 写本文件 + `docs/DESIGN.md` §2 修订（"4 类注册形态"从 3 类回写成 4 类 + `mcp:` 前缀 + `ResourceResolver` 2 处 + **§4.2 登记表同步**）| 无 | `docs-anchor-test` + `ci-test-manifest` + `concept-audit` |
| **PR-1** | §6 的 5 条改动（独立，可与 PR-2 并行）| 无（**别等 PR-2**） | 产物落库可核验；引用链名反查 ci.yml |
| **PR-2** | 装配解析（插在 `Engine.submit → launch_worker` 之前，**复用 `loadResources` 结果**）+ 5 层配置链 | PR-0 | 3 语义 + 预算归属 + 4 处同步；**两闸都参与** |
| **PR-3** | CLI：`channel list/add/remove/use/test/sync` + `employee install/validate/export/upgrade/rollback` + `template search/install/inspect`（复用 `sources.json` 探活 + `outdatedPlugins`）| PR-2 | 复用 `template.ts` 四道硬闸；`template apply` 的"非目标(后置)"要重开得先拍 |
| **PR-4** | Panel（1 个 tab + 9 步向导），**优先复用 `PluginHttpRegistry.pages` 通道** | PR-2 | 不破坏 Tab 身份唯一性；`/v1/plugin/*` 无授权 403 不被绕过 |
| **PR-5** | Workflow 执行适配（§3 的 a/b/c）+ `templates.json` 加 `employees/bundles` 数组 | PR-3、PR-4 | **PR-5 依赖 4 条而非 3 条**（含 PR-4） |

## 10. 非目标

不重写 Engine / Router / Kernel / Engine 域存储 / ModelGW；不把 Workflow 塞进 Skill；不把 Employee 简化成 `AGENTS.md`；**不在主仓自建 workflow 编排引擎**（改自 §13-1，理由见 §3）；不把 Template 限定为 GitHub；不要求运行时在线依赖渠道；**不新建第二个 `assetStore` 键空间**；**不给每个员工建独立模型调用系统**；**不把 4 类注册形态写成 3 类**。

## 11. 验收（带牙，四格都指真物）

- **A1** `market-researcher` 标杆：一条真 case **在 l3 台架跑绿** + 至少 1 条 `tools/*-test.mjs` 在 CI 跑它（l3 默认不阻断，**不作主证据**）；且 case 必须**带执行面**（`assignment` 不再为 `null`）。
- **A2** 权限审计：未授权 = `waiting_exec` 或 403（**不降级放行、不"部分可用"**；"部分可用"正是 §5.1 能力硬闸 + 三次合并 ④ 要防的）。
- **A3** 与**两条分发链**互锁解除：主仓直读链与主链**两码事**，4 条跨机同步链 403 全绿 ⇒ 互锁解除；新增链登记 `ci.yml`，引用链名反查 `ci.yml` + `ci-test-manifest.mjs`。
- **A4** 预算 4 形态（① 共享池+引用 ② 私有池+引用 ③ 共享池+授权 ④ 私有池+不授权）各自配单测 ⇒ 前提修正：`usage_ledger` 主键是 `id` AUTOINCREMENT（不是 `(scene, ts, turn_ref)`），`turn_ref` 只是**列**；`scene.budget` 现形状只有 `{hard_cny, soft_cny?}`（`packages/core/src/routes.ts`）**没有 `scope` 字段** ⇒ "加 `scope` 两形态" = 新建语义层（要同改 `parseRoutes` 校验 + `sceneBudgetOf` 读取 + `chat.ts` 429 三处），不是扩枚举。**⚠ 2026-12-23 再修正（撤销写歪的前提）**：`usage_ledger` **不需要 `employee` 列**。预算本来就是单键桶：`dayCostByBasis(user)`（user 槽）+ `sceneDayCost(scene)`（scene 槽，429 与并发闸同键 `scene:<scene>`，soft 告警按 `(type, subject, ts>=日界)` 去重，单例同场景会互吃告警 = 设计语义非 bug）。数字人 = 虚拟用户 ⇒ 员工占 **user 槽**（worker 票面带 assignment 归因），给员工独立预算 = `principals.json` 一条 + 铸票（既有 `principalByUser` 回退），**不加列、不加 employeeDayCost、不加 scope 字段**（三样会把 429 三处 + soft 去重拖进双键改造 = 两种纪律并存）。②④ 私有形态落点也不在预算：`report_artifact.scope` 列（缺省不公开）+ `auditArtifactLinks` 的 `authorize` 注入 ⇒ 4 形态 = 读授权形态，与 429 无关。


## 12. 已定 / 仍空

**已定 续（2026-12-23 下午，接上表 ①–⑧）**：**PR-3 分发面 = 可以开**，且 **Panel 同期处理**（"面板建员工" + "面板从其他 template 建员工"两条都要落 ⇒ `template apply` 重开 + `resolveTemplate` 加 `scope:"project"`）；⑧ **`employee/` + `bundles/` 进 `TOP_LEVEL_WHITELIST`**（**现 6 项 → 9 项**；真源 `packages/cli/src/manifest.ts` + `packages/cli/src/template.ts`；配套 `isTemplateConfigPath`（真名 `isTemplateConfigPath`，`packages/core/src/secrets.ts`）+ 只递归 `config/` 的形状门要一起重裁）；⑨ **Workflow = `functions/` 抽象**，marketplace 侧归**编排后端**类（market 5 类 = 算力 / 渠道 / **编排后端** / 交付前端 / 集成；"4 类注册形态"不是 DESIGN 原文，真名 = `loadResources` 扫的 4 类 `skills/workflows/mcp/fns`）；⑩ **会话档不进 `resource_catalog`/`resource_grant`** ⇒ `defaultResolvers()` 登记面不扩；⑪ **1 个 tab `Employees`**，`Registry Settings` 改名或并入。

**仍空**：无 ⇒ 开工顺序 = PR-0（文档）→ PR-1（4 缝接线）∥ PR-2（装配 + 配置）→ PR-3（CLI + `template apply`）→ PR-4（Panel 1 tab）→ PR-5（marketplace 编排后端）。


**已定（2026-12-23）**：① Workflow = 走 `functions/` 抽象；② **独立预算桶 = 开**（4 形态全要）；③ **员工就是 person** ⇒ 复用 `person.role` + `identity` 三件（⚠ 修正：`identity` 没有 `kind` 列，`Principal` 也没有 ⇒ "复用 `agent` 槽"这句在本仓**指不到真物**，要落必须先决定「扩 `Principal.scope` 值域」还是「给 `identity` 加 `kind` 列」）；④ `instance` 落 `assignment`（✅ 可行：`assignment` 表 + `exec_*` 三表都在）；⑤ `template apply` 重开；⑥ Employee 声明用**文件夹形式**（`employee/` + `bundles/` + `category.json`）；⑦ **会话主键不扩段**（⚠ 修正：现物 = `session_meta` 主键单列 `assignment`、`session_event` 主键 `(assignment, seq)`，**本仓没有 `(person, session)` 形状** ⇒ "不扩 4 段"这句要重述成"不新增 person 维"）；⑧ **`sessionEventLog` 并入 `AssetStore`**（⚠ 修正：`sessionEventLog`/`SessionEventLogOptions` 在 `packages/*/src` **0 命中**，不是"待并的现存件"；digest 的"命名空间不明 ⇒ 拒"分支**已实现**（`resolver.ts` 的 `refParts`/`resolve`）⇒ 本条只剩"要不要新建第 5 格"待定）。**两个前置缺口**：`AssetStore` 没有"把已有 key 换成别的 key"这个操作（`assetGC` 就是绕开它的，`packages/cli/src/main.ts`）⇒ 迁移/回放必须另加动作，不要假设 `sweep(prefix, keep)` 能搬已归档的；`SessionEventLogOptions.dir?` 只能配**单个目录 ⇒ 一个全局根**（`:129/138`），且 `sessionEventLog` **不是 SessionEventLog 的子缝**（四格并列 ⇒ 新增第 5 格或并 1），且 30 天滚动 / 满 10000 条**两条同时不成立** ⇒ 不进 §5.4 的 30/90 天 sweep。

**仍空**：无。`tests/` 与 `bundles/` 跟 `employee/` 同批进 `TOP_LEVEL_WHITELIST`（**6 项 → 9 项**，真源 `packages/cli/src/manifest.ts`；配套 `isTemplateConfigPath` + 只递归 `config/` 的形状门一起重裁）；**不允许内嵌第三方依赖** ⇒ 依赖一律走 `cospi.json.packages:` 引用 + 每 package 自测放 `tests/<pkg>-test.mjs`（= 讨论稿 §4.1 原意）。

---

**已拍（2026-12-28，§13）**：上面两条「仍空：无」曾漏掉派发侧 3 条，现已全部拍定（`caps` 一份声明两个消费者 / `waiting_human` 查 `ticket.consumer`（DEC-33 后替代旧 `ticket.person`） / `need` 先判 `compat` 后判），结论与代价见 §13。⇒ 规则源可以写了。


## 13. 派发侧的能力声明（`need` / `Qualification`）—— 取证 + 已拍（裁定真源 = `docs/design-decisions.md`）


**先纠正一个措辞**：「`need` 是对 human / employee agent 的能力声明」这句在本仓指不到真物。
`ProcessorRegistry.select(need, opts)` / `dispatch(need, input, opts)` 收的 `need: readonly string[]` 是
**需求清单**；**声明侧**叫 `ProcessorDef.provides: string[]`，其注释已把匹配式定死了 ——
「派发只选 `provides` ⊇ 所需能力的处理器（封闭能力词表同 `executors` 口径）」。
⇒ 若把 `need` 也写成"声明"，`select` 的 `⊇` 判据就自反（自己声明自己满足 ⇒ 恒真）。
需求侧与声明侧必须**两个名字**，这是 §12 ③ 那条「员工是不是 person」的下半段：
不是抽象概念题，而是**这份声明存不存在、存在哪一层**的载体问题。

**取证（回代码反查过）**：

- `ProcessorRegistry.select()` / `dispatch()` 无生产调用方（`tools/processor-test.mjs` 里是自测；`dispatch()` 内部调 `select()`，`select()` 无别处调用方）⇒ 派发链缺的不是"再找一个调用方"，是**没有产生 `need` 的地方**。
- `DecisionPoint` 是封闭词表，**`dispatch.route` 已在里面**（`packages/core/src/decision.ts`）。它的 `chain` = `rule → system_one → system_two → human`，`fallback.decision = "waiting_human"`；`trigger.filter` 的 `chain` **没有 `system_two`**（= 封顶，永不可达零调用）且 `fallback.decision = "accept"`（默认放行）。⇒ 派发点**默认就不静默**，"派发失败没人知道"不是缺口。
- `runDecision()` 生产侧调用方只有 `packages/router/src/triage.ts`（`point:"trigger.filter"`，结论词表 `accept|ignore`）。⇒ 接派发链 = **加第二个调用方**，不是新建决策层；typesafe decider 插 `system_one`/`system_two` **槽位**，`RuleHit`/`DecisionStep` 的可回放留痕自动继承。
- `waiting_human` 只给**结论**不给**收件人**。`Engine.rootPrincipal()` 取的是**票树根**（DEC-33 后 `delegation` 优先、`consumer` 兜底；旧 `on_behalf_of`/`person` 已退场），它的注释与唯一生产消费点（`humanStack` 往审批条目塞委托方）都表明这是「还原最初代表谁」的**审批/展示面** ⇒ 语义 ≠ 本票收件人，**别拿它当收件人解析器**。`Principal` 无 `kind`，`identity` 主键 `(provider, external_id)` + 可空 `person_id` 也**无 `kind` 列**。
- `ticket.caps` **有两个消费者**：子票升权拦截（父 ∩ 声明）**与** exec 侧覆盖判定 —— `Engine.registry()` 热读 `executors.json`，提交路径按 `need.every(c => e.caps.includes(c))` 判「有没有执行体盖住声明能力」，名册存在却无人盖住 ⇒ `waiting_exec` + `exec.unavailable`。空 `caps` 两处都回落 `Engine.MIN_CAPS`（`select()` 侧空 `need` 则是 `every()` 恒真 ⇒ 匹配全部取首个）。

**已拍（2026-12-28 拍定；2026-12-29 由 `docs/design-decisions.md` **DEC-01 … DEC-05** 收口。本处只引编号，不重抄裁定 —— 重抄 = 第二个真源）**：

1. 票面能力声明**只存一份**，派发时**单向只读投影**到两个既有词表（exec 侧 `executors.json` 的 `caps`、processor 侧 `ProcessorDef.provides`）⇒ 见 **DEC-01**。名字用 `Qualification`，避开已被 6 个概念位占用的 `Capability`。改 `caps` 语义要**同时**回归两类判定（拦权限 / 选执行体），不许只测一边。
2. `waiting_human` 的收件人 = **本票的 `consumer`**（解析序 = 委托凭据的委托方 → `ticket.consumer` → 都没有 ⇒ `waiting_human` + `decision_log` 标 `recipient=none`）⇒ 见 **DEC-02**。**不取票树根**、**不新建** `qualification → principal` 候选表。配套：`escalated` 标志 + `decisionReplay({point})` 读面已在 `engine.ts`，派发落人工自动可回放。
3. **空 `need` = 落人工（硬拦）**：不回落 `MIN_CAPS`、不维持"匹配全部" ⇒ 见 **DEC-03**；`compat()` 后判（软警：警告 + 照常尝试）不变。⇒ `need` 答"能不能干"，`compat` 答"干了要不要留痕"。
4. **#318 与 #283 是先后，不是互斥**：#318 = 派发链起点 + `dispatch.route` 的 `rule` 槽喂入，#283 = 执行体接线 ⇒ 见 **DEC-04**。`submitMeshHandoff` = **仅 API 面，不接生产** ⇒ 见 **DEC-05**。

**#294 的前提已失效**（2026-12-28 反查，2026-12-29 由 **DEC-17 / DEC-19 / DEC-20** 收口）：`dayCostByBasis(user)` 与 `sceneDayCost(scene)` 都在 `engine.ts`，预算本来就是**单键桶**；`principalByUser` 在 `routes.ts` ⇒ 「每员工一张票」= `principals.json` 加一条 + 铸票，**不加 `employee` 列、不加 `employeeDayCost`、不扩 `Principal.scope` 值域**（三样会把 429 闸与 soft 去重拖进双键改造 = 两种纪律并存）。照 #294 旧标题做会新建已有的东西。


**剩下的活**：三条已拍 ⇒ 规则源可以写了。落点 = `executors.json`（`ExecRegistry` 热读，缺失 = 空名册 = 闸门关闭）→ `RuleHit` 的映射，插 `dispatch.route` 的 `rule` 槽位；typesafe decider 将来插 `system_one`/`system_two` **槽位**，不是新层。

---

## 14. Employee Manifest 可执行规格（#290 收口 · 按 DEC-12/13/14/15 落定）

> 本节是**可执行规格**（不写实现代码；实现在 #291/#292/#293/#294/#295）。三个分叉的终局裁定已在 `docs/design-decisions.md` **DEC-12/13/14** 写定，本节只写「按 DEC-xx 的落地」。字段表里每个真源指向都能反查：**代码符号 = 文件路径 + 符号名**；**运行时配置 = state 目录形态 + `docs/*.example.json` 示例**（仓根 `config/` 只有 `grants.json` 与 `repos.json`，两者分别写清、不混写）。

### 14.1 归位：Employee 落在哪条缝（不是第 6 个核心概念）

DESIGN §2 五概念链 `Event → Trigger → Ticket → Executor → Report(+ledger)`，四条缝 `EventSource / Executor / Tool / Storage`。**Employee 归 `Executor` 缝——它是「谁来执行」的修饰词，不新增核心概念。**

- 概念预算 `+1` 必须并 `1`：Employee 不新增第 5/6 个概念，它是 `Executor` 缝上一种**可安装、可配置**的执行形态（与 L0 本机 worktree / L1 硬件隔离 VM / L2 平台中立 Runner / 外部拉取执行体并列）。
- 依据：**DEC-13**（员工不是 person、不加 `kind` 列）+ **DEC-14**（Instance = `assignment` 两属性）。
- 判据：写成「第 6 个核心概念」或指不到缝 = 判红。本节指 `Executor` 缝。

### 14.2 Manifest 落点与文件形态（DEC-12）

员工 Manifest = **既有模板契约面 `template.json`**（`packages/cli/src/template.ts` 的 `TemplateContract`，已被 `cospi create --template` 消费、带四道安全闸）。

- **不动刻意空壳的 `cospi.json`**（`packages/cli/src/manifest.ts` 的 `CreateManifest`；`resolveStateDir()` 靠「哪个目录树里有 `cospi.json`」判 state 根）。
- **不开新文件形态**（新文件形态要进授权面 + 版本层多处白名单）。
- 员工 = 一份带员工语义段的 `template.json`；契约面以可选 `employee` 段扩展（本节字段表即其规格；实现在 #291–#295）。

### 14.3 Manifest 字段表（字段名 | 语义 | 真源指向）

每字段的真源是**唯一**既有真源；Manifest 只声明 / 引用，不复制出第二份。

| 字段 | 语义 | 真源指向（唯一，不复制） |
| --- | --- | --- |
| `id` | 员工标识（可安装可配置主体） | `template.json` 的 `name`（`TemplateContract.name`，`packages/cli/src/template.ts`）；运行实例标识落 `assignment` 侧车（见 14.6 / 14.7） |
| `persona` | 性格 / 口吻 / 禁区 | `packages/cli/templates/soul.md` 的 `cospi:persona` 段（二选一裁定见 14.5） |
| `capabilities` | 能力集合（`CapabilitySet`，见 14.4） | `template.json` 声明；派发时**单向只读投影**到 `ticket.caps` + `ProcessorDef.provides`（DEC-01），**不存第三份** |
| `model` | 缺省模型 / 别名 | 运行时配置 `config/gw.json` + `config/routes.json`（示例 `docs/gw.example.json` / `docs/routes.example.json`；读取面 = 模型解析链 `resolveSceneName()`，`packages/cli/src/routes.ts`） |
| `budget` | 独立预算桶 | 运行时配置 `config/principals.json` 票面（示例 `docs/principals.example.json`；单键桶 `dayCostByBasis(user)`，`packages/core/src/engine.ts`；DEC-17 不加列、不扩 `scope`） |
| `grants` | 授权面 | `config/grants.json`（仓根，实存）+ `resource_grant` 表（`packages/core/src/schema.ts` 的 `resourceGrant`）；判定式 `packages/core/src/grants.ts` |
| `memory` | 记忆隔离 | `vfs_node` 表（`packages/core/src/schema.ts` 的 `vfsNode`，主键含 `person_id`） |
| `executor` | 执行体 / 名册 | 运行时配置 `config/executors.json`（示例 `docs/executors.example.json`；`ExecRegistry` 热读，`packages/core/src/engine.ts` / `host.ts`） |
| `min_core_version` / `requires_host` | 宿主能力与版本闸 | `template.json` 的 `TemplateHostDecl`（`requires_host` / `min_core_version`，`packages/cli/src/template.ts`；词表 `HOST_CAPABILITIES`，`packages/plugin/src/index.ts`） |

> 台架（#291–#295 落地时）：在**临时 stateDir** 下创建 `config/gw.json` / `config/routes.json` / `config/principals.json` / `config/executors.json` 四文件后，上表指向可解析。这四个是**运行时 state 文件**；仓根 `config/` 只有 `grants.json` 与 `repos.json`。

### 14.4 `CapabilitySet` 与 6 个 `Capability` 概念位

`Capability`（既有 `Capability{id, description?, run}`，Tool 缝）及其近亲**已占 6 个概念位**。员工能力集合因此另起名 **`CapabilitySet`**（不复用 `Capability`），与 6 个概念位的关系逐个点名：

| 概念位 | 真源 | 与 `Capability` 同名？ | 与 `CapabilitySet` 包含关系 |
| --- | --- | --- | --- |
| `HostCapability` | `HOST_CAPABILITIES` / `HostCapability`，`packages/plugin/src/index.ts` | 否（`HostCapability` 异名） | 不互相包含——宿主运行能力（long-connection / local-process / stdio），与员工能力集**正交**；员工侧只经 `requires_host` **引用**它 |
| 插件 `provides()` | 插件 `provides()` 权限面，`packages/plugin/src/index.ts` | 否 | 不互相包含——插件渠道 / 权限声明，不属员工能力维 |
| `requires_host` | `TemplateHostDecl.requires_host`，`packages/cli/src/template.ts` | 否 | 不互相包含——是**需求**声明（员工要哪些宿主能力），非能力集合本体 |
| `ticket.caps` | `ticket.caps`（`packages/core/src/schema.ts`；两消费方 = 子票升权拦截 + exec 侧覆盖判定，`packages/core/src/engine.ts`） | 否（异名 `caps`） | **单向只读投影**：`CapabilitySet` → `ticket.caps`（DEC-01），不回灌、不另存 |
| `RunnerCapability` | `RunnerCapability`（`ephemeral` / `deployed`），`packages/plugin/src/index.ts` | 否（异名） | 不互相包含——L2 Runner 形态词表，正交 |
| `ProcessorDef.provides` | `ProcessorDef.provides`，`packages/core/src/processor.ts` | 否（异名） | **单向只读投影**：`CapabilitySet` → `provides`（DEC-01），派发选 `provides ⊇ need` |

> 结论：`CapabilitySet` 是**声明侧聚合**（员工「要装哪些能力」），派发时**单向只读投影**到 `ticket.caps` 与 `ProcessorDef.provides` 两个既有词表（DEC-01），**不合名册**。6 个概念位各保留各名，不合并、不改名；`Capability` 仍只指 Tool 缝那一个。

### 14.5 人设落点（二选一，写死）

**裁定：复用 `cospi:persona` 标记，不新增 Manifest 人设字段。**

- 理由：`packages/cli/templates/soul.md` 已有 `<!-- cospi:persona:start/end -->` 段，明写「个性段（你的；升级重放绝不覆盖本段）」，且受 `config/managed.json` hash 保护 ⇒ 它已是带升级保护的员工人设半成品。
- Manifest 的 `persona` 字段只**指向**该段（真源 = `soul.md`），不承载人设本体 ⇒ 避免第二份人设真源。
- 写「都要」「待定」或两可 = 未收口。本节写死为**复用**。

### 14.6 与 `config/executors.json` 的关系（二选一，写死）

**裁定：员工 = 可安装可配置的执行主体（一等对象），不等于名册条目。**

- 员工有生命周期（#293 安装 / 升级 / 卸载）与 Manifest（#290 本节）⇒ 是一等对象，不是 `executors.json` 里的一行。
- **是否进 `ExecRegistry` 读取面**：员工的**运行态存在**落 `executors.json`（安装时其能力集投影进名册 `caps`），`ExecRegistry` 读取面**保持不变**（只热读 `executors.json`，`packages/core/src/engine.ts`）⇒ **不新增第二读取面**。员工对象 ≠ 名册条目：对象是可安装包，名册是它的运行态投影。
- 与 DEC-01（一名册、单向投影）、DEC-15（资产落既有白名单层；员工包进 `bundles/`，是 `TOP_LEVEL_WHITELIST` 既有项）一致。

### 14.7 身份与授权（按 DEC-13 写定）

- **`identity` 与 `person` 两表无新增 `kind` 列**（`packages/core/src/schema.ts`：`person(id, display, role, created_ts)`、`identity(provider, external_id, person_id, note, claimed_ts, revoked_ts)`——均无 `kind`）。
- **`SCOPE_RANK` 无新增档位**（`packages/core/src/access.ts`：仍 `worker:0 / panel:1 / chat:2 / admin:3` 四档）。
- 员工身份走 **`Principal.assignment` 侧车**（`packages/core/src/principal.ts` 的 `Principal.assignment?`）；员工不占 `person` 行、不扩 `Principal.scope` 值域。
- Instance = `assignment` 两属性（员工标识 + 实例标识，DEC-14），**不建独立运行态表**。

### 14.8 资产形态清单（与 #292 同批收口；DEC-15 不被推翻）

员工资产全部复用**既有** `ASSET_DIRS`（`packages/core/src/asset-dirs.ts` = `skills / workflows / config / functions / pi-extensions`）与资源 id 派生（`packages/core/src/resolver.ts` 三类 id 形 `skill:<name>` / `mcp:<server>.<tool>` / `processor:<id>`）；员工对象与导出包落 `bundles/`（`packages/cli/src/manifest.ts` 的 `TOP_LEVEL_WHITELIST` 既有项，与 DEC-25 的 `bundles/templates/<name>` 同层）。

| 资产形态 | 既有 `ASSET_DIRS` / 资源 id 派生里的同形物 |
| --- | --- |
| 员工技能 | `ASSET_DIRS.skills` + `skill:<name>` |
| 员工工作流 | `ASSET_DIRS.workflows` + workflow id |
| 员工 MCP 引用 | `mcp:<server>.<tool>`（resolver 三类 id 形） |
| 员工固化函数 | `ASSET_DIRS.functions` + fn id |
| 员工 pi 扩展 | `ASSET_DIRS.pi-extensions` + `pi_ext` 登记形 |
| 员工对象 / 导出包 | `bundles/`（`TOP_LEVEL_WHITELIST` 既有项） |

> 上表每个 id 形制都能在既有 `ASSET_DIRS` / 资源 id 派生里找到同形物 ⇒ **不新增顶层目录、不新增 `ASSET_DIRS` 项 ⇒ DEC-15 成立（未被推翻）**。若某资产形态找不到同形物 ⇒ 按 DEC-15 视为新增顶层目录 = DEC-15 被推翻，须回 `docs/design-decisions.md` 改 DEC-15（不在本单处理）。
