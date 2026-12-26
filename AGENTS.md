# AGENTS.md —— cospi 主仓开发契约

> 本文档面向在 `cospi-agent/cospi` 仓库内工作的本地 coding agent 与人类开发者。改规范 = 改本文件 + 走 PR/MR；生成给用户数字员工工程的模板位于 `packages/cli/templates/AGENTS.md`。

## 1. 仓库形态与运行契约

- **技术栈**：Node.js ≥ 23.6、TypeScript（源码零构建直跑）、pnpm monorepo、SQLite（`node:sqlite`）+ Drizzle。
- **包布局**：锁步发布的 `@cospi/*` 包(个数 = 派生数,不抄;增删包 = 同处改 `PUBLISH_ORDER` + `build-packages.mjs` 两份)。发布拓扑序的**唯一真源 = `tools/publish-order.mjs` 的 `PUBLISH_ORDER`**，本文件与其它文档一律引用指针、不重抄清单（重抄 = 第二份真源，改一处必漏另一处）。
- **主仓内置插件**：`plugins/` 仅保留与内核同生命周期的 `webapp` 与 `console`；其余渠道/集成/算力插件均归 `cospi-agent/marketplace`，不再回流主仓。
- **外部生态仓库**：
  - `cospi-agent/marketplace`：官方插件与 L2 Runner 后端市场；
  - `cospi-agent/skills`：官方只读技能商店（只含指示文档，不执行脚本）；
  - `cospi-agent/templates`：官方 Starter Kit 模板索引仓。

## 2. 架构红线与概念宪法（见 `docs/DESIGN.md`）

- **五词概念链**：`Event → Trigger → Ticket → Executor → Report(+ledger)`。新能力先归位到 `EventSource / Executor / Tool / Storage` 四条缝；概念预算 `+1` 必须并 `1`。
- **`packages/core` 零具体来源名**：文件名与内容不得出现 `feishu / qqbot / telegram / deepwiki / openclaw / webapp / hooks` 等产品/来源词（`tools/concept-audit.mjs` 硬拦）。
- **四次合并不可破坏**：清单见 `docs/DESIGN.md` §2「四次合并（不变量）」——本文件不重抄，判「有没有破坏」以 DESIGN 那段为准。
- **边界裁定**：
  - MCP 接入推荐走 magpie，cospi 不自建 MCP 商店，只维护 daemon HTTP `POST /v1/mcp` 单一工具面（无状态，登记表见 DESIGN §4.2；#151 起不再有第二面，也不维护第二份清单）；
  - ACP 仅限本地 stdio（`cospi acp`），不扩展远端；跨机协同统一走 `agent-mesh` 插件；
  - L2 轻量沙箱与固化函数（`functions/`、`cospi fn/runner`）保持平台中立，具体厂商后端一律进 marketplace；
  - 缺 `cospi.json` 直接报错（fail-closed），不回退兼容。

## 3. 安全、凭据与不可自改清单

- **凭据不进仓**：`.env*`（除 `.env.example/.sample/.template`）、`*.secret`、`*.pem`、`*.key` 均在 `.gitignore`；配置里统一使用 `"env:VAR"` 引用，缺失即 fail-closed。
- **不可自改清单**：唯一真源 = `packages/core/src/selfdev.ts` 的 `DENY_PATHS`（正则数组，按路径前缀硬拦）。本文件**不重抄**条目——曾经只列 engine/db/selfdev/principal/otlp + modelgw `auth/oauth` + `archive` + `workflows`，比代码里的真源少 `grants`/`perms`/`schema`/`paths`/`subscription`/`events`/`catalog`/`workview`/`evolve`/`drift`/`runtime`/`secrets` 与 cli `routes`/`audit`/`lock`，照抄本文件判断就会漏拦 ⇒ 判「能不能自改」一律读 `DENY_PATHS`（含 `checkPatchPaths` 的词法规范化，`./`、`../` 绕不过）。
- **发布包装载边界（#69）**：`@cospi/<name>` 与包名引用的 `module` 解析只认随包 `builtin/`、`stateDir/plugins/` 与项目 `node_modules`（`createRequire(stateDir)`），不得依赖仓库源码路径。

## 4. 发布、升级与依赖锁版纪律（#70/#71/#72/#73）

- **发布语义**：npm 包使用数字 semver 锁步 `patch+1`；GitHub Release/tag 使用日期名 `vYYYY.MM.DD[.N]`。仅改文档/规范时在 commit message 加 `[skip-release]`。
- **依赖精确锁版（#73）**：仓库各 `packages/*/package.json`、发布产物（`tools/build-packages.mjs`）以及 `cospi create` 生成工程的依赖（含 `@cospi/*` 与第三方子依赖）目标为精确版本（不写 `^`/`~`），CI 强制 `pnpm install --frozen-lockfile`。
- **升级链路（#72）**：以发布态 `npx @cospi/cli@latest upgrade` 为用户主路径，复用 `applyManagedFiles`（`config/managed.json`）、`backup/restore`、`doctor` 与 SQLite 加法迁移纪律。

