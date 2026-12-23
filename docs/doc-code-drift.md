# 文档 ↔ 代码 漂移基线（2026-12-23 取证）

> 用途：开发起点参照。**每条只标「改文档 / 改代码 / 仅记录」三态之一**；判定基于当日代码，引用前先反查真源（§4）。
> 与 `docs/capability-audit.md` 同性质 = **当次取证记录，不作依据**（AGENTS §6）。文中"N 个/N 条"都是派生数，不要抄进契约文本。

## 0. 判定口径（避免把假引用再抄一遍）

| 标记 | 含义 |
| --- | --- |
| ✅ 真缺口 | 描述与代码一致，要动**代码** |
| 🟡 部分真 | 残余比描述窄，照抄会重做已有的东西 |
| ❌ 假引用 | 指不到真物（不存在 / 已删 / 名字抄错 / 已在别处实现） |
| 📝 改文档 | 文档落后于代码，只动文档 |
| 🗂 仅记录 | 已是防再犯记录，不要再"修"它（要修的是**别再引用**） |

## 1. A 簇：概念错配 / 魔改（9 条 → 4 条前提已过期）

| # | 项 | 判定 | 依据（现跑反查，别抄） | 处置 |
| --- | --- | --- | --- | --- |
| 1 | `OutputDoc` 无 artifact 引用位 | ✅ 真（但范围比描述窄） | `core/src/output.ts` `OutputDocSchema`：块词表无 File/Artifact ⇒ 缺的是「文档**携带**引用位」；关联面**已有生产者**：`assets/capture.ts` 写 `{assignmentId, artifactRef, target, sha256, scope}`，`artifactlink.ts` 有读端 `auditArtifactLinks` | 改代码：引用位放 **doc 级 `refs`**，不进 Block 判别联合（否则 ①4 类↔5 类词表漂移 ②同一文件双标识） |
| 2 | `SessionStore` 零生产调用方 | ✅ 真 | 唯一调用面 = `core/index.ts` 再导出 + `tools/four-layer-test.mjs`（自建自测） | 改代码（§3-3） |
| 2b | `VersionStore` 零生产调用方 | ❌ **假引用** | `engine.ts` 的 `host.asset.stamp()` → `paths.ts` `createLocalFace` 内 `new DirVersionStore(...)`；`evolve.ts` 亦把 `assetManifestStamp` 喂 `checkAssetStamp`（自进化基线档） | 改文档：`capability-audit.md` Storage 缝表把 `VersionStore` 与 `SessionStore` 并列「零生产 new / 零调用方」= 不成立，须分开写 |
| 3 | `ProcessorRegistry.dispatch()` 零调用方 | ✅ 真（但旁边还有一条通电的执行侧） | `ProcessorRegistry` 只在装载期登记；旁边 `functions.ts` `runFunction` → `pickRunner` → `RunnerLike` 由 `cospi fn invoke` 与对话回合调用 ⇒ 两条执行侧并存 | 改代码前先拍：§3-4 |
| 4 | `grant` 与 daemon 共用 `withGrants`（单写者） | ✅ **已闭合**（2026-12-23 复核：已在 main，`grant-lock-test.mjs` 在 CI 跑） | `main.ts` `withGrants` 每次取用先取 `WriteLock`，拿不到锁 = 拒写退出（`list` 名义上只读也算写链：重导真源就是写库）；daemon 可达 ⇒ 三入口先转发 `POST /v1/admin/grants`（读的是 daemon 生效面），403/404 不回退 | 📝 已改：`DESIGN.md` **§3**（不是 §2）的「已知缺口…仍会丢写」段已改写成「可达走管理面 / 不可达取锁拒写」，§4.2 的 worker 白名单也从抄 3 条改成指回 `workerAllowed()` 真源 |
| 5 | `sources.json` 静默降级 vs `skillstore` fail-closed | ✅ 真 | `plugin/src/manager.ts` `marketUrl()` + 多源轮询回落首个 enabled ⇄ `cli/src/skillstore.ts` 缺 `sha256` 即拒 | 📝 记「两种纪律并存」；统一成 fail-closed 才算修完 |
| 6 | plugin 安装允许无 sha256/sha1 降级 | 🟡 真但窄 | `manager.ts` `installPlugin`：缺摘要 ⇒ 全新安装警告放行、**自动升级硬拒**、主链不匹配一律 throw ⇒ 真正缺的是「摘要面要不要全 fail-closed」这个决定 | 📝 改文档措辞（不是「允许降级」，是「首装放行 + 升级硬拒」） |
| 7 | `deliver` 单目标 vs `report_artifact.target` 预留多目标 | ✅ 真（且 `resolveDeliverTarget` 不存在 = 假引用） | `engine.ts` `on("deliver_report")` 收 `{ticketId, assignmentId}`；`channel/src/index.ts` `im_notify` 主键 `(ticket_id, assignment_id)`；`engine.ts` `deliver:` 幂等串**两种长度混用**（2 段：真派遣 + `mr_link`；8 段：`-<turnSeq>-`） | 改代码：扩主键须**一次动齐** PK + `im_notify` PK + 幂等串形状 + 403/404 同形面 |
| 8 | `Principal`/`identity` 无 `kind` | 🟡 真但不必扩枚举 | `Principal.assignment` 已存在 ⇒ 员工票可走 worker 档 + 每 workspace 一票（`sessionKey` 形态不动 = `ticket.channel`，与 `router_message.session_id` 的两段键不是一回事） | 改文档：`employee-system.md` 把「要加 kind/scope」写成待定 ⇒ 补「可用 assignment 侧车绕开」 |

