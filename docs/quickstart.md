# 快速上手

从零建仓到跑通第一条受审计的任务。环境要求：**Node.js ≥ 23.6、npm 和 Git**。发布安装使用编译后的 JavaScript；从源码贡献开发时才直接运行 TypeScript。

## 1. 创建数字员工仓库

不必全局安装 CLI。**个人数字员工（`--template personal`）默认安家在 `~/.cospi`**（隐藏目录，工具的家；位置参数是名字、不作落点，改落点用 `--dir <path>`）：

```bash
npx @cospi/cli@latest create --template personal --pm npm --no-install
cd ~/.cospi
npm install
```

**落位规矩（issue#100）**：personal 默认 `~/.cospi`，目标已存在/非空会提示「换名/合并/放弃」，**绝不覆盖**既有文件；team 默认落**当前目录**，当前目录非空则落 `./cospi-project/` 子目录（交互可确认落点，`create <项目名>` 目录名可带项目名）；`--dir <path>` 可改任意落点。**端口可选（缺省 3470）**：创建时做占用检测，被占会提示并自动换空闲口（交互可自选；只提示探测到的进程，绝不擅自杀进程），结果写进 `gw.json`。**默认用户名分模板**：personal=系统用户名、team=`admin`，`--user <名>` 或交互可改（票面归属名，名=归属、token=凭据，见鉴权段）。**git remote**：交互问一次可跳过（personal 可无、team 建议填），非交互用 `--remote <url>`；remote 只是内容来源/备份通道，不改版本层语义。

脚手架生成 `package.json`、`cospi.json`、标准目录树、`config/grants.json`、凭据 `.gitignore`、`.githooks/pre-commit` 与初始 Git 提交，并带简短公共底座 `soul.md`（性格，个性段与公共段分开，升级重放不覆盖你的个性段）与 `AGENTS.md`（运行约束）。生成工程已在 `devDependencies` 声明 `@cospi/cli`（外加 `typescript` / `@types/node` 工具链），普通 `npm install` 会安装它们；不要在本流程使用 `--omit=dev`。

后续命令都在 **工程根目录**（personal 即 `~/.cospi`）运行，统一使用 `npx @cospi/cli <命令>`，由 npx 使用本地已安装的 CLI。请勿写成 `npx cospi`：npm 包名是 `@cospi/cli`，`cospi` 是它提供的可执行文件名。若使用 pnpm，创建时改成 `--pm pnpm`，依赖安装用 `pnpm install`，之后可用 `pnpm exec cospi <命令>`。只有明确全局安装 `npm install -g @cospi/cli` 后，才直接输入 `cospi <命令>`。

> 从源码参与开发：克隆 cospi 源码仓并运行 `pnpm install`；在源码仓根目录用 `node packages/cli/src/main.ts <命令>`。源码仓与生成的数字员工工程不是同一目录，不要混用路径。

