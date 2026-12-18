#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readLocalSecret, resolveCaller, type Caller, type TokenScope } from "./auth.ts";
import { findSkill, listSkills } from "./skills.ts";
import { auditMcp } from "./audit.ts";
import { registerOutputFormatResources, readProjectOutputConfig } from "./outputFormats.ts";
// issue#134 G5: 输出契约查询工具面共用的 core 读接口(按渠道收窄:config/output.json 偏好 + 能力位)。
import { listFormatsForChannel, getFormatForChannel } from "@cospi/core";

/**
 * cospi MCP 门面(stdio)。工具面瘦身原则:只开少量门面工具——
 * 派单 submit_task / 查询 task_status / 项目检索 wiki_search / 只读台账 usage_query /
 * 场景技能 skill_list、skill_run(#119 skills over MCP),全部转发给 daemon HTTP(§32.1 受控扩展:加件须同步登记表);
 * 输出契约查询 format_list/format_get(#134)在门面侧计算(读 stateDir 的 config/output.json + 进程内 format 注册表,
 * daemon 不可达也可用;带 ticket_id 时仅查票取渠道,可见性过滤同 task_status)。worker 档可调这两件(读工具,worker 产出前要用)。
 * 平台的其余能力走 `cospi` CLI(零 schema token);这里只给 MCP 系客户端一个窄门。
 * daemon 地址:COSPI_URL(默认 http://127.0.0.1:3470/v1);归属:COSPI_MCP_USER/CHANNEL;服务对象:COSPI_MCP_PERSON(§33.5 主体,随每笔请求显式上行)。
 *
 * issue#119 一票通行:客户端票经 COSPI_TOKEN(stdio 形 token 参数/env)进,与 REST 同一套 principals 校验
 * (auth.ts 同口径:token→principals.json 命中+scope 取值,过期/无票/已撤销=401);工具面按 scope 准入矩阵执法,
 * 调用(含被拒)入 domain_events(mcp.tool_called / mcp.tool_denied)可审计。
 */
const BASE = (process.env.COSPI_URL ?? "http://127.0.0.1:3470/v1").replace(/\/+$/, "");
const DEFAULT_USER = process.env.COSPI_MCP_USER ?? "mcp";
const DEFAULT_CHANNEL = process.env.COSPI_MCP_CHANNEL ?? "mcp";

/**
 * 服务对象(§33.5 对等隔离):门面实例只服务一个人;person 显式随每笔请求上行,daemon 端按它收窄。
 * 未配置=未认领主体(降权:只见 public)。台账行按 user 归属,归因标签缺省落 SUBJECT。
 * 具名票(#119)在场时票面 user 顶替本变量作为主体(on-behalf-of 不换人)。
 */
const PERSON = process.env.COSPI_MCP_PERSON || undefined;
const SUBJECT = PERSON ?? DEFAULT_USER;

/** 门面状态面(principals.json / daemon.secret / skills / cospi.db 审计)与 daemon 同一 stateDir。 */
const stateDir = resolve(process.env.COSPI_HOME ?? ".cospi");

const TOKEN = process.env.COSPI_TOKEN || readLocalSecret(stateDir) || "";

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

interface ToolResult {
  /** MCP 回包容器基面(CallToolResult 带索引签名);工具面只产 content/isError 两键。 */
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const ok = (payload: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });
const err = (e: unknown): ToolResult => ({
  content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
  isError: true,
});

/** issue#119 scope 准入矩阵(权威表见 DESIGN §4.2 登记表,逐格实现):工具 → 可调票面档。 */
const TOOL_SCOPES: Record<string, TokenScope[]> = {
  submit_task: ["admin", "panel", "chat"], // worker ✗(只到任务面)
  task_status: ["admin", "panel", "chat", "worker"], // worker 仅本人
  wiki_search: ["admin", "panel", "chat", "worker"],
  usage_query: ["admin", "panel", "chat", "worker"], // 仅本人台账行
  skill_list: ["admin", "panel", "chat", "worker"], // 按 scope 过滤可见性
  skill_run: ["admin", "panel", "chat"], // worker ✗
  // issue#134 G5: 输出契约只读查询(门面侧计算,无 daemon 转发——四档全开;worker 产出结构化输出前要用)。
  format_list: ["admin", "panel", "chat", "worker"],
  format_get: ["admin", "panel", "chat", "worker"],
};

