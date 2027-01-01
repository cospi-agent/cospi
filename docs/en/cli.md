# CLI Reference

Single entry: `npx @cospi/cli <command>` — inside a generated workspace that resolves to the locally installed CLI. In the cospi source repo the equivalent is `node packages/cli/src/main.ts <command>`; under pnpm inside a generated workspace it is `pnpm exec cospi <command>`. This page writes the bare `cospi <command>` as shorthand for all three. There is no `npx cospi` — the package is `@cospi/cli`.

**Flag syntax**: the argv parser only treats `--xxx` as a flag. A single-dash `-n` is not a flag — it lands in the positional list, so `service logs -n 100` silently falls back to the default 40 lines. Write `--n 100`.

Global environment variables: `COSPI_HOME` (state directory: **unset = the nearest ancestor directory containing `cospi.json`**, and only when none exists `<cwd>/.cospi` — so the daemon always runs in the project `cospi create` built), `COSPI_TOKEN` (enables authentication when set). Full Chinese reference: [CLI 参考](/cli).

## Workspace creation

| Command | Notes |
| --- | --- |
| `cospi create [dir] [--template plain\|personal\|team\|<spec>] [--channels a,b] [--market-plugins a,b\|none] [--pi-ext a,b\|none] [--skills a,b] [--pm npm\|pnpm\|yarn\|bun] [--install] [--dir <path>] [--port N] [--user <name>] [--remote <url>]` | Scaffold a digital-employee workspace (`cospi init` is a legacy alias; `create` is the only creation entry). Generates `package.json`, `cospi.json`, the directory tree, `config/grants.json`, the pre-commit audit hook, the initial commit, and the short `soul.md`/`AGENTS.md` baseline. Placement rules (issue#100): personal homes in `~/.cospi` (a positional is a name, not a location; `--dir` changes the target; an existing non-empty target prompts rename/merge/abort and is never overwritten), team lands in the current directory (falling back to `./cospi-project/` when non-empty), `--port` defaults to 3470 with an occupancy probe at creation (an occupied port is swapped for a free one and written to `gw.json`; never kills the occupying process), the default user name is the system user (personal) or `admin` (team) with `--user` override (the principal ticket-face name), and `--remote` attaches a git remote (content source/backup channel); see [Quick Start](/en/quickstart) |

## Processes and diagnostics

| Command | Notes |
| --- | --- |
| `cospi start` | Start the daemon (gateway + panel + worker scheduling + plugin loading). Idempotent: refuses a second instance |
| `cospi stop` | Stop the daemon (clears the pid) |
| `cospi service start\|stop\|restart\|status\|logs [--n N]\|install\|uninstall` | Service management: daemon lifecycle/status/logs; `install`/`uninstall` register/unregister autostart (platform support per command output) |
| `cospi uninstall [dir] [--yes] [--dry-run]` | **Remove an instance**: stop its daemon → unregister autostart → delete the instance directory → drop the global instance-registry entry. Defaults to the current instance (`COSPI_HOME`, else the nearest directory holding `cospi.json`). **Safety gate**: a target without a valid `cospi.json` is refused (non-zero exit, directory untouched); non-interactive runs must pass `--yes` |
| `cospi doctor [--prune]` | **Post-install/upgrade self-check**: schema, daemon, gateway, principals, oauth, approval templates, plugins, four-layer dependency consistency, ledger/ticket/wiki stats; lockstep or lockfile drift is an error. Also reports stale entries in the global instance registry (`~/.local/share/cospi/instances/instances.json`); `--prune` removes them |
| `cospi upgrade [target] [--dry-run\|--yes\|--no-restart\|--no-backup\|--skip-plugins\|--json]` | One-shot upgrade: lockstep packages → stop + snapshot → replay managed files → zero-model smoke run; auto-rollback on failure (still exits non-zero). See [Upgrade & Rollback](/en/upgrade) |
| `cospi upgrade status` | Read-only health: declared/installed/latest versions, lockstep, lockfile consistency, managed-file drift, migration ledger |
| `cospi managed-replay` | Upgrade replay surface (internal contract: `cospi upgrade` invokes it with the **newly installed CLI**): managed files + version migrations, single-line JSON output |
| `cospi hooks doctor` | Hook check: dangling subscriptions (events subscribed to but never fired — typos / retired names); non-zero exit when any exist |
| `cospi backup [file]` | Pack the state directory (default `cospi-backup-<date>.tar.gz`). Refused while the daemon runs |
| `cospi restore <file> [--force]` | Restore a backup into the state directory; existing data needs `--force`. Refused while the daemon runs |

## Tasks

| Command | Notes |
| --- | --- |
| `cospi submit "<task>"` | Dispatch. Flags: `--user`, `--channel`, `--alias`, `--repo`, `--sandbox`, `--exec external\|human`, `--caps a,b`, `--triage`, `--max-calls N` / `--max-tokens N`, `--public`, `--destructive readonly\|artifact\|reversible\|irreversible`, `--review-of <ticket>` |
| `cospi chat "<message>"` | Talk to the Router (may dispatch); `--user` / `--channel` |
| `cospi ls [--stage s]` | Ticket list + stages |
| `cospi show <ticket>` | Single ticket: timeline, ownership, ledger, report, human turns |
| `cospi usage` | Five-dimension ledger (trigger×consumer×purpose×class×transport) + recent stage durations |
| `cospi trigger "<event>"` | External event into the proactive queue; `--kind`, `--source`, `--key` (dedupe) |

## Triage

| Command | Notes |
| --- | --- |
| `cospi triage decide --ticket <id> --json '<state>'` | Turn adjudication (continue/conclude/escalate; the host decides, not the model) |
| `cospi triage ask --ticket <id> --question q --options a,b [--default a]` | Candidate question (options required) |
| `cospi triage reply --ticket <id> --choice x` | Human reply (includes approval turns: "批准执行" / reject) |

## Output contracts (output format)

| Command | Notes |
| --- | --- |
| `cospi format list [--ticket <id>\|--channel <ch>]` | List output formats available to the ticket/channel (id + one-line description, no schema); `--ticket` takes the ticket's channel, `--channel` names it directly, neither = full table (#134) |
| `cospi format get <id> [--ticket <id>\|--channel <ch>]` | Fetch one format's description + full JSON Schema (outside the channel / unregistered = error, no guessing) |

## Approval chain (curate → review)

| Command | Notes |
| --- | --- |
| `cospi curate --kind memory\|knowledge --path <logical path> (--file <file> \| --content <text>) [--person <id>]` | Submit a workspace file for review (audit hook writes evidence), into the pending queue; `cospi curate list` = `cospi pending` |
| `cospi review <pendingId> approve\|reject [--by <who>]` | **Approve = land** (only the exact approved paths are staged, never `git add -A`; a moved HEAD rejects, retryable) / reject = no landing; both recorded |
| `cospi pending` | Stuck list: pending rows + landing-stuck rows (state machine is retryable: `cospi review <id> approve`) |

With a running daemon the write goes through the command surface (single writer); truly offline takes the write lock and writes the state store directly (WAL, multi-process safe). The panel **Approvals** tab is the same queue as UI (admin/panel principals only).

### Destructive tiers (`submit --destructive`)

| Tier | Behavior |
| --- | --- |
| `readonly` / `artifact` | Light tiers: tagged, runs directly |
| `reversible` | Executor self-checks + patch snapshot |
| `irreversible` | Dry-run plan first (plan mode, PLAN_BLOCKED_TOOLS blocked, worker may only produce the plan) → after delivery `dryrun=awaiting` + `waiting_human` approval stack (role=approval) → `cospi triage reply --ticket <id> --choice "批准执行"` (or the panel) → an execution assignment re-runs (prompt carries the approved plan) |

- **Approval binds to `plan_hash`**: if the plan changes (different digest) the old approval is void; re-plan and re-approve.
- Reject closes the ticket (`ended`); approval timeout is fail-closed as rejection — irreversible work is never auto-approved on timeout.

## Runtime environment variables (set-only, never readable)

```bash
cospi env ls                                  # keys + remnant (last 4 chars + length) only
cospi env set <KEY> <value>                   # write, effective immediately (env:KEY refs, workers, plugins all see it)
cospi env rm <KEY>
```

The panel Env tab has the same semantics (writes need an admin ticket); `env:KEY` config references read from here (missing = fail-closed).

## Assets

```bash
cospi assets ls [prefix]                                 # list (leading A = archived)
cospi assets put <key> <file> [--ticket tkt_x] [--type mime] [--expires ISO]
cospi assets get <key> [out]                             # no out = stdout
cospi assets rm <key>
cospi assets sweep [--archive-days N] [--delete-days N]  # archive/delete; the daemon runs this daily
```

Keys are logical paths (S3 semantics; `../` and absolute paths rejected); locally an object and its child prefix are mutually exclusive.

## Knowledge and repositories

| Command | Notes |
| --- | --- |
| `cospi wiki "<query>" [--repo r] [--source s]` | Search (fused index, source filter) |
| `cospi wiki --page <repo>/<path.md>` | Read a page (ACL-gated; 403 without permission) |
| `cospi wiki --acl <repo>/<path> <persons\|public>` | Manage page ACL |
| `cospi repo add/list …` | Register managed repositories |
| `cospi integrate [--but] [--push]` | In-repo ticket integration (git stack or GitButler) |

## Executors and compute

| Command | Notes |
| --- | --- |
| `cospi submit --exec external "<task>"` | Dispatch to an external executor (pull surface `/v1/exec/*`) |
| `cospi submit --exec human "<task>"` | Human executor (submit = `waiting_human`; the reply delivers) |
| `cospi acp` | ACP v1 stdio thin adapter for local IDE/agent access (loopback only) |
| `cospi tui [--once\|--send text]` | Full-screen TUI (tickets/usage/chat views; `--once` for non-TTY single frame) |
| `cospi runner health\|list` / `cospi fn list\|run\|deploy\|invoke\|remove` | L2 lightweight compute and frozen functions (platform-neutral; backends are marketplace plugins). **Precondition: a loaded Runner-backend plugin declaring the `exec` permission** — no template declares it by default, so both return an empty face instead of failing (`cospi doctor`'s `runner 后端` row reports the state). An empty Runner face is not "no executor": dispatch goes through Supervisor plus per-dispatch worker tickets |

## Digital Employee

| Command | Notes |
| --- | --- |
| `cospi employee list` | List installed employees |
| `cospi employee show <id>` | Show employee details (capabilities, budget, version) |
| `cospi employee export <id> --out <file>` | Export self-contained package (sha256-verified) |
| `cospi employee import <file>` | Import employee package (sha256 verification + security gates) |
| `cospi employee install <id> [--from <source>]` | Install employee from source |
| `cospi employee upgrade <id> [--from <source>]` | Upgrade employee |
| `cospi employee rollback <id> [--to <version>]` | Rollback to previous version |
| `cospi employee uninstall <id> [--yes]` | Uninstall employee |

- **Employee ≠ person ≠ Principal**: An employee is a deployable agent identity with its own resource grants, budget buckets, and version bindings; `person` is a human principal, `Principal` is an auth ticket.
- **Self-contained package format**: `export` produces a sha256-verified package (Manifest + resource bodies + verification manifest); `import` verifies each file, any mismatch rejects.
- **Lifecycle four states**: install → upgrade → rollback → uninstall; upgrade failure auto-rolls back to old version snapshot.
- **Panel management**: `/panel/employees` (admin scope required) provides visual interface including capability editor, export/import closure, and employee-dimension monitoring.
- **Security gates**: Import checks sensitive files, inline plaintext keys, path traversal, and symlinks; any failure is fail-closed with zero writes.

Full specification: [Employee System Design](/employee-system) (Chinese).

## Plugin management

| Command | Notes |
| --- | --- |
| `cospi plugin list` | Installed plugins (state/permissions/source/version) |
| `cospi plugin install <spec> [--from <source\|url>]` | Install: local `.ts`/local directory/marketplace name; reinstalling the same name upgrades |
| `cospi plugin market [--all]` | Marketplace catalog; `--all` merges every source (each item tagged `@source`) |
| `cospi plugin source [add\|remove\|use]` | Multi-source management |
| `cospi plugin inspect <spec> [--from <source\|url>]` | Inspect without installing (permissions/version/source) |
| `cospi plugin enable\|disable <name>` | Enable/disable (takes effect on daemon restart) |
| `cospi plugin reload <name>` | Hot-reload one plugin (daemon required; failure restores the old instance) |
| `cospi plugin remove <name>` | Uninstall (registry + files) |
| `cospi plugin upgrade <name> [--from <source\|url>] [--force --yes] [--no-reload]` | Upgrade/downgrade one installed plugin (same version = no-op; downgrade needs `--force --yes`; failure auto-rolls back the previous snapshot, the command still exits non-zero; `--no-reload` skips hot reload) |
| `cospi plugin outdated [--from <source\|url>]` | List installed plugins that lag behind the registry version (comparison timeout 8s; same source as the "outdated plugins" row in `cospi doctor`) |

Plugins live in `<stateDir>/plugins/` and migrate with state. Default store: the built-in [official marketplace](https://github.com/cospi-agent/marketplace).

## Skill store

| Command | Notes |
| --- | --- |
| `cospi skill market [--all]` | Store catalog (one Git repo = one market) |
| `cospi skill inspect <name> [--from <source\|url>]` | Inspect without installing (SKILL.md metadata + env requirements with missing-key guidance) |
| `cospi skill install <name> [--from <source\|url>]` | Drop into `skills/` and write `config/skills.lock.json`; reinstalling the same name updates |
| `cospi skill update <name>` / `cospi skill remove <name>` / `cospi skill list` | Update / remove / list |
| `cospi skill source [add\|remove\|use]` | Multi-source management (same semantics as `plugin source`) |
| `cospi skill share <name> --to <person:alice\|@dev\|group:dev\|*> [--level read\|use]` / `cospi skill unshare <name> --to <subject>` | Share / revoke skill grants (writes the `config/grants.json` source of truth; bare name normalizes to `person:<name>`, `@dev` to a group) |
| `cospi grant [list]\|add <subject> <resource-id> [--level read\|use] [--note text]\|remove <subject> <resource-id>` | Generic grant surface (same rules for skill/mcp/workflow/pi_ext; unregistered resources are refused — no dangling grants) |

SKILL.md front matter can declare required environment variables in an `env:` block list (`- name: KEY / required: true / secret: true / desc: where to get it` — **key names only; values never enter the repo or the output**). `cospi skill inspect/install` lists missing keys and prints a `cospi env set <KEY> <value>` hint (a missing required key never blocks installation; it only points the way). Malformed declarations (no `name`, a `scope:` entry, a bad boolean) are refused by the security gate (fail-closed; `cospi doctor` also flags them). Skills are **only written to disk** (the agent follows SKILL.md; scripts are never executed). Source resolution: explicit `--from` > `COSPI_SKILLS_URL` > registered sources; official default: [cospi-agent/skills](https://github.com/cospi-agent/skills).

The panel's **Skills** tab uses the same data surface: `GET /panel/skills` (installed list + per-skill env requirements — **key names and set/unset state only, values are never echoed** — plus grant coverage `grants`: who holds `read`/`use`), `GET /panel/skills/market` (marketplace browsing, panel/admin scope), `POST /panel/skills` (`install`/`update`/`remove`, and grant add/revoke via `grant-add`/`grant-remove`: body `{op, name, subject, level?}`, admin write gate, 403 otherwise). The installed list is filtered by the caller's `.can` result (never all-open); inline env setting goes through `POST /panel/env` (admin gate; keys a skill declares as secret are masked as secret). Grant edits write the `resource_grant` source of truth (`config/grants.json`, same path as `cospi grant`): a bare name normalizes to `person:<name>`, `@group`/`group:` stays a group; `*` and `legacy:` subjects are rejected by the whitelist (revoking default deny is not a backdoor here); only registered catalog resources can be granted (dangling is refused, 404); `use` satisfies `read`, and revoking takes effect immediately.

## Identity and metering

**A credential is the identity — no account system.** Access tokens (tickets) define identity and permissions directly and are registered in `<stateDir>/principals.json` (0600, token→{user,scope,hard_cny,soft_cny,label,created_ts,created_by,last_used_ts,expires_ts}). **Several keys per person is a first-class case** (issue#261): one person may hold several tickets at once (one per device, one for an outbound service, one worker ticket per assignment), so the management surface addresses by person *and* by single ticket.

**Local passkey (WebAuthn, issue#161)**: the panel/local login can use a passkey; **only `http://localhost:<port>` works** (RP ID=localhost; `127.0.0.1` / LAN IP cannot be used for WebAuthn in Chrome, and the panel shows an actionable hint). An admin registers a credential for a person in the panel's Identity page (public key only); login goes through `POST /v1/auth/passkey/login/options|verify` and issues the same chat ticket as `/v1/auth/*` plus an HttpOnly `cospi_token` cookie. Challenges are one-time with short TTL (2 min login / 5 min registration); forged origin, challenge replay, counter rollback, and revoked credentials all return 401; mutating requests with a cross-origin `Origin` header return 403 (CSRF guard).

| Command | Notes |
| --- | --- |
| `cospi token list [--user <name>]` | Ticket list (always masked: `tk_...****last4`); `--user` lists every key that person holds, grouped per person, each row showing "last used (`last_used_ts`) / issued at / issued by (`created_by`)" |
| `cospi token issue --user <name> [--scope admin\|panel\|chat\|worker] [--hard N --soft N]` | Issue a named ticket: `tk_` + 48 hex (24 random bytes); `--hard`/`--soft` set daily budgets (CNY). New tickets record `created_by` — who minted them (daemon path = the calling person, offline direct write = `local`) |
| `cospi token rotate --key <ticket> \| --user <name>` | Rotate: issue new, void old (point-in-time switch, zero downtime); the old ticket is rejected immediately (fail-closed, no grace window). `--key` rotates that one ticket (**the default**, siblings stay usable); `--user` rotates **all** of that person's tickets (1:1, scope/budget/TTL carried over per ticket) |
| `cospi token revoke --key <ticket> \| --user <name>` | Revoke (recorded). `--key` voids that one ticket — the person's other tickets still log in and the output states how many remain; `--user` voids **all** of that person's tickets, silently dropping none |
| `cospi identity list` | Identity↔person mapping |
| `cospi identity issue <provider> <external_id>` | Issue a one-time claim code |
| `cospi identity bind <code>` | Bind a claim |
| `cospi identity revoke <provider> <external_id>` | Unbind (recorded) |
| `cospi identity person <person-id> [admin\|user]` | Create a member profile (default `user`; a repeated id is idempotent and never mints a second profile) |
| `cospi identity role <person-id> <admin\|user>` | Change a member's role; demoting revokes that member's admin-scope tickets on the spot, so no window is left where the role dropped but the ticket still says admin |
| `cospi reconcile --settlement <file> --rate <credits/CNY> [--day YYYY-MM-DD] [--tol CNY]` | Daily reconciliation (EXCEED over threshold + exit 1) |

**Authorization (scope, defined by the ticket):**

| scope | Surface |
| --- | --- |
| `admin` | Administrator: full read (others' tickets / audit bundles / ledger) + approvals and management |
| `panel` | Full board view (read-only observer) |
| `chat` | Self only (foreign audit bundles 403); default |
| `worker` | Executor |

- Tickets live in `<stateDir>/principals.json` (0600): **read on every request, edits take effect without restart**; every token action lands in `domain_events` (`token.issued|rotated|revoked`, including the voided ticket and the operator).
- **Per person or per ticket — say which (issue#261 behaviour change)**: `rotate`/`revoke` no longer take an ambiguous `<user|old ticket>` positional. `--key` touches that one ticket, `--user` touches the whole person; giving neither or both is refused (exit 1) rather than guessed. The old `revoke <user>` deleted only the **first** match yet still reported success — with several keys per person that meant "thought I revoked everyone, two keys are still live".
- **`last_used_ts` is throttled write-back, not per-request (issue#261)**: the auth gate resolves the ticket on every request, so writing straight through would rewrite `principals.json` per request. `createPrincipalTouch` caps it at **one write per ticket per 60 s** — hits inside the window only consult an in-memory map (zero I/O); outside it, one read, one field change, one write. "Was this key used recently?" stays answerable (the first hit and any hit 60 s later both write) without the hot path scaling I/O with traffic.
- Two paths, same semantics: daemon running → `GET /v1/admin/tokens` (masked list, now also `last_used_ts`/`created_by`) / `POST` issue|rotate|revoke (admin-only, fail-closed; `rotate`/`revoke` must carry `match:"key"|"user"`, default `key`); truly offline → direct write under the write lock + `engine.emit` for the same record. Both write paths take the same `--key`/`--user` (`match`) discriminator.
- Legacy full read unchanged: `daemon.secret` / `COSPI_TOKEN` / compatibility tokens (CLI token scope=admin).
- **Issuance-time principal check (issue#263)**: `principals.json`'s `user` and `person.id` used to be two namespaces that never checked each other, while attribution, ledger scoping and audit lookups all align on that `user` string ⇒ a typo silently disabled the self-only narrowing (scoping to a name that doesn't exist = seeing nothing, while admin-tier accounting kept attributing to a phantom identity). Issuance now blocks it: `user` must match a member profile or be the local alias `local`; an empty `person` table (the personal/plain template default) still issues freely, so single-user installs are untouched. Role is the tier source of truth: a profile whose role isn't `admin` can't be issued an `admin`-tier ticket (pairs with the revoke-on-demotion rule). Checked **at issuance only** — the hot path never re-queries the `person` table per request.
- The panel serves one SPA scoped by principal: admin/panel = full + Approvals tab; chat = self only, no approval surface (not rendered by the UI).
- Budgets: `hard_cny` daily hard cap (next call over cap is 429), `soft_cny` soft line (crossing emits one `budget.soft` domain event); effects are `once_key` idempotent (same once = one row; repeats dedupe).

## Audit bundle (the full record of one ticket)

| Command | Notes |
| --- | --- |
| `cospi template list [--all\|--installed\|--from <source>]` | Browse built-in, installed, and configured `AssetFeed` / `MarketplaceSource` template feeds (stored in shared `state/sources.json`, never colliding with `/panel/registry` / `registry_query`) |
| `cospi template install\|update\|remove <name>` | Install/update templates into `bundles/templates/<name>` + `config/templates.lock.json` (passing all four security gates: sensitive files, inline plaintext secrets, path traversal, symlinks); unreachable custom/intranet sources never silently fall back to the official feed |
| `cospi template source [list\|add\|remove\|use\|default\|probe]` | Manage multi-source template feeds in `state/sources.json` (default source pointer + per-source health probe; zero external network calls for intranet feeds) |
| `cospi audit` | **Grant audit** (the pre-commit hook body, read-only): cross-checks manifests (`config/grants.json` / `config/repos.json` / `cospi.json`) against the staged resource inventory — dangling grants / staged deletions of resources / missing manifests / secret-like content block the commit (non-zero exit); never writes the DB or catalog |

The full record of one ticket (**audit bundle**) comes from the panel ticket-row "audit bundle / jsonl" export links (also inside the ticket detail), or straight from the endpoint:

- `GET /panel/audit?ticket=<id>&format=json|jsonl` (Bearer ticket; panel port 3470 by default)
- `json` = whole bundle (`{exported_ts, ticket, assignments, timeline, ledger, events, tool_history, artifact_links, im_notify, effects}`); `jsonl` = one record per line, six `kind` values first (`export / ticket / assignment / stage / ledger / event`, M10 contract), then four added by issue#236 (`tool_history / artifact_link / im_notify / effect`, each capped — aggregated by `Engine.auditBundle`)
- Access: owner / admin / panel may pull; a `chat` ticket pulling a **foreign** bundle gets 403 (the whole execution history — there is no "just a peek")

### Read-only aggregate surfaces (issue#236)

Panel read-only surfaces mirror the admin surfaces and share their data sources (`Engine.toolTrace` cross-assignment aggregation / `Engine.decisionReplay` DB ∪ archive replay; read-only, zero new tables or writes):

- `GET /panel/trace?ticket=<id>&limit=<N>` — `{ticket, chain}` same shape as `/v1/admin/trace`; assignment nodes carry a `trace` array (N per assignment, ≤1024 clamp; panel default 1024, admin default = no trace array)
- `GET /panel/tree?ticket=<id>` — ticket tree (parent–child chain): `{ticket, root, depth, members[], truncated}`, walking `ticket.parent_id` to take the whole tree the anchor ticket sits in; each member carries `depth` (levels below the root, root = 0) / `stage` / both ledgers (`cost` = settled, `cost_external` = reported_external listed separately, never merged) / per-stage durations `steps` and `total_ms`. Members ≤200 tickets, duration rows ≤2000, `truncated=true` when capped (truncated, never thrown); non-full principals see only their own tickets
- `GET /panel/decisions?point=&subject=&since=&limit=50` — decision replay: DB `decision_log` window ∪ archive JSONL (ts descending, limit ≤200); non-full principals replay only their own tickets' decisions
- `GET /panel/events?scope=ticket|assign|trigger|actions|all` — domain_events aggregated by category (`{scope, truncated, groups}`, each row carries a ticket-jump anchor `ticket` field); `&format=csv|jsonl` exports; without `scope` = SSE / `?since=` cursor behavior unchanged
- `GET /v1/admin/ticket?id=<id>&track=<N>` — with `track` the response gains `data.tool_trace` (N per assignment, ≤1024)

## Typical inspection flow

```bash
cospi doctor          # self-check
cospi ls              # are all tickets there
cospi usage          # does the ledger add up
cospi wiki "architecture"   # search works
cospi token list      # tickets present (masked)
```

Pull the full record of one ticket (audit bundle jsonl, one record per line — pipe to grep/jq):

```bash
curl -s "http://127.0.0.1:3470/panel/audit?ticket=tkt_x&format=jsonl" \
  -H "Authorization: Bearer $TOKEN" | grep '"kind":"stage"'
```
