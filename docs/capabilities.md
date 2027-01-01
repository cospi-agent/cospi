# 能力清单与数字员工差距

> 判定标准：**已实现 = 有代码 + 有自动验收（CI 常跑）或活体实测**。设计文档写了但代码零命中的，一律进差距表——不给"设计齐了"面子。
>
> **事实真源（自动生成）**：发布包拓扑序、插件 manifest 字段与能力词表、CLI 命令注册表、Engine 状态转移表、Drizzle 数据表、MCP 单面工具、控制面板页签与 CI 测试台架全清单均由 `tools/gen-capabilities.mjs` 自动抽取至 [docs/capabilities.generated.md](./capabilities.generated.md)（如 `docs/capabilities.generated.md#cli-commands`、`docs/capabilities.generated.md#panel-tabs`），正文不再手抄派生数字。

## A. 已实现能力（全量）

### 任务主体

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 提交→决策→派单→执行→回报 主环 | Router（pi 常驻会话）承接自然语言，Engine sqlite 状态机管理工单 | `stage-machine-test.mjs`、`playbook-test.mjs`、`docs/capabilities.generated.md#stage-transitions` |
| 崩溃恢复恰好一次 | 进程重启重放在飞工单，effect 幂等，日志 `recovered N` | `outbox-test.mjs`、`four-layer-test.mjs` |
| 并发与排队 | slot 上限（默认 4），打满 BusyError 排队不丢单；长任务超时 | `gc-mem-test.mjs`、`stage-machine-test.mjs` |
| stage 级耗时 | 每工单分阶段耗时 + token/成本小票 | `audit-test.mjs`、`observability-test.mjs` |
| 算力档位 | L0 worktree / L1 qemu VM（pi-in-VM、9p 产物、Alpine 真内核、按工单冷启动 14s 全 ready）/ L2 **厂商中立的 Runner 协议 + 固化函数**（后端 = marketplace 插件；原 CF Worker / Code Mode 后端已在 `1beae4d` 随 `cfworker` + `cf/runner/` 一起删除，不再是内核能力） | `runner-fn-test.mjs`（#64 起 Runner 协议 + `fn:<name>` 资源闸；旧 `cf-runner-test.mjs` 已在 `1beae4d` 随 cfworker 一起删除 = 0 命中，不可照抄；同段的「DESIGN §25」也是假锚点，DESIGN 只到 §13） |

### 执行体接入

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 拉取面协议 | 中心永不主动连执行体：poll→claim→heartbeat→report 四端点；claim 单行 CAS 唯一成功者，心跳续租，410=弃做 | `exec-test.mjs` + `exec-live-test.mjs`（HTTP 活体） |
| 能力硬闸 | 任务声明 caps（未声明=最小集 `model.local`）⊆ 执行体 caps；不足 poll 看不到、claim 409，双 fail-closed | 同上 |
| 租约治理 | TTL + watchdog 回收：过期→requeued/`attempt++`、派遣记 `lease expired`、3 次弃单；迟到 report 409 + `exec.late_report` 留痕（旧结果不得覆盖新派发） | `exec-test.mjs` + `exec-live-test.mjs` |
| 两本账 | `basis=settled`（网关实测）/`reported_external`（外部自报，归因照票面）分列；unreported 缺列不并 0；`show`/`usage`/面板/审计全部按 basis 呈现 | `exec-live-test.mjs` + `audit-test.mjs` |
| 外跑活体演示 | 零依赖演示执行体：`tools/external-agent-demo.mjs`（`--cmd` 在外部机器真跑命令，缺省模拟计算；可选迟到回写自检） | `exec-live-test.mjs`（临时 COSPI_HOME + 随机端口，CI 常跑） |
| ExecRegistry 名册 | `executors.json` 热读：名册存在且无人覆盖声明能力→提交即 `waiting_exec`+`exec.unavailable`；能力够的 poll 解锁（`exec.resumed`）；`busy`（max_parallel 满）/`disabled` claim 409；poll/claim 记 `exec_health`。名册非白名单：无文件=闸门关闭走当场校验（fail-closed） | `exec-test.mjs` §7、`executors.example.json` |
| 名册硬闸 | `stale_after_s`：last_seen 超窗=不可用（不算覆盖、claim 拒 `stale`）；`owner` 归属闸：只接 person 相符的票（不符 `forbidden`、poll 不展示、不计入覆盖判定）；票无主对 owner 限定执行体不放行 | `exec-test.mjs` §8 |
| human 执行体 | `submit --exec human`：提交即 `waiting_human`（不建派遣不启 worker），自由文本回执即交付→`ended`+report；空回执拒、收口后再回执拒；**超时不代答**——`failed` 升级人处置（与候选反问的 assumed 默认相反，人做完没有"默认做完"） | `exec-test.mjs` §9 + 活体 |