/**
 * 工具闸:票面解析(auth.ts 同口径)→ scope 准入矩阵 → 审计留痕(mcp.tool_called / mcp.tool_denied,
 * 带 tool/scope/user)→ 执行。拒绝按 MCP 错误形回 isError,文案含所需 scope。
 */
function gate<T>(tool: string, run: (caller: Caller, args: T) => Promise<ToolResult>): (args: T) => Promise<ToolResult> {
  return async (args: T): Promise<ToolResult> => {
    const res = resolveCaller(stateDir, TOKEN || undefined, SUBJECT);
    if ("denied" in res) {
      auditMcp(stateDir, "mcp.tool_denied", { tool, scope: null, user: null, reason: res.denied });
      return err(new Error(res.denied));
    }
    const caller = res.caller;
    const allowed = TOOL_SCOPES[tool] ?? [];
    if (!allowed.includes(caller.scope)) {
      const need = `requires scope: ${allowed.join("|")}`;
      auditMcp(stateDir, "mcp.tool_denied", { tool, scope: caller.scope, user: caller.user, reason: need });
      return err(new Error(`403 scope "${caller.scope}" cannot call ${tool} (${need})`));
    }
    let out: ToolResult;
    try {
      out = await run(caller, args);
    } catch (e) {
      out = err(e);
    }
    auditMcp(stateDir, "mcp.tool_called", { tool, scope: caller.scope, user: caller.user });
    return out;
  };
}

/**
 * 查看视角(?person=)按通道同口径(一票通行:具名票两通道同效):具名非 admin 票=票面 user
 * (REST viewerPerson 同钳,借 person 看不了别人);具名 admin=全量无透镜;本地凭据/开放面=门面实例的 COSPI_MCP_PERSON。
 */
const personLens = (caller: Caller): string | undefined =>
  caller.named ? (caller.scope === "admin" ? undefined : caller.user) : PERSON;

/**
 * 票面可见性(REST /admin/ticket 同口径):具名 admin=全量;具名非 admin=本人票+public
 * (worker 矩阵收窄为仅本人);本地凭据/开放面=§33.5 主体过滤(public 或 person 命中)。
 */
const ticketVisible = (
  t: { user?: string | null; person?: string | null; visibility?: string } | undefined,
  caller: Caller,
): boolean => {
  if (!t) return false;
  if (caller.named) {
    const own = t.user === caller.user || t.person === caller.user;
    if (caller.scope === "worker") return own;
    return caller.scope === "admin" || own || t.visibility === "public";
  }
  return t.visibility === "public" || (!!PERSON && t.person === PERSON);
};

const server = new McpServer({ name: "cospi", version: "0.1.0" });

// issue#127 输出契约:format 注册表挂两个只读资源(output-formats.json / output-formats.md);#134 另起 format_list/format_get 两个真工具(见文件末)。
registerOutputFormatResources(server, stateDir);

server.registerTool(
  "submit_task",
  {
    title: "提交任务",
    description:
      "Submit a real work task to a cospi background worker (isolated dir, metered, auditable). The worker sees ONLY this brief — make it self-contained. Returns ticket id. With a named ticket (#119) attribution follows the ticket user (self-reported user is ignored).",
    inputSchema: {
      text: z.string().describe("Self-contained task brief"),
      user: z.string().optional().describe(`Audit user (default ${SUBJECT}; ignored for named tickets)`),
      channel: z.string().optional().describe(`Audit channel (default ${DEFAULT_CHANNEL})`),
      alias: z.string().optional().describe("Optional model alias override (scout/cheap/worker)"),
      sandbox: z.boolean().optional().describe("Run in L1 VM sandbox (untrusted code)"),
    },
  },
  gate("submit_task", async (caller, { text, user, channel, alias, sandbox }: { text: string; user?: string; channel?: string; alias?: string; sandbox?: boolean }) => {
    // 具名票:归属=票面 user/person(REST 同口径:具名票只认本人,自报作废);本地凭据/开放面:门面主体显式上行。
    return ok(
      await post("/admin/submit", {
        text,
        user: caller.named ? caller.user : user ?? SUBJECT,
        person: caller.named ? caller.user : PERSON, // 主体显式上递:daemon 端落 ticket.person(契约见报告)
        channel: channel ?? DEFAULT_CHANNEL,
        alias,
        envTier: sandbox ? "l1" : undefined,
      }),
    );
  }),
);

