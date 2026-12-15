# cospi

[![ci](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml/badge.svg)](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml)

个人数字员工 / super-agent 底座：**pi**（worker 执行内核）+ **Mastra**（Router 对话层）+ 自建 **ModelGW**（token 计量与路由），参考 DeepSeek Harness 的 Super-agent 双层架构（Router/Worker + 事件驱动 + Effects 持久副作用 + 看门狗）。

目标：省 token 的多渠道任务代理，全程可审计——谁（user）、从哪（channel）、干了什么（ticket/session 树）、花了多少（token 台账）、耗时多久（stage 时间线）。

## 架构

```
chat(CLI/panel/IM…) ─► Router(Mastra Agent，模型也走自家网关 purpose=router)
   tools: submit_task / task_status —— 只分派，不执行
        │
submit(CLI/IM/webhook…) ─► Engine(单写者事务状态机)
   ticket: open→queued→working→ready/failed→ended
   Effects 表：崩溃后副作用恰好一次重放
        │ launch_worker
        ▼
   Supervisor ── pi RPC 子进程（每 assignment 一个：独立 cwd + session 目录 + 归因 env）
        │                         │
        │                         ▼
        │                  ModelGW :3470 /v1/chat/completions
        │                  Vercel AI SDK provider 注册表
        │                  （openai-compatible：magpie/ollama/LM Studio/OpenAI；anthropic…）
        │                  X-Mastrap-Attribution → usage_ledger 每行落库
        ▼                  （provider/model/class/transport/tokens/latency）
   domain_events + stage_history（审计与耗时回放）
   /panel 控制页：任务流转 + 逐段耗时 + token 台账 + SSE 实时事件
```

