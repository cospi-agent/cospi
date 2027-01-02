<p align="center"><img src="./docs/public/logo.svg" alt="cospi 极简线条猫猫 π 标识" width="128" height="128"></p>

# cospi

[![ci](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml/badge.svg)](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml) [![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/cospi-agent/cospi)

[English](./README.md) | **简体中文**

以 **版本契约优先、Git 为开发域工具** 的个人与团队数字员工（Super-Agent）底座。

cospi 基于 **pi** 执行内核、**Mastra + Vercel AI SDK** 前台 Router、自建 **ModelGW**（统一路由、鉴权、预算与 token 计量网关）以及单写者状态机 **Engine**（SQLite + Drizzle），参考 DeepSeek Harness 的双层架构（Router / Worker + 事件驱动 + 持久化 effects + 看门狗），把领任务、干活、权限隔离、凭据保护、记账审计、沉淀复用收口成可本地运行、可团队部署的工程化体系。

- **文档站**：[cospi-agent.github.io/cospi](https://cospi-agent.github.io/cospi/)
- **设计宪法**：[docs/DESIGN.md](docs/DESIGN.md) · **架构总览**：[docs/architecture.md](docs/architecture.md) · **插件开发**：[docs/plugin-dev.md](docs/plugin-dev.md)
- **官方插件市场**：[cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)
- **magpie 插件**：[中文指南](docs/magpie.md) · [English guide](docs/en/magpie.md)

## 为什么是 cospi

- **版本契约是真源，Git 是开发域工具**：技能、工作流、配置、权限清单、插件以内容寻址（sha256）manifest 版本化，版本层永远可核验、可回滚；Git 只是开发域来源与内容 provider 之一，不进运行时语义。`cospi create` 生成标准 Git 工程，带 pre-commit 审计与备份迁移。
- **执行集中于内核，渠道皆薄壳**：对话回复与任务报告由 Router / Worker 产出；渠道插件只做验签、身份翻译与消息投递，不藏业务逻辑、不私调模型。
- **凭据保护与全链路脱敏**：敏感文件不进 Git、MR 与备份；工单输出、失败分支、漂移补丁、归档与插件出口经脱敏控制。这些机制不等于对受信进程内插件提供沙箱。
- **权限与计量内建**：模型流量经 ModelGW，按 user × channel × purpose × class × transport 五维记账；具名票、OAuth2/OIDC、日预算、资源权限闸与破坏性四档审批统一处理。
- **数字员工体系**：一等公民的员工生命周期——安装、升级、回滚、卸载；自包含包导出/导入（sha256 校验）；独立凭据与预算桶；面板化管理与能力编辑器；员工维度监控与成本追踪。员工不同于 `person`（人类委托人）和 `Principal`（认证票据）——他们是可部署的智能体身份，拥有独立的资源授权与版本绑定。
- **扩展分清两层**：daemon 插件使用带权限闸的 PluginHost；pi 执行期扩展按票经 `pi_ext:<name>` 授权后物化，支持 `readOnlySafe` 收窄与 `required` 启动前检查。

### cospi 是什么——以及不是什么

cospi 是**数字员工底座**，不是聊天机器人壳子。区别体现在三条难以后补的架构约束上：

| 约束 | 含义 | 聊天网关做不到的事 |
| --- | --- | --- |
| **一切模型调用经 ModelGW 收口** | 所有 LLM 调用的唯一出口 | 按员工维度的成本追踪、日预算、场景帽、tier 路由、出口脱敏——在网关层强制，不是事后补丁 |
| **所有副作用可追溯且幂等** | `once_key` 去重 + `domain_events` + `stage_history` | 工单从触发到交付全程可回放；重试不会重复发消息；审计包回答「发生了什么、为什么」 |
| **核心不感知具体产品与渠道** | 五词概念链：Event → Trigger → Ticket → Executor → Report | 同一份员工包今天跑飞书、明天跑 Telegram，零配置切换；渠道是插件，不是代码分支 |

**cospi 不是**：SaaS 聊天机器人、prompt 引擎、RAG 管线、coding-agent 壳子。它不替代你的 IDE 或 CI——它管理的是围绕它们的**人形工作**（工单、预算、凭据、审计）。如果你只需要「在我的聊天应用里自动回复」，更轻量的网关可能够用。如果你需要「运行一队数字员工，带成本控制、权限隔离和可回放审计」，那是 cospi。

## 系统架构

```mermaid
flowchart TB
  Channels["薄渠道：webapp / console / 市场插件 / 本地 ACP"] --> Router["Router：对话与分派"]
  Router --> Engine["Engine：工单、授权、持久化 effects、触发器"]
  Engine --> Supervisor["Supervisor 与执行体"]
  Supervisor --> Local["L0：本机 worktree"]
  Supervisor --> VM["L1：硬件隔离 VM"]
  Supervisor --> External["外部 / 人类拉取执行体"]
  Router --> Runner["L2：平台中立 Runner 与固化函数"]
  Router -. 模型调用 .-> GW["ModelGW：鉴权、路由、预算与计量"]
  Local -. 模型调用 .-> GW
  VM -. 模型调用 .-> GW
  GW --> Ledger["usage_ledger / domain_events / 面板"]
```

组件与代码对照见 [总体架构图](docs/architecture.md)，不变量见 [设计宪法](docs/DESIGN.md)。L2 厂商后端作为 marketplace 插件接入，不是内核的特定云厂商能力。

## 快速开始

环境要求：**Node.js ≥ 23.6、npm 和 Git**。发布安装使用编译后的 JavaScript，源码开发才直跑 TypeScript；无需预先全局安装 CLI。

### 1. 创建数字员工仓库

```bash
npx @cospi/cli@latest create my-agent --pm npm --no-install
cd my-agent
npm install
```

后续命令都在生成的工程根目录执行。普通安装会包含工程的本地 `@cospi/cli` devDependency（另加 `typescript` / `@types/node` 工具链），本流程不要使用 `--omit=dev`；之后 `npx @cospi/cli` 使用已安装 CLI。不要写成 `npx cospi`，那不是正确的 npm 包名。使用 pnpm 时，创建选 `--pm pnpm`，运行 `pnpm install`，随后可用 `pnpm exec cospi`。只有显式全局安装 `npm install -g @cospi/cli` 或在 package scripts 环境里，才直接输入裸 `cospi` 命令。

### 2. 配置模型与密钥

将占位符替换为自己的凭据，然后编辑 `gw.json` 配置模型别名、端点与 `"env:OPENAI_API_KEY"`。禁止把明文密钥提交到仓库。

```bash
npx @cospi/cli env set OPENAI_API_KEY YOUR_API_KEY
```

### 3. 启动并自检

```bash
npx @cospi/cli service start
npx @cospi/cli doctor
```

前台调试用 `npx @cospi/cli start`。自检通过后打开面板：`http://localhost:3470/panel`。

### 4. 对话与派单

```bash
npx @cospi/cli chat "帮我梳理这个项目的模块依赖" --session s1
npx @cospi/cli submit "给 LRU 缓存补全边界测试" --user me --channel cli --alias worker

# 需先满足 L1 沙箱后端及其平台运行条件
npx @cospi/cli submit "分析一份不可信脚本" --user me --channel cli --sandbox

npx @cospi/cli ls
# 将 tkt_example 替换为返回的实际工单 ID
npx @cospi/cli show tkt_example
npx @cospi/cli usage
```

### 5. 管理数字员工

```bash
# 导出员工包（自包含，sha256 校验）
npx @cospi/cli employee export my-agent --out my-agent.pkg

# 在另一台机器上导入
npx @cospi/cli employee import my-agent.pkg

# 列出已安装的员工
npx @cospi/cli employee list

# 查看员工详情（能力、预算、版本）
npx @cospi/cli employee show my-agent
```

员工是可部署的智能体身份，拥有独立的资源授权、预算桶和版本绑定。他们不同于 `person`（人类委托人）和 `Principal`（认证票据）。完整规格见[数字员工系统设计](docs/employee-system.md)。

Starter Kits、技能、插件和 TUI 见 [完整快速上手](docs/quickstart.md)。

## 能力与包清单（由代码生成，不手抄）

为避免易变清单在最难同步的位置腐化，README 仅保留**稳定承诺**（一句话定位、架构图、生态仓库表与快速开始）；包清单、CLI 命令、表结构、面板页签与测试台架等易变事实统一由代码抽取至文档站生成物：

- **能力事实矩阵（自动生成）**：[docs/capabilities.generated.md](docs/capabilities.generated.md)（由 `tools/gen-capabilities.mjs` 生成，CI 通过 `--check` 守卫零漂移）
  - [发布包拓扑序](docs/capabilities.generated.md#packages)（唯一真源：`tools/publish-order.mjs` `PUBLISH_ORDER`）
  - [插件 Manifest 与能力面](docs/capabilities.generated.md#plugin-manifest)（`cospi plugin inspect` 核验字段、`HOST_CAPABILITIES`、`DOMAINS`、`ROLE_DOMAINS`、内置 `plugins/`）
  - [CLI 命令注册表](docs/capabilities.generated.md#cli-commands) · [Engine 状态转移表](docs/capabilities.generated.md#stage-transitions) · [SQLite / Drizzle 数据表结构](docs/capabilities.generated.md#schema-tables)
  - [MCP HTTP 单面工具（`POST /v1/mcp`）](docs/capabilities.generated.md#mcp-tools) · [控制面板页签](docs/capabilities.generated.md#panel-tabs) · [CI 可执行规格台架](docs/capabilities.generated.md#spec-tests)
- **能力清单与差距对照**：[docs/capabilities.md](docs/capabilities.md) · [English](docs/en/capabilities.md)（每条已实现能力均以 CI 测试或生成物锚点作可执行规格）。

## 官方生态仓库

| 仓库 | 定位 |
| --- | --- |
| [`cospi-agent/cospi`](https://github.com/cospi-agent/cospi) | 主仓：核心引擎、ModelGW、Router、kernel、插件宿主、控制面板、CLI 与内置 `webapp`/`console` 插件 |
| [`cospi-agent/marketplace`](https://github.com/cospi-agent/marketplace) | 官方插件市场（渠道、同步、归档、告警）与厂商 L2 Runner 后端 |
| [`cospi-agent/skills`](https://github.com/cospi-agent/skills) | 官方只读 `SKILL.md` 技能指示商店 |
| [`cospi-agent/templates`](https://github.com/cospi-agent/templates) | 官方 Starter Kit 模板索引仓（`plain` / `personal` / `team`） |

## 给 Coding Agent 的部署 Prompt

```text
请用已发布 npm 包部署 cospi（Node.js >= 23.6、npm、Git）：

1. npx @cospi/cli@latest create --template personal --pm npm --no-install
   落位规矩：personal 默认 ~/.cospi（工具的家；my-agent 这类位置参数是名字、不作落点，改落点用 --dir <path>）；
   team 落当前目录（非空落 ./cospi-project/）；目标已存在非空绝不覆盖（交互提示换名/合并/放弃）。
   端口可选（缺省 3470），创建时做占用检测：被占提示换空闲口并写 gw.json（只提示进程、绝不杀进程）。
   默认用户名：personal=系统用户名、team=admin，--user <名> 可改（票面归属名）。
2. cd ~/.cospi，运行 npm install，包含 devDependencies。
3. 后续在该工程根目录始终使用 npx @cospi/cli 调 CLI。
4. 用 npx @cospi/cli env set KEY_NAME VALUE 写入凭据，
   在 gw.json 使用 env:KEY_NAME 引用；不提交明文密钥。
5. 运行 npx @cospi/cli service start，再运行 npx @cospi/cli doctor。
6. 用 npx @cospi/cli submit "整理当前目录结构" --user me --channel cli 派单。
7. 检查 npx @cospi/cli ls、npx @cospi/cli show TICKET_ID 和 npx @cospi/cli usage。
8. 检查 http://localhost:3470/panel。
9. 对外场景一律 token 鉴权：npx @cospi/cli token issue --user me --scope admin 发管理员票
   （admin = 全量读 + 审批与管理；panel/chat/worker 逐级收窄），请求带 Authorization: Bearer tk_...；
   轮换 npx @cospi/cli token rotate <用户>（发新作旧、旧票即刻拒），作废 npx @cospi/cli token revoke <用户>。
   daemon 在跑时同语义走 /v1/admin/tokens（admin 专属），离线直写 <stateDir>/principals.json，均即时生效。
10. 验证审批与审计包：npx @cospi/cli curate（提审）→ npx @cospi/cli review（批准/拒绝）→
    npx @cospi/cli pending（卡壳清单），全程留痕；再用 审计包端点拉一票全记录（面板票行同入口）：
    curl -s "http://127.0.0.1:3470/panel/audit?ticket=TICKET_ID&format=jsonl" -H "Authorization: Bearer $TOKEN"
    一票拉全记录（export/ticket/assignment/stage/ledger/event 六类行）。
11. 装插件先 npx @cospi/cli plugin inspect：读 permissions / requires_host / min_core_version /
    manifest_version（host gate 逐条 ✓/✗）。requires_host 不被宿主满足（或 core 低于 min_core_version、
    清单版本无法解析）会显式跳过 + 告警——跳过 ≠ 失败，属正常保护，不要绕过。
12. 无头环境用 npx @cospi/cli tui 作为备选交互面（设 COSPI_URL 指向 daemon 或远端部署）。
13. Windows 先读 docs/windows.md:一台机器只装一个 node 管理器(推荐 mise,winget install jdx.mise),
    where node / Get-Command node -All 排 PATH,关 WindowsApps 应用执行别名(幽灵 stub),
    cospi doctor 报 node 解析真相;cospi create 产物带 .node-version 锚(fnm/mise/Volta 全认)。
14. 数字员工管理：npx @cospi/cli employee list 显示已安装员工；
    npx @cospi/cli employee export <id> --out <file> 创建自包含包（sha256 校验）；
    npx @cospi/cli employee import <file> 在另一台机器安装；
    npx @cospi/cli employee show <id> 显示能力、预算和版本。
    员工是可部署的智能体身份，不同于 person（人类委托人）和 Principal（认证票据）。
    面板化管理在 /panel/employees（需 admin 权限）。


不要把 scoped 包名换成 npx cospi；可选市场插件先 inspect 权限再 install。

```

## 品牌标识

极简线条猫猫用横向躯干与两条腿摆出 π，呼应 pi 执行内核。提供同路径轮廓的 [黑金主版](docs/public/logo.svg)、[浅色背景纯黑版](docs/public/logo-light.svg) 与 [深色背景纯金版](docs/public/logo-dark.svg)，均为可缩放 SVG。

## License

MIT，见 [LICENSE](LICENSE)。
