# Dev workflow: worktree / dependencies / merge trigger

> Scope: the development flow for `packages/*` and `plugins/*` itself, same rules for agents and humans. The copy for generated projects lives in `packages/cli/templates/AGENTS.md` + `packages/cli/templates/skills/evolve-workflow.md` (that one only covers worker dispatch and the four hard gates).

## ① Layout: worktrees are SIBLINGS of the main checkout, never inside `runtime/` or `/tmp`

- Shape = main checkout + its worktrees share one parent directory (e.g. `~/Projects/cospi` + `~/Projects/cospi.wt/issue-<n>`). Only the SIBLING shape holds: `chainRootsOf` in `packages/core/src/evolve.ts` resolves the acceptance-chain roots as `stateDir` + this worktree + `join(cwd, COSPI_REPO ?? COSPI_ROOT ?? "../cospi")` ⇒ nesting makes that third root point at a **missing directory**, and `chainAllow` defaults to empty ⇒ zero hits are refused (scanning is **not** best-effort).
- `cospi wt <id>` uses `WT="$COSPI_ROOT/runtime/worktrees/$ID"`, which is the **runtime** placement in the main repo; development-flow trees that you create yourself go to a **sibling** path — do not mix the two placements.
- Why not `/tmp`: `classifyIgnored` in `packages/core/src/drift.ts` routes `worktrees`/`tmp` through `ticketStage` (default = nothing terminal ⇒ `deletable:false`: wiping is what gets refused) and `isIgnoredFile` compares with `!p.startsWith("/")` (in-project relative test) ⇒ `/tmp` and `/private/tmp` are **never the same key** on macOS (`realpath(tmpdir())` = `/var/folders/…`) ⇒ a `/tmp` placement does not survive a reboot.

## ② Derivation: one issue = one worktree = one PR; four conditions, all mandatory

1. **Sibling placement** (see ①).
2. **`--detach`**: creating a branch with `-b cospi/<id>` collides (same key) with `repos.json`'s `default_branch` / an existing branch ⇒ `already registered` / `already used by worktree`; `--detach` exists to avoid exactly that.
3. **`origin/<branch>` must be reachable first**: `git worktree add` has **no `--single-branch` option** (that belongs to `git clone`) — copying it yields a plain usage error; on the `git clone` side `--single-branch` fetches only the trunk ref.
4. **`fetch` form**: `git fetch --prune origin <refspec>` **deletes** every remote-tracking ref outside that refspec (observed: `origin/feat/issue-185-190` marked `[deleted]`) ⇒ use `git fetch --prune origin` (no refspec) or list every refspec you need; name the start point `origin/<branch>`, never the local `main` (without `origin/<branch>`, `RepoFs.baseRef` **silently** degrades to the local `main`, pinned at the fork point ⇒ unrelated to the PR target, and `merge-base`/PR diff cannot detect it, so CI may stay green).

