# How cospi compares

OpenClaw, Hermes Agent and cospi are all self-hosted agents, but they differ less in feature lists than in **who the agent works for, who signs off, and how you trace what happened afterwards**. The chart below compares eleven dimensions across cospi, OpenClaw, Hermes Agent, coding agents and workflow platforms:

![cospi vs OpenClaw / Hermes Agent](/comparison/cospi-vs-openclaw-hermes.svg)

The Chinese version with the full analysis is [与同类产品对比](/comparison).

## Positioning in one line

- **OpenClaw / Hermes Agent**: personal, self-hosted all-in-one assistants, optimised for a single user; OpenClaw leans toward breadth of connections (chat-app entry points + operating the computer), Hermes toward depth of learning (auto-extracting reusable skills from completed work).
- **Coding agents**: long-running coding agents inside a repository; they only own engineering delivery.
- **Workflow platforms**: visual workflows with deterministic execution and no autonomous decisions.
- **cospi**: a governed agent system — Router front desk + tickets + approvals turn "who may let an agent do what" into system rules, so a team can trust it and trace responsibility when something goes wrong.

## Side-by-side

| Dimension | cospi | OpenClaw | Hermes Agent | Coding agents | Workflow platforms |
| --- | --- | --- | --- | --- | --- |
| Positioning | Enterprise-grade, governed: Router + tickets + approvals | Local-first autonomous personal assistant | Grows with you, MIT | Long-running repo-level coding agent | Visual workflows, deterministic |
| Who uses it | Teams / orgs; humans mostly approve and manage | A single user | A single user, same agent across devices | Developers | Business builders |
| Runtime | Daemon + plugin host + ticket workers + local CLI | gateway–node–agent with heartbeat wake-ups | One agent across desktop / CLI / IDE / chat | In-process CLI / IDE | Server-side workflow engine |
| Entry points | IM channel plugins, panel, local ACP, MCP (via magpie) | WhatsApp / Telegram / Slack / Signal | Desktop app, CLI, IDE, 20+ messaging platforms | Terminal, editor | Web editor + webhook |
| State & source of truth | **Git + local files as the single source of truth**, reproducible and versioned | Local Markdown files | Local SQLite + full-text search | Repo + session context | Platform database |
| Memory & skills | Skill store (sha256 verified) + fn-distill produces drafts only, human approval required | Community skill ecosystem, install and go | Learning loop: extracts skills from completed work | Rule files / prompts | Hand-built flows |
| Permissions & approvals | Fail-closed `permissions` whitelist ("declare = use"), permission gates, approval flow | Rely on the user; community tracks security risks | Command approval, platform auth, optional isolation | Per-tool confirmation | Node-level credentials |
| Audit & metering | **`usage_ledger`, `domain_events`, budget hard caps, credential redaction** | No unified ledger | Searchable sessions, no org-level ledger | Session logs | Run logs |
| Multi-node | **agent-mesh envelopes, tag routing, L2 runners across machines** | Mostly single machine | Many deployment targets, still one instance | Single machine | Centralised server |
| Code execution | Vendor-neutral L2 Runner: ephemeral sandbox + pinned functions (local / OpenCompute / Cloudflare), gated before execution | shell, browser, files, operates the machine | Browser, commands, files, isolated sub-agents | Local command execution | Each node brings its own |
| Ecosystem | Plugin marketplace + skill store, small and just starting (cospi not yet public) | MIT, community skills & plugins, fast-growing | MIT, hundreds of contributors, 200+ models | Official toolchain | Mature node library |

## How to read it

They win at "great for one person"; cospi is built for "a team can trust it and trace responsibility". So when talking about cospi, skip the personal-assistant narrative — lead with governed, approvable, auditable, multi-node.

> Note: cospi facts come from this repository; OpenClaw / Hermes Agent facts come from public sources (as of 2026-12) and the dimensions are qualitative summaries, not feature commitments.
