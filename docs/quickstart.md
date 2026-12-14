# 快速上手

从零到第一条任务 5 分钟。跑通后按需跳：[接入测试指南](./integration)（8 个接入点逐一验证）、[配置手册](./config)、[CLI 参考](./cli)、[数据迁移与更新](./upgrade)。

## 1. 安装与配置（2 分钟）

```bash
git clone https://github.com/cospi-agent/cospi && cd cospi
corepack enable && pnpm install

mkdir -p .cospi
cp docs/gw.example.json .cospi/gw.json   # 填你的 OpenAI 兼容端点 + key（key 可写 env:变量名，密钥不落盘）
```

`gw.json` 三件事：`port`（默认 3470）、`providers`（端点+key，一个 key 一归属分账；key 支持 `env:VAR` 引用，见 [配置手册 · 密钥不落盘](./config#密钥不落盘env-引用)）、`tiers`（router=对话主模型，aux=廉价判别模型）。字段详解见 [配置手册](./config#gwjson-模型网关必需)。

## 2. 启动与验证（1 分钟）

```bash
node packages/cli/src/main.ts start     # 启动 daemon
node packages/cli/src/main.ts doctor    # 自检：一行行确认就绪
```

`doctor` 全 ✓ 后：

- **面板**：浏览器开 `http://127.0.0.1:3470`——shadcn 任务看板（阶段分列、票卡耗时/用量、详情抽屉、事件·触发·用量表、预算水位）+ wiki + 聊天一页看全
- **资产**：`cospi assets put <key> <file>` 捕获 AI 临时产出/网页归档（S3 形面，过期自动归档清理，详见 [命令手册](./cli#资产)）
- **第一条任务**：`node packages/cli/src/main.ts submit "整理这个仓库的结构并写一页摘要" --user me --channel cli`
- **看结果**：`node packages/cli/src/main.ts ls` → `cospi show <ticket>`（时间线/归属/台账/报告）

> 鉴权默认即开：CLI 自动携带本机 `daemon.secret`（0600，启动即生成），同机其他进程拿不到——面板登录填该文件内容。对外服务/共享：启动前 `export COSPI_TOKEN=<token>`（共享票）；给具体的人发令牌走 `principals.json`（见 [配置手册](./config#principalsjson-令牌与预算可选)）。

## 3. 常用命令（30 秒）

```bash
cospi chat "现在有什么工单？"          # Router 对话（可直接派单）
cospi usage                           # 台账：user×channel×purpose×class×transport
cospi wiki "架构"                     # 检索（wiki + 外部知识源同索引）
cospi stop                            # 停
```

完整命令表见 [CLI 参考](./cli)。

## 4. 按需接入

| 我要… | 去哪 |
| --- | --- |
| 接 magpie / 任意 MCP 客户端 | [接入指南 §2](./integration#2-magpie-任意-mcp-客户端) |
| 接飞书/Notion 知识源 | [接入指南 §3](./integration#3-知识源飞书notionmcp-复用) |
| 接 GitHub issue 派单/回写 | [接入指南 §4](./integration#4-github-issue-双向同步) |
| 多人使用/隔离/审计 | [接入指南 §5](./integration#5-身份与隔离多委托人) |
| 自己写插件 | [插件开发指南](./plugin-dev) |
| 备份、换机、升级 | [数据迁移与更新](./upgrade) |

## 5. 测试与反馈

接入测试按 [接入指南](./integration) 逐点验证；发现问题开 issue（模板在指南末尾）——带 `cospi doctor` 输出 + 复现命令 + `cospi show <ticket>` 时间线最快定位。

**升级很简单**：`stop → git pull → pnpm install → start`，schema 开机自动迁移（只增不改）；保险起见先 `cospi backup`。详见 [数据迁移与更新](./upgrade)。
