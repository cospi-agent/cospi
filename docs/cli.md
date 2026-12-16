# CLI 参考

统一入口：`cospi <命令>`（仓库根运行；本文用 `cospi` 代称 `node packages/cli/src/main.ts`——`pnpm cospi <命令>` 或 alias 均可）。全局环境变量：`COSPI_HOME`（state 目录，默认 `.cospi`）、`COSPI_TOKEN`（设了就开鉴权）。

## 进程与自检

| 命令 | 说明 |
| --- | --- |
| `cospi start` | 启动 daemon（网关+面板+worker 调度+插件装载）。幂等：已有实例时拒绝重复启动 |
| `cospi stop` | 停止 daemon（清 pid） |
| `cospi doctor` | **接入/升级后自检**：schema、daemon、gateway、principals、oauth、审批模板、插件、依赖四层一致（`@cospi/*` + lockfile + node_modules）、台账/工单/wiki 统计逐行报告；锁步/lockfile 不符即报错 |
| `cospi upgrade [target] [--dry-run\|--yes\|--no-restart\|--no-backup\|--skip-plugins\|--json]` | **一键升级（发布态）**：多包锁步 → 停服快照 → 受管文件重放 → 零模型试跑验活；失败自动回滚（命令仍非零退出）。target 缺省 `latest`，给旧版本号=降级回滚。详见 [数据迁移与更新](/upgrade) |
| `cospi upgrade status` | 只读体检：各 `@cospi/*` 声明/实装/最新版、锁步、依赖树与 lockfile 一致性、受管文件漂移、迁移账 |
| `cospi backup [file]` | 打包 state 目录（默认 `cospi-backup-<日期>.tar.gz`）。daemon 运行中拒绝（防撕裂快照） |
| `cospi restore <file> [--force]` | 从备份还原到 state 目录；已有数据需 `--force`。daemon 运行中拒绝 |

## 任务

| 命令 | 说明 |
| --- | --- |
| `cospi submit "<任务>"` | 派单。常用 flag：`--user` 归属、`--channel` 渠道、`--alias` 模型档、`--repo` 绑仓、`--sandbox`（L1 VM）、`--exec external\|human`、`--caps a,b`、`--triage`（排障票）、`--max-calls N` / `--max-tokens N`（票级硬顶）、`--public`（放开外发全文）、`--destructive readonly\|artifact\|reversible\|irreversible`、`--review-of <ticket>` |
| `cospi chat "<话>"` | 走 Router 对话（可派单）；`--user` / `--channel` |
| `cospi ls [--stage s]` | 工单列表+阶段 |
| `cospi show <ticket>` | 单票详情：时间线、归属、台账、报告、人回合 |
| `cospi usage` | 台账五维聚合（user×channel×purpose×class×transport）+ 近期 stage 耗时 |
| `cospi trigger "<事件>"` | 外部事件入主动队列；`--kind`（同类计数用）、`--source`、`--key`（去重） |

## 排障链（triage）

| 命令 | 说明 |
| --- | --- |
| `cospi triage decide --ticket <id> --json '<状态>'` | 轮次裁决（continue/conclude/escalate，宿主判定不信任模型自评） |
| `cospi triage ask --ticket <id> --question q --options a,b [--default a]` | 候选反问（必须给候选） |
| `cospi triage reply --ticket <id> --choice x` | 人回执（含审批回合的"批准执行/拒绝"） |


## 运行环境变量（只能设、不能读）

```bash
cospi env ls                                  # 只列 key + 残影（尾4位+长度），不回明文
cospi env set <KEY> <value>                   # 写入并即时生效（env:KEY 解析、worker、插件全部可见）
cospi env rm <KEY>
```

面板「环境变量」页同款语义（写需 admin 票面）；`env:KEY` 配置引用读这里（缺失仍 fail-closed）。

## 资产

```bash
cospi assets ls [prefix]                                 # 列资产（行首 A=已归档）
cospi assets put <key> <file> [--ticket tkt_x] [--type mime] [--expires ISO]
cospi assets get <key> [out]                             # 不给 out 直接打 stdout
cospi assets rm <key>
cospi assets sweep [--archive-days N] [--delete-days N]  # 归档/删除；daemon 每日自动跑
```