### 自我进化

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 不可自改清单硬拦 | `DENY_PATHS` 文件级精确边界（engine/db/selfdev/principal、modelgw auth/oauth、archive、workflows、守卫测试）；候选 patch 命中即拒 fail-closed，改动留工作区等人处置 | `selfdev-test.mjs`（九路径全负向） |
| 重放对照 | `replayCompare` 纯函数：完成不回退底线 ∧（质量升 ∨ 成本降≥5%）∧ 成本≤1.5×；`replayStats` 报 better 率+**误判率**（防只挑好样本） | 同上 L1 |
| 候选时机 | `selfdevTick(kind, n)`：同类第 n 次才提名（不打扰），命中发 `selfdev.candidate` 走 trigger 全链 | 同上 L2 |
| 回滚与审批 | 每候选=隔离分支 `cospi/selfdev/<id>` 上**单条可 revert commit**（禁批量）；回归→人工合并→`revert` 精确回滚；diff+回放对照+成本差一次人批 | 同上专项（真 git 全链） |
| 膨胀治理 | `decaySkills`（TTL 不命中归档）+`capSkills`（上限留高命中） | 同上 L1 |

> 裁定（08 单）：三层次不混——事实→archive、流程→skill、禁忌→Policy 断言（文本无执行力，必须硬拦+测试钉死）；自修改走最保守档（VM+人工合并）——"这是它自己"更严因为递归污染基座。真实历史 L3 重放统计挂账。


### 资产系统

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| S3 形资产面 | put/get/head/list/delete，key=逻辑路径（穿越/绝对/反斜杠一律拒）；本地文件默认后端，S3 后端同接口可换 | `assets-test.mjs` |
| 生命周期 | expires_ts 过期即删 → 活跃超 30 天进冷存（仍可 get）→ 归档超 90 天删；boot + 每日 sweep | `assets-test.mjs` |
| 产出捕获 | `cospi assets put <key> <file>` 捕获 AI 临时产出/网页归档，meta 记票归属与类型 | `assets-test.mjs`、`asset-capture-test.mjs` |
### 外部数据源

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 同一索引两维 | 外部源落 `wiki_meta.source` + `wiki_acl`；磁盘清扫只清文件行（外部行免疫）；hit/tree/page 带 source 标注；`page()` 无文件走 wiki_doc 回退 | `knowledge-test.mjs` §A |
| MCP 复用硬规则 | 优先复用现成 MCP server（marketplace 侧 `plugins/knowledge-sync.ts` 内置 stdio JSON-RPC client；主仓 `plugins/` 只有 console/webapp，这份插件在主仓只以测试夹具 `tools/fixtures/knowledge-sync.ts` 存在）；delta 契约 `{docs,deleted?,next_cursor?}`；没有 server 才写 adapter | 同上 §B（假 MCP server 全链） |
| ACL 映射归中心 | readers `{provider,external_id}` 经 identity 映射 person，未映射 **fail-closed 丢弃计 dropped**；显式声明解析空=仅 admin（坏映射不得变 public） | 同上（负向） |
| 增量同步 | `sync_cursor` 按源持久；删除=delta 报 deleted（ACL 连带清）；权限变更=源重发即重写 acl | 同上（二轮增量） |

