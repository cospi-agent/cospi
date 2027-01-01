# Plugin Development Guide

Every cospi capability is a plugin: there is not a single privileged code path in the kernel, and plugins you write yourself go through exactly the same surface as the built-in ones (the shipped `webapp` / `console`) and the marketplace plugins (qqbot / knowledge-sync / github-sync …, readable after `cospi plugin install <name>`). This page explains **how to write your own plugin**.

## 0. The model in one page

A plugin = one TS file + one default export:

```ts
import type { PluginApi } from "@cospi/plugin";

export default function setup(api: PluginApi, config: unknown): void {
  // setup runs at load time; using an undeclared capability throws (fail-closed)
}
```

Register it in `<stateDir>/plugins.json`:

```json
{
  "module": "@cospi/my-plugin",
  "name": "my-plugin",
  "enabled": true,
  "permissions": ["submit", "cron"],
  "config": { "greeting": "hi" }
}
```

Restart the daemon (`cospi stop && cospi start`) → the log line `ext my-plugin: loaded` means it loaded. A load failure only affects that plugin; everything else keeps running.

### The six manifest declarations (issue #75/#101)

A `plugins.json` entry *is* the plugin manifest; all six declaration kinds live there. Marketplace entries carry the same fields, which are carried over into the load gate at install time (one single reading):

