# 快速上手

目标：**十分钟内跑通一条受审计的任务**——建工程 → 配模型 → 起 daemon → 派单 → 看台账。

环境要求：**Node.js ≥ 23.6、npm、Git**。

---

## 1. 建工程

不必全局装 CLI。

```bash
# 个人数字员工（默认安家在 ~/.cospi，这是"工具的家"，不是当前目录）
npx @cospi/cli@latest create --template personal --pm npm --no-install
cd ~/.cospi && npm install
```

```bash
# 团队项目：落当前目录；当前目录非空则落 ./cospi-project/
mkdir my-project && cd my-project
npx @cospi/cli@latest create --template team --pm npm --no-install
```

**落点规矩**：位置参数是**名字**，不是落点。

| 模板 | 缺省落点 | 缺省用户名 | 说明 |
| --- | --- | --- | --- |
| `plain` | 当前目录 | 系统用户名 | 最小骨架，自己配 |
| `personal` | `~/.cospi` | 系统用户名 | 单人常驻，可无 git remote |
| `team` | 当前目录（非空则 `./cospi-project/`） | `admin` | 建议填 remote，作备份通道 |

- `--dir <path>` 才是改落点的 flag。目标已存在或非空会问「换名 / 合并 / 放弃」，**绝不覆盖**既有文件；已初始化（有 `cospi.json`）的树直接拒绝。
- `--port N` 缺省 3470，创建时做占用探测；被占就换空闲口并写进 `gw.json`，**绝不擅自杀进程**。
- `--user <名>` 改默认用户名。这个名字是**票面归属**，不是账号；凭据另见 §4。
- 非 TTY（脚本 / CI / 管道）= 非交互：不提问、按 flag 确定性落盘、**不自动 install**（要装就显式 `--install`）。

脚手架产出：`package.json`、`cospi.json`、标准目录树、`config/grants.json`、`.githooks/pre-commit`、初始 Git 提交，外加 `soul.md`（性格）与 `AGENTS.md`（运行约束）。生成的工程已在 `devDependencies` 里声明 `@cospi/cli`，所以**别用 `--omit=dev`**。

:::tip 命令在哪跑
后续命令都在**工程根目录**（personal 即 `~/.cospi`）跑，统一 `npx @cospi/cli <命令>`。
在 cospi **源码仓**里开发才用 `node packages/cli/src/main.ts <命令>`——那是另一套目录，别混。
:::

---

## 2. 配模型与密钥

**密钥不进配置文件，也不进 Git。** 先写进受控密钥存储，再在配置里用 `"env:变量名"` 引用。

```bash
npx @cospi/cli env set OPENAI_API_KEY <你的 key>
```

编辑工程根的 `gw.json`：

```jsonc
{
  "port": 3470,
  "host": "127.0.0.1",
  "providers": {
    "openai": {
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "env:OPENAI_API_KEY",
      "models": [{ "id": "gpt-5-mini", "contextWindow": 128000, "maxTokens": 8192 }]
    }
  },
  "tiers": { "router": "gpt-5-mini", "aux": "gpt-5-mini" }
}
```

- `providers` 的**一个 key 就是一个"归属"**，台账按此分账。
- `tiers.router` = 对话主模型，`tiers.aux` = 廉价判别模型。
- 本地 Ollama / LM Studio 用 `"transport": "local"`，台账记 `cost = 0`。
- `env:` 引用的变量**缺失 = 加载即拒**，不会静默当成"没配网关"。

改完 `gw.json` 要重启 daemon 才生效（它是启动时读的）。

---

## 3. 起 daemon 并自检

```bash
npx @cospi/cli service start     # 后台常驻
npx @cospi/cli doctor            # 逐行体检：schema / gateway / principals / 插件 / 依赖
```

前台调试用 `npx @cospi/cli start`。`doctor` 里任何 ✗ 或缺项都是**你还没配的东西**，不是 bug。

自检通过后打开面板 `http://localhost:3470/panel`。

:::warning 用 passkey 登录必须走 `localhost`
`127.0.0.1` 在 Chrome 下不能用于 WebAuthn（RP ID 必须是 `localhost`）。面板会给出这条提示，照做即可。
:::

**默认只绑 `127.0.0.1`。** 要让手机或别的机器看面板：改 `gw.json` 的 `host`（如 `0.0.0.0`）→ **先发票**（`npx @cospi/cli token issue --user me --scope admin`）→ 再重启。绑非环回地址而没有任何票面时，daemon **拒绝启动**（fail-closed），并告诉你该跑哪条命令。推荐在前面挂一层反代做 TLS 终止。

---

## 4. 身份：个人单机 vs 对外服务

**个人单机（默认，零配置）**：CLI 自动携带本机生成的 `daemon.secret`，面板首次登录粘贴同一令牌。本机就是信任边界，不发任何具名票也完整可用。

**对外服务 / 团队共享**：给每人发**具名票**。票面即身份，cospi 不建账号体系。

```bash
npx @cospi/cli token issue --user bob --scope chat --hard 5 --soft 3   # 发一张：chat 面，日硬顶 5 元
npx @cospi/cli token list                                              # 一览（恒脱敏 tk_...****后4位）
npx @cospi/cli token list --user bob                                   # 只看 bob 名下（一人可多把）
npx @cospi/cli token rotate --user bob                                 # 按人全量轮换
npx @cospi/cli token rotate --key tk_xxx                               # 只换这一把，其余照旧
npx @cospi/cli token revoke --user bob                                 # 按人吊光
npx @cospi/cli token revoke --key tk_xxx                               # 只吊这一把
```