### 开发助手

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 破坏性四档 | 票面 `destructive`：readonly/artifact 无审批；reversible 走 `create_approval`；irreversible 走 dry-run+人批 | `devassist-test.mjs` |
| dry-run 两阶段 | plan 态 worker 只准出清单（报告即清单）→waiting_human 审批（固定两候选）；批准=建执行派遣（prompt 附已批计划）；拒绝=ended；**审批超时 fail-closed 按拒绝**（不可逆不许超时自动批） | 同上（三路径含负向） |
| review 换执行体 | `submit({reviewOf})` 同 alias 即拒（写的人不能审自己的活，引擎层不可绕过）；`review_of` 落票面 | 同上（三情形） |
| create_approval 窄接口 | Router 工具+宿主模板注册表（枚举/必填/未知字段/未知模板 fail-closed）；入 effects 由公司集成插件消费 | 同上（五拒绝一成功） |

> 裁定（07 单 Q3/Q6）：不建符号索引（ripgrep+结构约定，触发条件=单查询 p95>500ms 再议）；上线效果跟踪归 trigger/watchdog 观察源。日志/DB 窄接口=模板注册表+redactPii 边界脱敏，模板工具随场景链补。

### 排障链 L3 重放基线

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 案例集 + 台架 | `l3/cases/` 5 例（收口/预算硬顶/反问回执/超时 assumed/证据铁律），`tools/l3-replay.mjs` 重放：decideNext 四停止条件、证据行号真实可解析（假行号判负）、降级落 pending、ticketOverBudget 台账执法 | `l3-replay.mjs`（5 案例全绿） |
| 真模型模式 | `COSPI_URL`+`L3_MODEL` 开：真网关出报告跑同一组断言，趋势表（通过率/未解析/token 成本/耗时）；默认不阻塞，`L3_STRICT=1` 判负 | 同上（env 开关） |
| 快照脱敏 | `redactPii`：key/Bearer/口令/邮箱/IP/家目录/手机号 → `[REDACTED:*]`，命中可审计；canary 负向用例钉死 | 同上 §canary |

> 挂账：真实历史故障案例待用户提供后替换合成案例（L3 目标 20–30 条）；反问贴切度归 L4 人验。

### 外部对接

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| magpie 插件 | magpie agent 适配（Agents 页管理 cospi，写入 `~/.cospi/magpie.json`，ModelGW 优先于 `gw.json` 覆盖 `worker` alias，断开回退；Usage 按 `magpie-cospi`）+ page 加载 cospi 面板（`panel_url` 可配） | `magpie-plugin-test.mjs` |
| issue 双向同步 | 带标 issue→建票打 `origin=github:owner/repo#N`（同 origin=归并不重复建票）；bot 自发事件吞（防回声闭环）；HMAC 验签；外部 close 只落未落地票（执行中内部为准，assignment+launch_worker 一并作废） | `sync-test.mjs` §B（活体 webhook） |
| 幂等回写 | `stage.changed`→effects 队列 `once_key` 全表唯一（同一逻辑回写至多一行）；评论带 `cospi:stage:` 锚点；失败退避重试**复用原行**——重试不重复生效 | `sync-test.mjs` §B（500→重试→评论恰一条） |
| 日对账 | `reconcile --settlement <file> --rate <pts/CNY>`：ledger=事实层 vs 网关结算层，逐 user diff；阈值内放行、超阈值 EXCEED+exit1（不静默改账） | `sync-test.mjs` §C |
| PluginApi 受控插件 | `effect/onEffect`（"effect"）、`onEvent`（"events"）、`findTicket/getTicket/closeTicket`+`submit.origin/public`（"submit"）——§4.2 tool 登记表扩五件（§32 是设计单编号，DESIGN 只到 §13 ⇒ 别再照抄） | `plugin-api-test.mjs`、`plugin-v2-test.mjs`、`docs/capabilities.generated.md#plugin-manifest` |

> 边界：入站只吃 issues 事件（PR 事件按需加）；接公司网关的 prompt 前缀缓存对照是上线前运维动作（cache_read 命中率对照），不进代码；对账对象=公司网关非 magpie（裁定不变）。

### 隔离面

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| wiki ACL 检索期过滤 | `wiki_acl` 旁表：无行=public（存量零变化）；"public"/person ids JSON 两态，坏值 fail-closed；search/tree/page 三入口同一宿主谓词；hit 带 `source` 标注 | `acl-test.mjs` §1（bob 查不到 alice 私有页） |
| 输出侧隔离 | `ticket.visibility` 默认 owner；群票（`resolveTarget.kind=group`）非 public 只发一句状态摘要，全文留面板；`submit --public` 显式放开 | 同上 §2（群摘要不含报告体） |
| principal 收窄 | 非 admin/legacy：panel state 票/事件/用量/水位/trigger 六项限本人，audit 他人票 403，events 流要求 panel scope，`/v1/admin/ticket` 他人=404（不证实存在性），wiki page 403 | 同上 §3/§4（活体 8 条负向） |
| ACL 管理 | `wiki --acl <repo>/<path> <persons\|public>`；页删除时 ACL 行连带清理（不留僵尸） | CLI + `acl-test.mjs` |

