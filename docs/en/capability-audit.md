# Capability audit (12 domains · code/test-evidence edition, 2026-12-22)

**Standard**: a domain is "implemented" only with **code or test** evidence. README / DESIGN / marketplace shelf text does **not** count.

**Evidence taken at**: HEAD `bae4c5f`.

## Repo-wide scan baseline (green runs, i.e. a valid starting point)

| Check | Result |
|---|---|
| `pnpm typecheck` (`tsc --noEmit -p .`) | clean |
| `node tools/concept-audit.mjs` | clean (44 files scanned) |
| `tools/*-test.mjs` | **117 files, 117 exit 0 / 0 red** (plus 12 non-test `tools/*.mjs` helpers = `build-packages`, `bump-version`, `concept-audit`, `l3-replay`, `market-live`, `marketresolve`, `plugin-e2e`, `plugin-module`, `plugin-static`, `skill-category`, `template` — not separate chains) |

**Chain-name shape trap**: the shape is `<feature>-test.mjs`, yet `tools/l3-replay.mjs` **exists** (exit 0, 5 offline cases) while `tools/l3-replay-test.mjs` was **deleted** (`dc53183`) ⇒ running the latter by name always fails. `grep -rl upgrade-test.mjs` **falsely hits** `plugin-upgrade-test.mjs` (substring trap) ⇒ concluding "CI chain broken" from that hit is a misdiagnosis.

## 4 main-repo self-check anchors: verified to exist (not 0-hit)

Main-repo direct reads are **legal** (§2 / §4.3) — these are not gaps and are outside the "引用主仓 ⇒ 打回 + 点名" boundary:

- `tools/action-callback-test.mjs:66` → `join(ROOT, "plugins/webapp.ts")`
- `tools/channel-contract-test.mjs:217` → `join(ROOT, "packages/cli/builtin/webapp.ts")`
- `tools/webapp-channel-test.mjs:63` → `join(ROOT, "plugins/webapp.ts")`
- `tools/output-webapp-test.mjs:56-61` → **both** paths (with an `existsSync` ternary fallback)

`plugins/` contains **2** webapp.ts files (`webapp.ts` + `console.ts`); `plugins/webapp.ts` and `packages/cli/builtin/webapp.ts` share **md5 `a23a76c3c886285bc260cffa17494164`** (byte-identical) ⇒ the "4 copies" claim is really **2 files, 2 shapes**, not 4 independently editable lists.

## Verified 0-hit / deleted list (quote it; re-verify before running anything by name)

| Reference | Status |
|---|---|
| `test:unit` | **never existed** (`package.json` scripts = `daemon` / `cospi` / `docs:dev` / `docs:build` / `docs:preview` / `typecheck` only) |
| `tools/upgrade-test.mjs` | **deleted** (`a0aafcc`); `docs/` hits are **build artifacts only** (`dist/assets/*.js`, `dist/{,en/}upgrade.html`) — **not sources** ⇒ not a "docs ahead of implementation" case, and **must not be cited** |
| chain ids `4`/`3`/`5`/`7` + 22 cross-refs | **0 hits = fabricated** (no id registry in main repo; §4.2 registers modules, not ids) |
| `l3:chatui` / `l3:docs-bridge` | **0 hits = fabricated** ⇒ must not be cited |

## Landing-map essentials: chain names / key names / ids

- **Where main chains come from**: `packages/cli/src/marketresolve.ts` **already implemented** = `chainSourcesOf` (three transports: `file:` local / `git:` clone / bare npm) + `mainRepoRoot` (`COSPI_REPO` first, then `COSPI_ROOT`) + `chainGates` (`test:file:<path>` checks file existence, **does not run** it — offline). `tools/marketresolve-test.mjs` = **32 `check()` calls**, registered in `.github/workflows/ci.yml:122` ⇒ "no second resolver" is a hard constraint (AGENTS.md §2); check this file before proposing a new chain name.
- **Chain integrity check** (cited chain names → source back-lookup; 0 hits ⇒ reject + name them): **landed** in `packages/core/src/evolveperm.ts` = `chainNames` / `chainResolvable` / `unresolvedChains` / `whitelistComplete` (pure functions, offline, product-name-free, passes `concept-audit.mjs`). Called from `evolve.ts` hard gate ②, so a fabricated name now fails closed with a **named** error instead of being recorded as `✓` — and `chains: []` default = **fail-closed** (no more `✓` for a missing script).
- **Key names**: the `once_key` unique index matches on the **whole string** (`eq(once_key, key)` + `idx_effects_once`) ⇒ adding a segment to `deliver:<ticketId>:<assignmentId>` = removing #89's guard (`ask-panel-test.mjs:115` counts rows + `output-channel-test.mjs:369/374` assert equality + `evolve-test.mjs:258-259` uses the `deliver:mr:` shape). Multi-artifact/multi-target rides on `report_artifact` (PK `assignment_id, artifact_ref, target`) ⇒ one artifact to N targets = N rows, no collision; **#89's "one row per dispatch" semantics stays untouched** (a key-shape change would delete that guard and silently break the exact-match channel lookup ⇒ rejected).
- **Id registry**: **none** (§4.2 registers modules, not ids) ⇒ use "before citing, verify not-0-hit / not-nonexistent; otherwise stop and ask — do not hard-run".

## 12-domain quick reference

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
