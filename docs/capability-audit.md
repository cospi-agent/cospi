# 能力清单审计（2026-12-22 重取证 · 代码/测试取证版；域数/文件数/链数一律不抄进标题与正文）

**口径**：只有「代码**或**测试有证据」才算已实现。README / DESIGN / 市场货架描述**不算**。

**取证时点**：HEAD `d641f91`（#189 重取证；`bae4c5f` 时点的 44 / 117 两个数在下面基线表里已按现值改写）。

## 全仓扫描基线（跑过且绿的，才算起点）

| 检查 | 结果 |
|---|---|
| `pnpm typecheck`（`tsc --noEmit -p .`） | 无报错 |
| `node tools/concept-audit.mjs` | clean（2026-12-22 实跑 exit 0）；**扫面数属派生数** ⇒ 真值以该命令当下输出为准，本文不钉数 |
| `tools/*-test.mjs` | 清单真源 = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs`（双向守卫：漏登 + 悬空引用都判红）；**条数属派生数 ⇒ 本文不抄数**。2026-12-22 反查：旧版点名的 `marketresolve-test`/`plugin-module-test`/`plugin-static-test`/`skill-category-test`/`template-test` 五个链名**都实存** ⇒ 别照抄「已不存在」那句（照抄会删掉真在 CI 跑的链） |
| 本次实跑（2026-12-22） | `pnpm typecheck` + `concept-audit` + `ci-test-manifest` + `docs-anchor-test` 四个门 exit 0；另跑 `plugin-v2-test`/`router-eval-test`/`scene-budget-test`/`audit-test`/`four-layer-test`/`scene-chain-test` 六条 = exit 0 |

**派生数口径（#189 纠正 + 2026-12-22 重跑）**：`concept-audit` 报的是 `packages/core/src` 的**文件扫面数**，**既不是「已验证主链数」也不是 CI 子集**（真值 = 该命令当下输出 ⇒ 抄数即腐）。链清单真源 = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs`（双向守卫），拓扑序真源 = `tools/publish-order.mjs` ⇒ 这些派生数不进文档正文。

**形制陷阱**：形制名 = `<功能>-test.mjs`，但 `tools/l3-replay.mjs` **实存**（跑过 exit 0，离线 5 案例）而 `tools/l3-replay-test.mjs` **已删**（`dc53183`）⇒ 照名硬跑必红。`grep -rl upgrade-test.mjs` 会**假命中** `plugin-upgrade-test.mjs`（子串陷阱）⇒ 据此判「CI 断链」= 误判。同族第 3 例：`cf-runner-test.mjs` 已在 `1beae4d`（#64 移除厂商专属件，同批删 `plugins/cfworker.ts` + `packages/cli/builtin/cfworker.ts` + `cf/runner/`）删除，后继链 = `runner-fn-test.mjs`（Runner 协议 + `fn:<name>` 资源闸）⇒ `docs/{,en/}capabilities.md` 的「三档算力」证据段已按此改写。

## 4 类主仓自验直读：已核实存在（不是 0 命中）

主仓直读**合法**（§2 / §4.3），因此这 4 处不是缺口，也不属「引用主仓 ⇒ 打回 + 点名」范围：

- `tools/action-callback-test.mjs` → `join(process.cwd(), "plugins/webapp.ts")`
- `tools/channel-contract-test.mjs` → `join(process.cwd(), "plugins/webapp.ts")`（旧版误记成 `cli/builtin`）
- `tools/webapp-channel-test.mjs` → `join(process.cwd(), "plugins/webapp.ts")`
- `tools/output-webapp-test.mjs` → `join(process.cwd(), "packages/cli/builtin/webapp.ts")`

= **3 处读 `plugins/` + 1 处读 `cli/builtin/`**，不是「1 份 2 落位 × 4 处」。

**没有静默跳过**（#190 唯一待核项，已取证）：4 处都没有 `existsSync` 三元降级——路径直接 `join` 后写进 `config/plugins.json`，由 PluginHost 装载；文件缺失 = 装载失败 + 依赖它的断言必红（`output-webapp-test.mjs` 就数 `web?.send` 与 `caps.stream`，拿不到即红）。反证实验：把 `webapp-channel-test.mjs` 里的路径改成 `plugins/webapp-MISSING.ts` 后真跑 ⇒ **exit 1**（`ERR_MODULE_NOT_FOUND` + `FAIL: SSE 流建立`）⇒ 「1 份缺失 ⇒ 假绿」不成立，**#190 按 §5 判据归 B 案（不立项）**：不在 CI 外的子集里、也不存在两落位内容漂移。