> 隔离边界：group→发起人 DM 的全文投递未做（需 person→IM 目标登记，identity.note 是原料）；L3 回归集快照脱敏随 L3 基线落地；archive 为宿主本地面无 HTTP 出口。跨源 ACL 求交在外部源接入时（05 单）按同一 `wiki_acl` 表兑现。

### 身份基座

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| identity↔person | 多对一身份表（`feishu:ou_x`/`github:uid`/`oauth:sub`/`qq:openid`/`webapp:session` → 同一委托人）；解析 fail-closed（未映射/已解绑=null）；解绑置 `revoked_ts` 不删行 | `identity-test.mjs` L2 |
| 认领流程 | 未知身份入 pending → admin 发一次性码（10 分钟、重发废旧）→ `identity bind <code> <person>` 绑定（person 自动建，id 白名单拦注入）→ `identity.claim` 留痕 | 同上（全周期 8 断言） |
| 成员管理面 | `cospi identity person/role` + `POST /v1/admin/identity`（op=person/role）：建成员走 person id 白名单，重名幂等但不静默；角色词表只有 `admin|user` 两档，改角色留 `person.role_changed`（记发起方，答得出「谁降的、什么时候」）；降级当场吊销该人 admin 档票面——`revokeScopeForUser` 恒「全吊」，不给「只删命中的第一把却照样回 ok」留余地。面板「成员」tab 走同一条口（列成员 / 建人 / 改角色 / 绑身份 / 待认领清单），面板不判权限也不筛数据 ⇒ `op:"list"` 给什么画什么 | `identity-test.mjs` L3、`access-test.mjs` ⑤、`docs/capabilities.generated.md#panel-tabs` |
| OAuth2 资源服务器 | `oauth.json`（HS256 secret 或 RS256 公钥 PEM + issuer/aud）；只验签不发 token；alg=none 拒、**验不过不回落票面**；闸三源=共享票→具名票→JWT | `identity-test.mjs` L1 全分支 |
| OIDC 依赖方 | `oidc.json` + `packages/cli/src/oidc.ts`：Discovery 按 issuer 分键缓存（失败响亮报错，不静默退静态配置）、PKCE 强制 S256、`state`/`nonce` 一次性 5 分钟、JWKS 按 `kid` 选钥且轮换后重取、userinfo 明文/签名/加密三形制、`claim_map` 白名单映射；`env:` 密钥缺失与 issuer 尾斜杠都在读取处一次定死 | `oidc-test.mjs`（零外网 mock IdP） |
| OIDC 登录会话面 | `packages/cli/src/oidc-login.ts`：`/v1/oidc/login`·`/v1/oidc/callback` 匿名可达，但 fail-closed 由这层自己扛（`state` 不在台账 = 401、验签不过 = 401、`next` 只收站内绝对路径，`//host` 与 `/\host` 回落 `/panel`）；认人只认 `oidc:<issuer>` + `sub` 的精确绑定，查不到就 401，已吊销身份不自动复活，白名单指向不存在的成员也 401；换到的 IdP token 不进 cookie，出去的是 cospi 自签的带时效会话票（`session_ttl_h`，缺省 72h） | `oidc-test.mjs`（台架扮演 IdP 走完登录链） |
| 面板登录面（#260） | `GET /panel/login`（`packages/webview/src/index.ts` 的 `oidcFaceOpen`）：登录页该列哪些登录入口由后端答，UI 只渲染结果 ⇒ 未配 `oidc.json` 的部署登录页零变化。与登录框同侧 ⇒ 一并列进鉴权闸豁免名单（探针压在闸内 = 永远问不到「这台部署开没开 OIDC」，自锁）；每请求现读 + `no-store`，坏 JSON / 缺 issuer / 缺 client_id 与缺文件同档（= `handleOidc` 的 503 口径） | `panel-login-test.mjs` |
| 未认人降权 | 已验签未认领 → `oauth:<sub>` chat 级：可对话、票无委托人、admin 面全关；`auto_project_person` 默认 false（先认证后认人） | 同上（真闸 http 断言） |
| 渠道身份翻译 | `api.channel` 扩 `resolveSender/resolveTarget/capabilities`：插件只做无状态翻译，映射归中心；webapp=session、qqbot=`user_openid`（c2c/群同人）；命中映射才顶替 IM 自报 user（票面/OAuth 验证身份优先） | `qqbot-mock-test.mjs`、`webapp-channel-test.mjs` |
| 票面收件人 | `ticket.consumer` 列（DEC-33 改名后,前 `ticket.person`）；chat/submit 带 `identity` 即解析落票（=consumer）；`show` 呈现；`/v1/admin/identity` list/issue/bind/revoke=admin/legacy 专属 | `identity-test.mjs`、`trust-test.mjs` |
| 票面清单过滤收窄（#348②） | `listTickets(stage, forConsumer)` 只按 `ticket.consumer` 过滤（DEC-33 后 user/person 列退场）。**刻意收窄**：「发送方是 A、为谁做是 B」的票在 A 的非管理面清单里消失（OPEN-2 已拍）——非全量主体只看得见自己作收件人的票 | `access-test.mjs`、`acl-test.mjs` |

