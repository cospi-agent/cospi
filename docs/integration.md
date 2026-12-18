# 接入测试指南

面向"我要接入跑一遍、发现问题反馈修复"的测试者。每个接入点四件事：**怎么接 → 怎么验 → 预期输出 → 出问题查哪**。先跑完 [快速上手](./quickstart) 再看本文。

反馈修复：问题直接开 GitHub issue（仓库 [cospi-agent/cospi](https://github.com/cospi-agent/cospi)），带三样东西最快定位——`cospi doctor` 输出、复现命令、`cospi show <ticket>` 的时间线（脱敏后）。

## 0. 测试前自检

```bash
cospi doctor
```

逐行确认：`schema auto-migrated ✓`、`gateway gw.json ✓`、`daemon` 状态符合预期。任何 ✗/缺 都是接入前要补的配置（见 [配置手册](./config)）。

## 1. 面板（默认渠道，零配置）

**接**：启用 webapp 插件（`plugins.json` 里 `webapp` 条目 `enabled: true`），`cospi start`，浏览器开 `http://127.0.0.1:3470`。

**验**：面板聊天框发"你好，帮我看看现在有什么工单"；再发一个真实任务"整理一下这个仓库的结构"。

**预期**：回复实时流式出现；任务出现在右侧工单列表（stage 从 queued→working→ready）；点开看 stage 耗时与 token 台账。

**排查**：聊天没反应 → 查 daemon 日志（`start` 的 stdout）有无 `ext webapp: loaded`；SSE 不推 → 浏览器 Network 看 `/v1/plugin/webapp/events` 是否挂着。

## 2. magpie / 任意 MCP 客户端

**MCP 首选 [magpie](https://github.com/earendil-works/magpie)**（Library→MCP 聚合配置、密钥走其本地存储）——cospi **不自建 MCP 商店**，只提供窄门工具面的 stdio 门面（`@cospi/mcp`，产物 `dist/main.js`；工具清单=DESIGN §4.2 登记表 stdio 行）。

**接（四步）**：

1. 安装 magpie 并打开 Library→MCP；
2. 粘贴 [docs/mcp.example.json](https://github.com/cospi-agent/cospi/blob/main/docs/mcp.example.json) 的 `mcpServers` 片段（生成工程内即 `config/mcp.json`；`args` 已指向 `node_modules/@cospi/mcp/dist/main.js`，需 `<pm> install` 装好 `@cospi/mcp`）；
3. env 填 `COSPI_TOKEN`（若开了鉴权；内容见 `daemon.secret`）+ `COSPI_MCP_USER=<你>`（归属记账与可见面；`COSPI_MCP_PERSON` 留空=只看 public）；
4. 保存并连接。

**外部 MCP server**（知识源等）同样从 magpie Library→MCP 接入，cospi 不代管它们的配置存储。

**验**：调 `wiki_search {"query":"架构"}`、`submit_task {"text":"..."}`、`task_status`、`usage_query`、`format_list`（其余工具见 DESIGN §4.2 登记表）。

**预期**：`wiki_search` 返回命中（带 `repo/path/source`）；`submit_task` 返回 `ticket_id`；`usage_query` 只见你自己的账（chat scope）。

**排查**：401 → token 没透传；工具名对不上 → 服务端是窄门（只出 DESIGN §4.2 登记表 stdio 行）；`wiki_search` 空 → 还没同步过 wiki（跑 `cospi wiki`（生成侧待插件））。

## 3. 知识源（飞书/Notion，MCP 复用）

**接**：`cospi plugin install knowledge-sync`（#63 起该插件在 marketplace 按需安装）后配置 source：`{"name":"feishu","command":"npx","args":["-y","<你的 MCP server>","--stdio"],"tool":"sync"}`（详见 [docs/extensions.example.json](https://github.com/cospi-agent/cospi/blob/main/docs/extensions.example.json)）。delta 契约：server 的 `sync` 工具返回 `{docs:[{id,title,body,updated_at,public|persons|readers}], deleted?, next_cursor?}`。

**验**：`cospi start` 后等一轮同步（或重启 daemon 立即追平），`cospi wiki "关键词" --source feishu`。

**预期**：命中带 `source: feishu`；`readers` 里映射到 person 的可见，未映射的 fail-closed 不可见（日志 `dropped=N` 记账）；二轮增量后删除的文档消失。

**排查**：`sync <name> failed` → server 进程起没起（`command` 路径）；文档不可见 → 查 identity 映射（`cospi identity list`）；游标不推进 → server 没回 `next_cursor`。

## 4. GitHub issue 双向同步

**接**：`cospi plugin install github-sync`（#63 起 marketplace 按需安装）后填 `token/bot_login/webhook_secret`；GitHub 仓库 Settings→Webhooks 指 `https://<你的 host>/v1/plugin/github-sync/webhook`，事件选 Issues。

**验**：开一个带 `cospi` label 的 issue → 面板应出现新工单（`origin=github:owner/repo#N`）；工单 stage 变化 → issue 出现 `cospi:stage:<stage>` 评论；关 issue → 未开工的票收口。

**预期**：同一 issue 重复事件只建一张票（归并）；bot 自己的评论不再触发（防回声闭环）；执行中的票不被外部关单（内部为准）。

**排查**：401 → webhook_secret/HMAC 不匹配；不派单 → label 名（默认 `cospi`）与 `dispatch_label` 一致？；评论重复 → `once_key` 幂等键在 effects 表里查。

## 4.5 本机 IDE / 外部 Agent 接入（ACP，#67）

把 cospi 暴露为本机 ACP（Agent Client Protocol）节点：IDE/Agent 直接以 `cospi acp` 拉起 stdio 子进程（例如 Zed/JetBrains 的自定义 Agent 配置）：

```json
{ "command": "cospi", "args": ["acp"] }
```

- 语义上是薄 channel：协议翻译后走本机 daemon `/v1/chat`（`channel=acp`），历史/权限/脱敏/计量全走既有治理面；
- 仅本机回环 daemon（`COSPI_URL` 非回环即拒启）；`COSPI_ACP_USER`/`COSPI_ACP_PERSON`/`COSPI_ACP_CHANNEL` 或 `--user/--person/--channel` 指定主体，未配 `person` 降权只看公开面；
- `session/cancel` 真实取消在途工作（中断上游调用 + 通知 daemon `/v1/chat/cancel`）；出口文本脱敏；`file://` 资源不读取；`hop_count` 超限回 `refusal`。

**验**：IDE 发起一次对话 → 回复以 `session/update`（`agent_message_chunk`）流回；中途停止 → prompt 回 `stopReason: "cancelled"`，daemon 侧日志出现会话取消（不只断连）；再对已关闭会话发消息 → 标准 JSON-RPC 错误。

**预期**：`cospi acp` 只做协议翻译（stdout 纯 JSON-RPC 单行、日志走 stderr）；派单照常进工单面（`channel=acp`，未配 `person` 只见公开面）；子进程退出不影响 daemon。

**排查**：启动即退 → `COSPI_URL` 是否本机回环地址；无回复 → daemon 是否在跑（`cospi doctor`）；取消没生效 → daemon `/v1/chat/cancel` 是否可达；看到明文密钥 → 提 issue（出口脱敏失效）。

## 5. 身份与隔离（多委托人）

**接**：`principals.json` 发令牌（每人一个）；渠道侧 identity 映射走 `cospi identity issue/bind`；OAuth 走 `oauth.json`（HS256 secret 或 RS256 PEM）。

**验**：用 A 的令牌查工单/审计/wiki → 只见 A 的；B 的私有 wiki 页对 A 是 403；群聊任务报告只发摘要（全文在面板）。

**预期**：未认领身份 = 降权可见（`oauth:<sub>` chat 级）；认领后票面 `person` 落名字。

**排查**：A 能看到 B 的 → `doctor` 确认 principals 生效 + 票面 `user/person` 归属；wiki 泄漏 → `cospi wiki --page` 走的正是 ACL 面，403 是对的。

## 6. 破坏性分级与审批（开发链）

**接**：`submit --destructive irreversible "迁移生产库"`（或 Router 的 `submit_task`）。

**验**：第一跑只出 dry-run 清单（PLAN-ONLY）→ 等人批（面板/`cospi triage reply`）→ 批准后第二跑才执行（prompt 附已批计划）；拒绝=收口；审批超时=按拒绝。

**预期**：`cospi show <ticket>` 能看到 `dryrun: plan→awaiting→approved/rejected`；review 任务用同一模型会被拒（必须换执行体）。

**排查**：清单没进人批 → 看 ticket 的 `dryrun` 列；`create_approval` 拒单 → `approval-templates.json` 模板/字段枚举。

## 7. 计量与对账

**验**：跑些任务后 `cospi usage`（五维聚合）；`cospi reconcile --settlement <网关导出> --rate <积分/CNY>`。

**预期**：台账按 user×channel×purpose×class×transport 分列；对账阈值内放行、超阈值 EXCEED+exit 1。

## 8. L3 回归（可选，看趋势）

```bash
COSPI_URL=http://127.0.0.1:3470 L3_MODEL=<模型名> node tools/l3-replay.mjs
```

**预期**：趋势表（通过率/未解析证据数/单例 token 成本）；快照自动脱敏落 `l3/out/`。

## 反馈模板（issue 用）

```markdown
### 环境
- `cospi doctor` 输出：
- 版本（git rev-parse --short HEAD）：

### 复现
1. 配置：（相关配置片段，删掉 key）
2. 命令/操作：
3. 预期 vs 实际：

### 附件
- `cospi show <ticket>` 时间线（可脱敏）
- daemon 日志相关段
```
