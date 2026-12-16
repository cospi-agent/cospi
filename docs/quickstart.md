# 快速上手

从零建仓到跑通第一条受审计的任务。环境要求：**Node.js ≥ 23.6、npm 和 Git**。发布安装使用编译后的 JavaScript；从源码贡献开发时才直接运行 TypeScript。

## 1. 创建数字员工仓库

不必全局安装 CLI。在终端运行：

```bash
npx @cospi/cli@latest create my-agent --pm npm --no-install
cd my-agent
npm install
```

脚手架生成 `package.json`、`cospi.json`、标准目录树、`config/grants.json`、凭据 `.gitignore`、`.githooks/pre-commit` 与初始 Git 提交。生成工程已在 `devDependencies` 声明 `@cospi/cli` 和 `@cospi/mcp`，普通 `npm install` 会安装它们；不要在本流程使用 `--omit=dev`。

后续命令都在 **my-agent 工程根目录**运行，统一使用 `npx @cospi/cli <命令>`，由 npx 使用本地已安装的 CLI。请勿写成 `npx cospi`：npm 包名是 `@cospi/cli`，`cospi` 是它提供的可执行文件名。若使用 pnpm，创建时改成 `--pm pnpm`，依赖安装用 `pnpm install`，之后可用 `pnpm exec cospi <命令>`。只有明确全局安装 `npm install -g @cospi/cli` 后，才直接输入 `cospi <命令>`。

> 从源码参与开发：克隆 cospi 源码仓并运行 `pnpm install`；在源码仓根目录用 `node packages/cli/src/main.ts <命令>`。源码仓与生成的数字员工工程不是同一目录，不要混用路径。

> **可选技能（Starter Kits `skillChoices`，来自 [cospi-agent/skills](https://github.com/cospi-agent/skills)）**：`--template personal` 侧重 `daily-brief` / `reading-digest` / `spec-interview` / `weekly-report` / `meeting-notes` / `project-retro`；`--template team` 侧重 `pr-description` / `bug-repro` / `dep-upgrade` / `sql-review` / `incident-triage` / `release-checklist` / `adr-writing` 等。创建时 `--skills <名,名>` 按名勾选（缺省=模板推荐，`--skills none` 一个不装），落盘 `skills/` 并写 `config/skills.lock.json`；日常用 `npx @cospi/cli skill market|inspect|install|update|remove|list` 管理。

## 2. 配置模型与密钥

**密钥不进配置文件、不进 Git。** 通过受控密钥存储写入，再在 `gw.json` 或插件配置里用 `"env:变量名"` 引用。下面的值仅为占位符，请替换为自己的凭据：

```bash
npx @cospi/cli env set OPENAI_API_KEY YOUR_API_KEY
```

编辑工程根目录的 `gw.json`，填好模型别名、上游端点与 `"env:OPENAI_API_KEY"`（字段见 [配置手册](./config)）。本地 Ollama / LM Studio 可配置 `transport: "local"`，台账记 `cost = 0`。

## 3. 启动守护进程并自检

```bash
npx @cospi/cli service start
npx @cospi/cli doctor
```

前台调试可用 `npx @cospi/cli start`。自检通过后，打开控制面板：`http://127.0.0.1:3470/panel`。

> **关于鉴权**：CLI 自动携带本机生成的 `daemon.secret`，面板首次登录粘贴该令牌。对外服务或团队共享时，可配置 `COSPI_TOKEN`、`principals.json`（具名票 + 日预算）或 `oauth.json`（OIDC）。不要公开令牌或提交到仓库。

## 4. 对话、派单与查看台账

```bash
# 与 Router 对话，自动判断直接回答或派发后台工单
npx @cospi/cli chat "梳理当前仓库的目录结构并给出优化建议" --session s1

# 直接提交后台工单
npx @cospi/cli submit "给示例函数补全边界单元测试" --user me --channel cli --alias worker

# L1 quicksand 硬件隔离 VM 任务，需先满足沙箱后端的运行条件
npx @cospi/cli submit "分析并执行这份外部脚本" --user me --channel cli --sandbox

# 查看工单列表、单票时间线与五维用量台账；将 tkt_example 替换为实际工单 ID
npx @cospi/cli ls
npx @cospi/cli show tkt_example
npx @cospi/cli usage
```

## 5. 安装插件与配置 pi 扩展

cospi 已内置官方插件市场 [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)，支持安装前审查权限与配套 pi 扩展：

```bash
npx @cospi/cli plugin market
npx @cospi/cli plugin inspect self-review
npx @cospi/cli plugin install self-review
npx @cospi/cli plugin list
```

如需编写自己的插件或 pi 执行期扩展，参阅 [插件与 pi 扩展开发指南](./plugin-dev)。

## 6. 接 MCP 与 magpie 资源分发

这两条路径用途不同，不要求同时启用。

**让 magpie 调用 cospi**：cospi 提供窄门四工具 stdio 门面，生成工程的 `config/mcp.json` 是客户端接入片段。将其 `mcpServers` 配置添加到 magpie 的 MCP 客户端配置中，确保工程依赖已安装、工作目录和 `@cospi/mcp` 入口正确；配置 `COSPI_TOKEN`（启用鉴权时）及 `COSPI_MCP_USER`，验证 `wiki_search` / `submit_task` / `task_status` / `usage_query`。详情见 [接入测试指南 §2](./integration)。

**让 cospi 接收 magpie 资源 bundle**：在 cospi 工程里安装 `@cospi/magpie-plugin`，在 `plugins.json` 显式登记后读取本地 drop 目录。它不是上面的 MCP 服务端，也不会仅因 `npm install` 就自动启用；当前代码要求该目录已有约定格式的 `bundle.json`，不等同于自动发现 magpie 本地配置。安装、Windows 路径及默认落盘说明见 [magpie 插件](./magpie)。cospi 不自建 MCP 商店。

## 7. 常用运维速查

| 场景 | 命令 / 入口 |
| --- | --- |
| 守护进程状态与日志 | `npx @cospi/cli service status` · `npx @cospi/cli service logs -n 100` |
| 配置开机自启 | `npx @cospi/cli service install`；平台支持及限制见 CLI / service 文档 |
| 整包备份与换机迁移 | `npx @cospi/cli backup` · `npx @cospi/cli restore`（见 [数据迁移与更新](./upgrade)） |
| MCP / 飞书 / GitHub / 多人隔离 | [接入测试指南](./integration) |
| 多机同步与主从协同 | [多机同步与主从协同](./multi-node) |

## 8. 终端 TUI

```bash
npx @cospi/cli tui
npx @cospi/cli tui --once
npx @cospi/cli tui --send "一句话"
```

全屏界面有工单、用量、聊天三视图，Tab 切换、↑↓ 滚动、i 聊天、q 退出；`--once` 可用于非 TTY 单帧输出，`--send` 走 daemon 对话与计量。