> 身份边界：认证与登记已齐，**隔离面见下节**——wiki `acl` 检索期过滤与跨源求交、群聊票输出侧隔离（产物只回私聊+面板）、泄漏面逐条负向用例、Router 上下文按 person 过滤。owner 硬闸现按 `@` 前段 person 匹配，identity 表就绪后可切 person id 直连。

### 跨形态能力位登记（cospi#111）

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 能力位登记口径 | 周期任务类 = 外部调度 Event 源（标注「由外部调度触发」，不立新概念）/ agent 发现 = `requires_host`（CLI 扫描、Workers 只认 ACP 网络注册）/ Mastra 处理器 = runtime 能力位（装载期警告不硬拦）/ Inbox 全文搜索 = 可选能力位（FTS5→LIKE 降级）——零新机制，全按 `requires_host`/`provides_host`/装载期过滤表达，词表零新增 | `capability-registration-test.mjs`（词面三处一致 + 合成装载验收）；裁决真源 Discussion #102 v1.2/v1.2.1 |

> 挂起项：Inbox 全文搜索面本身（LIKE/应用层先行，FTS5 全文搜索后置另行）；巡检/双轨批量窗口/决策定期归档落地时按登记口径写 `note`。

### 排障链 P0

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 宿主裁决 | `decideNext` 纯函数判四停止条件（预算≥顶/收口完成/置信<阈值转人/继续）；`triage decide` CLI 暴露给 worker，**calls/tokens 取台账权威值不信模型自报** | `triage-test.mjs` L1 全分支+单调性 |
| 票级硬顶 | `submit --max-calls/--max-tokens`；网关转发前预检（与人级预算同位），达顶拒下一笔 429；票面账 settled+外报全计入 | `triage-test.mjs`（真 gw 桩 429） |
| 证据链铁律 | 报告=结构化 `report_json`；evidence 须 `type+ref` 齐备才进 findings，无证据 claim 写库处机械降级进 pending + `triage.demoted` 留痕；非 JSON 报告 `triage.report_unstructured` | 同上 |
| 人回合 | 反问必须给候选（空候选拒装载=不做开放式追问）、回执∈候选、超时按默认继续标 `assumed`（72h 默认，tick 回收）；面板票详情问答+候选按钮 | `triage-test.mjs` + 活体 ask/reply |
| worker 契约 | `kind=triage` 票的 prompt 注入四段排障契约（回路/报告 schema/降级/反问），运行形态仍单 pi 会话——workflow 语义在宿主执法不在编排 | `triage-test.mjs`、`l3-replay.mjs` |

> 排障链边界：机制面已齐，**剩余是数据与运营**——L3 回归集需 ≥2 周真实故障票做基线（设计单要求的 10–20 条历史故障）；反问超 2 次的票内计数由 worker 自律+`triage.decide` 台账侧可稽核，硬拦在 02 终态硬闸；「要不要继续」的 Router 路由决策（人回执后派给谁）复用 02 派发面，未单做。

