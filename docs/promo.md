# 介绍与推广

cospi 的一页自我介绍——文字版在 [快速上手](./quickstart)，下面这套社交卡可以直接拿去发小红书 / 公众号 / 社区帖（3:4，1080×1440）。

## 一分钟认识 cospi

**省 token 的个人数字员工平台**：接活（渠道/webhook/cron/观察源）→ 派单（Router 只分派不执行）→ 执行（本机/VM/远程/人，三档算力）→ 审计（五维台账 + OTLP 出库）。全程可查、可管、可迁移。

三个记忆点：

1. **计量审计全自建**——谁（user）、从哪（channel）、干了什么（ticket/session 树）、花了多少（token 台账）、耗时多久（stage 时间线），一行不漏；OTLP 三流出数到任意后端。
2. **安全分级到每一个动作**——破坏性四档、dry-run 先清单后人批、review 必须换执行体；不可逆动作不许超时自动批。
3. **迁移只要一条命令**——`cospi backup`/`restore` 整包带走，schema 开机自动迁移，数据永远是一个目录的事。

## 推广卡（3:4 · 1080×1440 · 可直接发布）

| 卡 | 内容 | 图 |
| --- | --- | --- |
| 封面 | 省 token 的数字员工 | ![封面](/promo/promo-cover.png) |
| 流水 | 四段流水，每一段都有账 | ![流水](/promo/promo-pipeline.png) |
| 能力域 | 一个平台，十大能力域 | ![能力域](/promo/promo-matrix.png) |
| 收束 | 三件事，让它敢托管真实工作 | ![收束](/promo/promo-takeaway.png) |

图片源文件在仓库 `docs/public/promo/`（1080×1440 PNG），发布时可直接下载使用。

## 发帖文案（可直接抄）

> **标题**：自建了一个"省 token 的数字员工"平台，账本终于在自己手里
>
> 做了一件事：把 agent 助手的执行、计量、审计、安全全部自建——
> · 五维台账（用户×渠道×用途×模型×传输）+ OTLP 出数，不依赖任何外部观测
> · 破坏性四档审批：不可逆的动作先出 dry-run 清单，人批了才执行
> · 插件自己写、市场装、随数据整包迁移
> · shadcn 任务看板、S3 形资产面；OpenClaw hooks 目录原样拷入即用
>
> 部署只要把 README 里的 Prompt 丢给任意 agent。
> github.com/cospi-agent/cospi

## 接下来

- 跑通它：[快速上手（5 分钟）](./quickstart)
- 接入测试：[接入测试指南](./integration)
- 自己写插件：[插件开发指南](./plugin-dev)
- 部署 Prompt：[README](https://github.com/cospi-agent/cospi#部署-prompt复制给任意-agent-即可部署)
