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
- **扩展分清两层**：daemon 插件使用带权限闸的 PluginHost；pi 执行期扩展按票经 `pi_ext:<name>` 授权后物化，支持 `readOnlySafe` 收窄与 `required` 启动前检查。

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

Starter Kits、技能、插件和 TUI 见 [完整快速上手](docs/quickstart.md)。

## 核心能力

**执行与算力分级**
- 单写者事务状态机、并发 slot、持久化 effects 与崩溃恢复、超时和终态 GC。
- L0 本机 worktree / L1 [microsoft/quicksand](https://github.com/microsoft/quicksand) 硬件隔离 VM / 平台中立 L2 Runner 与固化函数 / 外部与人类拉取执行体。
- 破坏性四档治理（readonly / artifact / reversible / irreversible）：计划段只读工具面、审批与 review 换执行体约束。

**版本契约与四层职责（DESIGN §13）**
- **版本层**：`AssetVersionManifest` 内容寻址（sha256）版本契约是第一层真源——内容摘要、父版本、条目清单（path → blob digest）与差异摘要，dirty 工作区也能出版本，票面版本戳 = manifest digest，永远可核验、可回滚；Git 只是开发域来源与内容 provider 之一。
- **部署层**：validate → prepare → activate 并保留上一版，回滚 = re-activate 旧 manifest（≠ 撤销已发副作用）；升级流水线是首个实现（`cospi upgrade` 全程留痕）。
- **同步层**：`sync_record` 与 `sync_deploy` 分账（received ≠ deployed），会话写入带执行代次防双写；声明面同步 = 版本对象传输（manifest + blob digest 校验）。
- **会话层**：Session 五件套（资产版本、模型配置引用、工具与权限快照、消息与工具调用、恢复检查点）钉住开跑版本；查看历史、从检查点续跑、从历史节点分叉分开处理。

**安全、治理与可观测**
- **凭据控制**：`.env*`、私钥、凭证不进 Git、MR 与备份；workers 和 session 临时区排除出备份，恢复拒绝清单外成员。
- **脱敏链路**：已知凭据库与特征规则覆盖工单、失败路径、漂移补丁、归档及插件出口 `api.redact`。
- **身份与权限**：具名票、OAuth2/OIDC、identity ↔ person 认领码、版本化 grants 与审计钩子。
- **Token 分权与轮换**：`cospi token list|issue|rotate|revoke` 管理 `tk_` 票面（登记于 `<stateDir>/principals.json`，改动即生效）；admin / panel / chat / worker 分权，admin token = 全量读 + 审批与管理；轮换发新作旧、旧票即刻拒（fail-closed，无宽限窗）。
- **审批链与审计包**：`cospi curate` 提审 → `cospi review` 批准/拒绝 → `cospi pending` 看卡壳，全程留痕（面板「审批」Tab 同链路）；审计包（一票全记录，json / jsonl 六类行：export/ticket/assignment/stage/ledger/event）走 `GET /panel/audit?ticket=<id>&format=json|jsonl`，面板票行即导出入口（`cospi audit` 是另一件事=授权审计，pre-commit 闸主体）。
- **计量与遥测**：五维台账、日对账 reconcile、OTLP 与实时 SSE 面板；无头环境以 `cospi tui` 为备选交互面。观测接入照抄即通：一份 `otlp.json` 即把 traces/metrics/logs 出库到 SkyWalking / Jaeger / Tempo 或任意 OTLP 后端，见[快速上手 §观测快速接入](https://cospi-agent.github.io/cospi/quickstart)。

**插件与 pi 执行期扩展**
- **manifest 能力声明**：五类声明 `permissions` / `requires_host` / `min_core_version` / `manifest_version` / `requires`·`provides`（`transport` 为派生字段）；装载闸不满足（`requires_host ⊄ provides_host`、core 低于 `min_core_version`、清单版本无法解析）= 显式跳过 + 告警，跳过 ≠ 失败、绝不静默降级放行；`cospi plugin inspect` 逐条 ✓/✗，`cospi doctor` 同口径点名。
- **Daemon 插件**：permissions 权限闸、requires 拓扑依赖、持久化 cron、幂等 effect、自有 HTTP/SSE 路由，以及带 sha256 校验的多源 [插件市场](https://github.com/cospi-agent/marketplace)。
- **pi 执行期扩展**：手工清单与插件声明合并，按票授权；支持计划段收窄、0600 非敏感配置注入及 required 预检。
- **magpie**：可选 [magpie 插件](docs/magpie.md) 把 cospi 加到 magpie 的 Agents 页（magpie 写入 `~/.cospi/magpie.json`，ModelGW 作为全局覆盖读取），并在 magpie 窗口里以 page 加载 cospi 面板。

**知识与自我进化**
- 本地 wiki 的 FTS5 检索、Router 盘点注入与 ACL 知识源同步。
- 个人 memory / knowledge 与 curate → review 审批。
- repofs worktree、Git stack / GitButler 协作与受保护的自我进化环。

## 仓库结构

| 包 / 目录 | 职责 |
| --- | --- |
| `packages/core` | Engine、SQLite + Drizzle 域表、授权、脱敏、drift、wiki、OTLP、自我进化 |
| `packages/modelgw` | 模型路由、鉴权/OIDC、预算、台账 |
| `packages/kernel` | pi Worker 监督、逐票 agentdir、L1 VM、最小环境隔离 |
| `packages/router` | 对话、会话折叠、分派、触发器分流 |
| `packages/plugin` | PluginHost、权限、市场管理、pi 扩展管线 |
| `packages/channel` | 渠道总线、出站隔离、去重通知 |
| `packages/cli` | CLI、脚手架、自检、备份/恢复、服务管理 |
| `packages/magpie-plugin` | magpie 插件：Agents 页适配 + cospi 面板 page |
| `packages/repofs` | worktree 隔离与分支集成 |
| `packages/webview` | 面板与 SSE 事件 |
| `plugins/` | 内置 webapp、console；其他集成经 marketplace 安装 |
| `functions/` 与 Runner 协议 | L2 轻量执行与固化函数，后端为 marketplace 插件 |

## 生态与设计方向

- **Starter Kits 与模板**（[#50](https://github.com/cospi-agent/cospi/issues/50)）：plain / personal / team、模板叠加、可选渠道、技能与 pi 扩展；实现范围以当前文档和 issue 状态为准。
- **多机与主从协同**（[#52](https://github.com/cospi-agent/cospi/issues/52)）：Git 管声明、按节点 JSONL 管事实、永不同步 SQLite，由 marketplace 插件承载异步协同。
- **市场生态**：[插件](https://github.com/cospi-agent/marketplace) 与 [技能](https://github.com/cospi-agent/skills)，覆盖个人复盘、团队审批、运维与消息渠道薄适配。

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


不要把 scoped 包名换成 npx cospi；可选市场插件先 inspect 权限再 install。

```

## 品牌标识

极简线条猫猫用横向躯干与两条腿摆出 π，呼应 pi 执行内核。提供同路径轮廓的 [黑金主版](docs/public/logo.svg)、[浅色背景纯黑版](docs/public/logo-light.svg) 与 [深色背景纯金版](docs/public/logo-dark.svg)，均为可缩放 SVG。

## License

MIT，见 [LICENSE](LICENSE)。