| Field | Semantics |
| --- | --- |
| `permissions` | Capability allowlist (hard gate at load; calling an undeclared `api.*` throws) |
| `requires_host` | Host capability needs — **closed vocabulary of exactly three**: `long-connection` / `local-process` / `stdio` |
| `min_core_version` | Minimum core version (numeric three-segment compare, pre-release suffixes ignored; mirrors Chrome `minimum_chrome_version`) |
| `manifest_version` | Manifest format version (mirrors Chrome `manifest_version`): currently `1`; `0` = undeclared legacy manifest, still read on the deprecated surface (**N/N-1 reading**); unknown/higher = explicit skip + warning |
| `version` | **Plugin's own version** (= change identifier, semver or content hash; the installer only compares for equality) — strictly separate from `manifest_version` (format version), never conflated. Upgrade semantics (`cospi plugin upgrade <name>`, magpie version semantics): same version = no-op (no overwrite, no reload) → lower = upgrade → higher = downgrade refused (`--force --yes`, human-approved only); three guarantees = config preserved (`permissions`/`enabled` never overwritten) / snapshot rollback (bad package or load failure auto-restores the old version, still runnable) / hot reload singleton (at most one reload per upgrade); detection: `cospi plugin outdated` + the doctor "过期插件" row |
| `env` | Environment-variable requirements (issue #101): `[{name, scope?, required?, desc, secret?}]`, `desc` is **required** (the declaration is the docs); **no section = no requirements** (field-level evolution, legacy plugins stay compatible) |
| `requires` / `provides` | Service topology (`requires` consumes a dependency plugin's `provides()` export via `api.deps`; effect kinds are auto-namespaced as `<plugin>:<kind>`, so cross-plugin hijacking is impossible) |

There is also one **derived field**, `transport` (`webhook` | `long-connection`, for display/filtering): ⇔ `requires_host` contains `long-connection`, derived from the declaration — **not in the vocabulary, never hand-write it**.

```json
{
  "name": "my-plugin",
  "requires_host": ["long-connection"],
  "min_core_version": "0.4.0",
  "manifest_version": 1
}
```

### env declarations and scope management (issue #101)

The manifest `env` section declares which environment variables the plugin needs (same cadence as a Chrome extension manifest):

```jsonc
{
  "name": "sls-shipper",
  "env": [
    { "name": "SLS_ENDPOINT", "scope": "private", "required": true,  "desc": "SLS endpoint" },
    { "name": "SLS_AK",       "scope": "private", "required": true,  "secret": true, "desc": "SLS access key" },
    { "name": "HTTP_PROXY",   "scope": "shared",  "required": false, "desc": "Generic proxy" }
  ]
}
```

- **`desc` is required** (the declaration is the docs): `cospi plugin inspect` / `cospi doctor` / the panel show what the variable is for; a missing desc = a non-compliant declaration, load is explicitly skipped with a warning.
- **`scope: private` (default)**: the key is scoped as `<plugin>:<KEY>` and the plugin reads only its own scope via `api.env.get("<KEY>")` — A can never read B's `B:KEY` (namespaced key names are always denied, fail-closed).
- **`scope: shared`**: global shared keys (proxy / public endpoint), readable **only when declared**; reading an undeclared global key is denied.
- **`secret: true`**: credential class — the value is **never echoed** (not even the shadow hint; fully masked) but can be set / updated / rotated; panel / log / archive outlets all go through the single `vault.redact` scrub.
- **`required: true`**: missing at load time (**expired counts as missing** — an expired credential is read as absent) → **skip + warning** (skip ≠ failure; the error names the variable plus its desc and the `cospi env set <key> <value>` command).

Runtime reads (values never leak into logs; declared names only):

```ts
export default function setup(api: PluginApi) {
  const ak = api.env.require("SLS_AK");   // missing/expired = actionable error (with desc)
  const proxy = api.env.get("HTTP_PROXY"); // missing/expired = undefined (expired is read as missing)
}
```

Supply and lifecycle:

- `cospi env set <plugin>:<KEY> <value> [--expires <TTL|ISO>]` — TTL form `30s/15m/2h/7d/1w` or an absolute time; **expiry kills the credential** — reads see it as missing (an expired `required` env skips the plugin with a warning; we never keep working on expired credentials);
- 24h before expiry the domain event `env.expiring` fires (hook it to channel pushes); every set emits `env.set` (operator + key name, **no value**);
- the panel "Environment variables" tab is read/write (manifest list / shadow hint / scope / required / expiry state; secrets fully masked); `cospi env ls` groups by scope and flags expiry state;
- the legacy global form (keys without `<plugin>:`) keeps working, with a migration hint; `env:VAR` config references resolve global keys only (scoped keys never enter `process.env`; plugins read them via `api.env`);
- **changes take effect after a restart** (`cospi plugin reload` goes through the same env gate; no runtime env hot-swap).

### Load semantics: four gates → explicit skip + warning

Before loading, every plugin passes four gates; failing any one = **explicit skip + warning** (log line `ext <name>: skipped(<reason>)`):

1. **Host capability gate**: `requires_host` ⊄ `provides_host` → skip (reason `缺宿主能力 …`, missing host capability);
2. **Core version gate**: core below `min_core_version` → skip (reason `需 core>=…`);
3. **Manifest format gate**: `manifest_version` cannot be parsed (an unknown/higher version is never read; below the readable floor) → skip (reason `清单格式版本 …`);
4. **env declaration gate (issue #101)**: a non-compliant env declaration (missing desc etc.) or a missing/expired `required` env → skip (reason `缺 required env:…` naming the variable, its desc and the set command).

Three iron rules:

- **Skip ≠ failure**: the daemon does not crash and other plugins keep running; when a `requires` provider is skipped, dependents simply see "no service".
- **Never silently degrade**: an unsatisfied capability is skipped out loud, never downgraded and loaded anyway (mirrors Chrome's permission display at install).
- **`provides_host` comes from runtime detection, not hand-written config**: a resident Node host provides all of `long-connection`/`local-process`/`stdio`; a non-Node runtime (Workers/edge) provides none — the capability difference is inherent to the deployment shape (the assembly side may override; never silently degrade). The core version is likewise read live from `@cospi/core`'s `package.json`; unresolvable counts as `0.0.0` (the gate treats it as unsatisfied and warns).

Pre-flight check: `cospi plugin inspect <name>` lists the declarations plus the env requirements list (name / scope / required / description + gaps) and the detection result (`host gate ✓/✗`); `cospi doctor` names every plugin that "will be skipped at load" and rolls up an "all-plugin env gaps" section with the same verdicts — a plugin that cannot load is visible in the health check.

**Cross-form capability registration (cospi#111; ruling source Discussion #102 v1.2/v1.2.1)** — zero new mechanisms: all four object classes are expressed through the existing `requires_host`/`provides_host`/load-time filter, kept consistent with the template repo's `filter.mjs` and marketplace manifests (the #78 discipline):

| Registered object | Capability position | Behavior on non-Node hosts (Workers/edge) |
| --- | --- | --- |
| Periodic task classes (credential inspection / dual-track batch windows / periodic decision archiving) | **= externally scheduled Event source** (no "periodic task" concept is introduced): the host daemon's own scheduler — or an external timer such as CF Cron Triggers — both deliver Events | No resident scheduler → degrade to awaiting external schedules: annotate the manifest `note` with 「由外部调度触发」, same wording in generation-time filtering |
| agent discovery (scanning the local CLI) | declared via `requires_host` (discovery = plugins declare scan rules, the CLI runs scans and registers results; core/daemon never scans) | skip + actionable warning: the Workers form accepts only ACP network registration |
| Mastra workflow processor | **runtime capability position**: `requires_host`/`provides_host` apply as-is; base-compatibility risk gets a load-time **warning that never hard-blocks** | Node-framework bundle risk → skipped by the existing gate when host bits are missing; when satisfied, the warning still prints and loading proceeds |
| Inbox full-text search | **optional capability position**: local FTS5 / LIKE (application layer) fallback on non-Node; the search surface itself is deferred separately | LIKE fallback never blocks; FTS5 is not portable and must not be a hard dependency |

No vocabulary additions; new entries declare `requires_host`/`note` per the table above (a periodic-class `note` must contain 「由外部调度触发」).

## 1. PluginApi surface (by declared permission)

> `sync` and `page` are also members of this face (the zh section lists them: `sync` needs an explicit permission declaration, `page` goes through the `PluginHttpRegistry`/`PluginPageRegistry` page face).

| Method | Permission | What it does |
| --- | --- | --- |
| `submit({text, user?, channel?, alias?, origin?, public?})` | `submit` | Dispatch work (returns ticketId) |
| `findTicket(origin)` / `getTicket(id)` / `closeTicket(id, note)` | `submit` | Merge external sources, locate for write-back, close in concert (only undecided tickets can be closed) |
| `trigger({kind, text, source?, key?, sameSince?})` | `trigger` | Push an event into the proactive queue (two-level filtering), `key` dedupes |
| `every(seconds, job)` | `cron` | Scheduled job; next-run time is persisted (no double fire after restart, overdue jobs run once) |
| `channel({name, manifest_version, send, stream?, onWorkerReport?, resolveSender?, resolveTarget?, caps?, capabilities?})` | `channel` | Register an IM channel; returns the ingest function that pushes inbound messages into the conversation (output contract v2 and the three degradations: see "Channel output contract & worker-report event surface") |
| `exec(provider)` | `exec` | Register remote compute (consumed only by `cospi fn run` / `cospi runner` inside a Ticket; the Router chat tool face has no compute tool) |
| `http({method, path, handler})` | `http` | Mount a route at `/v1/plugin/<name>/<path>` (webhook inbound surface) |
| `logSink(sink)` | `log_sink` | Pluggable shipping of the daemon runtime log stream (LogSink contract `append(batch)`/`flush`): multiple sinks coexist, unified exponential backoff on failure (drop with a counter past the cap), one sink's failure never drags down the daemon; every line is redacted before leaving the process (`vault.redact` single choke point) so credentials never flow out; sink names are namespaced as `<plugin>:<name>` |
| `effect({kind, payload, once?})` / `onEffect(kind, handler)` | `effect` | Idempotent outbound queue (`once` key = at most one row per logical effect; failures retry with backoff) |
| `onEvent(fn)` | `events` | Subscribe to domain events (`ticket.created` / `stage.changed` / …, called after the write lands); **returns an unsubscribe function** (idempotent, `PluginHost.stop()` cleans up as a backstop, safe to call manually) |
| `knowledge.upsert/remove/cursor/setCursor/resolvePerson` | `knowledge` | Write external knowledge into the same index (source + acl dimensions) |
| `api.deps` | — | `provides()` exports of `requires` dependency plugins |
| `onStop(fn)` / `log(msg)` / `api.stateDir` | — | Ungated: shutdown hook, logging, state directory path |
| `redact(text)` | — | Ungated: outbound redaction, returns `{text, hits}`. Uses the engine's known-credential list (env_kv + project `.env`) plus pattern rules; **rewrites text only — the original can never be read back** |

**For a minimal sample see the bundled `plugins/console.ts`** (a complete channel plugin in a few dozen lines); other capability samples live in the [marketplace](https://github.com/cospi-agent/marketplace) — install on demand with `cospi plugin install <name>` and read the source (since #63 the main repo only keeps console/webapp, which share the kernel's lifecycle).

**Iron rule**: `permissions` is an allowlist; using an undeclared one throws `permission "x" not declared` — declare first, use second.

**Permission-word evolution (manifest_version discipline)**: the vocabulary is closed and append-only; every new word ships with a version-semantics note. `log_sink` (issue#87 A7②, `api.logSink` registers a log-shipment sink) is such a new word — not in the default group, must be declared explicitly. Old plugins that never declare it are unaffected; an old core reading the new word fails the load explicitly (fail-closed, never a silent downgrade).

## Channel output contract & worker-report event surface (issues #86 / #128 / #130)

- **Single form `send(target, OutputDoc|string)`**: the `ChannelCard` / `sendCard` card intermediate form is gone (issue #128) — rich rendering is expressed by the `OutputDoc` block vocabulary; channels no longer receive pre-converted cards. `manifest_version: 2` is mandatory: legacy channels (still carrying `sendCard`) or channels without a declared version are skipped explicitly at load time with an actionable warning (`manifestVersionAtLeast(src, n)` pure helper; skip ≠ failure, the daemon never crashes, never a silent downgrade).
- **Optional live face `stream?(target, snapshots, opts?)`**: consumes whole snapshots only — later snapshots for the same `(target, sessionKey)` are whole replacements of the same live document (upsert, no delta merging), rendered by the channel; `sessionKey` shares the session-attribution source (`trigger_msg.channel` via DEC-34 reverse lookup, e.g. `web:tab1`; `ticket.channel` retired post-DEC-33) and the third argument carries nothing but `{sessionKey}` (passed through by `deliverOutput`). Off by default: requires a `stream` method, `caps.stream === true`, `caps.formats` covering the doc format and platform `capabilities` (dm/group/media) covering the target scope — all four; a miss is fail-closed to `send`.
- **Streaming source end (issue #129)**: at the report return point (`ChannelManager.notify`), when the channel truly has a live face, the assembled document is split into an **incremental frame stream** via `streamDoc(doc, {emptyFirst, chunk})` (`start` → `delta(upsertBlock/appendText)`* → full `final`), delivered through `deliverOutput`'s lazy fold + paced coalescing — so real deliveries no longer always fall back to a whole-document `send`. `stream` still receives **whole snapshots**, never per-delta frames.
- **Cross-reload abort + no overlapping streams per conversation (issue #129/#143)**: `clearLive(keys…)` calls `abort()` on in-flight delivery streams and **awaits the iterator `return()`**; the registry **only ever keys on the session-level key** `<channel>:<target>`, so a new delivery clears only the in-flight stream of that same conversation — **conversations are never serialised against each other** (#143: one adapter serving many conversations at once is the normal case, and making the dead `globalKey` real would only make conversation B wait for A's stream). To clear a whole channel (plugin `reload`/`teardown`, host `stop`) pass the **channel name**: the same gate prefix-matches `<channel>:` and clears every in-flight stream on that channel (no half-stream survives into the new instance).
- **Kernel worker streaming source (issue #135/#139/#140)**: `Supervisor` consumes pi's `message_update` (`text_delta`) and publishes `output.delta` (`{assignmentId, ticketId, index, text}`) through `engine.emitEphemeral` — `{type, action}` stays `cospi`/`output.delta`, but it is **bus-only, never persisted to `domain_events`** (#140: one long answer is hundreds of deltas; per-delta INSERTs are write amplification and flood the 500-row `output_events` audit window); `ChannelManager.attachLiveOutputs(engine.onEvent)` assembles frames per dispatch (`start → delta(appendText)* → final` complete doc) through the same `deliverOutput` → when the channel truly has a live face (four conditions) **and the §4.2 group-isolation gate passes** (a non-public group ticket **never opens the live face at all**: the live path streams raw text as it is produced, and text that leaves a group cannot be recalled) → `adapter.stream`; a channel without a live face gets no extra stream (the report still goes through `notify` whole-document delivery + three-cause degradation, no duplication); external executors have no delta source → `no-stream-source` degradation as before. Wired in daemon assembly, unsubscribed on `shutdown`.
- **Final durable + 429 back-off (issue #136)**: when `ChannelManagerOpts.effects` (the daemon passes `engine`) is present, `notify` hands `{ticketId, assignmentId}` as `durable` to core `recordFinalOutput` (once_key `deliver:<ticketId>:<assignmentId>` — the same key as `deliver_report`, idempotent single row); a remote 429 reads `Retry-After` (seconds) / the `retry_after` body field, attaches `retryAfterMs` to the error, and the effects failure reschedule takes `max(2^n backoff, retry_after)` (no fast retry, the final is still guaranteed to arrive).
- **Cross-form remote envelope (issue #137)**: the remote envelope is `{target, text, doc?, format?, scope, visibility, redacted, sessionKey?, degraded?}` — the already-redacted whole `doc` and `format` travel with the envelope (the remote side can render on its own), `text` stays as the local-render fallback and renders `doc` (group isolation identical in both forms); the `sessionKey` fallback chain is `opts.sessionKey` → `doc.sessionKey` → `<adapter>:<target>` (same key for send/stream/remote envelope attribution).
- **Real adapter in acceptance (issue #129)**: `tools/output-webapp-test.mjs` runs the real `packages/cli/builtin/webapp.ts` (same source as `plugins/webapp.ts`, not a mock) + real `ChannelManager` + real `Engine` + real HTTP SSE over ① whole-doc send ② `caps.stream` absent/false → send ③ mid-stream failure → error form ④ three-cause `output.degraded` ⑤ 500ms coalescing yields only 1 frame ⑥ non-public group isolation in both forms (neither SSE frames nor the plain-text fallback contain unredacted content) ⑦ two delivers in the same scope = two `deliver_report` effect rows ⑧ a seq gap is dropped and resynced on the next snapshot; the mock-adapter matrix stays in `tools/output-channel-test.mjs`.
- **Structured toolTrace**: the `OutputDoc` `ToolTrace` block `{tool, ok, durationMs}[]` (unknown duration is `null`, never faked as 0); rendering of symbols/elapsed time belongs to each channel — the contract no longer pre-formats strings.
- **A turn error is also a result**: an error document carries `error: {kind, message}` (already redacted); an error state must render the error text explicitly — never empty, never silence; a silent 0-char end is unacceptable.
- **worker-report event (a report is also an Event)**: at the engine's report ingress a `worker-report` is emitted on the single event bus (the same bus `api.onEvent` uses), the event body carrying `ticketId`/`body`/`sessionKey` attribution; `api.channel`'s `onWorkerReport` merges the report into the corresponding session's live document — without attribution it is not merged (the existing notify behavior does not regress).

## Output contract (issues #127/#129/#131)

- **OutputDoc single source of truth**: `@cospi/core` exports the Zod schema (`OutputDocSchema`, `version: 1`) and the shared block vocabulary `Text / Table / KeyValue / ToolTrace / FourLine / Approval(actions) / Form / Divider`; `.describe()` annotations travel through `z.toJSONSchema()` (AI-readable).
- **Built-in report specs** (core standardises only this class): `report` / `approval` / `brief` (`{ id, description, schema }`); plugins register extra formats via `api.report.format()` — ids are namespaced `<plugin>:<id>`, duplicates and bad schemas are rejected at load time.
- **Discoverability**: the registry plus the project preference in `config/output.json` (`"*"` wildcard channel → default `report`) is queried on demand — there is no `cospi://` resource URI and no second registry file.
- **On-demand query (#134)**: real tools `format_list` (id + one-line description, no schema) / `format_get` (description + full JSON Schema) are exposed on the single MCP face (daemon HTTP `/v1/mcp`; no second face since #151) and the worker CLI (`cospi format list|get`), narrowed by ticket/channel preferences and `capabilities.formats`; the worker prompt carries only minimal guidance (no schema stuffed in); external executors receive a `format` block in the `/v1/exec/claim` lease payload (same link).
- **Streaming frame protocol**: `OutputFrame` = `start (seq 0, doc?) → update (full-doc snapshot)* | delta (appendText/upsertBlock/removeBlock)* → final (full doc fallback)`, closed by `error`; `applyDelta(doc, delta)` is a pure reducer; **apply only on contiguous seq** (a gap is dropped and the consumer waits for the next snapshot); `foldOutputFrame(s)` folds a delta stream into snapshots.
- **Delivery semantics**: frames are best-effort (droppable, await the next snapshot); `final` is durable (reuses `deliver_report` + `effects.once_key`, no new idempotency key); backlog is handled by `OutputSnapshotCoalescer` (latest snapshot only + pacing / 429 `retry_after` aware), and `abortableOutputFrames` supports abort across reload (`AsyncIterator.return`).
- Plain-text degradation uses `OutputDocToText(doc)`.
- **Streaming is off by default** (issue #128): only when `caps.stream === true`, a `stream` method, `caps.formats` covering the doc format and platform `capabilities` covering the target scope are all true does delivery use `stream`; otherwise the whole document goes through `send` (an empty `capabilities` falls back to `OutputDocToText(doc)` plain text — never an `OutputDoc` object pushed to a text-only channel).
- **Source-side close (issue #129)**: `streamDoc(doc, {emptyFirst, chunk})` splits an assembled document into an incremental frame stream (empty `start` → per-block `delta` → full `final`; long `Text` blocks are continued with `appendText`); consumers always go through `applyDelta`/`foldOutputFrame` — no second delta dialect; a gap delta is dropped by the reducer with a warning and the next snapshot (`update`/`final`) resyncs.
- **500ms coalescer**: stream snapshots pass through `OutputSnapshotCoalescer` — the backlog keeps only the latest whole snapshot, delivered at most once per 500ms (`coalesceMs` configurable), never per-delta direct sends.
- **Chat turn `context` (issue #145)**: chat replies do not use `OutputDoc` (that is the streaming-source contract), so the footer material travels in its own column: `ChatReply.context` (`{alias, model?, tokensIn?, tokensOut?, costCny?}`) rides the `/v1/chat` response as-is (panel/CLI render it themselves), and `ChannelManager.ingest` hands it to the channel as `adapter.send(target, output, {sessionKey, context})` and the remote signed envelope's `context` field — **neither path ever folds the material into `text`** (once mixed into the body it cannot be separated, and 429/audit see one opaque string). Aggregation: model-side ledger only (`usage_ledger` rows with `purpose='router' AND basis='settled' AND turn_ref=<this turn's turn>`, model = the last row, tokens/cost summed); **the alias is a routing fact**, so a turn with no gateway ledger still carries `context.alias` while the ledger-only fields stay absent (never invented); `user/person` never enters `context` (§4.2); a response without `context` is the old behaviour (the adapter gets no `opts.context`, body unchanged).
- **Output context `context` (issue #144)**: `OutputDoc.context` (optional, `{model?, alias?, ticketId?, tokensIn?, tokensOut?, costCny?}`) is the raw material for a channel footer, assembled on the daemon side (`reportDoc()` and the live-stream final snapshot share one source; intermediate snapshots carry none) and **read-only for channels — never query the DB**. A redacted summary doc for a non-public group ticket carries **no context** (§4.2: a summary stays a summary — model name and cost do not travel into a group). The two ledgers are never added (#31): `costCny` aggregates the settled ledger rows for that dispatch, falling back to `assignment.cost` only when there is no settled row at all (kernel workers always pass 0); no ledger rows (an external executor that never goes through the gateway) means no `model` — an absent field is never invented.
- **Three degradations, never silent** (issue #130/#142): the vocabulary describes **streaming degradation only** — ① model side has no streaming (`no-stream-source`) → assemble the complete `OutputDoc` and `send`; ② channel has no `stream` / `caps.stream=false` / scope-format mismatch (`channel-no-stream`) → core folds and `send`s; ③ mid-stream failure (error frame/timeout/interrupt, `stream-error`) → when the channel's streaming form is present, close with an error snapshot via `stream`; otherwise `send` one error document. Every cause emits `output.degraded` `{reason, degradeTo, sessionKey, at}` (the daemon wires `engine.emit` → `domain_events` + bus; the remote envelope also carries a `degraded` marker). Unrelated failures must **not** borrow these three causes: since #142 an unresolvable `ref` (unknown / already consumed / not open) emits `emit('action.error', 'actionRef:<ref>', {ref, kind:"ref_unavailable", note})` instead — still non-silent and still findable through `action_events`, but it no longer pollutes the `channel-no-stream` statistics.
- **Two queryable forms**: subscription `cospi:output.degraded` (in the `DOMAIN_EVENT_TYPES` vocabulary); audit `auditBundle(ticketId).output_events` (`type LIKE 'output.%'`, subject `ticket:<id>` / `assignment:<id>` / `actionRef:<ref>` attached to the ticket, capped at 500).
- **Single idempotency convergence**: `effects.once_key` shape `deliver:<ticketId>:<assignmentId>` (mr link: `deliver:mr:<ticketId>`; replay/duplicate enqueue is bounded to one row by the unique index); the channel-side `im_notify` claim key `(ticket_id, assignment_id)` guarantees one send per dispatch, releasing the claim on failure for effects backoff retry (issue #130 adds no separate idempotency parameter on the delivery surface).
- **actionRef receipt chain** (issues #127/#129/#131): an `Approval` block's `actions` carry only `actionId`/label/`payload` (`actionId` is an in-block display id, **never a callback key** — predictable and forgeable). The sending side mints an **opaque `actionRef`** per interactive action via `engine.createActionRef({ actionType, onceKey, kind?, issueId?, sessionKey?, maxUses?, ttlMs? })` (shape `aref_<24 hex>`; `issueId` takes the owning ticket id, and `auditBundle(ticketId)` collects that ticket's actionRef events by it) (defaults `max_uses=1`, `ttl=24h`; `once_key` is **never NULL** — action refs derive it from the caller's `onceKey`, while the delivery face reuses `deliver:<ticketId>:<assignmentId>` / `deliver:mr:<ticketId>`; dedup is the `(once_key, action_type)` composite unique index — same-key replay reuses the original row, no extra idempotency table).
  - **The lookup gate (one gate only)**: `resolveActionRef(ledger, ref, { channel?, userId?, cost? })` reads the `ref` key of the envelope/event body (shape mismatch = `malformed`); inside, a single transaction does the `getActionRef` lookup plus `consumeActionRef` — lookup miss (`getActionRef` returns `undefined`) / exhausted (`count>=max_uses`) / expired (`expires_ts` past) / non-`open` → refuse (`ok:false`), and the reference side has already recorded `action.error` (never silent); success → `count+1` (flips to `consumed` permanently at `max_uses`), records `used_by`, emits `action.confirm`.
  - **Both entries share the same gate**: ① HTTP-style inbound — `ChannelManager.ingest(..., identity?, ref?)` (channel plugins pass it through `api.channel`'s `ingest({target,user,text,ref})`; the default webapp channel exposes `POST /v1/plugin/webapp/inbound {session,text,ref}`); ② event side — `Subscriptions.dispatch(ev)` gates on `ev.context.ref` before dispatching. Refused = **no ticket, no model** (no POST to `/v1/chat`, no subscription dispatch; the refusal is sent back to the channel explicitly); accepted = `Engine.actionReply({ ref, text, channel?, user?, cost? })` creates the ticket and records the reference on `ticket.action_ref` / `assignment.action_ref` (one `usage_ledger` row in the same transaction with `transport="action-ref"`; 20 concurrent replays pass the gate once → exactly one ledger row). `auditBundle(ticketId).action_events` reverse-looks-up that reference's `action.*` events via `ticket.action_ref` / `assignment.action_ref` / `exec_action_ref.issue_id`.
  - **Delivery face**: `deliverOutput(..., { ref })` with a reference does a read-only lookup first (a single `getActionRef`, no consume); if it cannot be resolved (unknown / already closed / non-`open`) → emit `action.error{kind:"ref_unavailable"}` (never silent; not `output.degraded` — that vocabulary describes streaming degradation only, #142) and fall back to plain text (content is never dropped). `deliver_report`'s `once_key` is never NULL (see above); `sessionKey` isolation prefers the caller-supplied conversation key, then `doc.sessionKey`, and falls back to `<adapter>:<target>` (same source as `trigger_msg.channel` via DEC-34); a non-`public` group ticket sends a summary only — neither the summary nor the full text may appear on cross-group surfaces.
  - **Sweep and void**: `sweepActionRefs` closes expired open rows as `failed` (`error=expired`, emits `action.expired`) and prunes over-age terminal rows (event evidence stays in `domain_events`); `actionFail(ref, error)` explicitly voids a reference. The three event names `action.confirm` / `action.expired` / `action.error` are in `DOMAIN_EVENT_TYPES` and subscribable as `cospi:action.*`; channel capability bit `capabilities.callbacks` (default `false`) declares whether callbacks can be reported.
  - **Audit event payloads carry no `ref` key (#154)**: `Engine.emit` spreads `data` into `SysEvent.context`, and the event-face lookup gate reads `context.ref` as "a button was clicked" — so `action.confirm` / `action.error` / `action.expired` payloads carry only `kind`/`note`/`by`/`consumed`/`maxUses`, while the reference identity lives in the subject (`actionRef:<ref>`) and the note text (auditable, findable, never a callback key). A `ref` key back in an `action.*` payload means the event is consumed again as a receipt (the quota is burned by its own audit event; worse, the failed consume emits another `action.error` → re-dispatch → self-amplifying chain). This is also what makes `cospi:action.*` subscriptions actually receive events.
  - **Authorization stance (#141, settled as opaque one-time bearer token)**: the lookup gate does **not** verify a person — it relies only on an unguessable shape + one-time/`max_uses` + TTL; the `userId` in `used_by` is an audit trail, not an access check. Rationale: the callback faces have no trustworthy `userId` (anonymous webapp requests collapse to the constant `webuser`; anyone holding a valid token redeems under that token's user; an IM adapter without a `users` mapping collapses everyone to one name; HTTP forwarders take `user` straight from the request body). Gating on such a field would be a fake lock. **Known trade-off: whoever obtains the ref can click it** — putting a button in a group means every group member can click it; limiting the audience has to happen at the delivery face (send the ref only to the target person), not at the lookup gate.

## Hot reload during development (issue #68/#86)

- **Switch**: active only with `COSPI_PLUGIN_WATCH=1` (zero change in production by default); manual surface: `cospi plugin reload <name>` / `host.reload(name)`.
- **Semantics**: tear down the old side effects (cron / http routes / channel / exec / events / effects / stop hooks) → replace only after the new module's setup succeeds; any failure **rolls back the old instance** and warns; the same version is not retried automatically (wait for another file change or reload manually); `requires` dependents cascade reload.
- **Teardown guarantee (issue #86 #6)**: the old instance's `onStop` (including server close) is **awaited to completion** before the new instance loads; same-name reloads are serialized (concurrent calls never interleave teardown/setup); the http/ingress registration surface has singleton semantics — a same-route re-registration replaces, never double-registers or double-delivers.
- **Limits**: module-level state is lost across reloads; the watch only tracks local plugin mtimes (`node_modules` changes still need a restart); when cron jobs are in flight, reload does not disturb their timers (the Scheduler keeps the armed slot for same-name declarations).

## 2. Five typical patterns (copy from the built-ins)

1. **Channel** (like the shipped `plugins/webapp.ts`; marketplace's `qqbot` has the same shape): register `send` with `api.channel` plus stateless identity translation (`resolveSender`/`resolveTarget`), optionally mount a webhook via `api.http`.
2. **Observation source** (like the trigger surface): external event → `api.trigger` into the filtering queue (rules → cheap model → Router; never burn the big model directly); `key` makes "report each progress point once".
3. **Outbound integration** (like marketplace `github-sync`; `cospi plugin install github-sync`, then read the source): `api.onEvent` on `stage.changed` → `api.effect` idempotent enqueue → `api.onEffect` sends HTTP; failures retry with backoff without double effect.
4. **Resource sync** (like marketplace `knowledge-sync`): `api.every` pulls the source on a timer (MCP stdio / HTTP) → `api.knowledge.upsert` into the index / write skills; `cursor/setCursor` for increments.
5. **Compute** (Runner protocol, #64): `api.exec` registers `{name, capabilities, health, run, deploy?, invoke?, remove?}`; `cospi fn run` / `cospi runner` consume it inside a Ticket (the Router chat tool face carries no compute tool); the `deployed` tier backs `cospi fn deploy/invoke` for pinned functions. Vendor backends (OpenCompute / CF / internal FaaS) land as marketplace plugins.

## 3. Complete minimal example: a daily-brief plugin

```ts
// plugins/daily-brief.ts — send yesterday's ledger digest to a channel every day at 09:00
import type { PluginApi } from "@cospi/plugin";

export default function setup(api: PluginApi, config: { target: string; at_hour?: number }): void {
  const hour = config.at_hour ?? 9;
  api.every(3600, async () => {
    if (new Date().getHours() !== hour) return; // wake hourly, work only on the hour
    // read the ledger / send a message here: if another plugin registered the channel send,
    // reach it via api.deps or an HTTP loopback
    api.log(`daily brief tick at hour ${hour} → ${config.target}`);
  });
}
```

Advanced notes:

- **Idempotency**: anything that may run twice (cron restarts, webhook replays) should dedupe with `effect(once)` or `trigger(key)`.
- **Attribution**: give `user`/`channel` on `submit`; the ledger splits by `user×channel` automatically — don't keep your own books.
- **Secrets**: put tokens/secrets in `config` (inside the state dir) or env, never hard-code them into plugin files.

## 4. Dependencies and service injection

**Reference face ≠ dependency face**: the same text appears either on the `plugins` face / `module` (a reference)
or on `deps` / `resolverKeys` (a dependency). The shape vocabulary is shared while the meaning is not (one answers
"which landing point holds this plugin", the other "which third-party dependencies does this package need").
The single source of truth for the shape vocabulary and the resolution chain is `docs/en/plugin-market.md`;
§7 only records the trade-offs taken here.

```json
{ "name": "consumer", "requires": ["provider"], "permissions": ["submit"] }
```

The dependency exports `export function provides() { return { fetchThing: ... }; }`, and the consumer calls `api.deps.provider.fetchThing()`. Loading is topologically sorted; a missing dependency or a cycle only fails the affected subtree.

## 5. Testing your plugin

The main repository has **no** `packages/plugin/test/` fixture surface (zero package-private tests), ⛔ do not copy
main-repo test chain names into a plugin repository's tests. When a package needs the types of `@cospi/plugin`, it
takes them via `peerDependencies` plus the `@cospi/plugin` **root entry** (⛔ this package has no `./test` subpath).

Load in-process, no network (follow the skeleton of `tools/knowledge-test.mjs`):

```js
import { Engine } from "../packages/core/src/engine.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "myplugin-"));
const engine = new Engine(state);
writeFileSync(join(state, "plugins.json"), JSON.stringify([
  { module: join(process.cwd(), "plugins/my-plugin.ts"), name: "my-plugin",
    enabled: true, permissions: ["submit", "cron"], config: { /* … */ } },
]));
const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
await host.start();
await sleep(300);            // wait for the first cron tick / async loading to settle
// assert engine-side effects (tickets / ledger / domain events / wiki rows)…
host.stop();
```

For `api.http` routes, send requests straight at the `PluginHttpRegistry` in tests (spin up a node http server that forwards to it, as in `tools/sync-test.mjs`).

## 6. Debugging quick reference

| Symptom | Cause |
| --- | --- |
| `ext X: load failed: permission "y" not declared` | `permissions` allowlist is missing `y` |
| `ext X: load failed: missing dependency "z"` | the plugin named in `requires` is disabled or failed to load |
| no `ext X: loaded` in the log | `enabled:false`, or a wrong module path (relative to the daemon cwd, or absolute) |
| cron never fires | does `every`'s `permissions` include `cron`? Check next_ts in the `plugin_cron` table |
| webhook 404 | the path is `/v1/plugin/<name>/<path>` (name = registered name) |
| `ext X: skipped(缺宿主能力 …)` | `requires_host` demands a capability this host cannot provide (common on non-Node hosts); pre-check with `cospi plugin inspect` (`host gate`) |
| `ext X: skipped(需 core>=…)` / `skipped(清单格式版本 …)` | the `min_core_version` / `manifest_version` gate blocked it — skip ≠ failure, other plugins keep running |
| `ext X: skipped(缺 required env:…)` / `skipped(env 声明不合规:…)` | the issue#101 env gate: a `required` variable is missing/expired (expired is read as missing) or the declaration lacks a desc — supply it with `cospi env set <key> <value>`, then restart/reload |

Related: [Configuration Guide · plugins.json](/config) (ZH) · [Integration testing guide](/integration) (ZH) · built-in plugin sources `plugins/*.ts` (the best documentation).

## 7. Install & distribute (local + marketplace)

The four reference shapes and the resolution chain live in `docs/en/plugin-market.md`; this section adds only the two
local trade-offs: **main-repo `plugins/` direct read** (a segment relative to `plugins/` and the `plugins/`-prefixed form
are **equivalent**, ⛔ never prefix the state root — that would escape the repository) and **main-chain single instance**
(`@cospi/<name>` and `<name>` share **one key** ⇒ main-repo `plugins/<name>.ts` wins, `<name>@<version>` strips the
version first; ⛔ never treat `file:` or `x@ver` as npm dependencies to guess in `node_modules`).

Plugins **stay local**: user plugins live in `<stateDir>/plugins/`, backed up / migrated together with the state dir (`cospi backup` takes the whole package); the repo's `plugins/` is the built-in reference — user plugins never enter the repo.

```bash
cospi plugin install ./my-plugin.ts                        # local single file
cospi plugin install ./my-plugins-dir/                     # local directory = install all *.ts
cospi plugin install greeter                               # marketplace name = resolve by name from the default source (--from optional)
cospi plugin install greeter --from mine                   # named source (or a URL for an ad-hoc source swap)
cospi plugin inspect greeter                               # look without installing (permissions / versions / source)
cospi plugin list                                          # installed: on-off, permissions, source, version
cospi plugin disable greeter | enable greeter              # toggle (takes effect on daemon restart)
cospi plugin remove greeter                                # uninstall (registry + files)
cospi plugin market [--all]                                # market catalog (--all merges every source, each item tagged @source)
cospi plugin source                                        # registered sources (official built-in + your own, [default] marked)
cospi plugin source add mine https://…/marketplace.json    # register your own source (into state/sources.json)
cospi plugin source use mine | remove mine                 # set / remove the default source (official = reset to built-in)
```

- **Upgrade = reinstall the same name** (file overwrite + version bump, no duplicate registry entries).
- `module` is registered as a state-relative path (`<state>/plugins/<name>.ts`) — after moving the state dir wholesale the plugin still loads (keep the directory name consistent).
- For local installs, add `permissions` to `plugins.json` as needed (undeclared = the restricted APIs stay unusable even though it's installed, fail-closed).

### Marketplace contract (marketplace.json)

Any static hosting (GitHub raw / object storage / your own site) can be a marketplace:

```json
{
  "name": "my marketplace",
  "plugins": [
    {
      "name": "greeter",
      "version": "1.2.0",
      "description": "Daily greeting",
      "permissions": ["cron"],
      "file": "greeter.ts",
      "sha256": "<hex, optional but strongly recommended>",
      "author": "you"
    }
  ]
}
```

- `file` resolves relative to marketplace.json's URL; an absolute `entry` URL works too.
- **sha256 is strongly recommended**: mismatch = install refused (fail-closed); without it the install warns "no integrity check".
- Trust model: a plugin is trusted code (no sandbox inside the host process); the marketplace solves **distribution**, `permissions` is the grant list (hard-gated at load). Use `inspect` before installing.
- `requires_host` / `min_core_version` / `manifest_version` declarations are carried through metadata (marketplace entry → install registry → load gate, same fields); `transport` is a derived field (⇔ `requires_host` contains `long-connection`) for display/filtering only — don't hand-write it.

Sample: [docs/marketplace.example.json](https://github.com/cospi-agent/cospi/blob/main/docs/marketplace.example.json).

Official plugin marketplace: [cospi-agent/marketplace](https://github.com/cospi-agent/marketplace) — one GitHub repo = one marketplace, the root `marketplace.json` is the plugin list, **built in as the default store**: `cospi plugin install <name>` just works; `cospi plugin market <url>` (or the panel's "Plugins" page) switches stores, `--reset` returns to the built-in; to write/ship plugins start from its [`templates/plugin`](https://github.com/cospi-agent/marketplace/tree/main/templates/plugin).

## 8. pi runtime extensions (not plugins — don't mix them up)

The plugins above run **inside the daemon process**, loaded via `PluginHost`, with access to `api.*`. There is another kind that runs **inside the pi subprocess**: pi's own extensions, compiled and executed by pi's loader, **never through PluginHost and without `api.*`**. If you want to act at the worker layer (for example scrubbing credentials out of tool results before they are pushed back), this is the only road.

The manifest is `<stateDir>/pi-extensions.json` (an array; a missing file = install none):

```json
[
  { "name": "secret-scrub", "file": "pi-extensions/secret-scrub.ts", "enabled": true, "aliases": ["worker"] }
]
```

- `file` resolves relative to the state dir (same landing spot as `skills/`, backed up/migrated together with it); absolute paths are used as-is.
- Missing `aliases` = install for every worker alias; when given, only those aliases.
- Entries with an invalid name or an unreadable source file are **skipped, not fatal**: a manifest is a human declaration, not reality — one typo shouldn't sink a whole batch.
- At ticket start, allowed extensions are copied into `<agentDir>/extensions/`, which pi scans and loads itself. **There is no `extensions` allowlist in `settings.json`** — that key only honors `!`/`-` (exclude) and `+` (force include) prefixes; feeding a bare relative path yields `Failed to load extension: Cannot find module`. Adding `!name` there gives you "silently disable the guard", not "block it".

Sample: [docs/pi-extensions.example.json](https://github.com/cospi-agent/cospi/blob/main/docs/pi-extensions.example.json). Note this is **not the same thing as `plugins.json`** — that file lives in the same directory, is shaped `{module, permissions, …}`, and loads daemon-process plugins; copying its shape into `pi-extensions.json` silently loads nothing.

**Diagnostics**: `cospi doctor` reports a `pi-extensions` status line — total, enabled, and every missing-source entry (`present=false`) is visible item by item; bad entries only warn, they don't break the health check; the panel's "Resources" page shows the same single source of truth (source / alias / `readOnlySafe` / `required` / existence). "Configured but inactive" is visible, but think about what you want to block before writing anything.

**Plugins can ship pi extensions too** (no need to hand-edit two configs): declare `"pi_extension"` in `permissions` (not in the default group — must be explicit) and call `api.piExtension({ name, file, aliases?, readOnlySafe?, required?, config? })` — the landing name is force-namespaced as `<plugin>__<extension>.ts` to prevent cross-plugin overwrite. Three declaration sources (manual manifest / marketplace install metadata `pi_extensions` / runtime registration) merge and dedupe into one pipeline:

- **Per-ticket authorization**: each extension is registered as resource `pi_ext:<landing-name>`; at dispatch it passes the ticket person's `use` gate via `ResourceResolver` (same grant system as skills/MCP), and unauthorized extensions are **physically not materialized** into `.agentdir/extensions/`.
- **Plan-phase narrowing**: when `dryrun ∈ {plan, awaiting}`, only extensions explicitly marked `readOnlySafe: true` are installed.
- **Config injection**: non-sensitive `config` lands in `<agentDir>/cospi-ext-config.json` (0600), read via `COSPI_PI_EXT_CONFIG`; plaintext secrets are refused outright.
- **fail-closed**: a `required: true` extension that is missing / syntactically broken / fails preflight → emits `assignment.pi_ext_failed` and aborts that ticket — never silently bare; non-required failures record `assignment.pi_ext_warning` and don't block.

Write extension bodies against pi's `ExtensionFactory` (`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"`).

## Five-word verb face & roles (issue #109)

The only naming for plugin capabilities is the **seven domains** (`api.<domain>`; the five-word chain plus the env/model support faces):

**But a domain word does not unlock the legacy member of the same name.** `permissions: ["ticket"]` grants `api.ticket.*` only — `api.submit` still needs the legacy word `submit`. `role` feeds `domains` only, never `granted`. The §1 table's Permission column lists the **load gate**, not the owning domain.

| Domain | Face | Content |
| --- | --- | --- |
| event | `api.event` | publish/subscribe events, webhook ingest (`on` / `publish`) |
| trigger | `api.trigger` | enqueue into the filter queue (callable, zero migration) + `rule` registers dispatch rules |
| ticket | `api.ticket` | ticket read/write + `hold` (→ waiting_human) / `receipt` (human answer back-fill) |
| executor | `api.executor` | processor registration (agent scan rules fold in with #110) |
| report | `api.report` | notification-only pushes (idempotent effect with once key; `link` deep-links back); `api.report.format({ id, description, schema })` registers a plugin-owned output format (namespace `<plugin>:<id>`; duplicates / bad schemas rejected at load) |
| env | `api.env` | credential autonomy: read own scope + `invalidate` (manifest env section is the gate) |
| model | `api.model` | model supply declaration (`provide`; provides.model / ModelGW wiring) |

**Role templates** (manifest `role`, declared not inferred): `channel`→event+report; `source`→event+ticket+report; `executor`→executor+ticket; `provider`→model; `tool`→event+trigger+ticket+executor+report (full legacy vocabulary, **no model domain**).

**Over-reach is fail-closed**: calls outside the granted domains throw with the role and missing domain named (e.g. `role "tool" has no model domain`).

**Zero migration**: legacy manifests (`permissions` with old words, no `role`) keep working — old words map to domains (the only residue point is `LEGACY_PERMISSION_MAP` in core `perms.ts`), and legacy members (`api.submit`/`api.trigger(…)`/`api.channel` …) keep their signatures; `api.trigger` is callable and dispatch rules go through `api.trigger.rule(…)`.
