# Multi-Node Sync & Hub-Node Collaboration (issue #52)

Two common real scenarios push single-machine cospi into multi-node shape:

1. **Personal, multiple machines**: one always-on primary node (`primary`) + a portable machine (`satellite`) that occasionally goes offline; when it comes back online, the conversations, tickets, newly distilled skills and notes produced offline are merged back into the primary. When both are online at the same time, cron jobs must not run twice and IM messages must not be sent/received twice.
2. **Team hub-node**: a central main Agent distributes shared tools/skills/MCP manifests and team knowledge, dispatches tasks to sub-instances by capability tags; sub-instances contact the main Agent in reverse when blocked, when approval is needed, or for cross-team knowledge.

90% of the sync and hub-node collaboration logic **does not live in the main repo**: `cospi-agent/marketplace`'s `node-sync` (multi-node Git-branch sync and shared-tool distribution) and `agent-mesh` (node registration, SSE downstream command stream, task delegation and reverse communication) carry it. The main repo only ships this document + 3 tiny generic primitives, so plugins never need to bypass the kernel and poke at SQLite internals.

## Three design principles (invariants)

1. **Data sync and task collaboration are decoupled**: the data plane (conversations/tickets/knowledge facts) uses incremental export + idempotent import; the task plane (delegation/approval/lookup) uses an envelope protocol. One failing never drags the other down.
2. **Never sync the SQLite database file**: `cospi.db` (and its `-wal/-shm`) is not a sync unit. The declaration plane (skills/hooks/workflows/config) uses **version-object transfer** (`AssetVersionManifest` + blob, digest-verified, never the whole repo; see "Sync semantics" below); the fact plane uses **per-node sharded append-only JSONL** (or `sync_record` rows imported via `api.sync.importRecords`); credentials (`.env`/`env_kv`/`daemon.secret`) stay strictly local — every export surface passes `vault.redact`.
3. **NAT-friendly asynchronous envelope protocol**: sub-nodes dial out with long connections (no public inbound); task delegation goes through persistent `api.effect`, never synchronous RPC; every envelope carries `hop_count`/`origin_node` against loops and for re-authorization.

**Red lines (non-goals)**: never sync `cospi.db` or `.env`/`env_kv`/`daemon.secret`/`workers/` directly; `packages/core` implements no concrete Git remote fetch/push or hub-node network protocol (that belongs to plugins).

## The 3 generic primitives the main repo exposes

### 1. Node identity and role (against split-brain)

- `cospi.json` persists `node_id` (a stable short ID generated on first start, never changes) and `role` (`"primary" | "satellite"`, default `"primary"`; edit by hand on the portable node).
- One reading everywhere: `RuntimeContext.node` (`resolveRuntime(home, env, node)`) and `PluginApi.node` (read-only, no permission needed).
- A `plugins.json` entry may set `only_on: "primary" | "satellite"`: on role mismatch `PluginHost` **explicitly skips and logs** — stopping a portable satellite from double-running timers or grabbing external IM channels at the root. Skip ≠ failure; dependents see no service.

### 2. Cross-node loop-proofing metadata (against delegation loops)

- `api.submit` and ticket envelopes support `hop_count?: number` and `origin_node?: string`.
- The engine enforces a max hop count (`COSPI_MAX_HOPS`, default `3`): exceeding it **fail-closed refuses the ticket** and records audit event `ticket.hop_limit_exceeded`. An A→B→A→… delegation chain is cut at ticket creation, not by downstream self-discipline.
- The forwarding/delegating side increments `hop_count + 1`; the original `origin_node` is never rewritten (the first hop stays traceable).

### 3. Permission-gated sync plugin surface

