# @cospi/magpie-plugin

cospi 插件：**magpie 资源分发**——magpie 把资源 bundle（providers / skills / MCP 配置）放进 drop 目录，本插件按 version 变更施加到 cospi。职责分界：magpie 管「有哪些资源」，cospi 管「谁能用」。

独立发包：`npm i @cospi/magpie-plugin`（零运行时依赖，TypeScript 直跑，Node ≥ 23.6）。

## 安装与注册

```bash
npm i @cospi/magpie-plugin   # 或 pnpm add @cospi/magpie-plugin
```

`<stateDir>/extensions.json` 加一条：

```json
{
  "module": "@cospi/magpie-plugin",
  "name": "magpie-plugin",
  "enabled": true,
  "permissions": ["cron"],
  "config": {
    "drop_dir": "/path/to/magpie/inbox",
    "interval_s": 300,
    "tier": "personal"
  }
}
```

重启 daemon 即生效（启动即追平一次）。

## Bundle 契约

`drop_dir/bundle.json`：

```json
{
  "version": "2026-12-14.1",
  "providers": { "personal": { "...": "个人档 provider 配置" }, "enterprise": { "...": "企业档" } },
  "skills": [{ "name": "greet", "file": "files/greet.md" }],
  "mcp": { "mcpServers": { "some-server": { "command": "..." } } }
}
```

- **providers**：按 `tier` 整档写入（personal=magpie 出口 / enterprise=公司网关，只差配置零代码分支）。
- **skills**：复制进 skills 目录（断硬链，cospi 独占写；源 hash 未变不覆盖，保住自进化改写；version 未变=整体 no-op）。
- **mcp**：servers 逐个合并（本地私有 server 保留，同名以 bundle 为准）。

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `drop_dir` | 必填 | bundle 目录 |
| `interval_s` | 300 | 检查间隔 |
| `tier` | `personal` | providers 取哪一档 |
| `providers_path` / `skills_dir` / `mcp_path` | state 内默认位置 | 覆盖落盘位置 |

## License

MIT — 见 cospi 仓库 LICENSE。
