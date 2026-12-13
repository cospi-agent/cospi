# CLI 参考

统一入口：`mastrapi <命令>`（仓库根运行；本文用 `mastrapi` 代称 `node packages/cli/src/main.ts`——`pnpm mastrapi <命令>` 或 alias 均可）。全局环境变量：`MASTRAPI_HOME`（state 目录，默认 `.mastrapi`）、`MASTRAPI_TOKEN`（设了就开鉴权）。

## 进程与自检

| 命令 | 说明 |
| --- | --- |
| `mastrapi start` | 启动 daemon（网关+面板+worker 调度+插件装载）。幂等：已有实例时拒绝重复启动 |
| `mastrapi stop` | 停止 daemon（清 pid） |
| `mastrapi doctor` | **接入/升级后自检**：schema、daemon、gateway、principals、oauth、审批模板、插件、台账/工单/wiki 统计逐行报告 |
| `mastrapi backup [file]` | 打包 state 目录（默认 `mastrapi-backup-<日期>.tar.gz`）。daemon 运行中拒绝（防撕裂快照） |
| `mastrapi restore <file> [--force]` | 从备份还原到 state 目录；已有数据需 `--force`。daemon 运行中拒绝 |

## 任务

| 命令 | 说明 |
| --- | --- |
| `mastrapi submit "<任务>"` | 派单。常用 flag：`--user` 归属、`--channel` 渠道、`--alias` 模型档、`--repo` 绑仓、`--sandbox`（L1 VM）、`--exec external\|human`、`--caps a,b`、`--triage`（排障票）、`--max-calls N` / `--max-tokens N`（票级硬顶）、`--public`（放开外发全文）、`--destructive readonly\|artifact\|reversible\|irreversible`、`--review-of <ticket>` |
| `mastrapi chat "<话>"` | 走 Router 对话（可派单）；`--user` / `--channel` |
| `mastrapi ls [--stage s]` | 工单列表+阶段 |
| `mastrapi show <ticket>` | 单票详情：时间线、归属、台账、报告、人回合 |
| `mastrapi usage` | 台账五维聚合（user×channel×purpose×class×transport）+ 近期 stage 耗时 |
| `mastrapi trigger "<事件>"` | 外部事件入主动队列；`--kind`（同类计数用）、`--source`、`--key`（去重） |

## 排障链（triage）

| 命令 | 说明 |
| --- | --- |
| `mastrapi triage decide --ticket <id> --json '<状态>'` | 轮次裁决（continue/conclude/escalate，宿主判定不信任模型自评） |
| `mastrapi triage ask --ticket <id> --question q --options a,b [--default a]` | 候选反问（必须给候选） |
| `mastrapi triage reply --ticket <id> --choice x` | 人回执（含审批回合的"批准执行/拒绝"） |

## 知识与仓库

| 命令 | 说明 |
| --- | --- |
| `mastrapi wiki "<查询>" [--repo r] [--source s]` | 检索（同索引融合，source 过滤） |
| `mastrapi wiki --page <repo>/<path.md>` | 读页（走 ACL 面，无权限 403） |
| `mastrapi wiki --acl <repo>/<path> <persons\|public>` | 管页级 ACL |
| `mastrapi repo add/list …` | 托管仓库登记 |
| `mastrapi integrate [--but] [--push]` | 仓内工单集成（git stack 或 GitButler） |

## 执行体与算力

| 命令 | 说明 |
| --- | --- |
| `mastrapi submit --exec external "<任务>"` | 派给外部执行体（拉取面 `/v1/exec/*`） |
| `mastrapi submit --exec human "<任务>"` | 人执行体（提交即 waiting_human，回执即交付） |
| `mastrapi cf health\|status\|get\|submit …` | Cloudflare runner（Code Mode 远程算力） |

## 插件管理

| 命令 | 说明 |
| --- | --- |
| `mastrapi plugin list` | 已装插件（启停态/权限/来源/版本） |
| `mastrapi plugin install <spec> [--from url]` | 安装：spec=本地 `.ts`/本地目录（批量）/市场插件名（`--from` 市场 `marketplace.json` URL）；重装同名=升级 |
| `mastrapi plugin inspect <spec> [--from url]` | 只看不装（权限/版本/来源） |
| `mastrapi plugin enable\|disable <name>` | 启停（重启 daemon 生效） |
| `mastrapi plugin remove <name>` | 卸载（登记+文件） |

插件住 `<stateDir>/plugins/` 随 state 迁移；市场契约与写法见 [插件开发指南 §7](./plugin-dev#7-安装与分发本地-插件市场)。

## 身份与计量

| 命令 | 说明 |
| --- | --- |
| `mastrapi identity list` | 身份↔person 映射一览 |
| `mastrapi identity issue <provider> <external_id>` | 发一次性认领码 |
| `mastrapi identity bind <code>` | 认领绑定 |
| `mastrapi identity revoke <provider> <external_id>` | 解绑（留痕） |
| `mastrapi reconcile --settlement <file> --rate <积分/CNY> [--day YYYY-MM-DD] [--tol CNY]` | 日对账（超阈值 EXCEED + exit 1） |

## 典型巡检流

```bash
mastrapi doctor          # 自检
mastrapi ls              # 工单都在吗
mastrapi usage           # 账对不对
mastrapi wiki "架构"     # 检索通不通
```
