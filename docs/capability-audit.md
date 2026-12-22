# 能力清单审计（12 域 · 2026-12-22 代码/测试取证版）

**口径**：只有「代码**或**测试有证据」才算已实现。README / DESIGN / 市场货架描述**不算**。

**取证时点**：HEAD `bae4c5f`。

## 全仓扫描基线（跑过且绿的，才算起点）

| 检查 | 结果 |
|---|---|
| `pnpm typecheck`（`tsc --noEmit -p .`） | 无报错 |
| `node tools/concept-audit.mjs` | clean（44 files scanned） |
| `tools/*-test.mjs` | **117 个，117 exit 0 / 0 红**（另 12 个 `tools/*.mjs` 为 helper / `build-packages` / `bump-version` / `concept-audit` / `l3-replay` / `market-live` / `marketresolve` / `plugin-e2e` / `plugin-module` / `plugin-static` / `skill-category` / `template`，不是独立链） |

**形制陷阱**：形制名 = `<功能>-test.mjs`，但 `tools/l3-replay.mjs` **实存**（跑过 exit 0，离线 5 案例）而 `tools/l3-replay-test.mjs` **已删**（`dc53183`）⇒ 照名硬跑必红。`grep -rl upgrade-test.mjs` 会**假命中** `plugin-upgrade-test.mjs`（子串陷阱）⇒ 据此判「CI 断链」= 误判。

## 4 类主仓自验直读：已核实存在（不是 0 命中）

主仓直读**合法**（§2 / §4.3），因此这 4 处不是缺口，也不属「引用主仓 ⇒ 打回 + 点名」范围：

- `tools/action-callback-test.mjs:66` → `join(ROOT, "plugins/webapp.ts")`
- `tools/channel-contract-test.mjs:217` → `join(ROOT, "packages/cli/builtin/webapp.ts")`
- `tools/webapp-channel-test.mjs:63` → `join(ROOT, "plugins/webapp.ts")`
- `tools/output-webapp-test.mjs:56-61` → 两处**都**取（且带 `existsSync` 三元降级）

`plugins/` 实存 **2** 个 webapp.ts（`webapp.ts` + `console.ts`）；`plugins/webapp.ts` 与 `packages/cli/builtin/webapp.ts` 的 **md5 同为 `a23a76c3c886285bc260cffa17494164`**（逐字节同源）⇒ 「4 副本」= **2 文件 2 形制**，不是 4 份可各改的清单。

## 已核实的 0 命中 / 已删清单（引用前照抄，别再核查硬跑）

| 引用 | 状态 |
|---|---|
| `test:unit` | **从来不存在**（`package.json` scripts 只有 `daemon` / `cospi` / `docs:dev` / `docs:build` / `docs:preview` / `typecheck`） |
| `tools/upgrade-test.mjs` | **已删**（`a0aafcc`）；`docs/` 命中**只在 `dist/` 构建产物**（`dist/assets/*.js`、`dist/{,en/}upgrade.html`），**不是源码** ⇒ 不构成「文档超前于实现」，且**不可引用** |
| 主链 id `4` / `3` / `5` / `7` + 22 处交叉引用 | **0 命中 = 编造**（主仓无 id 登记表；§4.2 只登记模块，不登记 id） |
| `l3:chatui` / `l3:docs-bridge` 类 id | **0 命中 = 编造** ⇒ 不可引用 |

## 落点图要点：链名 / 键名 / id 的落点