`plugins/` 实存 **2** 个插件（`webapp.ts` + `console.ts`）；两两 md5 同源（webapp `a23a76c3c886285bc260cffa17494164`、console `459e48e7c84491ecd5cbfd123e3f9c8a`），且 `stage-builtin.mjs --check` 已在 ci.yml 作为 byte-parity 步骤常驻 ⇒ 内容漂移会被 CI 拦，不需要再钉路径。

## 已核实的 0 命中 / 已删清单（引用前照抄，别再核查硬跑）

| 引用 | 状态 |
|---|---|
| `test:unit` | **从来不存在**（`package.json` scripts 只有 `daemon` / `cospi` / `docs:dev` / `docs:build` / `docs:preview` / `typecheck`） |
| `tools/upgrade-test.mjs` | **已删**（`a0aafcc`）；`docs/` 命中**只在 `dist/` 构建产物**（`dist/assets/*.js`、`dist/{,en/}upgrade.html`），**不是源码** ⇒ 不构成「文档超前于实现」，且**不可引用** |
| `tools/cf-runner-test.mjs` | **已删**（`1beae4d`，#64 同批删 cfworker 两副本 + `cf/runner/`）⇒ 真后继 = `runner-fn-test.mjs`；`docs/{,en/}capabilities.md` 的「三档算力」行曾把它写成 L2 证据 + 引「DESIGN §25」（DESIGN 只到 §13 = 假锚点），2026-12-22 已改写 |
| 主链 id `4` / `3` / `5` / `7` + 22 处交叉引用 | **0 命中 = 编造**（主仓无 id 登记表；§4.2 只登记模块，不登记 id） |
| `l3:chatui` / `l3:docs-bridge` 类 id | **0 命中 = 编造** ⇒ 不可引用 |

## 落点图要点：链名 / 键名 / id 的落点

- **主链从哪来**：`packages/cli/src/marketresolve.ts` **已实现** = `chainSourcesOf`（三路：`file:` 本地 / `git:` clone / 裸名 npm）+ `mainRepoRoot`（`COSPI_REPO` 优先 → `COSPI_ROOT`）+ `chainGates`（`test:file:<path>` 只查文件存在，**不跑**，零网络）。`tools/marketresolve-test.mjs` = **32 处 `check()`** 且已在 `.github/workflows/ci.yml:122` 登记 ⇒ 「不要第二 resolver」= 硬约束，新链名先查此文件。
- **链完整性判定**（被点名的链名 → 反查源码/登记表，0 命中 ⇒ 拒 + 点名）：**已落地** `packages/core/src/evolveperm.ts` = `chainNames` / `chainResolvable` / `unresolvedChains` / `whitelistComplete`（纯函数、零网络、零具体来源名，过 `concept-audit.mjs`）。`evolve.ts` 硬闸② 调用 ⇒ 缺省 `chains: []` = **fail-closed**（不再把缺脚本记成 `✓ 跳过`）。
- **键名**：`once_key` 唯一索引只在**全等串**上生效（`eq(once_key, key)` + `idx_effects_once`）⇒ 给 `deliver:<ticketId>:<assignmentId>` 加分支段 = 拆 #89 守卫（`ask-panel-test.mjs` 数行数 + `output-channel-test.mjs` 等值断言 + `evolve-test.mjs` 用 `deliver:mr:` 形制）。多产物/多目标由 `report_artifact`（PK `assignment_id, artifact_ref, target`）承载 ⇒ 一产物 N 目标 = N 行互不挤；**#89「同一次派遣 ≤1 行」语义不动**（换键形制会同时拆守卫 + 让 channel 全等查落空 ⇒ 弃）。
- **id 登记表**：**没有**（§4.2 只登记模块）⇒ 改走「引用前先查 0 命中 / 不存在 ⇒ 停下追问，不硬跑」。

## 域速查（不按条数计数）

