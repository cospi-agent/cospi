# 配置手册

全部配置住在 **state 目录**。解析顺序（真源 = `packages/cli/src/manifest.ts` 的 `resolveStateDir`）：`COSPI_HOME`（绝对路径覆写）→ **cwd 往上最近一个含 `cospi.json` 的目录**（`cospi create` 的落点标记）→ 都没有才兜底到 `<cwd>/.cospi`。⇒ `cospi create` 建在哪，`cospi start`/`doctor` 就跑在哪；只有"在没有 `cospi.json` 的目录里裸跑"才会落到 `.cospi/`。本文逐份讲字段；样例文件在 [docs/*.example.json](https://github.com/cospi-agent/cospi/tree/main/docs)。改配置的生效方式各不相同，逐条标注。

## 监听与对外地址(issue#81)

- `gw.json` `host`(默认 `127.0.0.1` 环回;CLI `--host` 同名覆盖;env `COSPI_HOST` 兜底——**优先级:flag > 配置 > env > 默认**)。
- `gw.json` `public_url`:**对外宣告地址**(面板分享/展示用)——与 bind 分开:绑 `0.0.0.0` 不等于对外地址是什么。
- **CLI 自调/探针同口径**:面板魔法链接、`cospi tui` 基址、restart 的端口释放探针都按同一份解析取址(`0.0.0.0`/`::` 落 `127.0.0.1`,绑具体网卡口则用该口)——绑非环回地址时环回侧没有监听者,写死 `127.0.0.1` 只会空转。
- **安全红线(fail-closed)**:host 非环回(`0.0.0.0`/`::`/网卡 IP)= 对外暴露面,启动必须已配 token 票面(`principals.json` 非空或 `COSPI_TOKEN`),否则**拒绝启动**并给出可行动报错(`cospi token issue`);启动日志显式告警暴露面。
- 推荐反代(nginx/caddy)做 TLS 终止后再暴露;acp 仍只走本机 stdio(DESIGN §4.2 红线不动)。

```json
{
  "port": 3470,
  "host": "127.0.0.1",
  "public_url": "http://127.0.0.1:3470"
}
```

## gw.json —— 模型网关（必需）

```jsonc
{
  "port": 3470,                        // daemon 端口（面板同端口）
  "providers": {
    "<名字>": {                        // 一个 key 一个"归属"，台账按此分账
      "baseUrl": "https://…/v1",       // OpenAI 兼容端点
      "apiKey": "sk-…",
      "models": [{ "id": "模型名", "contextWindow": 128000, "maxTokens": 8192 }]
    }
  },
  "tiers": { "router": "模型名", "aux": "小模型名" }   // tier 分层：router=对话主模型，aux=廉价判别
}
```

- 生效：启动时读（改后 `cospi stop && cospi start`）。
- 双档出口：个人档指 magpie 转发端点、企业档指公司网关——**只改 baseUrl，代码零分支**。

## principals.json —— 令牌与预算（可选）

```jsonc
{
  "<tk_…票面>": { "user": "bob", "scope": "chat", "hard_cny": 0.5, "soft_cny": 0.3 }
}
```

- 条目一般由 `cospi token issue --user <名> [--scope …] [--hard N --soft N]` 写入：票面 `tk_` + 48hex（24B 随机），**key 即访问令牌**，文件 0600，展示恒脱敏 `tk_...****后4位`（也可手工编辑）。
- `scope`：`admin`（管理员：全量读他人票/审计包/台账 + 审批与管理）/ `panel`（看板全量视图）/ `chat`（仅本人，foreign 审计包 403，默认）/ `worker`（执行体）。
- `hard_cny`/`soft_cny`：日预算硬顶（达顶下一笔网关 429）/ 软线（越过发一条 `budget.soft` 域事件）。
- 生效：**每次请求现读，改文件即生效**（不重启）。轮换/作废走 `cospi token rotate|revoke`（发新→作废旧、旧票即刻拒 fail-closed；daemon 在跑时同语义走 `/v1/admin/tokens`，admin 专属）；动作入 `domain_events`。
- 寻址口径（issue#261 一人多 key）：`rotate`/`revoke` 的 `--key <票面>` 只动那一把，`--user <名>` 动该人**全部**；两档必须显式二选一，位置参数已废。`POST /v1/admin/tokens` 用 `match:"key"|"user"` 表达同一件事，缺省 `key`。
- 免登录面的挂载条件（issue#262）：`POST /v1/auth/local` 只在**绑环回**时存在（绑 `0.0.0.0`/网卡 IP ⇒ 404，不是 403：不给探测者「这里有个免登录口」的信号），且要求 `principals.json` 是 **0600** 并名单里有那把会话票；换到的是 chat 档 + 绑 person 的会话票 ⇒ 免登录 ≠ 全量读。武装与关闭口径见 `docs/cli.md` §命令一览（`cospi panel local` 武装 / `cospi token revoke --user local` 关掉，撤销即关、不自动补铸）。
- 签发时校验（issue#263）：`user` 必须对得上 `person` 表里的成员档案（表为空 ⇒ 单人实例照发；`local` 别名除外）；档案角色不是 `admin` ⇒ 发不出 `admin` 档。校验只在签发时做，热路径不每请求回查 `person` 表。
- 元数据：`last_used_ts`（上次被鉴权命中的时间，节流回写，每票每 60 秒至多 1 次）与 `created_by`（谁签发的）与 `label`/`created_ts`/`expires_ts` 同层，`cospi token list` 与 `GET /v1/admin/tokens` 都回显（恒脱敏）。
- 与 legacy 共存：`daemon.secret` / `COSPI_TOKEN` / 兼容 token（CLI token scope=admin）照旧全量读。模板 `docs/principals.example.json`。

## oauth.json —— OAuth 资源服务器（可选）

```jsonc
{
  "jwt": { "alg": "HS256", "secret": "…" },         // 或 RS256: { alg:"RS256", "publicKeyPem":"…" }
  "issuer": "https://你的 IdP", "audience": "cospi",
  "auto_project_person": false                      // true=未认领身份自动建 person（默认 false：先认证后认人）
}
```

- 生效：启动时读。验签失败不回落票面；未认人=`oauth:<sub>` 降权。模板 `docs/oauth.example.json`。

## oidc.json —— OIDC 依赖方（可选）

```jsonc
{
  "issuer": "https://你的 IdP",                      // 读取处归一：去首尾空白 + 去尾斜杠
  "client_id": "cospi",
  "client_secret": "env:COSPI_OIDC_SECRET",          // 纯 PKCE 公共客户端可整段省略
  "redirect_uri": "http://127.0.0.1:3470/v1/oidc/callback",
  "scopes": ["openid", "profile", "email"],
  "identity_claims": ["sub", "email"],               // 去哪些 claim 里找白名单（缺省 sub + email）
  "claim_map": { "alice@corp.com": "alice" },        // 显式白名单：claim 值 → person id
  "auto_create_person": false,
  "discovery_ttl_s": 3600,
  "session_ttl_h": 72,                               // 登录换来的会话票时效；会话票不是永久凭据
  "static_metadata": { "issuer": "…", "token_endpoint": "…", "jwks_uri": "…" }   // 填了就不出网取 Discovery
}
```

- 与 `oauth.json` 的分工：那份是「**验别人发来的 token**」（资源服务器），这份是「**去 IdP 换 token**」（依赖方）。两件事的字段形状不同、失败模式不同，**不合并**——合并会让「哪些字段属于哪一侧」变成第二份真源。
- 生效：启动时读，`cospi doctor` 的 `oidc` 行回显归一后的 issuer。`env:` 引用的密钥缺失 = 加载即拒，不静默当成「没配 IdP」。
- 缺 `static_metadata` 时 Discovery 是出网调用；**取不到就响亮报错**，不静默退回静态配置（配错 IdP 与没配 IdP 是两件事）。内网禁出网 ⇒ 必须手填 `static_metadata`。
- `claim_map` 是**白名单**：没列出的 claim 值一律不映射，外部目录改人不会自动获得 cospi 侧身份。要放开自动建人另开 `auto_create_person`，新建成员角色缺省 `user`。
- 认人顺序：`claim_map` → `identity` 精确绑定（`oidc:<issuer>` + `sub`）→ 开关开着才自动建人。同一个 `sub` 换 issuer 就是另一个身份，不退化成「只按 `sub` 查」。
- 登录两面（`GET /v1/oidc/login`、`GET /v1/oidc/callback`）匿名可达，换到的 IdP token **不进 cookie**：出去的是 cospi 自签的会话票，`session_ttl_h` 到期要重新走一次 IdP。
- 模板 `docs/oidc.example.json`。

## plugins.json —— 插件装载清单

```jsonc
[
  {
    "module": "@cospi/webapp",            // @cospi/<name>=官方命名空间(解析到仓库 plugins/<name>.ts);也支持路径(相对 state 父级/绝对)
    "name": "webapp",
    "enabled": true,
    "permissions": ["channel", "http"],   // 能力白名单：submit/trigger/cron/channel/exec/http/effect/events/knowledge
    "requires": [],                       // 依赖插件名（拓扑装载，provides 注入 api.deps）
    "config": { "user": "webuser" }
  }
]
```

- 内置插件（随包）：`webapp`（面板渠道）、`console`（最小渠道样例）。#63 起 `archive`/`feishu`/`qqbot`/`github-sync`/`git-mr`/`knowledge-sync` 等迁至 marketplace，经 `cospi plugin install <名>` 按需安装后配置；#64 起算力 Runner 后端（原 `cfworker`）同样以 marketplace 插件落地（`cospi fn`/`cospi runner` 为中立入口）；`@cospi/magpie-plugin` 是装在 magpie 里的 agent 适配 + page 插件（不是 cospi daemon 插件），独立发包。
- 生效：启动时装载（`enabled=false` 即卸）；装载失败只影响该插件。完整样例 `docs/extensions.example.json`；**自己写插件见 [插件开发指南](./plugin-dev)**。

## L2 算力面：`cospi runner` / `cospi fn`（issue #64，可选）

- **平台中立**：主仓只维护 Runner **协议**与 `functions/` 资产契约，零厂商名；厂商后端（OpenCompute / Cloudflare / 内网 FaaS）一律作为 marketplace 插件落地（`cospi plugin install <名>` 后按需配置），`cospi runner` / `cospi fn` 是中立入口。
- **命令面**：`cospi runner health|list` 列已注册 Runner 的能力档与探活结果；`cospi fn list|run <名> [--args '<json>'] [--person x]|deploy <名> [--runner r]|invoke <名> [--args '<json>']|remove <名> [--runner r]` 走固化函数面。两面都只在 CLI 进程内装载**声明 `exec` 权限**的插件（`only:["exec"]`）；`plugins.json` 缺失或为空=直接报 `plugins.json 缺失或为空(Runner 由插件注册)`，不自建沙箱、不静默降级。
- **Runner 协议**（`ExecProvider`，core 侧同形名 `RunnerLike`）：`{name, capabilities?, health(), run(input), deploy?, invoke?, remove?}`；`capabilities` 缺省 `["ephemeral"]`。`ephemeral`=一次性轻量执行（`cospi fn run` / `cospi runner` 的一次性算力，在 Ticket 内消费，不进 Router 对话工具面）；**`deployed` 档**才需要 `deploy/invoke/remove`，承载 `cospi fn deploy/invoke/remove`（固化函数的部署 / 按名调用 / 下线）。
- **Runner 选取（fail-closed）**：`function.json` 的 `runner` 字段或 `--runner` 指名目标 Runner，未注册=报错并列出可选项；缺省取**第一个声明了所需能力档**的 Runner，一个都没有=报错。指名到了但没有 `invoke` 而要 `fn invoke`=显式报错，绝不静默换后端。
- **`functions/<name>/function.json`**（state 目录下，Git 为唯一真源）：`{name, version, entry, runtime, runner?, description?, inputSchema?, allowHosts?, timeoutMs, maxArtifactBytes, triggers?}`。`allowHosts` 缺省空=**零外呼**；`entry` 禁 `..` 与绝对路径；符号链接 / 敏感文件名 / 明文密钥 / 超 `maxArtifactBytes` 任一命中即记 `issues` → 禁部署禁调用，且**不登记为资源**（因而连授权都拿不到）。
- **授权与记账**：函数登记成 `fn:<name>` 资源，调用先过 `use` 闸（未授权=回 `fn:<name> 未授权(use 闸拒绝)`）；每次执行记 `usage_ledger`（`channel=runner`、`purpose=function`、`transport=runner`、`cost=0`）并发 `fn.executed`/`fn.failed`，`deploy` 另发 `fn.deployed`、`remove` 发 `fn.removed`。
- **脚手架消费面（写 Runner 插件时要的三样）**：`cospi create [dir] --template plain|personal|team|<spec>`（`team` kit 与其余两档同放 `packages/cli/templates/kits/`，是 `--template` 的取值，不是 `--kit` flag）；**非 TTY 即非交互**（脚本 / `CI=true` / 管道都算：`!stdin.isTTY || !stdout.isTTY`），此时不提问、按 flag 全参数确定性落盘，包管理器按 lockfile 探测且**不自动 install**（要装就显式 `--install`），`--remote` 在非交互下必须给完整 git URL。

## market.json —— 插件商店地址（可选）

```jsonc
{ "url": "https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json" }
```

- 缺省内置官方商店（[cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)）；本文件=切换结果（`cospi plugin market <url>` 或面板「插件」页写入）。
- `cospi plugin market --reset` 删本文件回内置；生效即改即用（装插件/拉商店目录时读）。

## approval-templates.json —— 审批模板（可选）

```jsonc
{
  "deploy": {
    "fields": {
      "env":    { "required": true, "enum": ["staging", "prod"] },
      "reason": { "required": true }
    }
  }
}
```

- `create_approval(template_id, fields)` 的宿主校验依据：未知模板/未知字段/枚举越界/缺必填一律拒（fail-closed）。
- 生效：**每次调用现读**（改文件即生效）。模板 `docs/approval-templates.example.json`。

## executors.json —— 外部执行体名册（可选）

```jsonc
{
  "stale_after_s": 300,
  "executors": [
    { "id": "同事的 agent", "caps": ["fs.read", "exec"], "enabled": true, "max_parallel": 2, "owner": "alice" }
  ]
}
```

- 能力词表封闭：`fs.read/fs.write/exec/net/git/model.remote/model.local/human`。
- 硬闸：`owner` 归属不符→`forbidden`；`stale_after_s` 超时→健康降级。模板 `docs/executors.example.json`。

## config/stages.json —— 工单阶段允许转移表（issue #104，可选）

```jsonc
{
  "transitions": {
    "open": ["queued", "ended", "failed"],
    "queued": ["working", "waiting_exec", "waiting_human", "ended", "failed"],
    "working": ["queued", "waiting_exec", "waiting_human", "ready", "ended", "failed"],
    "waiting_exec": ["queued", "working", "ended", "failed"],
    "waiting_human": ["queued", "working", "ended", "failed"],
    "ready": ["reopened"],
    "failed": ["reopened"],
    "ended": ["reopened"],
    "reopened": ["queued", "working", "waiting_exec", "waiting_human", "ended", "failed"]
  }
}
```

- **位置**：资产树 `config/stages.json`（资产版本层——与 skills/workflows 同树，可被资产版本钉住；`cospi create` 随包落盘）。
- **语义**：允许转移表**整表替换**出厂默认（改映射表不改代码）；同阶段自转移恒允许，不列。**终态（ready/failed/ended）复活必须走 `reopened` 过场**（`reopenTicket` 原子两跳），终态不许原地抽回。
- **非法转移**：拒绝执行并留痕 domain_events `stage.transition_rejected`（不静默）。
- **生效**：每次转移现读（改文件即生效）。文件缺失=出厂默认（上表同文）；文件在但坏（非法 JSON/形状不对）= **fail-closed 报错**，不静默回退。
- 模板：`packages/cli/templates/config/stages.json`（受管文件，升级不覆盖用户改写）。

## config/routes.json —— 场景路由组（issue #122，可选）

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

- **位置**：资产树 `config/routes.json`（资产版本层——与 skills/workflows 同树，可被资产版本钉住；`cospi create` 随包落盘）。
- **场景 = 路由与预算的唯一主体**（任意命名：purpose 名 / 个人名 = user 名 / 组名皆可）；人只记 `usage_ledger.user` 不参与拦截——要按人限就建同名个人场景，机制只有一套。
- **逐字段**：
  - `version`：只认 `1`（必填）。
  - `scenes`：场景表（必填；空表写 `{}`）；键=场景名，值=场景配置：
    - `members`（必填）：有序候选链（gw.json 的 alias 名，非空、链内不重名）——`routing: "order"` 按此顺序逐跳。
    - `routing`（必填）：只认 `"order"`（封闭词表留扩展）。
    - `class_cap`（可选）：`"s" | "m" | "l" | "xl"`（与 gw.json alias 的 `class` 同词表、同判定：单一真源 `@cospi/core` 的 `isModelClass`，modelgw `isAliasConfig` 同源复用）——候选 alias 档位高于此帽即被过滤（不可选）。
    - `budget`（可选）：`{ "hard_cny": 20, "soft_cny": 10 }` 场景日预算帽（元/本地日；`hard_cny` 必填非负，`soft_cny` 可选且应 ≤ `hard_cny`——高于 hard 只告警不报错；越过 hard=429、越过 soft=`budget.soft` 事件，执法见 #124）。
    - `override.explicit_alias`（可选）：`"bypass_scene"`=内置策略（显式 `--scene`/`--model-alias` 绕过选链、归属仍按解析顺序出，照吃场景帽）；也可填 `scenes` 里已定义的场景名（显式覆盖钉到该场景、吃它的帽）；**悬空引用**（指向未定义场景/未知策略）→ 报错（fail-closed）。
  - 以 `_` 开头的键视为注释（不参与解析；示例里的 `_说明`/`_字段说明` 可原样保留）。
- **解析顺序（四级）**：显式 `--scene`/`--model-alias` ＞ **个人场景**（user 名命中 `scenes`）＞ **purpose 场景**（purpose 同名命中）＞ `default`（`scenes.default`，没有则走 gw.json 的 `default_alias`，缺省 `worker`）。显式 `--model-alias` 绕组直选时仍归属解析出的场景（绕选链不绕帽）。
- **校验（fail-closed）**：非法 JSON / 缺 `version` 或 ≠1 / 缺 `scenes` / 缺 `members` 或为空 / **成员重名**（同一 `members` 链里 alias 重复）/ `routing` 非法 / `class_cap` 非法 / `budget` 负数 / 未知字段 / `override.explicit_alias` 悬空引用 → **报错并逐条指明场景**，不静默回退。缺失文件或 `{"version":1,"scenes":{}}` = 空表 = 现行为零破坏（一切走 `default_alias`）。
- **只告警不拦截**：`budget.soft_cny > budget.hard_cny`（软线永不触发）**只告警**——解析照常通过，告警经 `parseRoutes(text, warnings)` 收集；`sceneBudgetOf` 的 `warnings` 同口径（含兼容 principal 回退路径），不 throw、不静默（对比：`budget` 负数才 fail-closed）。
- **兼容回退**：场景 `budget` 未配 → 回退**同名 principal** 的 `hard_cny/soft_cny`（`principals.json` 的既有预算读作该用户个人场景的兼容预算，平滑迁移）；场景配了 `budget` → 场景优先。
- **与 format 正交**：`scene` 只决定路由与预算，**不参与选格式**（输出模板归 `format`/`spec`，见 #126 G4）。
- 模板：`packages/cli/templates/config/routes.json`（受管文件，升级不覆盖用户改写；含 `default`/`ask` 两个入门场景，成员只用内置 DEFAULTS 的 `worker`/`local`）；注释版示例：`docs/routes.example.json`。

## config/output.json —— 输出格式与 actionRef 回调（issue #127/#131，可选）

```jsonc
{
  "version": 1,
  "channels": {
    "*": { "format": "report" },
    "web:hook": { "format": "approval", "capabilities": { "stream": true, "callbacks": true } }
  }
}
```

- **位置**：state 目录下 `config/output.json`（缺文件 = 出厂默认 `{"version":1,"channels":{"*":{"format":"report"}}}`）；`"*"` 为通配缺省，精确渠道名覆盖。load 入口 fail-closed：非法 JSON/形状或引用未注册 format → 抛错，不静默回退。
- **键**：`channels.<渠道>.format`（须在 format 注册表内，缺省 `report`）；`capabilities.stream`（渠道是否消费流式帧，**缺省 `false`**——未声明即关，且须渠道 `stream` 方法在位）；`capabilities.formats`（支持的 format 列表，缺省/`["*"]`=不限）；`capabilities.callbacks`（渠道是否回传交互回调，**缺省 `false`**，见 #131）。
- **actionRef 缺省**（issue #131，引擎级缺省、非本文件键；由 `createActionRef` 的 `maxUses`/`ttlMs` 逐引用覆盖）：`max_uses` 缺省 `1`（单次按钮，点一次即自动失效）；`ttl` 缺省 `86400s`（24 小时，过期按钮不可再点；显式传 `null` 才不过期）。

## config/chat.json —— 对话回合落票（可选，issue #202/#203）

```jsonc
{ "ticket": true, "maxCalls": 40, "maxTokens": 200000 }
```

- **位置**：state 目录下 `config/chat.json`。**缺文件 = 默认开**；非法 JSON 或 schema 不通过 = `POST /v1/chat` 当场回 400（fail-closed，不静默按默认跑），与 `output.json` 同一口径。**每次请求现读** ⇒ 改完即生效，不用重启 daemon。
- `ticket`（缺省 `true`）：对话回合是否落 `kind:'chat'` 回合票。`true` = 回合走 `engine.execInline` 的 `router.runTurn`，有票面 / 阶段 / 台账 / 审计；`false` = 回滚护栏，回到无票直答（`router.chat`），代价 = 该回合无台账、无审计链。
- `maxCalls` / `maxTokens`（可选，缺省**不设**）：回合票的票级帽；执法点在 ModelGW 429（中途打断 = 回合碎，所以缺省不设）。
- 关联面：worker 侧的受控落票口 = `POST /v1/tickets`（worker 票面可达，与 `/mcp-proxy/<name>` 同在本仓的 worker 白名单里 ⇒ 名单真源见 DESIGN §4.2）。

## triage.json —— 主动性/排障行为（可选）

- Trigger 两级过滤（规则 ignore → 廉价模型 YES/NO → Router 复核）、watchdog 停顿阈值、反问预算等。
- `{"enabled": false}` 整体关闭。模板 `docs/triage.example.json`。

## mcp.example.json —— MCP 客户端接入片段

- 贴进 magpie Library→MCP 或任意 MCP 客户端的 `mcpServers`：只有 **url 形**——`{"type":"streamable-http","url":"http://127.0.0.1:3470/v1/mcp","headers":{"Authorization":"Bearer ${COSPI_TOKEN}"}}`（daemon HTTP `POST /v1/mcp` 是唯一工具面；#151 起只认这一种 url 形，`command`/`args` 子进程形已不作接入面）。
- 身份 = `Authorization` 里**你自己那张票**（`cospi token issue` 签发）：档位、日预算、ledger 归因都跟票走，**没有**自报归属的 env（那对 `COSPI_MCP_*` 自报归属 env 已随 #151 作废）。`COSPI_URL` 只是 TUI/脚本指 daemon 地址用的可选覆盖，与身份无关。

## otlp.json —— OTLP 出库（可选）

```jsonc
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",   // collector 根地址（自动 POST /v1/traces|metrics|logs）
  "service_name": "cospi",
  "interval_s": 60,
  "headers": {}                          // 鉴权（Grafana Cloud 等的 Basic/Bearer）
}
```

- 存在即启用（`enabled:false` 关）。三流：traces=终态工单全 trace（stage 段+assignment，确定性 id 重发幂等）、metrics=累计 sum+lead_time 直方图、logs=domain_events 增量；失败游标不前进下轮重试，导出永不拖垮 daemon。
- 模板 `docs/otlp.example.json`；框架级 model 调用 span 另设 `OTEL_EXPORTER_OTLP_ENDPOINT`（AI SDK/Mastra 原生）。

## 密钥不落盘：`env:` 引用

所有配置里的密钥字段（`gw.json` 的 `key`、`plugins.json` 的 token/secret、`oauth.json` 的 `secret`）支持写成 **`env:变量名`**——加载时解析为环境变量值，**变量缺失=加载即拒**（空密钥是静默故障，响亮失败才对）：

```jsonc
{ "key": "env:COSPI_KEY" }     // 启动前 export COSPI_KEY=sk-…，配置文件里永不出现明文
```

- 覆盖三面：网关配置、插件 config、OAuth secret（同一约定）。
- `cospi doctor` 会探测明文密钥并提示改为 `env:VAR`。
- 本地网关等无鉴权场景照旧可填任意串（如 `any-string`）。

## 插件 env 声明与 scope（issue #101，`cospi env`）

插件要什么环境变量写在 manifest `env` 节（`[{name, scope?, required?, desc, secret?}]`，`desc` 必填；无节=无要求，老插件天然兼容），装载闸/inspect/doctor/面板同一口径（详见[插件开发手册](./plugin-dev)）：

```bash
cospi env set sls-shipper:SLS_AK sk-… --expires 7d   # scope 形（private 收口：插件只能读自己 <插件名>:<KEY>）
cospi env set HTTP_PROXY http://proxy:8080           # shared=manifest 显式声明才可读的全局键
cospi env set OLD_KEY value                          # 旧全局形照读 + 迁移提示（建议迁 <插件名>:<KEY>）
cospi env ls                                         # 按 scope 分组；残影（secret 全打码）+ 必填/过期状态/缺项
cospi env rm sls-shipper:SLS_AK
```

- **`--expires`**：TTL（`30s/15m/2h/7d/1w`）或绝对时间（ISO）；**过期即失效**——读取视同缺失（required 过期=插件装载跳过+告警），到期前 24h 发域事件 `env.expiring`；设置入域事件 `env.set`（操作者+键名，不含值）。
- **secret 永不回显明文**（残影也不给，全打码），但可设置/更新/轮换；面板/日志/归档走 `vault.redact` 脱敏单一收口。
- 面板「环境变量」Tab 可看可设（清单/残影/作用域/必填/过期状态；按 scope 分组）。
- 旧 `env:VAR` 配置引用只解析全局形；scope 键不进 `process.env`，插件经 `api.env` 读自己 scope。**改后重启生效**。

## env 变量总表

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `COSPI_HOME` | 未设 = 向上找最近的 `cospi.json` 所在目录；都没有才兜底 `<cwd>/.cospi` | state 目录 |
| `COSPI_TOKEN` | 未设=无鉴权 | 设了全路由要 Bearer/cookie |
| `COSPI_GC_DAYS` | 30 | 终态工单会话目录回收（0=关） |
| `COSPI_SLOTS` | 4 | 并发 worker 槽 |
| `COSPI_MEM_FLOOR_MB` | 2048 | L1 VM 内存底线 |
| `COSPI_URL` | 取 `gw.json` `port` | 脚本/TUI 指 daemon 的基址（手填 MCP 客户端 `url` 时同源；身份仍走 `COSPI_TOKEN` 票面） |
| `L3_MODEL` / `L3_STRICT` | — | L3 真模型回归开关 |
