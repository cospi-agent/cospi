# 插件开发指南

cospi 的能力全部是插件：内核里没有一件专属代码，你自己写的插件和内置插件（随包的 `webapp` / `console`）以及 marketplace 插件（qqbot / knowledge-sync / github-sync…，`cospi plugin install <名>` 后看源码）走完全相同的面。本文讲**怎么写一个自己的插件**。

## 0. 模型总览

一个插件 = 一个 TS 文件 + 一个 default export：

```ts
import type { PluginApi } from "@cospi/plugin";

export default function setup(api: PluginApi, config: unknown): void {
  // 装载即执行;能力没声明就用 = 抛错(fail-closed)
}
```

注册进 `<stateDir>/plugins.json`：

```json
{
  "module": "@cospi/my-plugin",
  "name": "my-plugin",
  "enabled": true,
  "permissions": ["submit", "cron"],
  "config": { "greeting": "hi" }
}
```

重启 daemon（`cospi stop && cospi start`）→ 日志出现 `ext my-plugin: loaded` 即装载成功。装载失败只影响该插件，其余照跑。

### manifest 六类声明（issue #75/#101）

`plugins.json` 条目就是插件清单（manifest），六类声明全走它；市场条目的同名字段随安装登记透传到装载闸（同一口径）：

| 字段 | 语义 |
| --- | --- |
| `permissions` | 能力白名单（宿主装载时硬闸执法；未声明的 `api.*` 调用抛错） |
| `requires_host` | 宿主能力需求，**词表封闭仅三项**：`long-connection` / `local-process` / `stdio` |
| `min_core_version` | core 最小版本（数字三段比较，预发布后缀不参与；对齐 Chrome `minimum_chrome_version`） |
| `manifest_version` | 清单格式版本（对齐 Chrome `manifest_version`）：当前 `1`；`0`=未声明的旧清单按废弃面照读（**N/N-1 读取**）；未知/更高=显式跳过+告警 |
| `version` | **插件自身版本**（=变更标识，semver 或内容 hash，安装器只做等值比较）——与 `manifest_version`（格式版本）**严格分工不许混**。升级语义（`cospi plugin upgrade <名>`，magpie 同款版本语义）：同版本 no-op（零动作零重载）→ 低→升级 → 高→降级拒（`--force --yes` 人批才许）；三保=配置保留（`permissions`/`enabled` 不被覆盖）/快照回滚（坏包或装载失败自动回滚旧版照常跑）/热重载单例（每次升级至多一次 reload）；检测：`cospi plugin outdated` + doctor「过期插件」行 |
| `env` | 环境变量需求声明（issue #101）：`[{name, scope?, required?, desc, secret?}]`，`desc` **必填**（声明即文档）；**无节=无要求**（字段级演进，老插件天然兼容） |
| `requires` / `provides` | 服务拓扑（`requires` 依赖插件的 `provides()` 导出，经 `api.deps` 注入；effect kind 自动命名 `<插件名>:<kind>`，跨插件劫持不可能） |

另有一个**派生字段** `transport`（`webhook` | `long-connection`，展示/过滤用）：⇔ `requires_host` 含 `long-connection`，由声明推导——**不入词表、不要手写**。

```json
{
  "name": "my-plugin",
  "requires_host": ["long-connection"],
  "min_core_version": "0.4.0",
  "manifest_version": 1
}
```

### env 声明与 scope 管理（issue #101）

manifest `env` 节声明本插件要什么环境变量（Chrome 扩展 manifest 同款节奏）：

```jsonc
{
  "name": "sls-shipper",
  "env": [
    { "name": "SLS_ENDPOINT", "scope": "private", "required": true,  "desc": "SLS 接入点" },
    { "name": "SLS_AK",       "scope": "private", "required": true,  "secret": true, "desc": "SLS 密钥" },
    { "name": "HTTP_PROXY",   "scope": "shared",  "required": false, "desc": "通用代理" }
  ]
}
```

- **`desc` 必填**（声明即文档）：`cospi plugin inspect` / `cospi doctor` / 面板直接展示「这变量是干嘛的」；缺 desc=声明不合规，装载显式跳过+告警。
- **`scope: private`（缺省）**：键按 `<插件名>:<KEY>` 收口，插件经 `api.env.get("<KEY>")` 只读自己 scope——A 读不到 B 的 `B:KEY`（带命名空间的键名一律拒，fail-closed）。
- **`scope: shared`**：全局共享键（代理/公共 endpoint），**显式声明才可读**；未声明的全局键读取=拒。
- **`secret: true`**：凭据类——值**永不回显明文**（残影也不给，全打码），但可设置/更新/轮换；面板/日志/归档出口走 `vault.redact` 脱敏单一收口。
- **`required: true`**：装载时缺失（**含过期**，读取视同缺失）→ **跳过+告警**（跳过≠失败，报错写明缺哪个 + `cospi env set <键> <值>` 指引）。

运行期读取（值零明文进日志，声明才给）：

```ts
export default function setup(api: PluginApi) {
  const ak = api.env.require("SLS_AK");   // 缺失/过期=可行动报错(含 desc)
  const proxy = api.env.get("HTTP_PROXY"); // 缺失/过期=undefined(读取视同缺失)
}
```

供给与生命周期：

- `cospi env set <插件名>:<KEY> <值> [--expires <TTL|ISO>]`——TTL 形 `30s/15m/2h/7d/1w` 或绝对时间；**过期即失效**，读取视同缺失（required 过期=装载跳过+告警，绝不带过期凭据干活）；
- 到期前 24h 发域事件 `env.expiring`（可接渠道推送）；设置动作入域事件 `env.set`（操作者+键名，**不含值**）；
- 面板「环境变量」Tab 可看可设（清单/残影/作用域/必填/过期状态；secret 全打码），`cospi env ls` 按 scope 分组并标注过期状态；
- 旧全局形（不带 `<插件名>:` 的键）照读 + 迁移提示；`env:VAR` 配置引用只解析全局形（scope 键不进 `process.env`，插件经 `api.env` 读）；
- **改后重启生效**（`cospi plugin reload` 同样过 env 闸；不做运行时热改 env）。

