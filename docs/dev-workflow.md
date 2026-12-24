# 开发流：worktree / 依赖 / 合并触发

> 适用 `packages/*` 与 `plugins/*` 的开发流，agent 与人类同口径。给生成工程的副本在 `packages/cli/templates/AGENTS.md` + `packages/cli/templates/skills/evolve-workflow.md`（那份只写 worker 的派单与四道硬闸）。

## ① 落点：worktree 与主检出**同级**，不进 `runtime/` 也不进 `/tmp`

- 布局 = 主检出 + 它的 worktrees 在同一父目录（例 `~/Projects/cospi` + `~/Projects/cospi.wt/issue-<n>`）。**同级**才成立的理由：`packages/core/src/evolve.ts` 的 `chainRootsOf` 把验收解析根算成 `stateDir` + 本次 worktree + `join(cwd, COSPI_REPO ?? COSPI_ROOT ?? "../cospi")` ⇒ 嵌进主检出树内时第三个根指向**不存在的目录**；`chainAllow` 缺省 = 空 ⇒ **0 命中一律拦**（不是「扫不到就放过」）。
- `cospi wt <id>` 的模板形制用 `WT="$COSPI_ROOT/runtime/worktrees/$ID"`，属主仓**运行时**落点；开发流自己新开的树**一律走同级**，两种落点不要混写。
- 为什么不能落 `/tmp`：`packages/core/src/drift.ts` 的 `classifyIgnored` 把 `worktrees`/`tmp` 的删/留交给 `ticketStage` 查询（缺省不认终态 ⇒ `deletable:false`，"删光"反而被拒）；`isIgnoredFile` 的相对判定是 `!p.startsWith("/")` ⇒ `/tmp` 与 `/private/tmp` 在 macOS 上（`realpath(tmpdir())` = `/var/folders/…`）**永不同键** ⇒ 跨重启必丢。

## ② 派生：一 issue 一 worktree 一 PR，四条件缺一不可

1. **同级落点**（见 ①）。
2. **`--detach`**：用 `-b cospi/<id>` 建分支会和 `repos.json` 的 `default_branch`/已有分支**同键** ⇒ 报 `already registered` / `already used by worktree`；`--detach` 正是为绕开它。
3. **`origin/<branch>` 必须先取回**：`git worktree add` **没有** `--single-branch` 这个选项（那是 `git clone` 的），照抄会直接参数错误；`git clone` 侧同理——`--single-branch` 只取主干 ref。
4. **`fetch` 的写法**：`git fetch --prune origin <refspec>` 会**删掉**所有不匹配该 refspec 的 remote-tracking refs（实测会把 `origin/feat/issue-185-190` 等标成 `[deleted]`）⇒ 要么 `git fetch --prune origin`（不带 refspec），要么显式带上需要的 refspec；起点一律写 `origin/<branch>` 而不是本地 `main`（缺 `origin/<branch>` 时 `RepoFs.baseRef` 会**静默**退化成本地 `main` = 停在派生点 ⇒ 与 PR 目标 0 相关，`merge-base` 与 PR diff 都判不出来，CI 还可能照样绿）。

- 命令面：`git -C <主检出> fetch --prune origin` → `git -C <主检出> rev-parse --verify origin/<branch>`（确认可取回）→ `git -C <主检出> worktree add --detach <主检出的同级目录> origin/<branch>`。
- 主检出**没有 `ref:` 键**（`config/managed.json` 不存在）⇒ `#N` 反查只靠 `git log --grep='#<n>'`（子串，位置无关）与 `--grep='\(#\d+\)$'`（末尾锚），两条都走 `--format=%s`（只看主题）。
- 4 条 `git merge --no-ff` 形制在**无 SHA** 时 3 条 `exit 128`（缺 SHA 在 `SKILL.md` 的 `--from` 里硬编码 ⇒ 无 SHA 恒 3 条崩），带 SHA 则 4/4 合法（`--to` 缺省 = `HEAD`）；`--filter=blob:none` 在 `!fetch --unshallow` 那行与单分支形态互斥。

## ③ 自装自测

