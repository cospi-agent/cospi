# CLI 参考

统一入口 `npx @cospi/cli <命令>`（在 cospi 源码仓里开发时是 `node packages/cli/src/main.ts <命令>`，本文用 `cospi` 代称）。

**两个全局环境变量**决定"在哪跑、要不要鉴权"：

- `COSPI_HOME` — state 目录。未设 = 从 cwd 往上找最近的 `cospi.json` 所在目录，都没有才兜底 `<cwd>/.cospi`。
- `COSPI_TOKEN` — 设了就开鉴权，全路由要 Bearer / cookie。

**flag 语法**：只有 `--xxx` 是 flag（`--key value` 或裸 `--key`）。**单横线 `-n` 会被当成位置参数**，不是 flag——`service logs -n 100` 里的 `-n 100` 不进 flag 表，要写 `--n 100`。

:::tip 哪些命令要 daemon 在跑
`chat` / `submit` / `trigger` / `triage` / `usage` / `format` / `integrate` 走 daemon 的 HTTP 面，**daemon 停了就是不通**。
`ls` / `show` / `assets` / `wiki` / `audit` 直读本地库，离线可用。
`fn` 的写面与 `grant` 要写库 ⇒ **daemon 持锁时直接拒写退出**，不等锁、不丢写。`runner list|health` 与 `fn list` 只读，不取锁。
:::

---

## 建工程

```bash
cospi create [dir] [--template plain|personal|team|<spec>] [--dir <path>] [--port N] [--user <名>]
             [--pm npm|pnpm|yarn|bun] [--install|--no-install] [--remote <url>]
             [--channels a,b] [--market-plugins a,b|category:<词>|none]
             [--pi-ext a,b|none] [--skills a,b|category:<词>|none]
```

落点、默认用户名、端口探测的规矩见 [快速上手](/quickstart)。`cospi init` 是 `create` 的旧名别名。

非 TTY（脚本 / CI / 管道）= 非交互：不提问、按 flag 确定性落盘、**不自动 install**。`--remote` 在非交互下必须给完整 git URL。

---

## 进程与自检

```bash
cospi service start | stop | restart | status | logs [--n N] | install | uninstall
cospi start [--gw-port N] [--host <host>]      # 前台跑 daemon（调试用）
cospi doctor [--prune]
cospi backup [file]
cospi restore <file> [--force]
cospi uninstall [dir] [--yes] [--dry-run]
```

- `--gw-port N` 覆写端口**并落盘回 `gw.json`**；`--host` 的优先级是 `flag > gw.json > COSPI_HOST > 127.0.0.1`。
- `service logs` 的行数用 `--n`（缺省 40）。写成 `-n` 不生效。
- `service install` 写 macOS LaunchAgent 或 systemd user unit，**钉的是 `process.execPath` 绝对路径**，不依赖 PATH。Windows 没有这一档。
- `doctor` 会报全局实例登记表（`~/.local/share/cospi/instances/instances.json`）里的失效条目，`--prune` 就地剪枝。
- `backup` / `restore` 在 **daemon 运行中拒绝执行**（防撕裂快照）；`restore` 到已有数据的目录要显式 `--force`。
- `uninstall` 的目标里没有合法 `cospi.json` 就**拒绝删**（非零退出，目录完好）；非交互必须显式 `--yes`。

### 升级

```bash
cospi upgrade                  # 升到最新（全部 @cospi/* 锁步对齐）
cospi upgrade 0.5.0            # 指定版本；给旧版本号 = 降级，走同一条安全流水线
cospi upgrade --dry-run        # 只打印计划，零写入
cospi upgrade [--yes] [--no-restart] [--no-backup] [--skip-plugins] [--json]
cospi upgrade status           # 只读体检：版本 / 锁步 / 受管文件漂移
cospi managed-replay         # 升级重放面（内部契约，极少手工直用）
```

流水线六步与回滚口径见 [数据迁移与更新](/upgrade)。

---

## 派单与对话

```bash
cospi chat "梳理这个仓库的结构" --session s1 [--user u] [--channel c] [--scene <场景>] [--model-alias <alias>]

cospi submit "给示例函数补全边界测试" [--user me] [--channel cli] [--alias worker] [--repo r]
cospi submit "…" --sandbox                       # L1 硬件隔离 VM
cospi submit "…" --exec external                 # 派给外部执行体（等 /v1/exec/poll 领取）
cospi submit "…" --exec human                    # 人执行体：提交即 waiting_human
cospi submit "…" --triage                        # 排障票
cospi submit "…" --max-calls 40 --max-tokens 200000
cospi submit "…" --public                        # 放开外发全文
cospi submit "…" --destructive irreversible      # 先出计划再人批
cospi submit "…" --review-of <ticket>            # 互审：同 alias 会被拒

cospi ls [--stage <stage>]
cospi show <ticket>
cospi usage
cospi trigger "<事件>" [--kind k] [--source s] [--key k]
```

