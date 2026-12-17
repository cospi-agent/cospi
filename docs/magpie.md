# magpie 资源分发插件

`@cospi/magpie-plugin` 是在 cospi daemon 里运行的可选插件：读取本地资源 bundle，按 `version` 变化同步 providers、skills 和 MCP 配置。magpie 管资源来源，cospi 管资源使用权限。

它与 `@cospi/mcp` 是两个方向的集成：`@cospi/mcp` 让 MCP 客户端调用 cospi 的四个工具；本插件则把 drop 目录里的文件同步进 cospi。当前实现要求外部流程先按下述契约准备 bundle，不自动发现 magpie 安装、不直接访问远端 magpie API，也不意味着同步出的配置会被运行中网关自动加载。

## 安装与显式注册

在由 `cospi create` 生成的工程根目录安装已发布的包：

```bash
npm install @cospi/magpie-plugin
```

使用 pnpm 时，等价为 `pnpm add @cospi/magpie-plugin`。安装位置是 **cospi 工程的 node_modules**，不是全局 npm，也不是 cospi 源码仓。包名引用应经已安装包的 `exports` 进入编译后的 `dist`，不要手写 `src/index.ts` 或源码仓相对路径。

把下面这一项追加到工程根目录 `plugins.json` 的数组中，保留已有条目；不要用单个对象覆盖整个清单：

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

`drop_dir` 替换为实际存在的绝对路径。Windows JSON 推荐用 `/`，若用反斜杠必须转义为 `\\`；macOS / Linux 可写 `/Users/you/magpie/inbox` 或 `/home/you/magpie/inbox`。

```bash
npx @cospi/cli plugin list
npx @cospi/cli service restart
npx @cospi/cli service logs -n 100
```

已有 daemon 需重启后加载新登记的包。首次启动用 `npx @cospi/cli service start`。当前插件会在 setup 时同步一次，然后按 `interval_s` 轮询；正常应用记录为 `applied <version>`，无可读 bundle 时返回 `no-bundle`。`plugin list` 只确认登记状态，仍需结合 daemon 日志确认实际装载。

## magpie 侧导出入口（单包双入口）

`@cospi/magpie-plugin` 同时提供 magpie 侧资源导出入口（`exports["./server"]`，OpenCode v1 插件形），`magpie plugin add @cospi/magpie-plugin` 装进 magpie 后即自动采集本地资源（`config.yaml` 的 provider/mcp 面、`agents/`、`skills/`）备成 bundle 并直推上面的接收面：

```bash
magpie plugin add @cospi/magpie-plugin
```

`options` 配目标（magpie `plugins.json` 该条目的 `options` 字段）：

| 选项 | 说明 |
| --- | --- |
| `cospi_url` | cospi 接收面基址；推 `POST /v1/plugin/magpie-plugin/bundle` |
| `token` | cospi 票面（普通票只推本人面；admin/panel 视角全量） |
| `drop_dir` | 降级收件箱：写 `bundle.json` + `files/`（缺 `cospi_url` 时用） |
| `magpie_home` | 资源根（缺省 `~/.config/magpie`；测试可指沙箱） |

装载即推一次（host 启动追平）；`version` 为内容摘要，内容不变不重推。导出失败只记日志不崩 magpie host（跳过≠失败）。下文的 `drop_dir` 降级路径由此入口自动写入，手工准备 bundle 仍然受支持。

## Bundle 契约

外部流程需准备 `<drop_dir>/bundle.json` 以及它引用的文件，例如 `files/greet.md`：

```json
{
  "version": "2026-12-16.1",
  "providers": {
    "personal": {},
    "enterprise": {}
  },
  "skills": [
    { "name": "greet", "file": "files/greet.md" }
  ],
  "mcp": {
    "mcpServers": {}
  }
}
```

这是形状示例，不是可直接连接模型的 provider 配置。请提供实际所需字段；只同步部分资源时可省略其他资源段。

`version` 是 bundle 的变更标识，不是 npm 包版本。与上次已应用版本相同则整体 no-op，即使文件内容变了也不重扫。资源变更后应发布新的 bundle version。

**Providers**：按 `tier` 选择 `bundle.providers[tier]` 整档写入；该档缺失时保留旧文件。默认目标是 `<stateDir>/magpie/providers.json`，不是 `gw.json`，本插件不会自动把它接入正在运行的 ModelGW。

**Skills**：从 `drop_dir` 复制到 `<stateDir>/skills/<name>/SKILL.md`，复制而非硬链接。源内容 hash 相比上次应用未变且目标存在时，不覆盖本地改写；源 hash 改变时则更新目标。它不是对本地与上游修改进行合并的三方同步器。

**MCP**：合并到 `<stateDir>/magpie/mcp.json` 的 `mcpServers`；保留本地其他 server，同名 server 以 bundle 为准。它不会自动改写脚手架的 `config/mcp.json`，也不负责启动 MCP server。

应用记录在 `<stateDir>/magpie/applied.json`。上述默认路径可用 `providers_path` / `skills_dir` / `mcp_path` 覆盖；需要确定落点时使用绝对路径。

## 配置与信任边界

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `drop_dir` | 必填 | 可信本地 bundle 目录 |
| `interval_s` | `300` | 轮询间隔，单位秒 |
| `tier` | `personal` | 选取的 providers 档位 |
| `providers_path` | `<stateDir>/magpie/providers.json` | Provider 快照落点 |
| `skills_dir` | `<stateDir>/skills` | Skill 目录 |
| `mcp_path` | `<stateDir>/magpie/mcp.json` | MCP 配置快照落点 |

插件是 daemon 进程内受信代码，`permissions: ["cron"]` 不是文件系统沙箱。只读取自己信任的 drop 目录，不把外部任意上传文件直接当 bundle；本插件不提供与 skill 商店相同的目录哈希、安全扫描与事务式整包安装保障。配置和 bundle 不应包含明文密钥，凭据沿用受控密钥与 `env:` 引用。

## 排查

无法找到包时，确认安装命令是在 cospi 工程根目录执行，并检查 `node_modules/@cospi/magpie-plugin` 是否存在；不要用另一个源码 checkout 掩盖发布安装问题。报缺少 `drop_dir` 时检查登记项。一直 `no-bundle` 时检查绝对路径、`bundle.json` 的可读性与 JSON 格式。改文件不生效时确认 bundle `version` 已变化，并区分「快照已写盘」与「消费该配置的组件已重新加载」。

[English](./en/magpie) · [快速上手](./quickstart) · [MCP 客户端接入](./integration) · [插件源码](https://github.com/cospi-agent/cospi/tree/main/packages/magpie-plugin)
