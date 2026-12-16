---
layout: home

hero:
  name: cospi
  text: Git 为真源的个人与团队数字员工底座
  tagline: 基于 pi 执行内核、自建 ModelGW 与单写者状态机 Engine——省 token、凭据不泄密、权限可审计、双层可扩展。
  actions:
    - theme: brand
      text: 5 分钟快速上手
      link: /quickstart
    - theme: alt
      text: 总体架构
      link: /architecture
    - theme: alt
      text: 插件市场
      link: https://github.com/cospi-agent/marketplace

features:
  - title: Git 与本地文件即唯一真源
    details: 技能、工作流、权限清单、插件配置全在你的仓库里版本化管理；cospi create 生成即标准 Git 仓，自带 pre-commit 审计钩子与整包备份迁移。
  - title: 凭据可用，全链路零泄漏
    details: .env、MCP 与 Skill 照常运行；敏感文件由单一真源拦截不进 Git/MR/备份，工单输出、失败分支、drift 补丁、归档仓与外发插件（api.redact）全链路脱敏。
  - title: 双层扩展 + 权限白名单硬闸
    details: daemon 侧通过 PluginHost 声明式权限加载插件（支持多源市场 + sha256 校验）；worker 侧通过 pi_ext 逐票授权物化 pi 执行期扩展，支持 required 启动前 fail-closed。
  - title: 计量、预算与审批全自建
    details: 模型流量统一收口于 ModelGW，按用户×渠道×用途×模型×传输五维记账；原生支持具名票、OIDC、日预算硬软顶、破坏性四档审批与 OTLP 遥测。
  - title: 分级算力与薄渠道适配器
    details: L0 本机 worktree、L1 quicksand 硬件隔离 VM、L2 Cloudflare Worker 与外部拉取执行体同构运转；渠道插件只做验签、身份翻译与投递。
  - title: 面向多机与主从协同
    details: 永不同步 SQLite 文件——Git 管声明、按节点分片只追加 JSONL 管事实，配合 NAT 友好异步信封，通过插件按需扩展个人多机与团队主从集群。
---

## 三步启动你的数字员工

```bash
npx @cospi/cli create my-agent && cd my-agent
pnpm install
cospi service start && cospi doctor
```

> 环境要求：Node.js ≥ 23.6（原生 `node:sqlite` + TypeScript 零构建直跑）。打开控制面板：`http://127.0.0.1:3470/panel`。

---

## 核心能力全景

| 能力域 | 已落地实现 | 入口 / 参考 |
| --- | --- | --- |
| **执行内核** | SQLite + Drizzle 单写者状态机、并发 slot、崩溃后 `effects` 恰好一次重放、超时与终态 GC | [CLI 参考](./cli) · [架构图](./architecture) |
| **Router 对话层** | Mastra Agent + Vercel AI SDK 经 ModelGW 路由、确定性会话折叠（零模型成本）、wiki 盘点注入 | `cospi chat` · `/panel` |
| **分级算力** | L0 本机 worktree、L1 [quicksand](https://github.com/microsoft/quicksand) 硬件隔离 VM（9p 挂载）、L2 Cloudflare Dynamic Worker、外部/人类拉取执行体 | `submit --sandbox` · `remote_exec` |
| **凭据与数据安全** | `.env*`/私钥单一真源拦截、`workers/` 排除出备份、已知凭据库 + 特征规则全链路脱敏、`api.redact` | [配置手册](./config) · [迁移与更新](./upgrade) |
| **身份、权限与预算** | `principals.json` 具名票、OAuth2/OIDC 资源服务器、`identity ↔ person` 认领码、`config/grants.json`、`pre-commit` 审计、日预算 429 | `cospi audit` · `oauth.example.json` |
| **计量与可观测** | 五维用量台账（`settled` / `reported_external` 两本账）、日对账 `reconcile`、OTLP 三流导出、`/panel` 实时 SSE 面板 | `cospi usage` · `otlp.example.json` |
| **插件与市场** | `PluginHost` 权限硬闸 + `requires` 拓扑依赖 + 持久化 `cron` + 自有 HTTP/SSE 路由；内置 [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace) | [插件开发指南](./plugin-dev) |
| **MCP 门面** | 窄门四工具 stdio 门面（`submit_task`/`task_status`/`wiki_search`/`usage_query`）；**MCP 接入首选 [magpie](https://github.com/earendil-works/magpie)**（Library→MCP），cospi 不自建 MCP 商店 | [接入指南 §2](./integration) |
| **pi 执行期扩展** | 手工清单 + 插件 `api.piExtension` 声明合并、逐票 `pi_ext:<name>` `use` 闸、计划段 `readOnlySafe` 收窄、`0600` 配置注入、`required` fail-closed | [插件开发指南 §8](./plugin-dev) |
| **知识与自我进化** | 本地 `wiki`（FTS5 中文检索）+ 带 ACL 外部知识源、个人工作区 `curate` → `review`、托管仓 `repofs`、受保护自我进化环 | `cospi wiki` · `cospi repo` |
| **Hooks 与主动性** | OpenClaw 兼容文件夹热重载 Hooks、Trigger 两级过滤（规则 → 小模型 → Router）、Watchdog 停顿检测 | [Hooks 指南](./hooks) |
| **多机与主从（演进中）** | 节点角色防脑裂、防环 `hop_count`、受控 `sync` 插件面、Git 分支 + 按节点分片 JSONL + 异步信封 | [多机协同设计](./multi-node) |

---

## 文档导航

- **新手上手**：[快速上手（5 分钟）](./quickstart) · [介绍与推广](./promo) · [接入测试指南](./integration)
- **运维与参考**：[CLI 参考](./cli) · [配置手册](./config) · [数据迁移与更新](./upgrade)
- **扩展与架构**：[总体架构图](./architecture) · [插件与 pi 扩展开发](./plugin-dev) · [Hooks 指南](./hooks) · [多机同步与主从协同](./multi-node)
- **深度设计**：[设计宪法（DESIGN）](./DESIGN) · [调研报告（RESEARCH）](./RESEARCH)
