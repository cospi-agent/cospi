# Plugin Marketplace & Distribution Face

> This file covers **distribution and reverse lookup** only (what gets installed, from where, how it is verified).
> The runtime API face lives in `docs/en/plugin-dev.md`; the single source of truth for the permission vocabulary is
> `packages/core/src/perms.ts` (this doc points at it — it never re-lists the vocabulary or its size).

## 1. Two faces, not one: reference face ≠ dependency face

The same shape vocabulary (`file:` / package name / `plugins/` prefix) appears on **two different faces**:

| Face | Where | Meaning |
| --- | --- | --- |
| **Reference face** | `module` in `plugins.json`, the `plugins` face of a template | "which landing point holds this plugin" — used for resolvability checks |
| **Dependency face** | `cospi.deps` in `package.json`, `resolverKeys` in `cospi.json` | "which third-party dependencies this package needs" — used to install them |

⛔ Feeding reference-face shapes straight into the dependency-face parser yields a reference that never matches
anything = a fake reference (silent degradation). `file:x.tgz` and `x@1.2.3` are **marketplace entries** on the
reference face and npm dependencies on the dependency face; neither may be "guessed" inside `node_modules`.

## 2. The four reference shapes (one rule set for the `plugins` face and for `module`)

1. `plugins/<name>.ts` — prefixed with `plugins/`, typed suffix.
2. `plugins/<name>` — prefixed with `plugins/`, no suffix ⇒ package form.
3. `file:<path>` — marketplace entry only (⛔ not a dependency).
4. Bare name: `@cospi/<name>` and `<name>` share **one key** ⇒ the `@cospi/` form wins; `<name>@<version>` and
   `<name>` share one key ⇒ strip the version segment first.

Two rules that keep resolution inside the repository:

- ⛔ `x.ts` and `plugins/x.ts` are **equivalent** (both probe the main-repo `plugins/` tree and the state-dir
  `plugins/` tree); ⛔ never probe the bare relative segment at an analysis root's own directory — otherwise a
  path outside the repo such as `<repo>/x.ts` counts as a legal resolution.
- The main-repo direct-read chain and the main-chain direct-read chain stay **two chains** (⛔ never merged into one):
  the three landing points `join(root, ref)`, `join(root, ".cospi", "plugins", …)` and `join(root, "plugins", …)`;
  package forms go through a separate `node_modules` single-instance lookup (⛔ do not reuse the single-instance key
  to rebuild a reference face).

The `!` suffix never participates in addressing (strip it before parsing): `!<sha256 prefix>` = integrity check;
`!private` = main-repo self-verification surface ⇒ **not distributable** (tree scan skips it and names it).

## 3. Priority (who wins on a shared key)

- `@cospi/<name>` and `<name>` share one key ⇒ the **main-repo `plugins/<name>` form** wins over `@cospi/<name>`.
- Same name as a state-dir copy ⇒ **state directory wins** (the in-project copy wins).
- Zero hits on all four shapes ⇒ the caller must name it (⛔ no silent empty list; do not prefix `plugins/` forms with the state root).

## 4. Safety gate for dependency installation (no allowlist)

The `deps` key: empty / absent = zero runtime dependencies = **installable offline**; when written it must be
**pinned exactly** (`name@version`). `*` / `^1.2.3` / `latest` are non-conforming declarations ⇒ refuse
(same root cause as "wildcard ⇒ 502 refuse"), and that is not "a missing dependency declaration".

- Execution surface: injected `spawn` (one implementation shared by CLI and tests); ⛔ no direct `execSync` shell calls.
- Working directory: pass `--dir <path>` explicitly ⇒ avoids "`--cwd` collides with `cwd`, a lockfile already exists, refuse".
- Flags: `--ignore-scripts` on by default + production dependencies only (`--omit=dev` / `--prod`).
- Caps: 200 MiB per package (⛔ no "unpack first, then try"); more than `DEPS_MAX` entries ⇒ refuse and name it.
- Offline: **refuse to install third-party dependencies and name them**, ⛔ not "transient network error, retry".

⚠ `@cospi/plugin` and `@cospi/core` are not dependencies: a plugin **consumes the face** of `@cospi/plugin`, it does not
install it again as a third-party dependency (that yields a second instance = unpredictable behaviour;
⛔ and it is not "one missing provider").

## 5. Test face

- The marketplace `test/` directory holds **per-plugin standalone scripts** (`node:child_process` spawning `cospi`, or `module.register` + `pathToFileURL` pointing `@cospi/plugin` back at the main-repository source via `COSPI_REPO`/`COSPI_ROOT`, defaulting to the sibling `../cospi`) => ⛔ the main repository has neither a `packages/plugin/test/` directory nor a `./test` subpath in `@cospi/plugin` (its `exports` are `.` and `./plugin-paths` only).
- ⛔ exactly one cross-package subpath reference exists in the main repository: `packages/cli/src/marketresolve.ts` importing `@cospi/plugin/plugin-paths`. The marketplace repository imports no main-repo test chain => ⛔ never copy main-repo chain names into it, and do not expect it to resolve `../cospi/...` directly (re-derive any count or file list from the repository before quoting it, per the auditing discipline in `docs/en/dev-workflow.md`).

## 6. Registry entry shape