- 新树**没有** `node_modules`：`pnpm-workspace.yaml` 只声明 `packages: [packages/*]` ⇒ 主检出的顶层 `node_modules` 与 `packages/*/node_modules` 在新克隆/新 worktree 里都不存在 ⇒ `pnpm install --frozen-lockfile` 是**全量**（`hoistPattern: [esbuild, workerd]` ⇒ 顶层 `node_modules` 非空是常态，别据此判"依赖齐了"）。
- **缺 `node_modules` 拒派**，**装不上 = 不派**：`ERR_PNPM_OUTDATED_LOCKFILE` 时**不自动** `pnpm install`、也不给 `package.json` 补 `@cospi/*` ⇒ 回主检出对账（`tools/ci-test-manifest.mjs` 只双向对账 `tools/*-test.mjs` ↔ `ci.yml`，**不看 `docs/**`** ⇒ 别写「登记 `docs/dev-workflow.md`」这类步骤；`packages/*/test.mjs` 一个都没有 ⇒ 也没有"包级私有测试"要登记）。
- `plugins/*` 改动：`node tools/stage-builtin.mjs && node tools/stage-builtin.mjs --check` 必绿（主仓 → 生成副本的漂移检查，1 处漂移即红）。
- 主仓**不要**新增 `**/packages/**` 这类宽 glob：`config/managed.json` 在主仓**不存在**，`packages/core/src/selfdev.ts` 的 `DENY_PATHS` 全是**精确文件**正则（注释明写 `plugins/`、`docs`、`tools`、`prompt/skill` 允许 ⇒ 没有"目录白名单条目数"可抄），package 之间用 `workspace:*` ⇒ 宽 glob 只会把无守卫的 `packages/{plugin,magpie-plugin}/src` 罩成第二个覆盖面。
- 别写 `tsc:0.29.2`、`72 条链`、`28 包` 这类必腐的**派生数**；要引用链名或计数，先 `node tools/ci-test-manifest.mjs` 与 `node tools/docs-anchor-test.mjs` 取实况。§13 的 4 类扫描链（`skills`/`workflows`/MCP/`functions`）与 4 执行侧（daemon / cron / im_channels / magpie）**不是一回事**，别压缩成「4 类=4 条链」；`**/docs/**` 在主仓 0 命中，只出现在 `docs/capability-audit.md`、`docs/doc-code-drift.md` 这类**当次取证快照**里。

## ④ 合并触发 → 主检出更新

- 建 PR：`gh pr create --base main --head cospi/issue-<n> --title 'test: …' --body-file .github/PULL_REQUEST_TEMPLATE.md`（`--repo` 只在"工作目录不是仓根"或"无 git 仓库"时需要；`--repo` 与 `--head` 互不冲突）。
- 合并：`gh pr merge --squash --delete-branch`（默认 = Squash ⇒ 与 `git revert <sha>` 回滚面 1:1）。
- ` (#N)` 的三种位置（主题中段 / 主题末尾 / `* ` 压缩后）**都**能被 `commitMsgRegex` 与两条 `--grep` 扫到 ⇒ 位置不是拦截点，别写「PR 一律 squash 保 (#N)」这类要求；`^.{0,72}(#\d+)` 缺 `#` 前的边界 `\b` 才会恒 0 命中。要拦中置式就在 `.githooks` 里注入 ` (#N)`，**必须跑在 `commit-msg` 之前**（主仓现在**没有** `commit-msg` 钩子）。
- 合并后主检出处（worktree 侧收口 = `remove --force` + `prune`）：`git -C <主检出> fetch --prune origin` → `git -C <主检出> merge --ff-only origin/main` → `git -C <worktree> worktree prune` → 回主检出 `pnpm install --frozen-lockfile`。
- 两个 `--prune` 各管一半：**`fetch --prune` 删 remote-tracking refs 记录**（不跑 ⇒ 已删分支仍算 0 命中 ⇒ 反查漏扫）；**`worktree prune` 删 worktree 注册**（不跑 ⇒ `already registered` / `already used by worktree` 挡下一次派生；`already exists` 只算 2 形制之一，另一形制是 `missing` ⇒ 4 条件与 4 条 `git merge` 都要跑）。
- worktree 在 `gh pr merge --squash --delete-branch` 后**不会**自动前进；`git -C <worktree> pull` 在 `--detach` 下**根本不动** ⇒ 必须显式把 detached HEAD 与 index 一起快进到远端主干。

## 验证

- `pnpm typecheck`（= `tsc --noEmit -p .`；`npx tsc` 会拿到旧 TypeScript ⇒ TS5023 假红，`tsc -p <子包>/tsconfig.json` 直接 TS5058 = 该文件不存在）
- `pnpm --filter @cospi/webview --dir . exec tsc --noEmit`（先 `pnpm --filter @cospi/webview --dir . --no-frozen-lockfile install`；**不带 `--dir .` 会打到全局 `bin/` 那份** ⇒ 静默跑另一份安装的代码；且 `--filter @cospi/<name> exec` 在 `<name>/` 目录下不加 `--dir .` 会**静默 0 检查**，不是"扫不到=红"）
- `git log --grep='#<n>'` + `git log --perl-regexp --grep='\(#\d+\)$'`（主检出无 `ref:` 键 ⇒ 只作**手动核对**）
