# AGENTS.md —— 数字员工工程开发契约

> 本文件是工程的**开发规范真源**（本地 coding agent 与 IM 自动开发 worker 共用）。改规范 = 改本文件 + 走 MR。受 `config/managed.json` 哈希保护：手工改写后升级不会覆盖。

## 1. 工程结构契约

- 顶层白名单（`cospi.json` manifest 的 `topLevel`，真源 = `@cospi/cli` 的 `TOP_LEVEL_WHITELIST`）共 9 项：`hooks/`、`skills/`、`workflows/`、`config/`、`workspaces/`、`plugins/`、`functions/`、`tests/`、`bundles/`。**不要在顶层新建未声明目录**（`assets/`、`workers/` 不在名单内）；新资源先归位到既有目录。
- `runtime/` 三区**不进 git**：常驻（`sessions/`、`logs/`、`cache/`、`wiki/`）、半持久 `worktrees/<ticket_id>/`、一次性 `tmp/<ticket_id>/`（0700，终态即删）。
- 密钥不进 git：`.gitignore` 的密钥面**派生**自 `@cospi/core` 的敏感文件清单（`SENSITIVE_GLOBS`，唯一真源；本文件不抄清单）。配置里密钥一律写 `"env:VAR"` 引用，缺失即 fail-closed。
- 写入走 `PathGuard`（逻辑相对路径；拒绝绝对路径、`..`、symlink 逃逸）；票只能写自己的 `worktrees/<ticket_id>/` 与 `tmp/<ticket_id>/`。
- 依赖与锁文件：保留工程根目录的 lockfile（`package-lock.json` / `pnpm-lock.yaml`）入库；`@cospi/*` 与工程依赖按锁步精确版本维护，不要单独升级某一个 `@cospi/*` 包。

## 2. 概念主链（五词，别再造词）

- `Event`（trigger_msg：事件入过滤队列，source: manual|webhook|cron|domain|watchdog|channel）→ `Trigger`（两级过滤入队）→ `Ticket`（唯一任务单元）→ `Assignment`（一次执行派遣：执行体含本地/VM/L2 Runner/外部/human）→ `Stage`（`stage_history` 状态推进流水）→ `Effects`（幂等出站副作用，`once_key` 去重）；交付侧 `Report(+ledger)`（交付报告与台账）。库内落账名词以 `assignment` / `stage_history` / `effects` 表为准，别再造词。

其余都是修饰词：skill=注入上下文的说明、MCP=外部 tool 来源、hook=事件订阅、plugin=装载代码的容器、channel=event source+回推、workspace=按 person 的数据目录。**资源目录四处**（一次扫描 = `loadResources`，返回集就是这四类）：`skills/`（递归 `*.md`）、`workflows/<name>/`（`WORKFLOW.md`|`workflow.json`）、`config/mcp.json`、`functions/<name>/`（`function.json` + 入口）。hook 由订阅面自扫、plugin 由装载面自扫，不走这条。**新东西先归位**：它是 event source、执行体，还是 tool？三者不沾就不加。**概念预算**：+1 必须并 1。

## 3. 插件、技能与扩展规范

- **Daemon 插件（plugin v2）**：`plugins/<name>/`（或单文件 `plugins/<name>.ts`），默认导出 `setup(api: PluginApi, config)`。
  - `permissions` 白名单硬闸（未声明即抛；**不给 `permissions` 时沿用 v1 缺省组 `submit / cron / channel / trigger`**）：合法集 = 老 12 词（`channel / cron / effect / events / exec / http / knowledge / log_sink / pi_extension / submit / sync / trigger`）**加七域**（`event / trigger / ticket / executor / report / env / model`）。**新代码写域词**，老词表照旧有效（`LEGACY_PERMISSION_MAP` 零迁移）；`role` 走角色模板 `ROLE_DOMAINS`（`tool` 模板不含 `model` 域 ⇒ 想调模型要显式加 `model`）。清单真源 = `packages/core/src/perms.ts`（`PERMISSIONS` / `DOMAINS` / `ROLE_DOMAINS`），别在这里抄一份。
  - `requires` / `provides`：依赖拓扑装载，`api.deps` 取已装载服务；依赖失败子树显式失败；
  - 本地开发支持相对/绝对路径直接引入；已发布包名引用走工程 `node_modules`（如 `@cospi/magpie-plugin`），绝不依赖源码仓路径；
  - 日常管理：`npx @cospi/cli plugin market|inspect|install|enable|disable|remove|list`。
