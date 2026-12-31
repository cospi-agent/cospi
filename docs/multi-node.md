# 多机同步与主从协同

两类真实场景把单机 cospi 推向多机形态：

1. **Personal 个人多机**：一台常驻主节点（`primary`）+ 一台便携机（`satellite`）偶尔带出门离线用，回家连网后把离线期间新产生的对话、工单、提炼出的 skill 与笔记合回主节点；两台同时在线时**不重复跑 cron、不重复收发 IM 消息**。
2. **Team 团队主从**：中心主 Agent 分发公共工具 / skill / MCP 清单与团队知识，按能力标签把任务下发给子实例；子实例遇阻、需审批或要查跨团队知识时反向联系主 Agent。

90% 的同步与主从协同逻辑**不在主仓**：`cospi-agent/marketplace` 的 `node-sync`（声明面同步与公共工具分发）与 `agent-mesh`（节点注册、SSE 下行指令流、任务委派、反向沟通）承载。主仓只落本文档 + 3 个极小通用原语，插件无需绕过内核直接读写 SQLite 内部表。

---

## 三条设计原则

1. **数据同步与任务协同解耦**：数据面（对话 / 工单 / 知识事实）走增量导出 + 幂等导入；任务面（委派 / 审批 / 反查）走信封协议。两者各自失败不互相拖垮。
2. **永不同步 SQLite 数据库文件**。`cospi.db`（及其 `-wal` / `-shm`）**不是同步单元**：
   - 声明面（skills / hooks / workflows / config）走**版本对象传输**（`AssetVersionManifest` + blob，digest 校验，不传整仓）；
   - 事实面走**按节点分片的只追加 JSONL**（或 `api.sync.importRecords` 导入的 `sync_record` 行）；
   - 凭据（`.env` / `env_kv` / `daemon.secret`）严格本地隔离，**任何导出面都要过 `vault.redact`**。
3. **NAT 友好异步信封协议**：子节点主动出站长连（无公网入站）；任务委派走持久化 `api.effect` 而非同步 RPC；每封信带 `hop_count` / `origin_node`，防死循环与二次验权。

:::warning 红线（非目标）
永不直接同步 `cospi.db` 或 `.env` / `env_kv` / `daemon.secret` / `workers/`。`packages/core` 不实现任何具体 Git 远端拉推逻辑与主从网络协议——那些归插件。
:::

---

## 主仓开放的 3 个通用原语

### 1. 节点身份与角色（防多机脑裂）

- `cospi.json` 持久化 `node_id`（首次启动生成稳定短 ID，此后不变）与 `role`（`"primary" | "satellite"`，**缺省 `"primary"`**；便携节点手改）。
- 读取面同源：`RuntimeContext.node`（`resolveRuntime(home, env, node)`）与 `PluginApi.node`（只读，**无需声明权限**）。
- `plugins.json` 条目可选 `only_on: "primary" | "satellite"`：`PluginHost` 装载时角色不匹配 ⇒ **显式跳过并记日志**。

```jsonc
// cospi.json（便携节点手改 role；node_id 首启自动生成）
{ "role": "satellite", "node_id": "3f2a91c0" }
```

```jsonc
// plugins.json：定时归档与 IM 渠道只在主节点跑
[
  // 下面三个 module 名是**示意**：主仓 plugins/ 只内置 console.ts / webapp.ts，其余一律去 marketplace 装
  { "module": "@cospi/archive",   "name": "archive",   "enabled": true, "permissions": ["cron"],   "only_on": "primary" },
  { "module": "@cospi/feishu",    "name": "feishu",    "enabled": true, "permissions": ["channel"], "only_on": "primary" },
  { "module": "@cospi/node-sync", "name": "node-sync", "enabled": true, "permissions": ["sync", "submit", "cron"] }
]
```

`only_on` 从根上阻止便携从节点重复跑定时任务或抢占外部 IM 渠道。**跳过 ≠ 失败**，依赖方看到的是"无服务"。

### 2. 跨节点防环元信息（防循环委派）

`api.submit` 与工单信封支持 `hop_count?: number` 与 `origin_node?: string`。