- `--key` 与 `--user` **必须显式二选一**，位置参数已废。少写一个 = 拒做（exit 1），不猜你的意图。
- 轮换**没有宽限窗**：发新 → 作废旧，旧票即刻拒。怀疑泄漏就 `token rotate --user <名>`。
- scope 四档：`admin`（全量读 + 审批与管理）/ `panel`（看板全量，只读）/ `chat`（仅本人，缺省）/ `worker`（执行体）。
- 票登记在 `<stateDir>/principals.json`（0600），**每次请求现读**，改文件即生效、不用重启。

---

## 5. 派第一条任务

```bash
# 和 Router 对话，它自己判断是直接答还是派工单
npx @cospi/cli chat "梳理这个仓库的目录结构，给出优化建议" --session s1

# 直接派一张后台工单
npx @cospi/cli submit "给示例函数补全边界单元测试" --user me --channel cli --alias worker

# 看结果
npx @cospi/cli ls                       # 工单列表 + 阶段
npx @cospi/cli show tkt_example         # 单票：时间线、归属、台账、报告
npx @cospi/cli usage                    # 五维台账聚合
```

`chat` 与 `submit` 都经 daemon 的 HTTP 面，**daemon 必须在跑**。

常用 `submit` flag：`--user` 归属 · `--channel` 渠道 · `--alias` 模型档 · `--repo` 绑仓 · `--sandbox`（L1 VM）· `--exec external|human` · `--caps a,b` · `--triage` · `--max-calls N` / `--max-tokens N` · `--public` · `--destructive <档>` · `--review-of <ticket>` · `--scene` / `--model-alias`。

---

## 6. 走一遍审批链

工作区文件的变更走 **curate → review**（留痕）；破坏性任务另有执行前审批。

```bash
npx @cospi/cli curate --kind memory --path notes/plan.md --content "本周计划" --person me
npx @cospi/cli pending                              # 待审 + 落地卡壳清单
npx @cospi/cli review <pendingId> approve --by me   # 批准 = 落地；reject = 不落地
```

破坏性四档（`submit --destructive <档>`）：

| 档 | 行为 |
| --- | --- |
| `readonly` / `artifact` | 打标直接跑 |
| `reversible` | 执行体自校验 + 补丁快照 |
| `irreversible` | **先出计划再人批**：dry-run 清单 → `waiting_human` 等人批 → 批准后建执行派遣重跑 |

```bash
npx @cospi/cli submit "清理缓存目录" --user me --channel cli --destructive irreversible
npx @cospi/cli show tkt_x                                # dryrun=awaiting，等人批
npx @cospi/cli triage reply --ticket tkt_x --choice "批准执行"
```

两条红线：**批准绑定 plan_hash**（计划清单变了，旧批准自动失效，必须重新出计划再批）；**审批超时按拒绝**——不可逆操作不许超时自动批。

---

## 7. 装插件与配扩展

```bash
npx @cospi/cli plugin market                 # 逛官方市场
npx @cospi/cli plugin inspect self-review    # 只看不装：权限 / 版本 / 来源
npx @cospi/cli plugin install self-review
npx @cospi/cli plugin list                   # 已装的启停态与权限
```

自己写插件或 pi 执行期扩展，见 [插件与扩展开发](/plugin-dev)。

---

## 8. 管理数字员工

```bash
# 列出已安装的员工
npx @cospi/cli employee list

# 查看员工详情（能力、预算、版本）
npx @cospi/cli employee show my-agent

# 导出自包含包（sha256 校验），用于在其他机器部署
npx @cospi/cli employee export my-agent --out my-agent.pkg

# 在另一台机器导入
npx @cospi/cli employee import my-agent.pkg
```

员工是可部署的智能体身份，拥有独立的资源授权、预算桶和版本绑定。他们不同于 `person`（人类委托人）和 `Principal`（认证票据）。面板化管理在 `/panel/employees`（需 admin 权限）。完整规格见 [数字员工系统设计](/employee-system)。

---

## 9. 速查

| 场景 | 命令 |
| --- | --- |
| daemon 状态 / 日志 | `service status` · `service logs -n 100` |
| 开机自启 | `service install`（macOS LaunchAgent / systemd user；Windows 无此档） |
| 卸载整个实例 | `uninstall [dir] [--yes]`——非实例目录拒删 |
| 整包备份 / 换机 | `backup` · `restore <file> [--force]`，见 [数据迁移与更新](/upgrade) |
| 终端 TUI | `tui`（工单 / 用量 / 聊天三视图，Tab 切换、`q` 退出）；`--once` 出单帧，`--send "…"` 发一句话 |
| 巡检一条链 | `doctor` → `ls` → `usage` → `wiki "架构"` → `token list` |

---

## 出问题查哪

| 症状 | 先查 |
| --- | --- |
| `doctor` 报 schema / gateway ✗ | `gw.json` 有没有写对；`env:` 引用的变量设了没有 |
| 面板 401 / 403 | 票面生效中，**这是特性**。本地测试可临时移走 `principals.json` |
| 派单没反应 | daemon 在跑吗（`service status`）；`chat`/`submit` 走 HTTP 面，daemon 停了就是不通 |
| 改了 `gw.json` 没生效 | 它是启动时读的，要 `service restart`。`principals.json` 才是不用重启的那类 |
| 想接 MCP / 飞书 / GitHub / 多人隔离 | [接入测试指南](/integration) |
| 想接外部 MCP 客户端 | [接入测试指南 §2](/integration)——cospi 只有一个 MCP 工具面，就是 daemon 的 `POST /v1/mcp` |