- The `PERMISSIONS` closed vocabulary gains `"sync"` (**not** in `DEFAULT_PLUGIN_PERMISSIONS`; must be declared explicitly — calling undeclared throws `permission "sync" not declared`).
- `PluginApi.sync` exposes exactly two minimal capabilities (data primitives are collected in core's `SyncStore`):
  - `exportDelta(cursor)`: incremental export by cursor (per-entity-table rowid high-water mark) of redacted tickets, messages, Router conversation history (`router_message`, `entity_id = <session_id>:<seq>`) and ledger digests — conversations from offline `cospi chat` return with the delta. Outbound redaction is single-sourced in `vault.redact` — known credentials (including derived forms) and pattern-matched secrets never flow out.
  - `importRecords(records)`: **idempotent** import of remote read-only facts/knowledge digests into the independent `sync_record` table, keyed by `(origin_node, entity_type, entity_id, seq)`. The entry re-runs `vault.redact` on payloads as a backstop (unredacted text from old nodes/external sources never lands in cleartext either); replays count as duplicates, never rewrite; **never overwrites the local state machine** (tickets/messages/events/ledger are export-only).

### Sync semantics (issue #76: separate accounting, double-write guard, version objects)

- **received ≠ deployed**: `sync_record` only records "received"; "deployed" is accounted separately in the independent `sync_deploy` table (`SyncStore.markDeployed`, rows carry `generation`). Both tables are **append-only** — reconcile against both ledgers; never treat "received" as "effective".
- **Execution-generation double-write guard**: session writes carry a **generation (execution generation number)**: `SessionStore.open` starts a new generation and returns its number; `append`/`checkpoint` write with the generation and **reject stale ones** (throwing "执行代次过期" / generation expired); `restore` resumes from the checkpoint without re-firing side effects. `open/append/checkpoint/restore` share one semantics; single-machine assignment leasing is unchanged.
- **Declaration-plane sync = version-object transfer** (node-sync already switched): distributing skills/hooks/workflows/config **never ships the whole repo** — it transfers an `AssetVersionManifest` (entry list path→blob digest + diff digest) plus blobs (sha256 content-addressed); receivers fetch→verify (digest check)→materialize. Version objects may live in a Git object store (`GitObjectProvider` fetches by digest), but the sync unit is the version object, not the repository.

## Plugin split (later, `cospi-agent/marketplace`)

| Plugin | Responsibility | Primitives used |
| --- | --- | --- |
| `node-sync` (marketplace#4) | Multi-node declaration-plane sync (version-object transfer `AssetVersionManifest`+blob, never the whole repo), shared tool/skill/MCP manifest distribution, offline fact merge-back | `api.node`, `api.sync.*`, version-object surface (plugin-owned) |
| `agent-mesh` (marketplace#5) | Hub-node registration, SSE downstream command stream, task delegation, reverse communication (blocked/approval/cross-team knowledge) | `api.node`, `api.submit(hop_count/origin_node)`, `api.effect`, `api.sync.*` |

## Quick-start sketch

```jsonc
// cospi.json (edit role by hand on the portable node; node_id auto-generated on first start)
{ "role": "satellite", "node_id": "3f2a91c0", ... }

// plugins.json: scheduled archiving and IM channels only run on the primary
[
  // illustrative names — the main repo ships only console.ts / webapp.ts; everything else is installed from the marketplace
  { "module": "@cospi/archive",   "name": "archive",   "enabled": true, "permissions": ["cron"],   "only_on": "primary" },
  { "module": "@cospi/feishu",    "name": "feishu",    "enabled": true, "permissions": ["channel"], "only_on": "primary" },
  { "module": "@cospi/node-sync", "name": "node-sync", "enabled": true, "permissions": ["sync", "submit", "cron"] }
]
```

```bash
COSPI_MAX_HOPS=3 cospi start   # delegation chain cap (default 3); over-limit ticket creation is refused with ticket.hop_limit_exceeded
```

Acceptance coverage: `tools/multi-node-primitives-test.mjs` (only_on gate / hop loop guard / sync permission gate / export redaction and idempotent import), `tools/four-layer-test.mjs` (`sync_deploy` received≠deployed accounting / execution-generation double-write guard / session restore), `tools/multi-node-fault-drills-test.mjs` (SIGKILL / network-partition / primary-failover fault drills with readable incident reports, explicitly separating HTTP pull-face 410 from session-layer `SqliteSessionStore.assertGeneration` throws + `sessionHot` cooldown).
