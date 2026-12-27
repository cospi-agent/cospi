# CLI 参考

统一入口：`cospi <命令>`（仓库根运行；本文用 `cospi` 代称 `node packages/cli/src/main.ts`——`pnpm cospi <命令>` 或 alias 均可）。全局环境变量：`COSPI_HOME`（state 目录：**未设 = 向上找最近的 `cospi.json` 所在目录**，都没有才兜底 `<cwd>/.cospi` ⇒ `cospi create` 建在哪就跑在哪）、`COSPI_TOKEN`（设了就开鉴权）。

## 工程创建

| 命令 | 说明 |
| --- | --- |
| `cospi create [dir] [--template plain\|personal\|team\|<spec>] [--channels a,b] [--market-plugins a,b\|none] [--pi-ext a,b\|none] [--skills a,b] [--pm npm\|pnpm\|yarn\|bun] [--install] [--dir <path>] [--port N] [--user <名>] [--remote <url>]` | 脚手架建数字员工工程（`cospi init` 是旧名别名，唯一创建入口是 create）。生成 `package.json`、`cospi.json`、标准目录树、`config/grants.json`、pre-commit 审计 hook 与初始 Git 提交，外加简短底座 `soul.md`/`AGENTS.md`。安家规矩（issue#100）：personal 默认 `~/.cospi`（位置参数是名字不作落点，`--dir` 改落点；目标非空提示换名/合并/放弃，绝不覆盖）、team 默认当前目录（非空落 `./cospi-project/`）、`--port` 缺省 3470 且创建时做占用检测（被占换空闲口并写 `gw.json`，不杀进程）、默认用户名 personal=系统用户名 / team=`admin`（`--user` 可改，票面归属名）、`--remote` 挂 git remote（内容来源/备份通道）；端到端流程见 [快速上手](/quickstart) |

## 进程与自检

| 命令 | 说明 |
| --- | --- |
| `cospi start` | 启动 daemon（网关+面板+worker 调度+插件装载）。幂等：已有实例时拒绝重复启动 |
| `cospi stop` | 停止 daemon（清 pid） |
| `cospi service start\|stop\|restart\|status\|logs [-n N]\|install\|uninstall` | 服务化管理：常驻 daemon 的启停/状态/日志；`install`/`uninstall`=开机自启登记（平台支持以命令输出为准） |
| `cospi uninstall [dir] [--yes] [--dry-run]` | **卸载实例**：停该实例 daemon → 注销开机自启登记 → 删实例目录 → 注销全局实例登记表条目。缺 `dir`=当前实例（`COSPI_HOME` 或最近的 `cospi.json` 所在目录）。**安全闸**：目标里没有合法 `cospi.json` 就拒绝（非零退出，目录完好）；非交互必须显式 `--yes` |
| `cospi doctor [--prune]` | **接入/升级后自检**：schema、daemon、gateway、principals、oauth、审批模板、插件、依赖四层一致（`@cospi/*` + lockfile + node_modules）、台账/工单/wiki 统计逐行报告；锁步/lockfile 不符即报错。另报全局实例登记表（`~/.local/share/cospi/instances/instances.json`）里的失效条目，`--prune` 就地剪枝 |
| `cospi upgrade [target] [--dry-run\|--yes\|--no-restart\|--no-backup\|--skip-plugins\|--json]` | **一键升级（发布态）**：多包锁步 → 停服快照 → 受管文件重放 → 零模型试跑验活；失败自动回滚（命令仍非零退出）。target 缺省 `latest`，给旧版本号=降级回滚。详见 [数据迁移与更新](/upgrade) |
| `cospi upgrade status` | 只读体检：各 `@cospi/*` 声明/实装/最新版、锁步、依赖树与 lockfile 一致性、受管文件漂移、迁移账 |
| `cospi managed-replay` | 升级重放面（内部契约：`cospi upgrade` 以**新装 CLI** 调用）：受管文件落盘 + 版本迁移，输出单行 JSON；极少手工直用 |
| `cospi hooks doctor` | hook 体检：悬空订阅清单（订阅了但从不触发的事件——拼写错 / 已退役名），有悬空即非零退出 |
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