> 拉取面边界：拉取面 + 两本账 + 呈现面 + ExecRegistry 名册 + **owner 归属硬闸/健康过期降级 + human 执行体回执面**均已落地——02 单实现面收口。名册**不是白名单**：无名册文件时闸门关闭，ad-hoc 执行体仍按当场校验（fail-closed）通行。**剩余**：owner 与 identity/person 统一身份表（03 单）挂钩后人-机绑定才算闭环；通道推送通知（人回合提醒推到 IM）归渠道插件。

### 输出契约（#127/#134）

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 按需输出契约查询 | `format_list`（id+一句话简介，无 schema）/`format_get`（description + 完整 JSON Schema，含 `z.toJSONSchema()` 描述）在 MCP 单面（daemon HTTP `/v1/mcp`，#151 起不再有第二面）与 worker CLI（`cospi format list|get`）同形制；按票/渠道偏好与 `capabilities.formats` 能力位从 `config/output.json` 收窄 | `output-test.mjs` ③、`mcp-smoke-test.mjs`（两渠道夹具）、`mcp-auth-test.mjs` |
| worker prompt 极简指引 | 真 `workerPrompt()` 只带「结构化输出前查输出契约」一句，**不含任何 JSON Schema**（反向断言打真 prompt，注入回去必红） | `output-test.mjs` ③（真 `workerPrompt`） |
| external executor 同链接通 | `/v1/exec/claim` 租约 payload 带 `format` 块（该票渠道可用 format 的 `default` + `formats: [{id, description}]`，无 schema；config 非法=不发，fail-closed） | `exec-live-test.mjs`、`mcp-smoke-test.mjs` |

### 对话与渠道

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| Router 会话治理 | 最近 12 条逐字 + 确定性纪要折叠，prompt 硬上界零模型成本 | `router-fold-test.mjs` |
| 决策质量回归 | 假 gw 脚本化 4 场景：派单/澄清/远程算力/盘点直答 | `router-eval-test.mjs` |
| 标准渠道面 | inbound/send/事件流归内核，展示归渠道；渠道=插件 | `webapp-channel-test.mjs` |
| webapp 默认渠道 | 面板即渠道：同一条 `send()` 落回 tab SSE；禁用自动回退直连 | 同上 |
| QQ 官方机器人 | 含任务报告主动推送恰好一次 | `qqbot-mock-test.mjs` |
| 任意 webhook 渠道 | ext `http` 能力面：插件自有路由，webhook 型渠道可自建 | `plugin-v2-test.mjs` |

### Hooks（对齐 OpenClaw）

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 文件夹承载 | `stateDir/hooks/<name>/`（HOOK.md + handler），启动扫描 + 实时热重载（500ms 防抖），不重启 daemon | `hooks-test.mjs` |
| 事件双名 | 恒发原生 `cospi:<域事件>`；**只有两条真等价别名**（`ticket.created→command:new`、`report.delivered→message:sent`），近似项已删 | `hooks-test.mjs` |
| 派发语义 | `Promise.all` **并发**派发、异常吞录继续、超时**真 abort**（ctx 写口封锁 + 子进程/在途 fetch 取消）；handler 签名 `(event, ctx)` 两参，`ctx` 只给已声明权限的能力 | `hooks-test.mjs`、`docs/hooks.md` |

### 主动性与守护

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 两级过滤 | 事件队列 `trigger_queue`：规则层（ignore **零模型调用**）→ 廉价模型 YES/NO（`purpose=filter` 入 ledger）→ Router 复核；失败退避不丢事件、key 去重 | `trigger-test.mjs`（7 场景） |
| Watchdog | running 工单以 session JSONL mtime 为进展证据，停顿超阈值（默认 20 分钟）生成告警事件**免过滤直审**；同一进展点只报一次 | 同上 |
| 事件三面入队 | `api.trigger` 原语（permission `trigger`，观察者插件入口）/ `POST /v1/trigger` / `cospi trigger` | 同上 + `ext-v2` 权限面 |
| 面板省账视图 | Trigger 事件流：处置/判决者/“ignore N 次零 Router token”统计 | `panel-ux-test.mjs`、`docs/capabilities.generated.md#panel-tabs` |

