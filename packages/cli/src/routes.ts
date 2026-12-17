// daemon HTTP 面(adminRouter):从 main.ts 拆出(单一收口,可测)。
// P0-3 归因出身铁律:identity/user 只来自 ①已验证票面(principalOf)或 ②受信渠道面(legacy 共享票上的
// resolveSender / 门面 person 声明)——自报字段仅 legacy 共享票照旧(存量零变化),其余一概不采信。
// 查看视角 ?person=(MCP 门面 COSPI_MCP_PERSON 每请求带):即使 admin/legacy 也照此收窄(读泄漏收口)。
import { closeSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isEventSource, principalOf, enumerateIgnored, isSensitivePath, isTemplateConfigPath, findSecretText, resolveIgnoredPath, resolveRuntime, type Engine, type TicketRow, type WorkspaceStore, type DriftGuard } from "@cospi/core";
import { issueToken, maskToken, readPrincipals, revokeToken, rotateToken } from "./tokens.ts";
import type { Router } from "@cospi/router";
import {
  DEFAULT_MARKETPLACE_URL, installPlugin, listMarketplace, listPlugins, marketUrl, removePlugin, setEnabled, setMarketUrl,
  addSource, removeSource, setDefaultSource,
} from "@cospi/plugin";

const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MiB(issue#9 P3):与 modelgw 同限

/**
 * issue#36 读口路径校验:逻辑路径先过形状闸(绝对路径与 ".." 段一律拒),再过落点闸——
 * 逐段解析符号链接后必须仍落在 home 或 runtime 根内。清单命中 + 本校验双闸:
 * 绕过清单(伪造 path)与 symlink 逃逸(清单里的链接指向根外)都在此拒,读口不再只信清单。
 * @returns 可安全打开的绝对路径;null=拒绝(调用方按 403/404 处理)
 */
function guardedReadPath(rt: { home: string; runtime: string }, key: string): string | null {
  if (!key || isAbsolute(key) || /^[a-zA-Z]:[\\/]/.test(key)) return null;
  const segs = key.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  if (segs.length === 0 || segs.includes("..")) return null;
  const candidate = resolveIgnoredPath(rt, key);
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return null; // 不存在/悬空链接:没有可读内容
  }
  for (const root of [resolve(rt.home), resolve(rt.runtime)]) {
    let rootReal = root;
    try {
      rootReal = realpathSync(root);
    } catch {
      /* 根不存在:按字面根比较 */
    }
    if (real === rootReal || real.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)) return candidate;
  }
  return null;
}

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

// ---- issue#34 被忽略文件面板:文本日志尾行(尾部窗口 + 行分页,每请求行数上限) ----
const TAIL_MAX_LINES = 500;
const TAIL_WINDOW_BYTES = 4 * 1024 * 1024;