- `chat` 的缺省：`--session default`、`--user local`、`--channel cli`。
- `trigger` 的 `--kind` 与 `--source` 缺省都是 `manual`；`--key` 做"同一进展点只报一次"的去重。
- `--caps a,b` 声明任务所需能力；未声明按最小集 `model.local`。能力不足 ⇒ poll 看不到、claim 409，双向 fail-closed。

---

## 审批链

```bash
cospi curate --kind memory|knowledge --path <逻辑路径> (--file <内容文件> | --content <内容>)
             [--person <id>] [--summary 说明] [--tags a,b]
cospi curate list                    # 等价于 cospi pending
cospi pending                        # 待审 + 落地卡壳
cospi review <pendingId> approve|reject [--by <谁>]
```

- `review approve` **只 stage 本次批准的精确路径**，绝不 `git add -A`；HEAD 被移动 = 拒，可重试。
- 面板「审批」页是同一队列的 UI 面。
- 审批超时按**拒绝**收口；不可逆操作不许超时自动批。

```bash
cospi triage decide --ticket <id> --json '<状态>'          # 裁决：continue / conclude / escalate
cospi triage ask --ticket <id> --question q --options a,b [--default a]
cospi triage reply --ticket <id> --choice x
```

反问**必须给候选**（空候选拒装载），回执必须 ∈ 候选。`triage decide` 的 calls / tokens 取台账权威值，**不信模型自评**。

---

## 知识与资产

```bash
cospi wiki "查询词" [--repo r] [--source s]        # 检索
cospi wiki --page <repo>/<path.md>                 # 读页（走 ACL 面，无权限 403）
cospi wiki --acl <repo>/<path.md> "<person[,person]>|public"

cospi assets ls [prefix]                           # 行首 A = 已归档
cospi assets put <key> <file> [--ticket tkt_x] [--type mime] [--expires ISO]
cospi assets get <key> [out]                       # 不给 out 就打到 stdout
cospi assets rm <key>
cospi assets sweep [--archive-days N] [--delete-days N]

cospi repo ls | add <name> <git-url> | sync | branches | work <name> <ticketId>
cospi integrate <repo> <ticketId…> [--push] [--but]
```

- 资产 key = 逻辑路径（S3 语义），拒绝 `../` 与绝对路径；本地后端上对象与其子键前缀互斥（`a` 与 `a/b` 不能并存）。
- 生命周期：`expires_ts` 过期即删 → 活跃超 30 天进冷存（仍可 get）→ 归档超 90 天删。daemon 每日自动 sweep。
- `repo add` 写穿 `config/repos.json`；`integrate` 做仓内工单集成（git stack 或 GitButler）。

---

## 身份、票面与授权

**凭据即身份，不建账号体系。** 票面登记在 `<stateDir>/principals.json`（0600），**每次请求现读**。

```bash
cospi token issue --user bob --scope chat --hard 5 --soft 3
cospi token list [--user bob]
cospi token rotate --key tk_xxx | --user bob
cospi token revoke --key tk_xxx | --user bob
```

- `--key` 只动那一把，`--user` 动该人**全部**。两个都不给或都给 ⇒ 拒做（exit 1），不猜。
- 轮换无宽限窗：发新 → 作废旧，旧票即刻拒。
- 一人多把是一等公民：每人每设备一把、外呼服务一把、执行体工作票一把，各自独立轮换。
- `last_used_ts` 是**节流回写**（每票每 60 秒至多 1 次），不是每请求写盘。
- 签发时校验：`--user` 必须对得上成员档案（`person` 表为空或写 `local` 除外）；档案角色不是 `admin` ⇒ 发不出 `admin` 档。

```bash
cospi identity list
cospi identity issue <provider> <external_id>     # 发一次性认领码（10 分钟，重发废旧）
cospi identity bind <code> <person>
cospi identity revoke <provider> <external_id>
cospi identity person <person-id> [admin|user]    # 建成员档案（重名幂等）
cospi identity role <person-id> <admin|user>      # 改角色：降级当场吊销该人 admin 档票面
```