A `marketplace.json` entry writes `file` in exactly two forms: `plugins/<name>.ts` (flat) and `plugins/<name>/index.ts` (directory), plus `sha256` and `version`; ⛔ no `file:` prefix, ⛔ no `!` tail, and ⛔ no `integrity` / `unpackedSize` key names.
`file` has exactly two mixed forms (`plugins/<name>.ts`, flat - and `plugins/<name>/index.ts`, directory; never write absolute counts like "all N entries are flat" - re-count against the market repo instead), with ⛔ no `file:` prefix, ⛔ no `!` tail and ⛔ no `integrity` / `unpackedSize` key names; `integrity` / `unpackedSize` are **modifiers of `file`** (they do not take part in shape
discrimination); `source` only qualifies `name` (it never introduces a second entity).
⚠ One declaration scattered across several places (source `export const manifest` / file header comment / registry)
drifts on its own — the auditing discipline lives in `docs/en/dev-workflow.md` (verify against the code before quoting).

## 7. Cross-repository shape reconciliation (market <-> template)

- `marketplace.json` (market repository) records **published** artefacts (which package to install); the `plugins` face of `templates.json` (template repository) records **preinstalled** artefacts (which package plus which runtime conditions). => Both record **main-chain entries only**: marketplace registry entries write `file` as `plugins/<name>.ts` (flat form) or `plugins/<name>/index.ts` (directory form) plus the `sha256` / `version` keys; the template registry writes references on the `plugins` / `marketPlugins` / `channelChoices` faces as `{kind, ref, version?}` where `ref` follows the same shape vocabulary (⛔ recognising one shape fewer means a silent install failure).
- ⛔ The template repository has **no `plugins/` directory at all** (only `config/`, `soul.md`, `AGENTS.md`, `.env.example`, `template.json`); the marketplace repository's `plugins/` (44 package directories, 28 with a `.ts`) holds **published artefacts** ⛔, and the main repository's `plugins/` now keeps only `console.ts` and `webapp.ts` (both migrated out) => ⛔ these three `plugins/` faces are never the same thing, identify which one is meant before quoting it.
- ⛔ Do not append a second `!` segment after a template repository `plugins/*` `file:` entry (the shape already carries `@version`, so a second marker is redundant).
- ⛔ A template repository must not reference concrete `@cospi/*` implementations; to reference the main chain write `<name>@<exact version>`. Runtime conditions use `requires_host` (⛔ `requires` is a dependency declaration and cannot supply a resolvable shape word => every runtime shape would miss and the plugin would silently no-op).

Reconciliation entry point on the template side: `/Users/wuyiwei/Projects/templates/check.mjs` (⛔ the template repository is **not** a pnpm monorepo, so `pnpm install --frozen-lockfile` does not apply there).

## 8. Safety gates and the injection face

- Dependency injection has exactly two seams: `packageDeps` in `manifest.ts` (**reads** `optionalDependencies`/`devDependencies` of `package.json`; `*` never counts) and `resolverKeys` + `installDeps` (**installs**: `--dir <stateDir>` -> `--ignore-scripts` -> `--omit=dev`, plus `--cache`/`--prefer-offline`; ⛔ no `--offline` — an offline run is refused by name).
- The declared faces of `template.json` are defined by `TemplateContract` in `packages/cli/src/template.ts` (`plugins` / `marketPlugins` / `channelChoices` / `overlay` / `envVars` / `target` / `piExtensions` / `skillChoices` / `configTemplates`); ⛔ do not invent a second key vocabulary in prose.

## 9. The three boundaries of distribution integrity discipline

The three disciplines coexisting **is deliberate**, not legacy debt waiting to be unified; what was missing is a written boundary for which face uses which rule (⛔ do not "unify" them just because they differ):

| Face | Discipline | Why this one |
| --- | --- | --- |
| Skills (`skillSecurityGates` in `skillstore.ts`) | missing `sha256` = reject = **fail-closed** | A skill is an **instruction document**, it executes no script ⇒ there is no "must install it to run it" trade-off; if the origin cannot be verified, it need not be installed at all |
| Plugin · fresh install (`installPlugin` in `manager.ts`) | missing `sha256` = **warn and pass** | Local files / self-signed plugins are the everyday entry point; a blanket reject just pushes users around the gate |
| Plugin · re-install under an existing name, and automatic upgrade (the `prior` branch of `installPlugin`, the `sha256` mismatch branch of `upgradePlugin`) | **hard reject** | It swaps out a file that is **running** ⇒ if origin integrity cannot be verified, no automatic swap (the old version keeps running) |
| Multi-source fallback (`marketUrl()` / `listMarketplaceAll()` / `findOnMarket()`) | **fallback allowed, but it must leave a trace** | One dead source must not drag the others down; a silent fallback means the user believes they are on their configured source while the bytes came from somewhere else |
| Template asset feed (`findTemplateInFeed()` / `installTemplate()` in `template.ts`) | **refuse fallback to official when custom/intranet source is unreachable; non-official failover must leave a trace** | Template feeds share `state/sources.json` (`AssetFeed` / `MarketplaceSource`) with zero external network calls for intranet feeds; install/update passes all four security gates (sensitive files, inline secrets, path traversal, symlinks) before writing `bundles/templates/<name>` |

- ⛔ Warning text must not hint at "safe to upgrade": fresh-install pass and upgrade reject are **two separate disciplines** — blurring them into one quietly demotes the fail-closed half to a warning.
- Where the fallback trace lands = `InstallResult.warnings` / `UpgradeResult.warnings` (the CLI prints them, the panel plugin face returns them) ⇒ when adding a "silent source", first ask whether this shows up in the output, then ask whether a separate ledger is needed.
- Queryable face for the actually effective source = `listSources()` / `marketUrl()` (configuration) plus `sources[].ok` from `listMarketplaceAll()` (the outcome of one concrete fetch).
