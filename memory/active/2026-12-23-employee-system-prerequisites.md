---
name: employee-system-prerequisites
description: 数字员工系统 6 项「待决前提」的核对结论（3 条是假引用）+ 执行侧两条缝为什么不并 + 四处白名单的真实构成
metadata:
  type: project
---

2026-12-23 把 `docs/employee-system.md` §9 的 6 项待决前提逐条反查 `packages/*/src` 后的结论。**动手前重新反查**，这些是派生数、会腐。

- **`VersionStore` 不是僵尸缝**（假引用）：`engine.ts` 的 `host.asset.stamp()` 会注入 `DirVersionStore`，`evolve.ts` 也把 `assetManifestStamp` 喂 `checkAssetStamp`（自进化基线档）。只有 `SessionStore` 真的零生产调用方 ⇒ 二者必须分开写，别再并列。
- **`artifactRef` 不是 0 命中**（假引用）：采集面 + 关联面都在（`assets/capture.ts` 写引用、`artifactlink.ts` 有读端 `auditArtifactLinks`）。缺的只是「文档**携带**引用位」，不是「引用概念缺失」。
- **`identity` 表没有 `kind` 列、`Principal` 也没有**（假引用），但有 `Principal.assignment` 侧车 ⇒ 员工票可走 worker 档 + 每 workspace 一票（4 段 `sessionKey` 不扩段），不必扩枚举。
- **执行侧两条缝并存，别再叠第三条**：`ProcessorRegistry.dispatch`（kind 路由，生产链零调用方）⇄ `FunctionDef → pickRunner → RunnerLike`（`cospi fn invoke` + 对话回合在用）。数字员工派发选**后者**（走 `functions/` 抽象）。`FunctionDef` 只是描述符，`run` 由 `FunctionDefProvider.load` 注入，`executor?: string` = kind 名（`local`/`ssh`/`docker`，**`shell` 不在枚举**）⇒ 台架 case 若要加 `executor` 字段必须填现有 kind，否则 = 第 6 种执行体形态 + 违反 §2 平台中立 ⇒ 所以选 functions 抽象。
- **`resolverRefPath` 不是「物理路径 → 资源 id」的反查**：它解析**引用串**（4 个缺省 handle = `env:` / `cospienv://` / `sha256:` / `gitsha1:`）。路径反查在 `grants.ts` 的 `idForPath`，且它按 `catalog.type` 反查、**不按目录名字符串** ⇒ 往引用形态的词表里塞目录名 = 产生永不命中的分支（死重量）。
- 四处白名单互不重合 = `TOP_LEVEL_WHITELIST` / `EXTRA_OVERLAY_DIRS` / `VERSIONED_DIRS` / `TEMPLATE_PROTECTED`。2026-12-23 已把 `functions` + `tests` 拉进 `VERSIONED_DIRS`、`functions` + `tests` + `bundles` 拉进 `TOP_LEVEL_WHITELIST` ⇒ 三处词表覆盖面对账（`TEMPLATE_PROTECTED` 是文件名单，与目录白名单不同维度）。
- 主键形状写文档前先读建表句：`session_meta` = 单列 `assignment`、`session_event` = `(assignment, seq)`、`router_message` = `(session_id, seq)`；410 只属拉取 HTTP 面，会话层防双写是 `assertGeneration` 抛错 + `sessionHot` 冷却 ⇒ 「410 拒写」写在会话层 = 误记。
