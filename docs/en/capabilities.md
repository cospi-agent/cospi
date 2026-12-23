# Capability Inventory & the Gap to a "Digital Employee"

> Judgment standard: **implemented = code exists + automated acceptance (run in CI) or live verification**. Anything written only in design docs with zero code hits goes to the gap table — no face-saving for "the design is complete".

## A. Implemented capabilities (full inventory)

### Task core

| Capability | Description | Evidence |
| --- | --- | --- |
| submit → decide → dispatch → execute → report main loop | Router (pi resident session) takes natural language; Engine sqlite state machine manages tickets | Core loop test (CI) |
| Crash recovery, exactly once | Restart replays in-flight tickets, effects are idempotent, log shows `recovered N` | Core loop test |
| Concurrency & queueing | Slot cap (default 4), BusyError queueing when full, no dropped tickets; long-task timeouts | Core loop + L1 stress test |
| Stage-level timing | Per-ticket stage timings + token/cost receipts | ledger + live panel |
| Compute tiers | L0 worktree / L1 qemu VM (pi-in-VM, 9p artifacts, real Alpine kernel, cold-start per ticket fully ready in 14s) / L2 **vendor-neutral Runner protocol + pinned functions** (backends are marketplace plugins; the old CF Worker / Code Mode backend was removed in `1beae4d` together with `cfworker` + `cf/runner/` and is no longer a kernel capability) | `runner-fn-test.mjs` (registered in the CI manifest; since #64: Runner protocol + `fn:<name>` resource gate. The old `cf-runner-test.mjs` was deleted in `1beae4d` together with cfworker, and the real `tools/*-test.mjs` chain names are now verified present — the earlier "five deleted names" note was itself stale) |

### Executor integration

| Capability | Description | Evidence |
| --- | --- | --- |
| Pull-based protocol | The center never dials executors: poll→claim→heartbeat→report; claim is single-row CAS with one winner, heartbeats renew the lease, 410 = abandon | `exec-test.mjs` + `exec-live-test.mjs` (HTTP live) |
| Capability hard gate | Task declares caps (undeclared = minimal set `model.local`) ⊆ executor caps; insufficient → invisible to poll, claim 409 — double fail-closed | same |
| Lease governance | TTL + watchdog reclaim: expired → requeued/`attempt++`, dispatch records `lease expired`, 3 attempts = drop; late reports 409 + `exec.late_report` (old results never overwrite new dispatches) | `exec-test.mjs` + `exec-live-test.mjs` |
| Two books | `basis=settled` (gateway-measured) / `reported_external` (self-reported, attributed per ticket) kept separate; unreported stays missing, never folded into 0; `show`/`usage`/panel/audit all present by basis | `exec-live-test.mjs` + `audit-test.mjs` |
| Live external demo | Zero-dependency demo executor: `tools/external-agent-demo.mjs` (`--cmd` runs a real command on an external machine, simulated by default; optional late write-back self-check) | `exec-live-test.mjs` (temp COSPI_HOME + random port, runs in CI) |
| ExecRegistry roster | `executors.json` hot-read: when the roster exists and nobody covers a declared capability → submit goes `waiting_exec`+`exec.unavailable`; a capable poll unlocks it (`exec.resumed`); `busy` (max_parallel full) / `disabled` claim 409; poll/claim record `exec_health`. The roster is not an allowlist: no file = gate open, per-call checks apply (fail-closed) | `exec-test.mjs` §7, `executors.example.json` |
| Roster hard gates | `stale_after_s`: last_seen past the window = unavailable (not counted as coverage, claim refused `stale`); `owner` gate: only takes tickets whose person matches (mismatch `forbidden`, hidden from poll, not counted for coverage); a person-less ticket is not released to owner-bound executors | `exec-test.mjs` §8 |
| Human executor | `submit --exec human`: submits straight to `waiting_human` (no dispatch, no worker), free-text reply = delivery → `ended`+report; empty reply refused, reply after closure refused; **timeouts never auto-answer** — `failed` escalates to humans (the opposite of candidate-question `assumed` defaults: a human not answering is never "done by default") | `exec-test.mjs` §9 + live |

### Self-evolution

| Capability | Description | Evidence |
| --- | --- | --- |
| Hard block on self-modification | `DENY_PATHS` exact file-level boundaries (engine/db/selfdev/principal, modelgw auth/oauth, archive, workflows, guard tests); a candidate patch hitting one is refused fail-closed, changes stay in the worktree for humans | `selfdev-test.mjs` (nine paths, all negative) |
| Replay comparison | `replayCompare` pure function: no-completion-regression ∧ (quality up ∨ cost down ≥5%) ∧ cost ≤1.5×; `replayStats` reports better-rate and **misjudgment rate** (against cherry-picking) | same, L1 |
| Candidate timing | `selfdevTick(kind, n)`: nominate only on the n-th occurrence of a kind (no nagging); a hit emits `selfdev.candidate` through the full trigger chain | same, L2 |
| Rollback & approval | Each candidate = a **single revertible commit** on isolated branch `cospi/selfdev/<id>` (batching forbidden); regression → human merge → `revert` rolls back precisely; diff + replay comparison + cost delta in one human approval | same, dedicated (real git, full chain) |
| Bloat control | `decaySkills` (archive on TTL misses) + `capSkills` (cap, keep high-hit) | same, L1 |

> Ruling (ticket 08): three layers don't mix — facts → archive, process → skill, taboos → Policy assertions (text has no enforcement power; must hard-block with pinned tests); self-modification takes the most conservative tier (VM + human merge) — "it's itself" warrants more caution because recursion pollutes the base. Real-history L3 replay statistics stay on the books.

### Asset system

| Capability | Description | Evidence |
| --- | --- | --- |
| S3-shaped asset surface | put/get/head/list/delete, key = logical path (traversal/absolute/backslash all refused); local files are the default backend, an S3 backend is a drop-in on the same interface | `assets-test.mjs` |
| Lifecycle | expires_ts → delete on expiry → inactive 30 days → cold storage (still gettable) → archived 90 days → delete; boot + daily sweep | `assets-test.mjs` |
| Artifact capture | `cospi assets put <key> <file>` captures AI scratch output/web archives; meta records ticket attribution and type | CLI `assets` |

### External data sources

| Capability | Description | Evidence |
| --- | --- | --- |
| One index, two dimensions | External sources land in `wiki_meta.source` + `wiki_acl`; disk sweeps only touch file rows (external rows immune); hit/tree/page carry source tags; `page()` without a file falls back to wiki_doc | `knowledge-test.mjs` §A |
| MCP reuse hard rule | Prefer an existing MCP server (the marketplace plugin `plugins/knowledge-sync.ts` ships a stdio JSON-RPC client; the main repo keeps only console/webapp under `plugins/`, where this plugin exists solely as the test fixture `tools/fixtures/knowledge-sync.ts`); delta contract `{docs,deleted?,next_cursor?}`; write an adapter only when no server exists | same §B (fake MCP server, full chain) |
| ACL mapping stays central | readers `{provider,external_id}` map to person via identity; unmapped = **fail-closed drop, counted as dropped**; explicit declaration resolving empty = admin only (a bad mapping never becomes public) | same (negative) |
| Incremental sync | `sync_cursor` persists per source; deletions = delta reports `deleted` (ACL cleaned along); permission changes = source resends, acl rewritten | same (second incremental round) |

### Developer assistant

| Capability | Description | Evidence |
| --- | --- | --- |
| Four destructive tiers | Ticket field `destructive`: readonly/artifact no approval; reversible goes `create_approval`; irreversible goes dry-run + human approval | `devassist-test.mjs` |
| Two-phase dry-run | In plan phase the worker may only emit a plan (report = plan) → waiting_human approval (two fixed candidates); approve = build execution dispatch (prompt includes the approved plan); reject = ended; **approval timeout fail-closed = rejection** (irreversible never auto-approves on timeout) | same (three paths incl. negatives) |
| Review with a different executor | `submit({reviewOf})` refuses same alias (whoever wrote it can't review it; engine-level, unskippable); `review_of` lands on the ticket | same (three cases) |
| create_approval narrow interface | Router tool + host template registry (enum/required/unknown field/unknown template fail-closed); goes into effects for company integration plugins to consume | same (five refusals, one success) |

> Ruling (ticket 07 Q3/Q6): no symbol index (ripgrep + structure conventions; revisit when single-query p95 > 500ms); online effect tracking belongs to trigger/watchdog observation sources. Log/DB narrow interface = template registry + redactPii boundary redaction; template tools follow the scenario chains.

### Troubleshooting chain L3 replay baseline

| Capability | Description | Evidence |
| --- | --- | --- |
| Case set + rig | `l3/cases/` 5 cases (closure/budget hard cap/question receipt/timeout assumed/evidence iron rule), `tools/l3-replay.mjs` replays: decideNext four stop conditions, evidence line numbers must really resolve (fake line numbers = fail), degradation lands in pending, ticketOverBudget enforced via ledger | `l3-replay.mjs` (5 cases green) |
| Real-model mode | `COSPI_URL`+`L3_MODEL` on: real gateway produces reports under the same assertions, trend table (pass rate / unresolved / token cost / latency); off by default, `L3_STRICT=1` judges failures | same (env switch) |
| Snapshot redaction | `redactPii`: key/Bearer/password/email/IP/home dir/phone → `[REDACTED:*]`, hits auditable; canary negative cases pin it | same §canary |

> On the books: real-history failure cases to be supplied by users to replace synthetic ones (L3 target 20–30); question relevance belongs to L4 human review.

### External integration

| Capability | Description | Evidence |
| --- | --- | --- |
| magpie plugin | magpie agent adapter (manage cospi from the Agents page; writes `~/.cospi/magpie.json`; ModelGW overrides the `worker` alias ahead of `gw.json` and falls back on disconnect; Usage attributed to `magpie-cospi`) + page loading the cospi panel (`panel_url` configurable) | `magpie-plugin-test.mjs` |
| Two-way issue sync | Tagged issue → ticket with `origin=github:owner/repo#N` (same origin = merge, no duplicate ticket); bot's own events swallowed (no echo loop); HMAC verified; external close only lands undecided tickets (internal state wins while executing; assignment+launch_worker voided together) | `sync-test.mjs` §B (live webhook) |
| Idempotent write-back | `stage.changed` → effects queue `once_key` globally unique (one row per logical write-back); comments carry `cospi:stage:` anchors; failures retry with backoff **reusing the original row** — retries never double-effect | `sync-test.mjs` §B (500 → retry → exactly one comment) |
| Daily reconciliation | `reconcile --settlement <file> --rate <pts/CNY>`: ledger (fact layer) vs gateway settlement layer, per-user diff; within threshold passes, over threshold EXCEED+exit1 (never silently re-books) | `sync-test.mjs` §C |
| PluginApi controlled plugins | `effect/onEffect` ("effect"), `onEvent` ("events"), `findTicket/getTicket/closeTicket`+`submit.origin/public` ("submit") — §4.2 tool-registry list extended by five (§32 is a design-ticket number, not a DESIGN section — DESIGN ends at §13) | `extensions.example.json` two new entries |

> Boundary: inbound consumes issues events only (PR events on demand); prompt-prefix cache comparison against the company gateway is a pre-launch ops action (cache_read hit-rate comparison), not code; reconciliation targets the company gateway, not magpie (ruling unchanged).

### Isolation surface

| Capability | Description | Evidence |
| --- | --- | --- |
| wiki ACL at retrieval time | `wiki_acl` side table: no row = public (zero change for existing data); "public"/person-ids JSON two states, bad values fail-closed; search/tree/page share one host predicate; hits carry `source` | `acl-test.mjs` §1 (bob can't find alice's private page) |
| Output-side isolation | `ticket.visibility` defaults to owner; group tickets (`resolveTarget.kind=group`) non-public get a one-line status summary, full text stays in the panel; `submit --public` opens explicitly | same §2 (group summary excludes report body) |
| Principal narrowing | Non-admin/legacy: panel state tickets/events/usage/water-level/trigger limited to self, foreign-ticket audit 403, events stream requires panel scope, `/v1/admin/ticket` foreign = 404 (existence unconfirmed), wiki page 403 | same §3/§4 (live, 8 negatives) |
| ACL management | `wiki --acl <repo>/<path> <persons\|public>`; ACL rows cleaned on page deletion (no zombies) | CLI + `acl-test.mjs` |

> Isolation boundary: group→originator DM full-text delivery not done (needs person→IM target registration; identity.note is the raw material); L3 regression-set snapshot redaction lands with the L3 baseline; archive is a host-local surface with no HTTP exit. Cross-source ACL intersection lands when external sources integrate (ticket 05) on the same `wiki_acl` table.

### Identity foundation

| Capability | Description | Evidence |
| --- | --- | --- |
| identity↔person | Many-to-one identity table (`feishu:ou_x`/`github:uid`/`oauth:sub`/`qq:openid`/`webapp:session` → same principal); resolution fail-closed (unmapped/unbound = null); unbinding sets `revoked_ts`, never deletes rows | `identity-test.mjs` L2 |
| Claim flow | Unknown identity → pending → admin issues a one-time code (10 min, reissue invalidates) → `identity bind <code> <person>` binds (person auto-created, id whitelist blocks injection) → `identity.claim` logged | same (full cycle, 8 assertions) |
| OAuth2 resource server | `oauth.json` (HS256 secret or RS256 public key PEM + issuer/aud); verifies only, never issues tokens; alg=none refused, **verification failure never falls back to ticket identity**; gate: shared ticket → named ticket → JWT | `identity-test.mjs` L1 all branches |
| Verified-but-unclaimed downgrade | Verified signature without claim → `oauth:<sub>` chat level: can converse, tickets have no principal, admin surface closed; `auto_project_person` defaults false (authenticate first, then claim) | same (real gate, http assertions) |
| Channel identity translation | `api.channel` adds `resolveSender/resolveTarget/capabilities`: plugins only do stateless translation, mapping stays central; webapp=session, qqbot=`user_openid` (c2c/group same person); only mapped identities replace the IM self-reported user (ticket/OAuth-verified identity wins) | `qqbot-mock`/`webapp-channel` + live |
| Ticket principal | `ticket.person` column; chat/submit with `identity` resolves onto the ticket; `show` displays it; `/v1/admin/identity` list/issue/bind/revoke = admin/legacy only | live: null before claim → alice after |

> Identity boundary: authentication and registration are complete; **see the isolation section above** — wiki `acl` retrieval filtering and cross-source intersection, group-chat ticket output-side isolation (artifacts only back to DM + panel), leak-surface negative cases one by one, Router context filtered per person. The owner hard gate currently matches by `@`-prefix person; with the identity table in place it can switch to person-id direct.

### Troubleshooting chain P0

| Capability | Description | Evidence |
| --- | --- | --- |
| Host adjudication | `decideNext` pure function judges four stop conditions (budget at cap / closure done / confidence below threshold → human / continue); `triage decide` CLI exposes it to workers; **calls/tokens take ledger authority, never the model's self-report** | `triage-test.mjs` L1 all branches + monotonicity |
| Ticket hard cap | `submit --max-calls/--max-tokens`; pre-checked before gateway forward (same place as human budgets), at cap the next call gets 429; ticket accounting includes settled + external reports | `triage-test.mjs` (real gw stub 429) |
| Evidence-chain iron rule | Report = structured `report_json`; evidence needs `type+ref` complete to enter findings; claims without evidence are mechanically demoted into pending + `triage.demoted` logged; non-JSON reports `triage.report_unstructured` | same |
| Human turns | Questions must give candidates (empty candidates refused at load = no open-ended probing), receipts ∈ candidates, timeout continues with `assumed` default (72h default, tick reclaims); panel ticket detail shows Q&A + candidate buttons | `triage-test.mjs` + live ask/reply |
| Worker contract | Tickets with `kind=triage` get a four-part troubleshooting contract injected into the prompt (loop / report schema / degradation / questioning); runtime is still one pi session — workflow semantics are enforced by the host, not orchestration | `workerPrompt` + live |

> Troubleshooting boundary: mechanism complete; **what remains is data and operations** — the L3 regression set needs ≥2 weeks of real failure tickets as baseline (the design ticket's 10–20 historical failures); over-2-question counts are worker discipline + auditable on the ledger side via `triage.decide`, hard block lives in the 02 terminal-state gate; "continue or not" Router routing (who gets the work after a human reply) reuses the 02 dispatch surface, not built separately.

> Pull-surface boundary: pull surface + two books + presentation + ExecRegistry roster + **owner attribution hard gate / health-expiry degradation + human executor receipt surface** are all landed — the 02 ticket's implementation closes. The roster is **not an allowlist**: with no roster file the gate is open and ad-hoc executors pass per-call checks (fail-closed). **Remaining**: owner ties into the identity/person unified table (ticket 03) for the human-machine binding to close; channel push notifications (human-turn reminders to IM) belong to channel plugins.

### Output contracts (#127/#134)

| Capability | Description | Evidence |
| --- | --- | --- |
| On-demand contract query | `format_list` (id + one-line description, no schema) / `format_get` (description + full JSON Schema with `z.toJSONSchema()` annotations) share one shape across the single MCP face (daemon HTTP `/v1/mcp`; no second face since #151) and the worker CLI (`cospi format list|get`); narrowed per ticket/channel preferences and `capabilities.formats` from `config/output.json` | `output-test.mjs` ③, `mcp-smoke-test.mjs` (two-channel fixture), `mcp-auth-test.mjs` |
| Minimal worker prompt guidance | The real `workerPrompt()` carries only one line telling the worker to query output contracts before structured output — **no JSON Schema anywhere** (reverse assertion runs against the real prompt; stuffing schema back turns it red) | `output-test.mjs` ③ (real `workerPrompt`) |
| External executor on the same link | The `/v1/exec/claim` lease payload carries a `format` block (that ticket channel's `default` + `formats: [{id, description}]`, no schema; invalid config = omitted, fail-closed) | `exec-live-test.mjs`, `mcp-smoke-test.mjs` |

### Conversation & channels

| Capability | Description | Evidence |
| --- | --- | --- |
| Router session governance | Last 12 messages verbatim + deterministic summary folding, hard prompt ceiling at zero model cost | `router-fold-test.mjs` |
| Decision quality regression | Fake gw scripts 4 scenarios: dispatch / clarify / remote compute / inventory direct answer | `router-eval-test.mjs` |
| Standard channel surface | inbound/send/event stream belong to the kernel, presentation to the channel; channels = plugins | `webapp-channel-test.mjs` |
| webapp default channel | The panel is a channel: the same `send()` lands back on the tab's SSE; auto-fallback to direct connection is disabled | same |
| QQ official bot | At-most-once active push of task reports | `qqbot-mock-test.mjs` |
| Arbitrary webhook channels | ext `http` surface: plugin-owned routes, webhook channels can self-build | `plugin-v2-test.mjs` |

### Hooks (aligned with OpenClaw)

| Capability | Description | Evidence |
| --- | --- | --- |
| Folder-based | `stateDir/hooks/<name>/` (HOOK.md + handler), startup scan + live hot reload (500ms debounce), no daemon restart | `hooks-test.mjs` |
| Dual event names | Always emits native `cospi:<domain event>`; where semantics align, mapped to OpenClaw names (command:new/message:sent/session:patch/gateway:*) | `hooks-test.mjs` |
| Dispatch semantics | Sequential await, exceptions swallowed-and-logged, timeout abandons waiting but not side effects (aligned with OpenClaw internal hooks); handler signatures/event shapes/metadata isomorphic, migration is zero-code-change | `hooks-test.mjs`, `docs/hooks.md` |

### Proactivity & guardianship

| Capability | Description | Evidence |
| --- | --- | --- |
| Two-level filtering | Event queue `trigger_queue`: rules layer (ignore, **zero model calls**) → cheap model YES/NO (`purpose=filter` into ledger) → Router double-check; failures back off without dropping events, `key` dedupes | `trigger-test.mjs` (7 scenarios) |
| Watchdog | Running tickets use session JSONL mtime as progress evidence; a stall past threshold (default 20 min) generates an alert event that **skips filtering for direct review**; one report per progress point | same |
| Three event ingestion surfaces | `api.trigger` primitive (permission `trigger`, observer-plugin entry) / `POST /v1/trigger` / `cospi trigger` | same + `ext-v2` permission surface |
| Panel thrift view | Trigger event stream: disposition / adjudicator / "ignore N times, zero Router tokens" stats | panel source (state/page) |

### Metering / audit / security

| Capability | Description | Evidence |
| --- | --- | --- |
| Fully home-grown token ledger | user×channel×purpose×model_class×transport attribution, no magpie dependency | core loop assertions + panel usage table |
| Auth surface | `COSPI_TOKEN` one gate for every route (model endpoints too, against free-riding); Bearer + httpOnly cookie + panel token popover | `auth-test.mjs` + live browser |
| Named credentials | `principals.json`: token→verified user; scopes (admin/panel/chat/worker) gate the access surface, admin = full read + approval/management; attribution follows the ticket, self-reported headers void; legacy shared ticket unchanged | `quota-test.mjs`, `token-test.mjs` |
| Budget enforcement | hard: pre-checked before gateway forward, at cap the next call gets 429 (zero model traffic); soft: one `budget.soft` domain event daily at ledger close; panel water-level bar | `quota-test.mjs` |
| Audit export | `/panel/audit?ticket=`: one ticket's complete record (ticket/dispatch/timeline/ledger/domain events) as a JSON bundle or JSONL stream; unrelated-subject events excluded by query construction | `audit-test.mjs` |
| OTLP export | `<stateDir>/otlp.json` presence enables: traces = terminal tickets full trace (root + stage segments + assignment, deterministic ids), metrics = cumulative sum + lead_time histogram, logs = event increments; OTLP/HTTP JSON zero-dependency straight to any OTel backend; failures don't advance the cursor, retries lose nothing | `otlp-test.mjs` (17 assertions) |
| MCP facade (stateless) | `/v1/mcp` follows MCP 2026-07-28 Streamable HTTP: no sessions (no `Mcp-Session-Id`), no GET stream (GET→405), every POST self-contained (single JSON or a request-scoped single SSE frame), per-request Bearer (#152); magpie and other MCP clients connect in reverse, Bearer passthrough | `mcp-smoke-test.mjs` (stateless/concurrency assertions), `mcp-auth-test.mjs` |
| Governance | Terminal session GC (default 30 days, artifacts kept), L1 memory-floor pre-check queueing | `gc-mem-test.mjs` |

### Extensions & automation

| Capability | Description | Evidence |
| --- | --- | --- |
| Extension Host v2 | Explicit permission declarations, dependency topology, crash isolation, primitives submit/cron/channel/http/exec/state/log | `plugin-v2-test.mjs` |
| agent-git session archive | Session-tree incremental export as git commits into an archive repo | load surface + live |
| repofs virtual branches | GitButler-isomorphic headless integration surface | `repofs-test.mjs` |
| Panel | Task flow / usage roll-up / wiki search / SSE live events / token popover / budget water level / cost trend / stage waterfall / audit-bundle export | browser-verified |

### Cross-form capability registration (cospi#111)

| Capability | Description | Evidence |
| --- | --- | --- |
| Capability-position registration | periodic task classes = externally scheduled Event source (annotated 「由外部调度触发」, no new concept) / agent discovery = `requires_host` (CLI scans, Workers accept only ACP network registration) / Mastra processor = runtime capability position (load-time warning never hard-blocks) / Inbox full-text search = optional capability position (FTS5→LIKE fallback) — zero new mechanisms, all expressed via `requires_host`/`provides_host`/load-time filtering, no vocabulary additions | `capability-registration-test.mjs` (three-surface vocabulary consistency + synthetic load verdicts); ruling source Discussion #102 v1.2/v1.2.1 |

> Deferred: the Inbox full-text search surface itself (LIKE/application layer first; FTS5 full-text search later, tracked separately); credential inspection / dual-track batch windows / periodic decision archiving declare `note` per the registration table when they land.

## B. Real gaps to a "digital employee"

> Conclusion (updated 2026-12-17): **identity & permissions have closed (admin-token split, #77) · the scenario chain has playbook 15/15 green (`tools/playbook-test.mjs`: ordinary/destructive/self-evolving × has-ticket/has-books/has-gates/replayable) · the four-layer contract has landed (#76, `tools/four-layer-test.mjs`)**. After #74–#77 the mechanism surface is complete; the judgment standard is unchanged (see the top of this page — code + automated acceptance only).

### High priority (identity-level)

| # | Gap | Status |
| --- | --- | --- |
| 1 | ~~Proactive work-finding loop~~ ✅ | trigger_queue + two-level filtering + Watchdog; residue = observation-source plugins assembled on demand (`api.trigger` entry ready) |
| 2 | ~~Budget & quota enforcement~~ ✅ | hard pre-check 429 / soft one event daily / panel water level. On the books: ModelQueue priority (interactive preempts background) — under single-user load slot+BusyError queueing suffices |
| 3 | ~~Per-user credentials~~ ✅ | `principals.json` named tickets = verified attribution + scope (admin/panel/chat/worker) access surface; full ticket-lifecycle CLI landed (`cospi token issue/rotate/revoke`, admin-token split, rotation = issue new & revoke old effective immediately, `token-test.mjs`) |

### Medium priority (ops & token thrift)

| # | Gap | Status vs target |
| --- | --- | --- |
| 4 | Panel depth | Single inline TabsList (`webview/ui/src/App.tsx`; **never pin the count — check that file**): ticket detail stage waterfall + ledger association + report, ticket-row audit-bundle export (json/jsonl), drift card, daily cost / hard-budget water level — panel phase two landed. Missing: Decision rationale chain detail, Replay rendering, Audit CSV export, p50/p95 |
| 5 | Resident ops | `cospi service install` (macOS LaunchAgent / systemd user) and `cospi backup`/`restore` (credential scrubbing, restore reports the re-supply list) landed; missing: magpie degradation drill script ("kill the process, lose nothing" mechanism exists, the drill automation doesn't) |
| 6 | Endpoint scheduling | ModelGW is one alias one upstream — **no fallback / multi-endpoint scheduling / local-small-model tier routing**; idle compaction not done; panel-side WebLLM/WebMCP (optional) not done |
| 7 | Audit depth | One-ticket full-record JSON/JSONL audit-bundle export landed (M10 contract); missing: CSV export, Decisions stream (incl. ignore and "would accept") and policy version history tables |

### Low priority (breadth & wrap-up)

| # | Gap | Notes |
| --- | --- | --- |
| 8 | Channel breadth | Feishu plugin written but **without acceptance tests**; Telegram deferred by ruling; WeChat-like unexplored |
| 9 | GitButler real workflow | repofs headless integration surface tested; "multi-agent parallel → stack to PR" end-to-end not drilled |
| 10 | session-vault fallback | agit archive live; offline mirror (no git remote scenario) not done |
| 11 | magpie reconciliation | ledger vs magpie bill diff table (designed as optional) |
| 12 | Injection defense | Industry-hard problem in multi-user/open scenarios; small-circle use first |

## C. Suggested roadmap (by gap number)

1. ~~Proactivity~~ ✅ **done**: trigger_queue + two-level filtering + watchdog.
2. ~~Self-control~~ ✅ **done**: principals.json named tickets (verified attribution + scope) + hard/soft budget enforcement.
3. ~~Panel phase two~~ ✅ **done 2026-12-12**: stage waterfall + audit-bundle export (JSON/JSONL) + last-7-day cost trend (`audit-test.mjs` in CI).
4. Afterwards interleave per usage feedback: ModelQueue priority, observation-source plugins (group-chat monitoring / CI→trigger), launchd resident mode, endpoint-scheduling fallback, channel tests, GitButler real workflow.
5. **The 8 design tickets are open GitHub issues (label `design`)**: 01 overview (skeleton constitution / capability matrix / no-self-modification list / five test tiers), 02 executor integration (unified tool surface / leases / two books), 03 identity & permissions (OAuth2 / identity table / retrieval-time isolation / leak surface), 04 external integration (magpie distribution / two-way issue sync / reconciliation), 05 data-source scenario chains, 06 troubleshooting loop (P0 first scenario), 07 developer assistant (four destructive tiers), 08 self-evolution (replay verification / rollback). Each carries a "maintainer status cross-check" annotation against real gaps. **All closed 2026-12-12: their numbering lives in DESIGN §13 (slot grid) + §8 (reconciliation); there is no §31–§38.**
