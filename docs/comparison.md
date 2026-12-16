# 与同类产品对比

同样是自托管 Agent，OpenClaw、Hermes Agent 与 cospi 的差别不在能力清单，而在「替谁办事、谁来把关、出了事怎么追」。下图是 11 个维度的定性对比（cospi 与 OpenClaw、Hermes Agent、编码 Agent、编排平台）：

![cospi vs OpenClaw / Hermes Agent](/comparison/cospi-vs-openclaw-hermes.svg)

图片源文件位于仓库 `docs/public/comparison/cospi-vs-openclaw-hermes.svg`（矢量，可直接下载使用）。

## 一句话定位

- **OpenClaw / Hermes Agent**：个人自托管的「全能助理」，赢在一个人用得爽；前者偏连接广度（聊天软件入口 + 自主操作电脑），后者偏学习深度（从完成任务自动提炼技能）。
- **编码 Agent**：仓库内的长程编码代理，只管工程交付。
- **编排平台**：可视化工作流，确定性执行，不自主决策。
- **cospi**：受治理的 Agent 系统——前台 Router + 工单 + 审批，把「谁能让 Agent 做什么」变成系统规则，目标是让一个团队敢用、出问题能追责。

## 对比明细

| 维度 | cospi | OpenClaw | Hermes Agent | 编码 Agent | 编排平台 |
| --- | --- | --- | --- | --- | --- |
| 定位 | 企业级、受治理：前台 Router + 工单 + 审批 | 本地优先的自主个人助理 | 会自我成长：越用越懂你，MIT | 仓库内的长程编码代理 | 可视化工作流，确定性执行 |
| 谁在用 | 团队 / 组织；人多数时候是审批者与管理者 | 单个用户 | 单个用户；跨端同一助理 | 开发者 | 业务搭建者 |
| 运行形态 | 常驻 daemon + 插件宿主 + 工单 worker + 本地 CLI | gateway–node–agent，带心跳定时自唤醒 | 同一 Agent 跨桌面 / CLI / IDE / 聊天 | CLI / IDE 内进程 | 服务端流程引擎 |
| 入口 | IM 渠道插件、面板、本地 ACP、MCP（走 magpie） | WhatsApp / Telegram / Slack / Signal 等 | 桌面 App、CLI、IDE，20+ 消息平台 | 终端、编辑器 | Web 编辑器 + Webhook |
| 状态与真源 | **Git 与本地文件是唯一真源**，可复现、可回滚、可断代更新 | 本地 Markdown 文件 | 本地 SQLite + 全文检索 | 仓库 + 会话上下文 | 平台数据库 |
| 记忆与技能 | Skill 商店（sha256 校验）+ fn-distill 只产草稿、人工审批后固化 | 社区 Skill 生态，安装即用 | 学习闭环：从完成任务提炼技能 | 规则文件 / 提示词 | 人工搭流程，无自动提炼 |
| 权限与审批 | permissions 封闭词表「声明=使用」、权限闸、审批流、高危动作 fail-closed | 靠用户自己看住；社区关注其安全风险 | 命令审批、平台授权、隔离执行可选 | 按工具逐个确认 | 节点级凭据 |
| 审计与计量 | **usage_ledger 台账、domain_events 全链路**、预算硬顶、凭据脱敏 | 无统一台账 | 会话可检索，无组织级台账 | 会话日志 | 运行日志 |
| 多机协同 | **agent-mesh 主从信封、标签路由、L2 跨机 Runner** | 单机为主；gateway 可连 node | 部署形态多，但仍是单实例 | 单机 | 服务端集中 |
| 代码执行 | L2 平台中立 Runner：ephemeral 沙箱 + 固化函数，可接本地 / OpenCompute / Cloudflare | shell、浏览器、文件，直接操作本机 | 浏览器、命令、文件，可委托隔离子 Agent | 本地命令执行 | 各节点自带 |
| 扩展生态 | 插件市场 + Skill 商店，规模小，刚起步（cospi 尚未公开） | MIT，社区 Skill 与插件，增长极快 | MIT，数百贡献者，兼容 200+ 模型 | 官方工具链 | 成熟节点库 |

## 怎么读这张表

它们赢在「一个人用得爽」，cospi 做的是「一个团队敢用、出问题能追责」。所以对外讲 cospi 时，不必用「个人 AI 助理」的叙事去比社区体量——该讲的是受治理、可审批、可审计、可多机。

> 说明：cospi 信息来自本仓；OpenClaw / Hermes Agent 信息来自公开资料（截至 2026-12），对比维度为定性归纳，不作为功能承诺。

## Comparison (English summary)

OpenClaw and Hermes Agent are personal, self-hosted all-in-one assistants optimised for a single user, while cospi is a governed agent system for teams: Router front desk + tickets + approvals turn "who may let an agent do what" into system rules. cospi keeps Git and local files as the single source of truth, meters every call via `usage_ledger` and `domain_events`, gates plugins with a fail-closed `permissions` whitelist, and coordinates multiple machines through `agent-mesh` and L2 runners — dimensions where personal assistants, coding agents and workflow platforms do not compete. See the chart above (`docs/public/comparison/cospi-vs-openclaw-hermes.svg`) for the full side-by-side table.
