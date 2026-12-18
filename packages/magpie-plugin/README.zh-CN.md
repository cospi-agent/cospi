<p align="center"><img src="https://raw.githubusercontent.com/cospi-agent/cospi/main/docs/public/logo.svg" alt="cospi 极简猫猫 π 标识" width="96" height="96"></p>

# @cospi/magpie-plugin

[English](./README.md) | **简体中文**

magpie 的 cospi 插件：**Agent 适配**让 magpie 在 Agents 页管理 cospi 实例（选模型；magpie 写入网关地址、`magpie-cospi` key 与模型到 cospi 托管配置），**Page** 在 magpie 窗口里加载 cospi 面板。它不是 cospi daemon 插件，也不导出 providers / skills / MCP。

## 安装

```bash
magpie plugin add @cospi/magpie-plugin
```

## Agents 页管理 cospi

- 检测锚点：`~/.cospi`。
- 托管配置：`~/.cospi/magpie.json`（`format: json`，模型键 `model`）。
- `connect` 返回 `{ baseUrl: gateway.v1, apiKey: gateway.key }`；key 为 `magpie-cospi`，Usage 按 `cospi` 计账。
- cospi 侧 ModelGW 把 `~/.cospi/magpie.json` 作为全局覆盖层，优先级高于 `gw.json`，覆盖 `worker` alias 的 `base` / `key` / `model`；文件移除（断开）即回退 `gw.json` 原值，托管值不写进 `gw.json`。
- 重新加载或重启 cospi daemon 后生效。

```bash
magpie ls
magpie cospi <model>
magpie cospi default
```

## Page

`magpie.page` 在 magpie 窗口侧栏 Plugins 组增加 cospi tab，用 iframe 加载 cospi 面板；地址取插件 `options.panel_url`（默认 `http://127.0.0.1:3470/panel`，只接受 `http`/`https`）。若当前 magpie 沙箱禁止 frame 嵌入，用页头链接在浏览器打开面板。

[完整中文指南](https://cospi-agent.github.io/cospi/magpie) · [English guide](https://cospi-agent.github.io/cospi/en/magpie)

## License

MIT，见仓库 [LICENSE](https://github.com/cospi-agent/cospi/blob/main/LICENSE)。
