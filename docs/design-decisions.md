# 设计裁定台账（DEC-01 … DEC-33）

> **本文件是设计裁定的唯一真源。** issue 只写「按 `DEC-xx` 的落地」，不重抄裁定、不留「待拍板 / 要么…要么… / 若选 (b) 则…」。
> 改结论 = 改本文件，再改引用它的 issue；**不在 issue 里改结论**。
>
> 取证基线 `5b0748c`（2026-12-29）。本文件与 `docs/doc-code-drift.md`、`docs/capability-audit.md` 同性质 ——
> **当次取证记录 + 裁定**：其中的符号名、形状与引用只作当次依据，引用前回代码反查（AGENTS.md §口径纪律）。
> 与 `docs/capabilities.md` 一样**不设 `docs/en/` 镜像**：本类文档是内部裁定台账，不是用户文档；加镜像 = 造第二个真源。

---

## 0. 写作与拆单纪律（先读这五条）

1. **issue 里不得出现「要拍什么」**。一张单若写着「待拍板 / 要么…要么… / 若选 (b) 则…」，说明**设计没做完**，不是单子没写完。设计裁定落本文件，issue 只写落地。
2. **两张单之间不得留互斥**。两单会互相打断（「⛔ 与 #NNN 互斥」）⇒ 边界没切开，回本文件划边界再拆单，不在单里挂互斥牌。
3. **单里不得留条件分支**。验收条不得写「若 D1 选 (b) 则…」；结论要改就改本文件，不改单。
4. **未核事实不得写进单**。核不到就改写成**机检验收**（见 §7），不是标「待核」。
5. **一张设计只留一个真源**。每个机制要么留、要么退场，写定，不留二选一；同一事实出现第二处存放即算破坏（DESIGN §2）。

**引用形状**：写「`packages/core/src/processor.ts` 的 `ProcessorRegistry.select()`」，**不写「文件名:行号」**（行号必腐，`tools/docs-anchor-test.mjs` 判红），**不写「命中 N 处 / 0 处调用方 / 已被 N 处占用」这类派生计数**（派生数必腐，读者无法替你反查）。要表达「没人用」，写清**该去反查的符号名与面**，不写数字。

---

## 1. 派发与交付（DEC-01 … DEC-11）

**背景形状**：`packages/core/src/processor.ts` 的 `ProcessorRegistry.select()` / `dispatch()` 有实现无生产调用方；`dispatch.route` 已在 `packages/core/src/decision.ts` 的 `DECISION_POINTS` 里（chain = `rule → system_one → system_two → human`，`fallback.decision = "waiting_human"`）；`runDecision()` 的生产调用方只有 `packages/router/src/triage.ts`（point `trigger.filter`）。⇒ 派发链缺的不是「再找一个调用方」，是**没有产生 `need` 的地方**。

