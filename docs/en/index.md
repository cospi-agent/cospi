---
layout: home

hero:
  name: cospi
  text: Git-first Super-Agent foundation for individuals & teams
  tagline: Built on the pi worker runtime, in-house ModelGW, and a single-writer Engine — token-frugal, credential-safe, permission-gated, and versioned in Git.
  actions:
    - theme: brand
      text: Quick Start (5 min)
      link: /en/quickstart
    - theme: alt
      text: Architecture (ZH)
      link: /architecture
    - theme: alt
      text: Plugin Marketplace
      link: https://github.com/cospi-agent/marketplace

features:
  - title: Git & Local Files as Truth
    details: Skills, workflows, grants, and plugin configs live in your own Git repo. `cospi create` scaffolds a standard workspace with pre-commit grant auditing and single-archive backup/restore.
  - title: Usable Credentials, Zero Leakage
    details: .env, MCP servers, and skills run normally while sensitive files are blocked from Git, MRs, and backups. Outputs, failure branches, drift patches, archives, and plugins (api.redact) are redacted end-to-end.
  - title: Two Clean Extension Layers
    details: Daemon plugins run in PluginHost behind fail-closed permission whitelists; worker-side pi runtime extensions are authorized per ticket (`pi_ext:<name>`) with `readOnlySafe` narrowing and `required` preflight.
  - title: MCP via magpie (recommended)
    details: The stdio facade exposes four narrow tools (submit_task / task_status / wiki_search / usage_query). Wire it up through magpie's Library→MCP; cospi never runs its own MCP store.
  - title: Built-in Metering & Governance
    details: Every LLM call flows through ModelGW with a 5D usage ledger, named principals, OAuth2/OIDC, daily hard/soft budgets, 4-tier destructive approvals, and OTLP telemetry export.
  - title: Tiered Executors & Thin Channels
    details: L0 local worktree, L1 quicksand hardware VM, L2 Cloudflare Dynamic Worker, and pull-based external/human executors. Channel plugins only verify signatures, translate identities, and deliver outputs.
  - title: Multi-Device & Hub-Node Ready
    details: Never sync SQLite files — Git handles declarations, per-node append-only JSONL handles facts, and NAT-friendly async envelopes power hub-node collaboration via marketplace plugins.
---

## Bootstrap in 3 Commands

```bash
npx @cospi/cli create my-agent && cd my-agent
pnpm install
cospi service start && cospi doctor
```

> Requires **Node.js ≥ 23.6** (native `node:sqlite`, zero build step). Open the control panel at `http://127.0.0.1:3470/panel`.

---

## Core Architecture at a Glance

| Layer | Responsibility | Reference |
| --- | --- | --- |
| **Channel Bus** | Thin adapters (`webapp`, `feishu`, `qqbot`, `console`, marketplace channels) doing signature checks, stateless identity translation, and delivery | [Plugin Guide (ZH)](/plugin-dev) |
| **Front-Desk Router** | Mastra Agent + Vercel AI SDK via ModelGW (`purpose=router`), deterministic history folding, dispatch-only tools | [Architecture (ZH)](/architecture) |
| **Engine** | SQLite + Drizzle single-writer state machine, durable `effects`, 2-stage trigger filter, `ResourceResolver` permission gate | [Design Constitution (ZH)](/DESIGN) |
| **Supervisor & Executors** | L0 local worktree, L1 [quicksand](https://github.com/microsoft/quicksand) VM (9p mount), L2 Cloudflare Dynamic Worker, External / Human pull executors | [CLI Reference (ZH)](/cli) |
| **ModelGW & Observability** | Multi-provider OpenAI-compatible gateway, principals/OIDC, daily budgets (429), 5D ledger, OTLP export, `/panel` SSE UI | [Config Guide (ZH)](/config) |
| **Plugin & pi Extension Host** | Fail-closed `PluginHost`, multi-source marketplace (`sha256`), plugin-declared pi extensions with per-ticket `use` gates | [Marketplace](https://github.com/cospi-agent/marketplace) |
