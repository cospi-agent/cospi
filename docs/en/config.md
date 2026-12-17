# Configuration Guide

All configuration lives in the **state directory** (default `.cospi/`, override with `COSPI_HOME`). Sample files: [docs/*.example.json](https://github.com/cospi-agent/cospi/tree/main/docs). Each entry notes when it takes effect. Full Chinese guide: [配置手册](/config).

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
- Effective: **read on every request, edits take effect without restart**. Rotate/revoke via `cospi token rotate|revoke` (issue new, void old — the old ticket is rejected immediately, fail-closed; with a running daemon the same semantics go through `/v1/admin/tokens`, admin-only); every action lands in `domain_events`.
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

- Effective: loaded at startup (`enabled=false` unloads); a load failure only affects that plugin. Full sample `docs/extensions.example.json`; write your own per the [plugin development guide (Chinese)](/plugin-dev).

## Other files

- **market.json** —— plugin store URL (optional). Default is the built-in [official marketplace](https://github.com/cospi-agent/marketplace); this file records a switch (`cospi plugin market <url>` or the panel Plugins tab). `cospi plugin market --reset` deletes it.
- **approval-templates.json** —— approval templates (optional). Host-side validation for `create_approval(template_id, fields)`: unknown template/field, enum mismatch, or a missing required field is always rejected (fail-closed). Read on every call. Template `docs/approval-templates.example.json`.
- **executors.json** —— external executor roster (optional). Closed capability vocabulary (`fs.read/fs.write/exec/net/git/model.remote/model.local/human`); `owner` mismatch → `forbidden`, `stale_after_s` timeout → health downgrade. Template `docs/executors.example.json`.
- **triage.json** —— proactive/triage behavior (optional). Trigger two-level filtering, watchdog thresholds, question budgets; `{"enabled": false}` disables it. Template `docs/triage.example.json`.
- **otlp.json** —— OTLP export (optional). Presence enables it (`enabled:false` turns off); traces/metrics/logs streams, cursor only advances on success — export never takes down the daemon. Template `docs/otlp.json` sample in `docs/otlp.example.json`.
- **mcp.example.json** —— MCP client snippet: drop into any `mcpServers`; env: `COSPI_URL`, `COSPI_TOKEN`, `COSPI_MCP_USER/CHANNEL`.

## Secrets never hit disk: `env:` references

Secret fields (`gw.json` `key`, plugin `token`/`secret`, `oauth.json` `secret`) accept **`env:VAR`** — resolved to the environment variable at load time; **missing variable = load fails** (a silent empty key is a silent failure):

```jsonc
{ "key": "env:COSPI_KEY" }     // export COSPI_KEY=sk-… before start; no plaintext in config files
```

`cospi doctor` flags plaintext secrets and suggests `env:VAR`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `COSPI_HOME` | `.cospi` | state directory |
| `COSPI_TOKEN` | unset = no auth | when set, all routes require Bearer/cookie |
| `COSPI_GC_DAYS` | 30 | terminal-ticket session directory GC (0 = off) |
| `COSPI_SLOTS` | 4 | concurrent worker slots |
| `COSPI_MEM_FLOOR_MB` | 2048 | L1 VM memory floor |
| `COSPI_URL` / `COSPI_MCP_USER` | — | MCP client/script access surface |
| `L3_MODEL` / `L3_STRICT` | — | L3 real-model regression switches |
