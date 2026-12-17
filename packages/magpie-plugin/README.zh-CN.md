<p align="center"><img src="https://raw.githubusercontent.com/cospi-agent/cospi/main/docs/public/logo.svg" alt="cospi 极简猫猫 π 标识" width="96" height="96"></p>

# @cospi/magpie-plugin

[English](./README.md) | **简体中文**

cospi 的可选资源分发插件：从可信本地 drop 目录读取 bundle，按 `version` 变化同步 providers、skills 与 MCP 配置。magpie 管资源来源，cospi 管资源使用权限。它不是 `@cospi/mcp` 四工具 stdio 门面，也不自动发现 magpie 配置或调用远端 API。

## 安装与注册

在生成的 **cospi 工程根目录**运行，不要安装到全局或另一个源码 checkout：

```bash
npm install @cospi/magpie-plugin
```

使用 pnpm 时为 `pnpm add @cospi/magpie-plugin`。发布包经 `exports` 提供编译后的 JavaScript，不应指向源码 `src`，也不要依赖 node_modules 内 TypeScript 自动擦除。环境要求为 Node.js ≥ 23.6。

把下列条目追加到工程 `plugins.json` 的数组中，保留原有插件。安装 npm 包不等于启用插件：

```json
[
  {
    "module": "@cospi/magpie-plugin",
    "name": "magpie-plugin",
    "enabled": true,
    "permissions": ["cron"],
    "config": {
      "drop_dir": "C:/Users/you/magpie/inbox",
      "interval_s": 300,
      "tier": "personal"
    }
  }
]
```

将 `drop_dir` 换成实际存在的绝对路径。Windows JSON 可用 `/`，用反斜杠时必须写 `\\`；macOS / Linux 按实际目录配置，例如 `/home/you/magpie/inbox`。

```bash
npx @cospi/cli plugin list
npx @cospi/cli service restart
npx @cospi/cli service logs -n 100
```

首次启动改用 `service start`。插件 setup 时同步一次，此后按 `interval_s` 轮询。日志应显示装载成功及 `applied <version>`；`no-bundle` 表示没有可读且带版本的 bundle。`plugin list` 只确认登记，仍要检查实际 daemon 日志。

## magpie 侧导出入口（单包双入口）

本包同时提供 magpie 侧导出入口（`exports["./server"]`，OpenCode v1 插件形）。装进 magpie 后自动采集本地资源（`config.yaml` 的 provider/mcp 面、`agents/`、`skills/`）并直推：

```bash
magpie plugin add @cospi/magpie-plugin
```

目标由该入口的 `options` 配置：`cospi_url`（接收面基址，推 `POST /v1/plugin/magpie-plugin/bundle`）、`token`（cospi 票面）、`drop_dir`（降级收件箱，缺 `cospi_url` 时用）、`magpie_home`（资源根，缺省 `~/.config/magpie`）。装载即推一次；`version` 为内容摘要，内容不变不重推；导出失败只记日志、不崩 magpie host（跳过≠失败）。

## Bundle 契约

外部流程先准备 `<drop_dir>/bundle.json` 与引用文件：

```json
{
  "version": "2026-12-16.1",
  "providers": { "personal": {}, "enterprise": {} },
  "skills": [{ "name": "greet", "file": "files/greet.md" }],
  "mcp": { "mcpServers": {} }
}
```

这是结构示例，不是可直接连接模型的 provider 配置；请提供 `files/greet.md`，不需要的资源段可省略。资源变化后更新 bundle version，它与 npm 包版本无关；相同 version 整体 no-op。

| 资源 | 默认落点 | 更新规则 |
| --- | --- | --- |
| Providers | `<stateDir>/magpie/providers.json` | 按 `tier` 整档覆盖；档位缺失时保留旧文件 |
| Skills | `<stateDir>/skills/<name>/SKILL.md` | 复制断硬链；源 hash 未变化时保留本地改写，源变化时更新 |
| MCP | `<stateDir>/magpie/mcp.json` | 逐个合并 server，本地其他项保留，同名以 bundle 为准 |

应用记录位于 `<stateDir>/magpie/applied.json`。`providers_path` / `skills_dir` / `mcp_path` 可覆盖默认落点；`interval_s` 默认 `300`，`tier` 默认 `personal`。

这些是文件快照，不等于自动激活运行中的网关或 MCP server。本插件不改写 `gw.json` 或脚手架的 `config/mcp.json`。插件是 daemon 内受信代码，`cron` 权限不是文件沙箱；不要把外部任意上传内容当可信 bundle，也不要假设它具有 skill 商店同等的安全扫描与事务性安装保障。凭据使用受控存储和 `env:` 引用，禁止把明文密钥写进 bundle。

[完整中文指南](https://cospi-agent.github.io/cospi/magpie) · [English guide](https://cospi-agent.github.io/cospi/en/magpie)

## License

MIT，见仓库 [LICENSE](https://github.com/cospi-agent/cospi/blob/main/LICENSE)。
