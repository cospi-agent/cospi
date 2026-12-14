#!/usr/bin/env node
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Engine, EventBus, Scheduler, Subscriptions, decideNext, principalOf, OtlpExporter, resolveSecrets, hasInlineSecrets, LocalAssetStore, putFile, DEFAULT_SWEEP, PathGuard, WorkspaceStore, finalizeTicket, ensureRuntime, writeAtomic, assetVersion, loadResources, isEventSource, schema, sql, and, inArray, isNotNull, like, type SubConfig, type OtlpConfig, type TicketRow } from "@cospi/core";
import { createGwServer, ensureGwConfig, makeAuthGate, type GwConfig, type OAuthConfig, type PrincipalDef } from "@cospi/modelgw";
import { Supervisor, materializeAgentDir } from "@cospi/kernel";
import { mountPanel } from "@cospi/webview";
import { Router, Triage } from "@cospi/router";
import { ChannelManager } from "@cospi/channel";
import { RepoFs } from "@cospi/repofs";
import { ExecRegistry, PluginHttpRegistry, PluginHost, DEFAULT_MARKETPLACE_URL, installPlugin, inspectPlugin, listMarketplace, listPlugins, marketUrl, removePlugin, setEnabled, setMarketUrl } from "@cospi/plugin";
import { buildManifest, readManifest, MANIFEST_NAME, TOP_LEVEL_WHITELIST } from "./manifest.ts"; // create 策略(manifest/白名单)归 cli:core 不点名用户目录

const stateDir = resolve(process.env.COSPI_HOME ?? ".cospi");
const gwPath = join(stateDir, "gw.json");
const pidPath = join(stateDir, "daemon.pid");

function readGwPort(): number {
  if (!existsSync(gwPath)) return 3470;
  const raw = JSON.parse(readFileSync(gwPath, "utf8")) as { port?: unknown };
  return typeof raw.port === "number" ? raw.port : 3470;
}

function gwFilePort(): number | null {
  return existsSync(gwPath) ? readGwPort() : null;
}

