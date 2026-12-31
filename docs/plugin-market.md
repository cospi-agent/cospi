# 插件市场与分发面

> 本文只写**分发与反查**的形制(装什么、从哪取、怎么验)。运行期 API 面见 `docs/plugin-dev.md`;
> 权限词表的唯一真源是 `packages/core/src/perms.ts`(本文一律写指针,不重抄词表与条数)。

## 1. 两面不是一回事:引用面 ≠ 依赖面

同一批形状词(`file:` / 包名 / `plugins/` 前缀)出现在**两个不同的面**上:

| 面 | 出处 | 语义 |
| --- | --- | --- |
| **引用面** | `plugins.json` 的 `module`、模板 `plugins` 面 | 「这条插件在哪个落点」——用于反查可解析性 |
| **依赖面** | `package.json` 的 `cospi.deps`、`cospi.json` 的 `resolverKeys` | 「这个包需要哪些第三方依赖」——用于装依赖 |

⛔ 把引用面的形状直接喂给依赖面解析 = 一条引用永远 0 命中 = 假引用(静默降级)。
⚠ 同一批形状词出现在两个面:在 `plugins.json` 的 `module`(引用 = 去哪找这份插件)与在 `package.json` 的 `deps`/`resolverKeys`(依赖 = 装哪些第三方包)。⛔ 词形相同不等于同义,形制清单见 `docs/plugin-dev.md` §7。

## 2. 引用面 4 形(`plugins` 面与 `module` 共用一套判定)

1. `plugins/<name>.ts` — 带 `plugins/` 前缀 + 带类型。
2. `plugins/<name>` — 带 `plugins/` 前缀 + 无类型 ⇒ 包形态。
3. `file:<路径>` — 只当市场条目用(⛔ 不是依赖)。
4. 裸名:`@cospi/<name>` 与 `<name>` **同键** ⇒ `@cospi/` 形态优先;`<name>@<version>` 与 `<name>` **同键** ⇒ 先剥版本段。

两条不飞仓外的纪律:

- ⛔ `x.ts` 与 `plugins/x.ts` **同值**(都探主仓 `plugins/` 与 state 目录 `plugins/` 两处),
  ⛔ 不探解析根**根目录**下的裸相对段 ⇒ 否则 `<仓>/x.ts` 这种仓外路径会被当成合法解析。
- 主仓直读链与主链直读链**是两条链**(⛔ 不打包成一条):`join(root, ref)` 与 `join(root, ".cospi", "plugins", …)`
  与 `join(root, "plugins", …)` 三处探序;包形态另走 `node_modules` 单实例反查(⛔ 拿单实例键去拼 4 形)。

`!` 尾缀不参与寻址(解析前先剥):`!<sha256 前缀>` = 完整性校验;`!private` = 主仓自验面 ⇒ **不参与分发**(整树扫跳过 + 点名)。

## 3. 优先级(同键时谁赢)

- `@cospi/<name>` 与 `<name>` 同键 ⇒ 解析到**主仓 `plugins/<name>` 形态**优先于 `@cospi/<name>`(主仓优先)。
- 主仓副本与 state 目录副本同名 ⇒ **state 目录优先**(工程内副本赢)。
- 4 形都 0 命中 ⇒ 调用方必须点名(⛔ 不留静默空清单;`plugins/` 前缀形态不给加 state 根前缀)。

## 4. 依赖安装的安全闸(不引白名单)

`deps` 键:空 / 缺省 = 零运行时依赖 = **离线可装**;写了必须**精确锁版**(`名@版本`)。
`*` / `^1.2.3` / `latest` = 不合规声明 ⇒ 拒(与「通配 ⇒ 502 拒」同源),不是「写漏了」。

