# Quick Start

Go from a new workspace to an audited task. Requires **Node.js ≥ 23.6, npm, and Git**. Published packages run compiled JavaScript; direct TypeScript execution is for source development.

## 1. Create a workspace

No global CLI installation is required:

```bash
npx @cospi/cli@latest create my-agent --pm npm --no-install
cd my-agent
npm install
```

The scaffolder creates `package.json`, `cospi.json`, the standard directory tree, `config/grants.json`, credential ignore rules, a grant-auditing Git hook, and an initial commit. The generated workspace declares `@cospi/cli` and `@cospi/mcp` in `devDependencies`; install them with a normal `npm install`, not `--omit=dev`.

Run all following commands **inside the generated workspace root**, using `npx @cospi/cli <command>`. After installation this uses the local CLI. Do not substitute `npx cospi`: the package is named `@cospi/cli`, while its executable is named `cospi`. With pnpm, select `--pm pnpm`, run `pnpm install`, and use `pnpm exec cospi <command>`. A bare `cospi` command requires an explicit global installation (`npm install -g @cospi/cli`) or a package-script environment.

> Source contributors: clone the cospi source repository and run `pnpm install`; there, use `node packages/cli/src/main.ts <command>`. The source repository and a generated workspace are different directories.

Starter kits can be selected with `--template personal` or `--template team`; `--skills <name,name>` selects skills from the [official store](https://github.com/cospi-agent/skills), and `--skills none` disables skill installation.

## 2. Configure models and secrets

**Never commit plaintext secrets.** Store credentials via the CLI and reference them as `"env:VAR"` in `gw.json` or plugin configuration. Replace the placeholder below with your own credential:

```bash
npx @cospi/cli env set OPENAI_API_KEY YOUR_API_KEY
```

Edit `gw.json` in the workspace root to configure upstream providers, model aliases, and `"env:OPENAI_API_KEY"` references. For local Ollama / LM Studio models, `transport: "local"` records zero cost.

## 3. Start the daemon and run diagnostics

```bash
npx @cospi/cli service start
npx @cospi/cli doctor
```

For foreground logs use `npx @cospi/cli start`. Open the control panel at `http://127.0.0.1:3470/panel` after diagnostics pass.

> The CLI authenticates using the local `daemon.secret`. For shared deployments, configure `COSPI_TOKEN`, named principals, or OIDC. Never commit or share the token publicly.

## 4. Chat, dispatch, and inspect usage

```bash
npx @cospi/cli chat "Map the workspace and suggest improvements" --session s1
npx @cospi/cli submit "Add edge-case tests for the cache helper" --user me --channel cli --alias worker

# Requires the L1 sandbox backend and its platform prerequisites
npx @cospi/cli submit "Inspect and execute this external script" --user me --channel cli --sandbox

# Replace tkt_example with the actual ticket ID
npx @cospi/cli ls
npx @cospi/cli show tkt_example
npx @cospi/cli usage
```

## 5. Install marketplace plugins

The [official marketplace](https://github.com/cospi-agent/marketplace) is built in:

```bash
npx @cospi/cli plugin market
npx @cospi/cli plugin inspect self-review
npx @cospi/cli plugin install self-review
npx @cospi/cli plugin list
```

See the [plugin development guide (Chinese)](/plugin-dev) for daemon plugins and pi runtime extensions.

## 6. MCP access and magpie resource distribution

These are separate integrations; neither requires the other.

**Call cospi from magpie** using the four-tool stdio MCP facade. The generated `config/mcp.json` is a client configuration snippet. Install workspace dependencies, verify its working directory and `@cospi/mcp` entry, configure `COSPI_TOKEN` when authentication is enabled and `COSPI_MCP_USER`, and test `wiki_search`, `submit_task`, `task_status`, and `usage_query`. See the [integration guide (Chinese)](/integration).

**Receive a magpie resource bundle in cospi** by installing and explicitly registering `@cospi/magpie-plugin`. It reads a local drop directory containing an agreed `bundle.json`; it does not expose the MCP facade or automatically discover magpie configuration. Installation alone does not enable it. See [magpie plugin](./magpie) for package loading, Windows paths, and output locations. cospi does not operate an MCP store.

## 7. Operations and TUI

```bash
npx @cospi/cli service status
npx @cospi/cli service logs -n 100
npx @cospi/cli tui
npx @cospi/cli tui --once
npx @cospi/cli tui --send "Hello"
```

The TUI has tickets, usage, and chat views: Tab switches views, arrow keys scroll, i enters chat, and q exits. See [backup and upgrade (Chinese)](/upgrade) before moving a workspace.

## Next steps

[Architecture](./architecture) · [Comparison](./comparison) · [magpie plugin](./magpie) · [CLI reference (Chinese)](/cli) · [Configuration (Chinese)](/config) · [Multi-node collaboration (Chinese)](/multi-node)
