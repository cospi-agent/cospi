# 配置手册

三条口径先记住：

1. **配置住在 state 目录**（= 工程根，不是 `src/` 旁边）。
2. **只有两种生效时机**：*启动时读*（改完要 `service restart`）与 *每次请求现读*（改完即生效）。每个文件下面都标了是哪一种。
3. **坏了就报错，不静默回退**。绝大多数配置"缺文件 = 用出厂默认"，但"文件在但内容坏"一律**报错**——配错和没配是两件事，静默回退会把配置错误变成运行期谜案。

---

## 1. state 目录在哪

解析顺序（`packages/cli/src/manifest.ts` 的 `resolveStateDir`）：

```
COSPI_HOME（绝对路径覆写）
  → 从 cwd 往上找，最近一个含 cospi.json 的目录
    → 都没有才兜底 <cwd>/.cospi
```

所以 `cospi create` 建在哪，`cospi start` / `doctor` 就跑在哪。只有"在没有 `cospi.json` 的目录里裸跑"才会兜到 `.cospi/`。

运行树（`runtime/`）默认挂在 state 目录下面，要外置用 `COSPI_RUNTIME`。两棵树的分工见 [总体架构](/architecture)。

---

## 2. 配置文件一览

| 文件 | 位置 | 干什么 | 生效 | 缺了 / 坏了 |
| --- | --- | --- | --- | --- |
| `cospi.json` | 工程根 | 落点标记 + 节点身份（`node_id` / `role`） | 启动 | **缺 = 直接报错**，不回退兼容 |
| `cospi.db` | 工程根 | SQLite：工单、台账、域事件、wiki 索引、effects、身份 | — | 自动建 + 加法迁移 |
| `gw.json` | 工程根 | 模型网关：端口、监听地址、provider、tier | 启动 | 没有网关就没有模型出口 |
| `principals.json` | 工程根 | 具名票与日预算 | **每请求现读** | 可选；缺 = 只认 `daemon.secret` |
| `oauth.json` | 工程根 | 验**别人发来**的 token（资源服务器） | 启动 | 可选 |
| `oidc.json` | 工程根 | **去 IdP 换** token（依赖方） | 启动 | 可选 |
| `plugins.json` | 工程根 | 插件装载清单 | 启动 | 缺 / 空 = 一个插件都不装 |
| `pi-extensions.json` | 工程根 | pi 执行期扩展清单 | 每票 | 缺 = 一个都不装 |
| `otlp.json` | 工程根 | OTLP traces / metrics / logs 出库 | 启动 | 缺 = 不出库 |
| `triage.json` | 工程根 | 排障行为、watchdog 停顿阈值 | 每请求 | 可选 |
| `executors.json` | 工程根 | 外部执行体名册 | 每请求 | 缺 = 闸门关闭，走当场校验 |
| `approval-templates.json` | 工程根 | `create_approval` 的模板白名单 | 每调用 | 缺 = 一律拒单 |
| `mcp.json` | `config/` | **平台自己**要用的 MCP 资源 | 每请求 | 可选 |
| `stages.json` | `config/` | 工单阶段允许转移表 | 每转移 | 缺 = 出厂默认表 |
| `routes.json` | `config/` | 场景路由与预算 | 每请求 | 缺 = 全走 `default_alias` |
| `output.json` | `config/` | 输出 format 与渠道能力位 | 每请求 | 缺 = 通配 `report` |
| `chat.json` | `config/` | 对话回合是否落票、票级帽 | 每请求 | **缺 = 默认开** |
| `grants.json` | `config/` | 资源授权真源（skill / mcp / workflow / pi_ext） | 每请求 | 缺 = 默认 deny |
| `sync-map.json` | `config/` | 跨节点同步映射 | 每请求 | 可选 |
| `managed.json` | `config/` | 受管文件哈希基线（升级重放用） | 升级 | 主仓**没有**这个文件，只有生成的工程有 |