## 5. 文档与代码修改规范

- **CLI 文档口径**：对外文档统一写 `npx @cospi/cli <命令>`（或明确前提下的 `pnpm exec cospi`），不写不存在的 `npx cospi`，源码开发口径明确区分 `node packages/cli/src/main.ts`。
- **图示与双语**：架构图与流程图优先用 Mermaid，重要文档保持中英双语同步。
- **PR 文档影响门禁**：PR 模板（`.github/PULL_REQUEST_TEMPLATE.md`）必填 `docs:impact`（列出受影响的文档路径或 `§` 锚点）或 `docs:none`（附具体理由）。CI 通过 `tools/docs-impact-gate.mjs` 硬拦：diff 命中 `packages/*/src/**` 但未命中 `docs/**` 且无有效 `docs:none` 时直接判红。
- **能力矩阵生成物**：易变的包拓扑序、插件 manifest/inspect 能力面、CLI 命令注册表、Engine 状态转移表、Drizzle `schema.ts` 表结构、MCP 工具清单、控制面板 Tabs 与 CI 测试链一律由 `tools/gen-capabilities.mjs` 抽取生成至 `docs/capabilities.generated.md`（CI 用 `tools/gen-capabilities-test.mjs` / `--check` 守卫零漂移）。手写文档只引生成物锚点，禁止手抄派生数字。
- **测试即规格**：`docs/capabilities.md` 与 `docs/en/capabilities.md` §A 的每条已实现能力，以及文档里的 `test:` / `spec:` 锚点，必须命中 CI 登记的测试台架或 `docs/capabilities.generated.md` 锚点（`tools/docs-anchor-test.mjs` 硬拦）。
- **漂移台账例行清账**：`docs/doc-code-drift.md` 维护为有状态任务表（含 `owner / 判定(真缺口|假引用|已修) / issue`），每周开单批量收口；PR 检出的新漂移由 `.github/workflows/docs-drift-comment.yml` 在 PR 评论自动追加模板行。
- **README 分层**：仓库 `README.md` / `README.zh-CN.md` 与组织主页只放稳定承诺（一句话定位 + 架构图 + 官方生态仓库表 + 快速开始），易变的包清单与能力矩阵挪到文档站并由生成物填充。
- **代码复审收敛标准**：只在同时满足「公开接口可触发 + 隔离/数据正确性后果 + 改动小」时开缺陷单；其余只注释已知边界，避免无休止返工。

## 6. 提交前必跑验收

```bash
pnpm typecheck
node tools/concept-audit.mjs          # 输出 = packages/core/src 扫面数，不是「已验证主链数」
node tools/cpal-test.mjs              # 包间依赖方向：不成环、不反向、不未声明
node tools/ci-test-manifest.mjs       # 测试链 ↔ ci.yml 双向登记：漏登与悬空引用双向判红
node tools/gen-capabilities.mjs --check # 能力事实矩阵生成物与代码真源一致
node tools/docs-anchor-test.mjs       # 文档锚点/生成物锚点/可执行规格/行号/计数对账，0 命中即红
node tools/spec-anchor-test.mjs       # § 锚点 0 命中 / en↔zh 镜像 / 字面量计数（改文档=唯一拦截点）
node tools/docs-impact-test.mjs       # PR 文档影响门禁单测
# 抄了链名/扫描数时另外手动跑：`git log --grep='#<n>'` + `git log --perl-regexp --grep='\(#\d+\)$'`（主检出没有 ref: 键）
# 改动对应模块时运行对应 tools/*-test.mjs，发布相关改动必跑：
node tools/release-pipeline-test.mjs
```

**口径纪律**：文件数 / 测试链数 / 拓扑序都是**派生数**，写进契约文本就一定会腐（同样适用于 tab 数、目录白名单条目数、权限词表长度这类派生数）——`concept-audit` 报的 `N files scanned` 是 `packages/core/src` 扫面数（**不是**「已验证主链数」，也不是 CI 子集），`tools/*-test.mjs` 条数由 `tools/ci-test-manifest.mjs` 与 `.github/workflows/ci.yml` 双向对账。引用链名或 id 前先反查这两处真源，0 命中 = 假引用，停下追问。**取证记录类文档**（`docs/capability-audit.md` 与 `docs/doc-code-drift.md` 是同性质快照）里的数字、符号名与裁定**只作当次取证记录，不作依据**——引用前先回代码反查；**文档里也不写行号引用**（形如「文件名:行号」的反引号引用 ⇒ 行号必腐，只写「文件路径 + 符号名」，`tools/docs-anchor-test.mjs` 会把带行号的引用判红）：里面的行号与符号名会随代码漂移，引用前一律先回代码反查（2026-12-23 那批反查就揪出 `docs/capability-audit.md` 里一整批标着"实存"、真物却是 0 命中的符号名，已就地改正）。

## 7. 开发流（worktree / 依赖 / 合并触发 / 主检出更新）