| 编号 | 结论 | 理由 |
|---|---|---|
| **DEC-01** | 票面能力声明**只存一份**；派发时**单向只读投影**到两个既有词表（exec 侧 `executors.json` 的 `caps`、processor 侧 `ProcessorDef.provides`）。**不合名册、不各存一份** | 合名册 = 同时动两套装载期闸与租约模型；各存一份 = 同一事实两个真源（撞 DESIGN §2）；投影是只读视图，不新增存储 |
| **DEC-02** | `waiting_human` 收件人 = **本票的 consumer**。解析序 = 本票委托凭据的委托方 → `ticket.consumer` → 都没有 ⇒ `waiting_human` + `decision_log` 标 `recipient=none`，**不静默、不虚构收件人**。**不取票树根** | `rootPrincipal()` 的注释与唯一生产消费点（`humanStack` 塞 `onBehalfOf`）都表明它是「还原最初代表谁」的**审批/展示面**，语义 ≠ 本票收件人。混用 = 把「谁发的」当「为谁做的」 |
| **DEC-03** | 空 `need` = **落人工**（硬拦）。**不回落 `MIN_CAPS`**（那是「没声明」的兜底），**不维持「匹配全部」** | `need` 答「能不能干」；空清单 = 什么都不能干。悄悄补成「能干 `model.local`」= 把默认 deny 翻成默认 allow |
| **DEC-04** | 派发链规格**一次写定**：#318 = 起点 + 决策点（`need` 来源、`dispatch.route` 的 `rule` 槽喂入）；#283 = 执行体接线（决策点结论接到 `ProcessorRegistry.dispatch()`）。**两单不合并，是先后，不是互斥** | 台账 A3 行已定「⛔ 不要先接 `dispatch()` 再倒推谁调」。先接线 = 给派发面开一个没人要的自动门 |
| **DEC-05** | `submitMeshHandoff` = **仅 API 面，不接生产**；同步改写台账 A9 行 | 跨机派发的**需求来源未定义**。起点未定时接生产 = 给跨机面开门；门一开，回收与分账口径都得倒推 |
| **DEC-06** | 多目标的目标清单**由派发侧显式给出** ⇒ `packages/kernel/src/supervisor.ts` 的 `collectProducts()` 把 `targets` 透传给 `Engine.collectWorkProducts()`。**不从 `ticket.channel` 派生、不从渠道配置展开** | `collectWorkProducts()` 的 `targets` 形参与既有台架的 `feishu:pm` / `email:cto` 形制都已在位；渠道配置不是票面事实，易漂 |
| **DEC-07** | `report_artifact` **加一列可空 `sent_ts`**：采集时按声明目标落 N 行，投递确认后 UPDATE 该行落 `sent_ts` ⇒ 幂等凭据 = 该行已有 `sent_ts`。**不改主键、不加表** | 加可空列是**加法迁移**（不触发 `im_notify` 那种 DROP 重建）；声明与事实落在同一行，读取面不用猜 |
| **DEC-08** | `target` 取值 = 单一字符串 `channel:address`（沿用 `feishu:pm` / `email:cto`），**不拆列** | 既有形制已在台架；拆列 = 改主键 = 撞「不改关联面主键」 |
| **DEC-09** | `im_notify` **不动**（保持票 + 派遣粒度的占位/回收，**不加 `target` 列**）。per-target 幂等由关联行承担：认领前先查关联行，已投则跳过 | `packages/channel/src/index.ts` 的自愈迁移按 `PRAGMA table_info` 判定要不要 DROP 重建 ⇒ **往 `CREATE` 加列对既有库不生效**（检查通过 ⇒ 不重建），会得到同一逻辑表两套 PK 且无人报错。这才是真陷阱 |
| **DEC-10** | 未指向具体目标时落 `target=""`（与 `packages/core/src/assets/capture.ts` 既有语义一致）；**不做老数据回填** | 新形状下「老数据」这回事不存在；回填 = 编数据 |
| **DEC-11** | 幂等**两层各管一段**：`effects.once_key`（`deliver:<ticketId>:<assignmentId>`，**两段形状不动**）管「这次派遣只入队一行」；关联行（产物 × 目标）管「这个产物投给了这个目标」 | 粒度不同不是重复。统一到一处 = 拿掉票级幂等 = 拆既有守卫（`packages/agui/src/testkit.ts` 对 `once_key` 是**全等**断言，不是前缀匹配） |

---

## 2. 员工形态与票面（DEC-12 … DEC-20）

**背景形状**：`Employee` 在 `packages/` 源码里 0 命中 —— 员工概念尚未落代码。最接近的既有物是**模板**：`packages/cli/templates/kits/<kit>/template.json` 已被 `cospi create --template` 消费，且 `packages/cli/src/template.ts` 带校验与安全闸。

