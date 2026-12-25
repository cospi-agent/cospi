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

- `test/*.mjs` in the marketplace repository are **standalone `node:child_process` scripts** (they spawn a real `cospi` process), ⛔ not the in-process `tools/*-test.mjs` skeleton of the main repository and not a subpath such as `@cospi/plugin/test` (this package exports only `.` and `./plugin-paths`).
- Only two chains import `@cospi/plugin/plugin-paths` (`marketplace-validate.mjs` / `template-validate.mjs`); the rest go through child processes ⇒ ⛔ never copy main-repo test chain names into the marketplace repository, and do not expect it to read `../cospi/...` directly.

## 6. Registry entry shape

A `marketplace.json` entry carries `{name, file, sha256, version, permissions, requires_host, min_core_version, category, verified}`;
`file` has exactly two forms (`plugins/<name>.ts`, flat - used by all 45 entries - and `plugins/<name>/index.ts`, directory), with ⛔ no `file:` prefix, ⛔ no `!` tail and ⛔ no `integrity` / `unpackedSize` key names; `integrity` / `unpackedSize` are **modifiers of `file`** (they do not take part in shape
discrimination); `source` only qualifies `name` (it never introduces a second entity).
⚠ One declaration scattered across several places (source `export const manifest` / file header comment / registry)
drifts on its own — the auditing discipline lives in `docs/en/dev-workflow.md` (verify against the code before quoting).

## 7. Cross-repository shape reconciliation (market <-> template)

- `marketplace.json` (market repository) records **published** artefacts (which package to install); the `plugins` face of `templates.json` (template repository) records **preinstalled** artefacts (which package plus which runtime conditions). => Both record **main-chain entries only**: the 45 marketplace registry entries write `file` as `plugins/<name>.ts` (flat form) or `plugins/<name>/index.ts` (directory form) plus the `sha256` / `version` keys; the template registry writes references on the `plugins` / `marketPlugins` / `channelChoices` faces as `{kind, ref, version?}` where `ref` follows the same shape vocabulary (⛔ recognising one shape fewer means a silent install failure).
- ⛔ The template repository has **no `plugins/` directory at all** (only `config/`, `soul.md`, `AGENTS.md`, `.env.example`, `template.json`); the marketplace repository's `plugins/` (44 files / 45 registry entries) holds **published artefacts**, ⛔ not the main repository's `plugins/` (where only `console.ts` and `webapp.ts` remain).
- ⛔ Do not append a second `!` segment after a template repository `plugins/*` `file:` entry (the shape already carries `@version`, so a second marker is redundant).
- ⛔ A template repository must not reference concrete `@cospi/*` implementations; to reference the main chain write `<name>@<exact version>`. Runtime conditions use `requires_host` (⛔ `requires` is a dependency declaration and cannot supply a resolvable shape word => every runtime shape would miss and the plugin would silently no-op).

Reconciliation entry point on the template side: `/Users/wuyiwei/Projects/templates/check.mjs` (⛔ the template repository is **not** a pnpm monorepo, so `pnpm install --frozen-lockfile` does not apply there).

## 7. Safety gates and the injection face

- Dependency injection has exactly two seams: `packageDeps` in `manifest.ts` (**reads** `optionalDependencies`/`devDependencies` of `package.json`; `*` never counts) and `resolverKeys` + `installDeps` (**installs**: `--dir <stateDir>` -> `--ignore-scripts` -> `--omit=dev`, plus `--cache`/`--prefer-offline`; ⛔ no `--offline` — an offline run is refused by name).
- The declared faces of `template.json` are defined by `TemplateContract` in `packages/cli/src/template.ts` (`plugins` / `marketPlugins` / `channelChoices` / `overlay` / `envVars` / `target` / `piExtensions` / `skillChoices` / `configTemplates`); ⛔ do not invent a second key vocabulary in prose.

## 8. Cross-repository shape reconciliation (market <-> template)