### 计量 / 审计 / 安全

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| token 台账全自建 | user×channel×purpose×model_class×transport 五维归因，不依赖 magpie | `quota-test.mjs`、`observability-test.mjs`、`docs/capabilities.generated.md#schema-tables` |
| 鉴权面 | `COSPI_TOKEN` 一闸全路由（模型端点同闸防白嫖）；Bearer + httpOnly cookie + 面板弹层 | `auth-test.mjs` + 活体浏览器 |
| 具名凭证 | `principals.json`：token→已验证 user；scope（admin/panel/chat/worker）卡访问面，admin=全量读+审批/管理；归因以票面为准、自报 header 作废；legacy 共享票存量零变化 | `quota-test.mjs`、`token-test.mjs` |
| 预算执法 | hard：网关转发前预检，达顶拒下一笔 429（零模型流量）；soft：ledger 收口处每日一条 `budget.soft` 域事件；面板水位条 | `quota-test.mjs` |
| 审计导出 | `/panel/audit?ticket=`：一票全记录（票/派遣/时间线/账/域事件）JSON 整包或 JSONL 流；无关主体事件不混入由查询收口保证 | `audit-test.mjs` |
| OTLP 出库 | `<stateDir>/otlp.json` 存在即启用：traces=终态工单全 trace（root+stage 段+assignment，确定性 id）、metrics=累计 sum+lead_time 直方图、logs=事件增量；OTLP/HTTP JSON 零依赖直发任意 OTel 后端；失败游标不前进重试不丢 | `otlp-test.mjs`（17 断言） |
| MCP 门面（无状态） | `/v1/mcp` 按 MCP 2026-07-28 Streamable HTTP：无 session（无 `Mcp-Session-Id`）、无 GET 长连接（GET→405）、每 POST 自包含（单 JSON 或请求作用域单帧 SSE），每请求 Bearer（#152）；magpie 等 MCP 客户端反向接入，Bearer 透传 | `mcp-smoke-test.mjs`（含无状态/并发断言）、`mcp-auth-test.mjs` |
| 治理 | 终态会话 GC（默认 30 天，留产物）、L1 内存底线预检排队 | `gc-mem-test.mjs` |

### 拓展与自动化

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| Extension Host v2 | 权限显式声明、依赖拓扑、崩溃隔离、原语 submit/cron/channel/http/exec/state/log | `plugin-v2-test.mjs` |
| agent-git 会话归档 | 会话树增量导出 git commit 归档仓 | `drift-test.mjs`、`plugin-test.mjs` |
| repofs 虚拟分支 | GitButler 同构 headless 集成面 | `repofs-test.mjs` |
| 面板 | 任务流转/用量汇总/wiki 检索/SSE 实时事件/token 弹层/预算水位/成本趋势/阶段瀑布/审计包导出 | `panel-ux-test.mjs`、`audit-test.mjs`、`docs/capabilities.generated.md#panel-tabs` |

## B. 距离"数字员工"的真实差距

> 结论先行（2026-12-17 更新）：**身份权限已合拢（admin token 分权，#77）· 场景链已有 playbook 15/15 全绿（`tools/playbook-test.mjs`：普通/破坏性/自进化 × 有单据/有账/有闸/可回放）· 四层契约已落（#76，`tools/four-layer-test.mjs`）**。#74–#77 收口后机制面全齐；判定标准不变（见页首——有代码 + 自动验收才算）。

### 高优先（数字员工身份级）

| # | 差距 | 现状 |
| --- | --- | --- |
| 1 | ~~主动找活闭环~~ ✅ | trigger_queue + 两级过滤 + Watchdog；残余=观察源插件按需拼装（`api.trigger` 入口已备） |
| 2 | ~~预算与配额执行~~ ✅ | hard 预检 429 / soft 每日一条 / 面板水位。挂账：ModelQueue 优先级（交互抢占后台）——单用户下 slot+BusyError 排队已够用 |
| 3 | ~~per-user 凭据~~ ✅ | `principals.json` 具名票=已验证归因 + scope（admin/panel/chat/worker）访问面；票面全生命周期 CLI 已落（`cospi token issue/rotate/revoke`，admin token 分权、轮换=发新作废旧票即刻拒，`token-test.mjs`） |

