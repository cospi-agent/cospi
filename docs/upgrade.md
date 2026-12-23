# 数据迁移与更新

cospi 的全部数据收敛在**一个目录**（state 目录）：迁移=搬目录，更新=换代码重启，schema 变更=开机自动补。本文是三件事的完整手册。

## 1. state 目录解剖（唯一数据单元）

解析顺序：`COSPI_HOME=/path/to/state`（绝对路径，任意位置）→ **cwd 往上最近一个含 `cospi.json` 的目录**（`cospi create` 留下的落点标记）→ 兜底 `<cwd>/.cospi`。⇒ `cospi create` 建在哪，state 就在哪；只有"在没有 `cospi.json` 的目录树里裸跑"才会兜到 `.cospi/`（真源 = `packages/cli/src/manifest.ts` 的 `resolveStateDir`）。

```
state/
├── cospi.db          # sqlite：工单/台账/事件/wiki 索引/effects/身份——一切账目
├── gw.json              # 模型网关配置（端点/keys/port/tier）
├── principals.json      # 令牌→用户/预算（可选）
├── oauth.json           # OAuth 资源服务器配置（可选）
├── approval-templates.json  # 审批模板（可选）
├── executors.json       # 外部执行体名册（可选）
├── triage.json          # 主动性/排障行为配置（可选）
├── plugins.json      # 插件装载清单
├── daemon.pid           # daemon 进程号（运行时）
├── otlp.json            # OTLP 出库配置（可选；otlp.cursor.json=出库游标，随迁移走）
├── magpie.json          # magpie agent 托管覆盖（~/.cospi/magpie.json；可选，断开即无）
├── skills/              # 技能文件（自进化写入）
├── plugins/             # 用户插件（本地/市场安装，随 state 迁移）
├── wiki/                # wiki 文件行（生成侧待插件）
└── workers/<ticket>/    # 每票工作目录 + session JSONL（超期自动回收）
```

**迁移口径**：`cospi.db` + 配置文件 + `skills/`、`wiki/`、`plugins/`（若装了插件）是一体的；`workers/` 是过程产物（丢了不影响账目，报告在库里），**且不进备份包**——会话 transcript 里可能带明文密钥，随包外流等于密钥二次扩散；`daemon.pid` 永远不搬。

## 2. 备份 / 还原 / 换机迁移

```bash
cospi stop                 # 先停 daemon（备份工具会强制检查，运行中拒绝）
cospi backup               # → cospi-backup-<日期>.tar.gz（state 目录整包）
cospi backup /tmp/b.tgz    # 指定文件

# 换机 / 新目录：
export COSPI_HOME=/new/place/state
cospi restore /tmp/b.tgz   # 解到 state 目录（已有数据需 --force）
cospi doctor               # 自检：schema/配置/库状态一行行过
cospi start
```

- `backup`/`restore` 都在 **daemon 停止时**才执行（防撕裂快照）；运行中会报错并 exit 1。
- 还原到已有数据的目录必须显式 `--force`（防手滑覆盖）；建议先 `mv state state.bak` 再还原。
- 手工等价：`tar -czf b.tgz -C <state的上一级> <state目录名>`；还原 `tar -xzf b.tgz -C <同一上一级>`。

## 3. 版本更新（发布态：一条 `cospi upgrade`）

用 `npx @cospi/cli create` 建的工程（npm / pnpm / yarn / bun 安装态），升级只有一条命令：

```bash
npx @cospi/cli@latest upgrade          # 升到最新（全部 @cospi/* 锁步对齐）
npx @cospi/cli@latest upgrade 0.5.0    # 指定版本；给旧版本号 = 降级，走同一条安全流水线
npx @cospi/cli@latest upgrade --dry-run # 只打印计划（包 diff / 受管文件 / 插件提示），零写入
cospi upgrade status                  # 只读体检：各包版本 / 锁步 / 受管文件漂移 / 迁移账
```

