# magpie 插件：agent 适配与 cospi 面板

`@cospi/magpie-plugin` 是装在 **magpie** 里的插件，做两件事：

1. **Agent 适配**：在 magpie 的 Agents 页增加 cospi 行。选择 magpie 模型后，magpie 把网关地址、独立 key（`magpie-cospi`，Usage 按 cospi 归因）和模型写入 cospi 的托管配置；断开时恢复原状。
2. **Page**：在 magpie 窗口侧栏的 Plugins 组增加 cospi 页面，用 iframe 加载 cospi 面板（`panel_url` 可配）。

它不是 cospi daemon 插件，也不导出 providers / skills / MCP；它和让 magpie 调用 cospi 窄门 MCP 门面（工具清单见 DESIGN §4.2 登记表）是两条不同路径。

## 安装

```bash
magpie plugin add @cospi/magpie-plugin
```

发布包由 `package.json` 的 `magpie.agent`（编译后的 `dist/agent.js`）与 `magpie.page` 声明入口。

## Agents 页管理 cospi

- **检测锚点**：`~/.local/share/cospi/instances`（专用子目录，只放 `instances.json`）。实例目录不固定（personal 默认 `~/.cospi`，team/plain 可落任意目录 / `--dir` / `COSPI_HOME`），所以锚点不能写死 `~/.cospi`：`cospi create` 把每个实例登记进这张表，`cospi uninstall` 卸载时跟着注销。
- **托管配置**：`~/.cospi/magpie.json`（JSON，模型键为 `model`）。
- **写入内容**：`{ baseUrl, apiKey, model }`。`connect` 返回 `gateway.v1` 与 `gateway.key`，key 为 `magpie-cospi`，Usage 按 agent id `cospi` 计账。
- **cospi 侧读取**：ModelGW 把该文件作为全局覆盖层，优先级高于 `gw.json`，覆盖 `worker` alias 的 `base` / `key` / `model`；文件不存在或断开时回退 `gw.json` 原值，托管值不污染 `gw.json`。
- **生效**：重新加载或重启 cospi daemon（`POST /admin/reload` 或 `npx @cospi/cli service restart`）。
- **断开**：`magpie cospi default` 会把 `~/.cospi/magpie.json` 重置为 `{}`；ModelGW 把空配置当“未托管”静默回退 `gw.json` 原值。
- **卸载**：`npx @cospi/cli uninstall [dir] [--yes]` 删掉实例目录时一并注销登记表条目；最后一个实例卸载后登记表与专用子目录都被删掉 → `magpie ls` 不再出现 cospi 行（没有实例时不给假阳性）。手动 `rm -rf` 后跑一次 `cospi doctor --prune` 也能剪掉失效条目。

```bash
magpie ls                 # 看到 cospi 行
magpie cospi <model>      # 切换 cospi 使用的 magpie 模型
magpie cospi default      # 断开并恢复 cospi 原配置
```

## Page：在 magpie 里打开 cospi 面板

`package.json` 的 `magpie.page` 在 magpie 窗口侧栏 Plugins 组增加 cospi tab。页面读取该插件自己的 `options`：

| 选项 | 默认 | 含义 |
| --- | --- | --- |
| `panel_url` | `http://127.0.0.1:3470/panel` | cospi 面板地址；只接受 `http` / `https`，非法值回退默认 |

页面用 iframe 加载 `panel_url`，页头同时给出打开链接。面板登录沿用 cospi 面板自身凭据。magpie 的 page 运行在沙箱 frame 中并带 CSP 限制；若当前 magpie 版本禁止 frame 嵌入，直接点页头链接在浏览器打开面板。

## 排查

- `magpie ls` 没有 cospi：确认插件已安装（`magpie plugin list` 可见），并确认这台机器上有 cospi 实例——检测锚点是 `~/.local/share/cospi/instances/`（里面要有 `instances.json`）与 `~/.cospi/magpie.json` 二者之一；老版本升级上来的机器要跑一次 `cospi create` 或 `cospi doctor` 让登记表补出来。
- 切模型后 cospi 仍用旧模型：确认 `~/.cospi/magpie.json` 已写入，并重新加载 / 重启 cospi daemon。
- 页面显示不了面板：先确认 cospi daemon 正在运行且端口与 `panel_url` 一致；在 magpie 插件选项里修改 `panel_url`。
- 页面内容被屏蔽：两因分开查——① magpie 插件页统一 CSP（`frame-src 'none'` / `connect-src 'none'`）+ 沙箱，iframe 直连在任何平台都会被拦（并非 Windows 专属），此时用页头链接在浏览器打开，内嵌需包装代理层（待设计）；② Windows 端口范围限制（`netsh interface ipv4 show excludedportrange protocol=tcp`）：把 cospi daemon 端口改到保留段外（`cospi.json` 的 `port`，或 `cospi create --port N`），插件选项 `panel_url` 同步对齐。

[English](./en/magpie) · [快速上手](./quickstart) · [MCP 客户端接入](./integration) · [插件源码](https://github.com/cospi-agent/cospi/tree/main/packages/magpie-plugin)