### 中优先（运维与省 token 深化）

| # | 差距 | 现状 vs 目标 |
| --- | --- | --- |
| 4 | 面板深化 | 导航 = **单条内联 TabsList**（`webview/ui/src/App.tsx`；**条数写死必腐，要引用现查该文件**）：票详情 stage 流水 + 台账关联 + report、票行审计包导出（json/jsonl）、drift 漂移卡片、用量日成本/硬预算水位——面板二期已落。缺：Decision 理由链详情、Replay 渲染、Audit CSV 导出、p50/p95 |
| 5 | 常驻运维 | `cospi service install`（macOS LaunchAgent / systemd user）与 `cospi backup`/`restore`（凭据擦除、restore 报重新供给清单）已落；多节点故障演练自动化已落（`tools/multi-node-fault-drills-test.mjs`：杀进程 SIGKILL 零丢单 + HTTP 拉取面 410 与会话层 `assertGeneration`/`sessionHot` 严格分口径 / 断网重放 `received ≠ deployed` 分账不串 / 主节点切换防环 + 可读事故报告）；残余 = magpie 专属降级演练脚本 |
| 6 | 端点调度 | **残余（2026-12-23 重核，旧口径作废）**：`chat.ts` 已有 issue#125 组内顺序降级链（`routing:"order"` 候选链逐跳 + 每跳留账 + 全链尽 503 fail-closed）+ `SceneRouting.chain` + `class_cap` 4 档 `ModelClass` ⇒「无 fallback / 无 tier 路由」不成立。真残余 = 流式短路（响应头已发，首字节后才降级会断中途流 ⇒ 单跳，注释已记）+ 无 provider 注册位；闲置 compaction / 面板 WebLLM·WebMCP（选配）不变 |
| 7 | 审计增强 | 一票全记录 JSON/JSONL 审计包导出已落（M10 契约）；缺 CSV 导出、Decisions 流（含 ignore 与 "would accept"）与 policy 版本史成表 |

### 低优先（广度与收尾）

| # | 差距 | 说明 |
| --- | --- | --- |
| 8 | 渠道广度 | 飞书插件已写**无验收测试**；Telegram 按裁定暂缓；微信类未探 |
| 9 | GitButler 实战流 | repofs headless 集成面已测；"多 agent 并行→stack 出 PR"端到端实战未演练 |
| 10 | session-vault 兜底 | agit 归档已上线；离线镜像（无 git remote 场景）未做 |
| 11 | magpie 对账 | ledger vs magpie 账单 diff 表（设计为可选） |
| 12 | 注入防护 | 多人/开放场景的行业难题；先小圈子使用 |

## C. 建议路线图（按差距编号）

1. ~~主动性~~ ✅ **已完成**：trigger_queue + 两级过滤 + watchdog。
2. ~~自控~~ ✅ **已完成**：principals.json 具名票（已验证归因+scope）+ hard/soft 预算执法。
3. ~~面板二期~~ ✅ **已完成 2026-12-12**：阶段瀑布 + 审计包导出（JSON/JSONL）+ 近 7 日成本趋势（`audit-test.mjs` CI）。
4. 之后按使用反馈穿插：ModelQueue 优先级、观察源插件（群聊监控/CI→trigger）、launchd 常驻、端点调度 fallback、渠道补测、GitButler 实战。
5. **设计单 8 张已开 GitHub issues（label `design`）**：01 总纲（骨架宪法/能力矩阵/不可自改清单/测试五分层）、02 执行体接入（统一工具面/租约/两本账）、03 身份与权限（OAuth2/身份表/检索期隔离/泄漏面）、04 外部对接（magpie 分发/issue 双向同步/对账）、05 数据源场景链、06 排障回路（P0 首发场景）、07 开发助手（破坏性四档）、08 自我进化（重放验证/回滚）。每张附「维护者状态对照」标注与现物差距。**2026-12-12 全部出完并关闭：这 8 张单编号写在 GitHub issues（label `design`）里，DESIGN 只到 §13 ⇒ 文档里出现「DESIGN §31–§38」= 0 命中假引用，别照抄。**