- **主链从哪来**：`packages/cli/src/marketresolve.ts` **已实现** = `chainSourcesOf`（三路：`file:` 本地 / `git:` clone / 裸名 npm）+ `mainRepoRoot`（`COSPI_REPO` 优先 → `COSPI_ROOT`）+ `chainGates`（`test:file:<path>` 只查文件存在，**不跑**，零网络）。`tools/marketresolve-test.mjs` = **32 处 `check()`** 且已在 `.github/workflows/ci.yml:122` 登记 ⇒ 「不要第二 resolver」= 硬约束，新链名先查此文件。
- **链完整性判定**（被点名的链名 → 反查源码/登记表，0 命中 ⇒ 拒 + 点名）：**已落地** `packages/core/src/evolveperm.ts` = `chainNames` / `chainResolvable` / `unresolvedChains` / `whitelistComplete`（纯函数、零网络、零具体来源名，过 `concept-audit.mjs`）。`evolve.ts` 硬闸② 调用 ⇒ 缺省 `chains: []` = **fail-closed**（不再把缺脚本记成 `✓ 跳过`）。
- **键名**：`once_key` 唯一索引只在**全等串**上生效（`eq(once_key, key)` + `idx_effects_once`）⇒ 给 `deliver:<ticketId>:<assignmentId>` 加分支段 = 拆 #89 守卫（`ask-panel-test.mjs:115` 数行数 + `output-channel-test.mjs:369/374` 等值断言 + `evolve-test.mjs:258-259` 用 `deliver:mr:` 形制）。多产物/多目标由 `report_artifact`（PK `assignment_id, artifact_ref, target`）承载 ⇒ 一产物 N 目标 = N 行互不挤；**#89「同一次派遣 ≤1 行」语义不动**（换键形制会同时拆守卫 + 让 channel 全等查落空 ⇒ 弃）。
- **id 登记表**：**没有**（§4.2 只登记模块）⇒ 改走「引用前先查 0 命中 / 不存在 ⇒ 停下追问，不硬跑」。

## 12 域速查

| 域 | 状态 | 证据 |
|---|---|---|
| Engine / Ticket / 幂等键 | 实存；多目标**已由关联表承载**（2026-12-22） | `schema.ts` `effects.once_key` 唯一索引（全等串匹配）+ 新增 `report_artifact`（PK `assignment_id, artifact_ref, target`）+ `packages/core/src/artifactlink.ts`；`plugin/index.ts:431` `deliver_report` 保留字 |
| 自进化（进化流） | 实存 | `evolve.ts` 四道硬闸（①不可自改 ②自动验收 ③异构互审 ④单票单变更）+ `customChecks`/`runChecks` |
| 自审（`selfdev.ts`） | 实存，不是 0 命中 | `replayCompare`（四形制 + 1.5× 一票否决）/ `replayStats`（better 率 + 误判率）/ `candidateDue` / `checkPatchPaths` / `DENY_PATHS` |
| Trigger / 事件总线 | 实存 | `subscription.ts:236` 直接 `submit`；`router/tools.ts:79` |
| 权限 / 调度 | 默认 deny（fail-closed）+ 悬空即拒 | `grants.ts`（`deriveGrants`/`missingGrants`/`parsePermissionRequest`/`validateGrant`/`grantFromKv`）；`exec/health.ts` 复用 `deriveGrants` |
| 记忆 / 知识 | 实存 | `core/memory.ts`（4 层 + `memoryKey`/`memorySearch`，`scope:<id>` 前缀 = 检索面 0 命中 0 token）；`context.ts:49-64` `assembleContext` |
| 技能 Skill | **Partial** | `context.ts:30-45` `renderSkill` 只做 frontmatter 存在性 + 正文非空 ⇒ 4 类分类无代码依据，Validator 缺 0 命中拦截 |
| 市场 / 分发 | 主仓侧实存；**市场仓不在本地** | `marketresolve.ts` 全函数 + `marketresolve-test.mjs`（`file:` 本地 / `git:` clone / loopback 真 HTTP / 裸名 404 降级各有断言） |
| 身份与信任 | 实存 | `principal.ts` + `identity.ts`（`cospi:who{kind,id}` + 三跳 + `kindIdFromSubject`/`samePrincipal`/`subjectMatches`） |
| 工作区 Workspace | 实存 | `workspace.ts:162-167`；`workfile.ts:36-42`（四道闸 = `file:line`，**不是主链 id**） |
| 交付 Delivery / Artifact | 关联面**已落地**（2026-12-22）| 新增 `report_artifact` 表（PK `assignment_id, artifact_ref, target`）+ `packages/core/src/artifactlink.ts`（`putArtifactLink`/`listArtifactLinks`/`auditArtifactLinks`/`purgeArtifactLinks`）；`tools/artifactlink-test.mjs` 13 断言；**`once_key` 形状与 4 处引用未改** |
| 文档面（文档=可跑产品面） | **实存且正确** | `docs/{,en/}upgrade.md:43/:59` 的 `l3-replay.mjs` + `typecheck` + `concept-audit` = 与实存口径一致 |