流水线六步（主仓自验直读链逐条验收，均离线零网络：`tools/marketresolve-test.mjs` 主链解析/链判 4 道闸/数据面比对双反例，`tools/plugin-module-test.mjs` 模块形制，`tools/plugin-upgrade-test.mjs` 插件升级面。注：`tools/upgrade-test.mjs` 已在 `a0aafcc` 删除 = 不存在，`docs/` 里剩下的命中都在 `dist/` 构建产物里 ⇒ 旧引用作废）：

| 步骤 | 做什么 |
| --- | --- |
| ① 预检 | 识别包管理器（lockfile 优先）；扫出全部 `@cospi/*` 依赖；在 registry 校验目标版本锁步可用；cospi 源码仓内拒绝执行（那是 `git pull && pnpm install` 的世界）；git 工作区脏只告警不覆盖 |
| ② 计划预览 | 打印 `旧版本 → 新版本`、将换新的受管文件、用户改写保留的文件、市场插件/技能提示；`--dry-run` 在此退出 |
| ③ 停服快照 | daemon 在跑先停（Windows 文件锁）→ `runtime/upgrade-backups/pre-<旧版本>-<时间戳>.tar.gz` 落快照（不进 git、不进后续备份） |
| ④ 锁步安装 | `package.json` 全部 `@cospi/*` 一次改写为**精确版本** + `overrides` 钉传递依赖（§3.1）→ 装一次；失败按字节复原 `package.json`/lockfile 并退出 |
| ⑤ 受管重放 | 以**新装 CLI** 的 builtin 重放 `plugins/webapp.ts`、`plugins/console.ts`、`AGENTS.md`、`skills/*`、`config/mcp.json`：hash 与 `config/managed.json` 基线一致才覆盖，用户改过的一律保留并在报告点名；`migrations/` 钩子按序幂等执行 |
| ⑥ 试跑验活 | 拉起新 daemon → 零模型探针：`/admin/health` 版本身份 = 目标版本 + `cospi doctor` 无 error + `@cospi/*` 四层版本一致。任一不过 → 自动回滚（停新版 → 复原 `package.json`/lockfile/受管文件 → 重装旧版 → 重新验活），打印 `rolled back to <旧版本>`，**命令仍以非零退出码返回** |

常用开关：`--yes`（非交互，CI / 脚本）、`--no-restart`（不自动重启 daemon）、`--no-backup`（跳过快照，不建议）、`--skip-plugins`（不提示市场插件/技能）、`--json`（机器可读：版本前后、回滚状态、耗时、告警）。

就绪判据：`doctor` 无异常 + `cospi ls` 能列出历史工单 + 面板能打开。

### 3.1 依赖锁版（lockfile 纪律）

- `create` 与 `upgrade` 写入的 `@cospi/*` 与工具链依赖都是**精确版本**（`0.5.0`，不带 `^`/`~`），并以 `overrides`（yarn 为 `resolutions`）把 `@cospi/*` 传递依赖钉到同版；`.npmrc` 开 `save-exact=true`。
- **lockfile 入库、别删**：`package.json` 声明 / `overrides` / lockfile / `node_modules/<pkg>/package.json` 四处版本必须一致。`cospi doctor` 与 `cospi upgrade status` 校验一致性，单包漂移、lockfile 被改/丢失都直接报错（fail-closed），绝不静默重算。
- 想只升某一个包也会被 `overrides` 钉住——统一走 `cospi upgrade`；第三方依赖升级走「显式改 `package.json` + 重生成 lockfile 的 PR」。

### 3.2 源码开发更新（非安装态）

```bash
git pull
pnpm install               # lockfile 与 package.json 不一致时先 pnpm install --lockfile-only 再提交
pnpm install --frozen-lockfile   # CI 口径:锁文件不一致直接失败
```

## 4. schema 迁移保证（为什么更新不需要手工迁数据）

