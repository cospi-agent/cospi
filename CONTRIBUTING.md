# Contributing

## 开发环境

- Node ≥ 23.6（repo 以 24 为 CI 版本），pnpm 12（`corepack enable`）。
- `pnpm install` → `npx tsc --noEmit` 全绿是起点；运行时不需要构建（源码 TS 直跑），发布产物才走 `node tools/build-packages.mjs`。

## 测试约定

- 测试都在 `tools/*-test.mjs`：零网络、确定性、临时目录夹具、不碰用户 home。新增测试**必须**登记进 `.github/workflows/ci.yml`（`tools/ci-test-manifest.mjs` 会强制核对）。
- 跑单个：`node tools/template-test.mjs`；跑全套参照 `ci.yml` 的 typecheck job 顺序。
- 内置插件（`plugins/*.ts`）改动后：`node tools/stage-builtin.mjs` 落盘，`node tools/stage-builtin.mjs --check` 必须绿（与 `packages/cli/builtin/` 字节一致）。
- 行为变更：补/改对应测试；纯重构（改名/移动/签名不变）只跑静态检查即可。
- 活体/集成测试（`acl-test`/`exec-live-test` 等）自带临时 `cospi.json` 夹具——daemon 启动是 fail-closed 形态（缺 manifest 报错是预期行为，见 #53 非目标）。

## 发布流程(数字 semver + 日期 Release + diff 自动发布)
- **npm 包版本**:标准数字 semver,`PUBLISH_ORDER`(`tools/publish-order.mjs`) 中的 `@cospi/*` 包**锁步同版**(单一真源,`tools/version-test.mjs` 把关;包清单见 `docs/capabilities.generated.md#packages`,不手抄包数)。
- **GitHub Release / tag**:**日期名** `vYYYY.MM.DD[.N]`。
- 合入 main 且 `packages/**` 有 diff → `auto-release` 自动 patch+1、打日期 tag、**CHANGELOG 追加变更(含已关 issues 清单)** → `publish.yml` 按依赖拓扑序发 npm(core→…→cli)+ 建 Release(标题带 npm 版本、正文=CHANGELOG 段落、附装机 tarball)。
- 手动干预:`node tools/bump-version.mjs --bump|--set <v>` 后照常打 tag;`[skip-release]` 跳过自动发布。
- 不做各包独立版本:工作区包强耦合,独立发版会制造「消费方已发、依赖未上架」的安装窗口(ETARGET)。

## 提交规范

- 主题行：简短祈使句 + issue 引用（`fix: xxx (#54)` / `feat: … (#50)`）；正文写「动机/改动/验证」，验证必须是你真实跑过的命令与结果。
- 不提交任何真实凭据、用户目录绝对路径、调试残留（`console.log` 除日志面前后一致外勿加）。
- 内置插件与模板权限以 `plugins/*.ts` 实际调用面 / `marketplace.json` 声明为准（见 `tools/template-test.mjs` 的 `BUILTIN_REQUIRED` 期望表）。

## Issue / PR 格式

- Issue 走 `.github/ISSUE_TEMPLATE/` 模板：bug 需复现步骤、期望、环境与日志；feature 写背景/方案/验收/非目标（保持可验收可拆解）。
- 安全漏洞走 [SECURITY.md](SECURITY.md) 私密渠道，不要开公开 issue。
- PR 描述关联 issue，填写必填的「文档影响」（`docs:impact` 或带理由的 `docs:none`），勾过自检清单（tsc / 相关测试 / `gen-capabilities --check` / `stage-builtin --check` / 无凭据）。

## CI 自检与阈值

| 检查 | 阈值 | 位置 |
| --- | --- | --- |
| 密钥扫描（gitleaks，开源免账号） | 检出 0 条，任何泄漏即 fail | `ci.yml` `secret scan` 步 |
| 依赖审计（`pnpm audit --prod`） | high/critical 即 fail（`--audit-level=high`） | `ci.yml` `dependency audit` 步 |
| 版本一致性（`tools/version-test.mjs`） | 各 `packages/*/package.json` 版本必须单一真源 | `ci.yml` |
| 内置插件字节一致（`stage-builtin --check`） | 漂移即 fail | `ci.yml` |
| PR 文档影响门禁（`tools/docs-impact-gate.mjs`） | 改 `packages/*/src/**` 未改 `docs/**` 且无有效 `docs:none` 即 fail | `ci.yml`（PR 事件） |
| 能力生成物一致性（`tools/gen-capabilities.mjs --check`） | `docs/capabilities.generated.md` 与代码真源漂移即 fail | `ci.yml`（`gen-capabilities-test.mjs`） |

## 发布流程（维护者）

1. 版本号只改 `packages/*/package.json`（单一真源，`tools/version-test.mjs` 校验一致；带 `v*` tag 的 CI 会核对 tag 与包版本一致）。
2. 更新 `CHANGELOG.md` 对应段落 → 打 tag `v0.3.0`（预发用 `v0.3.0-rc.1`，会以 npm dist-tag `next` 发布）推送。
3. `publish.yml` 自动：`tsc` → `build-packages.mjs`（dist 产物 + 清单改写）→ `npm publish --dry-run` 预检 → 幂等发包（含 provenance）→ 创建 GitHub Release。
4. 文档站随 `docs/**` 变更由 `docs.yml` 部署到 GitHub Pages（`https://cospi-agent.github.io/cospi/`）。

npm token 走 GitHub Secrets（Environment `NPM_TOKEN`，automation 权限）；**绝不**提交到仓库。