## 输出契约（output format）

| 命令 | 说明 |
| --- | --- |
| `cospi format list [--ticket <id>\|--channel <ch>]` | 按该票/渠道的渠道偏好与能力位列出可用输出 format（id + 一句话简介，无 schema）；`--ticket` 取票面渠道，`--channel` 显式给渠道，都不给=全表（#134） |
| `cospi format get <id> [--ticket <id>\|--channel <ch>]` | 取单个 format 的 description + 完整 JSON Schema（渠道外/未注册=报错，不猜契约） |

## 审批链（curate → review）

| 命令 | 说明 |
| --- | --- |
| `cospi curate --kind memory\|knowledge --path <逻辑路径> (--file <内容文件> \| --content <内容>) [--person <id>]` | 工作区文件**提审**（审计 hook 写 evidence），进 pending 队列；`cospi curate list` 同 `cospi pending` |
| `cospi review <pendingId> approve\|reject [--by <谁>]` | **批准=落地**（只 stage 本次批准的精确路径，绝不 `git add -A`；HEAD 被移动=拒、可重试）/ 拒绝=不落地；均留痕 |
| `cospi pending` | 卡壳清单：待审行 + 落地卡壳行（状态机可重试：`cospi review <id> approve` 重推） |

daemon 在跑=写走命令面（单写者）；真离线=写锁直写 state 库（WAL 多进程安全）。面板「审批」Tab 是同一队列的 UI 面（curate→review 的 pending/卡壳列表 + 批准/拒绝按钮，仅 admin/panel 视角渲染）。

### 破坏性四档（`submit --destructive`）

| 档 | 行为 |
| --- | --- |
| `readonly` / `artifact` | 轻档：打标直接跑 |
| `reversible` | 执行体自校验 + 补丁快照 |
| `irreversible` | 先 dry-run plan（计划模式，PLAN_BLOCKED_TOOLS 被封，worker 只准出清单）→ 交付后 `dryrun=awaiting` + `waiting_human` 人批堆栈（role=approval）→ `cospi triage reply --ticket <id> --choice "批准执行"`（或面板）→ 建执行派遣重跑（prompt 附已批计划） |

- **批准绑定 plan_hash**：计划清单变了（digest 不同）旧批准失效，须重新出计划再批（issue#20）。
- 拒绝=收口（ended）；审批超时 fail-closed 按拒绝——不可逆不许超时自动批。
- 候选反问与人批回合同走 `cospi triage ask` / `cospi triage reply`。


## 运行环境变量（值只能设不能读；scope 与过期见 issue #101）

```bash
cospi env ls                                  # 按 scope 分组:key + 残影(secret 全打码) + 必填/过期状态/缺项,不回明文
cospi env set <插件名>:<KEY> <value> [--expires <TTL|ISO>]  # scope 形(private 收口);TTL 30s/15m/2h/7d/1w 或 ISO
cospi env set <KEY> <value>                   # 旧全局形照读 + 迁移提示(env:KEY 解析照旧,即时生效)
cospi env rm <KEY>
```

面板「环境变量」页可看可设(清单/残影/作用域/必填/过期状态,写需 admin 票面;secret 永不回显明文但可设置/轮换);`env:KEY` 配置引用只解析全局形(缺失仍 fail-closed);**过期即失效**(读取视同缺失,required 过期=插件装载跳过+告警);改后重启生效。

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
| `cospi runner health\|list` / `cospi fn list\|run\|deploy\|invoke\|remove` | L2 轻量算力与固化函数（平台中立 Runner，#64；后端插件经 marketplace 安装，厂商 CLI 已移除）。**前置：已装载声明 `exec` 权限的 Runner 后端插件**——三个模板默认都不声明 `exec`，所以这两条在默认实例上返回空面而非报错（`cospi doctor` 的 `runner 后端` 行报状态）。空 Runner 面 ≠ 没有执行体：派遣走 Supervisor + 按派遣现铸的 worker 票面 |

## 插件管理