:::warning 别把 `config/mcp.json` 当 MCP 客户端片段
它登记的是 **cospi 平台自己要用的** MCP 资源。要把外部 MCP 客户端（magpie 等）接进来，抄 [docs/mcp.example.json](https://github.com/cospi-agent/cospi/tree/main/docs) 的 url 形片段，贴到客户端那边。
:::

---

## 3. 逐份细讲

### `gw.json` — 模型网关（必需）

```jsonc
{
  "port": 3470,                              // daemon 端口（面板同端口）
  "host": "127.0.0.1",                       // 监听地址；CLI 的 --host 同名覆盖，COSPI_HOST 兜底
  "public_url": "http://127.0.0.1:3470",      // 对外宣告地址，与 bind 分开
  "providers": {
    "openai": {                              // 一个 key 一个"归属"，台账按此分账
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "env:OPENAI_API_KEY",
      "models": [{ "id": "gpt-5-mini", "contextWindow": 128000, "maxTokens": 8192, "class": "l" }]
    }
  },
  "tiers": { "router": "gpt-5-mini", "aux": "gpt-5-mini" }
}
```

- **`host` 是安全边界**。非环回（`0.0.0.0` / `::` / 网卡 IP）= 对外暴露面，此时**必须已配票面**（`principals.json` 非空或 `COSPI_TOKEN`），否则**拒绝启动**并给出可行动报错。
- `public_url` ≠ bind。绑 `0.0.0.0` 不表示对外地址就是它；分享链接与面板页脚用 `public_url`。
- 优先级：`--host` flag > 配置 > `COSPI_HOST` env > 默认。
- 本地 Ollama / LM Studio 用 `"transport": "local"`，台账记 `cost = 0`。

### `principals.json` — 票面与预算（可选）

```jsonc
{
  "tk_<48hex>": { "user": "bob", "scope": "chat", "hard_cny": 0.5, "soft_cny": 0.3 }
}
```

- 一般由 `cospi token issue` 写入，也可手改；**每次请求现读**，改完即生效。
- `scope` 四档：`admin` / `panel` / `chat`（缺省）/ `worker`。
- `hard_cny` 日硬顶（达顶下一笔网关 429）；`soft_cny` 软线（越过发一条 `budget.soft` 域事件）。
- 场景预算优先于票面预算：`routes.json` 里配了同名场景的 `budget` 就以场景为准，没配才回退读这里的同名 principal。
- **`worker` 档在 HTTP 面整体不可达**，别指望拿 worker 票去调 `/v1/mcp`。

### `oauth.json` vs `oidc.json` — 两份，别合

| | `oauth.json` | `oidc.json` |
| --- | --- | --- |
| 干什么 | **验别人发来的 token**（资源服务器） | **去 IdP 换 token**（依赖方） |
| 关键字段 | `jwt.alg`（HS256 secret 或 RS256 公钥 PEM）、`issuer`、`audience` | `issuer`、`client_id`、`redirect_uri`、`claim_map`、`session_ttl_h` |
| 失败口径 | 验签失败**不回落**票面；未认人 = `oauth:<sub>` 降权 | Discovery 取不到 = 响亮报错，不静默退回静态配置 |

`oidc.json` 的两条要点：

- `claim_map` 是**白名单**。没列出的 claim 值一律不映射；要放开自动建人另开 `auto_create_person`（新建成员角色缺省 `user`）。
- 内网禁出网 ⇒ 必须手填 `static_metadata`，否则 Discovery 是出网调用。

### `plugins.json` — 插件装载清单

```jsonc
[
  {
    "module": "@cospi/webapp",              // 见下"引用 4 形"
    "name": "webapp",
    "enabled": true,
    "permissions": ["channel", "http"],     // 能力白名单，未声明即抛
    "requires": [],                         // 依赖插件名，拓扑装载
    "config": { "user": "webuser" },
    "only_on": "primary"                    // 可选：只在该角色节点装载
  }
]
```

- 内置（随包）只有 `webapp` 与 `console`；其余插件从 [marketplace](https://github.com/cospi-agent/marketplace) 用 `cospi plugin install <名>` 装。
- `module` 的 4 种写法与解析优先级见 [插件市场与分发面](/plugin-market)。
- `only_on` 是防多机脑裂的闸：角色不匹配**显式跳过并记日志**，不是静默装载。
- 装载失败只影响该插件，daemon 不崩。

### `config/stages.json` — 阶段转移表

```jsonc
{
  "version": 1,
  "transitions": {
    "working": ["queued", "waiting_exec", "waiting_human", "ready", "ended", "failed"],
    "ready": ["reopened"],
    "failed": ["reopened"]
  }
}
```

- **整表替换**出厂默认（改映射表不改代码）。同阶段自转移恒允许，不用列。
- 终态（`ready` / `failed` / `ended`）复活**必须走 `reopened` 过场**，不许原地抽回。
- 非法转移 → 拒绝执行并在 `domain_events` 留 `stage.transition_rejected`，不静默。

### `config/routes.json` — 场景路由与预算

```jsonc
{
  "version": 1,
  "scenes": {
    "ask":     { "members": ["ask-cheap", "worker"], "routing": "order", "class_cap": "s" },
    "coding":  { "members": ["coding-strong", "worker"], "routing": "order", "class_cap": "l" },
    "wuyiwei": { "members": ["worker"], "routing": "order", "budget": { "hard_cny": 20, "soft_cny": 10 } }
  },
  "override": { "explicit_alias": "bypass_scene" }
}
```

- **场景 = 路由与预算的唯一主体**。"人"只记在 `usage_ledger.user` 里做归因，不参与拦截——要按人限流就建一个同名个人场景，机制只有一套。
- `members` 是**有序候选链**，`routing: "order"` 按顺序逐跳降级，每跳留账；全链耗尽 fail-closed。
- `class_cap` 取 `s | m | l | xl`，档位高于帽的候选被过滤掉。
- 解析顺序：显式 `--scene` / `--model-alias` ＞ 个人场景（user 名命中）＞ purpose 场景 ＞ `default`。
- 以 `_` 开头的键视为注释，不参与解析。
- **校验 fail-closed**：缺 `version` 或 ≠1、缺 `scenes`、缺 `members`、链内成员重名、`routing` 非法、`class_cap` 非法、`budget` 负数、`override` 指向未定义场景 ⇒ 逐条点名报错。`soft_cny > hard_cny` 只告警不拦。

### `config/output.json` — 输出格式与回调

```jsonc
{
  "version": 1,
  "channels": {
    "*": { "format": "report" },
    "web:hook": { "format": "approval", "capabilities": { "stream": true, "callbacks": true } }
  }
}
```

- `capabilities.stream` 与 `capabilities.callbacks` **缺省 `false`**——没声明就是关，不是"默认支持"。
- 走流式要四个条件同时成立：`stream` 方法在位 ∧ `caps.stream === true` ∧ `caps.formats` 含该 format ∧ 平台 `capabilities` 含目标 scope。缺任一 ⇒ 整份 `send`。

### `config/chat.json` — 对话回合落票

```jsonc
{ "ticket": true, "maxCalls": 40, "maxTokens": 200000 }
```

- **缺文件 = 默认开**。`ticket: true` 时每个对话回合落一张 `kind:'chat'` 回合票（有票面 / 阶段 / 台账 / 审计）；`false` 是回滚护栏，代价 = 该回合无台账、无审计链。
- `maxCalls` / `maxTokens` 缺省**不设**。
- 非法 JSON 或 schema 不过 ⇒ `POST /v1/chat` 当场 400，不静默按默认跑。

### `executors.json` — 外部执行体名册

```jsonc
{
  "stale_after_s": 300,
  "executors": [
    { "id": "同事的 agent", "caps": ["fs.read", "exec"], "enabled": true, "max_parallel": 2, "owner": "alice" }
  ]
}
```

- 能力词表封闭：`fs.read / fs.write / exec / net / git / model.remote / model.local / human`。
- `owner` 不符 → `forbidden`；`last_seen` 超 `stale_after_s` → 健康降级。
- **名册不是白名单**：没有这个文件时闸门关闭，走当场校验（fail-closed），不是"谁都能领"。

---

## 4. 密钥不落盘：`env:` 引用

所有密钥字段（`gw.json` 的 `apiKey`、`plugins.json` 的 token / secret、`oauth.json` 的 secret）都能写成 `env:变量名`：

```jsonc
{ "key": "env:COSPI_KEY" }     // 变量缺失 = 加载即拒；配置文件里永不出现明文
```

```bash
cospi env set sls-shipper:SLS_AK <值> --expires 7d   # scope 形：插件只能读自己 <插件名>:<KEY>
cospi env set HTTP_PROXY http://proxy:8080            # shared：manifest 显式声明才可读的全局键
cospi env ls                                         # 按 scope 分组，secret 全打码
cospi env rm sls-shipper:SLS_AK
```

- **`--expires`** 支持 TTL（`30s/15m/2h/7d/1w`）或 ISO 绝对时间。**过期即失效**——读取视同缺失，required 变量过期 = 插件装载跳过 + 告警。
- **secret 永不回显明文**，残影也不给；但可设置 / 更新 / 轮换。面板、日志、归档出口统一过 `vault.redact`。
- 插件读自己 scope 的键走 `api.env.get/require`，**不进 `process.env`**；`env:VAR` 配置引用只解析全局形。
- 插件 manifest 的 `env` 节里 `desc` **必填**（声明即文档）；缺 desc = 声明不合规，装载跳过 + 告警。

---

## 5. 环境变量总表

| 变量 | 缺省 | 作用 |
| --- | --- | --- |
| `COSPI_HOME` | 见 §1 | 资产树根（state 目录） |
| `COSPI_RUNTIME` | `<COSPI_HOME>/runtime` | 运行树根，不进 git |
| `COSPI_URL` | 取 `gw.json` 的 `port` | CLI / TUI 指 daemon 的基址 |
| `COSPI_HOST` | `127.0.0.1` | 监听地址兜底（优先级低于配置与 `--host`） |
| `COSPI_TOKEN` | 未设 = 无鉴权 | 设了则全路由要 Bearer / cookie |
| `COSPI_MCP_TOKEN` | — | worker 票面，供回环 MCP 代理鉴权（`mcp.json` 里是 `${COSPI_MCP_TOKEN}` 占位，不落明文） |
| `COSPI_ATTR` | — | Supervisor 注入的任务归因（票面 JSON）；与 `COSPI_MCP_TOKEN` 任一在场 = 判定为 worker 环境 |
| `COSPI_SLOTS` | `4` | 并发 worker 槽，打满排队不丢单 |
| `COSPI_WORKER_TIMEOUT_S` | `900` | 单票执行超时 |
| `COSPI_MAX_HOPS` | `3` | 跨节点委派链上限，超限拒建单并记 `ticket.hop_limit_exceeded` |
| `COSPI_GC_DAYS` | `30` | 终态工单会话目录留存天数（`0` = 关） |
| `COSPI_MEM_FLOOR_MB` | `2048` | L1 VM 内存底线，低于此排队 |
| `COSPI_PLUGIN_START_TIMEOUT_MS` | `30000` | 插件装载超时 |
| `COSPI_TEMPLATES_TIMEOUT_MS` | `10000` | Starter Kit / 技能索引拉取超时 |
| `COSPI_SKILLS_URL` / `COSPI_MARKETPLACE_URL` / `COSPI_TEMPLATES_URL` | 官方 feed | 技能索引 / 插件市场 / 模板索引三面的**分发源**，逐面独立覆写 |
| `COSPI_REPO` / `COSPI_ROOT` | `../cospi` | 主仓 checkout 直读链的根，见 [开发流](/dev-workflow) |
| `COSPI_AUDIT_STRICT` | 未设 | `1` 时 `cospi audit` 缺席也算 pre-commit 失败 |
| `COSPI_NO_NPM` | 未设 | `1` 时跳过 npm 解析链，只走本地 |
| `COSPI_SANDBOX` / `COSPI_QS*` | — | L1 沙箱后端与镜像选择 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | 框架级 model 调用 span（AI SDK / Mastra 原生，与 `otlp.json` 无关） |

三个 `*_URL` 与 `COSPI_REPO` / `COSPI_ROOT` **语义分离**：前者答「分发物从哪个 feed 拉」，后者答「主仓 checkout 在哪」。
覆写 `*_URL` = 整段缺省换掉，不是「再多挂一个可选源」——缺省值若钉死官方域名，缺省回落仍会把请求送回
`raw.githubusercontent.com`，且静默无报错。`cospi doctor` 的「分发源」行答得出三面当前生效源。
