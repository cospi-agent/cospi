# 快速上手

从零建仓到跑通第一条受审计的任务，全程约 5 分钟。环境要求：**Node.js ≥ 23.6**（原生 `node:sqlite` + TypeScript 零构建直跑）。

---

## 1. 创建数字员工仓库（1 分钟）

使用脚手架一条命令生成标准仓库（自动落盘 `package.json`、`cospi.json`、标准目录树、`config/grants.json`、`.gitignore` 凭据红线、`.githooks/pre-commit` 审计钩子与初始 Git 提交）：

```bash
npx @cospi/cli create my-agent
cd my-agent
pnpm install
```

> **可选技能（Starter Kits `skillChoices`，来自 [cospi-agent/skills](https://github.com/cospi-agent/skills)）**：`--template personal` 侧重 `daily-brief` / `reading-digest` / `spec-interview` / `weekly-report` / `meeting-notes` / `project-retro`；`--template team` 侧重 `pr-description` / `bug-repro` / `dep-upgrade` / `sql-review` / `incident-triage` / `release-checklist` / `adr-writing` 等。创建时 `--skills <名,名>` 按名勾选（缺省=模板推荐，`--skills none` 一个不装），落盘 `skills/` 并写 `config/skills.lock.json`；日常用 `cospi skill market|inspect|install|update|remove|list` 管理。

> 如果你是从源码克隆参与开发：`git clone https://github.com/cospi-agent/cospi && pnpm install`，下文中的 `cospi` 命令对应 `node packages/cli/src/main.ts`。

---

## 2. 配置模型与密钥（1 分钟）

**铁律：密钥不进配置文件、不进 Git。** 先通过 `cospi env set` 写入受控密钥，再在 `gw.json` 或插件配置里用 `"env:变量名"` 引用：

```bash
cospi env set OPENAI_API_KEY sk-xxxx
```

编辑仓库根目录的 `gw.json`，填好你的模型别名、上游端点与 `"env:OPENAI_API_KEY"`（字段说明见 [配置手册](./config)）。本地 Ollama / LM Studio 可配置 `transport: "local"`，台账记 `cost = 0`。

---

## 3. 启动守护进程并自检（1 分钟）

```bash
cospi service start        # 后台启动 daemon（调试用 cospi start 前台运行）
cospi doctor               # 自检网关、插件、pi 扩展、权限真源与运行环境
```

`cospi doctor` 全绿后，打开浏览器访问控制面板：`http://127.0.0.1:3470/panel`。

> **关于鉴权**：CLI 自动携带本机生成的 `daemon.secret`（权限 `0600`），面板首次登录粘贴该令牌即可。对外服务或团队共享时，可配置 `COSPI_TOKEN`、`principals.json`（具名票 + 日预算）或 `oauth.json`（OIDC）。

---

## 4. 对话、派单与查看台账（1 分钟）

```bash
# 1. 与 Router 对话（自动判断是否直接回答或派发后台工单）
cospi chat "梳理当前仓库的目录结构并给出优化建议" --session s1

# 2. 直接提交后台工单
cospi submit "给示例函数补全边界单元测试" --user me --channel cli --alias worker

# 3. 在 L1 quicksand 硬件隔离 VM 中运行不可信任务（需启用沙箱）
cospi submit "分析并执行这份外部脚本" --user me --channel cli --sandbox

# 4. 查看工单列表、单票时间线与五维用量台账
cospi ls
cospi show <ticket_id>
cospi usage
```

---

## 5. 安装插件与配置 pi 扩展（按需）

cospi 已内置官方插件市场 [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)，支持安装前审查权限与配套 pi 扩展：

```bash
cospi plugin market                    # 浏览市场目录
cospi plugin inspect self-review       # 查看权限清单、版本与配套 pi_extensions
cospi plugin install self-review       # 校验 sha256 后安装
cospi plugin list                      # 查看已装插件与状态
```

如需编写自己的插件或 pi 执行期扩展，请参阅 [插件与 pi 扩展开发指南](./plugin-dev)。

## 6. 接 MCP（推荐走 magpie）

MCP 接入**首选 [magpie](https://github.com/earendil-works/magpie)**（Library→MCP 配置聚合），cospi **不自建 MCP 商店**。生成工程的 `config/mcp.json` 就是给 magpie 用的配置片段：

1. 安装 magpie，打开 Library→MCP，粘贴 `config/mcp.json` 的 `mcpServers` 片段（或 [docs/mcp.example.json](https://github.com/cospi-agent/cospi/blob/main/docs/mcp.example.json)）；
2. env 填 `COSPI_TOKEN`（鉴权开启时；内容见 `daemon.secret`）与 `COSPI_MCP_USER=<你的名字>`（归属与可见面）；
3. 验证四个窄门工具：`wiki_search` / `submit_task` / `task_status` / `usage_query`。

完整步骤与排查见 [接入测试指南 §2](./integration)。`cospi doctor` 在检测到 `config/mcp.json` 但缺 magpie 引导项时会给出提示（不报错）。

---

## Docker 启动(容器化)
```bash
docker compose up -d                 # 首启自举 create(默认 personal)+ 前台 daemon
open http://127.0.0.1:3470/panel      # 面板;登录 token = 卷内 /data/daemon.secret
docker compose exec cospi cospi doctor
```
- 首启空卷自动 `cospi create . --template ${COSPI_TEMPLATE:-plain} --no-install`;重启保留卷内状态。
- 凭据一律 `env:` 引用:按需 `environment:` 注入 `GITHUB_TOKEN`/`OPENAI_API_KEY` 等,**不落盘**。
- 验证:`node tools/docker-test.mjs`(构建→探活→doctor→干净停)。

## 7. 常用运维速查

| 场景 | 命令 / 入口 |
| --- | --- |
| 查看守护进程状态与日志 | `cospi service status` · `cospi service logs -n 100` |
| 配置开机自启 | `cospi service install`（支持 macOS LaunchAgent / Linux systemd user） |
| 整包备份与换机迁移 | `cospi backup` · `cospi restore`（详情见 [数据迁移与更新](./upgrade)） |
| 接入 MCP / 飞书 / GitHub / 多人隔离 | [接入测试指南](./integration) |
| 了解多机同步与主从协同 | [多机同步与主从协同](./multi-node) |

## 8. 终端 TUI（交互）

```bash
cospi tui          # 全屏界面:工单/用量/聊天三视图;Tab 切换、↑↓ 滚动、i 聊天、q 退出
cospi tui --once  # 非 TTY 单帧(脚本/管道可用)
cospi tui --send "一句话"  # 单发对话(等价 cospi chat,走 daemon 计量)
```