- 执行面:注入式 `spawn`(CLI 与测试共用一套),⛔ 不许 `execSync` 直调 shell。
- 工作目录:`--dir <path>` 显式给 ⇒ 绕开 `--cwd` 与 `cwd` 重名导致的「目标目录已有 lockfile ⇒ 直接拒」。
- 参数:`--ignore-scripts` 默认开 + 只装 production 依赖(`--omit=dev` / `--prod`)。
- 上限:单包 200 MiB(⛔ 不做「先解包再试」);`deps` 条数超过 `DEPS_MAX` ⇒ 拒 + 点名。
- 离线:**拒绝安装第三方依赖 + 点名**,⛔ 不是「网络故障自动重试」。

⚠ `@cospi/plugin` 与 `@cospi/core` 不算依赖:插件从 `@cospi/plugin` **取面**,不是把它当第三方依赖再装一份
(那会装出第二个实例 = 行为不可预期;⛔ 不是「少一个供给」)。

## 5. 测试面

- 市场仓 `test/` 下是**逐插件的独立脚本**(`node:child_process` 起 `cospi` 子进程,或 `module.register` + `pathToFileURL` 把 `@cospi/plugin` 指回主仓源码:先 `COSPI_REPO`/`COSPI_ROOT`,缺省同级 `../cospi`)⇒ ⛔ 主仓既没有 `packages/plugin/test/` 目录,`@cospi/plugin` 也没有 `./test` 子路径(它的 `exports` 只有 `.` 与 `./plugin-paths`)。
- `console.mjs`/`webapp.mjs`/`harness.mjs`/`node-sync.mjs` 用 **resolve 钩子**把 `@cospi/plugin` 指回主仓 `packages/plugin/src/index.ts`(先查 `COSPI_REPO`/`COSPI_ROOT`,缺省找同级 `../cospi`),主仓未检出 ⇒ **显式失败**(⛔ 不内联假件、不伪绿);`deepwiki.mjs`/`node-sync.mjs` 另用 `execFileSync` 起真 `git` ⇒ ⛔ 市场仓侧不存在 `@cospi/plugin/test` 这种 import 面。

## 6. 注册表条目形状

`marketplace.json` 条目写 `{name, file, sha256, version, permissions, requires_host, min_core_version, category, verified}`:`file` 两形混用 —— 平铺式 `plugins/<name>.ts` 或目录式 `plugins/<name>/index.ts`(⛔ 别写「全是平铺式」这类绝对计数,市场仓 `plugins/` 与 `marketplace.json` 条数会各自漂移,要数就回市场仓 `ls plugins/` 反查);⛔ 不带 `file:` 前缀,键名也⛔ 不写作 `integrity`/`unpackedSize`。
`integrity` / `unpackedSize` 是 `file` 的**修饰项**(不参与 4 形判别);`source` 只作 `name` 的限定器(不引入新实体)。
⚠ 一份声明散在多处(源码 `export const manifest` / 文件头注释 / 注册表)⇒ 三处会各自漂移,
判别方法见 `docs/dev-workflow.md` 的取证纪律(引用前先回代码反查)。

## 7. 安全闸与注入面

- 依赖注入只有两条缝:`manifest.ts` 的 `packageDeps`(**读** `package.json` 的 `optionalDependencies`/`devDependencies`;`*` 不算)与 `resolverKeys`+`installDeps`(**装**:`--dir <stateDir>` → `--ignore-scripts` → `--omit=dev`;`--cache`/`--prefer-offline`,⛔ `--offline`,离线 = 拒 + 点名)。
- `template.json` 的声明面以 `packages/cli/src/template.ts` 的 `TemplateContract` 为准(`plugins`/`marketPlugins`/`channelChoices`/`overlay`/`envVars`/`target`/`piExtensions`/`skillChoices`/`configTemplates`),⛔ 文档不另立第二套键名清单。

## 8. 分发完整性纪律的三条边界

三种纪律**并存是刻意的**,不是待统一的历史债;缺的是「哪一面用哪条」的成文边界(⛔ 别看到「三种不一样」就动手统一):