| 命令 | 说明 |
| --- | --- |
| `cospi plugin list` | 已装插件（启停态/权限/来源/版本） |
| `cospi plugin install <spec> [--from <源名\|url>]` | 安装：spec=本地 `.ts`/本地目录（批量）/市场插件名（缺省默认源起按名寻源，`--from` 指定源名或 URL 即时换源）；重装同名=升级 |
| `cospi plugin market [--all]` | 市场目录：默认源目录；`--all` 全源合并（每件标来源 `@源名`，同名默认源优先，单源故障不拖垮） |
| `cospi plugin source [add\|remove\|use]` | 多源管理：无参=在册源清单（`[默认]` 标记）；`add <名> <url>` 登记自建源、`remove <名>` 移除（official=重置内置）、`use <名>` 设默认源 |
| `cospi plugin inspect <spec> [--from <源名\|url>]` | 只看不装（权限/版本/来源） |
| `cospi plugin enable\|disable <name>` | 启停（重启 daemon 生效） |
| `cospi plugin reload <名>` | 热重载单个插件（需 daemon 运行；失败自动回退旧实例） |
| `cospi plugin remove <name>` | 卸载（登记+文件） |
| `cospi plugin upgrade <name> [--from <源名\|url>] [--force --yes] [--no-reload]` | 升级/降级单个已装插件（同版本 = no-op；降级必须 `--force --yes` 人批；失败自动回滚旧版快照 = 三保之一，命令仍非零退出；`--no-reload` 关闭热重载） |
| `cospi plugin outdated [--from <源名\|url>]` | 列已装插件中落后于注册表版本的条目（比对超时 8s；`cospi doctor` 的「过期插件」行同一真源） |