- `packages/core`：Engine、域表（trigger/ticket/assignment/stage_history/effects/usage_ledger/domain_events）、wiki 检索索引（FTS5 三元组，`engine.wiki`）。数据面 Drizzle ORM（node:sqlite 驱动、同步语义；`schema.ts`=表真相源，裸通道仅限 PRAGMA/DDL/FTS5/事务括号，均标 ⚠）
- `packages/modelgw`：OpenAI 兼容网关，内部走 **Vercel AI SDK**（`ai` + `@ai-sdk/openai-compatible` / `@ai-sdk/anthropic`）。alias→provider 注册表，wire↔SDK 双向转换（含 tools/tool_calls/流式 usage），计量唯一收口。上游是谁无所谓——magpie 只是众多 provider 之一
- `packages/kernel`：pi 子进程池（slot 并发、超时、归因注入、agentdir 物化）+ **L1 沙箱执行**：`--sandbox` 任务在 [microsoft/quicksand](https://github.com/microsoft/quicksand) 硬件隔离 VM 里跑 pi（HVF 加速，热启动 ~0.3s；deny_all 网络仅端口转发到自家网关；工单目录 9p 挂载——session/产物直接落宿主，resume/归档/计量与宿主 worker 完全同构）
- `packages/router`：Router 对话层（**Mastra Agent** + tools 分派 Engine；会话历史存 `router_message` 表；`@mastra/core` posthog 遥测默认关闭）
- `packages/plugin`：插件装载体系（`plugins.json` 注册表 + 运行时动态装载；插件只拿窄接口 `PluginApi`——`submit` 派单/`every` 崩溃安全 cron/`channel` 渠道注册/`exec` worker 算力注册/`http` 自有路由(`/v1/plugin/<插件>/…`，webhook 型渠道的入站面)/`onStop` 关停钩子/`log`/`redact` 出口脱敏（读不到名单本身，只改写文本）；**v2 声明面**：`permissions` 能力白名单硬闸（未声明即抛，缺省=v1 三件套兼容）、`requires` 依赖拓扑装载 + `provides` 服务注入（`api.deps`）、依赖缺失/成环只失败受影响子树；内置插件（含渠道）：`plugins/archive.ts`（agent-git 会话归档：ticket/Router 对话/域事件/用量/pi 会话树按游标增量导出，git commit 成审计历史，可配 remote 推送）、`plugins/console.ts`/`feishu.ts`/`qqbot.ts`（渠道插件，见下）、`plugins/webapp.ts`（默认 webapp 渠道，见下）、`plugins/cfworker.ts`（worker 型算力，见下））
- `packages/channel`：IM 渠道内核 = 纯总线（适配器注册表 + 回推路由；渠道即插件——console/飞书/QQ 机器人等协议全在 `plugins/*.ts` 经 `api.channel` 注册；ticket 渠道形如 `<adapter>:<target>`，完成报告经 `im_notify` 恰好一次回推原会话）
- `packages/cli`：`cospi create [dir]`（问包管理器 → 生成仓库装 @cospi/core → @cospi/cli 启动；标准树+git CAS+runtime 三区）·`service start|stop|restart|status|logs|install|uninstall`（进程管理+开机自启）·`submit [--sandbox|--repo|--exec external|human]`·`chat|ls|show|usage|wiki|repo|integrate`·`curate|review|pending`（工作区审批）·`hooks doctor|doctor|env|plugin …`
- `packages/mcp`：MCP 门面（stdio）——瘦面四工具 `submit_task`/`task_status`/`wiki_search`/`usage_query`，全部转发 daemon HTTP；其余能力走 CLI（工具面瘦身，省每轮 schema token）
- `packages/repofs`：git 原语（R9）——托管仓库注册表 + 每工单 `cospi/<ticket>` worktree（物理并发）+ 双通道集成：git-only stack（`integrate`，冲突如实停留）/ GitButler 桥接（`--but`：`but apply`+`but merge` 逐条 land 主干）
- `packages/webview`：`/panel` 控制页（自包含单页 + SSE 事件流，零外部资源）
- `cf/runner`：Cloudflare runner（L2 轻量算力，选配）——模型写的 JS 进一次性 Dynamic Worker 沙箱（零网络），`caps.fetchAllowed/store` RPC 回 loader 执行（host 清单 + R2 制品），D1 任务状态；`cospi cf` 直连

文档站：[cospi-agent.github.io/cospi](https://cospi-agent.github.io/cospi/)（能力矩阵 + 快速接入）· 设计细节见 [docs/DESIGN.md](docs/DESIGN.md)，调研见 [docs/RESEARCH.md](docs/RESEARCH.md)。

## 快速开始

要求：Node ≥ 23.6（用 `node:sqlite` 与原生 TS 运行），pnpm。

```bash
pnpm install
mkdir -p .cospi && cp docs/gw.example.json .cospi/gw.json   # 按需改成你的上游
node packages/cli/src/main.ts start        # daemon：网关 :3470 + Engine + Supervisor
# 另开终端
node packages/cli/src/main.ts chat "帮我写一个带类型注解的 LRU 缓存，要有测试" --session s1   # Router 对话→自动分派任务
node packages/cli/src/main.ts submit "写一个带类型注解的 LRU 缓存并自测" --user me --channel cli --alias worker
node packages/cli/src/main.ts submit "不可信任务：跑这段脚本" --user me --channel cli --sandbox   # L1：quicksand 硬件隔离 VM（需 COSPI_SANDBOX=1）
node packages/cli/src/main.ts submit "外跑：整理 CSV 并出图" --user me --channel cli --exec external --caps model.remote,net
node tools/external-agent-demo.mjs --caps model.remote,net   # 另一终端＝外部执行体,自己 poll/claim/心跳/回写
node packages/cli/src/main.ts ls
node packages/cli/src/main.ts show tkt_xxx   # stage 时间线 + 逐段耗时 + token 汇总 + 报告
node packages/cli/src/main.ts usage          # user×channel×purpose×class×transport×basis 台账（settled/reported_external 分列）
```

上游模型别名在 `gw.json` 配置（示例默认指向 magpie 本地网关 `127.0.0.1:3425/v1`；本地 ollama/LM Studio 用 `transport:"local"` 别名，计量记 `cost=0`）。

## 功能清单

**执行与算力**
- [x] 核心环：submit→worker→report、token 台账、stage 级耗时、崩溃恢复（重放恰好一次）、并发 slot、长任务超时
- [x] 三档算力：L0 本机 worktree / L1 quicksand VM（pi-in-VM、9p 产物、内存预检）/ L2 Cloudflare Worker（Code Mode，sync/async）
- [x] 执行体接入：拉取面 poll/claim/heartbeat/report（中心永不主动连执行体）、caps 硬闸 fail-closed、租约回收、两本账（settled/reported_external 分列）、名册 owner/stale 硬闸、human 执行体（回执即交付，超时不代答）
- [x] 破坏性四档：readonly/artifact/reversible/irreversible；不可逆档 dry-run 两阶段+人批（审批超时 fail-closed 按拒绝）；review 换执行体硬闸；`create_approval` 窄接口
- [x] 运维面：`cospi create` 仓库脚手架（问包管理器 → 工程装 @cospi/core → @cospi/cli 起服务；manifest + 写后 commit=CAS + runtime 三区 + 写边界 + 按票分区）+ dirty 闸（票面记资产 SHA）+ `cospi service` 进程管理与开机自启

**对话与渠道**
- [x] Router 对话层：Vercel AI SDK 多 provider、工具调用全量审计、会话折叠（prompt 硬上界）、eval 集守决策形态
- [x] 渠道即插件：webapp 默认渠道（面板即渠道，SSE 恰好一次）、QQ 官方 bot、飞书长连接、console；`api.channel` 标准面 + `api.http` webhook 入站
- [x] MCP 门面：stdio 四工具（submit_task/task_status/wiki_search/usage_query），magpie 等任意 MCP 客户端直配

**检索与知识**
- [x] wiki 检索：wiki/ 产物 FTS5（中文子串可查）+ Router 盘点注入（零 token 直答）
- [x] 外部知识源：飞书/Notion 等经 MCP 复用接入，同一索引（source+acl 两维）、增量游标、权限变更感知、检索统一 `wiki_search(query, source?)`
- [x] 个人工作区：memory/knowledge 双层（同一 SQLite vfs_node+FTS5 / 真文件+git 版本）、归属 fail-closed、`curate`→`review` 审批链（`_shared` 必审）、双源检索标 source、工作区可导出
- [x] 资源授权与工作区视图：catalog/grant/组/懒建（默认拒绝、`read`/`use` 两档、grant 指 id 不指版本）、lower 只读视图 + upper 可写层（同名遮蔽、写只落上层）、双向检测（未分配资源上面板、悬空引用 pre-commit/CI 拦截）
- [x] 多 agent 代码协调：托管仓库 worktree（`cospi/<ticket>` 分支）、git stack / GitButler 集成

**计量审计与安全（全自建）**
- [x] 五维台账：user × channel × purpose × class × transport + 两本账；日对账 `reconcile`（超阈值 exit 1）
- [x] 预算与凭证：`principals.json` 具名票（已验证归因、scope、日预算 hard 429/soft 每日提醒）；`COSPI_TOKEN` 一闸盖全路由
- [x] 身份与隔离：identity↔person 多对一+认领码、OAuth2 资源服务器、渠道身份翻译、wiki ACL 检索期过滤、群票输出摘要、审计包导出（JSON/JSONL）

**主动与进化**
- [x] 主动性：Trigger 事件队列 + 两级过滤（规则→廉价模型→Router）+ Watchdog 停顿报警
- [x] hooks：文件夹承载（HOOK.md+handler 热重载）、permissions 与插件同词表硬闸、cron 定时（`@every`/5 段式）、超时真 abort（写口封锁）、`hooks doctor` 悬空订阅体检
- [x] 自我进化：不可自改清单硬拦、重放对照（better 率/误判率）、隔离分支单条 revertable commit、命中衰减/规模上限
- [x] 质量面：33 组真链测试 + smoke 哨兵进 CI；L3 回归台架（案例重放+真模型趋势+快照脱敏）

**未做（明示）**：更多 IM 渠道（Telegram 暂缓）、R2→沙箱输入面、面板端小模型、ModelQueue 优先级。

## 部署 Prompt（复制给任意 agent 即可部署）

把下面整段发给有 shell 的 coding agent（或人照着跑）：

```text
请部署 cospi（个人数字员工平台；Node ≥ 23.6，npm 直装、免 clone，TypeScript 零构建直跑）：

1. npm i -g @cospi/cli       # 全局安装,得到 cospi 命令
2. cospi create my-workspace # 生成仓库:问包管理器 → package.json 装 @cospi/core → 标准树 + runtime 三区 + git
3. 编辑 .cospi/gw.json 填 OpenAI 兼容端点与 API key（providers 一 key 一归属分账；tiers.router=对话主模型，tiers.aux=廉价小模型）
   密钥推荐:cospi env set GITHUB_TOKEN <值>,gw.json/插件配置里写 "env:GITHUB_TOKEN" 引用(缺失 fail-closed)
4. cospi service start        # 后台起 daemon(status/logs/stop/restart 同族;cospi start 为前台运行)
5. cospi doctor                # 自检,全部就绪再继续
6. cospi submit "测试任务：整理仓库结构并写一页摘要" --user me --channel cli
7. cospi ls && cospi show <ticket>   # 验证全链

可选（按需）：
- 对外服务：启动前 export COSPI_TOKEN=<随机令牌>（全路由要 Bearer/cookie）；多人使用编辑
  .cospi/principals.json 给每人发令牌（模板 docs/principals.example.json，scope/日预算）
- 插件（飞书/QQ/知识源/GitHub 同步/归档等）：create 已拷内置插件到 plugins/，编辑
  .cospi/plugins.json 按需 enabled（自装插件 npm i 后写包名）
- 进程管理：`cospi service start|stop|restart|status|logs [-n N]`（daemon.pid 管理，日志 .cospi/daemon.log）；开机自启 `cospi service install`（macOS LaunchAgent / Linux systemd user unit），移除 `cospi service uninstall`
- hooks：stateDir/hooks/<name>/ 放 HOOK.md + handler（从 OpenClaw 迁移目录原样拷入即用）
- 升级：npm i -g @cospi/cli@latest（schema 开机自动迁移，只增不改）
- 备份/换机：cospi backup → 目标机 cospi restore（state 目录一个整包）

文档：docs/quickstart.md（上手）· docs/integration.md（接入测试）· docs/upgrade.md（迁移与更新）
      docs/config.md（配置）· docs/cli.md（命令）· docs/hooks.md（hooks）· docs/DESIGN.md（概念宪法：概念链与防膨胀规则）
验收判据：doctor 无缺项；工单走到 ready；usage 出现台账行；面板 http://127.0.0.1:3470 可开。
```

> 开发者/贡献者：`git clone https://github.com/cospi-agent/cospi && pnpm install`，`node packages/cli/src/main.ts` 即同等命令。

## License

MIT — 见 [LICENSE](LICENSE)。