/** 技能清单段(内核 v8):stateDir/skills 的 name+description 起步即见,按需 read 全文;与 pi <available_skills> 互为保险。 */
function skillsInventory(): string {
  const lines: string[] = [];
  try {
    // 单一资源装载器(core catalog):skills/workflows/mcp 同一次扫描,消费方不再各自 readdir。
    // 注入面收窄(低危#10):控制字符剥离+引号剥除+长度封顶——第三方 SKILL.md 不再是「文件→prompt」免审通道。
    for (const r of loadResources(stateDir).skills) {
      const [nameRaw, descRaw] = [r.title ?? r.id, r.description ?? ""].map((s) => s.replace(/\p{C}/gu, "").trim().replace(/^["']|["']$/g, ""));
      lines.push(`- ${nameRaw.slice(0, 80)}${descRaw ? `: ${descRaw.slice(0, 200)}` : ""}（读 ${r.path}）`);
    }
  } catch { /* 无技能目录 */ }
  if (!lines.length) return "";
  return `\n\n【可用技能(任务匹配先 read 其 SKILL.md 全文再动手;工具调用用绝对路径)】\n${lines.join("\n")}`;
}

function workerPrompt(brief: string, ticketId: string, kind?: string | null, dryrun?: string | null, plan?: string | null): string {
  let base = `You are a cospi worker for ticket ${ticketId}.

Task:
${brief}

Complete the task autonomously in the current directory. When done, reply with a final report: what was done, which files changed, how you verified it.`;
  base += skillsInventory();
  if (dryrun === "plan") {
    // M18 不可逆档 dry-run(§46):报告即清单——先清单后人批,批了才准动。
    base += `

【dry-run(不可逆档,只准计划)】只输出"我将会做什么"完整清单:步骤/涉及文件/将执行命令/风险/回滚方式。禁止执行任何改动。清单即交付,人批后另派执行。`;
  } else if (dryrun === "approved" && plan) {
    base += `

【已批准的执行计划(按此执行,偏离需说明)】
${plan}`;
  }
  if (kind !== "triage") return base;
  return base + `

【排障契约(本票是排障票,收口按此铁律)】
1. 回路:提假设 → 取证据(日志行号/代码文件:行号/查询结果) → 评估;每轮先问宿主再继续:
   \`bin/cospi triage decide --ticket ${ticketId} --json '{"symptoms_total":N,"symptoms_covered":N,"retained":N,"excluded":N,"excluded_evidenced":N}'\`
   返回 continue|conclude|escalate(宿主裁决,必须遵守;calls/tokens 以台账为准,票级硬顶由网关强制超限 429)。
2. 最终回复=单个 JSON 对象(不要任何周围文字):
   {"symptoms":[{"text":"症状","evidence":["log:文件:起-止行"]}],
    "findings":[{"claim":"结论","status":"confirmed","evidence":[{"type":"log|code|query","ref":"文件:行 或 tpl:<模板id>","quote":"原文摘句"}]}],
    "pending_hypotheses":[{"claim":"待验证假设","missing":"缺什么证据"}],
    "excluded":N,"retained":N,"assumed":false}
3. 没有证据的结论只能进 pending_hypotheses——宿主落库前会把无证据 claim 机械降级,写在 findings 里也会被降级并留痕。
4. 信息不足允许反问(最多 2 次,必须给候选):
   \`bin/cospi triage ask --ticket ${ticketId} --question "..." --options "候选A,候选B" --default "候选A"\`
   人选默认或超时按默认继续并在报告标 assumed=true。`;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MiB(issue#9 P3):与 modelgw 同限

function readReqBody(req: IncomingMessage): Promise<Buffer> {
  const { promise, resolve: done, reject } = Promise.withResolvers<Buffer>();
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (c: Buffer) => {
    size += c.length;
    if (size > MAX_BODY_BYTES) {
      req.destroy();
      reject(new Error("body too large"));
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => done(Buffer.concat(chunks)));
  req.on("error", reject);
  return promise;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function adminRouter(engine: Engine, router: Router | undefined, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  /** 具名票 → 已验证 user;legacy/无票 → undefined(沿用自报,存量零变化) */
  const verifiedUser = (req: IncomingMessage): string | undefined => {
    const p = principalOf(req);
    return p && !p.legacy ? p.user : undefined;
  };
  if (req.method === "POST" && url.pathname === "/v1/chat") {
    if (!router) {
      sendJson(res, 503, { error: "router alias not configured in gw.json" });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const message = typeof raw.message === "string" ? raw.message : "";
    if (!message) {
      sendJson(res, 400, { error: "message required" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    let user = verifiedUser(req) ?? str(raw.user) ?? "local";
    let person: string | undefined;
    const ident = raw.identity as { provider?: unknown; external_id?: unknown } | undefined;
    if (typeof ident?.provider === "string" && typeof ident?.external_id === "string") {
      // §33.4 翻译归插件、映射归中心:未知身份先落账(降权),命中映射才换 person。
      engine.identityNote(ident.provider, ident.external_id, "chat");
      const pid = engine.resolvePerson(ident.provider, ident.external_id);
      if (pid) {
        person = pid;
        if (!verifiedUser(req)) user = pid; // 票面/OAuth 已验证身份优先;IM 自报 user 由 person 顶替
      }
    }
    try {
      const r = await router.chat(
        { session: str(raw.session) ?? "default", user, channel: str(raw.channel) ?? "chat", person },
        message,
      );
      sendJson(res, 200, r);
    } catch (e) {
      sendJson(res, 502, { error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/submit") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const text = typeof raw.text === "string" ? raw.text : "";
    if (!text) {
      sendJson(res, 400, { error: "text required" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
    let person: string | undefined;
    const ident = raw.identity as { provider?: unknown; external_id?: unknown } | undefined;
    if (typeof ident?.provider === "string" && typeof ident?.external_id === "string") {
      engine.identityNote(ident.provider, ident.external_id, "submit");
      person = engine.resolvePerson(ident.provider, ident.external_id) ?? undefined;
    }
    const r = engine.submit({
      text, user: verifiedUser(req) ?? str(raw.user), channel: str(raw.channel), alias: str(raw.alias),
      envTier: raw.envTier === "l1" ? "l1" : undefined, repo: str(raw.repo),
      execHint: raw.execHint === "external" || raw.execHint === "human" ? raw.execHint : undefined,
      caps: Array.isArray(raw.caps) ? raw.caps.map(String) : undefined,
      kind: raw.kind === "triage" ? "triage" : undefined,
      maxCalls: typeof raw.maxCalls === "number" && raw.maxCalls > 0 ? raw.maxCalls : undefined,
      maxTokens: typeof raw.maxTokens === "number" && raw.maxTokens > 0 ? raw.maxTokens : undefined,
      person,
      public: raw.public === true,
      destructive: raw.destructive === "artifact" || raw.destructive === "reversible" || raw.destructive === "irreversible" ? raw.destructive : undefined,
      reviewOf: str(raw.reviewOf),
    });
    sendJson(res, 201, { ok: true, ...r });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/identity") {
    // 身份管理=admin/legacy 专属(chat/降权票连认领码都发不了)。
    const p = principalOf(req);
    if (!(p && (p.scope === "admin" || p.legacy))) {
      sendJson(res, 403, { error: "identity admin requires admin scope" });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    const op = str(raw.op);
    if (op === "list") {
      sendJson(res, 200, { ok: true, persons: engine.persons(), identities: engine.identities(), pending: engine.pendingIdentities() });
      return true;
    }
    if (op === "issue") {
      if (!str(raw.provider) || !str(raw.external_id)) {
        sendJson(res, 400, { error: "provider/external_id required" });
        return true;
      }
      sendJson(res, 200, { ok: true, ...engine.claimIssue(str(raw.provider), str(raw.external_id)) });
      return true;
    }
    if (op === "bind") {
      const r = engine.claimBind(str(raw.code), str(raw.person));
      sendJson(res, r.ok ? 200 : 400, r);
      return true;
    }
    if (op === "revoke") {
      const r = engine.revokeIdentity(str(raw.provider), str(raw.external_id));
      sendJson(res, r.ok ? 200 : 400, r);
      return true;
    }
    sendJson(res, 400, { error: `unknown op: ${op || "(empty)"}` });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/trigger") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const text = typeof raw.text === "string" ? raw.text : "";
    const kind = typeof raw.kind === "string" ? raw.kind : "";
    if (!text || !kind) {
      sendJson(res, 400, { error: "kind and text required" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const source = str(raw.source) ?? "manual";
    if (!isEventSource(source)) {
      sendJson(res, 400, { error: `unknown source "${source}"(事件源:manual|webhook|cron|domain|watchdog|channel)` });
      return true;
    }
    const r = engine.addTrigger({ source, kind, text, key: str(raw.key) });
    sendJson(res, 201, { ok: true, ...r });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/exec/poll") {
    const caps = (url.searchParams.get("caps") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    sendJson(res, 200, { tasks: engine.execPoll(caps, Number(url.searchParams.get("limit") ?? "5"), url.searchParams.get("executor") ?? undefined) });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/exec/claim") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const caps = Array.isArray(raw.caps) ? raw.caps.map(String) : [];
    const r = engine.execClaim(
      str(raw.executor) ?? verifiedUser(req) ?? "anon",
      String(raw.ticket_id ?? ""), caps,
      typeof raw.ttl_ms === "number" && raw.ttl_ms > 0 ? raw.ttl_ms : undefined,
    );
    sendJson(res, r.ok ? 200 : 409, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/exec/heartbeat") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const r = engine.execHeartbeat(String(raw.lease_id ?? ""));
    sendJson(res, r.ok ? 200 : 410, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/exec/report") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const usage = (typeof raw.usage === "object" && raw.usage !== null ? raw.usage : undefined) as
      { tokens_in?: number; tokens_out?: number; cost?: number } | undefined;
    const r = engine.execReport(String(raw.lease_id ?? ""), raw.ok !== false, {
      result: typeof raw.result === "string" ? raw.result : undefined,
      error: typeof raw.error === "string" ? raw.error : undefined,
      usage,
    });
    sendJson(res, r.ok ? 200 : 409, r.ok ? r : { ...r, error: "late report rejected (see exec.late_report event)" });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/usage") {
    // chat scope 只见本人;admin/legacy 可看全量或指定 user(MCP usage_query 走这条)。
    const p = principalOf(req);
    let user = verifiedUser(req);
    if (p && (p.scope === "admin" || p.legacy)) {
      const q = url.searchParams.get("user");
      if (q) user = q;
    }
    sendJson(res, 200, { rows: engine.usageSummary(user ?? undefined) });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/triage/ask") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const options = Array.isArray(raw.options) ? raw.options.map(String) : [];
    const r = engine.askHuman(String(raw.ticket_id ?? ""), {
      question: typeof raw.question === "string" ? raw.question : "",
      options,
      defaultOption: typeof raw.default_option === "string" ? raw.default_option : undefined,
      deadlineHours: typeof raw.deadline_hours === "number" ? raw.deadline_hours : undefined,
    });
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/triage/reply") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const r = engine.replyHuman(String(raw.ticket_id ?? ""), String(raw.choice ?? ""));
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/wiki-acl") {
    // CLI wiki --acl 的单写者入口(issue#9 P1):CLI 不再直写 SQLite。
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const target = String(raw.target ?? "");
    const slash = target.indexOf("/");
    const aclRaw = raw.acl;
    const acl = aclRaw === "public" ? ("public" as const) : Array.isArray(aclRaw) ? aclRaw.map(String).filter(Boolean) : [];
    if (slash <= 0 || (acl !== "public" && !acl.length)) {
      sendJson(res, 400, { error: "target 需为 <repo>/<path.md>,acl 需为 public 或非空名单" });
      return true;
    }
    engine.wiki.setAcl(target.slice(0, slash), target.slice(slash + 1), acl);
    sendJson(res, 200, { ok: true, target, acl });
    return true;
  }
  if (url.pathname === "/v1/admin/env") {
    // env KV(只能设不能读):GET 只回残影;POST/DELETE 需 admin/legacy(闸已鉴权,这里卡写权)。
    if (req.method === "GET") {
      sendJson(res, 200, { rows: engine.envList() });
      return true;
    }
    const envP = principalOf(req);
    if (!envP || (envP.scope !== "admin" && envP.legacy !== true)) {
      sendJson(res, 403, { error: "admin scope required" });
      return true;
    }
    if (req.method === "POST") {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON body" });
        return true;
      }
      const key = String(raw.key ?? "");
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        sendJson(res, 400, { error: "key 需为环境变量名形([A-Za-z_][A-Za-z0-9_]*)" });
        return true;
      }
      const r = engine.envSet(key, String(raw.value ?? ""));
      sendJson(res, 200, { ok: true, hint: r.hint });
      return true;
    }
    if (req.method === "DELETE") {
      engine.envDelete(url.searchParams.get("key") ?? "");
      sendJson(res, 200, { ok: true });
      return true;
    }
    sendJson(res, 405, { error: "method not allowed" });
    return true;
  }

  if (url.pathname === "/v1/admin/plugin") {
    // 插件市场/安装管理:GET=商店目录+已装清单;POST 写操作需 admin/legacy(闸已鉴权,这里卡写权)。
    const sd = engine.stateDir;
    if (req.method === "GET") {
      try {
        const m = await listMarketplace({ stateDir: sd });
        sendJson(res, 200, { market_url: m.url, market_is_default: m.isDefault, market: m.plugins, installed: listPlugins(sd) });
      } catch (e) {
        const u = marketUrl(sd);
        sendJson(res, 200, { market_url: u, market_is_default: u === DEFAULT_MARKETPLACE_URL, market: [], market_error: String(e instanceof Error ? e.message : e), installed: listPlugins(sd) });
      }
      return true;
    }
    if (req.method === "POST") {
      const p = principalOf(req);
      if (!p || (p.scope !== "admin" && p.legacy !== true)) {
        sendJson(res, 403, { error: "admin scope required" });
        return true;
      }
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON body" });
        return true;
      }
      const op = String(raw.op ?? "");
      const name = String(raw.name ?? "");
      try {
        if (op === "install") {
          if (!name) {
            sendJson(res, 400, { error: "name required" });
            return true;
          }
          const rs = await installPlugin({ stateDir: sd, spec: name });
          sendJson(res, 200, { ok: true, installed: rs.map((r) => r.entry), warnings: rs.flatMap((r) => r.warnings) });
          return true;
        }
        if (op === "enable" || op === "disable") {
          if (!setEnabled(sd, name, op === "enable")) {
            sendJson(res, 404, { error: `没有插件: ${name}` });
            return true;
          }
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (op === "remove") {
          const r = removePlugin(sd, name);
          if (!r.removed) {
            sendJson(res, 404, { error: `没有插件: ${name}` });
            return true;
          }
          sendJson(res, 200, { ok: true, fileRemoved: r.fileRemoved });
          return true;
        }
        if (op === "market") {
          // url=null 或 "default" → 回到内置官方市场
          const u = raw.url === null || raw.url === "default" ? null : String(raw.url ?? "");
          sendJson(res, 200, { ok: true, market_url: setMarketUrl(sd, u) });
          return true;
        }
        sendJson(res, 400, { error: `unknown op: ${op}` });
      } catch (e) {
        sendJson(res, 400, { error: String(e instanceof Error ? e.message : e) });
      }
      return true;
    }
    sendJson(res, 405, { error: "method not allowed" });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/admin/tickets") {
    const stage = url.searchParams.get("stage") ?? undefined;
    const tp = principalOf(req);
    const own = tp && tp.scope !== "admin" && tp.legacy !== true;
    const rows = engine.listTickets(stage);
    sendJson(res, 200, { tickets: own ? rows.filter((t) => t.user === tp!.user || t.person === tp!.user) : rows });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/ticket") {
    const tp = principalOf(req);
    const show = engine.ticketShow(url.searchParams.get("id") ?? "");
    if (tp && tp.scope !== "admin" && tp.legacy !== true && show.ticket && show.ticket.user !== tp.user && show.ticket.person !== tp.user) {
      sendJson(res, 404, { error: "no such ticket (for this principal)" });
      return true;
    }
    sendJson(res, 200, show);
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/search") {
    const q = url.searchParams.get("q") ?? "";
    if (!q) {
      sendJson(res, 400, { error: "q required" });
      return true;
    }
    const wp = principalOf(req);
    const wall = !!wp && (wp.scope === "admin" || wp.legacy === true);
    const repo = url.searchParams.get("repo") ?? undefined;
    const src = url.searchParams.get("source") ?? undefined;
    sendJson(res, 200, { query: q, hits: engine.wiki.search(q, { repo, limit: Number(url.searchParams.get("limit") ?? "20"), person: wp?.user, all: wall, source: src }) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/tree") {
    const wp = principalOf(req);
    sendJson(res, 200, { repos: engine.wiki.tree({ person: wp?.user, all: !!wp && (wp.scope === "admin" || wp.legacy === true) }) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/page") {
    const repo = url.searchParams.get("repo") ?? "";
    const path = url.searchParams.get("path") ?? "";
    const wp = principalOf(req);
    if (!engine.wiki.viewable(repo, path, wp?.user, !!wp && (wp.scope === "admin" || wp.legacy === true))) {
      sendJson(res, 403, { error: "acl: page not viewable by this principal" });
      return true;
    }
    const p = engine.wiki.page(repo, path);
    if (!p) {
      sendJson(res, 404, { error: "page not found" });
      return true;
    }
    sendJson(res, 200, p);
    return true;
  }
  return false;
}

function fmtMs(ms: number | null): string {
  return ms === null ? "-" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function printReport(ticket: TicketRow): void {
  console.log(`\n=== report ${ticket.id} (${ticket.stage}) ===\n${ticket.report ?? ""}\n`);
}

/** principals.json:具名票表(token→{user,scope,hard_cny,soft_cny})。每次现读,改文件不重启生效。 */
function loadPrincipals(stateDir: string): Record<string, PrincipalDef> {
  try {
    return JSON.parse(readFileSync(join(stateDir, "principals.json"), "utf8")) as Record<string, PrincipalDef>;
  } catch {
    return {};
  }
}

/** oauth.json(M14 资源服务器配置):缺省=不开 OAuth 面。每次现读,热改。 */
function loadOauth(stateDir: string): OAuthConfig | undefined {
  try {
    return resolveSecrets(JSON.parse(readFileSync(join(stateDir, "oauth.json"), "utf8")) as OAuthConfig);
  } catch {
    return undefined;
  }
}

function panelBudgets(engine: Engine, principals: () => Record<string, PrincipalDef>) {
  const rows: { user: string; used: number; hard: number | null; soft: number | null }[] = [];
  for (const def of Object.values(principals())) {
    if (rows.some((r) => r.user === def.user)) continue;
    rows.push({ user: def.user, used: Number(engine.dayCost(def.user).toFixed(4)), hard: def.hard_cny ?? null, soft: def.soft_cny ?? null });
  }
  return rows;
}

async function cmdStart(flags: Record<string, string> = {}): Promise<void> {
  // ONE event plane:进程内唯一 EventBus + 唯一 Scheduler(5s tick)——hooks 订阅、插件 onEvent/every 共用。
  const bus = new EventBus();
  const scheduler = new Scheduler();
  const engine = new Engine(stateDir, { bus });
  let config: GwConfig = ensureGwConfig(gwPath);
  if (flags["gw-port"]) {
    config.port = Number(flags["gw-port"]);
    writeFileSync(gwPath, JSON.stringify(config, null, 2)); // 端口覆写落盘:submit/ls/doctor 都从 gwPath 读 base,不落盘就会打到别的 daemon
  }
  // 双启动守卫(高危#10):先查活再生成 secret——重复 start 覆盖 daemon.secret 会让运行中 daemon 内部调用全体 401。
  const alivePid = daemonAlive();
  if (alivePid) {
    console.error(`cospi daemon 已在运行(pid ${alivePid}),拒绝重复启动`);
    process.exit(1);
  }
  // 本地/内部凭据(§49,issue#9 P0):每启生成 daemon.secret(0600)——注入全部内部调用方(worker models.json / Router / MCP / CLI),闸必开后内部调用不再 401。
  const secretPath = join(stateDir, "daemon.secret");
  const localSecret = randomBytes(32).toString("hex");
  writeFileSync(secretPath, localSecret, { mode: 0o600 });
  chmodSync(secretPath, 0o600);
  const agentDir = materializeAgentDir(stateDir, config.port, Object.keys(config.aliases), localSecret);
  const sandbox = process.env.COSPI_SANDBOX
    ? {
        venvPy: process.env.COSPI_QS_PY ?? join(homedir(), ".local/share/cospi/qs-venv/bin/python"),
        image: process.env.COSPI_QS_IMAGE ?? join(homedir(), ".local/share/cospi/qs-workspace/cospi-worker-v3"),
        workspace: process.env.COSPI_QS_WS ?? join(homedir(), ".local/share/cospi/qs-workspace"),
        gwPort: config.port,
      }
    : undefined;
  const supervisor = new Supervisor(engine, agentDir, Number(process.env.COSPI_SLOTS ?? "4"), {
    sandbox,
    aliases: Object.keys(config.aliases),
    memFloorMb: Number(process.env.COSPI_MEM_FLOOR_MB ?? "2048"),
    internalToken: localSecret,
  });
  // worker 型算力槽:插件经 api.exec 注册,Router 侧成 remote_exec 工具
  const execs = new ExecRegistry();
  // 插件自有 HTTP 路由(/v1/plugin/<plugin>/…):webapp 渠道等 webhook 型接入的入站面
  const pluginHttp = new PluginHttpRegistry();
  // M9 具名票面:token→已验证身份+scope+预算(文件改动即时生效,不用重启)
  const principals = () => loadPrincipals(stateDir);
  const panelRouter = mountPanel(engine, { budgets: () => panelBudgets(engine, principals) });
  const router = config.aliases.router
    ? new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${config.port}/v1`, alias: "router", execs, apiKey: localSecret })
    : undefined;
  const timeoutMs = Number(process.env.COSPI_WORKER_TIMEOUT_S ?? "900") * 1000;
  // 渠道即插件:kernel 只提供总线,具体协议由 plugins/*.ts 经 api.channel 注册。
  const channels = new ChannelManager({ baseUrl: `http://127.0.0.1:${config.port}/v1`, db: engine.db, token: localSecret });
  // 资产生命周期(资产系统):boot 后稍后一扫,此后每日——归档/删除不靠人记。
  const assetStore = new LocalAssetStore(join(stateDir, "assets"));
  const sweepAssets = (): void => {
    try {
      const r = assetStore.sweep();
      if (r.archived || r.deleted) console.log(`assets sweep: 归档 ${r.archived} · 删除 ${r.deleted}`);
    } catch (e) {
      console.error("assets sweep:", String(e).slice(0, 120));
    }
  };
  setTimeout(sweepAssets, 30_000).unref();
  // issue#13 runtime 三区 GC:终态票(ended/failed)回收——tmp 即删;worktree 未提交改动导出 patch 进 archive 后删。
  const gcWorktrees = (): void => {
    try {
      const guard = new PathGuard({ home: stateDir, runtime: process.env.COSPI_RUNTIME ?? join(stateDir, "runtime") });
      const terminal = engine.db.select({ id: schema.ticket.id }).from(schema.ticket).where(inArray(schema.ticket.stage, ["ended", "failed"])).all();
      for (const t of terminal) {
        const r = finalizeTicket(guard, t.id, {
          diffPatch: (dir) => {
            try {
              return execFileSync("git", ["-C", dir, "diff"], { encoding: "utf8" });
            } catch {
              return "";
            }
          },
          exportPatch: (patch, ticketId) => {
            const tmpPatch = join(guard.runtime, "cache", `${ticketId}.gc.patch`);
            writeFileSync(tmpPatch, patch);
            try {
              putFile(assetStore, `gc/${ticketId}.patch`, tmpPatch, { ticket: ticketId, contentType: "text/x-patch" });
            } finally {
              rmSync(tmpPatch, { force: true });
            }
          },
        });
        if (r.worktreeRemoved) console.log(`gc: ticket ${t.id} 分区回收(patch ${r.patchExported ? "已存档" : "无"})`);
      }
    } catch (e) {
      console.error("gc worktrees:", String(e).slice(0, 120));
    }
  };
  setTimeout(gcWorktrees, 45_000).unref();
  setInterval(sweepAssets, 86_400_000).unref();
  const pluginHost = PluginHost.fromConfig({ stateDir, engine, channels, execs, http: pluginHttp, bus, scheduler });

  engine.onReport = async (t, assignmentId) => {
    printReport(t);
    await channels.notify(t, assignmentId ?? undefined); // 抛错=effects 退避重试(中危#10)
  };
  // hooks 系统(对齐 OpenClaw internal hooks):文件夹承载 stateDir/hooks,启动+实时扫描,域事件双名派发。
  const hooksCfg = ((): SubConfig => {
    try {
      return JSON.parse(readFileSync(join(stateDir, "hooks.json"), "utf8")) as SubConfig;
    } catch {
      return {};
    }
  })();
  const hooks = new Subscriptions({ dirs: [join(stateDir, "hooks"), ...(hooksCfg.load?.extraDirs ?? [])], config: hooksCfg, engine, bus, scheduler });
  const hookCount = hooks.load();
  hooks.watch();
  hooks.startScheduler(); // cron 由 workflow/hooks 承载:schedule 声明即定时触发(注册进共享 Scheduler 并启动之)
  // 域事件经共享 EventBus 直达订阅面(ONE bus;旧 engine.onEvent 桥删除):engine.emit → bus → hooks/ext onEvent。
  void hooks.dispatch({ type: "gateway", action: "startup", source: "domain", sessionKey: "daemon", context: { stateDir }, timestamp: new Date(), messages: [] });
  console.log(`hooks: ${hookCount} 个 hook(stateDir/hooks 文件夹承载,实时扫描热重载)`);
  const envCount = engine.envApply();
  if (envCount > 0) console.log(`env: ${envCount} 个库内变量已注入运行环境`);
  engine.on("launch_worker", async (p) => {
    const assignment = engine.getAssignment(String(p.assignmentId));
    if (!assignment) return;
    const ticket = engine.getTicket(assignment.ticket_id);
    if (!ticket) return;
    if (ticket.exec_hint === "external" || ticket.exec_hint === "human") return; // 防御:外部/人执行体绝不起本地 worker
    await supervisor.launch({
      assignmentId: assignment.id,
      ticketId: ticket.id,
      user: ticket.user,
      channel: ticket.channel,
      alias: ticket.model_alias,
      prompt: workerPrompt(ticket.brief, ticket.id, ticket.kind, ticket.dryrun, ticket.report),
      timeoutMs,
      envTier: ticket.env_tier === "l1" ? "l1" : "l0",
      repo: ticket.repo ?? undefined,
    });
  });

  const recovered = engine.recoverOnBoot();
  // 磁盘治理:终态工单会话目录留存 COSPI_GC_DAYS 天(0=关闭);会话本体已由 archive 插件入仓
  const gcN = engine.gcWorkerSessions(Number(process.env.COSPI_GC_DAYS ?? "30"));
  if (gcN > 0) console.log(`gc: 清理 ${gcN} 个超期终态工单会话目录`);
  engine.startLoop();
  // OTLP 出库(§48):有 <stateDir>/otlp.json 即启用;导出永不拖垮主链,失败下轮重试。
  try {
    const otlpCfgPath = join(stateDir, "otlp.json");
    if (existsSync(otlpCfgPath)) {
      const otlpCfg = JSON.parse(readFileSync(otlpCfgPath, "utf8")) as OtlpConfig;
      if (otlpCfg.enabled !== false && otlpCfg.endpoint) {
        const otlp = new OtlpExporter(engine, stateDir, otlpCfg);
        const interval = Math.max(10, otlpCfg.interval_s ?? 60) * 1000;
        const tick = (): void => {
          void otlp.flush().then((r) => {
            const bad = [r.traces, r.metrics, r.logs].filter((s) => s.startsWith("error"));
            if (bad.length) console.error("otlp:", bad.join("; "));
          }).catch((e) => console.error("otlp:", String(e).slice(0, 120)));
        };
        setInterval(tick, interval).unref();
        tick();
        console.log(`otlp: exporter → ${otlpCfg.endpoint}(每 ${otlpCfg.interval_s ?? 60}s)`);
      }
    }
  } catch (e) {
    console.error("otlp: 配置读取失败,跳过导出:", String(e).slice(0, 120));
  }

  const server = createGwServer({
    config,
    reload: () => {
      config = ensureGwConfig(gwPath);
      return config;
    },
    recordLedger: (rec) => {
      engine.recordLedger(rec);
      // 软预算:ledger 是所有模型成本的唯一收口,报警挂这里最准(每人每天至多一条)
      if (rec.user) {
        const def = Object.values(principals()).find((d) => d.user === rec.user);
        if (def?.soft_cny && engine.maybeSoftBudget(rec.user, def.soft_cny)) {
          console.log(`budget: ${rec.user} 越过软预算 ${def.soft_cny}(已用 ${engine.dayCost(rec.user).toFixed(4)})`);
        }
      }
    },
    dayCost: (u) => engine.dayCost(u),
    ticketOverBudget: (t) => engine.ticketOverBudget(t),
    auth: makeAuthGate(process.env.COSPI_TOKEN, principals, {
      config: () => loadOauth(stateDir),
      identityOf: (sub, auto) => engine.oauthPerson(sub, auto),
    }, localSecret),
    // 注意:链里混入 async 段后不能再用裸 `||`(Promise 恒真短路掉后续路由),必须逐段 await
    admin: async (req, res, url) =>
      panelRouter(req, res, url) || (await pluginHttp.handle(req, res, url)) || adminRouter(engine, router, req, res, url),
  });
  server.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EADDRINUSE") {
      console.error(`cospi daemon: 端口 ${config.port} 被占用(--gw-port 可换端口),退出。`);
      process.exit(1);
    }
    throw e;
  });
  await new Promise<void>((r) => server.listen(config.port, "127.0.0.1", r));
  writeFileSync(pidPath, String(process.pid));
  console.log(`cospi daemon on 127.0.0.1:${config.port} · state ${stateDir} · recovered ${recovered}`);
  console.log(`auth: 本地密钥 daemon.secret 生效(0600;CLI 自动携带,面板登录填该文件内容)${process.env.COSPI_TOKEN ? " · COSPI_TOKEN 共享票并行" : ""}`);
  {
    const defs = principals();
    const n = Object.keys(defs).length;
    if (n > 0) console.log(`auth: principals.json ${n} 张具名票(${Object.values(defs).map((d) => `${d.user}:${d.scope ?? "chat"}${d.hard_cny ? ` ¥${d.hard_cny}/日` : ""}`).join(", ")})· 归因以票面为准`);
  }
  if (pluginHost) void pluginHost.start();
  // M8 主动性:triage.json {enabled,rules,filter_alias,poll_ms,stall_minutes}。
  // 默认开:规则层(状态文件)+ watchdog(20min 停顿);配 filter_alias 后有廉价模型闸。
  const triageCfg = ((): { enabled?: boolean; rules?: unknown[]; filter_alias?: string; poll_ms?: number; stall_minutes?: number } => {
    try {
      return JSON.parse(readFileSync(join(stateDir, "triage.json"), "utf8")) as never;
    } catch {
      return {};
    }
  })();
  const triage = new Triage(engine, router, {
    gwBaseUrl: `http://127.0.0.1:${config.port}/v1`,
    token: localSecret,
    filterAlias: triageCfg.filter_alias,
    rules: triageCfg.rules as never,
    pollMs: triageCfg.poll_ms ?? 5000,
    stallMs: (triageCfg.stall_minutes ?? 20) * 60_000,
  });
  if (triageCfg.enabled !== false) {
    triage.start();
    console.log(`triage: 事件过滤 + watchdog(停顿 ${triageCfg.stall_minutes ?? 20} 分钟)${triageCfg.filter_alias ? ` · 过滤模型 ${triageCfg.filter_alias}` : " · 仅规则层"} · ${triageCfg.rules?.length ?? 0} 条规则`);
  }

  const shutdown = (): void => {
    void hooks.dispatch({ type: "gateway", action: "shutdown", source: "domain", sessionKey: "daemon", context: { stateDir }, timestamp: new Date(), messages: [] });
    hooks.stop();
    scheduler.stop(); // 共享 Scheduler 的唯一 interval(subs.stop 只摘自己的 schedule,不动 timer)
    pluginHost?.stop();
    triage.stop();
    void supervisor.shutdown().finally(() => {
      engine.stopLoop();
      server.close();
      rmSync(pidPath, { force: true });
      engine.db.$client.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/** daemon 凭据(§49):COSPI_TOKEN 优先,否则读本机 daemon.secret(0600,CLI 自动携带)。 */
function cliToken(): string {
  if (process.env.COSPI_TOKEN) return process.env.COSPI_TOKEN;
  try {
    return readFileSync(join(stateDir, "daemon.secret"), "utf8").trim();
  } catch {
    return "";
  }
}

async function cmdChat(text: string, flags: Record<string, string>): Promise<void> {
  if (!text) {
    console.error('usage: cospi chat <message> [--session s] [--user u] [--channel c]');
    process.exitCode = 1;
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
    body: JSON.stringify({
      message: text,
      session: flags.session ?? "default",
      user: flags.user ?? "local",
      channel: flags.channel ?? "cli",
    }),
  });
  const body = (await res.json()) as { reply?: string; tickets?: string[]; error?: string; toolCalls?: { tool: string }[] };
  if (!res.ok) {
    console.error("chat failed:", body.error ?? res.status);
    process.exitCode = 1;
    return;
  }
  console.log(body.reply ?? "");
  if (body.tickets?.length) console.log(`(已分派任务: ${body.tickets.join(", ")})`);
  if (body.toolCalls?.length) console.log(`(工具: ${body.toolCalls.map((t) => t.tool).join(", ")})`);
}

async function cmdSubmit(text: string, flags: Record<string, string>): Promise<void> {
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`http://127.0.0.1:${port}/v1/admin/submit`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
    body: JSON.stringify({ text, user: flags.user, channel: flags.channel, alias: flags.alias, repo: flags.repo, envTier: flags.sandbox ? "l1" : undefined, execHint: flags.exec === "external" || flags.exec === "human" ? flags.exec : undefined, caps: flags.caps ? flags.caps.split(",").map((s) => s.trim()).filter(Boolean) : undefined, kind: flags.triage ? "triage" : undefined, maxCalls: flags["max-calls"] ? Number(flags["max-calls"]) : undefined, maxTokens: flags["max-tokens"] ? Number(flags["max-tokens"]) : undefined, public: flags.public !== undefined, destructive: flags.destructive, reviewOf: flags["review-of"] }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    console.error("submit failed:", JSON.stringify(body));
    process.exitCode = 1;
    return;
  }
  console.log(body.assignmentId
    ? `ticket ${String(body.ticketId)} (assignment ${String(body.assignmentId)})`
    : flags.exec === "human"
      ? `ticket ${String(body.ticketId)} (human 执行:面板人回合或 triage reply 回执)`
      : `ticket ${String(body.ticketId)} (external:等 /v1/exec/poll 领取)`);
}

async function cmdTrigger(args: string[], flags: Record<string, string>): Promise<void> {
  const text = args.join(" ");
  if (!text) {
    console.error('usage: cospi trigger <text> [--kind k] [--source s] [--key k]');
    process.exitCode = 1;
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`http://127.0.0.1:${port}/v1/trigger`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
    body: JSON.stringify({ text, kind: flags.kind ?? "manual", source: flags.source ?? "manual", key: flags.key }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    console.error("trigger failed:", JSON.stringify(body));
    process.exitCode = 1;
    return;
  }
  console.log(`${String(body.deduped ? "去重命中(已有同 key 事件)" : "事件入队")} ${String(body.triggerId)} · 处置见面板 Trigger 表或 cospi ls`);
}

async function cmdWiki(query: string, flags: Record<string, string>): Promise<void> {
  if (flags.acl !== undefined) {
    // 页级 ACL(issue#9 P1 单写者):daemon 在跑走 HTTP;不可达才离线直写(此时库无其他写者,语义安全)。
    const target = flags.acl;
    const slash = target.indexOf("/");
    const persons = query.trim();
    if (slash <= 0 || (!persons && persons !== "public")) {
      console.error("用法: cospi wiki --acl <repo>/<path.md> <person[,person]|public>");
      process.exitCode = 1;
      return;
    }
    const acl = persons === "public" ? ("public" as const) : persons.split(",").map((s) => s.trim()).filter(Boolean);
    if (acl !== "public" && !acl.length) {
      console.error("person 列表为空");
      process.exitCode = 1;
      return;
    }
    const port = gwFilePort() ?? readGwPort();
    const token = cliToken();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/admin/wiki-acl`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ target, acl }),
      });
      if (r.ok) {
        console.log(`acl ${target} → ${acl === "public" ? "public" : acl.join(",")} (via daemon)`);
        return;
      }
      console.error(`daemon 拒绝: ${await r.text()}`);
      process.exitCode = 1;
      return;
    } catch {
      // daemon 不可达 → 离线直写
    }
    const engine = new Engine(stateDir);
    try {
      engine.wiki.setAcl(target.slice(0, slash), target.slice(slash + 1), acl);
      console.log(`acl ${target} → ${acl === "public" ? "public" : acl.join(",")} (offline)`);
    } finally {
      engine.db.$client.close();
    }
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  if (flags.page) {
    const slash = flags.page.indexOf("/");
    if (slash <= 0) {
      console.error("用法: cospi wiki --page <repo>/<path.md>");
      process.exitCode = 1;
      return;
    }
    const res = await fetch(
      `http://127.0.0.1:${port}/v1/wiki/page?repo=${encodeURIComponent(flags.page.slice(0, slash))}&path=${encodeURIComponent(flags.page.slice(slash + 1))}`,
      { headers: { authorization: `Bearer ${cliToken()}` } },
    );
    const body = (await res.json()) as { content?: string; error?: string };
    if (!res.ok) {
      console.error("wiki page failed:", body.error ?? res.status);
      process.exitCode = 1;
      return;
    }
    console.log(body.content ?? "");
    return;
  }
  if (!query) {
    console.error("用法: cospi wiki <关键词…> [--repo r]  |  cospi wiki --page <repo>/<path.md>");
    process.exitCode = 1;
    return;
  }
  const res = await fetch(
    `http://127.0.0.1:${port}/v1/wiki/search?q=${encodeURIComponent(query)}${flags.repo ? `&repo=${encodeURIComponent(flags.repo)}` : ""}${flags.source ? `&source=${encodeURIComponent(flags.source)}` : ""}`,
    { headers: { authorization: `Bearer ${cliToken()}` } },
  );
  const body = (await res.json()) as { hits?: { repo: string; path: string; title: string; snippet: string }[]; error?: string };
  if (!res.ok) {
    console.error("wiki search failed:", body.error ?? res.status);
    process.exitCode = 1;
    return;
  }
  const hits = body.hits ?? [];
  if (hits.length === 0) {
    console.log("(无命中——wiki 目录为空或关键词不匹配;生成侧暂缺——后续可装插件提供)");
    return;
  }
  for (const h of hits) {
    console.log(`${h.repo}/${h.path}  ·  ${h.title}`);
    console.log(`    ${h.snippet.replace(/\s+/g, " ")}`);
  }
}

function cmdRepo(args: string[], flags: Record<string, string>): void {
  const rfs = new RepoFs(new PathGuard({ home: stateDir, runtime: process.env.COSPI_RUNTIME ?? join(stateDir, "runtime") }));
  const sub = args[0] ?? "ls";
  if (sub === "add") {
    const [, name, url] = args;
    if (!name || !url) {
      console.error("用法: cospi repo add <name> <git-url>");
      process.exitCode = 1;
      return;
    }
    const m = rfs.add(name, url);
    console.log(`已注册 ${name} → ${m.url}(主干 ${m.default_branch};工作区 runtime/repos/${name})`);
  } else if (sub === "sync") {
    const names = args[1] ? [args[1]] : Object.keys(rfs.list());
    for (const n of names) {
      rfs.sync(n);
      console.log(`已同步 ${n}`);
    }
  } else if (sub === "branches") {
    const name = args[1];
    if (!name) {
      console.error("用法: cospi repo branches <name>");
      process.exitCode = 1;
      return;
    }
    for (const b of rfs.branches(name)) console.log(`${b.branch}  ${b.head}  ${b.date.slice(0, 19)}  ${b.subject}`);
  } else if (sub === "work") {
    const [, name, ticket] = args;
    if (!name || !ticket) {
      console.error("用法: cospi repo work <name> <ticketId>");
      process.exitCode = 1;
      return;
    }
    console.log(rfs.worktree(name, ticket));
  } else {
    const all = rfs.list();
    const names = Object.keys(all);
    if (names.length === 0) console.log("(未注册仓库:cospi repo add <name> <git-url>)");
    for (const n of names) console.log(`${n}  主干 ${all[n].default_branch}  ${all[n].url}`);
    void flags;
  }
}

function cmdIntegrate(args: string[], flags: Record<string, string>): void {
  const [name, ...tickets] = args;
  if (!name || tickets.length === 0) {
    console.error("用法: cospi integrate <repo> <tkt_a> [tkt_b…] [--push] [--but]");
    process.exitCode = 1;
    return;
  }
  const rfs = new RepoFs(new PathGuard({ home: stateDir, runtime: process.env.COSPI_RUNTIME ?? join(stateDir, "runtime") }));
  const useBut = flags.but === "true";
  const r = useBut
    ? rfs.integrateBut(name, tickets)
    : rfs.integrate(name, tickets, { push: flags.push === "true" });
  for (const t of r.merged) console.log(`✓ ${t} → ${r.stack}`);
  if (!r.ok) {
    console.error(`✗ 停在 ${r.conflict}(栈保留在最后成功点${useBut ? ";but 已推送的不可回滚" : ",未推送可重来"})`);
    process.exitCode = 1;
    return;
  }
  if (r.pushed) console.log(`已推 ${r.pushed}`);
  else console.log(`栈分支 ${r.stack} 就绪(本地)。--push 推远端;PR: gh pr create --base <主干> --head ${r.stack}`);
}

function cmdIdentity(args: string[]): void {
  const engine = new Engine(stateDir, { readOnly: true }); // 只读命令(低危#10):不跑迁移、不占写锁
  const op = args[0];
  try {
    if (!op || op === "list") {
      for (const p of engine.persons()) console.log(`person   ${p.id}  role=${p.role}  ${p.display ?? ""}`);
      for (const i of engine.identities()) console.log(`identity ${i.provider}:${i.external_id} → ${i.person_id ?? "(未认领)"}${i.revoked_ts ? " [revoked]" : ""}`);
      const pend = engine.pendingIdentities();
      if (pend.length) console.log(`待认领 ${pend.length} 个:cospi identity issue <provider> <external_id> 发码`);
    } else if (op === "issue") {
      if (!args[1] || !args[2]) {
        console.error("usage: cospi identity issue <provider> <external_id>");
        process.exitCode = 1;
        return;
      }
      const r = engine.claimIssue(args[1], args[2]);
      console.log(`认领码 ${r.code}(一次性,至 ${r.expiresTs})→ 本人执行:cospi identity bind ${r.code} <person-id>`);
    } else if (op === "bind") {
      const r = engine.claimBind(args[1] ?? "", args[2] ?? "");
      console.log(r.ok ? `已绑定 → person ${args[2]}` : `绑定失败:${r.error}`);
      if (!r.ok) process.exitCode = 1;
    } else if (op === "revoke") {
      const r = engine.revokeIdentity(args[1] ?? "", args[2] ?? "");
      console.log(r.ok ? "已解绑(revoked_at 留痕)" : `解绑失败:${r.error}`);
      if (!r.ok) process.exitCode = 1;
    } else {
      console.error("usage: cospi identity <list|issue <provider> <ext>|bind <code> <person>|revoke <provider> <ext>>");
      process.exitCode = 1;
    }
  } finally {
    engine.db.$client.close();
  }
}

async function cmdCf(args: string[], flags: Record<string, string>): Promise<void> {
  const base = (flags.url ?? process.env.COSPI_CF_URL ?? "").replace(/\/+$/, "");
  const token = flags.token ?? process.env.COSPI_CF_TOKEN ?? "";
  if (!base) {
    console.error("用法: cospi cf health|submit <code|--file f.js> [--args '<json>']|status <id>|get <id> <制品> --url https://runner.example --token t");
    process.exitCode = 1;
    return;
  }
  const call = async (path: string, init?: RequestInit): Promise<Response> =>
    fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) } });
  const sub = args[0] ?? "health";
  if (sub === "health") {
    const r = await call("/health");
    console.log((await r.text()).trim());
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (sub === "submit") {
    const code = flags.file ? readFileSync(flags.file, "utf8") : args.slice(1).join(" ");
    if (!code.trim()) {
      console.error("submit 需要 code(位置参数或 --file)");
      process.exitCode = 1;
      return;
    }
    const body: Record<string, unknown> = { code };
    if (flags.args) body.args = JSON.parse(flags.args);
    const r = await call("/tasks", { method: "POST", body: JSON.stringify(body) });
    const t = (await r.json()) as { id?: string; status?: string; result?: unknown; logs?: string[]; error?: string };
    console.log(`task ${t.id ?? "?"} → ${t.status ?? "?"}`);
    if (t.logs?.length) console.log(t.logs.join("\n"));
    if (t.status === "done") console.log("result:", JSON.stringify(t.result));
    else console.error("error:", t.error);
    if (t.status !== "done") process.exitCode = 1;
    return;
  }
  if (sub === "status" && args[1]) {
    const r = await call(`/tasks/${encodeURIComponent(args[1])}`);
    const t = (await r.json()) as Record<string, unknown>;
    if (!r.ok) {
      console.error(String(t.error ?? r.status));
      process.exitCode = 1;
      return;
    }
    console.log(`task ${String(t.id)}  ${String(t.status)}  ${String(t.duration_ms)}ms  code=${String(t.code_len)}B`);
    if (t.error) console.error("error:", String(t.error));
    if (t.logs) console.log("logs:", String(t.logs));
    if (t.result) console.log("result:", String(t.result));
    if (Array.isArray(t.artifacts) && t.artifacts.length) console.log("artifacts:", (t.artifacts as string[]).join(", "));
    return;
  }
  if (sub === "get" && args[1] && args[2]) {
    const r = await call(`/tasks/${encodeURIComponent(args[1])}/artifacts/${encodeURIComponent(args[2])}`);
    if (!r.ok) {
      console.error("制品拉取失败:", (await r.text()).slice(0, 120));
      process.exitCode = 1;
      return;
    }
    console.log(await r.text());
    return;
  }
  console.error("cf 子命令:health|submit|status|get");
  process.exitCode = 1;
}

function cmdLs(stage?: string): void {
  const engine = new Engine(stateDir, { readOnly: true });
  for (const t of engine.listTickets(stage)) {
    console.log(`${t.id}  ${t.stage.padEnd(7)} ${t.model_alias.padEnd(7)} ${t.user.padEnd(10)} ${t.created_ts.slice(11, 19)}  ${t.title}`);
  }
  engine.db.$client.close();
}

function cmdShow(id: string): void {
  const engine = new Engine(stateDir, { readOnly: true });
  const v = engine.ticketShow(id);
  if (!v.ticket) {
    console.error(`no ticket ${id}`);
    process.exitCode = 1;
    return;
  }
  const t = v.ticket;
  console.log(`ticket   ${t.id}`);
  console.log(`title    ${t.title}`);
  console.log(`stage    ${t.stage}   alias ${t.model_alias}   user ${t.user}@${t.channel}`);
  if (t.person) console.log(`person   ${t.person}`);
  if (t.exec_hint === "human") console.log("exec     human    人执行:面板人回合或 triage reply 回执即交付");
  else if (t.exec_hint === "external") {
    let caps: string[] = ["model.local"];
    try {
      const parsed = t.caps ? (JSON.parse(t.caps) as unknown) : null;
      if (Array.isArray(parsed) && parsed.length) caps = parsed.map(String);
    } catch {
      /* 坏 caps 落最小集,与引擎 fail-closed 一致 */
    }
    console.log(`exec     external   caps=${caps.join(",")}   attempts=${t.exec_attempts}`);
  }
  if (t.kind === "triage") {
    console.log(`kind     triage   budget calls=${t.budget_calls ?? "-"} tokens=${t.budget_tokens ?? "-"}`);
    if (t.human) {
      try {
        for (const [i, h] of ((JSON.parse(t.human) as { question: string; answer: string | null; assumed?: boolean; options: string[] }[])).entries()) {
          console.log(`human#${i + 1}  ${h.answer ? `→ ${h.answer}${h.assumed ? "(assumed)" : ""}` : `待答: ${h.question}`}`);
        }
      } catch { /* 坏堆栈不展示 */ }
    }
    if (t.report_json) {
      try {
        const r = JSON.parse(t.report_json) as { findings?: unknown[]; pending_hypotheses?: unknown[]; assumed?: boolean };
        console.log(`report   findings=${r.findings?.length ?? 0} pending=${r.pending_hypotheses?.length ?? 0} assumed=${r.assumed === true}`);
      } catch { console.log("report   (report_json 已存但不可解析)"); }
    }
  }
  console.log("timeline");
  let prev: number | undefined;
  for (const s of v.timeline) {
    const ts = Date.parse(s.ts);
    console.log(`  ${s.ts.slice(11, 23)}  ${s.stage.padEnd(7)} ${prev === undefined ? "" : `+${fmtMs(ts - prev)}`}${s.note ? `  (${s.note})` : ""}`);
    prev = ts;
  }
  for (const a of v.assignments) {
    console.log(`assign   ${a.id} ${a.status}  in=${a.tokens_in} out=${a.tokens_out}${a.error ? `  err=${a.error}` : ""}`);
    if (a.session_dir) console.log(`         session: ${a.session_dir}`);
  }
  // 两本账分列呈现(§32.4):settled=经网关实测,reported_external=外部自报;无行=unreported。
  if (v.by_basis.length === 0) {
    console.log("ledger   unreported(无账行——外部执行体未自报)");
  } else {
    for (const b of v.by_basis) {
      console.log(`ledger   ${b.basis.padEnd(18)} calls=${b.calls} in=${b.tokens_in} out=${b.tokens_out} cache=${b.cache_read} cost=${b.cost.toFixed(4)}`);
    }
  }
  if (t.report) {
    console.log("--- report ---");
    console.log(t.report);
  }
  engine.db.$client.close();
}

function cmdUsage(): void {
  const engine = new Engine(stateDir, { readOnly: true });
  console.log("user × channel × purpose × class × transport × basis");
  for (const r of engine.usageSummary()) {
    console.log(`  ${r.user.padEnd(10)} ${r.channel.padEnd(6)} ${r.purpose.padEnd(13)} ${String(r.model_class).padEnd(5)} ${r.transport.padEnd(8)} ${r.basis.padEnd(18)} calls=${String(r.calls).padStart(3)} in=${String(r.tokens_in).padStart(7)} out=${String(r.tokens_out).padStart(5)} cost=${r.cost.toFixed(4)}`);
  }
  console.log("stage durations (last tickets)");
  for (const d of engine.stageDurations().slice(-14)) {
    console.log(`  ${d.ticket_id}  ${d.stage.padEnd(7)} +${fmtMs(d.ms)}`);
  }
  engine.db.$client.close();
}

/**
 * 日对账(§43 / 04 单):ledger=事实层,结算文件=结算层(公司网关积分导出
 * [{user,points}])。points÷rate 折 CNY,逐 user 出 diff;|diff|>tol 记 EXCEED 并 exit 1。
 * 阈值内=口径差忽略,不静默改账。
 */
function cmdReconcile(flags: Record<string, string>): void {
  const day = flags.day ?? new Date().toISOString().slice(0, 10);
  const file = flags.settlement;
  const rate = Number(flags.rate ?? 0); // points per CNY
  const tol = Number(flags.tol ?? 0.5);
  if (!file || !(rate > 0)) {
    console.error("用法: cospi reconcile --settlement <file.json> --rate <points/CNY> [--day YYYY-MM-DD] [--tol CNY]");
    process.exitCode = 1;
    return;
  }
  let settlement: { user: string; points: number }[];
  try {
    settlement = JSON.parse(readFileSync(file, "utf8")) as { user: string; points: number }[];
  } catch (e) {
    console.error(`结算文件读取失败: ${e}`);
    process.exitCode = 1;
    return;
  }
  const engine = new Engine(stateDir, { readOnly: true });
  try {
    const rows = engine.db
      .select({ user: schema.usageLedger.user, cost: sql<number>`SUM(${schema.usageLedger.cost})` })
      .from(schema.usageLedger)
      .where(and(like(schema.usageLedger.ts, `${day}%`), isNotNull(schema.usageLedger.user)))
      .groupBy(schema.usageLedger.user)
      .all() as unknown as { user: string; cost: number }[];
    const ledger = new Map(rows.map((r) => [r.user, r.cost]));
    const settle = new Map<string, number>();
    for (const s of settlement) settle.set(s.user, (settle.get(s.user) ?? 0) + s.points / rate);
    const users = [...new Set([...ledger.keys(), ...settle.keys()])].sort();
    let exceeded = 0;
    console.log(`reconcile ${day} (rate=${rate} pts/CNY, tol=${tol})`);
    for (const u of users) {
      const l = ledger.get(u) ?? 0;
      const s = settle.get(u) ?? 0;
      const diff = s - l;
      const bad = Math.abs(diff) > tol;
      if (bad) exceeded++;
      console.log(`  ${bad ? "EXCEED" : "  ok  "} ${u.padEnd(10)} ledger=${l.toFixed(4)} settled=${s.toFixed(4)} diff=${diff >= 0 ? "+" : ""}${diff.toFixed(4)}`);
    }
    if (exceeded) process.exitCode = 1;
  } finally {
    engine.db.$client.close();
  }
}

function cmdTriage(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "";
  if (sub === "decide") {
    const engine = new Engine(stateDir, { readOnly: true });
    const ticket = engine.getTicket(flags.ticket ?? args[1] ?? "");
    if (!ticket) {
      console.error("无此票(宿主裁决需读票面预算与台账)");
      engine.db.$client.close();
      process.exitCode = 1;
      return;
    }
    let state: Record<string, number> = {};
    try {
      state = JSON.parse(flags.json ?? "{}") as Record<string, number>;
    } catch {
      console.error("--json 需为对象");
      engine.db.$client.close();
      process.exitCode = 1;
      return;
    }
    const usage = engine.ticketUsage(ticket.id);
    const decision = decideNext(
      {
        symptoms_total: state.symptoms_total ?? 0,
        symptoms_covered: state.symptoms_covered ?? 0,
        retained: state.retained ?? 0,
        excluded: state.excluded ?? 0,
        excluded_evidenced: state.excluded_evidenced ?? 0,
        calls: usage.calls,
        tokens: usage.tokens,
      },
      { max_calls: ticket.budget_calls ?? 60, max_tokens: ticket.budget_tokens ?? 400_000 },
    );
    console.log(JSON.stringify({ ...decision, used: usage, budget: { calls: ticket.budget_calls ?? 60, tokens: ticket.budget_tokens ?? 400_000 } }));
    engine.db.$client.close();
    return;
  }
  if (sub === "ask" || sub === "reply") {
    const port = gwFilePort() ?? readGwPort();
    const token = cliToken();
    const body = sub === "ask"
      ? { ticket_id: flags.ticket, question: flags.question, options: (flags.options ?? "").split(",").map((s) => s.trim()).filter(Boolean), default_option: flags.default }
      : { ticket_id: flags.ticket, choice: flags.choice };
    void fetch(`http://127.0.0.1:${port}/v1/triage/${sub}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }).then(async (r) => {
      console.log(JSON.stringify(await r.json()));
      if (!r.ok) process.exitCode = 1;
    }).catch((e: unknown) => {
      console.error("daemon 不可达:", String(e));
      process.exitCode = 1;
    });
    return;
  }
  console.error("usage: cospi triage decide --ticket <id> --json '<state>' | ask --ticket <id> --question q --options a,b [--default a] | reply --ticket <id> --choice x");
  process.exitCode = 1;
}

function cmdStop(): void {
  if (!existsSync(pidPath)) {
    console.error("no daemon.pid");
    process.exitCode = 1;
    return;
  }
  process.kill(Number(readFileSync(pidPath, "utf8")), "SIGTERM");
  console.log("stop signalled");
}

const [, , cmd, ...rest] = process.argv;
const flags: Record<string, string> = {};
const positional: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i];
  if (arg.startsWith("--")) {
    const key = arg.slice(2);
    const value = rest[i + 1];
    if (value !== undefined && !value.startsWith("--")) {
      flags[key] = value;
      i++;
    } else {
      flags[key] = "true";
    }
  } else {
    positional.push(arg);
  }
}

/** 进程管理(service):后台起停/状态/日志/开机自启——安装版的运维面,不让使用者自己 nohup。 */
function cmdService(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "status";
  const logPath = join(stateDir, "daemon.log");
  const spawnDaemon = (): void => {
    mkdirSync(stateDir, { recursive: true });
    const fd = openSync(logPath, "a");
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "start", ...(flags["gw-port"] ? ["--gw-port", flags["gw-port"]] : [])], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: process.env,
    });
    child.unref();
    closeSync(fd);
  };
  const waitReady = (): void => {
    for (let i = 0; i < 30 && !daemonAlive(); i++) execFileSync(process.execPath, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150)"]);
  };
  switch (sub) {
    case "start": {
      const alive = daemonAlive();
      if (alive) return void console.log(`cospi daemon 已在运行(pid ${alive})`);
      spawnDaemon();
      waitReady();
      const pid = daemonAlive();
      console.log(pid ? `cospi daemon 已后台启动 · pid ${pid} · port ${readGwPort()} · 日志 ${logPath}` : `cospi daemon 启动中(尚未见 pid),稍后 \`cospi service status\` 复核;日志 ${logPath}`);
      break;
    }
    case "stop":
      cmdStop();
      break;
    case "restart": {
      cmdStop();
      spawnDaemon();
      waitReady();
      const pid = daemonAlive();
      console.log(pid ? `cospi daemon 已重启 · pid ${pid} · port ${readGwPort()}` : `cospi daemon 重启中,稍后 \`cospi service status\` 复核;日志 ${logPath}`);
      break;
    }
    case "status": {
      const alive = daemonAlive();
      console.log(alive ? `running · pid ${alive} · port ${readGwPort()} · log ${logPath}` : `stopped · 启动:\`cospi service start\` · 日志 ${logPath}`);
      break;
    }
    case "logs": {
      const n = Number(flags.n ?? "40");
      if (!existsSync(logPath)) return void console.log(`无日志:${logPath}`);
      console.log(readFileSync(logPath, "utf8").split("\n").slice(-n).join("\n"));
      break;
    }
    case "install": {
      const mainJs = fileURLToPath(import.meta.url);
      const home = homedir();
      if (process.platform === "darwin") {
        const plist = join(home, "Library", "LaunchAgents", "com.cospi.daemon.plist");
        writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.cospi.daemon</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${mainJs}</string><string>start</string></array>
  <key>WorkingDirectory</key><string>${process.cwd()}</string>
  <key>EnvironmentVariables</key><dict><key>COSPI_HOME</key><string>${resolve(stateDir)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${logPath}</string>
  <key>StandardErrorPath</key><string>${logPath}</string>
</dict></plist>`);
        try {
          execFileSync("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 501}`, plist]);
        } catch {
          console.log(`plist 已写 ${plist};launchctl bootstrap 未生效,可手动:launchctl load ${plist}`);
        }
        console.log(`开机自启已装(LaunchAgent):${plist}`);
      } else {
        const unitDir = join(home, ".config", "systemd", "user");
        mkdirSync(unitDir, { recursive: true });
        const unit = join(unitDir, "cospi.service");
        writeFileSync(unit, `[Unit]\nDescription=cospi daemon\n\n[Service]\nWorkingDirectory=${process.cwd()}\nEnvironment=COSPI_HOME=${resolve(stateDir)}\nExecStart=${process.execPath} ${mainJs} start\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`);
        try {
          execFileSync("systemctl", ["--user", "daemon-reload"]);
          execFileSync("systemctl", ["--user", "enable", "--now", "cospi.service"]);
        } catch {
          console.log(`unit 已写 ${unit};systemctl 未生效,可手动:systemctl --user enable --now cospi`);
        }
        console.log(`开机自启已装(systemd user):${unit}`);
      }
      break;
    }
    case "uninstall": {
      const home = homedir();
      if (process.platform === "darwin") {
        const plist = join(home, "Library", "LaunchAgents", "com.cospi.daemon.plist");
        try {
          execFileSync("launchctl", ["bootout", `gui/${process.getuid?.() ?? 501}`, plist]);
        } catch {
          /* 未装载则忽略 */
        }
        rmSync(plist, { force: true });
        console.log(`已移除 LaunchAgent:${plist}`);
      } else {
        const unit = join(home, ".config", "systemd", "user", "cospi.service");
        try {
          execFileSync("systemctl", ["--user", "disable", "--now", "cospi.service"]);
        } catch {
          /* 未装载则忽略 */
        }
        rmSync(unit, { force: true });
        try {
          execFileSync("systemctl", ["--user", "daemon-reload"]);
        } catch {
          /* 忽略 */
        }
        console.log(`已移除 systemd unit:${unit}`);
      }
      break;
    }
    default:
      console.log("usage: cospi service start|stop|restart|status|logs [-n N]|install|uninstall");
  }
}

function daemonAlive(): number | null {
  // 存活 daemon 的 pid;null=没在跑。doctor/backup/restore 共用。
  try {
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    if (!Number.isFinite(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** issue#12 工作区 CLI 面:curate 提审 → review 批准/拒绝;pending 列队。直连 state 库(WAL 多进程安全)。 */
function workspaceStore(): { store: WorkspaceStore; close: () => void } {
  const engine = new Engine(stateDir);
  const store = new WorkspaceStore(engine.db, {
    wiki: engine.wiki,
    guard: new PathGuard({ home: stateDir }),
    commitAssets: (m) => {
      try {
        execFileSync("git", ["add", "-A"], { cwd: stateDir });
        execFileSync("git", ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", m], { cwd: stateDir });
      } catch {
        console.log("  (git commit 未完成,内容已落盘)");
      }
    },
  });
  return { store, close: () => engine.db.$client.close() };
}

function cmdCurate(args: string[], flags: Record<string, string>): void {
  if (args[0] === "list" || args[0] === "pending") return cmdPending();
  const kind = flags.kind === "knowledge" ? "knowledge" : "memory";
  const path = flags.path ?? "";
  const content = flags.content ?? (flags.file ? readFileSync(flags.file, "utf8") : "");
  if (!path || !content) {
    console.log("usage: cospi curate --kind memory|knowledge --path <逻辑路径> (--file <内容文件> | --content <内容>) [--person <id>] | list");
    process.exitCode = 1;
    return;
  }
  const { store, close } = workspaceStore();
  try {
    const id = store.curate(flags.person, { kind, path, content, summary: flags.summary, tags: flags.tags });
    console.log(`curate → pending ${id}(${kind} ${path});审批:cospi review ${id} approve|reject`);
  } finally {
    close();
  }
}

function cmdReview(args: string[], flags: Record<string, string>): void {
  const [id, decision] = args;
  if (!id || (decision !== "approve" && decision !== "reject")) {
    console.log("usage: cospi review <pendingId> approve|reject [--by <谁>]");
    process.exitCode = 1;
    return;
  }
  const { store, close } = workspaceStore();
  try {
    const ok = store.review(id, decision, flags.by ?? "admin");
    console.log(ok ? `review ${id}: ${decision === "approve" ? "批准,已落地" : "拒绝,不落地"}` : `review ${id}: 不在 pending`);
    if (!ok) process.exitCode = 1;
  } finally {
    close();
  }
}

function cmdPending(): void {
  const { store, close } = workspaceStore();
  try {
    const rows = store.pending();
    if (!rows.length) return void console.log("pending: 空");
    for (const r of rows) console.log(`  ${r.id}  ${r.kind.padEnd(9)} ${r.person_id}  ${r.path}  (${r.created_ts})`);
  } finally {
    close();
  }
}

/** hooks 体检(issue#11):悬空订阅清单——订阅了但从不触发的事件(拼写错 / 已退役名)。 */
function cmdHooks(args: string[]): void {
  const hooks = new Subscriptions({ dirs: [join(stateDir, "hooks")], config: {} });
  hooks.load();
  if (args[0] === "doctor") {
    const dangling = hooks.doctor();
    if (!dangling.length) {
      console.log(`hooks doctor: ${hooks.list().length} 个 hook,无悬空订阅`);
      return;
    }
    console.log(`hooks doctor: ${dangling.length} 条悬空订阅(订阅了但从不触发):`);
    for (const d of dangling) console.log(`  ${d.name} · ${d.event}`);
    process.exitCode = 1;
    return;
  }
  console.log("usage: cospi hooks doctor");
}

/** 接入/升级自检:只读报告 state 目录/配置/进程/库状态——迁移与接入的第一道验证。 */
function cmdDoctor(): void {
  if (!existsSync(join(stateDir, "cospi.db"))) {
    console.log(`doctor: ${join(stateDir, "cospi.db")} 不存在——先 \`cospi start\` 建库(迁移在 daemon 启动时执行),再回来体检。`);
    process.exit(1);
  }
  const engine = new Engine(stateDir, { readOnly: true }); // 只读自检(低危#10):迁移归 daemon 启动,doctor 不再旁路写
  try {
    const alive = daemonAlive();
    const row = (label: string, v: string) => console.log(`  ${label.padEnd(13)} ${v}`);
    console.log(`cospi doctor — state: ${stateDir}`);
    row("schema", "只读可查 ✓(迁移归 daemon 启动,doctor 不动库)");
    row("daemon", alive ? `running (pid ${alive}, port ${readGwPort()})` : "stopped");
    let gwNote = "";
    if (existsSync(gwPath)) {
      try {
        gwNote = hasInlineSecrets(JSON.parse(readFileSync(gwPath, "utf8"))) ? " ⚠ 含明文密钥,建议 env:VAR" : " 密钥经 env 引用✓";
      } catch {
        gwNote = " (解析失败)";
      }
    }
    row("gateway", existsSync(gwPath) ? `gw.json ✓ (port ${readGwPort()})${gwNote}` : "缺 gw.json → cp docs/gw.example.json .cospi/gw.json");
    row("local-secret", existsSync(join(stateDir, "daemon.secret")) ? "daemon.secret ✓ (CLI 自动;面板登录填其内容)" : "缺(启动 daemon 生成)");
    row("principals", existsSync(join(stateDir, "principals.json")) ? "principals.json ✓" : "未配置(开放模式)");
    row("oauth", existsSync(join(stateDir, "oauth.json")) ? "oauth.json ✓" : "未配置");
    row("approval", existsSync(join(stateDir, "approval-templates.json")) ? "approval-templates.json ✓" : "未配置(create_approval 会拒单)");
    let exts: string[] = [];
    try {
      exts = (JSON.parse(readFileSync(join(stateDir, "plugins.json"), "utf8")) as { name?: string; enabled?: boolean }[])
        .filter((e) => e.enabled).map((e) => e.name ?? "?");
    } catch {
      /* 无清单=无插件 */
    }
    row("plugins", exts.length ? exts.join(", ") : "none enabled");
    const c = engine.db
      .select({
        t: sql<number>`(SELECT COUNT(*) FROM ${schema.ticket})`,
        active: sql<number>`(SELECT COUNT(*) FROM ${schema.ticket} WHERE ${schema.ticket.stage} NOT IN ('ready','failed','ended'))`,
        l: sql<number>`(SELECT COUNT(*) FROM ${schema.usageLedger})`,
        w: sql<number>`(SELECT COUNT(*) FROM ${schema.wikiMeta})`,
      })
      .from(sql`(SELECT 1)`)
      .get() as { t: number; active: number; l: number; w: number };
    row("tickets", `${c.t} total (${c.active} active)`);
    row("ledger/wiki", `${c.l} rows / ${c.w} pages`);
    row("skills", existsSync(join(stateDir, "skills")) ? "skills/ ✓" : "none");
    row("otlp", existsSync(join(stateDir, "otlp.json")) ? "otlp.json ✓(出库启用)" : "未配置(OTLP 出库关闭)");
    console.log("\n就绪判据:doctor 无缺项 + `cospi ls` 列得出工单。迁移/升级详见 docs/upgrade.md");
  } finally {
    engine.db.$client.close();
  }
}

/** 数据迁移:state 目录=唯一数据单元;daemon 停止时打包,防撕裂快照。 */
function cmdBackup(file?: string): void {
  const alive = daemonAlive();
  if (alive) {
    console.error(`daemon 运行中(pid ${alive}):先 \`cospi stop\` 再备份`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(stateDir)) {
    console.error(`state 目录不存在: ${stateDir}(先启动一次生成,或确认 COSPI_HOME)`);
    process.exitCode = 1;
    return;
  }
  const out = file ?? `cospi-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`;
  execFileSync("tar", ["-czf", out, "-C", resolve(stateDir, ".."), basename(stateDir)], { stdio: "inherit" });
  console.log(`backup → ${out}(${stateDir} 整包:sqlite/配置/skills/wiki;换机还原即迁移)`);
}

function cmdRestore(file: string, force: boolean): void {
  const alive = daemonAlive();
  if (alive) {
    console.error(`daemon 运行中(pid ${alive}):先 \`cospi stop\` 再还原`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(file)) {
    console.error(`备份不存在: ${file}`);
    process.exitCode = 1;
    return;
  }
  if (existsSync(join(stateDir, "cospi.db")) && !force) {
    console.error(`state 目录已有数据(${stateDir}):--force 覆盖,或先 mv 走做快照`);
    process.exitCode = 1;
    return;
  }
  // 归档顶层目录名必须与当前 state 目录名一致,否则会解进错误的目录(迁移场景见 docs/upgrade.md)。
  // 成员穿越防护(低危#10):先列成员拒绝 ../ 与绝对路径,再解包(--no-absolute-names 双保险)。
  const tarMembers = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).split("\n").filter(Boolean);
  if (tarMembers.some((m) => m.startsWith("/") || m.split("/").includes(".."))) {
    console.error("restore: 备包含路径穿越成员,拒绝解包");
    process.exitCode = 1;
    return;
  }
  const top = (tarMembers[0] ?? "").split("/")[0];
  if (top !== basename(stateDir)) {
    console.error(`备份内容是 "${top}/",与当前 state 目录名 "${basename(stateDir)}" 不一致:把 COSPI_HOME 指到同名目录再还原(见 docs/upgrade.md §2)`);
    process.exitCode = 1;
    return;
  }
  execFileSync("tar", ["-xzf", file, "-C", resolve(stateDir, ".."), "--no-absolute-names"], { stdio: "inherit" });
  console.log(`restore → ${stateDir};跑 \`cospi doctor\` 自检`);
}

/** 插件管理:插件住 <stateDir>/plugins/ 随 state 迁移;安装源=本地文件/目录 或当前商店(缺省内置官方市场,`cospi plugin market` 切换,--from 即时换源)。 */
async function cmdPlugin(args: string[], flags: Record<string, string>): Promise<void> {
  const sub = args[0] ?? "";
  const from = flags.from;
  try {
    if (sub === "list") {
      const rows = listPlugins(stateDir);
      if (!rows.length) {
        console.log("(无插件;安装: cospi plugin install <本地.ts|目录|市场名>;商店: cospi plugin market)");
        return;
      }
      for (const p of rows) {
        const src = p.source ? `${p.source.kind}${p.source.version ? `@${p.source.version}` : ""} · ${p.source.ref}` : "builtin";
        console.log(`  ${p.enabled ? "[on ]" : "[off]"} ${(p.name ?? p.module).padEnd(16)} ${((p.permissions ?? []).join(",") || "-").padEnd(20)} ${src}${p.installed ? "" : " (文件缺失)"}`);
      }
      return;
    }
    if (sub === "market") {
      if (flags.reset !== undefined || args[1] === "default") {
        console.log(`market → ${setMarketUrl(stateDir, null)}(已回到内置官方市场)`);
        return;
      }
      if (args[1]) {
        console.log(`market → ${setMarketUrl(stateDir, args[1])}(state/market.json)`);
        return;
      }
      const m = await listMarketplace({ stateDir, from });
      console.log(`market: ${m.url}${m.isDefault ? " (内置官方市场)" : " (state/market.json 切换)"}`);
      const installed = new Set(listPlugins(stateDir).map((p) => p.name));
      for (const p of m.plugins) {
        console.log(`  ${installed.has(p.name) ? "[已装]" : "[   ]"} ${(p.name ?? "").padEnd(16)} ${(p.version ?? "-").padEnd(8)} ${p.description ?? ""}`);
      }
      return;
    }
    if (sub === "install") {
      const spec = args[1];
      if (!spec) throw new Error("用法: cospi plugin install <本地.ts|本地目录|市场插件名> [--from <marketplace.json URL>](市场名缺省走当前商店)");
      for (const r of await installPlugin({ stateDir, spec, from })) {
        for (const w of r.warnings) console.log(`  · ${w}`);
        console.log(`installed ${r.entry.name} → ${r.path}`);
        console.log(`  permissions: ${(r.entry.permissions ?? []).join(",") || "(无——按需在 plugins.json 补)"};重启 daemon 生效`);
      }
      return;
    }
    if (sub === "remove") {
      const r = removePlugin(stateDir, args[1] ?? "");
      if (!r.removed) {
        console.error(`没有插件: ${args[1]}`);
        process.exitCode = 1;
        return;
      }
      console.log(`removed ${args[1]}${r.fileRemoved ? "(文件已删)" : ""};重启 daemon 生效`);
      return;
    }
    if (sub === "enable" || sub === "disable") {
      const done = setEnabled(stateDir, args[1] ?? "", sub === "enable");
      if (!done) {
        console.error(`没有插件: ${args[1]}`);
        process.exitCode = 1;
        return;
      }
      console.log(`${sub}d ${args[1]};重启 daemon 生效`);
      return;
    }
    if (sub === "inspect") {
      const spec = args[1];
      if (!spec) throw new Error("用法: cospi plugin inspect <本地.ts|市场插件名> [--from <marketplace.json URL>]");
      const m = await inspectPlugin({ spec, from, stateDir });
      console.log(`  name        ${m.name}`);
      if (m.version) console.log(`  version     ${m.version}`);
      if (m.description) console.log(`  description ${m.description}`);
      console.log(`  permissions ${m.permissions.join(",") || "-"}(授予清单;装载时硬闸执法)`);
      console.log(`  source      ${m.source}`);
      return;
    }
    console.log("usage: cospi plugin <list|market [url|--reset]|install <spec> [--from url]|remove <name>|enable <name>|disable <name>|inspect <spec> [--from url]>");
    process.exitCode = sub ? 1 : 0;
  } catch (e) {
    console.error("plugin:", String((e as Error)?.message ?? e));
    process.exitCode = 1;
  }
}

switch (cmd) {
  case "create":
  case "init": // 旧名兼容:唯一创建入口是 create(收窄),init 只是别名。
    cmdCreate();
    break;
  case "start":
    await cmdStart(flags);
    break;
  case "stop":
    cmdStop();
    break;
  case "submit":
    await cmdSubmit(positional.join(" "), flags);
    break;
  case "chat":
    await cmdChat(positional.join(" "), flags);
    break;
  case "trigger":
    await cmdTrigger(positional, flags);
    break;
  case "triage":
    cmdTriage(positional, flags);
    break;
  case "ls":
    cmdLs(flags.stage);
    break;
  case "show":
    cmdShow(positional[0] ?? "");
    break;
  case "usage":
    cmdUsage();
    break;
  case "env":
    await cmdEnv(positional, flags);
    break;
  case "assets":
    cmdAssets(positional, flags);
    break;
  case "wiki":
    await cmdWiki(positional.join(" "), flags);
    break;
  case "repo":
    cmdRepo(positional, flags);
    break;
  case "integrate":
    cmdIntegrate(positional, flags);
    break;
  case "cf":
    await cmdCf(positional, flags);
    break;
  case "identity":
    cmdIdentity(positional);
    break;
  case "reconcile":
    cmdReconcile(flags);
    break;
  case "service":
    cmdService(positional, flags);
    break;
  case "curate":
    cmdCurate(positional, flags);
    break;
  case "review":
    cmdReview(positional, flags);
    break;
  case "pending":
    cmdPending();
    break;
  case "hooks":
    cmdHooks(positional);
    break;
  case "doctor":
    cmdDoctor();
    break;
  case "backup":
    cmdBackup(positional[0]);
    break;
  case "restore":
    cmdRestore(positional[0] ?? "", flags.force !== undefined);
    break;
  case "plugin":
    await cmdPlugin(positional, flags);
    break;
  default:
    console.log("usage: cospi init|start|stop|service start|stop|restart|status|logs|install|uninstall|doctor|hooks doctor|curate|review|pending|backup [file]|restore <file> [--force]|submit [--exec external|human] [--caps a,b] [--destructive g]|chat|trigger|ls|show|usage|env <ls|set|rm>|reconcile --settlement f --rate r|wiki|repo|integrate|plugin list|install|remove|enable|disable|inspect|cf health|status|get|identity list>");
    process.exitCode = cmd ? 1 : 0;
}

function cmdAssets(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "ls";
  const store = new LocalAssetStore(join(stateDir, "assets"));
  if (sub === "ls") {
    for (const m of store.list(args[1] ?? "")) {
      console.log(`${m.archived ? "A" : " "} ${m.key}  ${m.size}B  ${m.content_type}  ${m.created_ts}${m.expires_ts ? " → " + m.expires_ts : ""}${m.ticket ? "  [" + m.ticket + "]" : ""}`);
    }
    return;
  }
  if (sub === "put") {
    const key = args[1] ?? "";
    const file = args[2] ?? "";
    if (!key || !file) {
      console.error("用法: cospi assets put <key> <file> [--ticket tkt_x] [--type mime] [--expires ISO]");
      process.exitCode = 1;
      return;
    }
    const m = putFile(store, key, file, { ticket: flags.ticket, contentType: flags.type, expiresTs: flags.expires });
    console.log(`put ${m.key} (${m.size}B ${m.content_type})`);
    return;
  }
  if (sub === "get") {
    const r = store.get(args[1] ?? "");
    if (!r) {
      console.error("无此资产");
      process.exitCode = 1;
      return;
    }
    if (args[2]) {
      writeFileSync(args[2], r.data);
      console.log(`${args[1]} → ${args[2]} (${r.meta.size}B)`);
    } else {
      process.stdout.write(r.data);
    }
    return;
  }
  if (sub === "rm") {
    console.log(store.delete(args[1] ?? "") ? `rm ${args[1]}` : "无此资产");
    return;
  }
  if (sub === "sweep") {
    const policy = {
      archiveAfterDays: Number(flags["archive-days"] ?? DEFAULT_SWEEP.archiveAfterDays),
      deleteAfterDays: Number(flags["delete-days"] ?? DEFAULT_SWEEP.deleteAfterDays),
    };
    const r = store.sweep(policy);
    console.log(`sweep: 归档 ${r.archived} · 删除 ${r.deleted}`);
    return;
  }
  console.error("用法: cospi assets <ls [prefix]|put <key> <file>|get <key> [out]|rm <key>|sweep [--archive-days N] [--delete-days N]>");
  process.exitCode = 1;
}

async function cmdEnv(args: string[], flags: Record<string, string>): Promise<void> {
  // 运行环境变量:只能设不能读(ls 只给残影)。HTTP 优先(单写者),daemon 不在才离线直写。
  const sub = args[0] ?? "ls";
  const port = gwFilePort() ?? readGwPort();
  const token = cliToken();
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
  try {
    if (sub === "ls") {
      const r = await fetch(`http://127.0.0.1:${port}/v1/admin/env`, { headers });
      const body = (await r.json()) as { rows: { key: string; hint: string; updated_ts: string }[] };
      for (const row of body.rows ?? []) console.log(`${row.key.padEnd(28)} ${row.hint}  ${row.updated_ts}`);
      return;
    }
    if (sub === "set") {
      const key = args[1] ?? "";
      const value = flags.value ?? args.slice(2).join(" ");
      if (!key || !value) {
        console.error("用法: cospi env set <KEY> <value>  (或 --value v)");
        process.exitCode = 1;
        return;
      }
      const r = await fetch(`http://127.0.0.1:${port}/v1/admin/env`, { method: "POST", headers, body: JSON.stringify({ key, value }) });
      const body = (await r.json()) as { ok?: boolean; hint?: string; error?: string };
      if (!r.ok) {
        console.error(`env set 失败:${body.error ?? r.status}`);
        process.exitCode = 1;
        return;
      }
      console.log(`${key} = ${body.hint} (已生效)`);
      return;
    }
    if (sub === "rm") {
      const r = await fetch(`http://127.0.0.1:${port}/v1/admin/env?key=${encodeURIComponent(args[1] ?? "")}`, { method: "DELETE", headers });
      console.log(r.ok ? `rm ${args[1]}` : `env rm 失败:${r.status}`);
      return;
    }
    console.error("用法: cospi env <ls|set <KEY> <value>|rm <KEY>>(值只能设不能读)");
    process.exitCode = 1;
  } catch {
    // daemon 不可达:离线直写(此时无其他写者)
    const engine = new Engine(stateDir, { readOnly: sub === "ls" });
    try {
      if (sub === "ls") {
        for (const row of engine.envList()) console.log(`${row.key.padEnd(28)} ${row.hint}  ${row.updated_ts}`);
      } else if (sub === "set" && args[1]) {
        const value = flags.value ?? args.slice(2).join(" ");
        console.log(`${args[1]} = ${engine.envSet(args[1], value).hint} (已生效·offline)`);
      } else if (sub === "rm" && args[1]) {
        engine.envDelete(args[1]);
        console.log(`rm ${args[1]} (offline)`);
      } else {
        console.error("用法: cospi env <ls|set <KEY> <value>|rm <KEY>>");
        process.exitCode = 1;
      }
    } finally {
      engine.db.$client.close();
    }
  }
}

function cmdCreate(): void {
  // issue#13 唯一创建入口:标准目录 manifest + 两棵树(assets=git 仓 / runtime 不进 git)+ 写边界三区。
  if (readManifest(stateDir)) {
    console.error(`cospi create: ${stateDir} 已初始化(${MANIFEST_NAME} 在),拒绝重复创建`);
    process.exit(1);
  }
  mkdirSync(stateDir, { recursive: true });
  ensureGwConfig(gwPath);
  for (const d of TOP_LEVEL_WHITELIST) mkdirSync(join(stateDir, d), { recursive: true });
  mkdirSync(join(stateDir, "workspaces", "_shared"), { recursive: true });
  for (const d of ["assets", "workers"]) mkdirSync(join(stateDir, d), { recursive: true }); // 兼容:daemon 现行约定
  const runtimeRoot = process.env.COSPI_RUNTIME ?? join(stateDir, "runtime");
  const guard = new PathGuard({ home: stateDir, runtime: runtimeRoot });
  ensureRuntime(guard); // runtime 三区:常驻(sessions/logs/cache/wiki)· worktrees/ · tmp/(0700)
  writeAtomic(join(stateDir, MANIFEST_NAME), JSON.stringify(buildManifest("runtime"), null, 2) + "\n");
  writeFileSync(join(stateDir, ".gitignore"), ["runtime/", "workers/", "assets/", "*.secret", "daemon.pid", "daemon.secret", "cospi.db", "cospi.db-*", "sessions/", "logs/"].join("\n") + "\n");
  // 内置插件随包携带 → 标准树 plugins/(白名单);宿主解析树内优先。
  const builtin = join(import.meta.dirname, "..", "builtin");
  let copied = 0;
  if (existsSync(builtin)) {
    const dest = join(stateDir, "plugins");
    mkdirSync(dest, { recursive: true });
    for (const f of readdirSync(builtin)) {
      if (!f.endsWith(".ts")) continue;
      copyFileSync(join(builtin, f), join(dest, f));
      copied++;
    }
  }
  // git 化:assets root 即 git 仓;写后 commit = 配置版本 CAS 起点。
  let gitned = false;
  try {
    execFileSync("git", ["init", "-q"], { cwd: stateDir });
    execFileSync("git", ["add", "-A"], { cwd: stateDir });
    execFileSync("git", ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", "cospi create: 标准目录初始提交"], { cwd: stateDir });
    gitned = true;
  } catch {
    console.log("  git init/commit 未完成(无 git),目录照常就绪");
  }
  console.log(`cospi create → ${stateDir}`);
  console.log(`  manifest: ${MANIFEST_NAME} · 顶层白名单 [${TOP_LEVEL_WHITELIST.join(", ")}] · runtime 不进 git`);
  console.log("  runtime 三区:常驻(sessions/logs/cache/wiki) · worktrees/ · tmp/(0700)");
  if (copied) console.log(`  内置插件 ${copied} 个 → ${join(stateDir, "plugins")}`);
  if (gitned) console.log(`  git 仓就绪,资产版本 ${assetVersion(stateDir).sha}`);
  console.log("下一步:cospi service start 起 daemon → cospi doctor 自检");
}