- Commands: `git -C <main checkout> fetch --prune origin` → `git -C <main checkout> rev-parse --verify origin/<branch>` → `git -C <main checkout> worktree add --detach <sibling of the main checkout> origin/<branch>`.
- Main checkouts have **no `ref:` keys** (there is no `config/managed.json`) ⇒ `#N` reverse lookup runs only via `git log --grep='#<n>'` (substring, position-independent) and `--grep='\(#\d+\)$'` (end-anchored); both read `%s` (subject only).
- Without a SHA, three of the four `git merge --no-ff` forms `exit 128` (the missing SHA is hardcoded in `SKILL.md`'s `--from` ⇒ without a SHA those three always crash); with a SHA all four are valid (`--to` defaults to `HEAD`).

## ③ Self-contained dependencies

- A fresh tree has **no `node_modules`**: `pnpm-workspace.yaml` declares only `packages: [packages/*]` ⇒ neither the top-level `node_modules` nor `packages/*/node_modules` exists in a fresh clone/worktree ⇒ `pnpm install --frozen-lockfile` is **full** (empty output ≠ passing).
- **No `node_modules` = no dispatch; unresolvable lockfile = no dispatch**: on `ERR_PNPM_OUTDATED_LOCKFILE` stop and reconcile against the main checkout — no automatic `pnpm install`, no `@cospi/*` pins patched into `package.json` (`tools/ci-test-manifest.mjs` reconciles `tools/*-test.mjs` ↔ `ci.yml` only and never looks at `docs/**` ⇒ do not write "register `docs/dev-workflow.md`"; there are zero `packages/*/test.mjs` files, so nothing package-private to register either).
- `plugins/*` changes: `node tools/stage-builtin.mjs && node tools/stage-builtin.mjs --check` must stay green.
- Do **not** add a `**/packages/**` style glob in the main repo: `config/managed.json` does **not** exist, and `DENY_PATHS` in `packages/core/src/selfdev.ts` holds **exact-file** regexes (its comment explicitly allows `plugins/`, `docs`, `tools`, `prompt/skill`), while packages reference each other via `workspace:*` ⇒ such a glob would only create a second coverage surface over `packages/{plugin,magpie-plugin}/src` (unguarded = a known boundary).
- Keep brittle derived counts (`tsc:0.29.2`, `72 chains`, `28 packages`) out of contract text; re-check chain names/counts with `tools/ci-test-manifest.mjs` and `tools/docs-anchor-test.mjs` first. The four kinds of scan chain in §13 (`skills`/`workflows`/MCP/`functions`) and the four execution sides (daemon / cron / im_channels / magpie) are **different things** — never compress them into "4 kinds = 4 chains". `**/docs/**` matches zero paths in the main repo; it only appears in evidence snapshots (`docs/capability-audit.md`, `docs/doc-code-drift.md`), which per §6 are records, not sources.

## ④ Merge trigger → main-checkout update

- Open the PR: `gh pr create --base main --head cospi/issue-<n> --title 'test: …' --body-file .github/PULL_REQUEST_TEMPLATE.md` (`--repo` only when the working directory is not a git repository).
- Merge: `gh pr merge --squash --delete-branch` (default = Squash ⇒ 1:1 with `git revert <sha>` rollback).
- All three ` (#N)` placements (mid-subject / end-subject / after `* ` compression) match `commitMsgRegex` and `--grep` ⇒ placement is not the gate; `^.{0,72}(#\d+)` fails only because it lacks `\b` before `#`. To block mid-placement, inject ` (#N)` in `.githooks` **before `commit-msg`** (this repo has **no** `commit-msg` hook today).
- After the merge, **in the main checkout** (the worktree side is closed by `remove --force` + `prune`): `git -C <main checkout> fetch --prune origin` → `git -C <main checkout> merge --ff-only origin/main` → `git -C <worktree> worktree prune` → `pnpm install --frozen-lockfile` in the main checkout.
- **Both** prunes matter: `fetch --prune` clears stale remote-tracking refs (without it the deleted branch is a **zero hit** = missed lookup); `worktree prune` clears registrations (without it you get `already registered` / `already used by worktree` / `missing` on the next derivation — `already exists` is only one of two shapes; `missing` is the other, and `status --porcelain` gets **no** hits in linked worktrees).
- A linked worktree does **not** advance itself after `gh pr merge --squash --delete-branch`; `git -C <worktree> pull` does nothing under `--detach` ⇒ move HEAD **and** index explicitly to the remote trunk.

## Checks

- `pnpm typecheck` (= `tsc --noEmit -p .`; bare `npx tsc` grabs an **older** TypeScript ⇒ TS5023 false red, and `tsc -p <sub-package>/tsconfig.json` fails with TS5058 because that file does not exist)
- `pnpm --filter @cospi/webview --dir . exec tsc --noEmit` (install first via `pnpm --filter @cospi/webview --dir . --no-frozen-lockfile install`; **without `--dir .`** the command can hit the global `bin/` ⇒ silently checking a different install, and `--filter @cospi/<name> exec` run inside `<name>/` without `--dir .` checks **nothing** — not "refused", but zero)
- `git log --grep='#<n>'` + `git log --perl-regexp --grep='\(#\d+\)$'` (no `ref:` key in the main checkouts ⇒ **manual** cross-checks only)