| 面 | 纪律 | 为什么是这条 |
| --- | --- | --- |
| 技能(`skillstore.ts` 的 `skillSecurityGates`) | 缺 `sha256` 即拒 = **fail-closed** | 技能是**指示文档**、不执行脚本 ⇒ 没有「装了才能跑」的取舍,来源验不了就不必装 |
| 插件 · 全新安装(`manager.ts` 的 `installPlugin`) | 缺 `sha256` **警告放行** | 本地文件 / 自签插件是常态入口;一刀切拒 = 逼用户绕过这道闸 |
| 插件 · 同名再装与自动升级(`installPlugin` 的 `prior` 分支、`upgradePlugin` 的 `sha256` 不匹配分支) | **硬拒** | 换掉**正在跑**的文件 ⇒ 来源完整性不可验就不许自动换,留旧版继续跑 |
| 多源回落(`marketUrl()` / `listMarketplaceAll()` / `findOnMarket()`) | **允许回落,但必须留痕** | 单源故障不该拖垮其余;静默回落 = 用户以为在用配置源,实际打到了别处 |
| 模板分发源(`template.ts` 的 `findTemplateInFeed()` / `installTemplate()`) | **自建/内网源不可达时拒回落官方源;自建源间降级必留痕** | 模板源并入 `state/sources.json` 多源机制(`AssetFeed` / `MarketplaceSource`),内网仓零外网访问;安装/更新过四道安全闸(敏感文件/明文密钥/路径穿越/symlink)后落位 `bundles/templates/<name>` |

- ⛔ 警告文案不许出现「可放心升级」这类暗示:首装放行与升级拒绝是**两条纪律**,糊成一条等于把 fail-closed 那半边悄悄降成警告。
- 回落留痕的落点 = `InstallResult.warnings` / `UpgradeResult.warnings`(CLI 打印它,面板插件面回传它)⇒ 新增「静默源」时先问这条有没有出现在输出上,再问要不要另立台账。
- 当前生效源的可查面 = `listSources()` / `marketUrl()`(配置面)+ `listMarketplaceAll()` 的 `sources[].ok`(一次拉取的实际结果)。

## 9. 跨仓形状对账(market ↔ template)

- 市场仓 `marketplace.json` 登记**发布形态**(装哪份包);模板仓 `templates.json` 的 `plugins` 面登记**预装形态**(装哪份包 + 什么运行期条件)。⇒ 两边都只记**主链条目**:市场仓条目的 `file` 写 `plugins/<name>.ts`(平铺式)或 `plugins/<name>/index.ts`(目录式)+ 另带 `sha256`/`version` 两键;模板仓 `plugins`/`marketPlugins`/`channelChoices` 的引用写 `{kind, ref, version?}`,`ref` 沿同一套形状词(⛔ 少认一种 = 静默装不上)。
- ⛔ 模板仓**没有 `plugins/` 目录**(只有 `config/` + `soul.md` + `AGENTS.md` + `.env.example` + `template.json`);市场仓 `plugins/` 装的是**发布产物**,⛔ 不是主仓 `plugins/`(那里只剩 `console.ts` + `webapp.ts` ⇒ 引用主链 = `file:` 或 `<name>@<精确版本>`,⛔ 不是 `plugins/x` 相对段)。
- ⛔ 别在模板仓 `plugins/*` 的 `file:` 后**重复**加 `!` 段(形状已含 `@版本` ⇒ 再加是双重标记)。
- ⛔ 模板仓不引 `@cospi/*` 具体实现 ⇒ 要主链就引 `<name>@<精确版本>`;运行期条件用 `requires_host`(⛔ `requires` 只是依赖声明,给不出可解析的形状词 ⇒ 运行时 4 类形态全 0 命中 = 静默空跑)。

模板仓侧的对账入口:`/Users/wuyiwei/Projects/templates/check.mjs`(⛔ 模板仓**不是 pnpm monorepo** ⇒ 那边没有 `pnpm install --frozen-lockfile` 这一步)。
