# Quick Start

Go from a new workspace to an audited task. Requires **Node.js ≥ 23.6, npm, and Git**. Published packages run compiled JavaScript; direct TypeScript execution is for source development.

## 1. Create a workspace

No global CLI installation is required. **A personal digital employee (`--template personal`) homes in `~/.cospi` by default** (a hidden "tool home"; a positional name is a name, not a location — use `--dir <path>` to change the target):

```bash
npx @cospi/cli@latest create --template personal --pm npm --no-install
cd ~/.cospi
npm install
```

**Placement rules (issue#100)**: personal defaults to `~/.cospi`, and if the target already exists/is non-empty you are prompted to rename/merge/abort — existing files are **never overwritten**. team lands in the **current directory**; if that is non-empty it falls back to a `./cospi-project/` subdirectory (confirmable interactively; `create <project-name>` may carry the project name). `--dir <path>` changes any target. **Port is optional (default 3470)**: creation probes for occupancy and, when taken, suggests a free port (auto-picked or chosen interactively; the occupying process is only reported, never killed) and writes the result to `gw.json`. **Default user name per template**: personal = the system user name, team = `admin`; override with `--user <name>` or interactively (the principal ticket-face name; a name is attribution, a token is the credential — see the auth section). **git remote**: asked once interactively and skippable (optional for personal, recommended for team); use `--remote <url>` non-interactively. A remote is only a content source/backup channel and never changes version-layer semantics.

The scaffolder creates `package.json`, `cospi.json`, the standard directory tree, `config/grants.json`, credential ignore rules, a grant-auditing Git hook, and an initial commit, plus a short shared baseline: `soul.md` (personality; the personal section is kept separate and never overwritten by upgrade replays) and `AGENTS.md` (runtime constraints). The generated workspace declares `@cospi/cli` (plus the `typescript` / `@types/node` toolchain) in `devDependencies`; install them with a normal `npm install`, not `--omit=dev`.

Run all following commands **inside the generated workspace root**, using `npx @cospi/cli <command>`. After installation this uses the local CLI. Do not substitute `npx cospi`: the package is named `@cospi/cli`, while its executable is named `cospi`. With pnpm, select `--pm pnpm`, run `pnpm install`, and use `pnpm exec cospi <command>`. A bare `cospi` command requires an explicit global installation (`npm install -g @cospi/cli`) or a package-script environment.

> Source contributors: clone the cospi source repository and run `pnpm install`; there, use `node packages/cli/src/main.ts <command>`. The source repository and a generated workspace are different directories.

Starter kits can be selected with `--template personal` or `--template team`; `--skills <name,name>` selects skills from the [official store](https://github.com/cospi-agent/skills), and `--skills none` disables skill installation. Skills may declare required environment variables in their SKILL.md front matter (`env:`); `skill install/inspect` names any missing key and prints an `npx @cospi/cli env set <KEY> <value>` hint (keys only, never values; malformed declarations are refused at install).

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

For foreground logs use `npx @cospi/cli start`. Open the control panel at `http://localhost:3470/panel` after diagnostics pass (passkey login requires `localhost`; `127.0.0.1` does not work for WebAuthn in Chrome).

### Authentication: personal machine / shared service

**Personal machine (default, no setup):** the CLI carries the locally generated `daemon.secret` automatically; paste the same token on first panel login. The machine itself is the trust boundary — everything works without issuing named tokens.

**Shared service / team use:** issue one named token per person (`principals.json`; a credential *is* the identity — no account system). Tickets are `tk_` + 48 hex:

```bash
npx @cospi/cli token issue --user bob --scope chat --hard 5   # issue: chat scope, 5 CNY hard daily budget
npx @cospi/cli token list                                     # list tickets (masked tk_...****last4)
npx @cospi/cli token list --user bob                          # every key bob holds (one person may hold several)
npx @cospi/cli token rotate --user bob                        # rotate all: every ticket of bob, 1:1
npx @cospi/cli token rotate --key tk_xxx                      # rotate one: that ticket only, siblings stay usable
npx @cospi/cli token revoke --user bob                        # revoke all: every ticket of bob
npx @cospi/cli token revoke --key tk_xxx                      # revoke one: that ticket only (says how many remain)
```

- Four scopes: `admin` (full read + approvals/admin), `panel` (full board read-only), `chat` (self only), `worker` (executor). External HTTP calls send `Authorization: Bearer tk_…`.
- Tickets live in `<stateDir>/principals.json` (0600); edits take effect immediately. `COSPI_TOKEN` (shared ticket) and `oauth.json` (OIDC) are alternatives.
- **Two personal-user paths** (none of them builds an account system — the credential *is* the identity): (1) **magic link** — `npx @cospi/cli panel` prints/opens a link carrying a one-time short-lived ticket; `npx @cospi/cli panel pair` mints a pairing code (another machine types the code once, then runs on the cookie). (2) **Bearer key** — `Authorization: Bearer tk_…` for scripts and the CLI; one person may hold several keys (`token list --user <name>` lists them, rotate with `--key` or `--user`).
- **Never commit or publish tokens.** Rotation has no grace window — on a leak, `token rotate --user <name>` replaces every ticket that person holds.

### Panel overview

Open `http://localhost:3470/panel` for the full audited view (one SPA, data scoped by ticket/principal). Navigation = **one flat TabsList** (never hardcode the tab count — check the `<TabsList>` in `packages/webview/ui/src/App.tsx`: `approvals` renders only when the backend returns approvals data, which happens in the full view only — admin / panel / a legacy shared ticket with no ticket face; `members` requires an admin ticket face (the roster is an admin-only face — every op there is a 403 for anyone else); `identity` renders for every ticket face, because its "who may manage me" card is a self-service face that reduced-scope tickets must also reach); the table below lists the everyday views, **not the complete list** (`kind:'chat'` tickets stay out of the board and the usage totals by default — `/panel/state?includeChat=1` includes them, one rule for both faces):

| Tab | One line |
| --- | --- |
| Board | Ticket list and ticket detail (stage timeline, ledger linkage with the two by_basis books, report); per-ticket "audit bundle / jsonl" export links = the full record of one ticket |
| Approvals | curate→review pending/stuck lists + approve/reject buttons (all recorded); data is served in the full view only (admin / panel / a legacy shared ticket with no ticket face) |
| Env | Runtime environment variables: set-only, never readable (list shows a remnant: last 4 chars + length) |
| Skills | Installed skills with their env requirements (key names and set/unset only; inline set) and per-skill grant coverage with allow/revoke, plus marketplace browse/install/update (writes are admin-only) |
| Events | domain_events stream |
| Triggers | External events and trigger rules |
| Usage | Five-dimension ledger aggregation + daily cost / hard budgets |
| Plugins | Marketplace install + enable/disable/uninstall of installed plugins |
| Resources | Resource catalog: unassigned resources, dangling grants |
| Run files | Ignored-file breakdown (disk usage / log tails / safe cleanup) + **drift card** (workspace drift detection) |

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

## 5. Approval chain: submit → approve → land

curate→review governs workspace file changes (every step recorded); destructive work has a separate pre-execution approval. Run through one cycle:

```bash
# ① Submit a workspace file for review (the audit hook writes evidence)
npx @cospi/cli curate --kind memory --path notes/plan.md --content "plan for the week" --person me

# ② List pending and stuck rows (the panel Approvals tab shows the same queue)
npx @cospi/cli pending

# ③ Approve = land (or reject; both recorded; only the exact approved paths are staged)
npx @cospi/cli review <pendingId> approve --by me
```

Destructive tiers (`submit --destructive readonly|artifact|reversible|irreversible`): `readonly`/`artifact` run after tagging; `reversible` adds executor self-checks + a patch snapshot; **`irreversible` plans first, then a human approves** — dry-run plan (plan mode, worker may only produce the plan) → the ticket enters the `waiting_human` approval stack → after approval an execution assignment re-runs (prompt carries the approved plan), and **the approval binds to `plan_hash`** (if the plan changes, the old approval is void; re-plan and re-approve):

```bash
npx @cospi/cli submit "Clean the cache directory" --user me --channel cli --destructive irreversible
npx @cospi/cli show tkt_x                                       # dryrun=awaiting, waiting for a human
npx @cospi/cli triage reply --ticket tkt_x --choice "批准执行"     # or approve in the panel; reject closes it
```

Approval timeout is fail-closed as rejection (irreversible work is never auto-approved on timeout).

## 6. Install marketplace plugins

The [official marketplace](https://github.com/cospi-agent/marketplace) is built in:

```bash
npx @cospi/cli plugin market
npx @cospi/cli plugin inspect self-review
npx @cospi/cli plugin install self-review
npx @cospi/cli plugin list
```

See the [plugin development guide (Chinese)](/plugin-dev) for daemon plugins and pi runtime extensions.

## 7. MCP access and magpie plugin

These are separate integrations; neither requires the other.

**Call cospi from magpie** through the single MCP tool surface: the daemon's HTTP endpoint `POST /v1/mcp` (stateless streamable HTTP; tool list: DESIGN §4.2 registry table — since #151 this is the only tool surface, there is no second face). The generated `config/mcp.json` lists the MCP resources the platform itself consumes, **not** a client snippet — copy the url-shaped snippet from `docs/mcp.example.json` instead and add it to magpie's MCP client configuration: `url` = `http://127.0.0.1:<port>/v1/mcp` plus `Authorization: Bearer ${COSPI_TOKEN}` (the ticket is the identity — tier, daily budget and ledger attribution all follow the ticket; there is no self-reported attribution env), then test `wiki_search`, `submit_task`, `ticket_query`, `usage_query`, and `format_list`. See the [integration guide (Chinese)](/integration).

**Let magpie manage cospi (agent adapter)**: run `magpie plugin add @cospi/magpie-plugin`; the Agents page shows a cospi row. `magpie cospi <model>` writes `~/.cospi/magpie.json`, and cospi ModelGW overrides the `worker` alias ahead of `gw.json`; `magpie cospi default` disconnects and restores the original values. The plugin also adds a page that loads the cospi panel inside magpie's window (`panel_url` configurable). See [magpie plugin](./magpie). cospi does not operate an MCP store.

## Observability quick hookup (OTLP, optional)

cospi exports OTLP/HTTP JSON with zero dependencies: drop one `otlp.json` into `<stateDir>/` and traces / metrics / logs start flowing — no engine changes, no extra packages. Recommended backend: **SkyWalking** (self-hosted open source, native OTLP, minutes to run); Jaeger / Tempo / commercial SaaS (e.g. Grafana Cloud) work the same way.

① Start an OTLP backend (skip if you have one; SkyWalking OAP as example — adjust ports to your backend):

```bash
docker run -d --name sw-oap -p 4318:4318 -p 12800:12800 apache/skywalking-oap-server
```

② Copy this into `<stateDir>/otlp.json` (change `endpoint`; field reference in [Configuration](../config)):

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "service_name": "cospi",
  "interval_s": 60,
  "traces": true,
  "metrics": true,
  "logs": true,
  "headers": {}
}
```

③ Run `npx @cospi/cli service restart` (`otlp.json` is read at daemon start), then `npx @cospi/cli service logs -n 100` should show the three export streams. For authenticated backends put credentials in `headers` (use `env:` references for secrets).

Invariants: the three streams succeed or fail independently with their own cursors (a failure never advances its cursor and retries next round); export never takes down the daemon. Framework-level model-call spans are enabled separately via the `OTEL_EXPORTER_OTLP_ENDPOINT` environment variable.

## 8. Managing Digital Employees

```bash
# List installed employees
npx @cospi/cli employee list

# Show employee details (capabilities, budget, version)
npx @cospi/cli employee show my-agent

# Export self-contained package (sha256-verified) for deployment on another machine
npx @cospi/cli employee export my-agent --out my-agent.pkg

# Import on another machine
npx @cospi/cli employee import my-agent.pkg
```

Employees are deployable agent identities with their own resource grants, budget buckets, and version bindings. They are distinct from `person` (human principal) and `Principal` (auth ticket). Panel-based management is available at `/panel/employees` (admin scope required). Full specification: [Employee System Design](/employee-system) (Chinese).

## 9. Operations and TUI

```bash
npx @cospi/cli service status
npx @cospi/cli service logs -n 100
npx @cospi/cli uninstall --dry-run
npx @cospi/cli uninstall --yes
npx @cospi/cli tui
npx @cospi/cli tui --once
npx @cospi/cli tui --send "Hello"
```

The TUI has tickets, usage, and chat views: Tab switches views, arrow keys scroll, i enters chat, and q exits. See [backup and upgrade (Chinese)](/upgrade) before moving a workspace.

## Next steps

[Architecture](./architecture) · [Comparison](./comparison) · [magpie plugin](./magpie) · [CLI reference](./cli) · [Configuration](./config) · [Multi-node collaboration (Chinese)](/multi-node)
