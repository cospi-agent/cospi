# Configuration Guide

All configuration lives in the **state directory**. Resolution order (source of truth = `resolveStateDir` in `packages/cli/src/manifest.ts`): `COSPI_HOME` (absolute override) → **the nearest ancestor of the cwd that contains `cospi.json`** (the marker `cospi create` leaves) → only if neither exists, `<cwd>/.cospi`. So `cospi start`/`doctor` run wherever `cospi create` built the project; `.cospi/` is reached only when running in a directory tree without a `cospi.json`. Sample files: [docs/*.example.json](https://github.com/cospi-agent/cospi/tree/main/docs). Each entry notes when it takes effect. Full Chinese guide: [配置手册](/config).

## gw.json —— model gateway (required)

```jsonc
{
  "port": 3470,                        // daemon port (panel shares it)
  "providers": {
    "<name>": {                        // one key = one billing owner; the ledger splits by this
      "baseUrl": "https://…/v1",       // OpenAI-compatible endpoint
      "apiKey": "sk-…",
      "models": [{ "id": "model", "contextWindow": 128000, "maxTokens": 8192 }]
    }
  },
  "tiers": { "router": "model", "aux": "small model" }   // router = main chat model, aux = cheap judge
}
```

- Effective: read at startup (`cospi stop && cospi start` after edits).
- Dual deployment: personal tier points at a magpie forwarding endpoint, enterprise tier at a company gateway — only `baseUrl` changes, zero code branches.

## principals.json —— tokens and budgets (optional)

```jsonc
{
  "<tk_…ticket>": { "user": "bob", "scope": "chat", "hard_cny": 0.5, "soft_cny": 0.3 }
}
```

- Entries are normally written by `cospi token issue --user <name> [--scope …] [--hard N --soft N]`: the ticket is `tk_` + 48 hex (24 random bytes), **the key is the access token**, file mode 0600, display always masked `tk_...****last4` (manual edits also work).
- `scope`: `admin` (administrator: full read of others' tickets / audit bundles / ledger + approvals and management) / `panel` (full board view) / `chat` (self only; foreign audit bundles 403; default) / `worker` (executor).
- `hard_cny` / `soft_cny`: daily hard cap (over cap the gateway 429s the next call) / soft line (crossing emits one `budget.soft` domain event).
- Keyless local face mounting conditions (issue#262): `POST /v1/auth/local` exists **only while bound to loopback** (bound to `0.0.0.0`/a NIC address it answers 404, not 403 — a prober gets no signal that a keyless door is here), and it additionally requires `principals.json` to be **0600** plus the session ticket present in that roster; what it mints is a chat-tier, person-bound ticket ⇒ keyless ≠ full read. Arming and closing it: see `docs/en/cli.md` §command table (`cospi panel local` arms it, `cospi token revoke --user local` closes it — revoking closes the face, no auto re-mint).
- Issuance-time check (issue#263): `user` must match a member profile in the `person` table (an empty table — the single-user template default — still issues freely; the `local` alias is exempt). A profile whose role isn't `admin` cannot be issued an `admin`-tier ticket. Checked at issuance only; the hot path never re-queries the `person` table.
- Effective: **read on every request, edits take effect without restart**. Rotate/revoke via `cospi token rotate|revoke` (issue new, void old — the old ticket is rejected immediately, fail-closed; with a running daemon the same semantics go through `/v1/admin/tokens`, admin-only); every action lands in `domain_events`.
- Addressing (issue#261, several keys per person): `rotate`/`revoke` with `--key <ticket>` touches that one ticket, `--user <name>` touches **all** of that person's tickets; exactly one must be given and the old positional form is gone. `POST /v1/admin/tokens` expresses the same thing via `match:"key"|"user"`, default `key`.
- Metadata: `last_used_ts` (when the ticket last passed the auth gate; throttled write-back, at most one write per ticket per 60 s) and `created_by` (who minted it) sit alongside `label`/`created_ts`/`expires_ts`, echoed by both `cospi token list` and `GET /v1/admin/tokens` (always masked).
- Coexists with legacy: `daemon.secret` / `COSPI_TOKEN` / compatibility tokens (CLI token scope=admin) keep full read. Template: `docs/principals.example.json`.

## oauth.json —— OAuth resource server (optional)

```jsonc
{
  "jwt": { "alg": "HS256", "secret": "…" },         // or RS256: { alg:"RS256", "publicKeyPem":"…" }
  "issuer": "https://your-idp", "audience": "cospi",
  "auto_project_person": false                      // true = auto-create person for unclaimed identities
}
```

- Effective: read at startup. Signature failure never falls back to tickets; an unclaimed identity degrades to `oauth:<sub>`. Template: `docs/oauth.example.json`.

## oidc.json —— OIDC relying party (optional)

```jsonc
{
  "issuer": "https://your-idp",                      // normalized on read: whitespace and trailing slashes stripped
  "client_id": "cospi",
  "client_secret": "env:COSPI_OIDC_SECRET",          // omit entirely for a public PKCE client
  "redirect_uri": "http://127.0.0.1:3470/v1/oidc/callback",
  "scopes": ["openid", "profile", "email"],
  "identity_claims": ["sub", "email"],               // claims scanned for the whitelist (default: sub + email)
  "claim_map": { "alice@corp.com": "alice" },        // explicit whitelist: claim value -> person id
  "auto_create_person": false,
  "discovery_ttl_s": 3600,
  "session_ttl_h": 72,                               // lifetime of the session ticket the login mints; a session ticket is not a permanent credential
  "static_metadata": { "issuer": "…", "token_endpoint": "…", "jwks_uri": "…" }   // set it and nothing leaves the host
}
```

- Division of labour with `oauth.json`: that file **verifies tokens others issued** (resource server), this one **goes and gets tokens from an IdP** (relying party). Different field shapes, different failure modes — deliberately **not merged**, merging would make "which side owns which field" a second source of truth.
- Effective: read at startup; `cospi doctor` prints the normalized issuer under `oidc`. A missing `env:` secret fails the load instead of silently meaning "no IdP configured".
- Without `static_metadata`, Discovery is an outbound call. **A failed Discovery is a loud error**, never a silent fallback to static config (a wrong IdP is not the same as no IdP). Air-gapped intranets must fill in `static_metadata`.
- `claim_map` is a **whitelist**: unlisted claim values never map, so directory churn cannot mint cospi identities. Auto-creating people needs `auto_create_person`, and new people start as `user`.
- Resolution order: `claim_map` -> exact `identity` binding (`oidc:<issuer>` + `sub`) -> auto-create, and only if that switch is on. The same `sub` under another issuer is a different identity; there is no bare `sub` lookup.
- The two login routes (`GET /v1/oidc/login`, `GET /v1/oidc/callback`) are reachable anonymously. The IdP token obtained at callback **never enters the cookie**: what goes out is a cospi-issued session ticket, and `session_ttl_h` later forces a fresh trip through the IdP.
- Template: `docs/oidc.example.json`.

## plugins.json —— plugin load list

```jsonc
[
  {
    "module": "@cospi/webapp",            // @cospi/<name> = official namespace (resolves to plugins/<name>.ts); paths also work
    "name": "webapp",
    "enabled": true,
    "permissions": ["channel", "http"],   // capability allowlist: submit/trigger/cron/channel/exec/http/effect/events/knowledge
    "requires": [],                       // dependency plugin names (topological load; provides injected as api.deps)
    "config": { "user": "webuser" }
  }
]
```

- Built-in plugins (shipped with the package): `webapp` (the panel channel) and `console` (a minimal channel sample). Since #63 `archive` / `feishu` / `qqbot` / `github-sync` / `git-mr` / `knowledge-sync` and the rest live in `cospi-agent/marketplace` — install with `cospi plugin install <name>`, then configure; since #64 the compute Runner backends (formerly `cfworker`) land there too, and `cospi fn` / `cospi runner` stay the vendor-neutral entries; `@cospi/magpie-plugin` is the agent adapter + page plugin loaded inside magpie (not a cospi daemon plugin) and ships separately.
- Effective: loaded at startup (`enabled=false` unloads); a load failure only affects that plugin. Full sample `docs/extensions.example.json`; write your own per the [plugin development guide (Chinese)](/plugin-dev).

## L2 compute face: `cospi runner` / `cospi fn` (issue #64, optional)

- **Vendor neutral**: the kernel repo keeps only the Runner **protocol** and the `functions/` asset contract — zero vendor names. Vendor backends (OpenCompute / Cloudflare / internal FaaS) all land as marketplace plugins (`cospi plugin install <name>`, then configure); `cospi runner` / `cospi fn` are the neutral entries.
- **Command face**: `cospi runner health|list` lists the registered Runner profiles (capability tiers + health probe); `cospi fn list|run <name> [--args '<json>'] [--person x]|deploy <name> [--runner r]|invoke <name> [--args '<json>']|remove <name> [--runner r]` is the pinned-function face. Both load only plugins that **declare the `exec` permission** (`only:["exec"]`, CLI process only); a missing or empty `plugins.json` errors out with `plugins.json 缺失或为空(Runner 由插件注册)` — no built-in sandbox, no silent downgrade.
- **Runner protocol** (`ExecProvider`, structurally identical to core's `RunnerLike`): `{name, capabilities?, health(), run(input), deploy?, invoke?, remove?}`; `capabilities` defaults to `["ephemeral"]`. `ephemeral` = one-shot lightweight execution (`cospi fn run` / `cospi runner` — consumed inside a Ticket, never on the Router chat tool face); the **`deployed`** tier is the only one that needs `deploy/invoke/remove` and backs `cospi fn deploy/invoke/remove` (deploy / call by name / retire a pinned function).
- **Runner picking (fail-closed)**: `function.json`'s `runner` field or `--runner` names the target Runner; an unregistered name is an error that lists the alternatives. Without a name the **first Runner declaring the required capability tier** wins; having none at all is an error. A named Runner that lacks `invoke` still errors out on `fn invoke` — it never silently switches backends.
- **`functions/<name>/function.json`** (under the state directory; Git is the single source of truth): `{name, version, entry, runtime, runner?, description?, inputSchema?, allowHosts?, timeoutMs, maxArtifactBytes, triggers?}`. `allowHosts` defaults to empty = **zero egress**; `entry` rejects `..` and absolute paths; a symlink, a sensitive file name, an inline secret, or any file over `maxArtifactBytes` records `issues` → deployment and invocation are both refused **and the function is never registered as a resource**, so it cannot even be granted.
- **Grants and accounting**: a function registers as the `fn:<name>` resource and every call passes the `use` gate first (refused = `fn:<name> 未授权(use 闸拒绝)`); each run writes `usage_ledger` (`channel=runner`, `purpose=function`, `transport=runner`, `cost=0`) and emits `fn.executed` / `fn.failed`, while `deploy` emits `fn.deployed` and `remove` emits `fn.removed`.
- **Scaffolding face (what a Runner plugin author needs)**: `cospi create [dir] --template plain|personal|team|<spec>` (`team` is a **`--template` value**, not a `--kit` flag; all three kits live in `packages/cli/templates/kits/`); **non-TTY = non-interactive** (scripts / `CI=true` / pipes: `!stdin.isTTY || !stdout.isTTY`) — then nothing is asked, flags decide everything deterministically, the package manager is detected from the lockfile and **nothing is installed automatically** (pass `--install` for that), and `--remote` must be a full git URL when non-interactive.

## config/routes.json —— scene routing groups (issue #122, optional)

```jsonc
{
  "version": 1,
  "scenes": {
    "ask":     { "members": ["ask-cheap", "worker"], "routing": "order", "class_cap": "s" },
    "coding":  { "members": ["coding-strong", "worker"], "routing": "order", "class_cap": "l" },
    "wuyiwei": { "members": ["worker"], "routing": "order", "budget": { "hard_cny": 20, "soft_cny": 10 } }
  },
  "override": { "explicit_alias": "bypass_scene" }
}
```

- **Location**: asset tree `config/routes.json` (asset-version layer — same tree as skills/workflows, pinnable by asset version; written by `cospi create`).
- **A scene is the sole subject of routing and budget** (any name: a purpose name / a personal name = user name / a group name). A person is only recorded in `usage_ledger.user` and never blocked — to limit a person, create a personal scene with the same name; there is only one mechanism.
- **Fields**:
  - `version`: only `1` (required).
  - `scenes`: the scene table (required; empty table = `{}`); key = scene name, value = scene config:
    - `members` (required): ordered candidate chain (gw.json alias names, non-empty, no duplicates within the chain) — `routing: "order"` walks it hop by hop.
    - `routing` (required): only `"order"` (closed vocabulary, open for extension).
    - `class_cap` (optional): `"s" | "m" | "l" | "xl"` (same vocabulary and predicate as gw.json alias `class`: single source `isModelClass` in `@cospi/core`, reused by modelgw `isAliasConfig`) — candidate aliases whose class exceeds the cap are filtered out (not selectable).
    - `budget` (optional): `{ "hard_cny": 20, "soft_cny": 10 }` scene daily budget cap (CNY / local day; `hard_cny` required and non-negative, `soft_cny` optional and should be ≤ `hard_cny` — above hard only warns, never errors; crossing hard = 429, crossing soft = `budget.soft` event — enforcement lands in #124).
  - `override.explicit_alias` (optional): `"bypass_scene"` = built-in policy (explicit `--scene`/`--model-alias` bypasses chain selection while attribution still follows the resolution order, and still charged against the scene cap); it may also name a scene defined in `scenes` (explicit override is pinned to that scene and charged against its cap); a **dangling reference** (undefined scene / unknown policy) → error (fail-closed).
  - Keys starting with `_` are comments (not parsed; `_说明`/`_字段说明` in the example can be kept as-is).
- **Resolution order (four levels)**: explicit `--scene`/`--model-alias` > **personal scene** (user name hits `scenes`) > **purpose scene** (purpose name hits `scenes`) > `default` (`scenes.default`, otherwise gw.json `default_alias`, default `worker`). An explicit `--model-alias` bypasses the chain but still belongs to the resolved scene (bypass the chain, not the cap).
- **Validation (fail-closed)**: invalid JSON / missing or non-1 `version` / missing `scenes` / missing or empty `members` / **duplicate member** (same alias repeated in one `members` chain) / bad `routing` / bad `class_cap` / negative `budget` / unknown fields / dangling `override.explicit_alias` → **error naming each scene**, never a silent fallback. A missing file, or `{"version":1,"scenes":{}}`, is an empty table = zero change to current behavior (everything goes to `default_alias`).
- **Warning only, never blocks**: `budget.soft_cny > budget.hard_cny` (the soft line would never fire) **only warns** — parsing still succeeds and the warning is collected via `parseRoutes(text, warnings)`; `sceneBudgetOf`'s `warnings` share the same wording (including the compatibility principal fallback path). No throw, no silence (unlike a negative `budget`, which is fail-closed).
- **Compatibility fallback**: when a scene has no `budget`, fall back to the same-named principal's `hard_cny/soft_cny` (existing `principals.json` budgets read as that user's personal-scene compatibility budget, so migration is smooth); when the scene has a `budget`, the scene wins.
- **Orthogonal to format**: a `scene` decides routing and budget only and **never picks an output format** (output templates belong to `format`/`spec`, see #126 G4).
- Template: `packages/cli/templates/config/routes.json` (managed file; upgrades never overwrite user edits; ships with two starter scenes `default`/`ask` whose members use the built-in DEFAULTS aliases `worker`/`local`). Annotated example: `docs/routes.example.json`.

## config/output.json —— output format and actionRef callbacks (issues #127/#131, optional)

```jsonc
{
  "version": 1,
  "channels": {
    "*": { "format": "report" },
    "web:hook": { "format": "approval", "capabilities": { "stream": true, "callbacks": true } }
  }
}
```

- **Location**: `config/output.json` under the state directory (missing file = factory default `{"version":1,"channels":{"*":{"format":"report"}}}`); `"*"` is the wildcard default, exact channel names override. Load is fail-closed: bad JSON/shape or an unregistered format throws — never a silent fallback.
- **Keys**: `channels.<channel>.format` (must be registered; default `report`); `capabilities.stream` (whether the channel consumes streaming frames — **default `false`**, undeclared = off, and a `stream` method must exist); `capabilities.formats` (supported formats, default/`["*"]` = unrestricted); `capabilities.callbacks` (whether the channel reports interactive callbacks — **default `false`**, see #131).
- **actionRef defaults** (issue #131, engine-level defaults, not keys of this file; overridden per reference via `createActionRef`'s `maxUses`/`ttlMs`): `max_uses` defaults to `1` (one-shot button, invalid after one click); `ttl` defaults to `86400s` (24 hours — expired buttons cannot be clicked; only an explicit `null` means non-expiring).
- Full Chinese guide: [配置手册](/config).

## Listening address and public URL (issue #81)

- `gw.json` `host` (default `127.0.0.1` loopback; the CLI `--host` flag overrides it, and the `COSPI_HOST` env is the last fallback — **priority: flag > config > env > default**).
- `gw.json` `public_url`: the **advertised public URL** (for panel sharing and links) — kept separate from the bind address: binding `0.0.0.0` does not define what the public address is.
- **The CLI resolves the same way**: the panel magic link, the `cospi tui` base URL and the restart port-release probe all take their address from this one resolver (`0.0.0.0` / `::` collapse to `127.0.0.1`; a NIC address is used as-is) — with a non-loopback bind there is no listener on loopback, so hardcoding `127.0.0.1` would just knock on a dead address.
- **Security red line (fail-closed)**: a non-loopback host (`0.0.0.0` / `::` / a NIC address) is an exposure surface — booting requires a configured token ticket (a non-empty `principals.json` or `COSPI_TOKEN`), otherwise the daemon **refuses to start** with an actionable error (`cospi token issue`); the exposure is also logged at boot.
- Put a reverse proxy (nginx/caddy) doing TLS termination in front before exposing anything; `cospi acp` stays on local stdio (DESIGN §4.2 red line unchanged).

## config/chat.json — chat-turn ticketing (optional, issues #202/#203)

```jsonc
{ "ticket": true, "maxCalls": 40, "maxTokens": 200000 }
```

- **Location**: `config/chat.json` inside the state directory. **A missing file = on by default**; invalid JSON or a schema failure makes `POST /v1/chat` answer **400** (fail-closed, no silent default), same discipline as `output.json`. **Read on every request** ⇒ edits take effect without restarting the daemon.
- `ticket` (default `true`): whether each chat turn files a `kind:'chat'` ticket. `true` = the turn runs through `engine.execInline` → `router.runTurn`, so it has a ticket face, stages, ledger and audit trail; `false` = rollback guard, back to the ticket-less direct answer (`router.chat`) at the cost of no ledger and no audit chain for that turn.
- `maxCalls` / `maxTokens` (optional, **unset by default**): per-ticket caps enforced at the gateway (429); interrupting a turn mid-flight shatters it, hence the unset default.
- Related face: the worker-side controlled ticket-writing endpoint is `POST /v1/tickets` (reachable with a worker ticket, like `/mcp-proxy/<name>` ⇒ the whitelist's source of truth is DESIGN §4.2).


## Other files

- **market.json** —— plugin store URL (optional). Default is the built-in [official marketplace](https://github.com/cospi-agent/marketplace); this file records a switch (`cospi plugin market <url>` or the panel Plugins tab). `cospi plugin market --reset` deletes it.
- **approval-templates.json** —— approval templates (optional). Host-side validation for `create_approval(template_id, fields)`: unknown template/field, enum mismatch, or a missing required field is always rejected (fail-closed). Read on every call. Template `docs/approval-templates.example.json`.
- **executors.json** —— external executor roster (optional). Closed capability vocabulary (`fs.read/fs.write/exec/net/git/model.remote/model.local/human`); `owner` mismatch → `forbidden`, `stale_after_s` timeout → health downgrade. Template `docs/executors.example.json`.
- **triage.json** —— proactive/triage behavior (optional). Trigger two-level filtering, watchdog thresholds, question budgets; `{"enabled": false}` disables it. Template `docs/triage.example.json`.
- **otlp.json** —— OTLP export (optional). Presence enables it (`enabled:false` turns off); traces/metrics/logs streams, cursor only advances on success — export never takes down the daemon. Template `docs/otlp.json` sample in `docs/otlp.example.json`.
- **mcp.example.json** —— MCP client snippet for the daemon's single HTTP tool face: drop into any `mcpServers` as a **url entry** (`{"type":"streamable-http","url":"http://127.0.0.1:3470/v1/mcp","headers":{"Authorization":"Bearer ${COSPI_TOKEN}"}}`); #151 makes this the only tool surface, so the `command`/`args` subprocess shape is no longer an access surface. Identity = the Bearer ticket in `Authorization` (tier / daily budget / ledger attribution all follow the ticket) — there is no self-reported attribution env any more (the `COSPI_MCP_*` pair is gone). `COSPI_URL` only points scripts at the daemon.

## Secrets never hit disk: `env:` references

Secret fields (`gw.json` `key`, plugin `token`/`secret`, `oauth.json` `secret`) accept **`env:VAR`** — resolved to the environment variable at load time; **missing variable = load fails** (a silent empty key is a silent failure):

```jsonc
{ "key": "env:COSPI_KEY" }     // export COSPI_KEY=sk-… before start; no plaintext in config files
```

`cospi doctor` flags plaintext secrets and suggests `env:VAR`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `COSPI_HOME` | unset = nearest ancestor containing `cospi.json`; only then `<cwd>/.cospi` | state directory |
| `COSPI_TOKEN` | unset = no auth | when set, all routes require Bearer/cookie |
| `COSPI_GC_DAYS` | 30 | terminal-ticket session directory GC (0 = off) |
| `COSPI_SLOTS` | 4 | concurrent worker slots |
| `COSPI_MEM_FLOOR_MB` | 2048 | L1 VM memory floor |
| `COSPI_URL` | from `gw.json` `port` | base URL scripts/TUI use to reach the daemon (identity still travels in the `COSPI_TOKEN` ticket) |
| `L3_MODEL` / `L3_STRICT` | — | L3 real-model regression switches |