server.registerTool(
  "task_status",
  {
    title: "查询任务",
    description:
      "Check task status (only your own tasks and public ones are visible; worker tickets see own only). With ticket_id: full detail (stage timeline, assignments, token usage, report). Without: latest tickets.",
    inputSchema: {
      ticket_id: z.string().optional().describe("Ticket id like tkt_xxx"),
    },
  },
  gate("task_status", async (caller, { ticket_id }: { ticket_id?: string }) => {
    const lens = personLens(caller);
    if (ticket_id) {
      const qs = new URLSearchParams({ id: ticket_id });
      if (lens) qs.set("person", lens);
      const show = (await api("/admin/ticket?" + qs)) as { ticket?: { user?: string | null; person?: string | null; visibility?: string } };
      // 门面侧再过一道主体过滤(§33.5):daemon 未收窄也不漏;不可见与不存在同形(面板 404 语义)。
      if (!ticketVisible(show?.ticket, caller)) return err(new Error("404 no such ticket (for this principal)"));
      return ok(show);
    }
    const qs = lens ? "?" + new URLSearchParams({ person: lens }) : "";
    const list = (await api("/admin/tickets" + qs)) as { tickets?: { user?: string | null; person?: string | null; visibility?: string }[] };
    return ok({ tickets: (list.tickets ?? []).filter((t) => ticketVisible(t, caller)) });
  }),
);

server.registerTool(
  "usage_query",
  {
    title: "查询用量台账",
    description:
      "Query the token/cost ledger (user × channel × purpose × model_class × transport), scoped to your own rows. user= narrows within your own attribution labels (named admin may query a specific other user, same as REST /v1/usage).",
    inputSchema: {
      user: z.string().optional().describe("Optional: narrow to one of your own attribution labels"),
    },
  },
  gate("usage_query", async (caller, { user }: { user?: string }) => {
    // 仅本人台账行(登记表面口径);具名 admin 例外同 REST /v1/usage:显式 user= 可查他人,缺省仍本人。
    const target = caller.named ? (caller.scope === "admin" && user ? user : caller.user) : SUBJECT;
    const qs = new URLSearchParams({ user: caller.named ? target : user ?? SUBJECT });
    const lens = personLens(caller);
    if (lens) qs.set("person", lens);
    const res = (await api("/usage?" + qs)) as { rows?: { user?: string }[] };
    return ok({ rows: (res.rows ?? []).filter((r) => r.user === target && (caller.named || !user || r.user === user)) });
  }),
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
  gate("wiki_search", async (caller, { query, repo, source }: { query: string; repo?: string; source?: string }) => {
    const qs = new URLSearchParams({ q: query });
    if (repo) qs.set("repo", repo);
    if (source) qs.set("source", source);
    // person 显式上递(§33.5):daemon 端按主体收窄检索/盘点(契约见报告)。
    const lens = personLens(caller);
    if (lens) qs.set("person", lens);
    return ok(await api("/wiki/search?" + qs));
  }),
);

server.registerTool(
  "skill_list",
  {
    title: "列出场景技能",
    description:
      "List scenario skills (SKILL.md instruction docs) with name/description/category. Skills your ticket may not use are invisible (scope-filtered, e.g. an admin-only skill never appears for a chat ticket).",
    inputSchema: {},
  },
  gate("skill_list", async (caller) =>
    ok({
      skills: listSkills(stateDir, caller).map((e) => ({ name: e.name, description: e.description, category: e.category, scope: e.scope })),
    }),
  ),
);

