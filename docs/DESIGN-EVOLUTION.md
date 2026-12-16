# cospi 演进与生态设计附录（§51–§55，2026-12-16 落地与规划）

> 本文件承接 [DESIGN.md](./DESIGN.md)（§0–§50），记录 2026-12-15 至 2026-12-16 主仓收缩、生态分仓、L2 平台中立化、本地 ACP 入口、发布管线以及升级与全链路锁版（#72/#73）的正式架构裁定。

---

## 51. 生态分仓与主仓收缩（#50 / #57 / #59 / #60 / #63 / #66）

为防止主仓膨胀并保持核心零具体产品名，cospi 按职责拆为四个协作仓库：

| 仓库 | 定位 | 守卫脚本 |
| --- | --- | --- |
| `cospi-agent/cospi` | 执行内核、ModelGW、Engine、Router、PluginHost、CLI、MCP 窄门与最小内置插件（`webapp` / `console`） | `tools/concept-audit.mjs`、`tools/release-pipeline-test.mjs` |
| `cospi-agent/marketplace` | 官方插件市场（IM 薄渠道、同步/归档插件、L2 厂商 Runner、多机协同插件） | `tools/validate.mjs`（sha256 + 分类 + verified + 中英 README 对账） |
| `cospi-agent/skills` | 官方只读 Skill 商店（纯 `SKILL.md` 指示文档，禁止脚本与明文密钥） | `tools/validate.mjs`（整目录 `dirHash` sha256 + 密钥拦截） |
| `cospi-agent/templates` | 官方 Starter Kit 模板索引仓（受四道安全硬闸约束的叠加层） | `check.mjs`（白名单 + 路径穿越 + 凭据红线） |

- **主仓插件面收缩（#63）**：`plugins/` 只保留 `webapp` 与 `console`；`archive / feishu / qqbot / github-sync / github-mr / knowledge-sync` 及厂商算力后端迁至 `marketplace`，经 `npx @cospi/cli plugin install <name>` 按需安装。
- **MCP 接入裁定（#60）**：cospi 不自建 MCP 商店，对外仅维护四工具 stdio 门面 `@cospi/mcp`；外部 MCP 客户端推荐经 magpie 接入；需要反向从本地 drop 目录同步资源 bundle 时，另行显式安装 `@cospi/magpie-plugin`（两者职责分离）。
- **Skill 商店与 Starter Kits 联动（#59/#66）**：`cospi create --template personal|team` 通过 `skillChoices` 从官方商店按名预选并写 `config/skills.lock.json`；安装期强制校验整目录 sha256（fail-closed）。

---

## 52. L2 平台中立 Runner、固化函数与本地 ACP 入口（#64 / #67）

- **L2 去厂商化（#64）**：主仓移除厂商专属 CLI（如 `cospi cf`），统一抽象为平台中立的 `functions/` 资产契约与 `cospi fn / runner` 命令；厂商执行后端（如 Cloudflare / `mesh-runner`）作为 `marketplace` 的 `runners` 插件按 `ephemeral` / `deployed` 能力档位接入。
- **本地 ACP 薄通道（#67）**：`cospi acp` 提供 ACP v1 stdio 适配器供本机 IDE / Coding Agent 接入本机 daemon。**硬边界**：ACP 仅限本地 stdio 回环，不扩展为远端协议；跨机协同统一走 `agent-mesh` 插件与异步信封模型（#52）。

---

## 53. 插件装载边界与热重载（#68 / #69）

- **发布包三层解析（#69）**：`@cospi/<name>` 与包名引用的 `module` 装载按「随包 `builtin/` 与 `stateDir/plugins/` → 项目 `node_modules`（`createRequire(stateDir)` 锚定）→ fail-closed 可行动报错」三层执行，绝不回退读取源码仓路径；确保 Windows 与纯 npm 安装态行为一致。
- **单插件重载与资源回收（#62 / #68）**：`Engine.onEvent` / `PluginApi.onEvent` 返回退订函数并由 `PluginHost.stop` 统一回收；开发期插件热重载对齐 Cordis 风格生命周期，失败回滚且不拖垮 daemon。

---

## 54. 发布管线可靠性（#70 / #71）

- **双轨版本语义**：11 个 `@cospi/*` npm 包采用数字 semver 锁步 `patch+1`；GitHub Release 与 tag 采用日期名 `vYYYY.MM.DD[.N]`。纯文档提交加 `[skip-release]` 跳过发版。
- **拓扑序单一真源**：`tools/publish-order.mjs` 定义 `PUBLISH_ORDER`（`core` 优先、`cli` 末位），dry-run 预检、实际发布循环与发布后 11 包完整性终检共用同一清单。
- **原子性与防重**：`auto-release.yml` 具备并发互斥、`v[0-9]*` diff 基准、`git push --atomic` 原子推送以及显式 `gh workflow run publish.yml --ref "$TAG"` 触发；发布管线不变量由 `tools/release-pipeline-test.mjs` 守卫。

---

## 55. 升级系统与全链路依赖精确锁版（#72 / #73，规划中）

- **一键安全升级（#72，`npx @cospi/cli@latest upgrade`）**：参考 Astro（多包锁步对齐）、Nx（两阶段 `--dry-run` 可审查计划）与 OpenClaw（试跑验活 + 失败自动回滚）三者实践，串联既有原语：`preflight → 计划预览 → 停服与快照备份 → 锁步更新 → applyManagedFiles 重放受管文件 → 零模型调用健康探针（/admin/health + doctor）与失败自动回滚（仍返回非零退出码）`。
- **全链路依赖精确锁版（#73）**：
  1. 主仓各 `packages/*/package.json` 第三方依赖去 `^`/`~` 写精确版本，CI 强制 `pnpm install --frozen-lockfile`；
  2. `tools/build-packages.mjs` 将 `workspace:*` 改写为精确版本，发布终检拦截任何范围声明；
  3. `cospi create` 生成工程的 `@cospi/*` 与第三方 devDependencies 全部写精确版本，加 `overrides` 钉传递依赖、`.npmrc` 开启 `save-exact=true`、lockfile 随初始 commit 入库；
  4. `cospi doctor` 与 `cospi upgrade status` 同时校验 `@cospi/*` 四层一致与第三方依赖树同 lockfile 一致。