/** 尾行分页:offset=从尾部跳过的行数;windowed=文件超出尾部窗口(totalLines 只数窗口内行)。 */
function tailText(abs: string, limit: number, offset: number): { lines: string[]; totalLines: number; nextOffset: number; eof: boolean; windowed: boolean } {
  const size = statSync(abs).size;
  const windowBytes = Math.min(size, TAIL_WINDOW_BYTES);
  const fd = openSync(abs, "r");
  let text: string;
  try {
    const buf = Buffer.allocUnsafe(windowBytes);
    readSync(fd, buf, 0, windowBytes, size - windowBytes);
    text = buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
  const windowed = windowBytes < size;
  if (windowed) text = text.slice(text.indexOf("\n") + 1); // 窗口首行可能半截,弃掉
  const all = text.split("\n");
  if (all.length && all[all.length - 1] === "") all.pop();
  const end = Math.max(0, all.length - Math.max(0, offset));
  const start = Math.max(0, end - limit);
  return { lines: all.slice(start, end), totalLines: all.length, nextOffset: offset + (end - start), eof: start === 0, windowed };
}

/** 文本判定:头 8KB 见 NUL 即二进制(日志尾行只对文本开放)。 */
function isTextFile(abs: string): boolean {
  const fd = openSync(abs, "r");
  try {
    const head = Buffer.allocUnsafe(Math.min(statSync(abs).size, 8192));
    if (head.length === 0) return true;
    readSync(fd, head, 0, head.length, 0);
    return !head.includes(0);
  } finally {
    closeSync(fd);
  }
}

/** 已验证具名票 → 票面 user(自报作废);legacy 共享票 / 无票 → undefined(自报是否采信见 selfReportTrusted)。 */
function verifiedUser(req: IncomingMessage): string | undefined {
  const p = principalOf(req);
  return p && !p.legacy ? p.user : undefined;
}

/** 受信内部面:仅 legacy 共享票(daemon.secret/COSPI_TOKEN=CLI/渠道 adapter/MCP 门面)。 */
function selfReportTrusted(req: IncomingMessage): boolean {
  return principalOf(req)?.legacy === true;
}

/** 票面 person 声明:受信面照收(resolveSender/门面声明);具名票只认本人,不能替别人声明。 */
function claimedPerson(req: IncomingMessage, raw: Record<string, unknown>): string | undefined {
  const v = typeof raw.person === "string" && raw.person ? raw.person : undefined;
  if (v === undefined) return undefined;
  if (selfReportTrusted(req)) return v;
  const u = verifiedUser(req);
  return u !== undefined && v === u ? u : undefined;
}

/** 查看视角(?person=):admin/legacy 也照此收窄;具名非 admin 票不能借 person 看别人——夹回本人票面。 */
function viewerPerson(req: IncomingMessage, url: URL): string | undefined {
  const q = url.searchParams.get("person");
  if (!q) return undefined;
  const p = principalOf(req);
  if (p && !p.legacy && p.scope !== "admin") return p.user;
  return q;
}

/**
 * issue#18 敏感写口显式声明:每口写明所需 scope 与资源归属,默认拒绝(闸内路由逐口执法)——
 * 伪造 identity / 伪造 executor / 他票 reply / 他页 ACL 全部 403/404,且零 DB 副作用。
 */
const SENSITIVE_WRITE_PORTS: Record<string, { scope: "admin" | "owner"; resource: string }> = {
  "/v1/admin/wiki-acl": { scope: "owner", resource: "wiki 页(workspaces/<person>/ 仅本人;其余仓与 _shared 仅 admin)" },
  "/v1/triage/ask": { scope: "owner", resource: "ticket(仅票主 user/person 或 admin)" },
  "/v1/triage/reply": { scope: "owner", resource: "ticket(仅票主 user/person 或 admin)" },
  "/v1/admin/identity": { scope: "admin", resource: "identity/person(bind 仅本人,admin/legacy 例外)" },
  "/v1/admin/env": { scope: "admin", resource: "env_kv 写" },
  "/v1/admin/plugin": { scope: "admin", resource: "plugins 写" },
  "/v1/exec/claim": { scope: "owner", resource: "executor 身份=token 票面(body 自报名与票面不符=伪造 403)" },
  "/v1/admin/ignored-files/clean": { scope: "admin", resource: "被忽略文件清理(仅 cache/、已终态 tmp/、过期日志、孤立无主)" },
  "/v1/admin/drift/scan": { scope: "admin", resource: "工程目录漂移处置(保底/清理/转 MR)" },
  "/v1/admin/drift/patch": { scope: "admin", resource: "漂移补丁导出(入档保底)" },
  "/v1/admin/drift/propose": { scope: "admin", resource: "漂移转 MR(调 onPropose)" },
  "/v1/trigger": { scope: "admin", resource: "全局触发队列(具名票仅允许 manual)" },
};

/** admin/legacy(受信内部面)判定;具名票一律不算。 */
function isAdminPrincipal(req: IncomingMessage): boolean {
  const p = principalOf(req);
  return !!p && (p.legacy === true || p.scope === "admin");
}

/** issue#18 票据归属闸:admin/legacy 或票主(user/person 相符)才可动人回合;他票 403、查无 404——零副作用。 */
function ticketOwnerGate(engine: Engine, req: IncomingMessage, ticketId: string): { ok: true } | { ok: false; status: 403 | 404; error: string } {
  if (isAdminPrincipal(req)) return { ok: true };
  const t = engine.getTicket(ticketId);
  if (!t) return { ok: false, status: 404, error: "no such ticket (for this principal)" };
  const caller = verifiedUser(req);
  if (caller !== undefined && (t.user === caller || t.person === caller)) return { ok: true };
  return { ok: false, status: 403, error: `ticket write denied: ${SENSITIVE_WRITE_PORTS["/v1/triage/reply"]?.resource}` };
}

// issue#67:会话级在途 chat 取消表(/v1/chat/cancel 命中即 abort 对应上游调用)。
const chatAborts = new Map<string, AbortController>();
// issue#68:单插件热重载口(开发期;daemon 侧回调由 cmdStart 注入,路由只做鉴权转发)。
let pluginReloader: ((name: string) => Promise<boolean>) | undefined;
export function setPluginReloader(fn: (name: string) => Promise<boolean>): void {
  pluginReloader = fn;
}
export async function adminRouter(engine: Engine, router: Router | undefined, req: IncomingMessage, res: ServerResponse, url: URL, workspace?: () => { store: WorkspaceStore; close: () => void }, drift?: DriftGuard): Promise<boolean> {
  if (req.method === "POST" && url.pathname === "/v1/plugin/reload") {
    const body = (await readReqBody(req).then((b) => JSON.parse(b.toString("utf8"))).catch(() => ({}))) as { name?: unknown };
    const name = typeof body.name === "string" ? body.name : "";
    if (!pluginReloader) { sendJson(res, 400, { error: "reload 面未接线(daemon bug)" }); return true; }
    if (!name) { sendJson(res, 400, { error: "缺 name" }); return true; }
    const ok = await pluginReloader(name).catch((e: unknown) => { sendJson(res, 500, { error: String(e instanceof Error ? e.message : e).slice(0, 160) }); return null; });
    if (ok !== null) sendJson(res, 200, { ok });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/cancel") {
    // issue#67:取消在途 chat(会话级 abort;路由端同步中断上游调用,不只断客户端连接)。
    let cbody: { session?: unknown } = {};
    try {
      cbody = JSON.parse((await readReqBody(req)).toString("utf8")) as { session?: unknown };
    } catch {
      /* 空体按 default 处理 */
    }
    const ckey = typeof cbody.session === "string" && cbody.session ? cbody.session : "default";
    const ctrl = chatAborts.get(ckey);
    if (ctrl) ctrl.abort();
    engine.recordEvent({ source: "channel", kind: "chat.cancel", key: ckey, text: `chat 会话取消:${ckey}` });
    sendJson(res, 200, { ok: true, cancelled: !!ctrl });
    return true;
  }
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
    // P0-3:已验证票面 user 强制(自报作废);legacy 受信渠道面自报照旧;无票不采信自报。
    let user = verifiedUser(req) ?? (selfReportTrusted(req) ? str(raw.user) : undefined) ?? "local";
    let person = claimedPerson(req, raw);
    const ident = raw.identity as { provider?: unknown; external_id?: unknown } | undefined;
    if (selfReportTrusted(req) && typeof ident?.provider === "string" && typeof ident?.external_id === "string") {
      // §33.4 翻译归插件、映射归中心(受信渠道 resolveSender 入站):未知身份先落账(降权),命中映射才换 person。
      engine.identityNote(ident.provider, ident.external_id, "chat");
      const pid = engine.resolvePerson(ident.provider, ident.external_id);
      if (pid) {
        person = pid;
        user = pid; // 受信渠道面:IM 自报 user 由 person 顶替
      }
    }
    const sessionKey = str(raw.session) ?? "default";
    const ctrl = new AbortController();
    chatAborts.set(sessionKey, ctrl);
    try {
      const r = await router.chat(
        { session: sessionKey, user, channel: str(raw.channel) ?? "chat", person },
        message,
        ctrl.signal,
      );
      sendJson(res, 200, r);
    } catch (e) {
      if (ctrl.signal.aborted) sendJson(res, 499, { error: "cancelled" });
      else sendJson(res, 502, { error: e instanceof Error ? e.message : String(e) });
    } finally {
      chatAborts.delete(sessionKey);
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
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    // P0-3 person 出身 = resolvePerson(identity) ?? body person,同样只走受信面/本人。
    let person = claimedPerson(req, raw);
    const ident = raw.identity as { provider?: unknown; external_id?: unknown } | undefined;
    if (selfReportTrusted(req) && typeof ident?.provider === "string" && typeof ident?.external_id === "string") {
      engine.identityNote(ident.provider, ident.external_id, "submit");
      person = engine.resolvePerson(ident.provider, ident.external_id) ?? person;
    }
    const r = engine.submit({
      text, user: verifiedUser(req) ?? (selfReportTrusted(req) ? str(raw.user) : undefined), channel: str(raw.channel), alias: str(raw.alias),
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
      // P0-3 所有权:具名票只许绑本人(person 与票面不符 → 403 + identity.bind_forbidden 留痕);admin/legacy 例外。
      const r = engine.claimBind(str(raw.code), str(raw.person), {
        caller: p && !p.legacy ? p.user : undefined,
        admin: !!p && (p.legacy || p.scope === "admin"),
      });
      sendJson(res, r.ok ? 200 : r.forbidden ? 403 : 400, r);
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
    if (source !== "manual" && !isAdminPrincipal(req)) {
      sendJson(res, 403, { error: `trigger source denied: ${SENSITIVE_WRITE_PORTS["/v1/trigger"]?.resource}` });
      return true;
    }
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
    // P0-3:executor 出身同 claim(已验证票面优先;legacy 自报)。
    const executor = verifiedUser(req) ?? (selfReportTrusted(req) ? url.searchParams.get("executor") ?? undefined : undefined);
    sendJson(res, 200, { tasks: engine.execPoll(caps, Number(url.searchParams.get("limit") ?? "5"), executor) });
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
    // issue#18 执行体身份绑定 token,不接受 body executor 覆盖:具名票自报名与票面不符=伪造 → 403 零副作用;
    // legacy 受信渠道面自报照旧并留痕 self_reported(存量零变化)。
    const verified = verifiedUser(req);
    const selfReportedExec = str(raw.executor);
    if (verified !== undefined && selfReportedExec !== undefined && selfReportedExec !== verified) {
      sendJson(res, 403, { ok: false, error: `executor forgery refused: ${SENSITIVE_WRITE_PORTS["/v1/exec/claim"]?.resource}` });
      return true;
    }
    const executor = verified ?? (selfReportTrusted(req) ? selfReportedExec : undefined) ?? "anon";
    const r = engine.execClaim(
      executor,
      String(raw.ticket_id ?? ""), caps,
      typeof raw.ttl_ms === "number" && raw.ttl_ms > 0 ? raw.ttl_ms : undefined,
      { selfReported: verified === undefined && selfReportedExec !== undefined },
    );
    if (r.ok) {
      // P0-5:claim 随租约发 worker 票面(scope 只到任务面)——执行体此后不再持宽票(daemon.secret 只归 CLI/面板/admin)。
      sendJson(res, 200, { ...r, token: engine.mintWorkerToken(executor, r.leaseId) });
    } else {
      sendJson(res, 409, r);
    }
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
    // P0-3 所有权:租约只许其 executor(已验证)心跳。
    const r = engine.execHeartbeat(String(raw.lease_id ?? ""), undefined, { caller: verifiedUser(req) });
    if (!r.ok && "forbidden" in r && r.forbidden) {
      sendJson(res, 403, { ok: false, error: "lease ownership mismatch (see exec.lease_forbidden event)" });
      return true;
    }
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
    // P0-3 所有权:回写必须来自该租约的 executor(已验证)——不符 403 + exec.report_forbidden 留痕,不静默。
    const r = engine.execReport(String(raw.lease_id ?? ""), raw.ok !== false, {
      result: typeof raw.result === "string" ? raw.result : undefined,
      error: typeof raw.error === "string" ? raw.error : undefined,
      usage,
    }, { caller: verifiedUser(req) });
    if (!r.ok && r.rejected === "forbidden") {
      sendJson(res, 403, { ok: false, error: "lease ownership mismatch (see exec.report_forbidden event)" });
      return true;
    }
    sendJson(res, r.ok ? 200 : 409, r.ok ? r : { ...r, error: "late report rejected (see exec.late_report event)" });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/usage") {
    // chat scope 只见本人;admin/legacy 可看全量或指定 user;?person= 收窄到该人(admin/legacy 也照收口)。
    const p = principalOf(req);
    let user = verifiedUser(req);
    if (p && (p.scope === "admin" || p.legacy)) {
      const q = url.searchParams.get("user");
      if (q) user = q;
    }
    const person = viewerPerson(req, url);
    if (person) user = person;
    sendJson(res, 200, { rows: engine.usageSummary(user ?? undefined) });
    return true;
  }
  if (req.method === "POST" && (url.pathname === "/v1/triage/ask" || url.pathname === "/v1/triage/reply")) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    // issue#18 敏感写口:admin/legacy 或票主才可动人回合;他票 403、查无 404——零副作用。
    const gate = ticketOwnerGate(engine, req, String(raw.ticket_id ?? ""));
    if (!gate.ok) {
      sendJson(res, gate.status, { error: gate.error });
      return true;
    }
    if (url.pathname === "/v1/triage/ask") {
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
    // issue#18 敏感写口:admin/legacy 或页主(workspaces/<caller>/ 本人页)才可改 ACL;他人页/_shared/普通仓=403 零副作用。
    const repo = target.slice(0, slash);
    const pagePath = target.slice(slash + 1);
    if (!isAdminPrincipal(req)) {
      const caller = verifiedUser(req);
      const own = caller !== undefined && repo === "workspaces" && pagePath.startsWith(`${caller}/`);
      if (!own) {
        sendJson(res, 403, { error: `wiki-acl denied: ${SENSITIVE_WRITE_PORTS["/v1/admin/wiki-acl"]?.resource}` });
        return true;
      }
    }
    engine.wiki.setAcl(repo, pagePath, acl);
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
          const from = typeof raw.from === "string" && raw.from ? raw.from : undefined; // CLI --from 透传:不传=默认源
          const rs = await installPlugin({ stateDir: sd, spec: name, from });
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
        // 市场源登记(CLI `cospi plugin source …` 走这条,与离线直写同一实现):源名/URL 都在 daemon 侧校验。
        if (op === "source-add") {
          const url = String(raw.url ?? "");
          if (!name || !url) {
            sendJson(res, 400, { error: "name and url required" });
            return true;
          }
          sendJson(res, 200, { ok: true, source: addSource(sd, name, url).url });
          return true;
        }
        if (op === "source-remove") {
          sendJson(res, 200, { ok: true, removed: removeSource(sd, name) });
          return true;
        }
        if (op === "source-use") {
          try {
            setDefaultSource(sd, name);
          } catch (e) {
            sendJson(res, 404, { error: String(e instanceof Error ? e.message : e) });
            return true;
          }
          sendJson(res, 200, { ok: true, default: name });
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
    const person = viewerPerson(req, url);
    const rows: TicketRow[] = engine.listTickets(stage).filter((t) =>
      (person === undefined || t.person === person || t.visibility === "public") &&
      (!own || t.user === tp!.user || t.person === tp!.user));
    sendJson(res, 200, { tickets: rows });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/ticket") {
    const tp = principalOf(req);
    const person = viewerPerson(req, url);
    const show = engine.ticketShow(url.searchParams.get("id") ?? "");
    const t = show.ticket;
    const visible = !!t &&
      (person === undefined || t.person === person || t.visibility === "public") &&
      (!tp || tp.scope === "admin" || tp.legacy === true || t.user === tp.user || t.person === tp.user);
    if (!visible) {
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
    // ?person= 即收窄(含 admin/legacy):门面每请求带人,不再全量漏私有页。
    const person = viewerPerson(req, url);
    const wall = person === undefined && !!wp && (wp.scope === "admin" || wp.legacy === true);
    const repo = url.searchParams.get("repo") ?? undefined;
    const src = url.searchParams.get("source") ?? undefined;
    sendJson(res, 200, { query: q, hits: engine.wiki.search(q, { repo, limit: Number(url.searchParams.get("limit") ?? "20"), person: person ?? wp?.user, all: wall, source: src }) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/tree") {
    const wp = principalOf(req);
    const person = viewerPerson(req, url);
    const wall = person === undefined && !!wp && (wp.scope === "admin" || wp.legacy === true);
    sendJson(res, 200, { repos: engine.wiki.tree({ person: person ?? wp?.user, all: wall }) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/page") {
    const repo = url.searchParams.get("repo") ?? "";
    const path = url.searchParams.get("path") ?? "";
    const wp = principalOf(req);
    // 与 search/tree 同闸(?person= 收窄):清单收窄了正文照给=泄漏原样在。
    const person = viewerPerson(req, url);
    const wall = person === undefined && !!wp && (wp.scope === "admin" || wp.legacy === true);
    if (!engine.wiki.viewable(repo, path, person ?? wp?.user, wall)) {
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
  if (url.pathname === "/v1/admin/tokens") {
      // issue#77 凭据即身份:发新/轮换/作废票面(principals.json;admin 专属,fail-closed)。单写者=daemon 命令面,
      // 离线走 cospi token 的锁直写同语义;动作一律入 domain_events(token.issued|rotated|revoked)可审计。
      if (!isAdminPrincipal(req)) {
        sendJson(res, 403, { error: "token 管理仅 admin(凭据即身份:admin token=管理员)" });
        return true;
      }
      const tk = { read: readPrincipals, mask: maskToken, issue: issueToken, rotate: rotateToken, revoke: revokeToken };
      if (req.method === "GET") {
        sendJson(res, 200, Object.entries(tk.read(engine.stateDir)).map(([t, d]) => ({ token: tk.mask(t), user: d.user, scope: d.scope ?? "chat" })));
        return true;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "GET/POST required" });
        return true;
      }
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON body" });
        return true;
      }
      const action = raw.action === "rotate" ? "rotate" : raw.action === "revoke" ? "revoke" : "issue";
      const who = typeof raw.who === "string" ? raw.who : "";
      const out =
        action === "rotate"
          ? tk.rotate(engine.stateDir, who)
          : action === "revoke"
            ? tk.revoke(engine.stateDir, who)
            : tk.issue(engine.stateDir, { user: who, scope: (raw.scope as "admin" | "panel" | "chat" | "worker" | undefined) ?? "chat", ...(typeof raw.hard_cny === "number" ? { hard_cny: raw.hard_cny } : {}), ...(typeof raw.soft_cny === "number" ? { soft_cny: raw.soft_cny } : {}) });
      if (!out) {
        sendJson(res, 404, { error: "无匹配凭据(who=用户名或旧票)" });
        return true;
      }
      engine.emit(out.event, `user:${out.user}`, { scope: out.scope, revoked: out.revoked ?? null, by: verifiedUser(req) ?? "admin" });
      sendJson(res, 201, out);
      return true;
    }
    if (url.pathname === "/v1/admin/workspace/curate" || url.pathname === "/v1/admin/workspace/review") { // issue#26(a) 工作区写收口 daemon 命令面(单写者);归属:curate 只以本人 person 提审,review=本人自审或 admin/legacy。
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "POST required" });
      return true;
    }
    if (!workspace) {
      sendJson(res, 503, { error: "workspace store unavailable" });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const admin = isAdminPrincipal(req);
    const caller = verifiedUser(req);
    const { store, close } = workspace();
    try {
      if (url.pathname === "/v1/admin/workspace/curate") {
        const person = claimedPerson(req, raw) ?? (!admin ? caller : undefined);
        if (!person) {
          sendJson(res, admin ? 400 : 403, { error: admin ? "person required" : "curate 只能以本人 person(admin/legacy 例外)" });
          return true;
        }
        const id = store.curate(person, {
          kind: raw.kind === "knowledge" ? "knowledge" : "memory",
          path: str(raw.path) ?? "",
          content: str(raw.content) ?? "",
          summary: str(raw.summary),
          tags: str(raw.tags),
        });
        sendJson(res, 201, { ok: true, id });
        return true;
      }
      const id = str(raw.id) ?? "";
      const decision = raw.decision === "reject" ? "reject" : raw.decision === "approve" ? "approve" : undefined;
      if (!id || !decision) {
        sendJson(res, 400, { error: "id 与 decision(approve|reject) required" });
        return true;
      }
      const row = store.pending().find((r) => r.id === id) ?? store.stuck().find((r) => r.id === id);
      if (!admin) {
        if (caller === undefined || (row && row.person_id !== caller)) {
          sendJson(res, 403, { error: "review 只能审本人 pending(admin/legacy 例外)" });
          return true;
        }
      }
      const ok = store.review(id, decision, str(raw.by) ?? caller ?? "admin");
      sendJson(res, ok ? 200 : 409, ok ? { ok: true } : { ok: false, error: "不可审(已拒/查无;卡壳状态可重试)" });
      return true;
    } catch (e) {
      sendJson(res, 500, { error: String((e as Error)?.message ?? e) });
      return true;
    } finally {
      close();
    } }
  if (req.method === "GET" && url.pathname === "/v1/admin/workspace/pending") {
    if (!workspace) {
      sendJson(res, 503, { error: "workspace store unavailable" });
      return true;
    }
    const { store, close } = workspace();
    try {
      const admin = isAdminPrincipal(req);
      const person = viewerPerson(req, url) ?? verifiedUser(req);
      const rows = [...store.pending(), ...store.stuck()].filter((r) => admin || person === undefined || r.person_id === person);
      sendJson(res, 200, { rows });
      return true;
    } finally {
      close();
    }
  }
  // ---- issue#34 被忽略文件面板(枚举/日志尾行/下载/清理) + drift 端点(scan/patch 导出/propose 转 MR) ----
  if (url.pathname === "/v1/admin/ignored-files") {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" });
      return true;
    }
    if (!isAdminPrincipal(req)) {
      sendJson(res, 403, { error: "ignored-files denied: admin/legacy required" });
      return true;
    }
    sendJson(res, 200, enumerateIgnored(resolveRuntime(engine.stateDir), { ticketStage: (id) => engine.getTicket(id)?.stage }));
    return true;
  }
  if (req.method === "GET" && (url.pathname === "/v1/admin/ignored-files/tail" || url.pathname === "/v1/admin/ignored-files/download")) {
    if (!isAdminPrincipal(req)) {
      sendJson(res, 403, { error: "ignored-files denied: admin/legacy required" });
      return true;
    }
    const key = url.searchParams.get("path") ?? "";
    // 敏感红线:daemon.secret/*.secret/principals.json/oauth.json/私钥/库原始文件——预览/下载一律拒,先于清单校验(探测也拒)。
    if (isSensitivePath(key)) {
      sendJson(res, 403, { error: "敏感红线文件,预览/下载一律拒绝(daemon.secret/*.secret/principals.json/oauth.json/私钥/库原始文件)" });
      return true;
    }
    const ctx = resolveRuntime(engine.stateDir);
    const entry = enumerateIgnored(ctx, { ticketStage: (id) => engine.getTicket(id)?.stage }).files.find((f) => f.path === key);
    if (!entry) {
      sendJson(res, 404, { error: "不在被忽略文件清单内" });
      return true;
    }
    const abs = guardedReadPath(ctx, key);
    if (abs === null) {
      // 清单里有这个名字但落点不可读:要么形状不合法(绝对路径/.. 段),要么经符号链接出根。零副作用拒绝。
      sendJson(res, 403, { error: "路径不可读(形状不合法或经符号链接出根)" });
      return true;
    }
    // 模板类(.env.example 等)按文件名放行,但误填真凭据时同样拒预览/下载(issue#42:文件名豁免≠内容豁免)。
    // 读不动=不知道内容安不安全,同样 fail-closed 拒绝,不拿「读到了 403 之外的结果」当放行。
    let templateRisky = false;
    if (isTemplateConfigPath(key)) {
      try {
        templateRisky = findSecretText(readFileSync(abs, "utf8")).length > 0;
      } catch {
        templateRisky = true;
      }
    }
    if (templateRisky) {
      sendJson(res, 403, { error: "模板类文件含明文凭据特征,预览/下载拒绝(改走 env: 引用)" });
      return true;
    }
    if (url.pathname === "/v1/admin/ignored-files/tail") {
      if (!isTextFile(abs)) {
        sendJson(res, 400, { error: "非文本文件,尾行查看拒绝" });
        return true;
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), TAIL_MAX_LINES);
      const offset = Math.max(Number(url.searchParams.get("offset") ?? 0) || 0, 0);
      sendJson(res, 200, { path: key, ...tailText(abs, limit, offset) });
      return true;
    }
    // 下载:只放非敏感制品(artifacts);其余分类一律 403。
    if (entry.category !== "artifacts") {
      sendJson(res, 403, { error: "只可下载非敏感制品(分类 artifacts)" });
      return true;
    }
    const buf = readFileSync(abs);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(buf.length),
      "content-disposition": `attachment; filename="${basename(key).replace(/"/g, "")}"`,
    });
    res.end(buf);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/ignored-files/clean") {
    if (!isAdminPrincipal(req)) {
      sendJson(res, 403, { error: `ignored-files clean denied: ${SENSITIVE_WRITE_PORTS["/v1/admin/ignored-files/clean"]?.resource}` });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const paths = Array.isArray(raw.paths) ? raw.paths.map(String) : [];
    const ctx = resolveRuntime(engine.stateDir);
    const byPath = new Map(enumerateIgnored(ctx, { ticketStage: (id) => engine.getTicket(id)?.stage }).files.map((f) => [f.path, f]));
    const deleted: { path: string; bytes: number }[] = [];
    const rejected: { path: string; reason: string }[] = [];
    for (const key of paths) {
      const entry = byPath.get(key);
      // 只删清单内安全可删项(cache/、已终态 tmp/、过期日志、孤立无主);敏感红线与业务文件一律拒。
      if (!entry) {
        rejected.push({ path: key, reason: "不在被忽略文件清单内,不删" });
        continue;
      }
      if (!entry.deletable) {
        rejected.push({ path: key, reason: entry.reason ?? "非安全可删项" });
        continue;
      }
      rmSync(resolveIgnoredPath(ctx, key), { force: true });
      deleted.push({ path: key, bytes: entry.size });
    }
    sendJson(res, 200, { ok: true, deleted, rejected, freed_bytes: deleted.reduce((n, d) => n + d.bytes, 0) });
    return true;
  }
  if (url.pathname === "/v1/admin/drift/scan" || url.pathname === "/v1/admin/drift/patch" || url.pathname === "/v1/admin/drift/propose") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "POST required" });
      return true;
    }
    if (!isAdminPrincipal(req)) {
      sendJson(res, 403, { error: `drift op denied: ${SENSITIVE_WRITE_PORTS[url.pathname]?.resource}` });
      return true;
    }
    if (!drift) {
      sendJson(res, 503, { error: "drift guard 未接线(装配点由调度者接线)" });
      return true;
    }
    if (url.pathname === "/v1/admin/drift/scan") {
      sendJson(res, 200, { ok: true, ...drift.scan() });
      return true;
    }
    if (url.pathname === "/v1/admin/drift/patch") {
      sendJson(res, 200, drift.exportPatch());
      return true;
    }
    sendJson(res, 200, drift.propose());
    return true;
  }
  return false;
}
