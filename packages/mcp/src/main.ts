#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * cospi MCP 门面(stdio)。工具面瘦身原则:只开少量门面工具——
 * 派单 submit_task / 查询 task_status / 项目检索 wiki_search / 只读台账 usage_query,
 * 全部转发给 daemon HTTP(§32.1 受控扩展:加件须同步登记表)。
 * 平台的其余能力走 `cospi` CLI(零 schema token);这里只给 MCP 系客户端一个窄门。
 * daemon 地址:COSPI_URL(默认 http://127.0.0.1:3470/v1);归属:COSPI_MCP_USER/CHANNEL;服务对象:COSPI_MCP_PERSON(§33.5 主体,随每笔请求显式上行)。
 */
const BASE = (process.env.COSPI_URL ?? "http://127.0.0.1:3470/v1").replace(/\/+$/, "");
const DEFAULT_USER = process.env.COSPI_MCP_USER ?? "mcp";
const DEFAULT_CHANNEL = process.env.COSPI_MCP_CHANNEL ?? "mcp";

/**
 * 服务对象(§33.5 对等隔离):门面实例只服务一个人;person 显式随每笔请求上行,daemon 端按它收窄。
 * 未配置=未认领主体(降权:只见 public)。台账行按 user 归属,归因标签缺省落 SUBJECT。
 */
const PERSON = process.env.COSPI_MCP_PERSON || undefined;
const SUBJECT = PERSON ?? DEFAULT_USER;

const TOKEN = process.env.COSPI_TOKEN || (() => {
  // 本地优先回退 daemon.secret(§49):cospi MCP 门面跑在本机,自动携带本地凭据。
  try {
    return readFileSync(join(resolve(process.env.COSPI_HOME ?? ".cospi"), "daemon.secret"), "utf8").trim();
  } catch {
    return "";
  }
})();

async function api(pathname: string, init?: RequestInit): Promise<unknown> {
  if (TOKEN) init = { ...init, headers: { ...(init?.headers ?? {}), authorization: `Bearer ${TOKEN}` } };
  const res = await fetch(BASE + pathname, init).catch((e) => {
    throw new Error(`daemon 不可达(${BASE}): ${String(e)}`);
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${res.status} ${String(data.error ?? JSON.stringify(data)).slice(0, 200)}`);
  return data;
}

const post = (pathname: string, body: unknown) =>
  api(pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const ok = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] });
const err = (e: unknown) => ({
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
  isError: true,
});

/** 主体可见性(§33.5/§33.6):本人票(person 命中)或显式 public;与 router 侧同谓词,不可见=不存在同形。 */
const ticketVisible = (t: { person?: string | null; visibility?: string } | undefined): boolean =>
  !!t && (t.visibility === "public" || (!!PERSON && t.person === PERSON));

const server = new McpServer({ name: "cospi", version: "0.1.0" });

server.registerTool(
  "submit_task",
  {
    title: "提交任务",
    description:
      "Submit a real work task to a cospi background worker (isolated dir, metered, auditable). The worker sees ONLY this brief — make it self-contained. Returns ticket id.",
    inputSchema: {
      text: z.string().describe("Self-contained task brief"),
      user: z.string().optional().describe(`Audit user (default ${SUBJECT})`),
      channel: z.string().optional().describe(`Audit channel (default ${DEFAULT_CHANNEL})`),
      alias: z.string().optional().describe("Optional model alias override (scout/cheap/worker)"),
      sandbox: z.boolean().optional().describe("Run in L1 VM sandbox (untrusted code)"),
    },
  },
  async ({ text, user, channel, alias, sandbox }) => {
    try {
      return ok(
        await post("/admin/submit", {
          text,
          user: user ?? SUBJECT,
          person: PERSON, // 主体显式上递:daemon 端落 ticket.person(契约见报告)
          channel: channel ?? DEFAULT_CHANNEL,
          alias,
          envTier: sandbox ? "l1" : undefined,
        }),
      );
    } catch (e) {
      return err(e);
    }
  },
);

server.registerTool(
  "task_status",
  {
    title: "查询任务",
    description:
      "Check task status (only your own tasks and public ones are visible). With ticket_id: full detail (stage timeline, assignments, token usage, report). Without: latest tickets.",
    inputSchema: {
      ticket_id: z.string().optional().describe("Ticket id like tkt_xxx"),
    },
  },
  async ({ ticket_id }) => {
    try {
      if (ticket_id) {
        const qs = new URLSearchParams({ id: ticket_id });
        if (PERSON) qs.set("person", PERSON);
        const show = (await api("/admin/ticket?" + qs)) as { ticket?: { person?: string | null; visibility?: string } };
        // 门面侧再过一道主体过滤(§33.5):daemon 未收窄也不漏;不可见与不存在同形(面板 404 语义)。
        if (!ticketVisible(show?.ticket)) return err(new Error("404 no such ticket (for this principal)"));
        return ok(show);
      }
      const qs = PERSON ? "?" + new URLSearchParams({ person: PERSON }) : "";
      const list = (await api("/admin/tickets" + qs)) as { tickets?: { person?: string | null; visibility?: string }[] };
      return ok({ tickets: (list.tickets ?? []).filter((t) => ticketVisible(t)) });
    } catch (e) {
      return err(e);
    }
  },
);

server.registerTool(
  "usage_query",
  {
    title: "查询用量台账",
    description:
      "Query the token/cost ledger (user × channel × purpose × model_class × transport), scoped to your own rows. user= narrows within your own attribution labels. Use for 'this week cost / which purpose burns tokens'.",
    inputSchema: {
      user: z.string().optional().describe("Optional: narrow to one of your own attribution labels"),
    },
  },
  async ({ user }) => {
    try {
      // 用量行只有 user 归属(台账无 person 列):主体收窄在门面做,跨人查询=空;person 同行上递(daemon 端按人收窄契约)。
      const qs = new URLSearchParams({ user: user ?? SUBJECT });
      if (PERSON) qs.set("person", PERSON);
      const res = (await api("/usage?" + qs)) as { rows?: { user?: string }[] };
      return ok({ rows: (res.rows ?? []).filter((r) => r.user === SUBJECT && (!user || r.user === user)) });
    } catch (e) {
      return err(e);
    }
  },
);

server.registerTool(
  "wiki_search",
  {
    title: "检索项目 wiki",
    description:
      "Search the knowledge index (project wikis + external sources like feishu/notion, fused in one index) — what a repo does, module responsibilities, architecture, '哪个项目做过 X' / '文档里怎么说'. Chinese substrings work. Hit fields include repo+path+source; read the page via CLI `cospi wiki --page repo/path` or GET /v1/wiki/page.",
    inputSchema: {
      query: z.string().describe("Keywords (Chinese or English); multi-word = AND"),
      repo: z.string().optional().describe("Optional repo/source name filter"),
      source: z.string().optional().describe("Filter by source label (e.g. 'feishu', 'workspace'); omit for fused results"),
    },
  },
  async ({ query, repo, source }) => {
    try {
      const qs = new URLSearchParams({ q: query });
      if (repo) qs.set("repo", repo);
      if (source) qs.set("source", source);
      // person 显式上递(§33.5):daemon 端按主体收窄检索/盘点(契约见报告)。
      if (PERSON) qs.set("person", PERSON);
      return ok(await api("/wiki/search?" + qs));
    } catch (e) {
      return err(e);
    }
  },
);

await server.connect(new StdioServerTransport());
