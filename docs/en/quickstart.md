# Quick Start

Go from zero to your first audited task in 5 minutes. Requires **Node.js ≥ 23.6** (native `node:sqlite`, zero build step).

---

## 1. Scaffold a Workspace Repository

`cospi create` generates a standard Git-backed digital-employee repository with `package.json`, `cospi.json`, `config/grants.json`, credential `.gitignore` rules, and a `pre-commit` grant audit hook:

```bash
npx @cospi/cli create my-agent
cd my-agent
pnpm install
```

> Contributing from source? Run `git clone https://github.com/cospi-agent/cospi && pnpm install`, and replace `cospi` below with `node packages/cli/src/main.ts`.

---

## 2. Configure Models & Secrets

**Rule of thumb: never commit plaintext secrets.** Store keys via `cospi env set` and reference them as `"env:VAR"` in `gw.json` or plugin configs:

```bash
cospi env set OPENAI_API_KEY sk-xxxx
```

Edit `gw.json` in your repository root to configure upstream providers and model aliases (`transport: "local"` records zero cost for local Ollama / LM Studio models).

---

## 3. Start the Daemon & Run Diagnostics

```bash
cospi service start        # background daemon (use `cospi start` for foreground logs)
cospi doctor               # verify gateway, plugins, pi extensions, and grant truth
```

Open the control panel in your browser: `http://127.0.0.1:3470/panel`.

> **Authentication**: The CLI automatically authenticates with the local `daemon.secret` (`0600`). For shared or team deployments, configure `COSPI_TOKEN`, `principals.json` (named tokens + daily budgets), or `oauth.json` (OIDC).

---

## 4. Chat, Dispatch Tasks & Inspect the Ledger

```bash
# Chat with the front-desk Router (answers directly or dispatches background tickets)
cospi chat "Map out the repository structure and highlight key modules" --session s1

# Submit a background worker ticket directly
cospi submit "Add unit tests for the cache helper" --user me --channel cli --alias worker

# Run an untrusted task inside an L1 quicksand hardware VM
cospi submit "Inspect and execute this external script" --user me --channel cli --sandbox

# Inspect tickets, stage timelines, and the 5D usage ledger
cospi ls
cospi show <ticket_id>
cospi usage
```

---

## 5. Install Marketplace Plugins

The official [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace) is built in as the default store:

```bash
cospi plugin market                    # browse available plugins
cospi plugin inspect self-review       # review permissions and bundled pi_extensions before installing
cospi plugin install self-review       # verify sha256 and install
cospi plugin list                      # list installed plugins
```

---

## Next Steps

- **Architecture & Deep Dive (ZH)**: [Architecture](/architecture) · [Configuration Guide](/config) · [CLI Reference](/cli)
- **Extensions & Multi-Node (ZH)**: [Plugin & pi Extension Guide](/plugin-dev) · [Hooks](/hooks) · [Multi-Node & Hub-Node](/multi-node)
- **Operations (ZH)**: [Backup & Upgrade](/upgrade)