> **可选技能（Starter Kits `skillChoices`，来自 [cospi-agent/skills](https://github.com/cospi-agent/skills)）**：`--template personal` 侧重 `daily-brief` / `reading-digest` / `spec-interview` / `weekly-report` / `meeting-notes` / `project-retro`；`--template team` 侧重 `pr-description` / `bug-repro` / `dep-upgrade` / `sql-review` / `incident-triage` / `release-checklist` / `adr-writing` 等。创建时 `--skills <名,名>` 按名勾选（缺省=模板推荐，`--skills none` 一个不装），落盘 `skills/` 并写 `config/skills.lock.json`；日常用 `npx @cospi/cli skill market|inspect|install|update|remove|list` 管理。SKILL.md 的 frontmatter 可声明 `env:`（需要哪些环境变量）；`skill install/inspect` 会点名缺的 key 并给出 `npx @cospi/cli env set <KEY> <值>` 指引（只列键名，不回显值；坏声明会被拒装）。

## 2. 配置模型与密钥

**密钥不进配置文件、不进 Git。** 通过受控密钥存储写入，再在 `gw.json` 或插件配置里用 `"env:变量名"` 引用。下面的值仅为占位符，请替换为自己的凭据：

```bash
npx @cospi/cli env set OPENAI_API_KEY YOUR_API_KEY
```

编辑工程根目录的 `gw.json`，填好模型别名、上游端点与 `"env:OPENAI_API_KEY"`（字段见 [配置手册](./config)）。本地 Ollama / LM Studio 可配置 `transport: "local"`，台账记 `cost = 0`。

## 3. 启动守护进程并自检

```bash
npx @cospi/cli service start
npx @cospi/cli doctor
```

前台调试可用 `npx @cospi/cli start`。自检通过后，打开控制面板：`http://localhost:3470/panel`（用 passkey 登录时必须走 `localhost`，`127.0.0.1` 在 Chrome 下不可用）。

### 鉴权：个人单机 / 对外服务

**个人单机（默认，无需配置）**：CLI 自动携带本机生成的 `daemon.secret`，面板首次登录粘贴同一令牌——本机即信任边界，不发任何具名票也完整可用。

**对外服务 / 团队共享**：给每人发具名票（`principals.json`，凭据即身份，不建账号体系），票面 `tk_` + 48hex：

```bash
npx @cospi/cli token issue --user bob --scope chat --hard 5   # 发票：chat 面、日硬顶 5 元
npx @cospi/cli token list                                     # 票面一览（脱敏 tk_...****后4位）
npx @cospi/cli token list --user bob                          # 只看 bob 名下的全部 key（一人可多把）
npx @cospi/cli token rotate --user bob                        # 全量轮换：bob 名下全部票 1:1 换发
npx @cospi/cli token rotate --key tk_xxx                      # 单把轮换：只换这一把，其余照旧可用
npx @cospi/cli token revoke --user bob                        # 按人作废：bob 全部票吊光
npx @cospi/cli token revoke --key tk_xxx                      # 单把作废：只掉这一把（会说还剩几把）
```

- scope 四档：`admin`（全量读+审批与管理）/ `panel`（看板全量）/ `chat`（仅本人）/ `worker`（执行体）；对外 HTTP 调用带 `Authorization: Bearer tk_…`。
- 票登记 `<stateDir>/principals.json`（0600），改文件即生效；也可用 `COSPI_TOKEN`（共享票）或 `oauth.json`（OIDC）。
- **个人用户三条路**（都不建账号体系，凭据即身份）：① **魔法链接** —— `npx @cospi/cli panel` 打印/直接打开带一次性短命票的链接，`npx @cospi/cli panel pair` 打配对码（另一台机器先输一次码，之后靠 cookie）；② **本机免登录** —— `npx @cospi/cli panel local` 武装免登录面后，环回浏览器用 `POST /v1/auth/local` 把会话票换成 cookie，不必粘贴令牌（绑非环回地址时这条面**不存在**，回 404；换到的是 chat 档 + 绑 person 的会话票 ⇒ 免登录 ≠ 全量读）；③ **Bearer key** —— `Authorization: Bearer tk_…` 给脚本与 CLI 直用，一人可挂多把（`token list --user <名>` 看全，轮换给 `--key` 或 `--user`）。
- **不要公开令牌或提交到仓库**；轮换无宽限窗，泄漏就 `token rotate --user <名>`（把该人全部票一次换掉）。

### 局域网访问(issue#81,默认不暴露)

默认只绑 `127.0.0.1`。要手机/他机看面板:改 `gw.json` 的 `host`(如 `0.0.0.0`)→ **先配 token 票面**(`cospi token issue --user me --scope admin`,非环回无票面=启动拒启)→ 访问 `http://<你的IP>:3470/panel`;`public_url` 填对外地址(分享链接/面板页脚展示)。推荐反代做 TLS 终止。

## 面板一览

打开 `http://localhost:3470/panel` 即得全量审计视图（同一 SPA 按票面出数据）。导航 = **一整条平铺 TabsList**（条数写死必腐 ⇒ 现查 `packages/webview/ui/src/App.tsx` 的 `<TabsList>`：`approvals` 只在 full 视图（admin / panel / 未配票面的 legacy 共享票）下取到数据才渲染，`members` 要 admin 票面才渲染（成员名册 / 改角色 / 绑身份是管理档专属面，非管理档整面 403），`identity` 任何票面都渲染——其中的「谁可管我」是每个人自己的自管面，降权档也要可达）；下表只列常用视图，**不是完整清单**（`kind:'chat'` 回合票默认不进看板与统计，`/panel/state?includeChat=1` 才含 ⇒ 看板与用量同口径）：

| Tab | 一行 |
| --- | --- |
| 看板 | 工单列表与票详情（stage 流水 timeline、台账关联 by_basis 两本账分列、report）；票行「审计包 / jsonl」导出入口=一票全记录 |
| 审批 | curate→review 待审与落地卡壳列表 + 批准/拒绝按钮（留痕）；只在 full 视图（admin / panel / 未配票面的 legacy 共享票）下出数据 |
| 环境变量 | 运行环境变量，只能设不能读（列表只给残影：尾 4 位 + 长度） |
| 技能 | 已装技能清单（含每个技能要的 env 需求：只给键名与设/未设，行内设值 ＋ 每技能授权覆盖与授权/撤权）＋ 市场浏览/安装更新（写面仅 admin） |
| 事件 | domain_events 流水 |
| 触发 | 外部事件与触发规则 |
| 用量 | 五维台账聚合 + 日成本/硬预算 |
| 插件 | 市场插件安装 + 已装插件启停/卸载 |
| 资源 | 资源 catalog：未分配资源、悬空 grant |
| 运行文件 | 被忽略文件分类（磁盘占用/日志尾行/安全清理）+ **drift 漂移卡片**（工程目录漂移检测） |

## 4. 对话、派单与查看台账

```bash
# 与 Router 对话，自动判断直接回答或派发后台工单
npx @cospi/cli chat "梳理当前仓库的目录结构并给出优化建议" --session s1

# 直接提交后台工单
npx @cospi/cli submit "给示例函数补全边界单元测试" --user me --channel cli --alias worker

# L1 quicksand 硬件隔离 VM 任务，需先满足沙箱后端的运行条件
npx @cospi/cli submit "分析并执行这份外部脚本" --user me --channel cli --sandbox

# 查看工单列表、单票时间线与五维用量台账；将 tkt_example 替换为实际工单 ID
npx @cospi/cli ls
npx @cospi/cli show tkt_example
npx @cospi/cli usage
```

## 5. 审批链：提审 → 批准 → 落地

curate→review 管工作区文件的变更（留痕）；破坏性任务另有执行前审批。照下面跑通一次：

```bash
# ① 提审：工作区文件进审批队列（审计 hook 写 evidence）
npx @cospi/cli curate --kind memory --path notes/plan.md --content "本周计划" --person me

# ② 看待审与卡壳清单（面板「审批」Tab 是同一队列）
npx @cospi/cli pending

# ③ 批准=落地（或 reject 拒绝，均留痕；只落地本次批准的精确路径）
npx @cospi/cli review <pendingId> approve --by me
```

破坏性分级（`submit --destructive readonly|artifact|reversible|irreversible`）：`readonly`/`artifact` 打标直接跑；`reversible` 执行体自校验 + 补丁快照；**`irreversible` 先出计划再人批**——dry-run plan（计划模式，worker 只准出清单）→ 交付后进 `waiting_human` 人批堆栈 → 批准后建执行派遣重跑（prompt 附已批计划），且**批准绑定 plan_hash**（计划清单变了旧批准失效，须重新出计划再批）：

```bash
npx @cospi/cli submit "清理缓存目录" --user me --channel cli --destructive irreversible
npx @cospi/cli show tkt_x                                       # dryrun=awaiting，等人批
npx @cospi/cli triage reply --ticket tkt_x --choice "批准执行"     # 或面板批准；拒绝=收口
```

审批超时 fail-closed 按拒绝（不可逆不许超时自动批）。

## 6. 安装插件与配置 pi 扩展

cospi 已内置官方插件市场 [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)，支持安装前审查权限与配套 pi 扩展：

```bash
npx @cospi/cli plugin market
npx @cospi/cli plugin inspect self-review
npx @cospi/cli plugin install self-review
npx @cospi/cli plugin list
```

如需编写自己的插件或 pi 执行期扩展，参阅 [插件与 pi 扩展开发指南](./plugin-dev)。

## 7. 接 MCP 与 magpie 插件

这两条路径用途不同，不要求同时启用。

**让 magpie 调用 cospi**：cospi 只有一个 MCP 工具面 = daemon 的 HTTP `POST /v1/mcp`（无状态 streamable-HTTP；工具登记表见 DESIGN §4.2；#151 起只有这一面，无第二面）。生成工程的 `config/mcp.json` 登记的是**平台自己**要用的 MCP 资源，不是客户端片段——接外部客户端请抄 `docs/mcp.example.json` 的 url 形片段：在 magpie 的 MCP 客户端配置里填 `url` = `http://127.0.0.1:<port>/v1/mcp` 与 `Authorization: Bearer ${COSPI_TOKEN}`（票即身份：档位、日预算、ledger 归因都跟票走，没有自报归属的环境变量），验证 `wiki_search` / `submit_task` / `ticket_query` / `usage_query` / `format_list`。详情见 [接入测试指南 §2](./integration)。

**让 magpie 管理 cospi（agent 适配）**：在 magpie 里执行 `magpie plugin add @cospi/magpie-plugin`，Agents 页出现 cospi 行；`magpie cospi <model>` 写入 `~/.cospi/magpie.json`，cospi ModelGW 优先于 `gw.json` 覆盖 `worker` alias，`magpie cospi default` 断开并回退。插件同时提供 page 在 magpie 窗口里加载 cospi 面板（`panel_url` 可配）。说明见 [magpie 插件](./magpie)。cospi 不自建 MCP 商店。

## 8. 常用运维速查

| 场景 | 命令 / 入口 |
| --- | --- |
| 守护进程状态与日志 | `npx @cospi/cli service status` · `npx @cospi/cli service logs -n 100` |
| 配置开机自启 | `npx @cospi/cli service install`；平台支持及限制见 CLI / service 文档 |
| 卸载整个实例 | `npx @cospi/cli uninstall [dir] [--yes]`（删实例目录 + 注销自启与登记表条目；非实例目录拒删） |
| 整包备份与换机迁移 | `npx @cospi/cli backup` · `npx @cospi/cli restore`（见 [数据迁移与更新](./upgrade)） |
| MCP / 飞书 / GitHub / 多人隔离 | [接入测试指南](./integration) |
| 多机同步与主从协同 | [多机同步与主从协同](./multi-node) |

## 观测快速接入（OTLP，可选）

cospi 自带 OTLP/HTTP JSON 零依赖直发：一份 `otlp.json` 放进 `<stateDir>/` 即出库 traces / metrics / logs 三流，不改引擎、不加依赖。推荐后端 **SkyWalking**（开源自托管、OTLP 原生，分钟级起）；Jaeger / Tempo / 商业 SaaS（如 Grafana Cloud）同样适用。

① 起一个 OTLP 后端（已有可跳过；以 SkyWalking OAP 为例，端口按后端实际调整）：

```bash
docker run -d --name sw-oap -p 4318:4318 -p 12800:12800 apache/skywalking-oap-server
```

② 照抄写入 `<stateDir>/otlp.json`（改 `endpoint` 即可，字段含义见[配置参考](./config)）：

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "service_name": "cospi",
  "interval_s": 60,
  "traces": true,
  "metrics": true,
  "logs": true,
  "headers": {}
}
```

③ `npx @cospi/cli service restart`（`otlp.json` 在 daemon 启动时读取）后 `npx @cospi/cli service logs -n 100` 应见三流出库记录。带鉴权的后端把凭证写进 `headers`（密钥用 `env:` 引用）。

红线：三流独立成败、各自游标（失败游标不前进、下轮重试），导出永不拖垮 daemon。框架级 model 调用 span 另设 `OTEL_EXPORTER_OTLP_ENDPOINT` 环境变量。

## 9. 终端 TUI

```bash
npx @cospi/cli tui
npx @cospi/cli tui --once
npx @cospi/cli tui --send "一句话"
```

全屏界面有工单、用量、聊天三视图，Tab 切换、↑↓ 滚动、i 聊天、q 退出；`--once` 可用于非 TTY 单帧输出，`--send` 走 daemon 对话与计量。
