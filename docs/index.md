---
layout: home

hero:
  name: cospi
  text: Git 为真源的个人与团队数字员工底座
  tagline: 基于 pi 执行内核、自建 ModelGW 与单写者状态机 Engine，统一处理计量、凭据保护、权限与扩展。
  image:
    src: /logo.svg
    alt: cospi 极简线条猫猫 π 标识
  actions:
    - theme: brand
      text: 快速上手
      link: /quickstart
    - theme: alt
      text: 总体架构
      link: /architecture
    - theme: alt
      text: 插件市场
      link: https://github.com/cospi-agent/marketplace

features:
  - title: Git 与本地文件即唯一真源
    details: 技能、工作流、权限清单、插件配置在自己的仓库里版本化管理，带 pre-commit 审计与备份迁移。
  - title: 凭据保护与全链路脱敏
    details: 敏感文件排除出 Git、MR 与备份；工单、失败分支、补丁、归档与插件出口统一脱敏。
  - title: 双层扩展与权限闸
    details: daemon 侧 PluginHost 声明权限加载插件；worker 侧 pi 扩展逐票授权物化，支持计划段收窄和 required 预检。
  - title: 计量、预算与审批
    details: ModelGW 五维台账、具名票、OIDC、日预算、破坏性四档审批与 OTLP 遥测。
  - title: 分级算力与薄渠道
    details: L0 本机 worktree、L1 硬件隔离 VM、平台中立 L2 Runner 与外部拉取执行体，渠道只做适配。
  - title: 多机与主从协同
    details: 永不同步 SQLite；Git 管声明、按节点 JSONL 管事实，插件承载异步协作。
---

## 从 npm 创建工程

```bash
npx @cospi/cli@latest create my-agent --pm npm --no-install
cd my-agent
npm install
```

在新工程根目录按 [快速上手](./quickstart) 配置 `gw.json` 与受控密钥后启动：

```bash
npx @cospi/cli service start
npx @cospi/cli doctor
```

环境要求为 Node.js ≥ 23.6、npm、Git。发布包使用编译后的 JavaScript，不需要克隆源码或全局安装 CLI。这里 npm 包名是 `@cospi/cli`，不要换成 `npx cospi`；正常安装需包含脚手架声明的 devDependencies。控制面板位于 `http://127.0.0.1:3470/panel`。

## 核心能力全景

| 能力域 | 实现与入口 |
| --- | --- |
| 执行内核 | SQLite + Drizzle 单写者状态机、并发 slot、持久化 effects 与恢复、超时、GC；[CLI](./cli) · [架构](./architecture) |
| Router 对话层 | Mastra Agent + Vercel AI SDK，经 ModelGW；确定性会话折叠与 wiki 盘点；`npx @cospi/cli chat` |
| 分级算力 | L0 worktree、L1 quicksand VM、平台中立 L2 Runner 与固化函数、外部/人类执行体 |
| 凭据与数据保护 | 敏感文件拦截、临时区排除出备份、已知凭据与特征脱敏；[配置](./config) · [迁移](./upgrade) |
| 身份与权限 | principals、OAuth2/OIDC、identity ↔ person、版本化 grants 与审计 |
| 计量与可观测 | 五维台账、reconcile、OTLP、面板 SSE；`npx @cospi/cli usage` |
| 插件与市场 | PluginHost 权限、requires、cron、HTTP/SSE、[官方市场](https://github.com/cospi-agent/marketplace)；[插件开发](./plugin-dev) · [市场与分发面](./plugin-market) |
| MCP 工具面（HTTP 单面） | daemon `POST /v1/mcp`（#151 起唯一面，13 个登记工具：submit_task / ticket_query / usage_query / event_query / registry_query / effect_query / format_list / format_get / drift_inspect / skill_list / skill_get / skill_run / wiki_search）；[客户端接入](./integration) |
| magpie 插件 | Agents 页管理 cospi（写入 `~/.cospi/magpie.json` 全局覆盖）+ page 加载 cospi 面板；[插件指南](./magpie) |
| pi 执行期扩展 | 手工与插件声明合并、逐票授权、计划段收窄、required 预检；[开发指南](./plugin-dev) |
| 知识与自我进化 | FTS5、ACL 知识源、memory / knowledge、curate → review、repofs 与受保护进化 |
| Hooks 与主动性 | 文件夹热重载 Hooks、两级过滤 Trigger、Watchdog；[Hooks](./hooks) |
| 多机与主从 | 节点角色、防环 hop_count、受控 sync、Git / JSONL / 信封；[多机协同](./multi-node) |

## 文档导航

[快速上手](./quickstart) · [对比](./comparison) · [介绍与推广](./promo) · [接入指南](./integration)

[CLI](./cli) · [配置](./config) · [迁移与更新](./upgrade) · [magpie 插件](./magpie)

[架构](./architecture) · [插件与 pi 扩展](./plugin-dev) · [Hooks](./hooks) · [多机](./multi-node)

[设计宪法](./DESIGN) · [调研报告](./RESEARCH)