```bash
cospi grant list
cospi grant add <subject> <resource-id> [--level read|use] [--note 说明]
cospi grant remove <subject> <resource-id>        # 别名 rm / revoke
```

- 授权真源 = `config/grants.json`。**未登记资源拒发悬空 grant**；`use` 满足 `read`；撤权即收紧。
- 没有 grant 就没人能用（默认 deny）。`cospi skill share <名> --to *` 才是显式全员开放。
- daemon 可达时 `grant` 一律走 `POST /v1/admin/grants` 管理面，读到的也是 daemon 的**生效面**（与磁盘真源不一致时点名打印并以非 0 退出）；不可达才回退离线直写，回退前先取 `write.lock`（拿不到锁 = 当场拒写退出）。403 / 404 这类"daemon 明确拒"**不回退**离线写。

### passkey

```bash
cospi panel            # 打印 / 打开带一次性短命票的链接
cospi panel pair       # 打配对码（另一台机器先输一次码，之后靠 cookie）
```

- passkey（WebAuthn）**仅 `http://localhost:<port>` 可用**，`127.0.0.1` 与 LAN IP 在 Chrome 下不可用。

---

## 数字员工

```bash
cospi employee list                              # 列出已安装的员工
cospi employee show <id>                         # 查看员工详情（能力、预算、版本）
cospi employee export <id> --out <file>          # 导出自包含包（sha256 校验）
cospi employee import <file>                     # 导入员工包（sha256 校验 + 安全闸）
cospi employee install <id> [--from <源>]        # 从源安装员工
cospi employee upgrade <id> [--from <源>]        # 升级员工
cospi employee rollback <id> [--to <version>]    # 回滚到上一版本
cospi employee uninstall <id> [--yes]            # 卸载员工
```

- **员工 ≠ person ≠ Principal**：员工是可部署的智能体身份，拥有独立的资源授权、预算桶和版本绑定；`person` 是人类委托人，`Principal` 是认证票据。
- **自包含包格式**：`export` 生成 sha256 校验的自包含包（Manifest + 资源本体 + 校验清单）；`import` 时逐文件校验，任一不匹配即拒。
- **生命周期四态**：install → upgrade → rollback → uninstall；升级失败自动回滚旧版快照。
- **面板管理**：`/panel/employees`（需 admin 权限）提供可视化界面，包括能力编辑器、导出导入闭环和员工维度监控。
- **安全闸**：导入时检查敏感文件、内联明文密钥、路径穿越和 symlink，任一不过 fail-closed 零写入。

完整规格见 [数字员工系统设计](/employee-system)。

---

## 插件、技能与扩展

```bash
cospi plugin list | inspect <spec> | install <spec> | remove <name>
cospi plugin enable|disable <name>          # 重启 daemon 生效
cospi plugin reload <名>                     # 热重载单个（需 daemon 运行；失败回退旧实例）
cospi plugin upgrade <name> [--from <源>] [--force --yes] [--no-reload]
cospi plugin outdated [--from <源>]
cospi plugin market [--all]                  # 市场目录；--all 全源合并
cospi plugin source [add <名> <url> | remove <名> | use <名> | probe]
```

- `install` 的 spec = 本地 `.ts` / 本地目录（批量）/ 市场插件名；重装同名 = 升级。
- `plugin upgrade` 同版本 = no-op；**降级必须 `--force --yes` 人批**；失败自动回滚旧版快照，但命令仍以非零退出码返回。
- 多源并存：官方市场与自建市场同挂（`state/sources.json` 持久）。按名寻源时默认源优先，单源故障不拖垮其余。
- 分发形制与解析优先级见 [插件市场与分发面](/plugin-market)。

```bash
cospi template list [--all | --installed | --from <源>]
cospi template install <名> [--from <源>]
cospi template update <名> [--from <源>] [--force]
cospi template remove <名>
cospi template source [list | add <名> <url> | remove <名> | use <名> | default <名> | probe]
```

