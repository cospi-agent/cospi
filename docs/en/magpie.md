# magpie plugin: agent adapter and cospi panel

`@cospi/magpie-plugin` is a plugin installed in **magpie**, with two jobs:

1. **Agent adapter**: adds a cospi row to magpie's Agents page. After you pick a magpie model, magpie writes the gateway address, a dedicated key (`magpie-cospi`, Usage attributed to cospi) and the model into cospi's managed config; disconnecting restores the previous settings.
2. **Page**: adds a cospi tab under Plugins in magpie's sidebar that loads the cospi panel in an iframe (`panel_url` configurable).

It is not a cospi daemon plugin and does not export providers / skills / MCP. It is separate from calling cospi's four-tool MCP facade from magpie.

## Install

```bash
magpie plugin add @cospi/magpie-plugin
```

The published package declares its entry points under `package.json`'s `magpie.agent` (compiled `dist/agent.js`) and `magpie.page`.

## Manage cospi from the Agents page

- **Detection anchor**: `~/.cospi`. `magpie ls` and the Agents page show the cospi row.
- **Managed config**: `~/.cospi/magpie.json` (JSON; model key is `model`).
- **Written keys**: `{ baseUrl, apiKey, model }`. `connect` returns `gateway.v1` and `gateway.key`; the key is `magpie-cospi`, and Usage is attributed to agent id `cospi`.
- **cospi side**: ModelGW reads this file as a global override with higher priority than `gw.json`, overriding the `worker` alias's `base` / `key` / `model`. When the file is absent or disconnected, it falls back to `gw.json`; managed values never pollute `gw.json`.
- **Apply**: reload or restart the cospi daemon (`POST /admin/reload` or `npx @cospi/cli service restart`).

```bash
magpie ls                 # shows the cospi row
magpie cospi <model>      # switch the magpie model cospi uses
magpie cospi default      # disconnect and restore cospi's previous config
```

## Page: open the cospi panel inside magpie

`package.json`'s `magpie.page` adds a cospi tab under Plugins in magpie's sidebar. The page reads this plugin's own `options`:

| Option | Default | Meaning |
| --- | --- | --- |
| `panel_url` | `http://127.0.0.1:3470/panel` | cospi panel URL; only `http` / `https` accepted, invalid values fall back to default |

The page loads `panel_url` in an iframe and also links to it in the header. Panel sign-in uses cospi's own panel credentials. magpie pages run in a sandboxed frame with CSP restrictions; if the current magpie version blocks frame embedding, open the panel via the header link in a browser.

## Troubleshooting

- No cospi row in `magpie ls`: ensure the `~/.cospi` directory exists.
- cospi keeps the old model after switching: confirm `~/.cospi/magpie.json` was written, then reload / restart the cospi daemon.
- Panel does not load: confirm the cospi daemon is running and its port matches `panel_url`; edit `panel_url` in the plugin options.

[中文](../magpie) · [Quick start](./quickstart) · [MCP integration (Chinese)](../integration) · [Plugin source](https://github.com/cospi-agent/cospi/tree/main/packages/magpie-plugin)