| 域 | 状态 | 证据 |
|---|---|---|
| Engine / Ticket / 幂等键 | 实存；多目标**已由关联表承载**（2026-12-22） | `schema.ts` `effects.once_key` 唯一索引（全等串匹配）+ 新增 `report_artifact`（PK `assignment_id, artifact_ref, target`）+ `packages/core/src/artifactlink.ts`；`packages/plugin/src/index.ts` `deliver_report` 保留字 |
| 自进化（进化流） | 实存 | `evolve.ts` 四道硬闸（①不可自改 ②自动验收 ③异构互审 ④单票单变更）+ `customChecks`/`runChecks` |
| 自审（`selfdev.ts`） | 实存，不是 0 命中 | `replayCompare`（四形制 + 1.5× 一票否决）/ `replayStats`（better 率 + 误判率）/ `candidateDue` / `checkPatchPaths` / `DENY_PATHS` |
| Trigger / 事件总线 | 实存 | `packages/core/src/subscription.ts` 直接 `submit`；`packages/router/src/tools.ts` |
| 权限 / 调度 | 默认 deny（fail-closed）+ 悬空即拒 = **真**；但这一格抄的五个符号名**不存在** | `grants.ts`：`DefaultPolicy`（缺省 `"deny"`）→ `Grants.allows()`；`ResourceResolver`（`packages/core/src/grants.ts`）= 执行授权唯一闸，`can/filter/idForPath` 都从这里判，未知/悬空资源一律 false。**0 命中**：`deriveGrants`/`missingGrants`/`parsePermissionRequest`/`validateGrant`/`grantFromKv` 与 `packages/core/src/exec/health.ts` 在主仓全 0 命中 ⇒ 别再照抄 |
| 记忆 / 知识 | 实存，但**行内文件与符号名 0 命中** | 真物 = `workspace.ts` 的 `WorkspaceStore`（`putMemory` `:89` 写 `vfs_node` + FTS5；`search` `:223` 与 wiki 两源并查并标 source）+ `wiki.ts`（wiki FTS5 检索）+ `workview.ts`（`WorkView` = 按 grant 过滤的 lower 视图 + 个人可写 upper 层）。**主仓没有 `packages/core/src/memory.ts` 与 `context.ts`**，`memoryKey`/`memorySearch`/`assembleContext` 三个名字 0 命中；`scope:<id>` 只在 `artifactlink.ts` 当私密 scope 键用（缺省不公开），不是「检索面前缀」 |
| 技能 Skill | **Partial** | 注入面 = `packages/cli/src/skills.ts`（`loadSkills` 过滤 → 只把 `resolver.can(person, "skill:<id>", "use")` 通过的项拼进 prompt，无 frontmatter 校验 ⇒ 4 类分类无代码依据）；装载面 = `packages/cli/src/skillstore.ts` 的 `skillSecurityGates`（名形制 + category 必填/词表外拒 + 路径穿越 + 敏感文件 + 明文密钥 + env 声明形制）。**`context.ts` `renderSkill` 不存在**（主仓没有 `context.ts` 这个文件） |
| 市场 / 分发 | 主仓侧实存；**市场仓不在本地** | `marketresolve.ts` 全函数 + `marketresolve-test.mjs`（`file:` 本地 / `git:` clone / loopback 真 HTTP / 裸名 404 降级各有断言） |
| 身份与信任 | 实存，但**行内文件与符号名 0 命中** | `principal.ts`（票面 scope 与预算）+ 身份基座在 `packages/core/src/engine.ts` 起（M14：`identity` 表 provider/external_id → person 多对一 + 一次性认领码 `claimCode` + 解绑即 revoked）。**主仓没有 `identity.ts`**，`kindIdFromSubject`/`samePrincipal`/`subjectMatches` 三个名字 0 命中 |
| 工作区 Workspace | 实存 | `packages/core/src/workspace.ts`（pending 入队）；`packages/core/src/workview.ts`（`WorkView` = 按 grant 过滤的只读 lower 视图 + 个人可写 upper 层）——两处都只是 `file:line`，**不是主链 id**；**主仓没有 `workfile.ts`**（旧格写的 `workfile.ts` 0 命中） |
| 交付 Delivery / Artifact | 关联面**已落地**（2026-12-22）| 新增 `report_artifact` 表（PK `assignment_id, artifact_ref, target`）+ `packages/core/src/artifactlink.ts`（`putArtifactLink`/`listArtifactLinks`/`auditArtifactLinks`/`purgeArtifactLinks`）；`tools/artifactlink-test.mjs` 13 断言；**`once_key` 形状与 4 处引用未改** |
| 文档面（文档=可跑产品面） | **实存且正确** | `docs/{,en/}upgrade.md` 里写的 `l3-replay.mjs` + `typecheck` + `concept-audit` = 与实存口径一致 |
| Storage 缝四接口（Version / Deploy / Cursor / Session，#188） | **2 实（Deploy / Cursor）+ 2 空（Version / Session）** | 见下节三问表 |

## §13 四层 Storage 缝四接口：谁调 / 谁测 / 能否删（#188 落点 3）

