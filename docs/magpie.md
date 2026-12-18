# magpie 插件：agent 适配与 cospi 面板

`@cospi/magpie-plugin` 是装在 **magpie** 里的插件，做两件事：

1. **Agent 适配**：在 magpie 的 Agents 页增加 cospi 行。选择 magpie 模型后，magpie 把网关地址、独立 key（`magpie-cospi`，Usage 按 cospi 归因）和模型写入 cospi 的托管配置；断开时恢复原状。
2. **Page**：在 magpie 窗口侧栏的 Plugins 组增加 cospi 页面，用 iframe 加载 cospi 面板（`panel_url` 可配）。

它不是 cospi daemon 插件，也不导出 providers / skills / MCP；它和让 magpie 调用 cospi 四工具 MCP 门面是两条不同路径。

## 安装

```bash
magpie plugin add @cospi/magpie-plugin
```

发布包由 `package.json` 的 `magpie.agent`（编译后的 `dist/agent.js`）与 `magpie.page` 声明入口。

## Agents 页管理 cospi

- **检测锚点**：`~/.cospi`。`magpie ls` 与 Agents 页出现 cospi 行。
- **托管配置**：`~/.cospi/magpie.json`（JSON，模型键为 `model`）。
- **写入内容**：`{ baseUrl, apiKey, model }`。`connect` 返回 `gateway.v1` 与 `gateway.key`，key 为 `magpie-cospi`，Usage 按 agent id `cospi` 计账。
- **cospi 侧读取**：ModelGW 把该文件作为全局覆盖层，优先级高于 `gw.json`，覆盖 `worker` alias 的 `base` / `key` / `model`；文件不存在或断开时回退 `gw.json` 原值，托管值不污染 `gw.json`。
- **生效**：重新加载或重启 cospi daemon（`POST /admin/reload` 或 `npx @cospi/cli service restart`）。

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

- `magpie ls` 没有 cospi：确认 `~/.cospi` 目录存在。
- 切模型后 cospi 仍用旧模型：确认 `~/.cospi/magpie.json` 已写入，并重新加载 / 重启 cospi daemon。
- 页面显示不了面板：确认 cospi daemon 正在运行且端口与 `panel_url` 一致；在 magpie 插件选项里修改 `panel_url`。

[English](./en/magpie) · [快速上手](./quickstart) · [MCP 客户端接入](./integration) · [插件源码](https://github.com/cospi-agent/cospi/tree/main/packages/magpie-plugin)