| 编号 | 结论 | 理由 |
|---|---|---|
| **DEC-12** | 员工 Manifest 落在既有模板契约面 **`template.json`**；**不动刻意空壳的 `cospi.json`**（`resolveStateDir()` 靠它判根）、**不开新文件形态** | `template.json` 已被消费且带校验与安全闸；改 `cospi.json` = 改规范 + 动 `resolveStateDir` 判根；新文件形态要进授权面 + 版本层多处白名单 |
| **DEC-13** | 员工**不是 person**：`identity` 不加 `kind` 列、`person` 表不加 `kind` 列、`Principal.scope` 值域不变；员工身份走 `Principal.assignment` 侧车 | 台账 A8 行已判「`Principal`/`identity` 无 `kind`」= **假引用**（`assignment` 侧车已够）；`packages/core/src/access.ts` 头注已定不给 `scope` 扩值域 |
| **DEC-14** | Instance = **`assignment` 的两个属性**（员工标识 + 实例标识），**不是第四个主键、不建独立运行态表** | Draft 2 关键裁定 2 已倾向；独立记录 = 第二份运行态真源 |
| **DEC-15** | 员工资产落在**既有白名单层内**（与模板同层）；**不改** `packages/core/src/paths.ts` 的四处白名单、**不改** `packages/core/src/asset-dirs.ts` 的 `ASSET_DIRS` | 新增顶层目录 = 版本层 + 授权面 + 回滚面三处同改；面越大越容易漏，漏一处就是回滚面留洞 |
| **DEC-16** | 员工升级与代码工程**同口径**（`validate → prepare → activate`，回滚 = re-activate 上一版，**不撤销已发副作用**）；员工运行数据**不随版本迁移** | 与 `packages/cli/src/upgrade.ts` 既有升级语义一致；数据迁移面另立，不在生命周期单里夹带 |
| **DEC-17** | 员工占 **user 槽**：`config/principals.json` 加一条 + 铸票，worker 票面带 `assignment` 归因。**不加 `employee` 列、不加 `employeeDayCost`、不扩 `scope` 值域** | 预算本来就是**单键桶**（`dayCostByBasis(user)` + `sceneDayCost(scene)`）。三样都会把 429 三处 + soft 去重拖进双键改造 = 两种纪律并存 |
| **DEC-18** | 私有形态落 `report_artifact.scope`（缺省不公开）+ `auditArtifactLinks` 的 `authorize` 注入；**不落 `Principal.scope`、不新建可见性表** | 私有判定已在关联面**单点**；落在别处 = 第二个可见性真源 |
| **DEC-19** | 员工票面预算**独立记账**，`usage_ledger` 可按员工维度聚合（**复用既有列，不新建第二本账**）；**不脱 user 槽** | 与 DEC-17 同向；独立桶 = 双键改造 |
| **DEC-20** | 员工维度 = user 槽上的**员工票面** + `assignment` 归因；`usage_ledger` **不加 `employee` 列** | 与 DEC-17 同向。加列会把「按人查账」与「按员工查账」拆成两套口径 |

---

## 3. 导出与面板（DEC-21 … DEC-23）

| 编号 | 结论 | 理由 |
|---|---|---|
| **DEC-21** | `cospi employee export` 产**自包含**包：资源本体进包 + 清单记 sha256。**不只带引用、不做两套口径** | 目标写的就是「自包含、可校验、可重放」；只带引用 = 断网即不可装；两套完整性口径撞台账 A5（#287 已拍「三种纪律并存是刻意的」） |
| **DEC-22** | 员工页签**一律**走插件 `api.page` 旁路，**不改** `packages/webview/ui/src/App.tsx` 的单条内联 `TabsList` | 内联页签会把员工页塞进 `TabsList` 身份唯一性守卫的覆盖面 = 第二套导航体系。「优先走旁路」这种留口子的措辞不再接受 |
| **DEC-23** | 面板导出**调用同一份导出实现**（同一份契约 + 同一套安全闸），**不复制逻辑、不走中间格式** | 另写一份 = 第二套转换规则；中间格式 = 同一份导出两个真源 |

---

## 4. 部署与源（DEC-24 … DEC-27）

| 编号 | 结论 | 理由 |
|---|---|---|
| **DEC-24** | 干净机部署剧本**默认零真实模型凭据**（本机环回 mock 端点驱动）；真实凭据作为**单独作业 / 单独 profile**，并在 CI 标注 | 无凭据才能进常规 CI；带凭据的档位混进主链 = 密钥面与测试面耦合 |
| **DEC-25** | 模板落**既有白名单层内**（与 PR #311 的 `bundles/templates/<name>` 一致），**不新增顶层目录** | 与 DEC-15 同向；避免两张单各加一层，加完没人对账 |
| **DEC-26** | 写成**一份** Executor 接入契约文档（暂名 `executor-contract.md`，落 `docs/` 下）：第一小节外部 Executor 接入，第二小节企业系统集成，**共用幂等与分账口径**。不拆两份、不只写一面 | 两面共用 `sync_record` / `sync_deploy` 的口径，拆开必然两处漂移；现实需求（Jira / TAPD / 企微 / GitLab 双向同步）落在没写的那面 = 没做完 |
| **DEC-27** | 契约里**逐面列出**哪些面 fail-closed、哪些面留痕回落，**各点名**；**不统一成一种纪律** | 台账 A5 行：#287 已拍「三种纪律并存是刻意的」。契约层偷偷统一 = 推翻已拍裁定 |

---

## 5. 会话状态与登记面（DEC-28 … DEC-32）