### 装载语义：四闸 → 显式跳过 + 告警

装载前过四道闸，任一不过 = **显式跳过 + 告警**（日志 `ext <名>: skipped(<原因>)`）：

1. **宿主能力闸**：`requires_host` ⊄ `provides_host` → 跳过（`缺宿主能力 …`）；
2. **core 版本闸**：core 低于 `min_core_version` → 跳过（`需 core>=…`）；
3. **清单格式闸**：`manifest_version` 无法解析（未知/更高版本不读，低于可读面）→ 跳过（`清单格式版本 …`）；
4. **env 声明闸（issue #101）**：env 声明不合规（缺 desc 等）或 `required` env 缺失/过期 → 跳过（`缺 required env:…`，含变量名与 desc + set 指引）。

三条铁律：

- **跳过 ≠ 失败**：daemon 不崩、其余插件照跑；`requires` 的提供方被跳过时，缺依赖方看到的是「无服务」。
- **绝不静默降级放行**：能力不满足就明着跳，不降级硬装（对齐 Chrome 装载时的权限展示逻辑）。
- **`provides_host` 是运行时检测出来的，不是手写配置**：Node 常驻宿主 = `long-connection`/`local-process`/`stdio` 全量；非 Node（Workers/edge）= 空——能力差异是部署形态自带（装配侧可覆写，绝不静默降级）。core 版本同样现读 `@cospi/core` 的 `package.json`，解析不到按 `0.0.0` 算（闸按不满足处理并告警）。

装前预检：`cospi plugin inspect <名>` 逐条列出声明 + env 需求清单（名字/作用域/必填/描述 + 缺项）+ 检测结果（`host gate ✓/✗`）；`cospi doctor` 同口径点名「装载将跳过」的插件并汇总「全插件 env 缺口」一节——不满足的插件在体检里就能看见。

**跨形态能力位登记（cospi#111；裁决真源 Discussion #102 v1.2/v1.2.1）**——零新机制，四类对象全部按既有 `requires_host`/`provides_host`/装载期过滤表达，与模板仓 `filter.mjs`、市场声明三处一致（#78 纪律）：

| 登记对象 | 能力位口径 | 非 Node 形态（Workers/edge）表现 |
| --- | --- | --- |
| 周期任务类（凭据巡检/双轨批量窗口/决策定期归档） | **= 外部调度 Event 源**（不立「周期任务」新概念）：宿主 daemon 自带调度，或外部定时器（如 CF Cron Triggers）打进来的都是 Event | 无常驻调度 → 降级为等外部调度：manifest `note` 标注「由外部调度触发」，生成期过滤同口径 |
| agent 发现（扫本机 CLI） | `requires_host` 声明（发现 = 插件声明扫描规则、CLI 执行扫描并登记注册表；core/daemon 永不扫描） | 跳过 + 可行动告警：Workers 形态只认 ACP 网络注册 |
| Mastra workflow 处理器 | **runtime 能力位**：`requires_host`/`provides_host` 原样套用；基座兼容风险给装载期**警告不硬拦** | Node 框架 bundle 风险 → host 位不满足按既有闸跳过；满足时警告照出、照常装载 |
| Inbox 全文搜索 | **可选能力位**：本地 FTS5 / 非 Node 降级 LIKE（应用层）；搜索面本身挂起另行 | 降级 LIKE 不拦；FTS5 不可移植，不得硬依赖 |

词表零新增；新条目按上表口径写 `requires_host`/`note`（周期类 `note` 必含「由外部调度触发」）。

## 1. PluginApi 能力面（按权限声明）

| 方法 | 权限 | 作用 |
| --- | --- | --- |
| `submit({text, user?, channel?, alias?, origin?, public?})` | `submit` | 派单（返回 ticketId） |
| `findTicket(origin)` / `getTicket(id)` / `closeTicket(id, note)` | `submit` | 外部来源归并、回写定位、联动关单（仅未落地票可关） |
| `trigger({kind, text, source?, key?, sameSince?})` | `trigger` | 事件入主动队列（两级过滤），`key` 去重 |
| `every(seconds, job)` | `cron` | 定时任务；下次触发时刻持久化（重启不重复触发、逾期补跑一次） |
| `channel({name, manifest_version, send, stream?, onWorkerReport?, resolveSender?, resolveTarget?, caps?, capabilities?})` | `channel` | 注册 IM 渠道；返回 ingest 函数把入站消息推进对话（输出契约 v2 与降级三因见「渠道输出契约与 worker 报告事件面」） |
| `exec(provider)` | `exec` | 注册远程算力（只由 `cospi fn run` / `cospi runner` 在 Ticket 内消费；Router 对话工具面无算力工具） |
| `http({method, path, handler})` | `http` | 挂 `/v1/plugin/<name>/<path>` 路由（webhook 入站面） |
| `logSink(sink)` | `log_sink` | daemon 运行日志流可插拔出库（LogSink 契约 `append(batch)`/`flush`）：多 sink 并存、失败统一指数退避（超上限丢弃并计数）、单 sink 失败不拖垮 daemon；行出进程前统一脱敏（`vault.redact` 同口径），凭据不出去；sink 名自动命名空间 `<插件名>:<name>` |
| `effect({kind, payload, once?})` / `onEffect(kind, handler)` | `effect` | 幂等出站队列（`once` 键=同一逻辑效果至多一行，失败退避重试） |
| `onEvent(fn)` | `events` | 订阅域事件（`ticket.created`/`stage.changed`/…，落库后同步回调）；**返回退订函数**（幂等，`PluginHost.stop()` 兜底清理，手动调用安全） |
| `knowledge.upsert/remove/cursor/setCursor/resolvePerson` | `knowledge` | 外部知识写入同一索引（source+acl 两维） |
| `api.deps` | — | `requires` 依赖插件的 `provides()` 导出 |
| `onStop(fn)` / `log(msg)` / `api.stateDir` | — | 无闸：停机钩子、日志、state 目录路径 |
| `redact(text)` | — | 无闸：出口脱敏，返回 `{text, hits}`。走引擎那份已知凭据名单（env_kv + 工程 `.env`）+ 特征规则；**只改写文本，读不回原值** |
| `sync`（`exportDelta`/`importDelta` 等跨节点同步原语） | `sync` | 跨节点同步原语（独立 `sync_record` 表，永不覆盖本地主状态机；**不进默认权限组**，须显式声明）。主从协议本体归 marketplace 插件（node-sync / agent-mesh），主仓只给原语 |
| `page(def)`（注册插件自带页面） | `http`（页面清单与 http 路由共用 `PluginHttpRegistry`/`PluginPageRegistry` 面，⛔ 不是新权限词） | 注册插件自带 HTML 页面 → `/v1/plugin/<name>/<path>`，面板「插件页」tab 渲染；⛔ 与 `api.http` 路由是两件事：page 是给面板渲染的页面清单 |

