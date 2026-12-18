<p align="center"><img src="https://raw.githubusercontent.com/cospi-agent/cospi/main/docs/public/logo.svg" alt="cospi cat pi logo" width="96" height="96"></p>

# @cospi/magpie-plugin

**English** | [简体中文](https://github.com/cospi-agent/cospi/blob/main/packages/magpie-plugin/README.zh-CN.md)

magpie plugin for cospi: an **Agents-page adapter** that lets magpie manage cospi instances (pick a model; magpie writes the gateway address, a `magpie-cospi` key, and the model into cospi's managed config), plus a **page** that loads the cospi panel inside magpie's window. It is not a cospi daemon plugin and does not export providers / skills / MCP.

## Install

```bash
magpie plugin add @cospi/magpie-plugin
```

## Agents page

- Detection anchor: `~/.cospi`.
- Managed config: `~/.cospi/magpie.json` (`format: json`, model key `model`).
- `connect` returns `{ baseUrl: gateway.v1, apiKey: gateway.key }`; the key is `magpie-cospi`, and Usage is attributed to `cospi`.
- cospi's ModelGW reads `~/.cospi/magpie.json` as a global override with higher priority than `gw.json`, overriding the `worker` alias (`base` / `key` / `model`). Removing the file (disconnect) restores the `gw.json` values; managed values are never written into `gw.json`.
- Reload or restart the cospi daemon to apply changes.

```bash
magpie ls
magpie cospi <model>
magpie cospi default
```

## Page

`magpie.page` adds a cospi tab under Plugins in magpie's sidebar. It loads the cospi panel in an iframe; the URL comes from the plugin's `options.panel_url` (default `http://127.0.0.1:3470/panel`, only `http`/`https` accepted). If the current magpie sandbox blocks frame embedding, use the header link to open the panel in a browser.

[Full guide (Chinese)](https://cospi-agent.github.io/cospi/magpie) · [English guide](https://cospi-agent.github.io/cospi/en/magpie)

## License

MIT. See [LICENSE](https://github.com/cospi-agent/cospi/blob/main/LICENSE).