## 2. B 簇：能力缺口表（`capabilities.md` §B）

| 项 | 判定 | 要点 | 处置 |
| --- | --- | --- | --- |
| ModelGW 无 fallback / 多端点 / tier 路由 | ❌ **假引用** | `modelgw/src/chat.ts`：候选链逐跳 + 每跳留账 + 全链尽 503 fail-closed；`core/src/routes.ts`：`SceneRouting` + `class_cap` + 4 档 `ModelClass`；429 与并发闸按 `scene:<scene>` 单键 | 📝 **改文档**（§B 第 6 行整行过时）。真残余只有：流式短路单跳（响应头已发，注释已记）+ 无 provider 注册位 |
| 面板 4 缺（Decision 理由链 / Replay / CSV / p50-p95） | ✅ 真 | `packages/webview` + `cli/src/routes.ts` 全域 0 命中 | 改代码（数据原料在 `session_meta`/`session_event`，与 §3-3 同一刀） |
| Tab 数写错（9 vs 实际） | 🟡 数字已腐 | `webview/ui/src/App.tsx` 内联 `TabsTrigger`（含 2 个条件渲染）；文档写死 9 ⇒ 已漂移 | 📝 改文档：**别抄 tab 条数**，改成「内联 TabsList，条数现查 `App.tsx`」 |
| 注入防护未解 | 🟡 半 | 出口侧**已有**：`sanitizeReport`（无据降级）/ `scrubOut`（落库与出站都过）/ `hasInlineSecrets` / `envdecl` secret 不显式；入口侧 prompt-injection 0 处 | 改文档：写「入口面未建」，不写「未解」 |
| 多机协同（#52） | 🟡 半 | `core/src/sync.ts` 数据原语 + `processor.ts` `ProcessorFamily` 含 `mesh` + ACP 只允许本机回环 ⇒ 主仓这格齐 | 📝 后端缺口归 `cospi-agent/marketplace` |
| 降级演练无自动化 | 🟡 半 | 台架 `tools/l3-replay.mjs` 在 CI；`l3/cases/*.json` 已带 `assignment`/`executor`/`bundle`/`targets` 四字段（该子项已闭合） | 改代码：只欠「演练剧本」这层自动化 |
| 飞书无验收 | ❌ 跨仓 | 主仓只有 fixture 串（`channel` 注释、wiki source、`asset-capture-test`/`knowledge-test` 测试目标）⇒ 适配器在 marketplace 仓 | 改代码=**改不了**；去 marketplace 仓开单 |

## 3. 四个拍板（2026-12-23 已答）