**最小样例看随包的 `plugins/console.ts`**（一个渠道插件的完整面，几十行）；其余能力样例在 [marketplace](https://github.com/cospi-agent/marketplace) 按需 `cospi plugin install <名>` 后看源码（#63 起主仓只保留 console/webapp 与内核同生命周期）。

**铁律**：`permissions` 是白名单，未声明即抛 `permission "x" not declared`——先声明再用。

**权限词表演进（manifest_version 同款纪律）**：词表封闭、只增不改，新增词必须带版本语义说明；`log_sink`（issue#87 A7②，`api.logSink` 注册日志流出库 sink）为新增词，不进默认组、必须显式声明——旧插件不声明即不受影响，旧 core 读到新词=装载失败显式报错（fail-closed，绝不静默降级）。

## 渠道输出契约与 worker 报告事件面(issue #86 / #128 / #130)

- **单形态 `send(target, OutputDoc|string)`**:`ChannelCard`/`sendCard` 卡片中间形已删(issue #128)——富渲染由 `OutputDoc` 块词表表达,渠道不再收预转换的卡。`manifest_version: 2` 必声明:旧契约(仍带 `sendCard`)或未声明版本的渠道装载期显式跳过 + 可行动告警(`manifestVersionAtLeast(src, n)` 纯函数判版本;跳过≠失败,daemon 不崩,绝不静默降级放行)。
- **可选实时面 `stream?(target, snapshots, opts?)`**:只吃整份快照——同一 `(target, sessionKey)` 的后续快照=同一张 live 文档的整份替换(upsert,无增量合并),渲染自理;`sessionKey` 与会话归属同源(`ticket.channel`,如 `web:tab1`),第三个入参 `opts` 只带它(`{sessionKey}`,由 `deliverOutput` 透传)。默认关:须 `stream` 方法在位 + `caps.stream === true` + `caps.formats` 含文档 format + 平台 `capabilities`(dm/group/media)含目标 scope 四项同时成立才走(缺任一 fail-closed 走 `send`)。
- **流式源端(issue #129)**:报告回流口(`ChannelManager.notify`)在渠道真有实时面时,把已组装文档用 `streamDoc(doc, {emptyFirst, chunk})` 摊成**增量帧流**(`start` → `delta(upsertBlock/appendText)`* → `final` 全量),经 `deliverOutput` 的懒折叠 + 节拍合并投出——真机投递因此不再永远落在整份 `send`。`stream` 收的仍是**整份快照**,不是逐 delta 帧。
- **跨 reload 中止 + 同会话不交叠(issue #129/#143)**:`clearLive(keys…)` 对在途投递流 `abort()` 并 **await 迭代器 `return()`**;键表里**只登记会话级 key** `<渠道>:<target>`,所以新投递只清自己那条会话的在途流——**跨会话不互斥**(#143:一个渠道同时挂多个会话是常态,串行化只会让 B 会话白等 A 会话的流)。要清一整个渠道(插件 `reload`/`teardown`、宿主 `stop`)就给**渠道名**:同一把闸按前缀 `<渠道>:` 清掉该渠道全部在途流(半条流不会吊到新实例上)。
- **kernel worker 流式源(issue #135/#139/#140)**:`Supervisor` 消费 pi 的 `message_update`(`text_delta`)→ 走 `engine.emitEphemeral("output.delta", …)`(`{assignmentId, ticketId, index, text}`;`{type, action}` 仍为 `cospi`/`output.delta`,但**只过总线、不落 `domain_events`**——一条长回答几百段 delta,逐段落库既写放大又把 `output_events`(500 条上限)刷满,#140);`ChannelManager.attachLiveOutputs(engine.onEvent)` 按派遣聚帧 `start → delta(appendText)* → final(完整终稿)` 走同一 `deliverOutput` → 渠道真有实时面(四条件)**并且过得了 §4.2 群隔离闸**(非 public 群票**根本不开直播面**:逐段喂的是 raw text,全文一旦出群收不回)→ `adapter.stream`;无实时面的渠道不另开流(报告仍走 `notify` 整份投递 + 降级三因,不重复);external executor 无 delta 源 → 照旧 `no-stream-source` 降级。daemon 装配处接线,`shutdown` 摘订阅。
- **final durable + 429 退让(issue #136)**:`ChannelManagerOpts.effects`(daemon 传 `engine`)在位时,`notify` 把 `{ticketId, assignmentId}` 作 `durable` 交核心 `recordFinalOutput`(once_key `deliver:<ticketId>:<assignmentId>` 与 `deliver_report` 同键幂等一行);远端 429 读 `Retry-After`(秒)/`retry_after` 体,把 `retryAfterMs` 挂错误上,effects 失败重排取 `max(2^n 退避, retry_after)`(不快速重试,final 仍保证送达)。
- **远端信封跨形态一致(issue #137)**:远端信封 `{target, text, doc?, format?, scope, visibility, redacted, sessionKey?, degraded?}`——已脱敏整份 `doc` 与 `format` 随信封(远端可自行渲染),`text` 留本地渲染兜底且与 `doc` 同源(群隔离两形态一致);`sessionKey` 缺省链 = `opts.sessionKey` → `doc.sessionKey` → `<adapter>:<target>`(send/stream/远端信封同键归属)。
- **真适配器参与验收(issue #129)**:`tools/output-webapp-test.mjs` 用真 `packages/cli/builtin/webapp.ts`(与 `plugins/webapp.ts` 同源,非 mock)+ 真 `ChannelManager` + 真 `Engine` + 真 HTTP SSE 跑完①整份 send ②`caps.stream` 缺省/false→send ③流式中途失败→error 形态 ④三因 `output.degraded` ⑤500ms 合并只 1 帧 ⑥非 public 群隔离两形态(SSE 帧与纯文本兜底都不含未脱敏全文)⑦同 scope 两次 deliver=两行 `deliver_report` effects ⑧seq 断号丢弃靠下一快照重同步;mock 适配器那套留在 `tools/output-channel-test.mjs`。
- **toolTrace 结构化**:`OutputDoc` 的 `ToolTrace` 块 `{tool, ok, durationMs}[]`(未知时长为 `null`,不伪 0);符号/耗时等渲染格式归各渠道,契约不再预拼字符串。
- **turn 错误也是结果**:错误文档带 `error: {kind, message}`(已脱敏);错误态必须显式渲染错误正文,不得空/静默;0 字静默不可接受。
- **worker-report 事件(报告也是 Event)**:引擎报告回流处在单一事件总线发 `worker-report`(与 `api.onEvent` 同一条总线),事件体带 `ticketId`/`body`/`sessionKey` 归属;`api.channel` 的 `onWorkerReport` 把报告并入对应会话 live 文档,无归属不并入(既有 notify 行为不回归)。

## 输出契约(issue #127/#129/#131)

- **OutputDoc 单一真源**：`@cospi/core` 导出 Zod schema（`OutputDocSchema`，`version: 1`）与公共块词表 `Text / Table / KeyValue / ToolTrace / FourLine / Approval(actions) / Form / Divider`；字段 `.describe()` 随 `z.toJSONSchema()` 导出（AI 可读）。
- **内置报表 spec**（core 只标准化这一类）：`report` / `approval` / `brief`（`{ id, description, schema }`）；插件额外注册的 format 走 `api.report.format()`，id 收口为 `<插件名>:<id>`，重复注册与坏 schema 装载期拒。
- **可发现**：`cospi://output-formats.json` / `cospi://output-formats.md` 两个只读 MCP 资源导出注册表 + 当前工程 `config/output.json` 偏好（`"*"` 通配渠道 → 缺省 `report`）。
- **按需查询（#134）**：真工具 `format_list`（id+一句话简介，无 schema）/ `format_get`（description + 完整 JSON Schema）挂在 MCP 单面（daemon HTTP `/v1/mcp`，#151 起不再有第二面）与 worker CLI（`cospi format list|get`），按票/渠道偏好与 `capabilities.formats` 收窄；worker prompt 只带极简指引（不塞 schema）；external executor 在 `/v1/exec/claim` 的租约 payload 里拿 `format` 块（同链接通）。
- **流式帧协议**：`OutputFrame` = `start(seq 0, doc?) → update(快照整份 doc)* | delta(appendText/upsertBlock/removeBlock)* → final(全量 doc 兜底)`，`error` 收口；`applyDelta(doc, delta)` 纯 reducer；**seq 连续才 apply**（断号丢弃、等下一快照重同步）；`foldOutputFrame(s)` 把 delta 流折成快照序列。
- **投递语义**：帧=best-effort（可丢，丢了等下一快照）；`final` 走 durable（复用 `deliver_report` + `effects.once_key`，不新造幂等键）；积压用 `OutputSnapshotCoalescer`（只留最新快照 + 节拍/429 `retry_after` 感知），`abortableOutputFrames` 支持跨 reload 中止（`AsyncIterator.return`）。
- 纯文本降级用 `OutputDocToText(doc)`。
- **stream 默认关**(issue #128):只有 `caps.stream === true` + `stream` 方法在位 + `caps.formats` 含文档 format + 平台 `capabilities` 含目标 scope 四项齐备才走 `stream`;否则一律整份 `send`(空 `capabilities` 走 `OutputDocToText(doc)` 纯文本兜底,不把 `OutputDoc` 对象塞给纯文本渠道)。
- **500ms coalescer**:流式快照经 `OutputSnapshotCoalescer` 合并——积压只留最新一份整份快照,默认每 500ms(可配 `coalesceMs`)至多投一次,不逐 delta 直发;懒折叠下**只在终稿真被交付后**才落 `durable`(渠道提前 `return` 的半条流不留"已完整送达"的证据)。
- **对话回合 `context`(issue #145)**:chat 回复不走 `OutputDoc`(它是流式源契约),所以 footer 原料另起一栏:`ChatReply.context`(`{alias, model?, tokensIn?, tokensOut?, costCny?}`)随 `/v1/chat` 响应原样带(面板/CLI 自己渲染);`ChannelManager.ingest` 把它交给渠道,落在 `adapter.send(target, output, {sessionKey, context})` 的 opts 与远端签名信封的 `context` 字段上——**两条路都不把原料拼进 `text`**(混进正文就再也分不开,429/审计只看得到一整条文本)。聚合口径:只取模型侧账(`usage_ledger` 里 `purpose='router' AND basis='settled' AND turn_ref=<本回合 turn>`,模型取最后一条、tokens/花费求和);**别名是路由解析的事实**,没有网关账时 `context` 仍带 `alias` 而账里的字段一律缺省(不编数);`user/person` 不进 context(§4.2);没有 `context` 的旧响应=老行为(适配器收不到 `opts.context`,正文不变)。
- **输出上下文 `context`(issue #144)**:`OutputDoc.context`(可选,`{model?, alias?, ticketId?, tokensIn?, tokensOut?, costCny?}`)= 渠道 footer 原料,由 daemon 侧组装(`reportDoc()` 与 live 流终稿用同一份原料;中间快照不带),渠道**只读不查库**。非 public 群票的脱敏摘要文档**不带 context**(§4.2:摘要只发状态,模型名与花费不进跨群面)。两本账不相加(#31 口径):`costCny` 取 `usage_ledger` 该派遣名下的 settled 聚合,一条 settled 都没有才回退 `assignment.cost`(kernel worker 恒传 0);没有 ledger 行(外派 executor 不经网关)就没有 `model`——缺位=不填,不编数。
- **源端收口(issue #129)**:`streamDoc(doc, {emptyFirst, chunk})` 把已组装文档摊成增量帧流(空档 `start` → 逐块 `delta` → 全量 `final`;`appendText` 续写长 `Text` 块),消费侧一律 `applyDelta`/`foldOutputFrame`——不自创第二套 delta 语义;断号 delta 被 reducer 丢弃并告警,等下一快照(`update`/`final`)重同步。帧里的 `envelope` 带 `version/format/docId/sessionKey/context`(#144):`context` 是文档级字段,随信封走,不然折叠出的快照会掉 footer 原料。
- **降级三因全非静默**(issue #130/#142):词表**只描述流式降级**——① 模型侧无流式(`no-stream-source`)→ 组装完整 `OutputDoc` 后 `send`;② 渠道无 `stream` / `caps.stream=false` / scope-format 不匹配(`channel-no-stream`)→ 核心折叠后 `send`;③ 流式中途失败(错误帧/超时/中断,`stream-error`)→ 渠道流式形态在位经 `stream` 发 error 快照收口,否则 `send` 一份 error 文档。每因都 `emit('output.degraded', {reason, degradeTo, sessionKey, at})`(主装配接 `engine.emit`,落 `domain_events` + 总线;远端信封另带 `degraded` 标记)。与流式无关的失败**不许借道这三因**:#142 起「带 `ref` 但引用不可回溯(查无/已消费/非 open)」改发 `emit('action.error', 'actionRef:<ref>', {ref, kind:"ref_unavailable", note})`——非静默照旧(审计仍可在 `action_events` 反查到),但不再污染 `channel-no-stream` 的统计口径。
- **两形态可查**:订阅面 `cospi:output.degraded`(`DOMAIN_EVENT_TYPES` 词表已收录);审计面 `auditBundle(ticketId).output_events`(`type LIKE 'output.%'`,subject=`ticket:<id>`/`assignment:<id>`/挂该票的 `actionRef:<ref>`,500 条上限)。
- **幂等唯一收口**:`effects.once_key` 形状 `deliver:<ticketId>:<assignmentId>`(mr 链接为 `deliver:mr:<ticketId>`;同派遣重放/重复入队=唯一索引兜底一行);渠道侧 `im_notify` 认领键 `(ticket_id, assignment_id)` 保证同派遣重试不重发、失败释放占位交 effects 退避重试(issue #130 投递面不再另起幂等形参)。
- **actionRef 回执链**(issue #127/#129/#131):`Approval` 块的 `actions` 只带 `actionId`/文案/`payload`(`actionId` 是块内展示 id,**不作回调键**;可预测可伪造);发送侧用 `engine.createActionRef({ actionType, onceKey, kind?, issueId?, sessionKey?, maxUses?, ttlMs? })` 为可交互动作铸**不透明 `actionRef`**(形如 `aref_<24 位十六进制>`;`issueId` 填所属票 id,`auditBundle(ticketId)` 据此收口该票的 actionRef 事件)(默认 `max_uses=1`、`ttl=24h`;`once_key` **恒非空**——动作引用由调用方给的 `onceKey` 派生,投递面复用既有 `deliver:<ticketId>:<assignmentId>` / `deliver:mr:<ticketId>` 形状;去重靠 `(once_key, action_type)` 组合唯一索引,同键重放=复用原行,不另建幂等表)。
  - **反查闸(唯一一条)**:`resolveActionRef(ledger, ref, { channel?, userId?, cost? })`(值取信封/事件体的 `ref` 位,形状不符=`malformed`);内部经 `consumeActionRef` 一次事务内 `getActionRef` 反查——取不到(`getActionRef` 返 `undefined`)/已耗尽(`count>=max_uses`)/已过期(`expires_ts` 过)/非 `open` → 拒(`ok:false`),引用侧 `consumeActionRef` 已落 `action.error`(不静默);成功 → `count+1`(用满自动转 `consumed` 永久失效)、记 `used_by`、发 `action.confirm`。
  - **两个入口共用同一条闸**:① HTTP 式入站——`ChannelManager.ingest(..., identity?, ref?)`(渠道插件经 `api.channel` 的 `ingest({target,user,text,ref})` 传入;默认 webapp 渠道为 `POST /v1/plugin/webapp/inbound {session,text,ref}`);② 事件面——`Subscriptions.dispatch(ev)` 见 `ev.context.ref` 先过闸。反查失败=**不建票、不进模型**(不 POST `/v1/chat`、不派发订阅;拒绝显式回渠道),成功=`Engine.actionReply({ ref, text, channel?, user?, cost? })` 建票并把引用记进 `ticket.action_ref` / `assignment.action_ref` 归属面(同事务记一笔 `usage_ledger`, `transport="action-ref"`, 20 路并发只过闸一次 → 账也恰 1 行);`auditBundle(ticketId).action_events` 由 `ticket.action_ref` / `assignment.action_ref` / `exec_action_ref.issue_id` 反查该引用的 `action.*` 事件。
  - **投递面**:`deliverOutput(..., { ref })` 带引用时先只读反查(`getActionRef` 一次,不消费),取不到(查无/已收口/非 `open`)→ 发 `action.error{kind:"ref_unavailable"}`(非静默;不落 `output.degraded`,三因词表只描述流式降级,#142)并回退纯文本(内容不丢);`deliver_report` 的 `once_key` 恒非空(见上);`sessionKey` 会话隔离=优先调用方给的会话键,其次 `doc.sessionKey`,否则 `<adapter>:<target>`(与 `ticket.channel` 同源);群聊非 `public` 票只发摘要,摘要与全文都不得出现在跨群面。
  - **巡检与作废**:`sweepActionRefs` 把过期未消费收口为 `failed`(`error=expired`,发 `action.expired`),超龄终态行可清(事件证据留存 `domain_events`);`actionFail(ref, error)` 显式作废。三个事件名 `action.confirm` / `action.expired` / `action.error` 已入 `DOMAIN_EVENT_TYPES`,可 `cospi:action.*` 订阅;渠道能力位 `capabilities.callbacks`(缺省 `false`)声明能否回传回调。
  - **审计事件载荷不带 `ref` 键(#154)**:`Engine.emit` 会把 data 摊进 `SysEvent.context`,而事件面派发(总线订阅)的引用闸只认 `context.ref` 为「按钮被点」——所以 `action.confirm` / `action.error` / `action.expired` 的 payload 只有 `kind`/`note`/`by`/`consumed`/`maxUses`,**引用身份只放 subject `actionRef:<ref>` 与 note 文本**(可审计可反查,不构成回调键)。`ref` 键回到 `action.*` 载荷里 = 该事件会被当回执再消费一次(配额被事件自己吃掉;更糟的是消费失败又发 `action.error` → 再派发 → 自激链)。也正因为如此,`cospi:action.*` 订阅是**真的**收得到事件的。
  - **鉴权口径(#141,定稿=不透明一次性 bearer token)**:反查闸**不按人校验**——只认「不可猜形态 + 一次性/`max_uses` + TTL」,`used_by` 的 `userId` 只作审计留痕,不作准入。理由:回调面的 `userId` 不可信(webapp 匿名请求退化成常量 `webuser`、身份令牌被他人持有时冒名即过;IM 渠道未配 users 映射时塌缩成同一名;HTTP 转发表单里的 `user` 本就自报)。拿这种字段当鉴权=假闸。**已知取舍:谁拿到 ref 谁就能点**——把按钮投到群里=群成员都能点;要限定受众,只能在投递面把 ref 只发给目标人(而非指望反查闸认人)。

## 开发期热重载(issue #68/#86)
- **开关**:仅 `COSPI_PLUGIN_WATCH=1` 时启用(生产默认零变化);手动面 `cospi plugin reload <名>` / `host.reload(name)`。
- **语义**:拆旧副作用(cron/http 路由/channel/exec/事件/效果/stop 钩子)→ 新模块 setup 成功才替换;任一步失败**回滚旧实例**并告警;同版本不自动重试(等文件再变或手动 reload);`requires` 依赖者级联重载。
- **收尾保证(issue #86 #6)**:旧实例 `onStop`(含 server close)**await 完成之后**才装载新实例;同名 reload 串行化(并发调用零交错拆装);http/ingress 注册面单例语义——同路由替换注册,不重复注册、不双投递。
- **限制**:模块级状态随重载丢失;watch 只盯本地插件 mtime(`node_modules` 变更仍需重启);有在飞 cron 任务时以 reload 不打断计时为准(Scheduler 同名声明保留武装槽)。

## 2. 五个典型模式（照内置插件抄）

1. **渠道**（照随包的 `plugins/webapp.ts`；marketplace 的 `qqbot` 是同款形态，`cospi plugin install qqbot` 后看源码）：`api.channel` 注册 `send` + 无状态身份翻译（`resolveSender`/`resolveTarget`），可选 `api.http` 挂 webhook。
2. **观察源**（照 trigger 面）：外部事件 → `api.trigger` 进过滤队列（规则→廉价模型→Router，不直接烧大模型）；`key` 做"同一进展点只报一次"。
3. **出站集成**（照 marketplace 的 `github-sync`，`cospi plugin install github-sync` 后看源码）：`api.onEvent` 监听 `stage.changed` → `api.effect` 幂等入队 → `api.onEffect` 发 HTTP；失败自动退避重试、不重复生效。
4. **资源同步**（照 marketplace 的 `knowledge-sync`）：`api.every` 定时拉源（MCP stdio / HTTP）→ `api.knowledge.upsert` 落索引 / 写 skills；游标 `cursor/setCursor` 做增量。
5. **算力**（Runner 协议，#64）：`api.exec` 注册 `{name, capabilities, health, run, deploy?, invoke?, remove?}`，Router 直接消费 `remote_exec`（便宜计算不派 worker）；`deployed` 档承载 `cospi fn deploy/invoke` 固化函数。厂商后端（OpenCompute/CF/内网 FaaS）作为 marketplace 插件落地。

## 3. 完整最小示例：日报提醒插件

```ts
// plugins/daily-brief.ts —— 每天 9:00 把昨日台账摘要发到指定渠道
import type { PluginApi } from "@cospi/plugin";

export default function setup(api: PluginApi, config: { target: string; at_hour?: number }): void {
  const hour = config.at_hour ?? 9;
  api.every(3600, async () => {
    if (new Date().getHours() !== hour) return; // 每小时醒一次,到点才干活
    // 这里读台账/发消息:渠道 send 由别的插件注册的话,可经 api.deps 或 HTTP 自环
    api.log(`daily brief tick at hour ${hour} → ${config.target}`);
  });
}
```

进阶要点：
- **幂等**：会重复执行的东西（cron 重启、webhook 重放）用 `effect(once)` 或 `trigger(key)` 去重。
- **归属**：`submit` 时给 `user`/`channel`，台账自动按 `user×channel` 分账——别自己记账。
- **秘密**：token/secret 放 `config`（state 目录内）或 env，别硬编码进插件文件。

## 4. 依赖与服务注入

**引用面 ≠ 依赖面**:同一段文字出现在 `plugins` 面/`module`(引用)与 `deps`/`resolverKeys`(依赖)两个面上,
形状词表相同但含义不同(一个是「这条插件在哪个落点」,一个是「这个包要装哪些第三方依赖」)。
形状词表与解析链的单一真源见 `docs/plugin-market.md`,§7 只写这里的取舍口径。

```json
{ "name": "consumer", "requires": ["provider"], "permissions": ["submit"] }
```

被依赖方 `export function provides() { return { fetchThing: ... }; }`，消费方 `api.deps.provider.fetchThing()`。装载按拓扑排序；依赖缺/环只失败受影响子树。

## 5. 测试你的插件

主仓**没有** `packages/plugin/test/` 这个测试夹具面(包级私有测试 0 个),⛔ 不要把主仓测试链的名字抄进插件仓的测试里;
插件若要 import `@cospi/plugin` 的型别,靠 `peerDependencies` + `@cospi/plugin` **根入口**(⛔ 本包没有 `./test` 子路径)。

进程内装载，不起网络（照 `tools/knowledge-test.mjs` 的骨架）：

```js
import { Engine } from "../packages/core/src/engine.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "myplugin-"));
const engine = new Engine(state);
writeFileSync(join(state, "plugins.json"), JSON.stringify([
  { module: join(process.cwd(), "plugins/my-plugin.ts"), name: "my-plugin",
    enabled: true, permissions: ["submit", "cron"], config: { /* … */ } },
]));
const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
await host.start();
await sleep(300);            // cron 首拍/异步装载等它落定
// 断言 engine 侧效果(票/台账/域事件/wiki 行)…
host.stop();
```

`api.http` 的路由在测试里直接对 `PluginHttpRegistry` 发请求（起一个 node http server 转发即可，照 `tools/sync-test.mjs`）。

## 6. 调试速查

| 现象 | 原因 |
| --- | --- |
| `ext X: load failed: permission "y" not declared` | `permissions` 白名单没声明 `y` |
| `ext X: load failed: missing dependency "z"` | `requires` 的插件没启用/装载失败 |
| 日志没出现 `ext X: loaded` | `enabled:false` 或 module 路径不对（相对 daemon cwd 或绝对路径） |
| cron 不触发 | `every` 的 `permissions` 有没有 `cron`；`plugin_cron` 表看 next_ts |
| webhook 404 | 路径是 `/v1/plugin/<name>/<path>`（name 是注册名） |
| `ext X: skipped(缺宿主能力 …)` | `requires_host` 要的宿主能力当前宿主给不出（非 Node 宿主常见）；装前 `cospi plugin inspect` 看 `host gate` |
| `ext X: skipped(需 core>=…)` / `skipped(清单格式版本 …)` | `min_core_version` / `manifest_version` 闸拦下——跳过≠失败，其余插件照跑 |
| `ext X: skipped(缺 required env:…)` / `skipped(env 声明不合规:…)` | issue#101 env 闸：required 变量缺失/过期（读取视同缺失）或声明缺 desc——`cospi env set <键> <值>` 供给后重启/reload |

相关：[配置手册 · plugins.json](./config#extensionsjson-——-插件装载清单) · [接入测试指南](./integration) · 内置插件源码 `plugins/*.ts`（最好的文档）。

## 7. 安装与分发（本地 + 插件市场）

引用 4 形与解析链口径见 `docs/plugin-market.md`；本节的取舍只补两条：**主仓 `plugins/` 直读链**（相对 `plugins/`
的相对段与带 `plugins/` 前缀形**同值**，⛔ 不给它加 state 根前缀 = 飞仓外）与**主链单实例**
（`@cospi/<name>` 与 `<name>` **同键** ⇒ 主仓 `plugins/<name>.ts` 优先，`<name>@<version>` 先剥版本段；
⛔ 不把 `file:` 与 `x@ver` 当 npm 依赖去 `node_modules` 猜）。

插件**留在本地**：用户插件住 `<stateDir>/plugins/`，随 state 目录一起备份/迁移（`cospi backup` 整包带走）；仓库里的 `plugins/` 是内置参照，用户插件不进仓库。

```bash
cospi plugin install ./my-plugin.ts                        # 本地单文件
cospi plugin install ./my-plugins-dir/                     # 本地目录=批量装 *.ts
cospi plugin install greeter                               # 市场名=默认源起按名寻源（--from 可省）
cospi plugin install greeter --from mine                   # 指定源名（或 URL 即时换源，不动在册源）
cospi plugin inspect greeter                               # 只看不装（权限/版本/来源）
cospi plugin list                                          # 已装：启停态/权限/来源/版本
cospi plugin disable greeter | enable greeter              # 启停（重启 daemon 生效）
cospi plugin remove greeter                                # 卸载（登记+文件）
cospi plugin market [--all]                                # 市场目录（--all 全源合并，每件标 @源名）
cospi plugin source                                        # 在册源清单（官方内置 + 自建并存，[默认] 标记）
cospi plugin source add mine https://…/marketplace.json    # 登记自建源（落 state/sources.json）
cospi plugin source use mine | remove mine                 # 设默认源 / 移除（official=重置内置）
```

- **升级=重装同名**（文件覆盖 + 版本更新，不产生重复登记）。
- `module` 登记为 state 相对路径（`<state>/plugins/<name>.ts`）——state 目录整体迁移后插件照常装载（目录名保持一致）。
- 本地安装按需在 `plugins.json` 补 `permissions`（没声明=装了也用不了受限 API，fail-closed）。

### 市场契约（marketplace.json）

任何静态托管（GitHub raw / 对象存储 / 自建站）都能当市场：

```json
{
  "name": "my marketplace",
  "plugins": [
    {
      "name": "greeter",
      "version": "1.2.0",
      "description": "每日问候",
      "permissions": ["cron"],
      "file": "greeter.ts",
      "sha256": "<hex,可选但强烈建议>",
      "author": "you"
    }
  ]
}
```

- `file` 相对 marketplace.json 的 URL 解析；也可用绝对 `entry` URL。
- **sha256 建议带上**：不匹配=拒绝安装（fail-closed）；不带则安装时提示"未做完整性校验"。
- 信任模型：插件=受信代码（宿主进程内无沙箱）；市场解决**分发**，`permissions` 是授予清单（装载时硬闸执法）。装前用 `inspect` 看清楚。
- `requires_host` / `min_core_version` / `manifest_version` 声明随元数据透传（市场条目 → 安装登记 → 装载闸同名字段）；`transport` 是派生字段（⇔ `requires_host` 含 `long-connection`），只作展示/过滤，别手写。

样例：[docs/marketplace.example.json](https://github.com/cospi-agent/cospi/blob/main/docs/marketplace.example.json)。

官方插件市场：[cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)——一个 GitHub 仓库=一个市场，根 `marketplace.json` 即插件列表，**已内置为默认商店**：`cospi plugin install <name>` 直接装；`cospi plugin market <url>`（或面板「插件」页）切换商店、`--reset` 回内置；写插件/上架用它的 [`templates/plugin`](https://github.com/cospi-agent/marketplace/tree/main/templates/plugin) 起步。

## 8. pi 执行期扩展（不是插件，别混）

上面写的插件跑在 **daemon 进程内**，经 `PluginHost` 装载，拿得到 `api.*`。还有一类东西跑在 **pi 子进程内**：pi 自己的 extension，由 pi 的加载器编译执行，**不经过 PluginHost，也拿不到 `api.*`**。想在 worker 干活的那一层动手（例如把工具回包里的凭据先擦一遍再回推），只有这一条路可走。

清单在 `<stateDir>/pi-extensions.json`（数组，缺文件 = 一个都不装）：

```json
[
  { "name": "secret-scrub", "file": "pi-extensions/secret-scrub.ts", "enabled": true, "aliases": ["worker"] }
]
```

- `file` 相对 state 目录解析（与 `skills/` 同一落点，随 state 目录一起备份迁移），绝对路径原样用。
- `aliases` 缺省 = 所有 worker alias 都装；给了就只在这些 alias 上装。
- 名字不合法或源文件读不出来的条目**跳过而不是报错**：清单是人的声明不是事实，手滑一个笔误不该废掉一整票。
- 每票起步时把放行的扩展复制进 `<agentDir>/extensions/`，pi 自己扫这个目录并装载。**`settings.json` 里没有 `extensions` 白名单**——那个键只吃 `!`/`-`（排除）与 `+`（强制 inclusion）前缀，裸相对路径喂进去会 `Failed to load extension: Cannot find module`。往里加 `!name` 得到的是"静默关掉守卫"，不是"拦住"。

样例：[docs/pi-extensions.example.json](https://github.com/cospi-agent/cospi/blob/main/docs/pi-extensions.example.json)。注意与 **`plugins.json` 不是一回事**——那份住同一目录、形状是 `{module, permissions, …}`，装的是 daemon 进程内的插件；照着它写 `pi-extensions.json` 会静默不装载。

**诊断**：`cospi doctor` 会报 `pi-extensions` 状态行——总数、启用数与源文件缺失条目（`present=false`）逐条可见，坏条目只告警不炸体检；面板「资源」页同一真源展示来源/alias/`readOnlySafe`/`required`/存在状态。配了没生效会被看见，但写之前仍先想清楚要拦什么。

**插件也能自带 pi 扩展**（不必手改两份配置）：插件声明 `permissions` 含 `"pi_extension"`（不进默认组，必须显式写）后调 `api.piExtension({ name, file, aliases?, readOnlySafe?, required?, config? })` 即注册——落位名强制 `<插件名>__<扩展名>.ts` 命名空间，防跨插件覆盖。三处声明（手工清单 / 市场安装元数据 `pi_extensions` / 运行期注册）合并去重后走同一管线：

- **逐票授权**：每个扩展登记为资源 `pi_ext:<落位名>`，派单时按工单 person 过 `ResourceResolver` 的 `use` 闸（与技能/MCP 同一套 grant），未授权的**物理不物化**进 `.agentdir/extensions/`。
- **计划段收窄**：`dryrun ∈ {plan, awaiting}` 时只装显式 `readOnlySafe: true` 的扩展。
- **配置注入**：非敏感 `config` 落 `<agentDir>/cospi-ext-config.json`（0600），扩展经 `COSPI_PI_EXT_CONFIG` 读取；明文密钥直接拒写。
- **fail-closed**：`required: true` 的扩展缺文件/语法坏/预检不过 → 发 `assignment.pi_ext_failed` 并中止该票，绝不静默裸跑；非 required 失败记 `assignment.pi_ext_warning` 告警不阻塞。

扩展本体照着 pi 的 `ExtensionFactory` 写（`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"`）。

## 五词动词面与角色（issue #109）

插件能力的唯一命名是**七域**（`api.<域>`；五词链动词面 + env/model 两支撑面）：

| 域 | 面 | 内容 |
| --- | --- | --- |
| event | `api.event` | 发布/订阅事件、webhook 收变更（`on` / `publish`） |
| trigger | `api.trigger` | 入过滤队列（可调用，零迁移）+ `rule` 注册分流规则（三出口/双轨窗口同一判据源） |
| ticket | `api.ticket` | 票面读写 + `hold` 挂人工环节（转 waiting_human）/ `receipt` 卡片回执（人答回灌） |
| executor | `api.executor` | 处理器注册（agent 扫描规则 #110 收编于此） |
| report | `api.report` | 仅通知类推送（幂等出站效果 once 去重；`link` 深链回面板）；`api.report.format({ id, description, schema })` 注册自管输出 format（命名空间 `<插件>:<id>`，重复/坏 schema 装载期拒） |
| env | `api.env` | 凭据自治：读自己 scope + `invalidate` 标记失效（manifest env 节=声明即给） |
| model | `api.model` | 模型供给声明（`provide`；provides.model / ModelGW 接线面） |

**角色模板**（manifest `role`，声明=给面，不自动推断）：`channel`→event+report；`source`→event+ticket+report；`executor`→executor+ticket；`provider`→model；`tool`→event+trigger+ticket+executor+report（老词表全家，**无 model 域**）。

**越权 fail-closed**：域外调用一律拒，报错含角色与缺域（如 `越权:角色 "tool" 无 model 域(缺 api.model;fail-closed)`）。

**零迁移**：老清单（`permissions` 旧词、无 `role`）照旧有效——旧词经映射表得域（旧词唯一残留点=core `perms.ts` 的 `LEGACY_PERMISSION_MAP`），老成员（`api.submit`/`api.trigger(…)`/`api.channel` 等）签名不变；`api.trigger` 为可调用面，分流规则走 `api.trigger.rule(…)`。
