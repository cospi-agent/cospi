# 介绍与推广

cospi 的一页自我介绍——完整上手步骤见 [快速上手](./quickstart)，下面这套社交卡（3:4，1080×1440 PNG）可直接用于小红书、公众号或技术社区分享。

## 一分钟认识 cospi

**以 Git 与本地文件为唯一真源的个人与团队数字员工底座**：渠道只做薄适配（接活/投递）→ Router 只分派不执行 → Engine 单写者状态机 + 权限闸 → 分级执行体（L0 本机 / L1 硬件 VM / L2 Cloudflare / 外部节点）→ ModelGW 统一计量、预算控制与 OTLP 遥测。

四个核心特点：

1. **凭据可用不泄漏**——`.env`、MCP 与 Skill 照常跑，敏感文件由单一真源拦截不进 Git/MR/备份，输出、归档、日志与补丁全链路脱敏。
2. **计量与审计全自建**——谁（user）、从哪（channel）、干了什么（ticket/session 树）、花了多少（五维台账）、耗时多久（stage 时间线）逐行落库，支持 OTLP 三流导出。
3. **安全治理落到每个动作**——破坏性四档审批、计划段物理只读工具面、`pre-commit` 权限审计钩子，不可逆动作绝不超时自动放行。
4. **双层扩展 + 整包可迁移**——daemon 插件走 `permissions` 白名单与市场 `sha256` 校验，worker 侧 pi 扩展按票授权物化；`cospi backup` 一条命令整包换机。

## 推广卡（3:4 · 1080×1440）

| 卡 | 主题 | 预览 |
| --- | --- | --- |
| 封面 | 省 token 的数字员工 | ![封面](/promo/promo-cover.png) |
| 流水 | 四段流水，每一段都有账 | ![流水](/promo/promo-pipeline.png) |
| 能力域 | 一个平台，核心能力全景 | ![能力域](/promo/promo-matrix.png) |
| 收束 | 让它敢托管真实工作 | ![收束](/promo/promo-takeaway.png) |

图片源文件位于仓库 `docs/public/promo/`（1080×1440 PNG），可直接下载使用。

## 与同类产品对比

与 OpenClaw、Hermes Agent、编码 Agent 与流程编排平台的 11 个维度对比，见 [与同类产品对比](./comparison)。

## 社区分享文案模板

> **标题**：做了一个以 Git 为真源的开源数字员工底座 cospi，把权限、凭据安全和账本握在自己手里
>
> 分享一下最近打磨的开源项目 **cospi**：
> - **Git & 本地文件即真源**：`npx @cospi/cli create` 生成标准仓库，技能、配置、权限清单全版本化
> - **凭据可用不泄密**：`.env` / MCP 照常运行，Git/MR/备份硬拦截，出口/归档/补丁全链路脱敏
> - **双层扩展**：daemon 插件走权限白名单 + 插件市场，pi 执行期扩展按票授权物化
> - **全自建账本与治理**：ModelGW 五维 token 台账 + 日预算 429 + OIDC + OTLP 遥测 + 破坏性四档审批
>
> 仓库：[github.com/cospi-agent/cospi](https://github.com/cospi-agent/cospi)

## 下一步

- [5 分钟快速上手](./quickstart)
- [总体架构图](./architecture)
- [与同类产品对比](./comparison)
- [插件与 pi 扩展开发](./plugin-dev)
- [部署 Prompt（中文 README）](https://github.com/cospi-agent/cospi/blob/main/README.zh-CN.md#给-coding-agent-的部署-prompt)