| 编号 | 结论 | 理由 |
|---|---|---|
| **DEC-28** | `SqliteSessionStore` / `SessionStore` 接口 / 两条裸 DDL（`session_meta`、`session_event`）/ `packages/core/src/index.ts` 的导出 **一并移除**。不保留、不接消费方、**不作测试替身** | 会话状态的单真源是 `tool_history`（`logTool()` 写 / `toolHistory()` 读 / `sessionView()` 读）。`session_meta` / `session_event` 上没有「不重复 `tool_history`」的消费方；留着 = 下一个人以为会话状态已有一份，于是往上面写第二份 |
| **DEC-29** | 会话层防双写**唯一归口 = `sessionHot` 冷却**。`assertGeneration` 随 DEC-28 退场。租约面的 **HTTP 410 拒写不变**。两者分工：410 = **租约面**（HTTP 拉取协议），冷却 = **会话层** | `assertGeneration` 与 `sessionHot` 是**同一件事的两套实现**（会话状态双真源的副产品）。两处并存 = 两个真源，且读者无法从单面判断哪条路径归谁拦 |
| **DEC-30** | `resource_catalog.path` 写入侧一律存**仓内相对形**（与 `toAssetRelative()` 同形）。绝对路径形与裸 family 名形**都要收敛** | 授权面与登记面同形 ⇒ 比对零转换；绝对路径 = 库跟着机器走，搬机即失效 |
| **DEC-31** | `packages/core/src/catalog.ts` 的 `loadResources(assetsRoot)` 形参统一改名 **`stateDir`**（与全仓调用方实参一致），**改一处即可** | `assetsRoot` 这个名字只在这个形参上出现，实参全是 `stateDir` ⇒ 纯命名债。「两个根」是假缺口，别再当架构问题修 |
| **DEC-32** | 资产树目录**不存在**时显式留痕，与「目录存在但为空」**可区分**；`walkMd()` 与 `listFunctions()` 两处扫描**都不得静默** | 两者现在都返回空集 ⇒ 「资产树没挂上」与「资产树是空的」不可诊断。不可诊断 = 现场只能靠猜 |

---

## 6. 票面主体与命名（DEC-33 · 破坏性）

**DEC-33** 是**唯一一条破坏性裁定**，独占一张单（不与 #290 / #294 / #295 / #301 / #318 混装），因为它同时动表结构、`cospi.json` 契约、HTTP 入参、计量口径与发布档位。

### 6.1 结论

票面**只有两个主体**：

- **`trigger`**（单列，结构化串 `@<instance>/<lane>/<identity>`）= 这张票**从哪来**。`instance` = `cospi.json` 的 `node_id`，三段**恒齐全**；派生视图由解析得出，不另存列。

**`consumer`**（`ticket.consumer` = person id）= 这张票**为谁做** = `waiting_human` 的收件人（接 DEC-02）。

**三段的值域（这条没定就写不下去，必须先读）**：

- **第一段 `instance`** = 本机 `node_id`；**`local` 是保留哨兵**，表示「这台机器没有节点身份」。它**不是**一个节点身份，因此「第一段 ≠ 本机 `node_id` ⇒ 判跨节点」的写法必须把 `local` 排除在外，否则所有 `@local/…` 票会被判成跨节点。
- **第二段 `lane`** = 传输道 / 来源系统（`feishu` / `email` / `exec` / `runner` / `mcp` / `cli` / `panel`…）。**runner 与 function 的源名进这一段**。
- **第三段 `identity`** = **只放身份名**（person 或 principals 名册里的归因身份名）。函数 / runner 自触发**没有身份** ⇒ 落 `anonymous`。

为什么第三段不许混进源名：`usage_ledger` 的 `user` 列**现状就混装了两种语义**（`packages/core/src/functions.ts` 写 `user: rec.source` = 源名，其余写身份名），而 `packages/core/src/analysis.ts` 的 `knownUsers()` 把 `usageLedger.user ∪ ticket.user ∪ ticket.person` 并集后喂给 `visibleTo()` 与 `mentionsUser()` —— 那是**跨身份泄露检测**，不是报表。三段串若把源名放进第三段，`knownUsers()` 会拿 `deepwiki` 这类源名去匹配身份 ⇒ 检测**静默失效且没有测试会红**。改法：`knownUsers()` 只解析第三段，并集的第二输入由 `ticket.user` 换成 `ticket.consumer`。

随之退场：

| 退场物 | 替代 |
|---|---|
| `ticket.user` / `ticket.channel` | `ticket.trigger` 的三段 |
| `ticket.person` | `ticket.consumer` |
| `ticket.on_behalf_of` | `ticket.delegation` = `{scope, request}` —— **不再存 person**（恒等于 `consumer` = 重复真源） |
| `Engine.rootPrincipal()` | `consumer` 沿票链继承即覆盖「最初代表谁」的展示需求 |
| `identity` 参与 consumer 推导 | `consumer` 显式给出。从 trigger 反推 = 把「谁发的」与「为谁做的」混成一件 |

