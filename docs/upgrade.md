# 数据迁移与更新

cospi 的全部数据收敛在**一个目录**（state 目录）：迁移=搬目录，更新=换代码重启，schema 变更=开机自动补。本文是三件事的完整手册。

## 1. state 目录解剖（唯一数据单元）

默认 `.cospi/`（相对仓库根），可用 `COSPI_HOME=/path/to/state` 换到任意位置（绝对路径）。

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
├── skills/              # 技能文件（magpie 分发/自进化写入）
├── plugins/             # 用户插件（本地/市场安装，随 state 迁移）
├── wiki/                # wiki 文件行（生成侧待插件）
├── workers/<ticket>/    # 每票工作目录 + session JSONL（超期自动回收）
└── magpie/              # magpie 分发的应用状态（providers/mcp/applied）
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

## 3. 版本更新

```bash
cospi stop
git pull                      # 或解压新版代码
pnpm install                  # 依赖有变才需要
cospi start                # 开机即自动迁移 schema（见下）
cospi doctor               # 自检
```

就绪判据：`doctor` 无异常 + `cospi ls` 能列出历史工单 + 面板能打开。

## 4. schema 迁移保证（为什么更新不需要手工迁数据）

- **开机自动、只增不改**：每次打开数据库自动跑迁移——`ALTER TABLE ADD COLUMN` / `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX`，全部幂等，已存在的跳过。你永远不需要手写 SQL 迁移。
- **不删不改语义**：升级不会删列、不会改列含义、不会动已有行。旧版本读新库会忽略多出的列（向下兼容一个版本以上）。
- **不可逆变更不存在**：所有迁移都是加法；唯一"删除"是 `workers/` 超期会话回收（`COSPI_GC_DAYS`，默认 30 天，0=关闭），它只清过程产物，账目永不清。
- **验证**：升级后 `cospi doctor` 显示 `schema auto-migrated ✓`，`cospi usage` 台账数字与升级前一致即迁移成功。

## 5. 回滚

1. `cospi stop`
2. 换回旧版代码（`git checkout <旧 tag>` + `pnpm install`）
3. **state 目录不动**——迁移是加法，旧代码照读（多出的列被忽略）
4. 若怀疑数据问题：`mv state state.bak && cospi restore <升级前备份>`

黄金法则：**升级前 backup 一次**，任何意外都能回到那一刻。

## 6. 常见迁移场景

| 场景 | 做法 |
| --- | --- |
| 换机器 | backup → scp → restore（§2） |
| 改 state 位置 | `COSPI_HOME` 指新路径 + restore，或直接 `mv` 目录 |
| 多环境（测试/生产） | 各自独立 `COSPI_HOME`，配置互不串 |
| 只想带账目走 | `cospi.db` 一个文件即可（配置重配更快） |
| 升级后出问题 | §5 回滚；`doctor` 指出缺哪份配置 |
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