server.registerTool(
  "skill_run",
  {
    title: "跑场景技能",
    description:
      "Run a scenario skill: the skill's SKILL.md instruction doc becomes the task brief and is dispatched to a worker as a ticket under your identity. Returns { ticket_id }; the outcome arrives as the ticket report (read it via task_status).",
    inputSchema: {
      skill: z.string().describe("Skill name (the name field from skill_list)"),
    },
  },
  gate("skill_run", async (caller, { skill }: { skill: string }) => {
    const hit = findSkill(stateDir, skill, caller);
    // 未授权 skill 不可见 → 不可见与不存在同形(404 同径)。
    if (!hit) return err(new Error("404 no such skill (for this principal)"));
    // 跑场景=以票面身份建票派发:简报=场景指示文档全文,票面 person/user=token 对应用户(on-behalf-of 不换人)。
    const r = (await post("/admin/submit", {
      text: readFileSync(hit.path, "utf8"),
      user: caller.named ? caller.user : SUBJECT,
      person: caller.named ? caller.user : PERSON,
      channel: DEFAULT_CHANNEL,
    })) as { ticketId?: string };
    return ok({ ticket_id: r.ticketId });
  }),
);

/**
 * issue#134 G5: 输出契约查询——与 worker CLI `cospi format list|get` 同一对工具(#127 定论:prompt 不塞 schema,按需查询)。
 * list 只回 id+一句话简介(无 schema);get 回 description + 完整 JSON Schema。可选 ticket_id/channel 入参 → 按该渠道收窄。
 */
async function formatChannelOf(caller: Caller, ticketId: string): Promise<string | undefined> {
  const qs = new URLSearchParams({ id: ticketId });
  const lens = personLens(caller);
  if (lens) qs.set("person", lens);
  const show = (await api("/admin/ticket?" + qs)) as { ticket?: { user?: string | null; person?: string | null; visibility?: string; channel?: string } };
  // 同 task_status 口径:不可见与不存在同形(404,不透出他票信息)。
  if (!ticketVisible(show?.ticket, caller)) throw new Error("404 no such ticket (for this principal)");
  return show.ticket?.channel;
}

server.registerTool(
  "format_list",
  {
    title: "查询输出契约(format 清单)",
    description:
      "List the output contracts (formats) available to a channel: id + one-line description, WITHOUT schemas (fetch one via format_get). Given channel=<name>, or ticket_id=<tkt_xxx> whose channel is looked up (worker tickets see own only), the list is narrowed to that channel's output preferences/capabilities; without both, the full registry table is returned.",
    inputSchema: {
      ticket_id: z.string().optional().describe("Ticket id like tkt_xxx (its channel filters the list)"),
      channel: z.string().optional().describe("Channel name to narrow by (takes precedence over ticket_id)"),
    },
  },
  gate("format_list", async (caller, { ticket_id, channel }: { ticket_id?: string; channel?: string }) => {
    let ch = channel;
    if (ch === undefined && ticket_id !== undefined) ch = await formatChannelOf(caller, ticket_id);
    return ok({ channel: ch ?? null, formats: listFormatsForChannel(ch, readProjectOutputConfig(stateDir)) });
  }),
);

server.registerTool(
  "format_get",
  {
    title: "读取单个输出契约(带 schema)",
    description:
      "Fetch one output contract by id: description + full JSON Schema (generated from the Zod source of truth). Channel narrowing works like format_list: an id outside the looked-up channel's available set, or an unregistered id, returns 404-style isError (no cross-channel contract leakage).",
    inputSchema: {
      id: z.string().describe("Format id like 'report' or '<plugin>:<id>' (see format_list)"),
      channel: z.string().optional().describe("Channel name to check availability against"),
      ticket_id: z.string().optional().describe("Ticket id like tkt_xxx (its channel is checked)"),
    },
  },
  gate("format_get", async (caller, { id, channel, ticket_id }: { id: string; channel?: string; ticket_id?: string }) => {
    let ch = channel;
    if (ch === undefined && ticket_id !== undefined) ch = await formatChannelOf(caller, ticket_id);
    const fmt = getFormatForChannel(id, ch, readProjectOutputConfig(stateDir));
    // 未注册或被渠道能力位/配置偏好筛掉 = 同形(不泄漏渠道外契约)。
    if (!fmt) return err(new Error(`404 unknown output format for this channel: ${id}`));
    return ok(fmt);
  }),
);

await server.connect(new StdioServerTransport());