插件住 `<stateDir>/plugins/` 随 state 迁移；市场契约与写法见 [插件开发指南 §7](./plugin-dev#7-安装与分发本地-插件市场)；默认商店=内置官方市场（[cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)），面板「插件」页可安装/启停/切换商店。

**多源并存**：官方内置市场与任意自建市场同挂（`state/sources.json` 持久；旧 `state/market.json` 单地址自动迁移为 `custom` 源）。安装按名寻源：默认源优先、其余在册源依次找；`cospi plugin market --all` 一次看全。

## 技能商店（skill）

| 命令 | 说明 |
| --- | --- |
| `cospi skill market [--all]` | 商店目录（一个 Git 仓=一个市场） |
| `cospi skill inspect <名> [--from <源\|url>]` | 只看不装（SKILL.md 元数据 + env 需求与缺键指引） |
| `cospi skill install <名> [--from <源\|url>]` | 落盘 `skills/` 并写 `config/skills.lock.json`；重装同名=更新 |
| `cospi skill update <名>` / `cospi skill remove <名>` / `cospi skill list` | 更新 / 移除 / 一览 |
| `cospi skill source [add\|remove\|use]` | 多源管理（同 `plugin source` 语义） |
| `cospi skill share <名> --to <person:alice\|@dev\|group:dev\|*> [--level read\|use]` / `cospi skill unshare <名> --to <subject>` | 分享/收回技能授权（写 `config/grants.json` 真源；裸名归一 `person:<名>`，`@dev`→组） |
| `cospi grant [list]\|add <subject> <resource-id> [--level read\|use] [--note 说明]\|remove <subject> <resource-id>` | 通用授权面（skill/mcp/workflow/pi_ext 同口径；未登记资源拒发悬空 grant） |

SKILL.md frontmatter 可用 `env:` 块清单声明需要的环境变量（`- name: KEY / required: true / secret: true / desc: 去哪拿`，**只写键名，值不进仓也不回显**）；`cospi skill inspect/install` 会列出缺哪个 key 并给出 `cospi env set <KEY> <值>` 指引（缺必填 key 不拦安装，只指引）；声明形制错（缺 `name`、写了 `scope:`、布尔写错）会被安全闸拒装（fail-closed，`--prune` 前 `cospi doctor` 也会点名）。技能**只落盘**（Agent 按 SKILL.md 使用，绝不执行脚本）。来源解析：`--from` 显式 > `COSPI_SKILLS_URL`（本地镜像/测试）> 在册源；官方默认源 [cospi-agent/skills](https://github.com/cospi-agent/skills)。

面板「技能」tab 走同一套数据面：`GET /panel/skills`（已装清单 + 每个技能的 env 需求：**只给键名与设/未设状态，值永不回显** + 授权覆盖 `grants`：谁有 `read`/`use`）、`GET /panel/skills/market`（市场浏览，panel/admin 面）、`POST /panel/skills`（`install`/`update`/`remove`，以及授权增删 `grant-add`/`grant-remove`：body `{op, name, subject, level?}`，admin 写门，非 admin 403）。已装清单按票面 `.can` 过滤（不是恒全开）；行内设 env 走 `POST /panel/env`（admin 门，技能声明为 secret 的键按 secret 打码）。授权增删直接写 `resource_grant` 真源（`config/grants.json`，与 `cospi grant` 同一条）：裸名归一 `person:<名>`、`@组`/`group:` 为组；`*` 与 `legacy:` 主体被白名单拒（撤销 default deny 的后门不在这）；只有 catalog 登记过的技能才能发授权（悬空拒，404）；`use` 满足 `read`，撤权即收紧。无 grant 即无人可用（默认 deny）；`create` 的 owner 白名单 `person:<owner> → * use` 覆盖全部资源；需要全员开放用 CLI `cospi skill share <名> --to *`（显式本地动作）。

## 身份与计量

**凭据即身份，不建账号体系**：访问令牌（票面）直接定义身份与权限，登记在 `<stateDir>/principals.json`（0600，token→{user,scope,hard_cny,soft_cny,label,created_ts,created_by,last_used_ts,expires_ts}）。**一人多 key 是一等公民**（issue#261）：一个人名下可以同时挂多把票（每人每设备一把、外呼服务一把、执行体工作票面一把），管理面因此按「人」与「把」两级寻址。

**本地 passkey（WebAuthn，issue#161）**：面板/本机登录可用 passkey，**仅 `http://localhost:<port>` 可用**（RP ID=localhost；`127.0.0.1` / LAN IP 在 Chrome 下不能用于 WebAuthn，面板会给出可行动提示）。admin 在面板「身份」页给 person 注册凭据（只存公钥），登录走 `POST /v1/auth/passkey/login/options|verify`，成功发与 `/v1/auth/*` 同形的 chat 票 + `cospi_token` HttpOnly cookie；challenge 一次性 + 短 TTL（登录 2 分钟 / 注册 5 分钟），伪 origin、challenge 重放、counter 回退、吊销后登录一律 401；带跨源 `Origin` 头的写请求一律 403（CSRF 防线）。

| 命令 | 说明 |
| --- | --- |
| `cospi token list [--user <名>]` | 票面一览（展示恒脱敏 `tk_...****后4位`）；`--user` 只列那一个人名下的全部 key，按人聚合，逐把给出「上次用过（`last_used_ts`）/ 签发于 / 谁签发的（`created_by`）」 |
| `cospi token issue --user <名> [--scope admin\|panel\|chat\|worker] [--hard N --soft N]` | 发具名票：票面 `tk_` + 48hex（24B 随机）；`--hard`/`--soft` 记日预算（元）。新票记 `created_by`＝签发者（走 daemon 时＝调用方 person，离线直写＝`local`）。`<名>` 必须对得上成员档案（issue#263：`person` 表为空或写 `local` 除外），且档案角色不是 `admin` 时发不出 `admin` 档 |
| `cospi token rotate --key <票面> \| --user <名>` | 轮换：发新→作废旧（时点切换、零停机）；旧票即刻拒（天然 fail-closed，无宽限窗）。`--key` 只换那一把（**缺省口径**，同人其余各把照旧可用）；`--user` 换该人**全部**（1:1 换发，档位/预算/时效逐把沿用） |
| `cospi token revoke --key <票面> \| --user <名>` | 作废（留痕）。`--key` 只吊那一把，该人其余各把仍可登录（输出会说出「还剩几把」）；`--user` 把该人**全部**吊光，不留静默漏掉的那把 |
| `cospi identity list` | 身份↔person 映射一览 |
| `cospi identity issue <provider> <external_id>` | 发一次性认领码 |
| `cospi identity bind <code>` | 认领绑定 |
| `cospi panel local` | 武装本机免登录面（issue#262）：铸一把 30 天档的 **chat 档会话票**（`label=local-session`、绑 `local`）；之后本机浏览器打开 `/panel` 自己换 cookie，不必每次抄票面或输配对码 |
| `cospi identity revoke <provider> <external_id>` | 解绑（留痕） |
| `cospi identity person <person-id> [admin\|user]` | 建成员档案（缺省 user；重名幂等，不产生第二份档案） |
| `cospi identity role <person-id> <admin\|user>` | 改成员角色；降级当场吊销该人名下 admin 档票面，不留「角色降了、票还是 admin」的窗口 |
| `cospi reconcile --settlement <file> --rate <积分/CNY> [--day YYYY-MM-DD] [--tol CNY]` | 日对账（超阈值 EXCEED + exit 1） |

**分权（scope，票面定权限）**：

| scope | 权限面 |
| --- | --- |
| `admin` | 管理员：全量读（他人票 / 审计包 / 台账）+ 审批与管理 |
| `panel` | 看板全量视图（只读观察） |
| `chat` | 仅本人（foreign 审计包 403），默认 |
| `worker` | 执行体 |

- 票登记 `<stateDir>/principals.json`（0600）：**每次请求现读，改文件即生效**（不重启）；token 动作一律入 `domain_events`（`token.issued|rotated|revoked`，含作废旧票与操作者）可审计。
- **按人还是按把，必须显式给（issue#261 行为变更）**：`rotate`/`revoke` 不再收「用户名或旧票」这种两义位置参数。`--key` 只动那一把，`--user` 动该人全部；两个都不给或都给 ⇒ 拒做（exit 1），不猜。旧口径的 `revoke <用户名>` 只删命中的**第一把**却照样回成功，一人多 key 时就是「以为全吊了、实际还剩两把」。
- **`last_used_ts` 是节流回写，不是每请求写盘（issue#261）**：鉴权闸每次请求都会查票面，直写就是每请求重写一次 `principals.json`。`createPrincipalTouch` 给的上界是**每票每 60 秒 1 次**——窗口内的命中只查内存 Map（零 I/O），出窗才读一次文件、改一个字段、写回去。所以「这把最近还用过吗」答得出（首次命中与 60 秒后的命中都写），但热路径不随请求量写盘。
- 双路径同语义：daemon 在跑 → `GET /v1/admin/tokens`（脱敏列表，含 `last_used_ts`/`created_by`）/ `POST` issue|rotate|revoke（admin 专属，fail-closed；`rotate`/`revoke` 要带 `match:"key"|"user"`，缺省 `key`）；真离线 → 写锁直写 principals.json + `engine.emit` 入账。两条写面的 `--key`/`--user`（`match`）口径同口径。
- legacy 全量读不变：`daemon.secret` / `COSPI_TOKEN` / 兼容 token（CLI token scope=admin）。
- **本机免登录面（issue#262）**：`POST /v1/auth/local` 把上面那把会话票换成 cookie，三个条件缺一不可——**绑环回** ∧ 名单里有那把票 ∧ `principals.json` 是 0600。绑 `0.0.0.0`/网卡 IP 时这条面**根本不存在**（回 404，不是 403/401：不给探测者「这里有个免登录口」的信号）；权限宽于 0600 拒用（403 + hint）。换到的票是 chat 档 + 绑 person ⇒ **免登录 ≠ 全量读**，跨人读面仍要 `READ_ALL_RESOURCE` 或委托项。关掉它：`cospi token revoke --user local`（撤销即关，**不自动补铸**）。
- **签发即校验成员档案（issue#263）**：`principals.json` 的 `user` 与 `person.id` 过去是两套命名空间、互不校验，而归因/台账收窄/审计回查全按 `user` 这个名字对齐 ⇒ 名字写错时「只看本人」这条收窄**静默失效**（收窄到一个不存在的名字上 = 什么都看不到，管理档的账还记到不存在的身份上）。现在签发时挡：`user` 必须对得上成员档案，或是本地别名 `local`；`person` 表为空（personal/plain 模板的默认形态）⇒ 照发，单人实例的默认登录不受影响。角色是档位真源：档案角色不是 `admin` ⇒ 拿不到 `admin` 档（与「降级当场吊销」那条对接）。校验只在**签发时**做，热路径不每请求回查 `person` 表。
- 面板同一 SPA 按 principal 出数据：admin/panel 视角=全量+审批 Tab；chat 视角=仅本人、无审批面（UI 不渲染）。
- 预算与幂等：`hard_cny` 日硬顶（达顶下一笔 429）、`soft_cny` 日软线（越过发一条 `budget.soft` 域事件）；Effects `once_key` 幂等（同 once 只落一行，重复=dedup）。

## 审计包（一票全记录）

| 命令 | 说明 |
| --- | --- |
| `cospi audit` | **授权审计**（pre-commit hook 主体，纯读）：manifest（`config/grants.json` / `config/repos.json` / `cospi.json`）与 git 暂存资源清单交叉核对——悬空授权 / 暂存删资源 / 缺真源清单 / 密钥特征即拦提交（非零退出）；不建库不写 catalog |

一票的全记录（**审计包**）从面板票行「审计包 / jsonl」导出入口（票详情内也有）拿，或直接拉端点：

- `GET /panel/audit?ticket=<id>&format=json|jsonl`（Bearer 票面；面板端口默认 3470）
- `json`=整包存档（`{exported_ts, ticket, assignments, timeline, ledger, events, tool_history, artifact_links, im_notify, effects}`）；`jsonl`=一行一记录，`kind` 先六类（`export / ticket / assignment / stage / ledger / event`，M10 契约不变），后接 issue#236 追加四类（`tool_history / artifact_link / im_notify / effect`，各带份数上限，`Engine.auditBundle` 收口）
- 权限：本人 / admin / panel 可拉；chat 票拉**他人**审计包=403（整条执行史，不存在"看一眼"）

### 只读聚合面（issue#236）

面板只读面与 admin 面同形制、数据同源（`Engine.toolTrace` 跨派遣聚合 / `Engine.decisionReplay` 库 ∪ 归档回放；只读零新表零新写）：

- `GET /panel/trace?ticket=<id>&limit=<N>` — `{ticket, chain}` 与 `/v1/admin/trace` 同形制；assignment 节点带 `trace` 数组（每派遣 N 条，≤1024 clamp；面板侧缺省 1024，admin 侧缺省=不带 trace 数组）
- `GET /panel/tree?ticket=<id>` — 票树（父子链）：`{ticket, root, depth, members[], truncated}`，沿 `ticket.parent_id` 取锚点票所在的整棵树；每个成员带 `depth`（距根层深，根=0）/ `stage` / 两本账成本（`cost`=settled，`cost_external`=reported_external 单列不并账）/ 逐 stage 耗时 `steps` 与 `total_ms`。成员 ≤200 票、耗时行 ≤2000，超限 `truncated=true`（只截断不抛）；非 full 主体只见本人票

- `GET /panel/decisions?point=&subject=&since=&limit=50` — 决策回放：库内 `decision_log` 窗口 ∪ 归档 JSONL（ts 降序，limit ≤200）；非 full 主体只回放本人票的决策
- `GET /panel/events?scope=ticket|assign|trigger|actions|all` — domain_events 按 category 聚合（`{scope, truncated, groups}`，每行带跳票锚点 `ticket` 字段）；`&format=csv|jsonl`=导出；不带 `scope`=SSE / `?since=` 游标页行为不变
- `GET /v1/admin/ticket?id=<id>&track=<N>` — 带 `track` 时回包加 `data.tool_trace`（每派遣 N 条，≤1024）

## 典型巡检流

```bash
cospi doctor          # 自检
cospi ls              # 工单都在吗
cospi usage           # 账对不对
cospi wiki "架构"     # 检索通不通
cospi token list      # 票面都在吗(脱敏)
```

一票全记录巡检（审计包 jsonl 一行一记录，直接 grep/jq 复核）：

```bash
curl -s "http://127.0.0.1:3470/panel/audit?ticket=tkt_x&format=jsonl" \
  -H "Authorization: Bearer $TOKEN" | grep '"kind":"stage"'
```
