# AGENTS.md —— cospi 主仓开发契约

> 本文档面向在 `cospi-agent/cospi` 仓库内工作的本地 coding agent 与人类开发者。改规范 = 改本文件 + 走 PR/MR；生成给用户数字员工工程的模板位于 `packages/cli/templates/AGENTS.md`。

## 1. 仓库形态与运行契约

- **技术栈**：Node.js ≥ 23.6、TypeScript（源码零构建直跑）、pnpm monorepo、SQLite（`node:sqlite`）+ Drizzle。
- **包布局**：10 个锁步发布的 `@cospi/*` 包，发布拓扑序单一真源在 `tools/publish-order.mjs`（`core → repofs → plugin → kernel → modelgw → channel → router → webview → magpie-plugin → cli`），禁止在别处另写清单。
- **主仓内置插件**：`plugins/` 仅保留与内核同生命周期的 `webapp` 与 `console`；其余渠道/集成/算力插件均归 `cospi-agent/marketplace`，不再回流主仓。
- **外部生态仓库**：
  - `cospi-agent/marketplace`：官方插件与 L2 Runner 后端市场；
  - `cospi-agent/skills`：官方只读技能商店（只含指示文档，不执行脚本）；
  - `cospi-agent/templates`：官方 Starter Kit 模板索引仓。

## 2. 架构红线与概念宪法（见 `docs/DESIGN.md`）

- **五词概念链**：`Event → Trigger → Ticket → Executor → Report(+ledger)`。新能力先归位到 `EventSource / Executor / Tool / Storage` 四条缝；概念预算 `+1` 必须并 `1`。
- **`packages/core` 零具体来源名**：文件名与内容不得出现 `feishu / qqbot / telegram / deepwiki / openclaw / webapp / hooks` 等产品/来源词（`tools/concept-audit.mjs` 硬拦）。
- **四次合并不可破坏**：cron 全局单调度器、hooks 与 `api.onEvent` 单一事件总线、`loadResources` 单一资源扫描、channel 只保留 event source + 回推。
- **边界裁定**：
  - MCP 接入推荐走 magpie，cospi 不自建 MCP 商店，只维护 daemon HTTP `POST /v1/mcp` 单一工具面（无状态，登记表见 DESIGN §4.2；#151 起不再有第二面，也不维护第二份清单）；
  - ACP 仅限本地 stdio（`cospi acp`），不扩展远端；跨机协同统一走 `agent-mesh` 插件；
  - L2 轻量沙箱与固化函数（`functions/`、`cospi fn/runner`）保持平台中立，具体厂商后端一律进 marketplace；
  - 缺 `cospi.json` 直接报错（fail-closed），不回退兼容。

## 3. 安全、凭据与不可自改清单

- **凭据不进仓**：`.env*`（除 `.env.example/.sample/.template`）、`*.secret`、`*.pem`、`*.key` 均在 `.gitignore`；配置里统一使用 `"env:VAR"` 引用，缺失即 fail-closed。
- **不可自改清单（`packages/core/src/selfdev.ts` `DENY_PATHS`）**：`engine / db / selfdev / principal / otlp`、modelgw `auth / oauth`、`archive`、`.github/workflows/**`、`tools/selfdev-test.mjs` 等一律人工审核合并。
- **发布包装载边界（#69）**：`@cospi/<name>` 与包名引用的 `module` 解析只认随包 `builtin/`、`stateDir/plugins/` 与项目 `node_modules`（`createRequire(stateDir)`），不得依赖仓库源码路径。

## 4. 发布、升级与依赖锁版纪律（#70/#71/#72/#73）

- **发布语义**：npm 包使用数字 semver 锁步 `patch+1`；GitHub Release/tag 使用日期名 `vYYYY.MM.DD[.N]`。仅改文档/规范时在 commit message 加 `[skip-release]`。
- **依赖精确锁版（#73）**：仓库各 `packages/*/package.json`、发布产物（`tools/build-packages.mjs`）以及 `cospi create` 生成工程的依赖（含 `@cospi/*` 与第三方子依赖）目标为精确版本（不写 `^`/`~`），CI 强制 `pnpm install --frozen-lockfile`。
- **升级链路（#72）**：以发布态 `npx @cospi/cli@latest upgrade` 为用户主路径，复用 `applyManagedFiles`（`config/managed.json`）、`backup/restore`、`doctor` 与 SQLite 加法迁移纪律。

## 5. 文档与代码修改规范

- **CLI 文档口径**：对外文档统一写 `npx @cospi/cli <命令>`（或明确前提下的 `pnpm exec cospi`），不写不存在的 `npx cospi`，源码开发口径明确区分 `node packages/cli/src/main.ts`。
- **图示与双语**：架构图与流程图优先用 Mermaid，重要文档保持中英双语同步。
- **代码复审收敛标准**：只在同时满足「公开接口可触发 + 隔离/数据正确性后果 + 改动小」时开缺陷单；其余只注释已知边界，避免无休止返工。

## 6. 提交前必跑验收

```bash
pnpm typecheck
node tools/concept-audit.mjs
# 改动对应模块时运行对应 tools/*-test.mjs，发布相关改动必跑：
node tools/release-pipeline-test.mjs
```

破坏性动作（合并主干、发版、改 CI/安全路径）一律人工确认，绝不自动合并主干。
