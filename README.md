# cospi

[![ci](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml/badge.svg)](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml)

**English** | [简体中文](./README.zh-CN.md)

A **Git-and-local-file-first** Super-Agent foundation for individuals and teams.

Built on the **pi** worker runtime, a **Mastra + Vercel AI SDK** front-desk Router, an in-house **ModelGW** (unified routing, auth, budgets, and token metering), and a single-writer transactional **Engine** (SQLite + Drizzle), cospi follows the DeepSeek Harness dual-layer architecture (Router / Worker + event-driven triggers + durable `effects` + watchdog) to make agents auditable, cost-controlled, credential-safe, and versioned in Git.

- **Docs**: [cospi-agent.github.io/cospi](https://cospi-agent.github.io/cospi/)
- **Design Constitution**: [docs/DESIGN.md](docs/DESIGN.md) · **Architecture**: [docs/architecture.md](docs/architecture.md) · **Plugin Guide**: [docs/plugin-dev.md](docs/plugin-dev.md)
- **Official Plugin Marketplace**: [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)

---

## Why cospi

- **Git & local files as the single source of truth**: Skills, workflows, configs, resource grants, and plugins live in your own Git repository. `cospi create` scaffolds a standard repo with a `pre-commit` audit hook and full backup/restore support.
- **Thin channel adapters, centralized execution**: All model replies come from the Router / Worker runtime; channel plugins only verify signatures, translate identities, and deliver messages (`ingest` / `send` / `sendCard`) without hiding business logic or calling LLMs directly.
- **Usable credentials, zero leakage**: `.env`, MCP servers, and skills run normally while sensitive files are blocked by a single source of truth from Git, MRs, and backups. Ticket outputs, failed runs, drift patches, archives, and plugins (`api.redact`) are redacted end-to-end.
- **Built-in metering, auth, and governance**: Every model call flows through ModelGW with five-dimensional ledger tracking (`user × channel × purpose × class × transport`), named principals, OAuth2/OIDC, daily hard/soft budgets, `ResourceResolver` permission gates, and 4-tier destructive action approvals.
- **Two clean extension layers**: Daemon-side plugins run in `PluginHost` under an explicit `permissions` whitelist; worker-side pi runtime extensions are materialized per ticket into `.agentdir/extensions/` after `ResourceResolver` (`pi_ext:<name>`) checks, supporting `readOnlySafe` plan-phase narrowing and `required` fail-closed preflight.

---

## Architecture

```
Channels (webapp / console built-in; feishu / qqbot / marketplace channels / custom webhook via `cospi plugin install`)
  │  thin adapters: signature verification, identity translation, delivery
  ▼
ChannelManager ──► Router (Mastra Agent + Vercel AI SDK via ModelGW, purpose=router)
                     · deterministic history folding + dispatch-only tools
                     · submit_task / task_status / wiki_search / remote_exec
                        │
                        ▼
                   Engine (SQLite + Drizzle single-writer state machine)
                     · ticket: open → queued → working → ready/failed → ended
                     · durable effects queue · 2-stage trigger filter · watchdog
                     · ResourceResolver per-ticket use gate (skills / mcp / pi_ext)
                        │
                        ▼
                   Supervisor ──► Tiered Executors
                     · L0 local worktree (isolated cwd / .agentdir / minimal env)
                     · L1 quicksand hardware VM (pi-in-VM / 9p mount / deny_all net)
                     · L2 Cloudflare Dynamic Worker (Code Mode sandbox)
                     · External / Human pull executors (poll / claim / heartbeat / report)
                        │
                        ▼
                   ModelGW (:3470 OpenAI-compatible gateway — single metering & auth gate)
                     · multi-provider routing (OpenAI-compatible / Anthropic / local models)
                     · named principals / OAuth2-OIDC / daily budgets / OTLP telemetry
                     · usage_ledger + domain_events + agent-git archive + /panel UI
```

---

## Quick Start

Requires **Node.js ≥ 23.6** (native `node:sqlite` and direct TypeScript execution, no build step).

### 1. Create a digital-employee repository

```bash
npx @cospi/cli create my-agent
cd my-agent
pnpm install
```

### 2. Configure models & secrets

Store secrets with `cospi env set` and reference them as `"env:VAR"` in `gw.json` or plugin configs (never commit plaintext keys):

```bash
cospi env set OPENAI_API_KEY sk-xxxx
```

### 3. Start daemon & run diagnostics

```bash
cospi service start        # background daemon (use `cospi start` for foreground)
cospi doctor               # verify gateway, plugins, pi extensions, and grant truth
```

Open the control panel at `http://127.0.0.1:3470/panel`.

### 4. Chat & dispatch tasks

```bash
cospi chat "Map out the module dependencies in this repo" --session s1
cospi submit "Add edge-case tests for the LRU cache" --user me --channel cli --alias worker
cospi submit "Run untrusted script" --user me --channel cli --sandbox     # L1 quicksand VM
cospi ls
cospi show <ticket_id>
cospi usage
```

---

## Capabilities

**Execution & Sandboxing**
- Single-writer transactional state machine, slot concurrency, crash-safe exactly-once effect replay, timeouts, and terminal GC.
- L0 local worktree / L1 [microsoft/quicksand](https://github.com/microsoft/quicksand) hardware VM / L2 Cloudflare Dynamic Worker / pull-based external & human executors.
- 4-tier destructiveness (`readonly` / `artifact` / `reversible` / `irreversible`): read-only tool surface during plan phase, approval gates, and reviewer-swap enforcement.

**Security, Governance & Observability**
- **Credential single source of truth**: `.env*`, keys, and certs are blocked from Git, MRs, and backups (`workers/` and `session/` are excluded from backups, and restore rejects undeclared scratch members).
- **End-to-end redaction**: Known-secret vault (`env_kv` + project `.env`) plus pattern scanners redact worker outputs, failure paths, drift patches, Git archives, and plugins (`api.redact`).
- **Identity & access control**: `principals.json` tokens, OAuth2/OIDC resource server, `identity ↔ person` claim codes, versioned `config/grants.json`, and `pre-commit` audit hooks.
- **Metering & telemetry**: 5D usage ledger (`user × channel × purpose × class × transport`), daily `reconcile`, OTLP exporter, and real-time `/panel` SSE dashboard.

**Plugin System & pi Runtime Extensions**
- **Daemon plugins (`PluginHost`)**: Fail-closed `permissions` whitelist, `requires` topological loading, persistent `cron`, idempotent `effect`, custom HTTP/SSE routes, and built-in [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace) support with `sha256` verification.
- **pi runtime extensions**: Supports both manual `pi-extensions.json` and plugin-declared extensions (`permissions: ["pi_extension"]` + `api.piExtension`), gated per ticket by `ResourceResolver` (`pi_ext:<name>`), `readOnlySafe` plan-phase narrowing, `0600` non-secret config injection (`COSPI_PI_EXT_CONFIG`), and `required` fail-closed preflight.

**Knowledge & Self-Evolution**
- Local `wiki` (FTS5 search + zero-token Router inventory injection) and ACL-aware external knowledge sync.
- Personal workspace (`memory` + `knowledge`) with `curate` → `review` approval flow.
- Managed repository worktrees (`repofs`) with Git stack / GitButler integration and guarded self-evolution.

---

## Repository Structure

| Package / Directory | Responsibility |
| --- | --- |
| `packages/core` | Engine state machine, SQLite + Drizzle tables, grants, redaction, drift guard, wiki, OTLP, self-evolution |
| `packages/modelgw` | OpenAI-compatible gateway, Vercel AI SDK provider registry, auth/OIDC, budgets, usage ledger |
| `packages/kernel` | pi worker supervisor, per-ticket `.agentdir` materialization, L1 quicksand VM, minimal env isolation |
| `packages/router` | Front-desk Router (Mastra Agent), history folding, dispatch tools, 2-stage trigger triage |
| `packages/plugin` | `PluginHost`, permission gates, multi-source marketplace manager, pi runtime extension pipeline |
| `packages/channel` | Channel bus (`ingest`, `send`/`sendCard`, group output isolation, deduplicated `im_notify`) |
| `packages/cli` | `cospi` CLI, `create` scaffolder, `doctor`, `backup`/`restore`, `service` daemon manager |
| `packages/mcp` | Slim stdio MCP facade (`submit_task` / `task_status` / `wiki_search` / `usage_query`) |
| `packages/repofs` | Managed repo worktree isolation (`cospi/<ticket>`) and branch integration primitives |
| `packages/webview` | Self-contained `/panel` control UI and SSE event stream |
| `plugins/` | Built-in plugins kept with the kernel (`webapp`, `console`); everything else (archive / feishu / qqbot / github-sync / git-mr / knowledge-sync / compute runners, …) ships via the [marketplace](https://github.com/cospi-agent/marketplace) — `cospi plugin install <name>` |
| `functions/` + Runner protocol | L2 lightweight sandbox & pinned functions (`cospi fn`/`cospi runner`, vendor-neutral, #64); vendor backends are marketplace plugins |

---

## Roadmap

Active design tracks (join the discussion in Issues):

- **Starter Kits & Template System** ([#50](https://github.com/cospi-agent/cospi/issues/50)): Built-in `plain`, `personal`, and `team` (with OIDC, OTLP telemetry, and scoped grants) starter kits, official template repo short names, arbitrary Git repo overlays, selectable channels, and pi extension distribution.
- **Multi-Node Sync & Hub-Node Collaboration** ([#52](https://github.com/cospi-agent/cospi/issues/52)): Personal multi-device offline sync (Git for declarations + per-node append-only JSONL for facts, never syncing SQLite) and NAT-friendly async hub-node collaboration via `node-sync` & `agent-mesh` marketplace plugins.
- **Marketplace Ecosystem** ([cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)): Personal self-review & skill distillation, team approval & ops alerts, and OpenClaw-style thin channel adapters (Telegram, Discord, Slack, WeCom, custom enterprise bridge).

---

## Deployment Prompt for Coding Agents

Paste the block below to any shell-capable coding agent to bootstrap cospi:

```text
Deploy cospi (Node.js >= 23.6, zero-build TypeScript):

1. npx @cospi/cli create my-agent && cd my-agent
2. pnpm install
3. Configure models & secrets:
   - Store secrets with `cospi env set <KEY_NAME> <value>` (never write plaintext keys in config files)
   - Edit `gw.json` with your model aliases and `"env:<KEY_NAME>"` references
4. cospi service start && cospi doctor
5. Verify end-to-end:
   - cospi submit "Summarize the workspace structure" --user me --channel cli
   - cospi ls && cospi show <ticket_id> && cospi usage
6. Confirm http://127.0.0.1:3470/panel is reachable and `cospi doctor` reports no errors.

Optional:
- Install marketplace plugins: `cospi plugin market && cospi plugin inspect <name> && cospi plugin install <name>`
- Auto-start on boot: `cospi service install` (macOS LaunchAgent / Linux systemd user)
- Backup & migrate: `cospi backup` / `cospi restore`
```

---

## License

MIT — see [LICENSE](LICENSE).
