# Capability audit (code/test-evidence edition, 2026-12-22; domain / file / chain counts are deliberately not copied into this file)

**Standard**: a domain is "implemented" only with **code or test** evidence. README / DESIGN / marketplace shelf text does **not** count.

**Evidence taken at**: HEAD `d641f91` (re-taken for #189; the 44 / 117 counts below are the current values, not the `bae4c5f`-era ones).

## Repo-wide scan baseline (green runs, i.e. a valid starting point)

| Check | Result |
|---|---|
| `pnpm typecheck` (`tsc --noEmit -p .`) | clean |
| `node tools/concept-audit.mjs` | clean (exit 0 on the 2026-12-22 run); **the scan count is a derived number** ⇒ its truth source is the live output of that command, never this file |
| `tools/*-test.mjs` | truth source = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs` (bidirectional guard: unregistered *and* dangling references both go red; exit 0 on the 2026-12-22 run). **The chain count is a derived number and is deliberately not copied here.** The five chain names the earlier edition flagged as deleted (`marketresolve-test`/`plugin-module-test`/`plugin-static-test`/`skill-category-test`/`template-test`) **all still exist** — copying that claim would delete chains CI really runs |
| Actually run this pass (2026-12-22) | `pnpm typecheck` + `concept-audit` + `ci-test-manifest` + `docs-anchor-test` all exit 0; also `plugin-v2-test`/`router-eval-test`/`scene-budget-test`/`audit-test`/`four-layer-test`/`scene-chain-test` — all exit 0 |

**The scan-count figure (#189)**: what `concept-audit.mjs` prints is a **scan count over `packages/core/src`** — neither a "verified main-chain count" nor a CI subset (any copied-through number rots, so none is quoted here). Truth sources: chain list = `.github/workflows/ci.yml` + `tools/ci-test-manifest.mjs` (bidirectional guard); publish topology = `tools/publish-order.mjs`. Derived numbers stay out of prose.

**Chain-name shape trap**: the shape is `<feature>-test.mjs`, yet `tools/l3-replay.mjs` **exists** (exit 0, 5 offline cases) while `tools/l3-replay-test.mjs` was **deleted** (`dc53183`) ⇒ running the latter by name always fails. `grep -rl upgrade-test.mjs` **falsely hits** `plugin-upgrade-test.mjs` (substring trap) ⇒ concluding "CI chain broken" from that hit is a misdiagnosis. Third case in the same family: `cf-runner-test.mjs` was **deleted** in `1beae4d` (#64, together with `plugins/cfworker.ts`, `packages/cli/builtin/cfworker.ts` and `cf/runner/`) ⇒ its successor chain is `runner-fn-test.mjs` (Runner protocol + `fn:<name>` resource gate); the "three compute tiers" evidence row in `docs/{,en/}capabilities.md` was rewritten accordingly.

## 4 main-repo self-check anchors: verified to exist (not 0-hit)

Main-repo direct reads are **legal** (§2 / §4.3) — these are not gaps and are outside the "引用主仓 ⇒ 打回 + 点名" boundary:

- `tools/action-callback-test.mjs:66` → `join(process.cwd(), "plugins/webapp.ts")`
- `tools/channel-contract-test.mjs:217` → `join(process.cwd(), "plugins/webapp.ts")` (the older text mis-recorded this as `cli/builtin`)
- `tools/webapp-channel-test.mjs:63` → `join(process.cwd(), "plugins/webapp.ts")`
- `tools/output-webapp-test.mjs:61` → `join(process.cwd(), "packages/cli/builtin/webapp.ts")`

= **3 reads from `plugins/` + 1 from `cli/builtin/`**, not "1 file, 2 landing spots × 4".

**No silent skip** (#190's only open question, now closed): none of the four has an `existsSync` fallback — the path goes straight into `plugins.json` and PluginHost resolves it; a missing file = load failure + every assertion depending on it goes red (`output-webapp-test.mjs:73` asserts `web?.send` and `caps.stream`). Counter-proof: pointing `webapp-channel-test.mjs` at `plugins/webapp-MISSING.ts` and running it ⇒ **exit 1** (`ERR_MODULE_NOT_FOUND` + `FAIL: SSE 流建立`) ⇒ "one copy missing ⇒ false green" does not hold, so **#190 closes as option B (no project)** under the §5 three-condition rule: nothing runs outside CI, and the two landing spots cannot drift in content.

`plugins/` holds **2** plugins (`webapp.ts` + `console.ts`); both pairs are byte-identical with `packages/cli/builtin/` (md5 `a23a76c3c886285bc260cffa17494164` / `459e48e7c84491ecd5cbfd123e3f9c8a`), and `stage-builtin.mjs --check` runs as a permanent `ci.yml` step ⇒ content drift between the two landing spots is caught by CI, no path pinning needed.

## Verified 0-hit / deleted list (quote it; re-verify before running anything by name)

| Reference | Status |
|---|---|
| `test:unit` | **never existed** (`package.json` scripts = `daemon` / `cospi` / `docs:dev` / `docs:build` / `docs:preview` / `typecheck` only) |
| `tools/upgrade-test.mjs` | **deleted** (`a0aafcc`); `docs/` hits are **build artifacts only** (`dist/assets/*.js`, `dist/{,en/}upgrade.html`) — **not sources** ⇒ not a "docs ahead of implementation" case, and **must not be cited** |
| `tools/cf-runner-test.mjs` | **deleted** (`1beae4d`, #64 — same batch removed both cfworker copies + `cf/runner/`) ⇒ real successor = `runner-fn-test.mjs`; `docs/{,en/}capabilities.md` once cited it as L2 evidence together with "DESIGN §25" (DESIGN ends at §13 = fake anchor), rewritten 2026-12-22 |
| chain ids `4`/`3`/`5`/`7` + 22 cross-refs | **0 hits = fabricated** (no id registry in main repo; §4.2 registers modules, not ids) |
| `l3:chatui` / `l3:docs-bridge` | **0 hits = fabricated** ⇒ must not be cited |

## Landing-map essentials: chain names / key names / ids

- **Where main chains come from**: `packages/cli/src/marketresolve.ts` **already implemented** = `chainSourcesOf` (three transports: `file:` local / `git:` clone / bare npm) + `mainRepoRoot` (`COSPI_REPO` first, then `COSPI_ROOT`) + `chainGates` (`test:file:<path>` checks file existence, **does not run** it — offline). `tools/marketresolve-test.mjs` = **32 `check()` calls**, registered in `.github/workflows/ci.yml:122` ⇒ "no second resolver" is a hard constraint (AGENTS.md §2); check this file before proposing a new chain name.
- **Chain integrity check** (cited chain names → source back-lookup; 0 hits ⇒ reject + name them): **landed** in `packages/core/src/evolveperm.ts` = `chainNames` / `chainResolvable` / `unresolvedChains` / `whitelistComplete` (pure functions, offline, product-name-free, passes `concept-audit.mjs`). Called from `evolve.ts` hard gate ②, so a fabricated name now fails closed with a **named** error instead of being recorded as `✓` — and `chains: []` default = **fail-closed** (no more `✓` for a missing script).
- **Key names**: the `once_key` unique index matches on the **whole string** (`eq(once_key, key)` + `idx_effects_once`) ⇒ adding a segment to `deliver:<ticketId>:<assignmentId>` = removing #89's guard (`ask-panel-test.mjs:115` counts rows + `output-channel-test.mjs:369/374` assert equality + `evolve-test.mjs:258-259` uses the `deliver:mr:` shape). Multi-artifact/multi-target rides on `report_artifact` (PK `assignment_id, artifact_ref, target`) ⇒ one artifact to N targets = N rows, no collision; **#89's "one row per dispatch" semantics stays untouched** (a key-shape change would delete that guard and silently break the exact-match channel lookup ⇒ rejected).
- **Id registry**: **none** (§4.2 registers modules, not ids) ⇒ use "before citing, verify not-0-hit / not-nonexistent; otherwise stop and ask — do not hard-run".

## Domain quick reference (no counts — derived numbers rot)

| Domain | Status | Evidence |
|---|---|---|
| Engine / Ticket / idempotency key | exists; multi-target now carried by the **association table** (2026-12-22) | `schema.ts` `effects.once_key` unique index (whole-string match) + new `report_artifact` (PK `assignment_id, artifact_ref, target`) + `packages/core/src/artifactlink.ts`; `plugin/index.ts:431` reserves `deliver_report` |
| Self-evolution (evolution flow) | exists | `evolve.ts` four hard gates (①deny-paths ②automated acceptance ③heterogeneous cross-review ④single-ticket-single-change) + `customChecks`/`runChecks` |
| Self-audit (`selfdev.ts`) | exists, not 0-hit | `replayCompare` (4 verdicts + 1.5× veto) / `replayStats` (better rate + misjudge rate) / `candidateDue` / `checkPatchPaths` / `DENY_PATHS` |
| Trigger / event bus | exists | `subscription.ts:236` calls `submit` directly; `router/tools.ts:79` |
| Permissions / scheduling | default-deny (fail-closed) + dangling handle = refuse | `grants.ts` (`deriveGrants`/`missingGrants`/`parsePermissionRequest`/`validateGrant`/`grantFromKv`); `exec/health.ts` reuses `deriveGrants` |
| Memory / knowledge | exists | `core/memory.ts` (4 layers + `memoryKey`/`memorySearch`, `scope:<id>` prefix = 0-hit 0-token on the search face); `context.ts:49-64` `assembleContext` |
| Skill | **Partial** | `context.ts:30-45` `renderSkill` only checks frontmatter presence + non-empty body ⇒ no code basis for the 4 categories; Validator lacks the 0-hit reference check |
| Market / distribution | main-repo side exists; **marketplace repo not local** | all `marketresolve.ts` functions + `marketresolve-test.mjs` (assertions for `file:` local / `git:` clone / loopback HTTP / bare-name 404 fallback) |
| Identity & trust | exists | `principal.ts` + `identity.ts` (`cospi:who{kind,id}` + three hops + `kindIdFromSubject`/`samePrincipal`/`subjectMatches`) |
| Workspace | exists | `workspace.ts:162-167`; `workfile.ts:36-42` (four gates are `file:line` refs, **not chain ids**) |
| Delivery / Artifact | association face **landed** (2026-12-22) | new `report_artifact` table (PK `assignment_id, artifact_ref, target`) + `packages/core/src/artifactlink.ts` (`putArtifactLink`/`listArtifactLinks`/`auditArtifactLinks`/`purgeArtifactLinks`); `tools/artifactlink-test.mjs` 13 assertions; **`once_key` shape and its 4 call sites unchanged** |
| Documentation face (docs = runnable product face) | **exists and correct** | `docs/{,en/}upgrade.md:43/:59` cite `l3-replay.mjs` + `typecheck` + `concept-audit` — consistent with what actually exists |

## §13 four Storage-slice interfaces: who calls / who tests / may it be deleted (#188 landing point 3)

| Interface | Who calls it (production) | Who tests it | May it be deleted |
|---|---|---|---|
| `VersionStore` (`stores.ts` / `localstores.ts`: `DirVersionStore`, `GitObjectProvider`) | **zero production `new`**: `evolve.ts` only takes `VersionStore` as the optional `proposeEvolution` argument, and nothing in daemon assembly passes one ⇒ same class as `SessionStore` | `four-layer-test.mjs:38/69/160` (all three implementations constructed there) | **same two options as `SessionStore`** (wire it or delete it); the §13 `fetch→verify→materialize` *capability* stays regardless of implementation |
| `DeployStore` (`SqliteDeployStore`) | `cli/src/upgrade.ts:760` (activation trail of the upgrade pipeline) + `deploy.ts` `Deployer` | `four-layer-test.mjs` | **no**: only trail carrier of the upgrade main chain (§11 absorbed item) |
| `CursorStore` (`otlp.ts`, default `fileCursorStore`) | `OtlpExporter` constructor argument | `otlp-test.mjs` | no (cursor landing point of the three streams) |
| `SessionStore` (`SqliteSessionStore`) | **zero production callers**: `supervisor.ts` imports pi-private types only; `logsink`/`modelgw`/`router` `.append` are each their own contract | `four-layer-test.mjs:130` (constructs its own instance) | **two options, nothing left dangling**: wire a production writer, or declare the gap and delete ⇒ prerequisites = #187's four-cell layering + #185's "session enters the link as a snapshot" decision |

- **`SessionStore ↔ ArtifactLink` have zero cross-references** (recorded by #185 as "association model built but never instantiated"): `stores.ts` and `artifactlink.ts` do not import each other ⇒ until the writer-owner question is settled, pushing whole sessions into the association face would be a **spinning chain** (no code before that decision).
- **Cross-node transport audit (#188 landing point 2)**: main-repo `sync.ts` carries **fact summaries** (ticket / message / event / ledger / chat row-level summaries + cursor, `sync_record` unique key `(origin_node, entity_type, entity_id, seq)`, insert-only) — **not** version-object transport. No second version-object transport in the main repo, but two faces already coexist (`sync_record` fact summaries + `sync_deploy` deployed state); routing `session_event` through the sync face would bypass #52's idempotent replay ⇒ governed by the new DESIGN §13 "sync-layer fact-face boundary" clause.
- **The 410 reading**: 410 exists **only on the pull-protocol HTTP face** (`heartbeat` lease expiry — DESIGN §5.1, `openapi.ts:775/782`, `exec-live-test.mjs:249`). Session-layer double-write protection is `SqliteSessionStore.assertGeneration` **throwing** (`stores.ts:281`) plus `sessionHot`'s 60 s cooldown (`engine.ts:1239`, defers only, never refuses) ⇒ writing "410 refuses the write" is a misrecord; the two session kinds must not be conflated.
- **`router_message` session key**: PRIMARY KEY `(session_id, seq)` where `session_id` = `(person ?? legacy:<user>):<session>` — **two** segments (`packages/router/src/store.ts:20-35`) ⇒ "three-segment `conversationKey:sessionKey:person`" is a misrecord; the #155/#156/#168 cross-person assertions live in `isolation-test.mjs` (404 same-shape + list filters other people's tickets) and `acl-test.mjs`, both present and run in CI.
