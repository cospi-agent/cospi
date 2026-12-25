# 总体架构图

> 本页与 `main` 代码对账于 2026-12-17（grep 实证，非"永久同步"声明）。实线 = 调用/数据主链，虚线 = 扩展注册或资产回流。所有组件均为已实现并有验收测试的模块（差距项见[能力与差距](/capabilities)）。
> 概念词汇以 [DESIGN.md 概念宪法](DESIGN.md) 为准：概念链 Event → Trigger → Ticket → Executor → Report(+ledger)，skill/MCP/hook/plugin/channel/workspace 皆修饰词；扩展只从 EventSource / Executor / Tool / Storage 四条缝接入。
> 多机同步与主从协同（节点角色防脑裂、防环 hop_count、受控 sync 插件面）见 [multi-node.md](multi-node.md)。

```mermaid
flowchart TB
  subgraph L1["① 访问面（渠道皆插件；事件面归内核）"]
    direction LR
    A1["面板 / webapp 渠道<br/>内置 · SSE 双向 · /panel"]
    A2["QQ 官方机器人<br/>插件 · 主动推送恰好一次"]
    A3["飞书插件"]
    A4["任意 webhook 渠道<br/>api.http 入站面自建"]
    A5["MCP 门面<br/>magpie 反向接入 · Bearer 透传"]
  end

  CH["标准渠道面<br/>inbound() / send() / 事件流"]

  subgraph L2["② 决策与执行内核"]
    direction TB
    R["Router（pi 常驻会话）<br/>会话折叠 · submit_task / wiki_search / ask_user"]
    E["Engine（SQLite 域表状态机）<br/>ticket / assignment / effect · slot 并发 · 崩溃恢复重放 · GC"]
    W["Worker 三档算力（按工单冷启动）<br/>L0 本机 worktree · L1 qemu VM · L2 厂商中立 Runner（后端 = marketplace 插件）"]
    R -->|submit| E
    E -->|dispatch| W
  end

  subgraph L3["③ 模型流量单点（省 token 与审计的根）"]
    GW["ModelGW —— OpenAI 兼容网关<br/>alias→provider · 具名票 · 硬预算 429 · purpose 标注"]
    LD["ledger 台账<br/>user × channel × purpose × class × transport"]
    GW --> LD
  end

  subgraph L4["④ Extension Host v2（插件即 primitives 拼装）"]
    EX["primitives：submit · trigger · cron · channel · http · exec · state · log<br/>权限显式声明 · 依赖拓扑加载"]
  end

  subgraph L5["⑤ 自动化资产层"]
    AS["托管仓库 → wiki 检索<br/>agent-git 会话归档 · repofs 虚拟分支"]
  end

  A1 & A2 & A3 & A4 --> CH
  A5 -.-> R
  CH --> R
  R --> GW
  W --> GW
  EX -.-> L1
  EX -.-> L2
  AS -->|wiki_search / 盘点| R
```

> 括号内的细节：Router 的会话折叠（最近 12 条逐字 + 确定性纪要，零模型成本）、wiki 盘点注入与 eval 集守决策形态；Engine 的 slot 并发（默认 4）+ BusyError 排队、幂等 effect、终态 GC 留产物；ModelGW 一闸盖住所有路由（`COSPI_TOKEN`），不经网关的调用 = 计量盲区；Extension Host 的周期隔离与依赖拓扑加载。

## 组件 ↔ 代码对照

| 图中组件 | 代码位置 | 验收 |
| --- | --- | --- |
| 标准渠道面 + webapp 渠道 | `packages/channel`、`plugins/webapp.ts` | `webapp-channel-test.mjs` |
| QQ / 飞书插件 | marketplace `plugins/qqbot.ts`、`plugins/feishu.ts`（#63 迁出，`cospi plugin install` 安装） | marketplace 仓 test 面 |
| Router（折叠/eval/盘点） | `packages/router` | `router-fold-test.mjs`、`router-eval-test.mjs` |
| Engine 状态机/恢复/GC | `packages/core`、`packages/kernel` | 核心环测试、`gc-mem-test.mjs` |
| L0/L1/L2 三档算力 | `packages/kernel`（qemu+9p）、functions/ + Runner 协议（#64 平台中立，后端插件在 marketplace） | `runner-fn-test.mjs`（在 CI 清单内）、L1 压测（不在 CI 清单；DESIGN 只到 §13，§25 是假锚点） |
| ModelGW + ledger | `packages/modelgw` | `auth-test.mjs` + 核心环断言 |
| Extension Host v2 | `packages/plugin` | `plugin-v2-test.mjs`（含权限闸/依赖环/异步 exec） |
| agent-git 归档 | marketplace `plugins/archive.ts`（#63 迁出） | marketplace 仓 test 面 |
| repofs 虚拟分支 | `packages/repofs` | `repofs-test.mjs` |
| MCP 工具面（HTTP 单面，#151） | daemon `/v1/mcp`（`packages/cli/src/routes.ts`） | `mcp-smoke-test.mjs`、`mcp-auth-test.mjs` |
| AG-UI 信封（agent→人 流式信封 ⊥ A2A ⊥ MCP；#231/#235） | `packages/agui`（AG-UI 词表 ⊥ 内部文档形态 + 三面向映射 + 测试替身；零运行时依赖，在 publish 拓扑（`PUBLISH_ORDER` 内，0 依赖边）） | `agui-envelope-test.mjs` |
| 四层契约接口族（版本/部署/同步/会话） | `packages/core/src/stores.ts`（`AssetVersionManifest`/`VersionStore`/`DeployStore`/`SessionStore`）、`localstores.ts`（`DirVersionStore`/`GitObjectProvider`）、`deploy.ts`（`Deployer`）、`host.ts`（`EngineHost`/`AssetGate`） | `four-layer-test.mjs` |
| token 体系（签发/轮换/作废/admin 分权） | `packages/cli/src/tokens.ts`（`principals.json` 票面 `tk_*`） | `token-test.mjs`、`playbook-test.mjs` |
| 面板审批 Tab + 审计包入口 | `packages/webview/src`（`state.ts` approvals、`index.ts` `/panel/audit` json/jsonl 导出） | `audit-test.mjs`、`playbook-test.mjs` |
| 面板 | `packages/webview` | 浏览器实测（任务/用量/wiki/SSE/token 弹层） |

鉴权：`COSPI_TOKEN` 覆盖图中除 health 与零数据面板 HTML 外的一切；治理：GC 回收、L1 内存底线排队、slot 上限。
