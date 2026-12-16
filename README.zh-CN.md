# cospi

[![ci](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml/badge.svg)](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml)

[English](./README.md) | **简体中文**

以 **Git 与本地文件为唯一真源** 的个人与团队数字员工（Super-Agent）底座。

cospi 基于 **pi** 执行内核、**Mastra + Vercel AI SDK** 前台 Router、自建 **ModelGW**（统一路由、鉴权、预算与 token 计量网关）以及单写者状态机 **Engine**（SQLite + Drizzle），参考 DeepSeek Harness 的双层架构（Router / Worker + 事件驱动 + 持久化 `effects` + 看门狗），把「领任务、干活、权限隔离、凭据安全、记账审计、沉淀复用」收口成一套可本地运行、可团队部署、全程可追溯的工程化体系。

- **文档站**：[cospi-agent.github.io/cospi](https://cospi-agent.github.io/cospi/)
- **设计宪法**：[docs/DESIGN.md](docs/DESIGN.md) · **架构总览**：[docs/architecture.md](docs/architecture.md) · **插件开发**：[docs/plugin-dev.md](docs/plugin-dev.md)
- **官方插件市场**：[cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)

---

## 为什么是 cospi

- **Git 与本地文件是唯一真源**：技能、工作流、配置、权限清单、插件全在你的仓库里版本化管理；`cospi create` 生成即标准 Git 仓，自带 `pre-commit` 审计钩子与完整备份迁移能力。
- **执行集中于内核，渠道皆薄壳**：对话回复与任务报告统一由 Router / Worker 产出；渠道插件只做验签、无状态身份翻译与消息投递（`ingest` / `send` / `sendCard`），不藏业务逻辑、不私调模型。
- **凭据可用但不泄漏**：`.env`、MCP、Skill 照常运行；敏感文件由单一真源拦截（不进 Git、不进 MR、不进备份），工单输出、失败分支、漂移补丁、归档仓与外发插件（`api.redact`）全链路自动脱敏。
- **权限与计量内建于内核**：所有模型流量必经 ModelGW，按 `user × channel × purpose × class × transport` 五维记账；具名票、OAuth2/OIDC、日预算硬软顶、`ResourceResolver` 资源权限闸与破坏性四档审批原生就绪。
- **扩展分清两层**：daemon 进程内走受权限白名单保护的 `PluginHost` 插件；pi 子进程内走按票物化、可由插件声明、受 `ResourceResolver`（`pi_ext:<name>`）逐票授权的 pi 执行期扩展，支持计划段 `readOnlySafe` 收窄与 `required` 启动前 fail-closed 校验。

---

## 系统架构

```
渠道（内置 webapp / console；feishu / qqbot / 市场渠道插件 / 企业自有 Webhook 经 `cospi plugin install` 安装）
  │  薄适配器：只做验签、身份翻译与投递（ingest / send / sendCard）
  ▼
ChannelManager ──► Router（Mastra Agent + Vercel AI SDK，经 ModelGW，purpose=router）
                     · 确定性会话折叠 + 只分派不执行的决策工具
                     · submit_task / task_status / wiki_search / remote_exec
                        │
                        ▼
                   Engine（SQLite + Drizzle 单写者状态机）
                     · ticket: open → queued → working → ready/failed → ended
                     · effects 幂等出站队列 · trigger 两级过滤 · watchdog 巡检
                     · ResourceResolver 逐票 use 权限闸（skills / mcp / pi_ext）
                        │
                        ▼
                   Supervisor ──► 分级执行体
                     · L0 本机 worktree（独立 cwd / .agentdir / 最小 env）
                     · L1 quicksand 硬件隔离 VM（pi-in-VM / 9p 挂载 / deny_all 网络）
                     · L2 Cloudflare Dynamic Worker（Code Mode 沙箱）
                     · External / Human 拉取面（poll / claim / heartbeat / report）
                        │
                        ▼
                   ModelGW（:3470 OpenAI 兼容网关，计量与鉴权唯一收口）
                     · 多 Provider 路由（OpenAI 兼容 / Anthropic / 本地模型）
                     · 具名票 / OAuth2-OIDC / 日预算硬软顶 / OTLP 遥测上报
                     · usage_ledger 台账 + domain_events + agent-git 归档 + /panel 面板
```

---

## 快速开始

环境要求：**Node.js ≥ 23.6**（原生 `node:sqlite` 与 TypeScript 直跑，零构建步骤）。

### 1. 一条命令创建数字员工仓库

```bash
npx @cospi/cli create my-agent
cd my-agent
pnpm install
```

### 2. 配置模型与密钥

先用 `cospi env set` 写入受控密钥，再在 `gw.json` 或插件配置里用 `"env:VAR"` 引用（禁止明文入仓）：

```bash
cospi env set OPENAI_API_KEY sk-xxxx
```

### 3. 启动并自检

```bash
cospi service start        # 后台启动 daemon（cospi start 为前台运行）
cospi doctor               # 自检网关、插件、pi 扩展与权限真源
```

打开控制面板：`http://127.0.0.1:3470/panel`

### 4. 对话与派单

```bash
cospi chat "帮我梳理这个项目的模块依赖" --session s1
cospi submit "给 LRU 缓存补全边界测试" --user me --channel cli --alias worker
cospi submit "运行不可信脚本" --user me --channel cli --sandbox     # L1 quicksand VM 隔离
cospi ls
cospi show <ticket_id>
cospi usage
```

---

## 核心能力

**执行与算力分级**
- 单写者状态机、并发 slot 控制、崩溃后副作用恰好一次重放、超时与终态 GC 治理。
- L0 本机 worktree / L1 [microsoft/quicksand](https://github.com/microsoft/quicksand) 硬件隔离 VM / L2 Cloudflare Dynamic Worker / 外部拉取式执行体 / 人类回执执行体。
- 破坏性四档治理（`readonly` / `artifact` / `reversible` / `irreversible`）：计划段物理只读工具面、审批流与 review 换执行体硬闸。

**安全、治理与可观测**
- **凭据安全单一真源**：`.env*`、私钥、凭证文件不进 Git、不进 MR、不进备份（`workers/` 与 `session/` 同样排除，恢复时拒解清单外排除区成员）。
- **全链路脱敏**：已知凭据库（`env_kv` + 工程 `.env`）与特征规则覆盖工单输出、失败分支、drift 补丁、归档仓与外发插件（`api.redact` 只改写不暴露原值）。
- **身份与权限**：`principals.json` 具名票、OAuth2 / OIDC 资源服务器、`identity ↔ person` 认领码、`config/grants.json` 版本化授权真源与 `pre-commit` 审计钩子。
- **计量与遥测**：五维用量台账（`user × channel × purpose × class × transport`）、日对账 `reconcile`、OTLP 遥测导出与 `/panel` 实时 SSE 面板。

**插件体系与 pi 执行期扩展**
- **Daemon 插件（`PluginHost`）**：显式 `permissions` 白名单硬闸、`requires` 拓扑依赖、持久化 `cron`、幂等 `effect`、自有 HTTP/SSE 路由；内置默认商店 [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)（支持 `sha256` 校验与多源并存）。
- **pi 执行期扩展**：支持手工清单 `pi-extensions.json` 与插件声明（`permissions: ["pi_extension"]` + `api.piExtension`），按票经 `ResourceResolver` 过 `pi_ext:<name>` 的 `use` 闸后物化进 `.agentdir/extensions/`；支持计划段 `readOnlySafe` 收窄、`0600` 非敏感配置注入（`COSPI_PI_EXT_CONFIG`）与 `required` 启动前 fail-closed 校验。

**知识与自我进化**
- 本地 `wiki`（FTS5 中文检索 + Router 零 token 盘点注入）与带 ACL 的外部知识源增量同步。
- 个人工作区（`memory` + `knowledge`）与 `curate` → `review` 审批流。
- 托管代码仓 `repofs` worktree 并发修改、Git stack / GitButler 集成与受不可自改清单保护的自我进化环。

---

## 仓库结构

| 包 / 目录 | 职责 |
| --- | --- |
| `packages/core` | Engine 状态机、SQLite + Drizzle 域表、权限/授权、凭据脱敏、drift 守卫、wiki、OTLP、自我进化 |
| `packages/modelgw` | OpenAI 兼容模型网关、Vercel AI SDK 多 Provider 路由、鉴权/OIDC、预算硬软顶与用量台账 |
| `packages/kernel` | pi Worker 进程池、`agentdir` 逐票物化、L1 quicksand VM 沙箱与最小环境隔离 |
| `packages/router` | Router 前台对话层（Mastra Agent）、会话折叠、决策工具与触发器两级过滤 |
| `packages/plugin` | `PluginHost` 装载器、权限硬闸、多源插件管理器与 pi 执行期扩展收口 |
| `packages/channel` | 渠道总线（入站 `ingest`、出站 `send`/`sendCard`、群聊隔离与去重通知） |
| `packages/cli` | `cospi` 命令行、脚手架 `create`、自检 `doctor`、备份/恢复与 `service` 进程管理 |
| `packages/mcp` | 瘦面 stdio MCP 门面（`submit_task` / `task_status` / `wiki_search` / `usage_query`） |
| `packages/repofs` | 托管仓 worktree 并发隔离（`cospi/<ticket>`）与分支集成原语 |
| `packages/webview` | 自包含 `/panel` 控制面板与 SSE 事件流 |
| `plugins/` | 与内核同生命周期的内置插件（`webapp` / `console`）；其余（archive / feishu / qqbot / github-sync / git-mr / knowledge-sync / 算力后端等）迁至 [marketplace](https://github.com/cospi-agent/marketplace)，`cospi plugin install <名>` 按需安装 |
| `functions/` + Runner 协议 | L2 轻量沙箱与固化函数（`cospi fn`/`cospi runner`，平台中立，#64）；厂商后端为 marketplace 插件 |

---

## 演进方向

当前正在推进的能力（欢迎在 Issue 中参与讨论）：

- **Starter Kits 与模板系统**（[#50](https://github.com/cospi-agent/cospi/issues/50)）：内置 `plain` / `personal` / `team`（开箱带 OIDC、OTLP 遥测与分组权限）三套模板，支持官方模板仓短名、任意 Git 仓库叠加、创建时可选渠道与 pi 扩展分发。
- **多机同步与主从协同**（[#52](https://github.com/cospi-agent/cospi/issues/52)）：个人多机离线回归同步（Git 管声明 + 按节点分片只追加 JSONL 管事实，永不同步 SQLite）与团队主从异步信封协同（由 `marketplace` 的 `node-sync` / `agent-mesh` 插件承载）。
- **插件市场生态**（[cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)）：个人复盘与 Skill 提炼套件、团队审批与运维告警套件、参考 OpenClaw 分层的多平台渠道薄适配器（Telegram / Discord / Slack / WeCom / 企业自有渠道桥接）。

---

## 给 Coding Agent 的部署 Prompt

将下面这段直接发给带 shell 能力的 coding agent 即可完成初始化部署：

```text
请部署 cospi（Node.js >= 23.6，TypeScript 零构建直跑）：

1. npx @cospi/cli create my-agent && cd my-agent
2. pnpm install
3. 配置模型与密钥：
   - 用 cospi env set <KEY_NAME> <值> 写入凭据（禁止在配置文件里写明文密钥）
   - 编辑 gw.json 配置模型别名与 "env:<KEY_NAME>" 引用
4. cospi service start && cospi doctor
5. 验证闭环：
   - cospi submit "整理当前目录结构并输出一页摘要" --user me --channel cli
   - cospi ls && cospi show <ticket_id> && cospi usage
6. 检查控制面板 http://127.0.0.1:3470/panel 可访问且 doctor 无报错。

可选：
- 安装市场插件：cospi plugin market && cospi plugin inspect <name> && cospi plugin install <name>
- 开机自启：cospi service install（macOS LaunchAgent / Linux systemd user）
- 整包备份迁移：cospi backup / cospi restore
```

---

## License

MIT — 见 [LICENSE](LICENSE)。