**`identity` 表本身保留**：它是「渠道账号 ↔ 规范 person」的**绑定能力**（`identity.claim` / `identity.claim_issued` / `identity.bind_forbidden` / `identity.auto` / `identity.revoke` 这条链在 `engine.ts` 与 `subscription.ts` 都活着，台架在 `tools/identity-test.mjs` / `tools/trust-test.mjs`），**不是只为 consumer 兜底**。删表会连带拆掉一条与票面主体无关的能力。

### 6.2 授权口径

授权**只看 `consumer` + `delegation` 的 `scope` / `request`**。`trigger` 第三段（user）**仅供审计，不参与判定** —— 渠道账号名不是授权主体，把它接进判定 = 换个地方继续 confused deputy。

### 6.3 迁移：不做

**无双读、无回填、无兼容 shim。**

- 旧库不认：`cospi doctor` 报「库版本过旧，需重建」。
- **HTTP 面没有「旧入参」可拒** —— `POST /v1/admin/submit` 的 handler 把 body 当 `Record<string, unknown>` 逐键读，**全仓 zod 只出现在 `chatconfig.ts` 与 `output.ts` 两个配置文件解析器里**，HTTP 面从来没有 body 级 schema。`user` / `channel` 是**可选**键，`onBehalfOf` **根本不是 HTTP body 键**（只存在于 core 的 TS 类型）。⇒ 本条的落地形状不是「旧入参直接拒」，而是**新增一道未知键 400 闸**；且自报 `user` 在**非 legacy 受信面原本是静默忽略**，改成 400 属**行为变更**，`docs/openapi.json` 与 `docs/en/` 的 400 描述要同步重写。
- `CreateManifest.node_id` 由可选转**必填** ⇒ `readManifest()` 不再容忍缺失，`ensureNodeIdentity()` 现有的「缺即补生成」随之退场。**它是生成器不是兼容层**：保留它 = 保留「没有节点身份也能跑」这条缝，而 `trigger` 的第一段正是 `node_id`。

### 6.4 破坏面（六处，逐处点名）

| # | 面 | 改动 |
|---|---|---|
| ① | 表结构 | `ticket.user` / `ticket.channel` → `trigger`；`ticket.person` → `consumer`；`ticket.on_behalf_of` → `delegation` |
| ② | `cospi.json` | `node_id` 可选 → **必填**（`CreateManifest` 类型 + `readManifest()` 校验 + `ensureNodeIdentity()` 退场） |
| ③ | API | `POST /v1/admin/submit` 入参换名；`docs/openapi.json` 由 `tools/gen-capabilities.mjs` 重生成，**不手改** |
| ④ | 计量口径 | `usage_ledger` 的 `user` × `channel` → `trigger`(+`consumer`)；**旧账目不保留** |
| ⑤ | 发布 | npm **0.8.x → 0.9.0**（breaking）；CHANGELOG 标注「旧库不兼容」 |
| ⑥ | 插件 / marketplace | 用到旧字段的**直接改**，不留别名、不留 re-export |

---

## 7. 未核事实 → 机检验收（纪律 4 的落点）

写单时**不许**把下列任一条写成「待核」。已核的直接写成事实；核不到的写成验收。

| 项 | 现状 | 写成什么验收 |
|---|---|---|
| `node_id` 生成覆盖范围 | **已核**：`buildManifest()` 建时写入；改动前 `ensureNodeIdentity()` 的「缺即补生成」兜底随本 PR 退场（缺 `node_id` 直接报错，见 §6.1） | 台架逐路径断言每条 create 路径的产物都含 `node_id`；必填后缺 `node_id` 的 `cospi.json` 直接报错 |
| `Engine.rootPrincipal()` 的全部调用方 | **已核**：`engine.ts` 内 `humanStack` 一处 + `tools/subagent-perm-test.mjs` 一处 | 验收：全仓 0 命中 `rootPrincipal`（并入 `node tools/concept-audit.mjs`） |
| `ticket.user` / `channel` / `person` / `on_behalf_of` 的读写点 | 分散在 `schema.ts` / `engine.ts` / `routes.ts` / `openapi.ts`，**不写计数** | `pnpm typecheck` 绿（编译期兜住静态引用）+ `concept-audit` 0 命中旧命名 |
| `usage_ledger` 聚合维度的读者 | 分散在 `analysis.ts` / `otlp.ts` / `output.ts` / `processor.ts` / `router.ts` / `webview` 等，**不写计数** | 台架：多员工 + 多渠道聚合正确、隔离正确；报表口径随新维度**重算**，不沿用旧口径 |
| `identity` 表在 consumer 显式化后是否仍有独立价值 | **已核**：`identity.*` 事件链在 `engine.ts` + `subscription.ts` 活跃，台架在 `tools/identity-test.mjs` / `tools/trust-test.mjs` | 既有身份/隔离台架仍绿，且三条 `identity.*` 能力仍被台架断言 ⇒ 表保留**有据** |
| 插件 / marketplace 侧对旧字段的引用 | 跨仓，主检出内不可全见 | `concept-audit` 0 命中 + 插件台架绿 |
| `POST /v1/admin/submit` 入参形状与 `openapi.json` 生成链 | 生成物，不手改 | 旧入参直接拒；`node tools/gen-capabilities.mjs --check` 绿 |
| 文档里写死旧列名处 | 分散在 `docs/` | `node tools/docs-anchor-test.mjs` 绿 + `docs/` 内 0 命中旧列名 |