- **开机自动、只增不改**：每次打开数据库自动跑迁移——`ALTER TABLE ADD COLUMN` / `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX`，全部幂等，已存在的跳过。你永远不需要手写 SQL 迁移。
- **不删不改语义**：升级不会删列、不会改列含义、不会动已有行。旧版本读新库会忽略多出的列（向下兼容一个版本以上）。
- **不可逆变更不存在**：所有迁移都是加法；唯一"删除"是 `workers/` 超期会话回收（`COSPI_GC_DAYS`，默认 30 天，0=关闭），它只清过程产物，账目永不清。
- **验证**：升级后 `cospi doctor` 显示 `schema auto-migrated ✓`，`cospi usage` 台账数字与升级前一致即迁移成功。

## 5. 回滚

**首选：降级也是一条命令**（复用 §3 的同一条安全流水线）：

```bash
npx @cospi/cli@latest upgrade <旧版本>   # 停服 → 快照 → 锁步装回旧版 → 受管重放 → 验活
```

手工兜底（装不上、或只想搬数据）：

1. `cospi stop`
2. 换回旧版代码（`git checkout <旧 tag>` + `pnpm install`，或 `npx @cospi/cli@<旧版本> …`）
3. **state 目录不动**——迁移是加法，旧代码照读（多出的列被忽略）
4. 若怀疑数据问题：`mv state state.bak && cospi restore <升级前备份>`（升级快照在 `runtime/upgrade-backups/`）

黄金法则：**升级前 backup 一次**（`cospi upgrade` 默认就做），任何意外都能回到那一刻。升级试跑失败且已应用不可逆迁移时不会自动回滚，命令会打印 `cospi restore <快照> --force` 指令，照做即可。

## 6. 常见迁移场景

| 场景 | 做法 |
| --- | --- |
| 换机器 | backup → scp → restore（§2） |
| 改 state 位置 | `COSPI_HOME` 指新路径 + restore，或直接 `mv` 目录 |
| 多环境（测试/生产） | 各自独立 `COSPI_HOME`，配置互不串 |
| 只想带账目走 | `cospi.db` 一个文件即可（配置重配更快） |
| 升级后出问题 | §5 回滚（`cospi upgrade <旧版本>`）；`doctor` 指出缺哪份配置 |
| `upgrade` 报试跑失败并已回滚 | 正常防护：报告里 `probes` 列了失败点（version/deps/doctor/health）；改用 `--no-restart` 或旧版本号重试 |
| `doctor` 报锁步不一致 / lockfile 不符 | 有单包漂移或手改过 lockfile（§3.1）：`cospi upgrade` 对齐；缺 lockfile 就 `<pm> install` 生成并提交 |
| 从旧名 mastrapi 迁来 | `mv .mastrapi .cospi`；env 前缀改 `COSPI_*`；配置文件内容不变，schema 照旧开机自动迁移 |
| CF runner 此前部署过 | `wrangler.jsonc` 的 D1 名已随改名为 `cospi-runner`——`wrangler d1 create cospi-runner` 重建，或改回旧名沿用 |

## 7. 故障速查

| 症状 | 原因/动作 |
| --- | --- |
| `doctor` 报 stale pid | 上次异常退出残留，`cospi stop` 清掉即可 |
| 还原后工单是空的 | 还到了错误的 `COSPI_HOME`；看 doctor 打印的路径 |
| 升级后启动报 SQL 错 | 迁移是加法不会发生——多为手动改过库；restore 升级前备份 |
| 面板 401/403 | `principals.json`/`COSPI_TOKEN` 配置生效中（这是特性）；本地测试可暂时移走配置文件 |

## 8. 执行档隔离等级（升级须知）

**L0 = 同 UID 受信任务环境**：worker 与宿主同用户运行，无内核级隔离，凭据与文件系统对执行体可见；L0 不宣称任何隔离边界，不可信代码请用 L1（VM）。升级/迁移后默认执行档不变——若历史任务里有不可信来源，确认它们跑在 `--sandbox`（L1 [quicksand](https://github.com/microsoft/quicksand) 硬件隔离 VM）而非 L0。