key=逻辑路径（S3 语义，拒绝 `../` 与绝对路径）；本地后端上对象与其子键前缀互斥（`a` 与 `a/b` 不能并存）。
## 知识与仓库

| 命令 | 说明 |
| --- | --- |
| `cospi wiki "<查询>" [--repo r] [--source s]` | 检索（同索引融合，source 过滤） |
| `cospi wiki --page <repo>/<path.md>` | 读页（走 ACL 面，无权限 403） |
| `cospi wiki --acl <repo>/<path> <persons\|public>` | 管页级 ACL |
| `cospi repo add/list …` | 托管仓库登记 |
| `cospi integrate [--but] [--push]` | 仓内工单集成（git stack 或 GitButler） |

## 执行体与算力

| 命令 | 说明 |
| --- | --- |
| `cospi submit --exec external "<任务>"` | 派给外部执行体（拉取面 `/v1/exec/*`） |
| `cospi submit --exec human "<任务>"` | 人执行体（提交即 waiting_human，回执即交付） |
| `cospi acp` | ACP v1 stdio 薄通道适配器(本机 IDE/Agent 接入,#67;仅本机回环) |
| `cospi tui [--once|--send 文本]` | **全屏 TUI**（工单/用量/聊天三视图,Tab 切换、↑↓ 滚动、i 聊天、q 退出;非 TTY 出单帧可管道） |
| `cospi runner health\|list` / `cospi fn list\|run\|deploy\|invoke\|remove` | L2 轻量算力与固化函数（平台中立 Runner，#64；后端插件经 marketplace 安装，厂商 CLI 已移除） |

## 插件管理

| 命令 | 说明 |
| --- | --- |
| `cospi plugin list` | 已装插件（启停态/权限/来源/版本） |
| `cospi plugin install <spec> [--from <源名\|url>]` | 安装：spec=本地 `.ts`/本地目录（批量）/市场插件名（缺省默认源起按名寻源，`--from` 指定源名或 URL 即时换源）；重装同名=升级 |
| `cospi plugin market [--all]` | 市场目录：默认源目录；`--all` 全源合并（每件标来源 `@源名`，同名默认源优先，单源故障不拖垮） |
| `cospi plugin source [add\|remove\|use]` | 多源管理：无参=在册源清单（`[默认]` 标记）；`add <名> <url>` 登记自建源、`remove <名>` 移除（official=重置内置）、`use <名>` 设默认源 |
| `cospi plugin inspect <spec> [--from <源名\|url>]` | 只看不装（权限/版本/来源） |
| `cospi plugin enable\|disable <name>` | 启停（重启 daemon 生效） |
| `cospi plugin remove <name>` | 卸载（登记+文件） |

插件住 `<stateDir>/plugins/` 随 state 迁移；市场契约与写法见 [插件开发指南 §7](./plugin-dev#7-安装与分发本地-插件市场)；默认商店=内置官方市场（[cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)），面板「插件」页可安装/启停/切换商店。

**多源并存**：官方内置市场与任意自建市场同挂（`state/sources.json` 持久；旧 `state/market.json` 单地址自动迁移为 `custom` 源）。安装按名寻源：默认源优先、其余在册源依次找；`cospi plugin market --all` 一次看全。

## 身份与计量

| 命令 | 说明 |
| --- | --- |
| `cospi identity list` | 身份↔person 映射一览 |
| `cospi identity issue <provider> <external_id>` | 发一次性认领码 |
| `cospi identity bind <code>` | 认领绑定 |
| `cospi identity revoke <provider> <external_id>` | 解绑（留痕） |
| `cospi reconcile --settlement <file> --rate <积分/CNY> [--day YYYY-MM-DD] [--tol CNY]` | 日对账（超阈值 EXCEED + exit 1） |

## 典型巡检流

```bash
cospi doctor          # 自检
cospi ls              # 工单都在吗
cospi usage           # 账对不对
cospi wiki "架构"     # 检索通不通
```
