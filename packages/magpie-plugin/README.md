<p align="center"><img src="https://raw.githubusercontent.com/cospi-agent/cospi/main/docs/public/logo.svg" alt="cospi cat pi logo" width="96" height="96"></p>

# @cospi/magpie-plugin

**English** | [简体中文](https://github.com/cospi-agent/cospi/blob/main/packages/magpie-plugin/README.zh-CN.md)

Local resource-bundle distribution for cospi. A trusted external process prepares a drop directory; this plugin applies providers, skills, and MCP configuration when the bundle version changes. It runs inside the cospi daemon and is separate from the four-tool `@cospi/mcp` facade.

## Install and register

Run in the generated **cospi workspace root**, not globally and not in a separate source checkout:

```bash
npm install @cospi/magpie-plugin
```

With pnpm use `pnpm add @cospi/magpie-plugin`. Published packages expose compiled JavaScript through their package exports; do not reference repository `src` files or assume Node strips TypeScript inside node_modules. Requires Node.js ≥ 23.6.

Append the entry below to the existing array in the workspace's `plugins.json`. Installation alone does not enable a plugin:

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

Replace the drop directory with a real absolute path. Windows JSON accepts `/`; escape backslashes as `\\` if used. On macOS / Linux use an appropriate absolute path such as `/home/you/magpie/inbox`. Keep other entries in `plugins.json`.

```bash
npx @cospi/cli plugin list
npx @cospi/cli service restart
npx @cospi/cli service logs -n 100
```

Use `service start` on the first launch. The plugin applies once during setup and then polls. Look for the plugin-loaded message and `applied <version>` in daemon logs. A `no-bundle` status means no readable, versioned bundle was found; a registration listing alone does not prove successful loading.

## magpie-side export entry (one package, two entries)

The package also ships the magpie-side export entry (`exports["./server"]`, OpenCode v1 plugin form). Install it into magpie to push local resources (`config.yaml` provider/mcp sections, `agents/`, `skills/`) automatically:

```bash
magpie plugin add @cospi/magpie-plugin
```

Configure the target through that entry's `options`: `cospi_url` (receiving base, pushes `POST /v1/plugin/magpie-plugin/bundle`), `token` (cospi ticket), `drop_dir` (fallback inbox, used when `cospi_url` is absent), `magpie_home` (resource root, defaults to `~/.config/magpie`). It pushes once at load; `version` is a content digest (unchanged content is not re-pushed); export failures are logged only and never crash the magpie host.

## Bundle contract

Prepare `<drop_dir>/bundle.json` and its referenced files:

```json
{
  "version": "2026-12-16.1",
  "providers": { "personal": {}, "enterprise": {} },
  "skills": [{ "name": "greet", "file": "files/greet.md" }],
  "mcp": { "mcpServers": {} }
}
```

This is a shape example, not a working provider configuration. Supply the referenced `files/greet.md`; omit unneeded resource sections. Change the bundle version when resources change; an unchanged version is an overall no-op.

| Resource | Default destination | Update behavior |
| --- | --- | --- |
| Providers | `<stateDir>/magpie/providers.json` | Replace the selected `tier`; preserve the old file if the tier is absent |
| Skills | `<stateDir>/skills/<name>/SKILL.md` | Copy files, never hard-link; preserve local edits if upstream content hash is unchanged |
| MCP | `<stateDir>/magpie/mcp.json` | Merge server entries; bundle wins for matching names |

Application state is recorded in `<stateDir>/magpie/applied.json`. `providers_path`, `skills_dir`, and `mcp_path` override destinations; `interval_s` defaults to `300` and `tier` to `personal`.

These are file snapshots, not automatic ModelGW / MCP runtime activation. The plugin does not rewrite `gw.json` or the scaffolded `config/mcp.json`, launch servers, discover magpie settings, or call magpie APIs. It is trusted in-process code, not a sandbox or a replacement for the skill store's validation. Use trusted local bundles and keep plaintext secrets out of them.

[Full English guide](https://cospi-agent.github.io/cospi/en/magpie) · [中文指南](https://cospi-agent.github.io/cospi/magpie)

## License

MIT. See [LICENSE](https://github.com/cospi-agent/cospi/blob/main/LICENSE).
