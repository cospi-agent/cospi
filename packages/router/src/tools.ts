import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { resolveRoute, type Engine, type RoutesConfig, type TicketRow } from "@cospi/core";

/** issue#123 派工场景解析上下文(Router 按本回合带入;routes 缺省=不解析,沿用既有 alias 行为)。 */
export interface RouteToolOptions {
  routes?: RoutesConfig;
  aliasClasses?: Record<string, string>;
  /** 缺省落点(gw.json default_alias,缺省 "worker")。 */
  defaultAlias?: string;
  /** 显式 --scene。 */
  scene?: string;
  /** 显式 --model-alias(绕组直选;仍归属解析出的场景)。 */
  modelAlias?: string;
}

export interface ToolAuditEntry {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

/**
 * Structural view of @cospi/plugin's ExecRegistry — remote-compute providers registered
 * by worker-type plugins. Narrow on purpose: router stays free of an ext dependency.
 */
export interface ExecToolLike {
  name: string;
  run(input: { code: string; args?: unknown; timeoutMs?: number }): Promise<{ ok: boolean; output?: string; logs?: string[]; error?: string }>;
}
export interface ExecToolBus {
  list(): { name: string }[];
  get(name?: string): ExecToolLike | undefined;
}

/**
 * Router toolset: the router never executes work itself, it dispatches through the engine.
 * `audit` collects every call (with args + result) for the /v1/chat response and event trail.
 * remote_exec is added only when worker-type plugins have registered exec providers.
 * 返回统一 Record 类型:条件工具的联合返回在 exactOptionalPropertyTypes 下会膨胀出
 * `key?: undefined` 臂,mastra ToolsInput 拒收。
 */
export function createRouterTools(
  engine: Engine,
  user: string,
  channel: string,
  audit: ToolAuditEntry[],
  execs?: ExecToolBus,
  person?: string,
  routeOpts?: RouteToolOptions,
): Record<string, any> {
  const submitTask = createTool({
    id: "submit_task",
    description:
      "Submit a real work task to a background worker. Use for ANY request that asks to DO work (write/modify code, analyze, generate files, research). The worker runs in an isolated directory. Returns the ticket id.",
    inputSchema: z.object({
      text: z.string().describe("Self-contained task brief for the worker; the worker sees nothing else"),
      alias: z.string().optional().describe("Optional model alias override (e.g. scout/cheap); default worker"),
    }),
    execute: async ({ text, alias }) => {
      let chosen = alias;
      if (routeOpts?.routes) {
        // issue#123 派工选模:解析顺序 显式(--model-alias / 工具 alias≠默认)＞ 个人场景(user 名)＞ purpose 场景("worker")＞ default_alias。
        // 显式 alias 绕组直选但仍归属解析出的场景(Q4=A 绕组不绕帽;帽执法归 #124);调用照走 ModelGW 出口记账。
        const def = routeOpts.defaultAlias ?? "worker";
        const explicitAlias = routeOpts.modelAlias ?? (alias && alias !== def ? alias : undefined);
        const sel = resolveRoute({
          cfg: routeOpts.routes,
          user,
          purpose: "worker",
          defaultAlias: def,
          ...(routeOpts.scene ? { explicitScene: routeOpts.scene } : {}),
          ...(explicitAlias ? { explicitAlias } : {}),
          ...(routeOpts.aliasClasses ? { classes: routeOpts.aliasClasses } : {}),
        });
        chosen = sel.alias;
        engine.emit("route.selected", `scene:${sel.scene}`, { scene: sel.scene, chain: sel.chain, hop: sel.hop, user: sel.user });
      }
      const r = engine.submit({ text, user, channel, alias: chosen, person });
      const result = { ticket_id: r.ticketId, assignment_id: r.assignmentId, status: "queued" };
      audit.push({ tool: "submit_task", args: { text, alias: chosen }, result });
      return result;
    },
  });

  // 主体可见性(§33.5/§33.6 对等隔离):本人票(person 命中)或显式 public;其余与不存在同形脱敏。
  const ticketVisible = (t: Pick<TicketRow, "person" | "visibility"> | undefined): boolean =>
    !!t && (t.visibility === "public" || (!!person && t.person === person));

  const taskStatus = createTool({
    id: "task_status",
    description:
      "Check task status (only your own tasks and public ones are visible). With ticket_id: full detail (stage timeline, assignments, token usage, report). Without: the latest tasks.",
    inputSchema: z.object({
      ticket_id: z.string().optional().describe("Ticket id like tkt_xxx"),
    }),
    execute: async ({ ticket_id }) => {
      let result: unknown;
      if (ticket_id) {
        const s = engine.ticketShow(ticket_id);
        // 不可见与不存在同形(面板 404 语义):不泄露票的存在性。
        result = s.ticket && ticketVisible(s.ticket)
          ? {
              ticket: {
                id: s.ticket.id,
                stage: s.ticket.stage,
                title: s.ticket.title,
                user: s.ticket.user,
                channel: s.ticket.channel,
                model_alias: s.ticket.model_alias,
              },
              timeline: s.timeline.map((t) => ({ stage: t.stage, ts: t.ts, note: t.note })),
              assignments: s.assignments.map((a) => ({
                id: a.id,
                status: a.status,
                tokens_in: a.tokens_in,
                tokens_out: a.tokens_out,
                error: a.error,
              })),
              usage: s.usage,
              report: s.ticket.report ?? null,
            }
          : { error: `no ticket ${ticket_id}` };
      } else {
        // 本人票走 forUser 下推(低危#10:防被他人票挤出 LIMIT),public 票另兜底;谓词同详情。
        const seen = new Map<string, TicketRow>();
        for (const t of [...(person ? engine.listTickets(undefined, person) : []), ...engine.listTickets()]) {
          if (ticketVisible(t)) seen.set(t.id, t);
        }
        result = {
          tickets: [...seen.values()]
            .sort((a, b) => b.created_ts.localeCompare(a.created_ts))
            .slice(0, 10)
            .map((t) => ({ id: t.id, stage: t.stage, title: t.title, user: t.user, channel: t.channel })),
        };
      }
      audit.push({ tool: "task_status", args: { ticket_id }, result });
      return result;
    },
  });

  const wikiSearch = createTool({
    id: "wiki_search",
    description:
      "Search the knowledge index (project wikis + external sources like feishu/notion, all fused in one index). Use for ANY question about hosted projects or synced docs: what a repo does, module responsibilities, architecture, '哪个项目做过 X' / '文档里怎么说'. Answers come free — do NOT submit_task for questions this tool can answer.",
    inputSchema: z.object({
      query: z.string().describe("Keywords (Chinese or English); multi-word = AND"),
      repo: z.string().optional().describe("Optional repo/source name filter"),
      source: z.string().optional().describe("Filter by source label (e.g. 'feishu', 'workspace'); omit for fused results"),
    }),
    execute: async ({ query, repo, source }) => {
      // 检索期隔离(§33.5):principal 的 person 进谓词,未认人主体只见 public;source 过滤不按源分裂工具面(§45)。
      const result = { hits: engine.wiki.search(query, { repo, limit: 8, person, source }) };
      audit.push({ tool: "wiki_search", args: { query, repo, source }, result });
      return result;
    },
  });

  // M18 窄接口(§46):公司审批单 create_approval——模板/字段枚举/必填校验全在宿主,模型只递参。
  const createApproval = createTool({
    id: "create_approval",
    description:
      "Create an approval request in the company approval system (narrow interface). template_id and field enums come from the host registry; unknown fields/values are rejected host-side. Use for reversible/irreversible actions that need a sign-off.",
    inputSchema: z.object({
      template_id: z.string().describe("Approval template id from the host registry"),
      fields: z.record(z.string(), z.string()).describe("Field values; keys and values validated against the template"),
    }),
    execute: async ({ template_id, fields }) => {
      const result = engine.approvalCreate(template_id, fields, { user, channel, person });
      audit.push({ tool: "create_approval", args: { template_id, fields }, result });
      return result;
    },
  });

  // 显式两分支:合并成一条会让 remote_exec 带上 undefined 键,mastra ToolsInput 不接受
  if (execs && execs.list().length > 0) {
    return { submit_task: submitTask, task_status: taskStatus, wiki_search: wikiSearch, create_approval: createApproval, remote_exec: buildRemoteExec(execs, audit) };
  }
  return { submit_task: submitTask, task_status: taskStatus, wiki_search: wikiSearch, create_approval: createApproval };
}

function buildRemoteExec(execs: ExecToolBus, audit: ToolAuditEntry[]) {
  const names = execs.list().map((x) => x.name);
  return createTool({
    id: "remote_exec",
    description: `Run a self-contained JS snippet on a remote code-mode sandbox instead of spawning a worker. Use for cheap computation (math, data transforms, format conversion, quick scripted checks) — costs no worker. The code is an async function body; the JSON value in \`args\` is available inside it; return the result.`,
    inputSchema: z.object({
      code: z.string().describe("JS function body; may reference \`args\`; must return the result"),
      args: z.unknown().optional().describe("JSON value passed to the snippet as \`args\`"),
      provider: z.string().optional().describe(`sandbox provider; default "${names[0]}"`),
    }),
    execute: async ({ code, args, provider }) => {
      let result: unknown;
      const p = execs.get(provider);
      if (!p) {
        result = { error: `no exec provider "${provider ?? "(default)"}"; available: ${execs.list().map((x) => x.name).join(", ") || "none"}` };
      } else {
        const r = await p.run({ code, args, timeoutMs: 60_000 });
        result = r.ok ? { output: r.output, logs: r.logs ?? [] } : { error: r.error, logs: r.logs ?? [] };
      }
      audit.push({ tool: "remote_exec", args: { provider, code }, result });
      return result;
    },
  });
}
