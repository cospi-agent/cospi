<p align="center"><img src="./docs/public/logo.svg" alt="cospi cat pi logo" width="128" height="128"></p>

# cospi

[![ci](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml/badge.svg)](https://github.com/cospi-agent/cospi/actions/workflows/ci.yml) [![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/cospi-agent/cospi)

**English** | [简体中文](./README.zh-CN.md)

A **version-contract-first** Super-Agent foundation for individuals and teams.

Built on the **pi** worker runtime, a **Mastra + Vercel AI SDK** front-desk Router, an in-house **ModelGW** (unified routing, auth, budgets, and token metering), and a single-writer transactional **Engine** (SQLite + Drizzle), cospi follows the DeepSeek Harness dual-layer architecture (Router / Worker + event-driven triggers + durable `effects` + watchdog) to make agents auditable, cost-controlled, credential-safe, and versioned under content-addressed manifest contracts.

- **Docs**: [cospi-agent.github.io/cospi](https://cospi-agent.github.io/cospi/)
- **Design Constitution**: [docs/DESIGN.md](docs/DESIGN.md) · **Architecture**: [docs/en/architecture.md](docs/en/architecture.md) · **Plugin Guide (ZH)**: [docs/plugin-dev.md](docs/plugin-dev.md)
- **Official Plugin Marketplace**: [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace)
- **magpie Plugin**: [English guide](docs/en/magpie.md) · [中文指南](docs/magpie.md)

## Why cospi

- **Version contracts as the source of truth, Git as a development-domain tool**: Skills, workflows, configs, resource grants, and plugins are versioned as content-addressed (`sha256`) manifests that are always verifiable and rollback-ready. Git is one development-domain source and content provider, never part of runtime semantics. `cospi create` scaffolds a standard repo with a `pre-commit` audit hook and full backup/restore support.
- **Thin channel adapters, centralized execution**: All model replies come from the Router / Worker runtime; channel plugins only verify signatures, translate identities, and deliver messages (`ingest` / `send` / `sendCard`) without hiding business logic or calling LLMs directly.
- **Usable credentials, end-to-end redaction**: Sensitive files are excluded from Git, MRs, and backups; outputs, failure paths, drift patches, archives, and plugins (`api.redact`) pass through credential-redaction controls. These controls do not sandbox trusted in-process plugins.
- **Built-in metering, auth, and governance**: Model traffic flows through ModelGW with five-dimensional ledger tracking (`user × channel × purpose × class × transport`), named principals, OAuth2/OIDC, daily budgets, resource permission gates, and four-tier destructive-action approvals.
- **Two extension layers**: Daemon plugins use `PluginHost` with explicit permissions. Worker-side pi extensions are materialized per ticket after `ResourceResolver` (`pi_ext:<name>`) checks, including `readOnlySafe` narrowing and `required` fail-closed preflight.

## Architecture

```mermaid
flowchart TB
  Channels["Thin channels: webapp / console / marketplace / local ACP"] --> Router["Router: conversation and dispatch"]
  Router --> Engine["Engine: tickets, grants, durable effects, triggers"]
  Engine --> Supervisor["Supervisor and executors"]
  Supervisor --> Local["L0: local worktree"]
  Supervisor --> VM["L1: hardware-isolated VM"]
  Supervisor --> External["External / human executors"]
  Router --> Runner["L2: vendor-neutral Runner and pinned functions"]
  Router -. model calls .-> GW["ModelGW: auth, routing, budgets, usage"]
  Local -. model calls .-> GW
  VM -. model calls .-> GW
  GW --> Ledger["usage_ledger / domain_events / panel"]
```

See the [architecture page](docs/en/architecture.md) for component mappings and the [design constitution](docs/DESIGN.md) for invariants. L2 backends are marketplace plugins, not a vendor-specific kernel feature.

## Quick Start

Requires **Node.js ≥ 23.6, npm, and Git**. Published packages run compiled JavaScript; source development uses TypeScript directly. No global CLI installation is required.

### 1. Create a workspace

```bash
npx @cospi/cli@latest create my-agent --pm npm --no-install
cd my-agent
npm install
```

Run subsequent commands from the generated workspace root. A normal install includes its local `@cospi/cli` devDependency (plus the `typescript` / `@types/node` toolchain); do not use `--omit=dev` for this flow. `npx @cospi/cli` then uses the installed CLI. Do not use `npx cospi`: that is not the package name. With pnpm, choose `--pm pnpm`, install with `pnpm install`, then use `pnpm exec cospi`. A bare `cospi` command is available after explicit global installation (`npm install -g @cospi/cli`) or within package scripts.

### 2. Configure models and secrets

Replace the placeholder with your credential, then configure aliases, endpoints, and `"env:OPENAI_API_KEY"` in `gw.json`. Never commit plaintext secrets.

```bash
npx @cospi/cli env set OPENAI_API_KEY YOUR_API_KEY
```

### 3. Start the daemon and run diagnostics

```bash
npx @cospi/cli service start
npx @cospi/cli doctor
```

Use `npx @cospi/cli start` for foreground logs. Open `http://localhost:3470/panel` after diagnostics pass.

### 4. Chat and dispatch tasks

```bash
npx @cospi/cli chat "Map out the module dependencies in this repo" --session s1
npx @cospi/cli submit "Add edge-case tests for the LRU cache" --user me --channel cli --alias worker

# Requires the L1 sandbox backend and its platform prerequisites
npx @cospi/cli submit "Inspect an untrusted script" --user me --channel cli --sandbox

npx @cospi/cli ls
# Replace tkt_example with the returned ticket ID
npx @cospi/cli show tkt_example
npx @cospi/cli usage
```

See the [full quick start](docs/en/quickstart.md) for starter kits, skills, plugins, and the TUI.

## Capabilities

**Execution & Sandboxing**
- Single-writer transactional state machine, slot concurrency, crash recovery with durable effects, timeouts, and terminal GC.
- L0 local worktree / L1 [microsoft/quicksand](https://github.com/microsoft/quicksand) hardware VM / vendor-neutral L2 Runner and pinned functions / pull-based external and human executors.
- Four-tier destructiveness (`readonly` / `artifact` / `reversible` / `irreversible`): read-only plan tool surface, approval gates, and reviewer-swap enforcement.

**Version Contracts & Four-Layer Responsibilities (DESIGN §13)**
- **Version layer**: content-addressed (`sha256`) `AssetVersionManifest` contracts are the first source of truth — content digest, parent version, entry manifest (`path` → blob digest), and diff summary. A dirty workspace still produces a version, the ticket's version stamp is the manifest digest, and everything stays verifiable and rollback-ready. Git is only one development-domain source and content provider.
- **Deploy layer**: `validate → prepare → activate` retaining the previous version; rollback = re-activate an old manifest (≠ revoking already-sent side effects). The upgrade pipeline is its first implementation (`cospi upgrade` records every step).
- **Sync layer**: `sync_record` and `sync_deploy` are booked separately (received ≠ deployed); session writes carry an execution generation to reject stale writes; declaration-face sync transfers version objects (manifest + blob digest verification).
- **Session layer**: the session five-piece set (asset version, model config reference, tool & permission snapshot, messages & tool calls, restore checkpoint) pins the starting version; viewing history, resuming from a checkpoint, and forking from a history node are separate operations.

**Security, Governance & Observability**
- **Credential controls**: `.env*`, keys, and certs are excluded from Git, MRs, and backups; `workers/` and `session/` are excluded from backups, and restore rejects undeclared scratch members.
- **Redaction**: Known-secret vault (`env_kv` + project `.env`) plus pattern scanners cover worker outputs, failure paths, drift patches, archives, and plugins (`api.redact`).
- **Identity & access**: Named principals, OAuth2/OIDC, `identity ↔ person` claim codes, versioned `config/grants.json`, and audit hooks.
- **Token scopes & rotation**: `cospi token list|issue|rotate|revoke` manages `tk_` tickets (registered in `<stateDir>/principals.json`, changes take effect immediately); admin / panel / chat / worker scopes, where an admin token means full read plus approvals and management; rotation issues a new ticket and rejects the old one at once (fail-closed, no grace window).
- **Approval chain & audit bundle**: `cospi curate` submits for review → `cospi review` approves/rejects → `cospi pending` lists blockers, all recorded (the panel's Approvals tab follows the same chain); the audit bundle (one ticket's full record, json / jsonl, six row kinds: export/ticket/assignment/stage/ledger/event) is served at `GET /panel/audit?ticket=<id>&format=json|jsonl` with a per-ticket export entry in the panel (`cospi audit` is the separate authorization audit that powers the pre-commit gate).
- **Metering & telemetry**: Five-dimensional usage ledger, daily `reconcile`, OTLP export, and the `/panel` SSE dashboard; on headless machines `cospi tui` is the alternative interaction surface. Observability hookup is copy-paste ready: drop one `otlp.json` to export traces/metrics/logs to SkyWalking, Jaeger, Tempo, or any OTLP backend — see [Quick Start §Observability](https://cospi-agent.github.io/cospi/en/quickstart).

**Plugins & pi Runtime Extensions**
- **Manifest capability declarations**: five declaration kinds — `permissions`, `requires_host`, `min_core_version`, `manifest_version`, `requires`/`provides` (`transport` is a derived field). When the load gate is not satisfied (`requires_host ⊄ provides_host`, core below `min_core_version`, or an unparseable manifest version) the plugin is skipped with an explicit warning — skip ≠ failure, never a silent downgrade. `cospi plugin inspect` shows per-item ✓/✗, and `cospi doctor` names the same skips.
- **Daemon plugins**: Permission gates, `requires` dependency ordering, persistent cron, idempotent effects, custom HTTP/SSE routes, and a multi-source [marketplace](https://github.com/cospi-agent/marketplace) with `sha256` verification.
- **pi runtime extensions**: Manual `pi-extensions.json` and plugin-declared `api.piExtension`, authorized per ticket, with plan-phase narrowing, `0600` non-secret config injection (`COSPI_PI_EXT_CONFIG`), and required-extension preflight.
- **magpie**: The optional [magpie plugin](docs/en/magpie.md) adds cospi to magpie's Agents page (magpie writes the model into `~/.cospi/magpie.json`, which ModelGW reads as a global override) and opens the cospi panel as a page in magpie's window.

**Knowledge & Self-Evolution**
- Local wiki with FTS5 search, Router inventory injection, and ACL-aware external synchronization.
- Personal memory and knowledge with `curate` → `review` approval.
- Managed repository worktrees (`repofs`), Git stack / GitButler integration, and guarded self-evolution.

## Repository Structure

| Package / Directory | Responsibility |
| --- | --- |
| `packages/core` | Engine, SQLite + Drizzle tables, grants, redaction, drift guard, wiki, OTLP, self-evolution |
| `packages/modelgw` | Model routing, auth/OIDC, budgets, usage ledger |
| `packages/kernel` | pi worker supervision, per-ticket agent directories, L1 VM, minimal environment |
| `packages/router` | Front desk, history folding, dispatch, trigger triage |
| `packages/plugin` | PluginHost, permission gates, marketplace manager, pi extension pipeline |
| `packages/channel` | Channel bus, delivery isolation, deduplicated notifications |
| `packages/cli` | CLI, scaffolder, diagnostics, backup/restore, service management |
| `packages/magpie-plugin` | magpie plugin: Agents-page adapter + cospi panel page |
| `packages/repofs` | Worktree isolation and branch integration |
| `packages/webview` | Panel UI and SSE events |
| `plugins/` | Built-in webapp and console; other integrations ship via the marketplace |
| `functions/` + Runner protocol | L2 lightweight execution and pinned functions; backends are marketplace plugins |

## Ecosystem and Design Tracks

- **Starter Kits & Templates** ([#50](https://github.com/cospi-agent/cospi/issues/50)): plain, personal, and team kits, template overlays, selectable channels, skills, and pi extensions. See current docs and issue status for implementation details.
- **Multi-Node & Hub-Node** ([#52](https://github.com/cospi-agent/cospi/issues/52)): Git for declarations, per-node append-only JSONL for facts, no SQLite synchronization, and async collaboration through marketplace plugins.
- **Marketplace Ecosystem**: [Plugins](https://github.com/cospi-agent/marketplace) and [skills](https://github.com/cospi-agent/skills), including personal review, team approvals, operations alerts, and thin messaging adapters.

## Deployment Prompt for Coding Agents

```text
Deploy cospi using published npm packages (Node.js >= 23.6, npm, Git):

1. npx @cospi/cli@latest create --template personal --pm npm --no-install
   Placement rules: personal homes in ~/.cospi (the tool's home; a positional name like my-agent is
   a name, not a location — use --dir <path> to change the target); team lands in the current
   directory (falling back to ./cospi-project/ when it is non-empty). An existing non-empty target
   is never overwritten (prompted rename/merge/abort). Port is optional (default 3470) and probed
   at creation: when taken, a free port is suggested and written to gw.json (the occupying process
   is only reported, never killed). Default user name: personal = system user, team = admin;
   override with --user <name> (the principal ticket-face name).
2. cd ~/.cospi and run npm install (include devDependencies).
3. From this workspace root, use npx @cospi/cli for every CLI command.
4. Store credentials with npx @cospi/cli env set KEY_NAME VALUE;
   reference them as env:KEY_NAME in gw.json. Never commit plaintext keys.
5. Run npx @cospi/cli service start, then npx @cospi/cli doctor.
6. Submit a task with npx @cospi/cli submit "Summarize this workspace" --user me --channel cli.
7. Inspect npx @cospi/cli ls, npx @cospi/cli show TICKET_ID, and npx @cospi/cli usage.
8. Verify the panel at http://localhost:3470/panel.
9. External-facing access always uses tokens: npx @cospi/cli token issue --user me --scope admin
   issues an admin ticket (admin = full read + approvals/management; panel/chat/worker are narrower),
   and every request carries Authorization: Bearer tk_... Rotate with
   npx @cospi/cli token rotate <user> (new ticket in, old one rejected immediately) and revoke with
   npx @cospi/cli token revoke <user>. With the daemon running the same semantics are served on
   /v1/admin/tokens (admin-only); offline they write <stateDir>/principals.json directly. Both apply immediately.
10. Verify approvals and the audit bundle: npx @cospi/cli curate (submit) -> npx @cospi/cli review
    (approve/reject) -> npx @cospi/cli pending (blocker list), all recorded; then pull one ticket's
    full record with the audit bundle endpoint (panel ticket row exports it too):
\1curl -s "http://127.0.0.1:3470/panel/audit?ticket=TICKET_ID&format=jsonl" -H "Authorization: Bearer $TOKEN"
    (six row kinds: export/ticket/assignment/stage/ledger/event).
11. Before installing a plugin run npx @cospi/cli plugin inspect: read permissions / requires_host /
    min_core_version / manifest_version (host gate shows per-item pass/fail). A plugin whose
    requires_host is not satisfied by the host (or whose core is below min_core_version, or whose
    manifest version cannot be parsed) is skipped with an explicit warning — a loud skip is normal
    protection (skip != failure), never a silent downgrade.
12. On headless machines use npx @cospi/cli tui as the alternative interaction surface
    (set COSPI_URL to the daemon or a remote deployment).
13. On Windows read docs/windows.md first: one node manager only (mise recommended,
    winget install jdx.mise), triage PATH with where node / Get-Command node -All, disable the
    WindowsApps app-execution alias (ghost stub), and let cospi doctor report the node resolution
    truth; cospi create ships a .node-version anchor (fnm/mise/Volta all read it).


Do not replace the scoped package name with npx cospi.
Install optional marketplace plugins only after inspecting their permissions.
```

## Brand

The minimal line cat forms π: a horizontal body and two legs connect the cat mascot to the pi runtime. [Black/gold icon](docs/public/logo.svg), [light-background monochrome](docs/public/logo-light.svg), and [dark-background gold](docs/public/logo-dark.svg) use the same vector paths.

## License

MIT. See [LICENSE](LICENSE).
