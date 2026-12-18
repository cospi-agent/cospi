# Changelog

本文件按 [语义化版本](https://semver.org/lang/zh-CN/) 记录；细节与动机见各条目引用的 issue。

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