---

## 8. 跨单边界（互斥消解表）

改写后**本表应为空**：任何两单都不得互相打断。留互斥 = 边界没切开（纪律 2）。

| 原互斥 | 根因（为什么算「没做完」） | 切开方式 | 结果 |
|---|---|---|---|
| #317 ↔ #299 ↔ PR #313 | 会话层防双写有**两套实现**（`assertGeneration` + `sessionHot`），是「会话状态双真源」的副产品 | DEC-28 + DEC-29：`assertGeneration` 随 `SqliteSessionStore` 整体退场；会话层只剩 `sessionHot`，租约面 410 不变 | #317 = 纯删除执行单；#299 验收第 5 条改写成「区分 410（租约面）与 `sessionHot` 冷却（会话层）」；PR #313 去掉 `assertGeneration` 断言。**无互斥** |
| #283 ↔ #318 | 派发链规格被拆到两张单**互等**，边界没写定 | DEC-01 … DEC-05 一次写定 | #318 = 起点 + 决策点；#283 = 执行体接线。**是先后，不是互斥** |
| #289 ↔ 台账 A7 | PR #310 另造了一套 `once_key` 形状，与已拍板的「不改幂等串」撞车 | DEC-06 … DEC-11：关联面承载多目标，`once_key` 两段不动，`im_notify` 不动 | 台账 A7 与实现路径一致。**无互斥** |

---

## 9. 引用本文件的 issue

#283 #289 #290 #291 #292 #293 #294 #295 #296 #297 #298 #299 #300 #301 #302 #317 #318 #319 + DEC-33 破坏性单。

**依赖链**（先后，不是互斥）：

```mermaid
graph LR
  D33[DEC-33 票面主体<br/>trigger/consumer] --> I318[#318 派发链起点]
  D33 --> I290[#290 员工 Manifest]
  I318 --> I283[#283 执行体接线]
  I290 --> I292[#292 依赖解析]
  I290 --> I294[#294 工作凭据]
  I290 --> I319[#319 登记面形状]
  I292 --> I291[#291 导出/导入]
  I292 --> I293[#293 生命周期]
  I292 --> I296[#296 能力组合编辑器]
  I294 --> I295[#295 面板页签]
  I294 --> I301[#301 成本分析]
  I291 --> I297[#297 面板闭环]
  I296 --> I297
  I302[#302 Executor 契约] --> I298[#298 干净机部署]
  I317[#317 会话状态删面] -.同批.-> I299[#299 多节点演练]
```

## 7. 未决与已拍（#321 开工前必读）

**OPEN-1 · 投递地址这一事实放哪。→ 已拍 = DEC-34（见 §7.1）。**

`ticket.channel` 现状**一列两用**：`packages/channel/src/index.ts` 的 deliver 面把它按 `:` 拆成「适配器名 + 投递地址」用于回推路由，整串同时当 `sessionKey`（会话隔离键）。而 `trigger` 的中段**只承载道**（`feishu`），装不下 `feishu:pm`。⇒ 「`user`/`channel` 直接退场」会把回推路由与会话隔离一起拆掉，且**没有测试会红**（与 DEC-33 §6.1 第三段那条同源）。

三个选项与代价：

| 选项 | 代价 |
|---|---|
| A `origin_trigger` → `trigger_msg.channel` 反查 | 反查面多一次 join；`trigger_msg.channel` 可空（提交方没给渠道时为空），但**join 恒能解析** |
| B `ticket` 上另留一列存投递地址 | 与 `trigger` 不重叠（「从哪来」≠「回给谁」），但破坏面从 3 列变 4 列 |
| C 塞进 `trigger` 第四段 | 破坏「三段恒齐全」不变量，`trigger.ts` 的解析口要重写 |