- 引擎层内置最大跳数上限 `COSPI_MAX_HOPS`（**缺省 3**）：超限 ⇒ **fail-closed 拒绝建单** + 记审计事件 `ticket.hop_limit_exceeded`。
- 委派链 A→B→A→… **在建单口就断**，不靠下游自觉。
- 转发 / 委派方负责 `hop_count + 1`；原始 `origin_node` 不改写（链上第一跳来源可追）。

```bash
COSPI_MAX_HOPS=3 cospi start     # 委派链上限；超限建单被拒并落 ticket.hop_limit_exceeded
```

### 3. 受权限闸保护的同步插件面

`sync` 是封闭权限词表里的一项，**不进缺省组**，必须显式声明；未声明调用即抛 `permission "sync" not declared`。

`PluginApi.sync` 只给两个最小能力（数据原语收口在 `core` 的 `SyncStore`）：

| 方法 | 语义 |
| --- | --- |
| `exportDelta(cursor)` | 按游标（各实体表 rowid 高水位）增量导出**脱敏后**的工单、消息、Router 对话历史（`router_message`，`entity_id = <session_id>:<seq>`）与台账摘要——离线期间 `cospi chat` 的对话随增量回归。出口脱敏单一收口 `vault.redact`：已知凭据（含派生形式）与特征密钥**绝不流出** |
| `importRecords(records)` | 按 `(origin_node, entity_type, entity_id, seq)` **幂等**导入远端只读事实 / 知识摘要到独立 `sync_record` 表。入口对 payload 再过一次 `vault.redact` 兜底（旧节点 / 外部源塞入的未脱敏文本也不落明文）；重放计重复不重写；**永不覆盖本地主状态机**（工单 / 消息 / 事件 / 台账只出不进） |

---

## 同步语义（分账、防双写、版本对象）

**received ≠ deployed。** `sync_record` 只记「已收到」；「已部署」由独立的 `sync_deploy` 表分账（`SyncStore.markDeployed`，行带 `generation`）。两表**只增不改**——对账要拿两本对，别把「收到」当「生效」。

**执行代次防双写。** 会话写入携带 **generation（执行代次号）**：

```ts
const gen = store.open(sessionKey);          // 开新代次，返回代号
store.append(sessionKey, gen, messages);      // 写入带代次，过期即拒（抛「执行代次过期」）
store.checkpoint(sessionKey, gen, ...);
store.restore(sessionKey, gen);               // 恢复检查点续跑，不重发副作用
```

`open` / `append` / `checkpoint` / `restore` 同一口径；单机 assignment 租约语义不变。

**声明面同步 = 版本对象传输。** 分发 skills / hooks / workflows / config **不传整仓**——传 `AssetVersionManifest`（条目清单 path→blob digest + 差异摘要）+ blob（sha256 内容寻址），接收方 `fetch → verify（digest 校验）→ materialize`。版本对象可以存进 Git 对象库（`GitObjectProvider` 按摘要取），但**同步单元是版本对象，不是仓库**。

---

## 插件分工（在 marketplace）

| 插件 | 职责 | 用到的原语 |
| --- | --- | --- |
| `node-sync` | 多机声明面同步（版本对象传输，不传整仓）、公共工具 / skill / MCP 清单分发、离线事实合回 | `api.node`、`api.sync.*`、版本对象面（插件自带） |
| `agent-mesh` | 主从节点注册、SSE 下行指令流、任务委派、反向沟通（遇阻 / 审批 / 跨团队知识） | `api.node`、`api.submit(hop_count/origin_node)`、`api.effect`、`api.sync.*` |

---

## 验收

`tools/multi-node-primitives-test.mjs`（`only_on` 门 / hop 防环 / `sync` 权限闸 / 导出脱敏与幂等导入）、`tools/four-layer-test.mjs`（`sync_deploy` received≠deployed 分账 / 执行代次防双写 / 会话恢复）、`tools/multi-node-fault-drills-test.mjs`（杀进程 SIGKILL / 断网重放 / 主节点切换三场演练与可读事故报告，明确区分 HTTP 拉取面 410 与会话层 `SqliteSessionStore.assertGeneration` 抛错 + `sessionHot` 冷却）。
