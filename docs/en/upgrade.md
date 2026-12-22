# Upgrading & Migration

cospi keeps **all state in one directory** (the state dir): migration = move the directory, update = swap code and restart, schema changes = applied automatically on boot. This page is the complete manual, including the one-command upgrade path for published installs.

## 1. Anatomy of the state directory (the single unit of data)

Default `.cospi/` (relative to the repo root); set `COSPI_HOME=/path/to/state` to relocate it.

```
state/
├── cospi.db          # sqlite: tickets / ledger / events / wiki index / effects / identity
├── gw.json           # model gateway config (endpoints / keys / port / tier)
├── principals.json   # token → user / budgets (optional)
├── plugins.json      # plugin load manifest
├── plugins/          # user plugins (local / marketplace installs)
├── magpie.json       # magpie agent managed override (~/.cospi/magpie.json; optional, absent on disconnect)
├── skills/           # skill files
├── workers/<ticket>/ # per-ticket work dir + session JSONL (auto-recycled)
└── runtime/          # sessions / logs / cache / wiki + upgrade-backups/
```

`cospi.db` + config + `skills/`, `wiki/`, `plugins/` travel together; `workers/` is a by-product and never enters backups (session transcripts may carry secrets).

## 2. Backup / restore / moving machines

```bash
cospi backup                # → cospi-backup-<date>.tar.gz (daemon must be stopped)
cospi restore <file>        # restore into a state dir (--force if it already has data)
cospi doctor                # self-check
```

## 3. Upgrading a published install: `cospi upgrade`

For projects created with `npx @cospi/cli create` (npm / pnpm / yarn / bun):

```bash
npx @cospi/cli@latest upgrade           # latest, all @cospi/* packages lockstep-aligned
npx @cospi/cli@latest upgrade 0.5.0     # a specific version; an older version = safe downgrade
npx @cospi/cli@latest upgrade --dry-run  # print the plan only (package diff / managed files), zero writes
cospi upgrade status                    # read-only: installed versions / lockstep / managed-file drift / migrations
```

The pipeline runs six steps (all covered by the offline main-repo self-verify chains: `tools/marketresolve-test.mjs` chain-resolve/4 gates/face-diff anti-cases, `tools/plugin-module-test.mjs` module forms, `tools/plugin-upgrade-test.mjs` plugin upgrade. Note: `tools/upgrade-test.mjs` was deleted in `a0aafcc` = does not exist; the remaining `docs/` hits sit in `dist/` build output ⇒ old references are void):

1. **Preflight** — detect the package manager (lockfile wins), collect every `@cospi/*` dependency, verify the target version exists and is lockstep-consistent on the registry; refuses to run inside the cospi source repo (use `git pull && pnpm install` there).
2. **Plan preview** — prints `old → new` per package, which managed files will be refreshed, which are kept because you edited them, and marketplace plugin/skill hints. `--dry-run` stops here.
3. **Stop & snapshot** — stops the daemon first (Windows file locks), then writes `runtime/upgrade-backups/pre-<old>-<timestamp>.tar.gz`.
4. **Lockstep install** — rewrites **every** `@cospi/*` dependency to an exact version plus `overrides` pins (§3.1) in one pass, then installs once; on failure `package.json` and the lockfile are restored byte-for-byte.
5. **Managed-file replay** — the **newly installed CLI** replays its builtin files (`plugins/webapp.ts`, `plugins/console.ts`, `AGENTS.md`, `skills/*`, `config/mcp.json`): a file is only overwritten when its sha256 matches the `config/managed.json` baseline; anything you edited is kept and listed in the report. Registered `migrations/` hooks run in order, idempotently.
6. **Smoke test & auto-rollback** — starts the new daemon and runs zero-model probes (`/admin/health` reports the target version, `cospi doctor` clean, `@cospi/*` four-way version consistency). Any failure → automatic rollback (stop new, restore `package.json`/lockfile/managed files, reinstall the old version, re-probe), printing `rolled back to <old>` while **still exiting non-zero** (a clean rollback never hides a failed upgrade).

Flags: `--yes` (non-interactive), `--no-restart`, `--no-backup`, `--skip-plugins`, `--json` (machine-readable report).

### 3.1 Dependency pinning discipline

- `create` and `upgrade` write **exact versions** (no `^`/`~`) for `@cospi/*` and toolchain deps, pin transitive `@cospi/*` packages through `overrides` (`resolutions` for yarn), and set `save-exact=true` in `.npmrc`.
- **Commit the lockfile and never delete it**: `package.json` / `overrides` / lockfile / `node_modules/<pkg>/package.json` must agree. `cospi doctor` and `cospi upgrade status` verify this and fail loudly on single-package drift or a modified/missing lockfile — nothing is silently re-resolved.
- Installing one package by hand is blocked by the pins anyway: use `cospi upgrade`; third-party bumps go through an explicit PR that updates `package.json` and regenerates the lockfile.

## 4. Schema migration guarantees

- Migrations run automatically on boot, are additive only (`ALTER TABLE ADD COLUMN` / `CREATE TABLE IF NOT EXISTS`), and idempotent. You never write SQL.
- Upgrades never drop columns or change semantics; older code keeps reading newer databases.

## 5. Rollback

First choice — a downgrade is the same pipeline:

```bash
npx @cospi/cli@latest upgrade <old-version>
```

Manual fallback: `cospi stop` → swap back the old code → leave the state dir untouched (migrations are additive) → `cospi restore <pre-upgrade backup>` if you suspect data issues. Upgrade snapshots live in `runtime/upgrade-backups/`.

If a smoke test fails after irreversible migrations were applied, the command will not auto-roll-back; it prints `cospi restore <snapshot> --force` instead.

## 6. Troubleshooting

| Symptom | Action |
| --- | --- |
| `upgrade` reports a failed smoke test and rolled back | Expected protection; the report's `probes` name the failing check (version / deps / doctor / health). Retry with `--no-restart` or pin the old version |
| `doctor` reports lockstep mismatch / lockfile mismatch | A single package drifted or the lockfile was hand-edited (§3.1): run `cospi upgrade`; if the lockfile is missing, run `<pm> install` and commit it |
| Restore leaves tickets empty | Wrong `COSPI_HOME`; check the root printed by `doctor` |
