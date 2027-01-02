# Changelog

本文件按 [语义化版本](https://semver.org/lang/zh-CN/) 记录；细节与动机见各条目引用的 issue。

## [0.9.0] - 2026-12-31

**破坏性变更 · 旧库不兼容**:票面主体从 `user` / `channel` / `person` / `on_behalf_of` 四列改为 `trigger`(`@<instance>/<lane>/<identity>`)/ `consumer` / `delegation`(DEC-33)。带旧列名的旧库新代码不认——`cospi doctor` 提示重建,**不自动迁移**;`POST /v1/admin/submit` 直接拒旧 `person` 入参;`usage_ledger` 维度改 `trigger × identity × consumer`。详见 #321 / PR #324。

### 变更(issues)
- #321 票面主体改为 trigger / consumer(删 user/channel/person/on_behalf_of 四列)
- #323 票面主体改名台架断言随动
- #325 改名缺口收口(5 处产品面)与台架随动

## [Unreleased] - 2026-12-22

### Fixed
- **授权面绕过单写者闸(§3 单写者 / §6 授权收敛)**:`withGrants`(`packages/cli/src/main.ts`)此前直接开库读写,不取 `write.lock`——而 daemon 全程持该锁,`cospi fn`/`cospi runner`/`cospi processor scan` 三类一程写者也都已 fail-closed 拒并发写。后果:`cospi grant add/remove`、`cospi skill share/unshare` 与 daemon 撞车时**静默丢写**(后写覆盖前写,`config/grants.json` 真源与 SQLite 派生索引就此分叉,且没有 409 可查),其中 `grant remove` 丢写 = 授权静默没收回 ⇒ 越权面持续存在且面板显示"已收回"。`grant list` 名义上是读,但每次都整表重导真源 + 重建 `resource_catalog`,同样是写,故一并取锁。取到锁才执行、写完即还,拿不到就打印拒因并以非零退出码结束(与 fn/runner 同口径)。台架 `tools/grant-lock-test.mjs` 判据取双向:空锁放行 / 活锁拒写 / 死锁接管,免得把"永远拒写"也测成绿。

### Added
- **跨身份只读权限项 `read.all`(#246)**:「谁能看全量」从**档位**改成**显式、可审计的权限项**。`viewScopeOf(req, grants?)` 的 `full` 由「管理档 **或** 持有 `perm:read.all`」决定,其余仍按 `user` 收敛到本人;无身份仍不等于全量(判定式仍只写在 `packages/core/src/access.ts` 一处)。权限项不另建清单——复用 `resource_grant`(`subject → resource_id, level`)那条唯一授权真源(真源文件仍是 `config/grants.json`,SQLite 只是派生索引),为此给授权行补两列:`expires_ts`(何时过期,不给=不过期)与 `granted_by`(谁给的);`perm:` 命名空间与 `*` 通配行同列豁免悬空判定(两者都不是被扫描的资产)。`*` 通配行**不算**持有,`defaultPolicy: "public"` 的 read 基线也**不算**——否则「默认关闭」被读成「默认全开」。新增 `GET|POST /v1/admin/permissions`(仅管理档,其余 403):读面答「现在谁持有 / 谁给的 / 什么时候过期」,写面授予·撤销;面板「身份」tab 同位置可查可改 ⇒ 非管理档既看不到别人的持有情况,也不给自己发跨身份读(自授=没有审计)。授权每请求现算 ⇒ 撤销与到期即时生效。台架 `tools/read-all-test.mjs`。
- **包间依赖方向守卫 `tools/cpal-test.mjs`**:检查 `@cospi/*` 之间的 import **方向**(成环 = 红、低层引用高层 = 红、引用未在 `package.json` 声明 = 红),层序从 `tools/publish-order.mjs` 的 `PUBLISH_ORDER` **读取**而不重抄,判据取形状而非写死条数(计数是派生数,写进守卫就会腐)。首跑扫 125 文件 / 9 包:无环、无反向、无未声明引用,15 处同向跨层引用属合法。
- **worker 派单产物采集链(#202)**:外部 worker 派单三条收口路径(`supervisor.ts` done / agentError / catch)统一在收口前调采集——`Engine.collectWorkProducts(assignmentId, {cwd, prefix, scope?, targets?})` 为采集单入口:worktree 走改动集(`git status --porcelain --untracked-files=all` ⇒ 新建目录逐文件展开,目录外 = 不进引用面)、worker 工作区走顶层文件枚举、≤256KB/文件、排除 `session/`;scope 缺省 = 不公开 ⇒ 默认 deny 有依据,读取端复用 `auditArtifactLinks` 单判定(授权 = 调用方 authorize 入参,撤销立刻回拒);装配位点(`openEngine`/`EngineOpts.assets`)缺省注入 `LocalAssetStore`。台架 `tools/l3-employee-test.mjs` 扩 worker 形制用例(真 `.git` worktree + worker 工作区:4 形态 × 跨执行体互查不到 × 重放不重铸 × 过期不回显),走真采集链而非测试自装配。
- **引用形态(ref)统一面(#185 #186 #187 #188)**:新增 `packages/core/src/resolver.ts` = 引用面唯一真源(与 `grants.ts` 的 `ResourceResolver` 授权闸**分职**——前者只管「引用是什么形态、怎么解析、怎么脱敏」,后者管「谁能用」)。`refParts` 一个判据同时供注入扫面(`resolverDecls`)、执行期反查(`resolverRefPath`)、权限键派生(`resolverKeysFromConfig`)与 mcp 代理明文闸使用 ⇒ 改 transport 写法不再漂移 grants 键(#158 双用根因收口);双命名空间必须带标记(`sha256:<64hex>` / `gitsha1:<40hex>`),裸 40 位 = 命名空间不明 ⇒ 点名拒;未登记 provider ⇒ 拒并点名,不给静默透传(#148 B 路 ⇒ #169 僵尸注入教训)。新增 `tools/resolver-test.mjs`(32 条断言)并登记入 `ci.yml`。

- **全局实例登记与 `cospi uninstall`(#162 #163)**:新增全局实例登记表 `~/.local/share/cospi/instances/instances.json`(专用子目录,只放 `instances.json`)——`cospi create` 把任意落点的实例(personal 默认 `~/.cospi`,team/plain 可落当前目录 / `--dir` / `COSPI_HOME`)登记成 `{dir, kit, name, lastSeen}`,写穿时顺带剪掉失效条目;新增 `cospi uninstall [dir] [--yes|--dry-run]` 卸载实例(停 daemon → 拆自启服务 → 删实例目录 → 注销登记;最后一个实例卸载后连登记表文件与专用子目录一起删);`cospi doctor` 报失效登记条目并支持 `--prune`;安全闸=目标目录必须含 `cospi.json` 才允许删,非交互环境必须 `--yes`。magpie 插件的检测锚点从写死的 `~/.cospi` 改指这张登记表 → 任意落点的实例都能被 Agents 页认出,没有实例时回到 Missing(不再假阳性)。
- **面板插件页面区域(#153)**:`PluginApi.page({ name, title, path, html })`(需声明 `http` 权限,沿用 `PluginHttpRegistry`;GET `/v1/plugin/<plugin>/<path>` 直接出 HTML,reload/卸载自动摘页);面板新增 `GET /panel/plugins/pages` 只出元信息清单 + 新 tab「插件页」:按页 iframe(sandbox,不带 Authorization——默认不发 Bearer)渲染;OpenAPI 同步。
- **本地 passkey 登录(#161)**:`/v1/auth/passkey/{register,login}/{options,verify}` + `/v1/admin/passkeys`(pin `@simplewebauthn/server@14.2.1`);仅 `http://localhost:<port>`(RP ID=localhost,Origin 校验拒非 localhost,面板非 localhost 给可行动提示);只存公钥(`passkey_credential` 表:credential_id/person/public_key/counter/transports/created/last_used/revoked);challenge 一次性+短 TTL+origin 绑定,伪 origin/重放/counter 回退/吊销 → 401;注册仅 admin/legacy(匿名 401/非 admin 403);登录成功发与 `/v1/auth/*` 同形票 + HttpOnly cookie。新增全局 CSRF/Origin 防线:带跨源 `Origin` 头的写请求 → 403。面板 IdentityPanel 加 passkey 注册/登录入口;文档统一面板入口 `http://localhost:3470`。
- **授权分享入口(#146)**:新增 `cospi grant [list]|add <subject> <resource> [--level read|use]|remove` 与 `cospi skill share/unshare <名> --to <subject> [--level read|use]`,写同一份 `resource_grant` 真源(`config/grants.json` 写穿 + git 提交,与面板同链);裸名归一 `person:<名>`、`@组`→组;未登记资源/未装技能拒发(不造悬空 grant)。MCP 面 skills 已过 `ResourceResolver` 双闸(mcp-auth-test),owner 白名单见 #157。
- **worker 侧 MCP 走 daemon 回环代理(#148 B 路③)**:worker 的 `<agentDir>/mcp.json` 只落回环代理 url `http://127.0.0.1:<port>/mcp-proxy/<键名>` + `Authorization: Bearer ${COSPI_MCP_TOKEN}` 占位(supervisor 注入 worker 票面 env;L1 沙箱主机改写为宿主网关地址),上游 url 与 `env:` 凭据留 daemon 侧;代理每请求再过一次 `mcp:<键名>` use 闸并现解析 `env:` 凭据(不缓存),不可见/未登记/坏形制/自指向一律同一 404 体,错误经 vault 脱敏;形制闸 `parseMcpServerConfig` 注入面与代理面共用单一真源。CI 夹具 tools/mcp-proxy-test.mjs。
- **SKILL.md `env` 声明与缺键指引(#149)**:frontmatter 可用 `env:` 块清单(`- name: KEY / required: true / secret: true / desc: 去哪拿`,也接受单行 JSON)声明所需环境变量;`cospi skill inspect/install` 列出缺哪个 key 并给出 `cospi env set <KEY> <值>` 指引(只出键名,值永不回显),`cospi doctor` 报 env 声明形制错与缺 required 键;形制不合法(缺 `name`、写了 `scope:`、布尔写错)由安全闸 fail-closed 拒装,`skill install` 与 `create --skills` 走同一把闸。
- **面板「技能」tab(#150)**:新增 `GET /panel/skills`(已装清单:分类/scope/版本/sha256/来源 + 每个技能的 env 需求键名与设/未设 + 授权覆盖 `grants`)、`GET /panel/skills/market`(市场浏览:搜索/分类过滤 + `installed`/`updatable` 比对)、`POST /panel/skills`(`install|update|remove` 以及授权增删 `grant-add`/`grant-remove`,admin/legacy 写门,其余 403);已装清单按调用票面的 `.can` 结果过滤(与 worker 执行物化共用同一把 `ResourceResolver`,非恒全开),安装链复用 `skillstore`(安全闸/冲突语义/`skills.lock.json` 同源),行内设 env 走 `POST /panel/env`(admin 门,secret 键按声明打码),面板响应零明文。授权增删写 `resource_grant` 真源(裸名归一 `person:<名>`、`@组` 为组;`*`/`legacy:` 主体白名单拒;未登记技能拒发悬空 grant;`use` 满足 `read`,撤权即收紧)。

### Changed
- **默认 deny + owner 白名单(#157)**:`cospi create` 不再写 `*→* use` 通配基线(事实全开,含匿名/冒名)——personal/plain 默认 deny,只写 owner 白名单一行(`person:<owner> → *` use),per-person/peer 走 `cospi grant` 或邀请码显式给,撤销即收紧;4 类资源(skill/mcp/workflow/pi_ext)同口径;自报 `person` 不再采信(person 只认票面/verified:legacy 共享票自报 person 作废,`?person=` 无票不采信,具名非 admin 夹回本人);升级计划对旧仓 `*→*` 通配 `config/grants.json` 显式告警(不自动改写用户授权);
- **群聊/匿名隔离两洞(#155②③)**:Router 历史未认领主体按发送方 user 分桶(`legacy:<user>:<session>`,同组不同未认领 guest 互不可见);渠道在途流槽按发送方分槽(`<adapter>:<target>::<sender>`),同 sessionKey 跨人并发投递不互掐(同发送方仍串行;`clearLive` 前缀清场兼容),收口只清自己注册的那条流;
- **跨实例 skill 只读取数面(#148 A 路)**:新增 `GET /v1/skills`(清单:name/path/dirHash sha256/files)与 `GET /v1/skills/<id>/<path>`(正文+文件 sha256);scope 档位闸 且 grants 闸(`skill:<id>` read),不可见/不存在/越界/符号链接一律 404 同形(`no such skill (for this principal)`);OpenAPI/设计文档/CI 夹具同步;
- **MCP 单面收口(#151)**:stdio 门面退场——`@cospi/mcp` 包移除(11 包 → **10 包**,拓扑序 `core → … → cli` 不再含 `mcp` 位);daemon HTTP `POST /v1/mcp` 是**唯一** MCP 工具面(无状态 Streamable HTTP,13 个登记工具:`submit_task / ticket_query / usage_query / event_query / registry_query / effect_query / format_list / format_get / drift_inspect / skill_list / skill_get / skill_run / wiki_search`);`tools/list` 按票面档位收窄,清单与 `tools/call` 读同一张准入矩阵(看不到=调不到),worker 档整面 403;`ticket_query` 取代 `task_status`(给 `ticket_id`=单票全链,不给=列自己的票);身份只认 Bearer 票面(自报归属 env `COSPI_MCP_USER`/`COSPI_MCP_PERSON` 退场);模板 `config/mcp.json` 改为**平台自己**的 MCP 资源清单(只认 streamable-HTTP `url` 形 + `env:` 引用,拒 stdio `command/args` 形与自指向 `cospi` 条目),外部客户端片段改抄 `docs/mcp.example.json`(url 形 + Bearer),残留 stdio 配置由 `cospi doctor` 点名报错。

### Fixed
- **渠道 footer 原料在降级成纯文本/引用回退时不丢(#144/#145)**:整份文档降级成纯文本(`capabilities` 不含 scope、`caps.formats` 不含 format、或 action ref 不可用)时,原路径只带回合 `opts.context`,文档自带的 `doc.context` 被丢掉 → 渠道渲染不出 footer;现降级路径把 `doc.context` 并入 `opts.context` 带出(远端信封同字段),适配器 `send`/`stream` 的 `opts.context` 类型统一为 `OutputContext`(`ChatTurnContext` 收进同词表);`tools/channel-contract-test.mjs` 补断言。

## [0.6.0] - 2026-12-18

### Added
- **票面状态机显式化(#104/#105)**:stage 转移地图配置化(`config/stages.json` 允许转移表,非法转移拒+留痕)、`blocked_reason` 独立维度(解卡原地回原阶段)、`external_ref`/`source` 列与外部状态映射(`config/sync-map.json`:GitHub/TAPD/**A2A** 源,双向同步);
- **决策策略层(#107)**:决策点级联 规则宪法→system_one 槽位→agent→人,`decision_log` 漏斗全留痕(可回放"规则没命中→0.72→派给它");高频决策点不给 agent 通道(封顶);空槽位自动缩短级联+doctor 告警;
- **Trigger 双轨(#108)**:@提及=实时必达,其余攒窗归纳(`trigger_queue.status='windowing'`+`next_ts`,窗口内同源合并为一次上下文分析);套娃限深;
- **票树(#115)**:`parent_id`/`sub_policy`——父子派生/深度上限 3 层 fail-closed/父取消级联子票/聚合回填(all·veto·weighted)/预算树聚合(usage_ledger 按根票聚合执法,防拆票逃预算)/模型继承(子票缺省随父 alias);
- **子 agent 安全三铁律(#116)**:on-behalf-of 身份贯穿派生链(换人=拒、自称=忽略)、单调降权(子票能力=父∩声明)、handoff payload 不可信(身份只认传输层;`rootPrincipal` 审计回放);
- **子 agent 管理面(#117)**:Agent Card 注册(缺 auth/端点拒;**ACP 红线守卫**=远端端点拒注册 DESIGN §82)、生命周期 pause/resume/retire(退役=存量票迁移)、`executorStats` 按 executor 归因(成本/tokens/成功率,与 ledger 对账);
- **agent-mesh A2A 对齐(#118)**:Task 生命周期映射(源=a2a)、`submitMeshHandoff`(跨机派子票=信封+子票,信任分级缺省 reduced=降权锁 l0);
- **对外控制面(#119)**:OpenAPI 全 63 端点 `x-scope` 准入标注+准入矩阵+spec 独立版本策略(独立演进/先废弃后移除);**个人 token 自助申请**(`POST /v1/tokens/request`:面板自助+TTL 默认 72h+需批审批链;单调降权,升权 403);**一票通行**(REST+MCP 同 token 双通道、同一套闸、`mcp.*` 审计同表);**场景 skill 经 MCP**(`skill_list`/`skill_run`,按票面 scope 滤可见性);
- **插件升级(#121)**:`version`=变更标识与 `manifest_version`=格式版本**词表钉死**;`cospi plugin upgrade`(同版本 no-op/低升/高降拒需 `--force --yes` 人批;三保=配置保留/快照回滚/热重载单例);`cospi plugin outdated`+doctor「过期插件」行。

### Changed
- **PluginApi 五词动词面(#109)**:`api.event/trigger/ticket/executor/report`+`env/model` 支撑面;角色模板+老插件零迁移映射(角色=声明,越权 fail-closed);
- **Inbox 投影面(#106)**:human-pending 聚合(仅"等人"进,纯通知走 Report 发布面)、四行卡片格式、通知卫生(once-only/活跃抑制/burst 折叠;**决策类永不折叠**)、snooze/归档/静音、归档轮转;
- **处理器三族与 agent 发现(#110/#117)**:函数/Mastra/ACP 同契约;agent 适配=插件声明扫描、执行=CLI 触发(core/daemon 永不扫描,Workers 只认 ACP 网络注册)。

## [0.4.0] - 2026-12-16

### Added
- **`cospi tui`**:全屏终端界面(工单/用量/聊天三视图;Tab 切换、↑↓ 滚动、i 聊天、q 退出),裸 `cospi` 默认进入(TTY),非 TTY 保持用法输出;零新依赖,数据全走 daemon 治理面。

### Fixed
- CI 工作流解析(tui 步骤 name 冒号未引号)与 install-acceptance 依赖解析(全本地暂存,不再与 tag 发布赛跑 registry)。
- runner-mock 超时判定改单调时钟(CI 时序抖动)。

## [0.3.0] - 2026-12-16

发布候选验收线（#48–#67 全量收口）：

- **pi 扩展**：声明/授权/物化/注入四层闭环（#49）、边界修复（#48/#51）、worker/interactive 分流;
- **Starter Kits**：plain/personal/team + 官方模板仓短名 + skills.lock 联动（#50/#53/#57/#66）;
- **多机原语**：节点身份与 only_on 门、hop 防环、sync 权限与幂等导入（#52）;
- **算力中立化**：Runner 协议两档能力 + functions/ 资产 + `cospi fn`/`cospi runner`（#64）;
- **渠道面**：magpie MCP 引导（#60）、ACP v1 stdio 适配器 `cospi acp`（#67）、事件退订（#62）;
- **自进化出站**：分支推送 + 多平台变更单 github/gitlab/gitea/纯 Git（#61）;
- **skill 商店**（#59）；插件面收缩至 console/webapp，其余迁 marketplace（#63）;
- **发布基本盘**：治理文档/密钥扫描/依赖审计/release-smoke 全链路（#55/#56/#58）。

## [0.2.3] - 2026-12-16

首个公开发布候选（发布基本盘与多机底座收口）。

### Added

- **Starter Kits 与模板系统**（#50/#53/#54）：`cospi create --template/--channels/--market-plugins/--pi-ext`；内置 `plain`/`personal`/`team` 三套；`template.json` 契约 + 四道安全硬闸（敏感文件/明文密钥/越权穿越/初始提交一致性）；worker 与 interactive pi 扩展分流。
- **执行期 pi 扩展（per-ticket pi-extensions）**（#42/#43/#48/#49/#51）：手工清单 + 插件声明合并、逐票 `use` 闸、`planPhase` 只读收窄、`required` fail-closed（`assignment.pi_ext_failed`）、配置注入（`cospi-ext-config.json` 0600 + `COSPI_PI_EXT_CONFIG`）、预检子进程环境隔离。
- **多机同步与主从协同原语**（#52/#53）：`cospi.json` `node_id`/`role` + `plugins.json` `only_on` 门（防脑裂）；`hop_count`/`origin_node` 防环（`COSPI_MAX_HOPS`，超限 `ticket.hop_limit_exceeded`）；`sync` 权限 + `api.sync.exportDelta`（vault 脱敏，含 chat 面）/`importRecords`（幂等入 `sync_record`）；`docs/multi-node.md`。
- **权限面**：`PERMISSIONS` 新增 `pi_extension`、`sync`（均不进默认插件权限组）。
- **发布基本盘**（#56）：SECURITY.md / CONTRIBUTING.md / 本 CHANGELOG / Issue 与 PR 模板；CI 密钥扫描（gitleaks）与 `pnpm audit --prod` 自检；`tools/version-test.mjs` 版本单一真源；`publish.yml` 干跑预检 + GitHub Release + 预发 `next` dist-tag。

### Fixed

- pi 扩展清单坏条目/名字穿越的解析收紧与告警可见（#48）；`pi_extensions` 市场安装原子化 + 升级清理（#51）。
- 面板 `resources.piExtensions` 降权裁剪、元数据绝对路径与符号链接逃逸补盲（#51）。
- Starter Kits 预设插件权限与必填配置（`bot_login`/`sources`）对齐插件源码，`create --template team` 默认装载不炸（#53/#54）。
- `router_message` 建表收进 core DDL（sync 面不再依赖 Router 先初始化）（#53）。
- 生成工程 `tsconfig.json` 默认 `types:["node"]`（生成工程开箱 `cospi typecheck` 可过，#28）；`config/mcp.json` 指向 `node_modules/@cospi/mcp`（#32/#33）。

## [0.2.2] 及更早

见 [issue 列表](https://github.com/cospi-agent/cospi/issues) 与 git 历史（0.2.0 曾直发 TS 源产物，运行即崩，已 npm deprecate；0.2.1 起从 dist 暂存产物发布）。

## [0.4.1] - 2026-12-16

### 变更(issues)
- #67 [design] 本地 ACP 渠道入口（cospi acp）：把 ACP v1 stdio 作为薄 channel 适配器接入本机 daemon
- #66 [chore] Starter Kits 的 skillChoices 随官方 skills 商店扩充同步补充
- #65 [fix] 收口 #59/#60/#64 验收缺陷：cmdSkill remove 离线化与 source 修正、skillstore sha256 fail-closed、functions 软链/字节闸与 withRunners 隔离
- #64 [design] L2 轻量沙箱与固化函数层：平台中立 Runner 协议、functions/ 资产契约与去厂商化 CLI（取代 cospi cf）
- #63 [refactor] 主仓插件面收缩：迁移 archive/feishu/qqbot/github-sync/github-mr/knowledge-sync 到 marketplace，仅保留 console + webapp
- #62 [fix] Engine.onEvent / PluginApi.onEvent 缺少退订：返回 unsub 并由 PluginHost.stop 统一清理
- #61 [fix] 自进化出站闭环：补齐分支推送与 422 语义错误，并按当前 Git 仓库自适应多平台（GitHub/GitLab/Gitea/纯 Git）
- #60 [docs] MCP 接入推荐走 magpie：文档与 Starter Kits 引导、doctor 提示
- #59 [design] Skill 商店：cospi skill CLI + 官方 cospi-agent/skills 仓 + 目录哈希/安全硬闸 + Starter Kits 预装联动
- #58 [release] 核心外部集成真实联调：OIDC IdP、OTLP 采集端、GitHub 同步/MR、真实 chat 与面板
- #57 [release] 建立官方模板仓 cospi-agent/templates 并跑通 --template 短名拉取路径
- #56 [release] 开源发布基本盘：治理文档、CI 密钥/依赖审计、tag→Release→npm 发布流水线与文档站部署验证
- #55 [release] 发布候选端到端验收：npm pack 产物安装、三套 Starter Kit 真启动、插件安装与备份恢复全链路
- #54 [fix] team Starter Kit 内置插件权限与必填配置补齐：knowledge-sync / github-sync 及 template-test 离线化
- #53 [fix] 收口验收缺陷：Starter Kits 插件权限对齐、模板 subdir 越界与 fetch 超时、sync 补 router_message 与入口兜底脱敏

## [0.4.2] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.3] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.4] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.5] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.6] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.7] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.8] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.9] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.10] - 2026-12-16

### 变更(issues)
 无关联 issue

## [0.4.11] - 2026-12-17

### 变更(issues)
 无关联 issue

## [0.4.12] - 2026-12-17

### 变更(issues)
 无关联 issue

## [0.4.13] - 2026-12-17

### 变更(issues)
 无关联 issue

## [0.4.14] - 2026-12-17

### 变更(issues)
 无关联 issue

## [0.4.15] - 2026-12-17

### 变更(issues)
 无关联 issue

## [0.5.0] - 2026-12-17

### 变更(issues)
- #79 [feat/docs] Windows 部署与 PATH 治理：doctor node 解析诊断、.node-version 版本锚与 Windows 部署文档（mise 收口）
- #78 [docs] 文档×真实对账：token/审计/审批零覆盖、manifest 与同步语义旧版、README/部署 Prompt/profile 口径更新
- #77 [feat] 单据/账/闸面板实证 + 身份分权：实测剧本、audit/审批 UI 入口与 admin token（可轮换）
- #76 [design] 变更/部署/同步/会话四层契约：资产版本第一层、S3 形内容取用、Git 退回开发域
- #75 [design] 多运行时 Channel 与 Plugin 双层模型：Webhook 远端渠道与静态/跨 Worker 插件契约
- #74 [design] 架构可搬运性解耦：核心零宿主依赖、Web Request/Response 统一与本地组件剥离
- #73 [chore] 全链路依赖精确锁版：cospi 包自身、第三方子依赖与生成工程统一锁死版本
- #72 [design] 升级系统（cospi upgrade）：多包锁步升级、受管文件重放、试跑验活与自动回滚
- #71 [chore] 发布管线可靠性：并发互斥、发布后完整性校验、可重跑恢复、diff 基准与原子推送
- #70 [fix] publish.yml 实际发布循环仍是 glob 字母序：拓扑序只应用在 dry-run 预检
- #69 [fix] 发布包环境插件装载：`@cospi/<name>` 与包名引用的 module 解析不应依赖仓库源码
- #68 [feat] 插件开发期热重载：对齐 DeepSeek Harness（Cordis）的插件生命周期，PluginHost 支持单插件 reload 与失败回滚

## [0.5.1] - 2026-12-17

### 变更(issues)
 无关联 issue

## [0.5.3] - 2026-12-17

### 变更(issues)
 无关联 issue

## [0.5.5] - 2026-12-18

### 变更(issues)
 无关联 issue

## [0.6.1] - 2026-12-18

### 变更(issues)
 无关联 issue

## [0.6.2] - 2026-12-18

### 变更(issues)
- #133 [bug] @cospi/magpie-plugin 在 magpie 里加载失败：agent 入口带 exports 入口点被当 OpenCode 插件调用 + agent.ts 类型注解 agent loader 解析不了（AB 复现）
- #125 [feat] 场景路由组 ④：降级链（routing=order 组内 fallback）+ #101 健康监护联动 + 全链尽 fail-closed
- #124 [feat] 场景路由组 ③：按场景记账 + 场景预算帽执法（hard 429/soft 事件；人只记录不拦；兼容回退）
- #123 [feat] 场景路由组 ②：派发接线（解析顺序 显式>个人场景>purpose>默认；触发人只记录）
- #122 [feat] 场景路由组 ①：config/routes.json 场景表+解析器（scenes 任意命名/budget 可选属性/兼容回退/fail-closed）

## [0.6.3] - 2026-12-18

### 变更(issues)
 无关联 issue

## [0.6.4] - 2026-12-18

### 变更(issues)
 无关联 issue

## [0.6.5] - 2026-12-18

### 变更(issues)
 无关联 issue

## [0.6.6] - 2026-12-18

### 变更(issues)
- #138 [bug] @cospi/magpie-plugin 实测三残留：Windows 端口范围限制下 page 访问 panel 被屏蔽（倾向包装代理层+多实例切换）/ 图标默认 / magpie 里看不到运行实例（Mac 两台 0.6.2 未重装）
- #137 [fix] #128 review 余项：channel-remote 信封带 OutputDoc/format + sessionKey 缺省从 OutputDoc 取
- #136 [feat] 输出契约 ⑧：G3 投递语义收口——final durable（im_notify/once_key）+ 429 retry_after 退让 + stream 取消 abort
- #135 [feat] 输出契约 ⑦：G1 源端接流——pi message_update(text_delta) → OutputFrame → channel deliverOutput 生产链路接通
- #134 [feat] 输出契约 ⑥：G5 工具面补齐——output_format.list/get 暴露为真工具（MCP/worker）+ 按票渠道过滤 + 真 workerPrompt 反向断言

## [0.6.7] - 2026-12-18

### 变更(issues)
- #145 [feat] chat 回复也带 context footer：#144 延伸——/v1/chat 响应补 context(model+alias/tokens/cost)，ingest 投递带 footer 原料
- #144 [feat] OutputDoc 增 context 字段：渠道 footer 原料（model+alias / ticketId / tokens / cost），daemon 组装时填充
- #143 [bug] liveStreams 的 globalKey 从未登记 → clearLive(chatKey, `${adapter}:*`) 全局清场是 no-op
- #142 [bug] 未知 actionRef 借 output.degraded reason=channel-no-stream：三因词表被无关场景污染
- #141 [design] actionRef「错人操作 → 拒」未实现：exec_action_ref 无 owner 列，consumeActionRef 不校验 userId（#131 验收项悬空）
- #140 [bug] output.delta 逐 delta 落 domain_events：每个 text_delta 一行 INSERT（写放大 / 审计面被撑爆）
- #139 [bug] live 流绕过群隔离：attachLiveOutputs 不查 ticket.visibility，非 public 群票的 assistant 全文流进群（实测 LEAKED）

## [0.6.8] - 2026-12-18

### 变更(issues)
- #154 [bug] 总线事件自带 actionRef → 引用被"审计事件自己"二次消费:max_uses 配额被吃掉、cospi:action.* 订阅永远收不到

## [0.6.9] - 2026-12-19

### 变更(issues)
 无关联 issue

## [0.6.10] - 2026-12-19

### 变更(issues)
 无关联 issue

## [0.6.11] - 2026-12-19

### 变更(issues)
- #163 [feat] cospi uninstall：实例卸载命令（停 daemon→卸服务→删目录→注销实例登记→清空注册表）+ 安全闸 + 文档
- #162 [bug] magpie 插件检测不到 cospi 实例：锚点写死 ~/.cospi，而实例目录不固定（需全局实例登记）
- #159 [design] 两面 MCP 工具同名但闸不同：单面化前先定 tools/list 是否按 principal 收窄 + submit_task/task_status 去留
- #158 [fix] config/mcp.json 一文件两身份（worker 外联注入面 + 平台 MCP 资源清单）：改 URL 形态会静默改 mcp:<id> 资源 id/grants 键，且 worker 注入不判 transport/凭据
- #152 [feat] HTTP /v1/mcp 无状态化（对齐 MCP 2026-07-28 Streamable HTTP）：无 session、去 GET 长连接、逐请求自包含
- #149 [feat] SKILL.md 增 env 声明（需要哪些密钥）+ 安装/缺键指引（cospi env set）
- #147 [feat] HTTP MCP 面（/v1/mcp）补齐技能/知识工具：skill_list/skill_get/skill_run/wiki_search（SKILL.md 全文）；不走 stdio

## [0.6.12] - 2026-12-19

### 变更(issues)
 无关联 issue

## [0.6.13] - 2026-12-19

### 变更(issues)
- #150 [feat] 面板「技能」tab：技能列表/描述、需要的 env 清单与就地设置（不回显值）、安装更新、授权可视

## [0.6.14] - 2026-12-19

### 变更(issues)
 无关联 issue

## [0.6.15] - 2026-12-19

### 变更(issues)
- #174 [人工] T11 两台全链对账（create→跨机取数→撤grant→uninstall 复原）
- #173 [人工] T10 passkey 登录（WebAuthn，仅 localhost）
- #172 [人工] T9 面板「技能」tab 第二批（grant 可视 + 双 reader 并 can）
- #171 [人工] T8 grant 授权 CLI 与两闸 AND（grant 命令/skill share）
- #170 [人工] T7 /mcp-proxy 回环代理（daemon 侧鉴权面）
- #169 [人工] T6 worker per-ticket mcp.json 真读（僵尸注入修复）
- #168 [人工] T5 会话/历史隔离（cancel 串、历史桶、sessionKey 人维）
- #167 [人工] T4 跨机取数四态（B→A）
- #166 [人工] T3 daemon 重启/升级存活（读通道不回退、过期票不复活、面板入口）
- #165 [人工] T2 cospi uninstall 全链（dry-run→执行→拒删反例→登记注销）
- #164 [人工] T1 create 落位与全局实例登记（含 magpie 可见性）

## [0.6.17] - 2026-12-21

### 变更(issues)
 无关联 issue

## [0.7.2] - 2026-12-22

### 变更(issues)
 无关联 issue

## [0.7.3] - 2026-12-22

### 变更(issues)
 无关联 issue

## [0.7.4] - 2026-12-22

### 变更(issues)
 无关联 issue

## [0.7.5] - 2026-12-22

### 变更(issues)
 无关联 issue

## [0.7.6] - 2026-12-23

### 变更(issues)
- #199 [design] CLI 与 Panel 落点：三组新命令 + 19 tab 平铺 vs 插件页注册通道
- #198 [design] 验证面：l3 重放台架扩成「带执行面的 Employee 校验台架」
- #197 [design] 资产分发面统一：4 类资产源 → 1 个 resolver + 1 个 lock 形状 + 一套信任纪律
- #196 [design] Package 目录形态与配置层位：create 白名单 / 授权键派生 / 版本层范围三处对撞
- #195 [design] 装配面：Employee/Workflow 解析与 loadResources 单扫描口 + 授权闸的关系
- #194 [design] 产物闭环：把 4 个「没有生产调用方的缝」接线（捕获→关联→投递→查询）
- #193 [design] 员工系统总纲：三态分离 + 主键选型 + 五个撞名术语

## [0.7.7] - 2026-12-23

### 变更(issues)
- #203 [feature] l3/cases 5 例无执行侧：要做=台架形制重设计，非 5 例补字段
- #202 [feature] 外部 worker 产物采集缺口：派单收口三处无 collect，产物不进引用面
- #201 [design] 分发面 + 验证台架 + Panel（PR-3/4/5：channel/template/employee 命令面 + l3 扩容 + 1 个 Employees tab）
- #200 [design] 员工系统主链：身份与预算面（复用 person/identity/user 槽 + 产物闭环 4 缝 + 装配面）

## [0.7.8] - 2026-12-23

### 变更(issues)
 无关联 issue

## [0.8.0] - 2026-12-23

### 变更(主链)
- 对话回合落票:/v1/chat 默认包进 engine.execInline(kind=chat 回合票+同步收口);config/chat.json 开关(缺文件=开,ticket:false=回滚直答,非法=400 fail-closed);deliver:false 抑制 deliver_report+worker-report 双回推
- 台账归因加 ticket/assignment(purpose=router 口径不变);派生链用 ticket.turn_ref 关联(不挂树,决策#2)
- 插队档:ticket/effects.priority + tick 认领按 (priority desc, id);SubmitInput.priority 只许非负整数(fail-closed)
- worker 受控落票口 POST /v1/tickets(worker 白名单放行+强制票面归属+幂等键 <assignment>:<sha256(text) 前16位>+每票面 60s ≤20 限流);cliToken 在 worker 环境拒读 daemon.secret;ls/show 按票面主体过滤
- workerAllowed 加 /mcp-proxy/ 与 /v1/tickets(修 P0-1:worker 侧 MCP 在真 daemon 必 403)
- 面板默认从列表与统计排除 kind='chat'(?includeChat=1 含);术语「回合票」
- 测试链:新增 chat-ticket-test(34 断言)重写出站守卫与落票双链;mcp-auth/scene-dispatch/trust 路由桩补 runTurn 同形

## [0.8.1] - 2026-12-23

### 变更(issues)
 无关联 issue

## [0.8.2] - 2026-12-23

### 变更(issues)
 无关联 issue

## [0.8.3] - 2026-12-24

### 变更(issues)
 无关联 issue

## [0.8.4] - 2026-12-25

### 变更(issues)
 无关联 issue

## [0.8.5] - 2026-12-25

### 变更(issues)
 无关联 issue

## [0.8.6] - 2026-12-25

### 变更(issues)
 无关联 issue

## [0.8.7] - 2026-12-25

### 变更(issues)
- #229 [plugin] 引用形状/依赖形状双真源未收敛:主仓直读面绕开 plugin-paths.ts ⇒ 主仓升级即断,已就地降级

## [0.8.8] - 2026-12-25

### 变更(issues)
- #230 docs(plugin-market)+发布面: 跨包子路径引用必须走 exports 表(已修) + 文档假引用与假计数已删(防抄回)
- #222 [design] 插件系统规范化 · 总纲与拆单地图（23+5 决策已定 · 12 子单索引）
- #221 [manual-test] 新人 8 步验收：从零写插件并上架（脚手架 → 依赖 → 本地安装 → 能力查询 → 测试 → 上架 → 版本口径 → 声明来源）
- #220 [docs] 文档重写：docs/plugin-dev.md（zh+en，包形态优先）+ 新增 docs/plugin-market.md + skills 仓 plugin-dev 技能
- #219 [design] 市场 monorepo（cospi-agent/marketplace）：pnpm workspace + package.json.cospi 真源 + 脚本生成 marketplace.json + validate 重写
- #218 [design] 模板收敛（templates 仓 + 主仓 template.ts）：只给 版本+链接，声明面不再由模板抄；channelChoices 去 permissions
- #217 [design][单独立项·人工评审] PluginHost 双轨运行时：进程内（缺省）/ bun-isolated 子进程 JSON-RPC + createRemoteApi
- #216 [design] bun 运行时 ① 获取链路：钉版本 + sha256 校验 + 缓存落点 + COSPI_BUN + doctor/面板 5 落点（不进 HOST_CAPABILITIES）
- #215 [design] 插件包形态 ① 主仓装载面：package.json.cospi 单一真源 + 目录/tarball 装载 + 升级回滚重做 + 依赖安全闸
- #214 [design] 一次性票链接 ③ plugin/channel：api.ticket.link/issueLink/trace + OutputContext.link + ChatTurnContext.ticketId + 脱敏开口
- #213 [design] 一次性票链接 ② panel：#link= 与登录票 #ticket= 分键 + ticket-read 只读模式 + ?ticket= 定位票详情
- #212 [design] 一次性票链接 ① core：engine.ticketLinkIssue/Consume + link_session 表 + ticket-read 档（闸签名 pathname→url）+ POST /v1/auth/link
- #211 [design] Plugin SDK ②：两处静默降级改显式失败（manifest_version 不符 / role 非法）+ send/stream opts.context 类型补齐
- #210 [design] Plugin SDK ①：@cospi/plugin 作者/宿主入口拆分 + 运行时面补齐（z/词表/类型/错误码）+ pluginApi 版本轴

## [0.8.9] - 2026-12-25

### 变更(issues)
 无关联 issue

## [0.8.10] - 2026-12-25

### 变更(issues)
 无关联 issue

## [0.8.11] - 2026-12-26

### 变更(issues)
- #239 [design] copilot 会话显示抽象层 + channel 插件落地(修正:CopilotKit = 外部 base 非主仓包;撤销 4 链/2 链/21/20/主名 假想)
- #235 AG-UI 信封 ④：测试链登记面与依赖锁版纪律（ci.yml ↔ ci-test-manifest · marketplace 盲区）
- #234 AG-UI 信封 ③：台架与文档口径（l3 台架 · § 假锚点 · 派生数不抄）
- #233 AG-UI 信封 ②：会话与投递标识层级（sessionKey · docId · turn_ref · once_key）+ 429 与幂等面
- #232 [design] 会话型幂等/流式/降级标识层级(撤销:4 测试链/2 主链/21 id/20 平台名/AG-UI-compatible 均为假想)
- #231 [design] AG-UI 信封支持 ①：channel 对接三面契约 + 测试链登记（子包 vs 内置）

## [0.8.12] - 2026-12-27

### 变更(issues)
 无关联 issue

## [0.8.13] - 2026-12-27

### 变更(issues)
 无关联 issue

## [0.8.14] - 2026-12-27

### 变更(issues)
 无关联 issue

## [0.8.15] - 2026-12-27

### 变更(issues)
 无关联 issue

## [0.8.16] - 2026-12-27

### 变更(issues)
- #250 [fix] 内部消费/探针地址仍写死 127.0.0.1：绑非环回 host 时 CLI 自调与 upgrade 验活全部空转
- #249 [bug] cospi runner health|list 抛未捕获异常：报错说 plugins.json 缺失，实际存在且执行体照跑
- #248 [design] 访问面档位三处判定（rankOfPath / workerAllowed / ADMIN_ONLY）收成 1 张表，与 DENY_PATHS 同哲学
- #247 [design] 单人实例装了多人面：票面自助申请流（self/approval）在 personal/plain 模板里永远空转
- #246 [design] 凭据源收成 2 个：主钥匙 1 把 + 名单 1 份（现在 4 源里 3 条同义，且「谁能进来」无处可查）
- #243 [design] 敏感文件清单缺「清单一致性」出口:SENSITIVE_NAME_RES / .gitignore / AGENTS.md 三份副本已漂
- #242 [bug] 脚手架 .gitignore 与 SENSITIVE_NAME_RES 不同源:引导态/CI 提交面没有密钥硬拦(#42 残留面)
- #240 [panel] 三格缺位收窄:产物投递账读面 / 票树 / 趋势与耗时两列(由 #238 拆出,#236 #237 随行)
- #238 [design] 面板 4 缺位:执行体健康租约 / 成本瀑布 / 产物投递账 / 票树
- #237 [design] tool_history 对外读面 + auditBundle 纳入(调用链第一号前置)
- #236 [design] 面板:决策回放 + 闸门聚合读面(decision_log HTTP 出口 + 归档回查 + 事件聚合)
- #204 docs-051 部署后运行冒烟 checklist（跨仓 + 主仓通用 4 列表）

## [0.8.17] - 2026-12-27

### 变更(issues)
 无关联 issue

## [0.8.18] - 2026-12-27

### 变更(issues)
- #256 [feature] 委托操作档 perm:op.person:<id>（流转/审批/派单按人开洞，默认关）

## [0.8.19] - 2026-12-27

### 变更(issues)
- #257 [feature] OIDC RP 客户端：Discovery / PKCE / state+nonce / JWKS / userinfo / refresh
- #254 [design] 只读面收窄谓词收口为 visibleTo（含 analysis.ts / state.ts 的散写点）
- #253 [design] 委托读权限项 perm:read.person:<id>：ViewScope 从布尔扩成「本人 ∪ 委托集」
- #252 [design] 身份与权限设计稿 v3 落仓：docs/auth-identity-design.md + DESIGN §6 增补

## [0.8.20] - 2026-12-27

### 变更(issues)
- #258 [feature] OIDC 登录会话面 + 身份映射（oidc:<issuer> provider、自动建成员、撤销/碰撞 fail-closed）

## [0.8.21] - 2026-12-27

### 变更(issues)
- #259 [feature] 成员管理面：建人 / 改角色 / 列成员 / 绑身份，角色成为单一真源

## [0.8.22] - 2026-12-27

### 变更(issues)
- #261 [feature] 一人多 key 管理面：按人列表 / 单把吊销 / 单把轮换 / 元数据

## [0.8.23] - 2026-12-27

### 变更(issues)
- #262 [feature] 本机免登录面：环回限定 + 本机票（非环回不挂路由）

## [0.8.24] - 2026-12-27

### 变更(issues)
- #263 [feature] 票面 ↔ 成员档案对齐：签发即校验，角色收窄票面档位

## [0.8.25] - 2026-12-27

### 变更(issues)
- #260 [panel] 登录页 OIDC 主 CTA + 成员管理 UI

## [0.8.26] - 2026-12-27

### 变更(issues)
 无关联 issue

## [0.8.27] - 2026-12-28

### 变更(issues)
 无关联 issue

## [0.8.28] - 2026-12-28

### 变更(issues)
 无关联 issue

## [0.8.29] - 2026-12-28

### 变更(issues)
 无关联 issue

## [0.8.30] - 2026-12-28

### 变更(issues)
- #282 [feat] OutputDoc 增加 doc 级 artifact 引用位，打通产物闭环

## [0.8.31] - 2026-12-28

### 变更(issues)
- #287 [fix] 分发完整性纪律不统一：sha256 与多源降级缺成文边界

## [0.8.32] - 2026-12-28

### 变更(issues)
- #284 [feat] SessionStore 接生产读面（会话五件套可查 + p50/p95）

## [0.8.33] - 2026-12-28

### 变更(issues)
 无关联 issue

## [0.8.34] - 2026-12-31

> 部分自动发布(仅若干包上架),已由 [0.9.0] 取代;真实变更见 0.9.0 条。

### 变更(issues)
- #321 票面主体改名(本次为部分自动发布,被 0.9.0 取代)

## [0.9.1] - 2026-12-31

### 变更(issues)
 无关联 issue

## [0.9.2] - 2026-12-31

### 变更(issues)
- #319 [design] resource_catalog.path 三形混装 + 资产根形参与实参名不一致（#285 的另一半）
- #318 [design] 执行体名册有成员没有选成员的口：dispatch.route 缺输入而非缺层
- #317 [design] 会话状态有两个真源：session_meta/session_event 是无生产调用方的死面（按 DEC-28 整面退场）
- #302 [design] 外部 Executor 接入契约与企业系统集成面
- #300 [feat] 企业模板仓（内网 AssetFeed / MarketplaceSource）
- #290 [design] Employee Manifest 规格收口：Draft 2 的三个分叉落成可执行规格

## [0.9.3] - 2026-12-31

### 变更(issues)
- #298 [test] 干净机完整部署验证（create → start → 派单 → 交付 → 升级 → 回滚）

## [0.9.4] - 2026-12-31

### 变更(issues)
 无关联 issue

## [0.9.5] - 2026-12-31

### 变更(issues)
 无关联 issue

## [0.9.6] - 2026-12-31

### 变更(issues)
 无关联 issue

## [0.9.7] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.8] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.9] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.10] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.11] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.12] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.13] - 2027-01-01

### 变更(issues)
- #301 [feat] 员工维度运行监控与成本分析
- #297 [feat] 员工生成 → 导出 → 导入本地工作区（面板侧闭环）
- #296 [feat] 员工能力组合编辑器（可视化 + 校验 + 预览）
- #295 [feat] 面板新增 Employees 页签与只读读面
- #294 [feat] 员工工作凭据与独立预算桶（落 user 槽 + assignment 归因，不新建记账）
- #293 [feat] 员工生命周期 —— 安装、升级、卸载
- #292 [feat] 员工依赖解析 + 版本/兼容性校验
- #291 [feat] cospi employee export / import —— 员工包的导出与导入
- #283 [feat] ProcessorRegistry.select/dispatch 补一条生产派发链

## [0.9.14] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.15] - 2027-01-01

### 变更(issues)
- #348 [chore] PR #324 复审 6 条收尾：库版本闸 / trigger 形状不合入库 / listTickets 收窄声明 / docs 旧列名 / addressOf 重复 / functions 拼串 + 设计稿假待核条目
- #347 [bug] 面板导出仍是占位：#291 已合入但 exportEmployee 未接，面板导出永远失败（#297）
- #346 [feat] ProcessorRegistry 执行体接线未落地 + 台账 A3 判定失真（#283）
- #345 [feat] deliver 多目标投递收尾：投递侧未接多目标循环 + markArtifactSent() 生产调用方 0 处（#289）
- #289 [feat] deliver 单目标 → 多目标交付，兑现 report_artifact.target 的预留

## [0.9.16] - 2027-01-01

### 变更(issues)
 无关联 issue

## [0.9.17] - 2027-01-01

### 变更(issues)
- #350 fix(cli): OpenAPI spec /v1/admin/employee/export 声明 GET 但路由实为 POST

## [0.9.18] - 2027-01-02

### 变更(issues)
- #351 feat(cli): employee CLI 补齐 list/show/install/upgrade/rollback/uninstall 命令

## [0.9.19] - 2027-01-02

### 变更(issues)
 无关联 issue

## [0.9.20] - 2027-01-02

### 变更(issues)
 无关联 issue

## [0.9.21] - 2027-01-02

### 变更(issues)
- #374 Automation: 主动任务定义与管理

## [0.9.22] - 2027-01-02

### 变更(issues)
- #375 Employee Event Binding: 员工事件绑定与自动分派

## [0.9.23] - 2027-01-02

### 变更(issues)
- #376 Execution Policy: 自主执行权限等级与约束

## [0.9.24] - 2027-01-02

### 变更(issues)
- #378 GitLab Integration: MR 自动审查与持续跟踪
- #377 Reporter Integration: 主动汇报与多目标交付

## [0.9.25] - 2027-01-02

### 变更(issues)
 无关联 issue

## [0.9.26] - 2027-01-02

### 变更(issues)
- #379 Scheduled Automation: 定时任务与周期扫描

## [0.9.27] - 2027-01-02

### 变更(issues)
- #380 Autonomous Follow-up: 员工自主跟进与持续跟踪

## [0.9.28] - 2027-01-02

### 变更(issues)
- #381 Mesh Automation: 跨 COSPI 实例的主动任务委派

## [0.9.29] - 2027-01-02

### 变更(issues)
 无关联 issue
