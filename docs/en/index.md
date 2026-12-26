---
layout: home

hero:
  name: cospi
  text: Git-first Super-Agent foundation for individuals and teams
  tagline: pi workers, an in-house ModelGW, and a single-writer Engine for metering, credential protection, permissions, and extensibility.
  image:
    src: /logo.svg
    alt: cospi minimal line cat forming pi
  actions:
    - theme: brand
      text: Quick Start
      link: /en/quickstart
    - theme: alt
      text: Architecture
      link: /en/architecture
    - theme: alt
      text: Plugin Marketplace
      link: https://github.com/cospi-agent/marketplace

features:
  - title: Git and Local Files as Truth
    details: Version skills, workflows, grants, and plugins in your own repository with grant auditing and backup/restore.
  - title: Credential Protection and Redaction
    details: Exclude sensitive files from Git, MRs, and backups; redact outputs, failures, patches, archives, and plugin delivery.
  - title: Two Extension Layers
    details: Permission-gated daemon plugins and per-ticket pi runtime extensions with read-only narrowing and required preflight.
  - title: MCP via magpie
    details: Expose cospi's registered tools to an MCP client through the single stateless HTTP face `POST /v1/mcp` (ticket-scoped `tools/list`); the optional magpie plugin adds cospi to magpie's Agents page and loads the cospi panel as a page.
  - title: Metering and Governance
    details: ModelGW usage ledger, named principals, OIDC, daily budgets, destructive-action approvals, and OTLP telemetry.
  - title: Tiered Execution
    details: Local worktrees, hardware-isolated VMs, vendor-neutral L2 runners, and external/human executors behind thin channels.
  - title: Multi-Device and Hub-Node
    details: Git for declarations, per-node JSONL for facts, and async collaboration plugins; never synchronize SQLite files.
---

## Create a workspace from npm

```bash
npx @cospi/cli@latest create my-agent --pm npm --no-install
cd my-agent
npm install
```

Configure `gw.json` and controlled credentials following the [quick start](./quickstart), then run inside the new workspace root:

```bash
npx @cospi/cli service start
npx @cospi/cli doctor
```

Requires Node.js ≥ 23.6, npm, and Git. Published packages run compiled JavaScript; neither a source checkout nor a global CLI install is required. The npm package name is `@cospi/cli`, not `cospi`. Install the scaffold's devDependencies too. The panel is at `http://127.0.0.1:3470/panel`.

## Core architecture at a glance

| Layer | Responsibility | Reference |
| --- | --- | --- |
| Channel bus | Thin adapters for signature checks, identity translation, and delivery | [Plugin guide (ZH)](/plugin-dev) · [Marketplace and distribution face (ZH)](/plugin-market) |
| Router | Conversation, history folding, inventory injection, and dispatch | [Architecture](./architecture) |
| Engine | Single writer, tickets, durable effects, triggers, and resource grants | [Design (ZH)](/DESIGN) |
| Executors | L0 worktree, L1 VM, vendor-neutral L2 Runner, external/human execution | [CLI (ZH)](/cli) |
| ModelGW | Routing, auth, budgets, usage ledger, OTLP, and panel | [Configuration (ZH)](/config) |
| Plugins and pi extensions | Marketplace distribution, daemon capabilities, and per-ticket worker extensions | [Marketplace](https://github.com/cospi-agent/marketplace) |
| magpie plugin | Manage cospi from magpie's Agents page (`~/.cospi/magpie.json` global override) and load the cospi panel as a page | [magpie guide](./magpie) |

## Explore

[Quick start](./quickstart) · [Architecture](./architecture) · [Comparison](./comparison) · [magpie plugin](./magpie) · [Capabilities & Gaps](./capabilities) · [Generated Facts (ZH)](/capabilities.generated)

[Integration (ZH)](/integration) · [Plugin development (ZH)](/plugin-dev) · [Hooks (ZH)](/hooks) · [Multi-node (ZH)](/multi-node) · [Backup and upgrade (ZH)](/upgrade)
