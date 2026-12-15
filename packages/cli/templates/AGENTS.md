# AGENTS.md —— 数字员工工程开发契约

> 本文件是工程的**开发规范真源**（本地 coding agent 与 IM 自动开发 worker 共用）。改规范 = 改本文件 + 走 MR。

## 1. 工程结构契约

- 顶层白名单（`cospi.json` manifest）：`hooks/`、`skills/`、`workflows/`、`config/`、`workspaces/`、`plugins/`。**不要在顶层新建目录**；新资源类型先归位到这六类之一。
- `runtime/` 三区**不进 git**：常驻（`sessions/`、`logs/`、`cache/`、`wiki/`）、半持久 `worktrees/<ticket_id>/`、一次性 `tmp/<ticket_id>/`（0700，终态即删）。
- 密钥不进 git：`daemon.secret`、`*.secret` 都在 `.gitignore`；配置里密钥一律写 `"env:VAR"` 引用，缺失即 fail-closed。
- 写入走 `PathGuard`（逻辑相对路径；拒绝绝对路径、`..`、symlink 逃逸）；票只能写自己的 `worktrees/<ticket_id>/` 与 `tmp/<ticket_id>/`。

## 2. 概念主链（五词，别再造词）

`Event{source: manual|webhook|cron|domain|watchdog|channel}` → `Trigger`（筛选开不开票）→ `Ticket`（唯一任务单元）→ `Executor`（带 caps 的执行体，含 human）→ `Report`（+ ledger 两本账）。

其余都是修饰词：skill=注入上下文的说明、MCP=外部 tool 来源、hook=事件订阅、plugin=装载代码的容器、channel=event source+回推、workspace=按 person 的数据目录。**新东西先归位**：它是 event source、executor，还是 tool？三者不沾就不加。**概念预算**：+1 必须并 1。

## 3. 插件开发规范（plugin v2）

- 一个插件 = `plugins/<name>/`（或单文件 `plugins/<name>.ts`），默认导出 `setup(api: PluginApi, config)`。
- `permissions` 白名单硬闸（未声明即抛）：`channel / cron / effect / events / exec / http / knowledge / submit / trigger`。
- `requires` / `provides`：依赖拓扑装载，`api.deps` 取已装载服务；依赖失败子树显式失败。
- 面：`api.submit` 派单、`api.every` 崩溃安全定时、`api.channel` 渠道注册、`api.http` 自有路由（`/v1/plugin/<name>/…`）、`api.trigger` 事件入过滤队列、`api.onEvent` 事件订阅（与 hook 同一根总线）、`api.effect`/`onEffect` 幂等出站、`api.log`。
- 装载/卸载：`cospi plugin install <path|url>`、`remove`、`enable`/`disable`、`inspect`；升级保留旧版本可回滚。

## 4. Hooks 与 workflow 规范

- `hooks/<name>/`：`HOOK.md`（frontmatter：`name`、`events`、`schedule`、`permissions`）+ `handler.ts`。
- handler 签名 `(event, ctx)`：`ctx` 只含已声明能力 + `AbortSignal`；**超时后写口物理封锁**，别在超时后补写。
- `schedule`：`@every 30s|5m|1h` 或 5 段 cron（分 时 日 月 周）；声明 `schedule` 必须持有 `cron` 权限；occurrence 幂等（重叠跳过）。
- `workflows/<name>/`：文件夹承载（`WORKFLOW.md` 或 `workflow.json`）；cron 由 workflow/hooks 承载，不另立调度概念。

## 5. 安全红线（碰 = 硬拦）

- **不可自改清单**（`selfdev.ts` DENY_PATHS）：engine/db/selfdev/principal/otlp、grants/perms/schema/paths/subscription/events/catalog/workview、modelgw auth/oauth、archive 插件、CI、守卫测试。改动一律人工合并。
- 不写明文密钥；不给执行体发宿主管理凭据（worker 用窄作用域 token）；`dryrun=plan` 阶段工具层物理只读。
- `packages/core` 零具体来源名（禁词 CI 扫描：feishu/qqbot/telegram/deepwiki/openclaw/webapp/hooks）；平台对接写成插件，不进核心。

## 6. 提交前必跑验收

```bash
cospi doctor                 # 根/配置/进程/库自检
cospi hooks doctor           # 悬空订阅体检
node tools/grant-audit.mjs   # 悬空 grant / 个人声明指向已删资源
node tools/concept-audit.mjs # core 零禁用词
# 改了什么就跑对应件:tools/*-test.mjs 全登记在 .github/workflows/ci.yml(漏登即红)
```

破坏性四档：`readonly / artifact / reversible / irreversible`——落分支=artifact；并主干/发版/改生产配置=irreversible，必须 dry-run + 人批。**绝不自动合并主干**。