1. **grant 面 = 转发**：已实现 `main.ts` 三入口转发（daemon 在跑 ⇒ POST `/v1/admin/grants`，读侧答真源、写侧先重导真源再写；不可达/停机 ⇒ 回退离线直写 + 2s 超时）⇒ 单写者不破。
2. **4 处白名单 = 同步**：`RESOLVER_KEYS` **不存在**；真物 = `resolverKeysFromConfig`（引用 → grants 键）+ `resolverRefPath`（解析**引用串** → grants 键；物理路径 → 资源 id 的反查在 `ResourceResolver.idForPath`，**不要求**按目录名登记 ⇒ 往引用形态里塞目录名 = 死重量，详见 §4 末条）+ `detectHostCapabilities` 的 `exec` 档清单（与 `exec_leases.executor` 列同源）。新目录必须同改的**白名单只有 4 处**：`TOP_LEVEL_WHITELIST`（顶层名单）· `EXTRA_OVERLAY_DIRS` · `VERSIONED_DIRS`（版本层 / 漂移守卫 / 备份的扫描覆盖面）· `TEMPLATE_PROTECTED`（文件名单，与目录名单**不同维度**）⇒ 加第 10 项要把这 4 处一起改。`resolverRefPath` 词表与 `resolverKeysFromConfig` 的 `^function ` 前缀**不算**第三、第四处（前者解析引用串、后者派生 grants 键 ⇒ 塞目录名 = 永不命中的死重量，见 §4 末条）；工具面 `grant-audit.mjs` 自身靠 `resolverKeysFromConfig` 反查 ⇒ 改词表必须连它一起改（漏登 = 审计假绿）。
3. **SessionStore = 接**：会话档不进 `resource_catalog`/`resource_grant` 已定（⑩）⇒「接线」落点 = 会话读取口 + p50/p95；新开 HTTP 数据口 = 新开面，`§13` 审计法要求「接 or 删」二选一，若要开得先拍鉴权形制。
4. **PR-5 执行侧 = 看情况选** ⇒ 本仓答案：**两条并存**。`functions/` 管固化函数（平台中立 + marketplace 后端），`processor.ts` 管 ACP/A2A 卡片侧（自带 `family`/`provides`/活性/预算/生命周期四套码 + 一份 `ProcessorDef.invoke` 判别联合 ⇒ 把 `workflow` 塞进它 = 第 5 类 kind + 第 2 个 `*:*` 语法）。「必须落 1 个真调用方」这条**作废**。

## 4. 反查纪律（写文档 / 开单前）

- 本文件与 `docs/capability-audit.md` 是**取证记录**，不是设计真源：设计裁定的真源在 `docs/DESIGN.md` + 代码，`MEMORY.md` 只作索引 ⇒ 新结论要么改 DESIGN/代码，要么写在这里并标「待拍板」，**不要在索引层再抄一份**。

- 链名与 CI 步骤数：`node tools/ci-test-manifest.mjs` 反查（文件数 ≠ `run:` 步数，manifest 只按 `-test.mjs` 收）。
- 主链 id / 测试文件名：真值 = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs`；0 命中 = 假引用。既有黑名单（🗂 **条目本身不要修**，要修的是「别再引用」）：`upgrade-test.mjs`、`cf-runner-test.mjs`、`test:unit`、`RESOLVER_KEYS`、`sessionEventLog`、`AssetKind`、`t:`/`c:` 前缀、`resolvePrincipal` 四读口、§25 / §31–§38 / §82 假锚点。`§11-8` 已于 2026-12-23 二次反查后**移出豁免**（DESIGN §11 只有 4 条 ⇒ 它从来不是第 8 条）⇒ 引用 §N-M 前先数节内条目数，别默认锚点存在。

- 键形事实两段制：`router_message` 主键 `(session_id, seq)`（`session_id` = `(person ?? legacy:<user>):<session>`）；410 只属拉取 HTTP 面，会话层防双写是 `assertGeneration` 抛错 + `sessionHot` 冷却 ⇒ 「410 拒写」写在会话层 = 误记。
- 4 处白名单在加新顶层目录时**一起改**：`TOP_LEVEL_WHITELIST`（create 树 + 模板叠放白名单）· `EXTRA_OVERLAY_DIRS` · `VERSIONED_DIRS`（版本层/漂移守卫/备份扫描的共同覆盖面）· `TEMPLATE_PROTECTED`（文件名单，**与目录白名单不同维度**）。**2026-12-23 已对齐**：`functions`/`tests`/`bundles` 同时进 `TOP_LEVEL_WHITELIST` 与 `VERSIONED_DIRS` ⇒ 不再出现「已在版本层但不在顶层面」的脱节（旧反例 = `functions/`）。
- ⚠ `resolverRefPath` / `resolverKeysFromConfig` **不是**目录名的第三处：前者解析**引用串**（4 个缺省 handle = `env:` / `cospienv://` / `sha256:` / `gitsha1:`），后者派生 `resolver:<handle>` 键；物理路径反查在 `ResourceResolver.idForPath`，且它按 `catalog.type` 反查、**不按目录名字符串** ⇒ 往引用形态的词表里塞目录名 = 产生永不命中的分支（死重量）。新写路径反查前先决定它走 `idForPath` 还是 `resolverRefPath`，两缝都写 = 重开 #158 的 id/路由双用。