- **企业模板仓（`AssetFeed` / `MarketplaceSource`）**：模板源并入既有 `state/sources.json` 多源机制（默认源指针 + `probe` 逐源探活），不新建独立源管理，也不与 `/panel/registry` / `registry_query` 撞名。
- 安装与更新落位在顶层白名单 `bundles/templates/<名>` + `config/templates.lock.json`（不新增顶层目录），全程先过模板四道安全硬闸（敏感文件 / 内联明文密钥 / 路径穿越 / symlink）与可选 `sha256` 校验，任一不过 fail-closed 零写入；`cospi create --template <名>` 优先离线消费本地已安装模板。
- 内网模板仓零外网访问（配合 `COSPI_TEMPLATES_URL` 与 `cospi doctor` 分发源行）：当默认源为自建/内网源且不可达时，**绝不静默回落到官方源**；存在其他自建源降级时必须在输出中显式留痕。

```bash
cospi skill market [--all] | inspect <名> | install <名> | update <名> | remove <名> | list
cospi skill source [add|remove|use]
cospi skill share <名> --to <person:alice|@dev|group:dev|*> [--level read|use]
cospi skill unshare <名> --to <subject>
```

技能**只落盘**，Agent 按 `SKILL.md` 使用，**绝不执行脚本**。`SKILL.md` 的 frontmatter 可用 `env:` 块声明所需环境变量（只写键名，值不进仓也不回显）；`skill inspect|install` 会点名缺哪个键并给出 `cospi env set` 指引。

---

## 算力与执行体

```bash
cospi runner health | list                   # 列已注册 Runner 的能力档与探活结果
cospi fn list | run <名> [--args '<json>'] [--person x] [--timeout ms]
cospi fn deploy <名> [--runner r] | invoke <名> [--args '<json>'] | remove <名> [--runner r]
cospi acp [--user <名>] [--consumer <id>] [--channel acp]
cospi tui [--once] [--send 文本] [--user u] [--channel c] [--scene <场景>] [--model-alias <alias>]
```

:::warning `runner` / `fn` 在默认实例上是空面
这两条只在 CLI 进程内装载**声明 `exec` 权限**的插件。三个模板默认都不声明 `exec`，所以默认实例上它们返回**空清单而不是报错**（`cospi doctor` 的 `runner 后端` 行会报状态）。空 Runner 面 ≠ 没有执行体：派遣走 Supervisor + 按派遣现铸的 worker 票面。
:::

`cospi acp` 仅本机 stdio 回环（`COSPI_URL` 非回环即拒启），只做协议翻译；`session/cancel` 真实取消在途工作；`file://` 资源不读取；`hop_count` 超限回 `refusal`。

---

## 审计与对账

```bash
cospi audit                                  # 授权审计（pre-commit hook 主体，纯读）
cospi reconcile --settlement <file> --rate <积分/CNY> [--day YYYY-MM-DD] [--tol CNY]
cospi hooks doctor                           # hook 体检：悬空订阅清单
cospi processor scan                         # 扫描插件声明的 agent 发现规则并登记处理器
cospi format list [--ticket <id>|--channel <ch>]
cospi format get <id> [--ticket <id>|--channel <ch>]
```

- `audit` 把 `config/grants.json` / `config/repos.json` / `cospi.json` 与 git 暂存清单交叉核对：悬空授权、暂存删资源、缺真源清单、密钥特征 ⇒ 一律拦提交（非零退出）。
- `reconcile` 的 `--settlement` 与 `--rate` 都必填（`--rate` 必须 > 0）；`--day` 缺省今天，`--tol` 缺省 0.5。超阈值出 `EXCEED` + exit 1，**不静默改账**。
- `hooks doctor` 有悬空订阅（订阅了但从不触发的事件名）即非零退出。
- `format get` 对渠道外 / 未注册的 format **报错而不猜契约**。

### 拉取协议（外部执行体）

中心**永不主动连执行体**。四个端点：`poll`（空数组 = 正常）→ `claim`（单行 CAS，冲突 409）→ `heartbeat`（续租，失效 410）→ `report`（迟到 409 并留 `exec.late_report`）。

---

## 典型巡检

```bash
cospi doctor          # 自检
cospi ls              # 工单都在吗
cospi usage           # 账对不对
cospi wiki "架构"      # 检索通不通
cospi token list      # 票面都在吗（脱敏）
```

拉一票的全记录（审计包 jsonl 一行一记录，直接 `grep` / `jq` 复核）：

```bash
curl -s "http://127.0.0.1:3470/panel/audit?ticket=tkt_x&format=jsonl" \
  -H "Authorization: Bearer $TOKEN" | grep '"kind":"stage"'
```

`format=json` 给整包存档；`jsonl` 一行一记录。权限：本人 / admin / panel 可拉，chat 档票拉**他人**审计包 = 403（整条执行史，不存在"看一眼"）。