细则 + 实测命令见 `docs/dev-workflow.md`（中英镜像 `docs/en/dev-workflow.md`）。四条：

- **一任务一 issue → 一 worktree → 一分支 → 一 PR**；PR 标题带 `#<issue>`。主检出**没有 `ref:` 键**（`config/managed.json` 不存在）⇒ `#N` 反查只靠 `git log --grep='#<n>'`（子串，位置无关）与 `--grep='\(#\d+\)$'`（末尾锚）两条形状；默认合并类型 = **Squash**（`gh pr merge` 不带 `--merge` 即落 `* <subject> (#N)`）⇒ 位置不是拦截点，别写「PR 一律 squash 保 (#N)」。
- **worktree 与主检出同级**（例 `~/Projects/cospi` + `~/Projects/cospi.wt/`）：**不进 `runtime/`、不进 `/tmp`**。`evolve.ts` 的 `chainRootsOf` 算 `stateDir` + 本次 worktree + `join(cwd, COSPI_REPO ?? COSPI_ROOT ?? "../cospi")` ⇒ 嵌进主检出树内会让第三个解析根指向**不存在的目录**（`chainAllow` 缺省为空 ⇒ 0 命中一律拦）；`drift.ts` 的 `classifyIgnored` 只把**以 `/` 开头的仓内相对路径**里的 `(runtime/)?(worktrees|tmp)/` 判成 `worktrees-tmp`，`isIgnoredFile` 的相对判定 `!p.startsWith("/")` ⇒ 落 `/tmp` 或 `/private/tmp` 的**不算仓内** ⇒ 跨重启必丢。
- **自装自测**：新树 `pnpm install --frozen-lockfile`（`packageManager` 已钉 pnpm 12.16.1；`resolution-mode=time-based` 会让非 `--frozen` 安装重解析 semver 范围 ⇒ 同 lockfile 两个 worktree 可以解析出两套子依赖）；**装不上 = 不派**，回主检出对账。派生用 `git worktree add --detach <同级路径> origin/<branch>`——**`worktree add` 没有 `--single-branch` 选项**（那是 `git clone` 的，照抄直接参数错误）；`--detach` 绕开 `cospi/<id>` 与 `repos.json` 的 `default_branch` 同键；起点先 `git -C <主检出> fetch --prune origin`（**带 refspec 的 `--prune` 会删掉不匹配的 remote-tracking refs**，实测删掉 `origin/feat/issue-185-190`）再 `rev-parse --verify` 确认 `origin/<branch>` 可取回，缺它 `RepoFs.baseRef` 会**静默**退化成本地 `main`（停在派生点 ⇒ 与 PR 目标 0 相关，`merge-base` 与 PR diff 都判不出来，CI 还可能照样绿）。
- **合并后主检出处**：`fetch --prune origin` → `git -C <主检出> merge --ff-only origin/main` → `git -C <worktree> worktree prune` → 回主检出 `pnpm install --frozen-lockfile`。**两条 `--prune` 都要**：`fetch --prune` 删 remote-tracking ref 记录（漏了就 0 命中 = 漏扫），`worktree prune` 删 worktree 注册（漏了 `already registered` / `already used by worktree` / `missing` 挡下一次派生）。
- **不要新增 `**/packages/**` 这类宽 glob**：`config/managed.json` 在主仓**不存在**（`packages/core/src/selfdev.ts` 的 `DENY_PATHS` 是**精确文件**正则，注释明写「其余路径（`plugins/`、`docs`、`tools`、`prompt/skill`）允许」）⇒ 主检出根本没有目录白名单可"重抄"，宽 glob 只会把无守卫的 `packages/{plugin,magpie-plugin}/src` 罩成第二个覆盖面；package 之间用 `workspace:*`，`packages/*/test.mjs` **0 个** ⇒ 包级私有测试不受 `ci-test-manifest` 管辖，"登记"这条只对 `tools/*-test.mjs` ↔ `ci.yml` 成立。

`.githooks/` 三件：`prepare-commit-msg`（注入 ` (#N)`；若将来新增 `commit-msg` 做 `(#\d+)` 校验，判定必须从**整条主题**取，`^.{0,72}(#\d+)` 缺 `#` 前边界 `\b` 会恒 0 命中）、`pre-commit`（跑 §6 那 4 项 + `--frozen-lockfile`）、`post-merge`（`fetch --prune` 与 `worktree prune` 两条一起做）。`git config core.hooksPath .githooks` **只对当前仓生效**，`git clone` 不带 hooks ⇒ 新机器/新 worktree 手动配，主仓没有自动 `hooks doctor`。`pnpm exec <bin>` 的 PATH 第一位是全局 `bin/`（那里**也有** `packages/*` 的 `*-test.mjs`）⇒ 用 `--dir <主检出>` 或 `cd <主检出> &&` 显式传根目录；`tsc -p <子包>/tsconfig.json` 与 `tsc -p .` 不等价（前者解析不到主根的 `tsconfig.base.json` ⇒ 红可能只是假红）。
