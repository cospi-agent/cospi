# magpie Resource Distribution Plugin

`@cospi/magpie-plugin` is an optional in-process cospi daemon plugin. It reads a local resource bundle and applies providers, skills, and MCP configuration when the bundle `version` changes. Resource sourcing and resource-use authorization remain separate concerns.

This is not the `@cospi/mcp` facade. The facade lets an MCP client call cospi's four tools; this plugin copies files from a prepared drop directory into cospi. It does not discover a magpie installation, call a remote magpie API, or guarantee that a running gateway reloads the configuration snapshots it writes.

## magpie-side export entry (one package, two entries)

`@cospi/magpie-plugin` also ships the magpie-side resource export entry (`exports["./server"]`, OpenCode v1 plugin form). After `magpie plugin add @cospi/magpie-plugin`, it collects local resources (`config.yaml` provider/mcp sections, `agents/`, `skills/`) into a bundle and pushes it straight to the receiving end described above:

```bash
magpie plugin add @cospi/magpie-plugin
```

Configure the target through `options` (the `options` field of that entry in magpie's `plugins.json`):

| Option | Meaning |
| --- | --- |
| `cospi_url` | cospi receiving base URL; pushes `POST /v1/plugin/magpie-plugin/bundle` |
| `token` | cospi ticket (normal tickets push only their own surface; admin/panel views are full) |
| `drop_dir` | Fallback inbox: writes `bundle.json` + `files/` (used when `cospi_url` is absent) |
| `magpie_home` | Resource root (defaults to `~/.config/magpie`; point it at a sandbox in tests) |

It pushes once at plugin load (catches up on host start); `version` is a content digest, so unchanged content is not re-pushed. Export failures are logged only and never crash the magpie host (skip ≠ fail). The `drop_dir` fallback below is written automatically by this entry; hand-prepared bundles remain supported.

## Install and register

Inside the workspace created by `cospi create`:

```bash
npm install @cospi/magpie-plugin
```

With pnpm use `pnpm add @cospi/magpie-plugin`. Install into the **workspace node_modules**, not globally or into a separate cospi source checkout. A package-name reference should resolve the installed package's `exports` to compiled `dist` output; do not point it at repository source files.

Append this entry to the array in the workspace-root `plugins.json`, keeping existing entries. The array wrapper below illustrates the file shape; do not replace your existing list:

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

Use a real absolute path. Windows JSON can use `/`; backslashes must be escaped as `\\`. On macOS / Linux, use a path such as `/Users/you/magpie/inbox` or `/home/you/magpie/inbox`.

```bash
npx @cospi/cli plugin list
npx @cospi/cli service restart
npx @cospi/cli service logs -n 100
```

For the first daemon launch use `npx @cospi/cli service start`. The plugin applies once during setup, then polls every `interval_s` seconds. Successful application logs `applied <version>`; an unreadable or absent bundle returns `no-bundle`. A listing confirms registration, not successful runtime loading; check daemon logs too.

## Bundle contract

Prepare `<drop_dir>/bundle.json` and each referenced file, for example `files/greet.md`, through a separate trusted process:

```json
{
  "version": "2026-12-16.1",
  "providers": { "personal": {}, "enterprise": {} },
  "skills": [{ "name": "greet", "file": "files/greet.md" }],
  "mcp": { "mcpServers": {} }
}
```

This demonstrates the shape, not a usable model-provider configuration. Supply actual values, or omit resource sections you do not need. The bundle version is independent of npm versions. An unchanged version is a complete no-op, even when referenced file contents changed.

**Providers**: `bundle.providers[tier]` replaces the selected snapshot. A missing tier preserves the old file. The default destination is `<stateDir>/magpie/providers.json`, not `gw.json`; the plugin does not activate it in a running ModelGW.

**Skills**: copied, not hard-linked, to `<stateDir>/skills/<name>/SKILL.md`. If the upstream content hash is unchanged and the destination exists, local edits are preserved. A changed upstream hash replaces the destination; this is not a three-way merge.

**MCP**: merged into `mcpServers` in `<stateDir>/magpie/mcp.json`. Other local servers remain; a matching name uses the bundle value. This does not rewrite the scaffolded `config/mcp.json` or start MCP servers.

Application state is stored in `<stateDir>/magpie/applied.json`.

## Configuration and trust

| Field | Default | Purpose |
| --- | --- | --- |
| `drop_dir` | required | Trusted local bundle directory |
| `interval_s` | `300` | Poll interval in seconds |
| `tier` | `personal` | Provider tier |
| `providers_path` | `<stateDir>/magpie/providers.json` | Provider snapshot destination |
| `skills_dir` | `<stateDir>/skills` | Skill destination |
| `mcp_path` | `<stateDir>/magpie/mcp.json` | MCP snapshot destination |

Use absolute paths for explicit destination overrides. Plugins are trusted in-process code; `permissions: ["cron"]` is not a filesystem sandbox. Do not treat arbitrary external uploads as trusted bundles. This plugin does not implement the skill store's directory-hash validation, security scanning, or transactional bundle installation. Keep plaintext secrets out of configuration and bundles; use controlled credentials and `env:` references.

If a package cannot be found, verify installation in the workspace root rather than another checkout. If the status remains `no-bundle`, check the drop path, readability, and JSON syntax. If changes are ignored, change the bundle version and distinguish a written snapshot from a consumer having reloaded it.

[中文](../magpie) · [Quick start](./quickstart) · [MCP integration (Chinese)](../integration) · [Plugin source](https://github.com/cospi-agent/cospi/tree/main/packages/magpie-plugin)
