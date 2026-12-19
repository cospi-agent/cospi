# magpie plugin: agent adapter and cospi panel

`@cospi/magpie-plugin` is a plugin installed in **magpie**, with two jobs:

1. **Agent adapter**: adds a cospi row to magpie's Agents page. After you pick a magpie model, magpie writes the gateway address, a dedicated key (`magpie-cospi`, Usage attributed to cospi) and the model into cospi's managed config; disconnecting restores the previous settings.
2. **Page**: adds a cospi tab under Plugins in magpie's sidebar that loads the cospi panel in an iframe (`panel_url` configurable).

It is not a cospi daemon plugin and does not export providers / skills / MCP. It is separate from calling cospi's narrow-gate MCP facade from magpie (tool list: DESIGN §4.2 registry table).

## Install

```bash
magpie plugin add @cospi/magpie-plugin
```

The published package declares its entry points under `package.json`'s `magpie.agent` (compiled `dist/agent.js`) and `magpie.page`.

## Manage cospi from the Agents page

- **Detection anchor**: `~/.local/share/cospi/instances` (a dedicated sub-directory holding only `instances.json`). The instance directory is not fixed (personal defaults to `~/.cospi`, while team/plain kits land in the cwd, in `--dir` or in `COSPI_HOME`), so the anchor cannot be `~/.cospi`: `cospi create` registers every instance in this table and `cospi uninstall` removes it again.
- **Managed config**: `~/.cospi/magpie.json` (JSON; model key is `model`).
- **Written keys**: `{ baseUrl, apiKey, model }`. `connect` returns `gateway.v1` and `gateway.key`; the key is `magpie-cospi`, and Usage is attributed to agent id `cospi`.
- **cospi side**: ModelGW reads this file as a global override with higher priority than `gw.json`, overriding the `worker` alias's `base` / `key` / `model`. When the file is absent or disconnected, it falls back to `gw.json`; managed values never pollute `gw.json`.
- **Apply**: reload or restart the cospi daemon (`POST /admin/reload` or `npx @cospi/cli service restart`).

```bash
magpie ls                 # shows the cospi row
magpie cospi <model>      # switch the magpie model cospi uses
magpie cospi default      # disconnect and restore cospi's previous config
```

`magpie cospi default` resets `~/.cospi/magpie.json` to `{}`; ModelGW treats an empty object as "not managed" and silently falls back to `gw.json`.
- **Uninstall**: `npx @cospi/cli uninstall [dir] [--yes]` removes the instance directory and drops the registry entry with it; once the last instance is uninstalled the registry file and its directory are gone too → the cospi row disappears from `magpie ls` again (no false positive when no instance exists). After a manual `rm -rf`, `cospi doctor --prune` prunes the dead entries.

## Page: open the cospi panel inside magpie

`package.json`'s `magpie.page` adds a cospi tab under Plugins in magpie's sidebar. The page reads this plugin's own `options`:

| Option | Default | Meaning |
| --- | --- | --- |
| `panel_url` | `http://127.0.0.1:3470/panel` | cospi panel URL; only `http` / `https` accepted, invalid values fall back to default |

The page loads `panel_url` in an iframe and also links to it in the header. Panel sign-in uses cospi's own panel credentials. magpie pages run in a sandboxed frame with CSP restrictions; if the current magpie version blocks frame embedding, open the panel via the header link in a browser.

## Troubleshooting

- No cospi row in `magpie ls`: ensure the plugin is installed (visible in `magpie plugin list`), and that this machine has a cospi instance — the detection anchor is `~/.local/share/cospi/instances/` (it must contain `instances.json`) or `~/.cospi/magpie.json`. On machines upgraded from an older version, run `cospi create` or `cospi doctor` once so the registry gets built.
- cospi keeps the old model after switching: confirm `~/.cospi/magpie.json` was written, then reload / restart the cospi daemon.
- Panel does not load: confirm the cospi daemon is running and its port matches `panel_url`; edit `panel_url` in the plugin options.
- Panel content is blocked: check two separate causes — ① magpie plugin pages run under a uniform CSP (`frame-src 'none'` / `connect-src 'none'`) plus a sandbox, so a direct iframe is blocked on every platform (not Windows-specific); use the header link in a browser, and embedding needs a proxy wrapper (pending design); ② Windows port-range restrictions (`netsh interface ipv4 show excludedportrange protocol=tcp`): move the cospi daemon to a port outside the reserved ranges (`port` in `cospi.json`, or `cospi create --port N`) and align the plugin option `panel_url` with it.

[中文](../magpie) · [Quick start](./quickstart) · [MCP integration (Chinese)](../integration) · [Plugin source](https://github.com/cospi-agent/cospi/tree/main/packages/magpie-plugin)