**已验事实**：`origin_trigger` **恒非空**（`engine.ts` 建单路径唯一写入点，无条件赋 `triggerId`，`uid("trg")` 恒生成），且 `trigger_msg.channel` 与 `ticket.channel` 由**同一组局部变量**写入 ⇒ A 的反查路径每条票都走得通。倾向 **A**（同时满足 §0 纪律 5：同一事实只留一个真源）。

**OPEN-2 · `listTickets` 的过滤面收窄。**

现状同时匹配 `user`（发送方）与 `person`（委托方）。按 DEC-02/DEC-33 改成只看 `consumer` 之后，「发送方是 A、为谁做是 B」的票会在 A 的**非管理面清单里消失**。这是**刻意的收窄**，不是等价改写 ⇒ 必须在 PR body 里写成行为变更，否则复审会当 bug 打回。

### 7.1 DEC-34 · 投递地址不落 `ticket`，走 `origin_trigger` 反查（拍定）

**结论**：`ticket.user` / `ticket.channel` 按 DEC-33 直接退场，**不另留投递地址列**。回推路由与 `sessionKey` 需要的 `adapter:target` 复合串，从 `ticket.origin_trigger` → `trigger_msg.channel` 取；发送方身份从 `trigger_msg.sender` 取。

**为什么是 A 而不是 B/C**：

- `ticket.channel` 与 `trigger_msg.channel` 现状由**同一组局部变量**写入（`engine.ts` 建单时 `triggerMsg` 与 `ticket` 两行同源）⇒ 选 B 等于把同一个事实永久存两处，撞 §0 纪律 5；
- `origin_trigger` **恒非空**（建单路径唯一写入点，无条件赋 `triggerId`）⇒ 反查每条票都解析得开，不存在「反查落空」那一类票；
- C 会破坏「三段恒齐全」，且 `trigger.ts` 的解析口要为此多认一种段数 —— 派生数与形状一起腐。

**落地要点（三条，缺一条就是静默失效）**：

1. `packages/channel/src/index.ts` 的 deliver 面改为先按 `ticket.origin_trigger` 取 `trigger_msg` 行，再拆它的 `channel`。**`trigger_msg.channel` 可空**（提交方没给渠道时为空）⇒ 空值 = **无回推路由，fail-closed 不猜**，不许退化成「拿中段当地址」。
2. `sessionKey` 同源于 `trigger_msg.channel`。这是每条入站消息的热路径 ⇒ 反查必须走 `trigger_msg.id` **主键查**（`origin_trigger` 存的就是那个 id），不是扫描；每票一次，结果随票缓存。
3. `trigger` 的**中段只承载道**（`feishu`），**装不下** `feishu:pm` ⇒ 任何「从中段反推投递地址」的写法都是错的，包括把 `triggerChannel()` 的返回值直接当投递地址用。要地址走第 1 条。

**连带**：`ticket.person` → `ticket.consumer` 之后，`channel/src/index.ts` 的 sender 槽（原 `ticket.person ?? ticket.user`）改取 `trigger_msg.sender`，与 `trigger` 第三段同源同值 ⇒ 授权判定只看 `consumer`（§6.2），sender 只审计。

**DEC-34 的已知缺口（动手前必读，别当 A 无代价）**：`ticket.channel` 与 `ticket.user` 在 `schema.ts` 里是 **`text().notNull()`**，而反查目标 `trigger_msg.channel` / `trigger_msg.sender` 是**可空** `text()`。⇒ 反查路径**恒能解析到一行**（`origin_trigger` 恒非空），但**那一列的值可能为空**，而旧列在同一个位置**恒有值**。所以 A 不是无损换形：凡「提交方没给渠道」的票，改完之后拿不到回推地址，而改之前拿得到。落地必须显式处理这一档（fail-closed 不回推 + 留痕），不许让它在「查不到 ⇒ 静默不回」里消失。

### 7.2 改列名之前必须一起改的消费方（回代码反查过，非穷举＝按符号名反查会漏）

**不是「改名会编译不过」的问题，是下面 4 处会静默改变行为**：