| 接口 | 谁调（生产调用方） | 谁测 | 能否删 |
|---|---|---|---|
| `VersionStore`（`stores.ts` / `localstores.ts`：`DirVersionStore`、`GitObjectProvider`） | **有生产调用方（2026-12-23 反查，旧记「零生产 new」作废）**：`engine.ts` 的 `host.asset.stamp()` → `createLocalFace` 注入 `DirVersionStore`；`evolve.ts` 把 `assetManifestStamp` 喂 `checkAssetStamp`（自进化基线档） ⇒ 与 `SessionStore` 不同类 | `four-layer-test.mjs`（三实现全 new 过） | 不是「二选一」候选：删 = 同时拆掉升级与自进化的摘要/回滚面。真僵尸只有 `SessionStore` |
| `DeployStore`（`SqliteDeployStore`） | `packages/cli/src/upgrade.ts`（升级流水线激活留痕）+ `deploy.ts` `Deployer` | `four-layer-test.mjs` | **不可删**：升级主链唯一留痕面（§11 收编项） |
| `CursorStore`（`otlp.ts`，`fileCursorStore` 缺省） | `otlp.ts` `OtlpExporter` 构造参数 | `otlp-test.mjs` | 不可删（三流游标落点） |
| `SessionStore`（`SqliteSessionStore`） | **零生产调用方**（建 `session_meta`/`session_event` 两表，但 `sessionHot` 与四格分层都不调它）：`supervisor.ts` 只 import pi 私有类型；`logsink`/`modelgw`/`router` 的 `.append` 各为其自有契约 | `four-layer-test.mjs`（自建实例自测） | **二选一，不吊着**：接生产写入方 or 声明空缺并删 ⇒ 前置 = #187 四格分层 + #185「session 入链 = 快照制」定案 |

- **`SessionStore ↔ ArtifactLink` 零引用连接**（#185 记为「关联模型建好但无实例化」）：`stores.ts` 与 `artifactlink.ts` 互不 import ⇒ 在写入方归谁定案前，session 整体入链 = 空转链（不可写代码）。
- **资产目录落库形状（#319 / DEC-30/31/32）**：`resource_catalog.path` **写入侧**在 `Grants.syncCatalog`（`packages/core/src/grants.ts`）单向收敛为**仓内相对形**（与 `toAssetRelative()` 同形）；扫描侧 `Resource.path` **保留绝对形**（`packages/cli/src/skills.ts` 的 `toSkillEntry` 靠它 `readFileSync` 直读），`fnResources` 本就相对形，`processor.ts` 注册面是**既定例外**（非文件实体、授权走 `processor:<id>`，不收敛）。消费方 `declCategory`（`isAbsolute(path) ? path : join(stateDir, path)`）、`relResourcePath`、`idForPath`（`toAssetRelative` 归一，对相对形幂等）均兼容。`loadResources`（`packages/core/src/catalog.ts`）形参 `stateDir`（旧 `assetsRoot` 全仓 0 命中），返回值新增 `missing: string[]`——资产树目录（skills/workflows/functions）**不存在**显式留痕、与「存在但为空」可区分（fail-closed 不静默塌空）。台架 = `tools/asset-face-test.mjs` §③。
- **跨机传输并存审计**：`sync.ts` = **事实摘要搬运**（ticket/message/event/ledger/chat 五类行级摘要 + 游标，`sync_record` 唯一键 `(origin_node, entity_type, entity_id, seq)` 幂等，只增不改），**不是**版本对象搬运；§13 同步层三种可同数据 = 版本对象 / 会话检查点 / 审计事件 ⇒ 本仓无「第二条版本对象搬运」，但**已有** `sync_record`（事实摘要）与 `sync_deploy`（deployed 状态面）两张面并存，且 `session_event` 若改用同步面直写就会绕过 #52 那套幂等重放 ⇒ 归 DESIGN §13 新条「同步层的事实面边界」管。
- **410 口径**：410 只存在于**拉取协议 HTTP 面**（`heartbeat` 租约失效，见 DESIGN §5.1 + `openapi.ts`（心跳摘要 + 410 响应；2026-12-23 反查：旧格写的 775/782 两行已漂到别处）+ `exec-live-test.mjs`）；会话层的防双写是 `SqliteSessionStore.assertGeneration` 抛错（`packages/core/src/stores.ts`）+ `sessionHot` 60s 冷却（`packages/core/src/engine.ts`，只推迟不拒绝）⇒ 写「410 拒写」= 误记，两种子会话不得混写。
- **`router_message` 会话键**：PRIMARY KEY `(session_id, seq)`，`session_id` = `(person ?? legacy:<user>):<session>`（**两段**，`packages/router/src/store.ts`）⇒ 「三段复合 `conversationKey:sessionKey:person`」= 误记；#155/156/168 的跨人隔离断言在 `isolation-test.mjs`（404 同形 + 列表滤他人票）与 `acl-test.mjs` 在场且 CI 常跑。
