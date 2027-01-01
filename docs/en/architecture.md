# Architecture Overview

> This page mirrors the Chinese [Architecture](/architecture) page and was reconciled with `main` code on 2026-12-17 (grep-verified — not a claim of perpetual sync). Solid edges = data/call path; dashed edges = extension registration or asset feedback. Every component below is implemented and covered by acceptance tests (see [Capabilities](/en/capabilities) for gaps).
> Vocabulary follows the [DESIGN.md concept constitution](/DESIGN): the chain is Event → Trigger → Ticket → Executor → Report (+ ledger); skill / MCP / hook / plugin / channel / workspace are modifiers; extensions attach through four seams only: EventSource / Executor / Tool / Storage.

```mermaid
flowchart TB
  subgraph L1["① Access surface (channels are plugins; events belong to the kernel)"]
    direction LR
    A1["Panel / webapp channel<br/>built-in · SSE bidirectional · /panel"]
    A2["QQ official bot<br/>plugin · at-most-once push"]
    A3["Feishu plugin"]
    A4["Any webhook channel<br/>api.http inbound route"]
    A5["MCP facade<br/>via magpie · Bearer passthrough"]
  end

  CH["Standard channel surface<br/>inbound() / send() / event stream"]

  subgraph L2["② Decision & execution kernel"]
    direction TB
    R["Router (pi resident session)<br/>history folding · submit_task / wiki_search / ask_user"]
    E["Engine (SQLite state machine)<br/>ticket / assignment / effect · slots · crash recovery · GC"]
    W["Worker tiers (cold-start per ticket)<br/>L0 local worktree · L1 qemu VM · L2 vendor-neutral Runner (backends = marketplace plugins)"]
    R -->|submit| E
    E -->|dispatch| W
  end

  subgraph L3["③ Single point for model traffic"]
    GW["ModelGW — OpenAI-compatible gateway<br/>alias→provider · named principals · budget 429 · purpose tag"]
    LD["ledger<br/>user × channel × purpose × class × transport"]
    GW --> LD
  end

  subgraph L4["④ Extension Host v2 (plugins are primitive compositions)"]
    EX["primitives: submit · trigger · cron · channel · http · exec · state · log<br/>explicit permissions · dependency-ordered loading"]
  end

  subgraph L5["⑤ Automation asset layer"]
    AS["Hosted repos → wiki search<br/>agent-git archives · repofs virtual branches"]
  end

  A1 & A2 & A3 & A4 --> CH
  A5 -.-> R
  CH --> R
  R --> GW
  W --> GW
  EX -.-> L1
  EX -.-> L2
  AS -->|wiki_search / inventory| R
```

In more detail: Router folds history (last 12 messages verbatim + deterministic summary at zero model cost), injects the wiki inventory and guards its decision shape with an eval set; Engine enforces slot concurrency (default 4) with BusyError queueing, idempotent effects and terminal GC that keeps artifacts; ModelGW is the single gate for every route (`COSPI_TOKEN`), and any call that bypasses the gateway is a metering blind spot; Extension Host isolates periodic jobs and loads plugins in dependency order.

## Components ↔ code

| Component in the diagram | Where it lives |
| --- | --- |
| Standard channel surface + webapp channel | `packages/channel`, `plugins/webapp.ts` |
| IM channel plugins | shipped via the [marketplace](https://github.com/cospi-agent/marketplace) (`cospi plugin install`) |
| Router (folding / eval / inventory) | `packages/router` |
| Engine state machine / recovery / GC | `packages/core`, `packages/kernel` |
| L0 / L1 / L2 worker tiers | `packages/kernel` (qemu + 9p), vendor runners as marketplace plugins |
| ModelGW + ledger | `packages/modelgw` |
| Extension Host v2 | `packages/plugin` |
| agent-git archive | marketplace plugin (`archive`) |
| repofs virtual branches | `packages/repofs` |
| MCP tool surface (single HTTP face, #151) | daemon `/v1/mcp` (`packages/cli/src/routes.ts`) — acceptance `mcp-smoke-test.mjs`, `mcp-auth-test.mjs` |
| AG-UI envelope crosswalk (agent→human streaming envelope ⊥ A2A ⊥ MCP; #231/#235) | `packages/agui` (AG-UI vocabulary ⊥ internal doc formats + three-face mappers + turn display model + testkit; zero runtime deps, inside the publish topology = `PUBLISH_ORDER`) — acceptance `agui-envelope-test.mjs` |
| Four-layer contract stores (version / deploy / sync / session) | `packages/core/src/stores.ts` (`AssetVersionManifest` / `VersionStore` / `DeployStore` / `SessionStore`), `localstores.ts` (`DirVersionStore` / `GitObjectProvider`), `deploy.ts` (`Deployer`), `host.ts` (`EngineHost` / `AssetGate`) — acceptance `four-layer-test.mjs` |
| Token system (issue / rotate / revoke / admin split) | `packages/cli/src/tokens.ts` (`tk_*` tickets in `principals.json`) — acceptance `token-test.mjs`, `playbook-test.mjs` |
| Panel approval tab + audit-bundle export | `packages/webview/src` (`state.ts` approvals, `index.ts` `/panel/audit` json/jsonl) — acceptance `audit-test.mjs`, `playbook-test.mjs` |
| Panel | `packages/webview` |
| Digital Employee System | `packages/cli/src/employeestore.ts` (export/import), `packages/core/src/assembly.ts` (dependency resolution), `packages/webview/src/panel-export-import.ts` (panel DI), `tools/employee-*-test.mjs` (benches) |

**Auth**: `COSPI_TOKEN` covers everything in the diagram except the health probe and the data-free panel HTML. **Governance**: terminal GC, L1 memory-floor queueing and slot caps.