- **Skill 商店**：`npx @cospi/cli skill market|inspect|install|update|remove|list`，落盘 `skills/` 并登记 `config/skills.lock.json`（整目录 sha256 校验，只含指示文档、不执行脚本）。
- **MCP 与 magpie 分工**：让外部 MCP 客户端调 cospi 走 daemon HTTP `POST /v1/mcp`（唯一面；客户端片段 `docs/mcp.example.json`：url 形 + Bearer 票面）；`config/mcp.json` 只登记平台自己用的外部 MCP 资源；让 magpie 管理 cospi 实例走 magpie 侧插件 `@cospi/magpie-plugin`（Agents 页写 `~/.cospi/magpie.json` + page 加载 cospi 面板）。
- **L2 固化函数与 ACP**：平台中立固化函数放 `functions/`（`npx @cospi/cli fn / runner`）；本地 IDE 接入走 `npx @cospi/cli acp`（仅限本机 stdio，跨机协同走 `agent-mesh` 插件）。

## 4. Hooks 与 workflow 规范

- `hooks/<name>/`：`HOOK.md`（frontmatter：`name`、`events`、`schedule`、`permissions`）+ `handler.ts`。
- handler 签名 `(event, ctx)`：`ctx` 只含已声明能力 + `AbortSignal`；**超时后写口物理封锁**，别在超时后补写。
- `schedule`：`@every 30s|5m|1h` 或 5 段 cron（分 时 日 月 周）；声明 `schedule` 必须持有 `cron` 权限；occurrence 幂等（重叠跳过）。
- `workflows/<name>/`：文件夹承载（`WORKFLOW.md` 或 `workflow.json`）；cron 由 workflow/hooks 承载，不另立调度概念。

## 5. 安全红线（碰 = 硬拦）

- **不可自改清单**：真源 = `@cospi/core` 的 `selfdev.ts` 里那份 `DENY_PATHS`（正则数组 + `checkPatchPaths` 的词法规范化 ⇒ `./`、`../` 绕不过）。**本文件不抄清单**——抄一份 = 第二份真源，改代码不会回流文档（此前这段抄的旧清单就漏了 cli `routes`/`audit`/`lock` 等条目）⇒ 判"能不能自改"一律读 `DENY_PATHS`，别信这里的副本。改动一律人工合并。
- **敏感文件清单**同款纪律：真源 = `@cospi/core` 的 `secrets.ts` 里那份 `SENSITIVE_PATTERNS`（`re` 给运行时判定，`globs` 派生 `.gitignore` 与 pre-commit 的名字闸 ⇒ 一处加条目，三处自动跟上）。判"什么算密钥文件"一律读 `isSensitivePath` / `SENSITIVE_GLOBS`，别在这里抄副本（#242 的现场就是 `.gitignore` 手抄漏了 `principals.json`/`oauth.json`/`credentials.json`，引导态与 CI 的提交面因此零防线）。`cospi doctor` 会跑 `checkUnignoredSecrets` 把「清单漂了」报出来。
- 不写明文密钥；不给执行体发宿主管理凭据（worker 用窄作用域 token）；`dryrun=plan` 阶段工具层物理只读。
- `packages/core` 零具体来源名（禁词 CI 扫描：feishu/qqbot/telegram/deepwiki/openclaw/webapp/hooks）；平台对接写成插件，不进核心。

## 6. 提交前必跑验收

在工程根目录统一使用 `npx @cospi/cli <命令>`（pnpm 可用 `pnpm exec cospi`）：

```bash
npx @cospi/cli doctor                 # 即 cospi doctor：根/配置/进程/库/依赖自检
npx @cospi/cli hooks doctor           # 即 cospi hooks doctor：悬空订阅体检
npx @cospi/cli audit                  # grant-audit：悬空授权 / 暂存删资源 / 缺真源清单（纯读，pre-commit 同款）
npx @cospi/cli plugin inspect <name>  # 插件测试（自检）：改了 plugins/、hooks/ 时必跑
```

破坏性四档：`readonly / artifact / reversible / irreversible`——落分支=artifact；并主干/发版/改生产配置=irreversible，必须 dry-run + 人批。**绝不自动合并主干**。