| 落点 | 现状 | 改完之后会怎样 |
|---|---|---|
| `packages/core/src/engine.ts` 的 `dayCostByBasis()` | 按 `usageLedger.user` **等值**过滤算日预算 | 折进 `trigger` 后只剩 `LIKE '%/'‖identity`，**前导通配用不上任何索引** ⇒ 每次模型调用前的预算闸走全表扫；且同一人跨两道 = 两个桶（撞 DEC-17 单键桶） |
| `packages/core/src/otlp.ts` 的用量聚合 | `groupBy(usageLedger.user, usageLedger.channel, …)` | 两列并一列 ⇒ 分组维度从「人 × 道」变「整条串」，**报表口径静默换轨** |
| `packages/channel/src/index.ts` 的 deliver 面 | 把 `ticket.channel` 按 `:` 拆成 `adapterName` + `target` 做**回推路由**，整串兼作 `sessionKey`（每条入站消息的热路径） | `trigger` 中段只装道（`feishu`），**装不下 `feishu:pm`** ⇒ 按 §7.1 走 `trigger_msg.channel` 反查；该列**可空**，旧列 NOT NULL ⇒ 「提交方没给渠道」那批票改完拿不到地址 |
| `packages/cli/src/routes.ts` 的 `owns` 归属闸 | `ticket.user === caller ‖ ticket.person === caller` | 收窄成只看 `consumer` = **跨主体隔离回归**（「发送方是 A、为谁做是 B」的票在 A 的非管理面清单里消失），必须在 PR body 写成行为变更 |

**另**：`packages/core/src/db.ts` 的 `migrate()` 里 `CREATE TABLE IF NOT EXISTS` 对**既有库不生效**，而 `user`/`channel`/`person`/`on_behalf_of` 是 `NOT NULL`/既有列 ⇒ 光改 DDL 文本对老库无效，会得到同一逻辑表两套列名且无人报错。DEC-33 的「旧库不认」需要一个**真的 fail-closed 闸**（`cospi doctor` 侧），不是改 DDL 字符串就算完。

### 7.3 DEC-34 与 `deliver_targets` 的关系（#345 裁定）

**结论**：`ticket.deliver_targets`（#289/#344）**不是** DEC-34 回推路由的替代或冲突 —— 两者服务不同事实，并存不矛盾：

| 事实 | 真源 | 用途 | 基数 |
|---|---|---|---|
| 回推路由（DEC-34） | `trigger_msg.channel`（按 `origin_trigger` 反查） | `sessionKey` + 对话回推（「这条消息从哪来回哪去」） | 每票 ≤1（来自哪条 trigger） |
| 多目标投递清单（#289） | `ticket.deliver_targets`（JSON 数组） | 工作产物推送（「做完的活推给谁」：IM + 邮件 + Webhook） | 每票 0..N（派发侧显式给出） |

DEC-34 拍的是「回推地址不落 ticket 列」—— 针对的是旧 `ticket.channel` 一列两用（回推 + sessionKey）。`deliver_targets` 是**新增事实**（工作产物多目标推送），不是回推地址的另一种存法。两者不撞 §0 纪律 5（同一事实只留一个真源），因为是两个事实。

**落地**：channel `notify()` 的回推路由仍走 DEC-34（`addressOf` → `trigger_msg.channel`）；多目标投递走 `deliver_targets` 循环 + `markArtifactSent()` 落 `sent_ts`。两条路径独立，互不替代。

---

## 10. 能力与基础设施分层(DEC-35 · 2027-01-02 架构讨论定稿,#394/#395)

**DEC-35(能力五层,Skill 只依赖接口)**:Employee 声明需要什么能力,Skill 定义如何使用能力,**Capability 定义统一接口,Provider 提供具体实现,Resolver 根据上下文和权限选择实现**。Skill 不感知具体服务(系统/Channel/Plugin/MCP/远程节点 interchangeable);Provider 可只实现部分 operation,能力完整性按 operation 检查;**Provider 优先级 ≠ 权限优先级**(选源与授权是两道闸)。落地:#394。

**DEC-36(基础设施是实例级,不随 Employee/Skill 存)**:Connection(连接哪个账号)/Secret(加密凭证)/ENV(统一 Environment Manager 四层作用域注入)/Approval(操作级审批,参数哈希绑定、不复用、过期失效)是 COSPI 实例级一等对象,被所有 Employee/Skill/Workflow/Automation 复用;**Skill 只声明依赖,不创建全局连接、不自授权限**;Grant 决定「是否允许」,Approval 决定「是否人工确认」,不可互替;外部业务数据(如日历事件)默认不复制进本地库/Memory。落地:#395。

**对既有 DEC 的影响**:不推翻 DEC-15(能力资产仍在既有白名单层)、DEC-18(读可见性)、DEC-33(票面主体)——Capability/Connection 层消费它们,不替代。#359/#360 的 EmployeeDefinition/Resolver 按 DEC-35 基线实现(resolver 解析的是 capability+operation,不是工具名)。
