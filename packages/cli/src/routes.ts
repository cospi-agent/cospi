// daemon HTTP 面(adminRouter):从 main.ts 拆出(单一收口,可测)。
// P0-3 归因出身铁律(issue#157 收紧):identity/user 只来自 ①已验证票面(principalOf)或 ②受信渠道面(legacy 共享票上的
// resolveSender/identity 映射)——自报 person 一律不采信(person 只认票面/verified);自报 user 仅 legacy 共享票照旧。
// 查看视角 ?person=:admin/legacy 可收窄;具名非 admin 夹回本人;无票不采信(读泄漏收口)。
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isEventSource, isPrincipal, isSharedTicket, isAdmin, viewScopeOf, visibleTo, operableTo, READ_ALL_RESOURCE, READ_PERSON_PREFIX, OP_PERSON_PREFIX, normalizeGrantSubject, principalOf, enumerateIgnored, isSensitivePath, isTemplateConfigPath, findSecretText, resolveIgnoredPath, resolveRuntime, schema, eq, and, or, desc, sql, inArray, count, gte, lt, resolveRoute, parseChatConfig, parseOutputConfig, resolveChannelOutput, listFormatsForChannel, getFormatForChannel, Grants, ResourceResolver, importGrantsText, loadResources, formatTrigger, triggerChannel, triggerUser, type ChatConfig, type Engine, type TicketRow, type OutputConfig, type WorkspaceStore, type DriftGuard, type OtlpConfig, type RoutesConfig } from "@cospi/core";
import { checkPrincipal, issueToken, maskToken, readPrincipals, revokeScopeForUser, revokeToken, rotateToken, requestMode, canRequestScope, readTokenRequests, writeTokenRequests, tokenByLabel, TOKEN_TTL_HOURS, cookieMaxAgeSeconds, type TokenScope } from "./tokens.ts";
import { exportEmployee, importEmployee } from "./employeestore.ts";
import { OPENAPI_SPEC } from "./openapi.ts";
import { findSkillEntry, listSkillEntries, type SkillScope } from "./skills.ts";
import { dirHash } from "./skillstore.ts";
import type { ChatReply, Router } from "@cospi/router";
import { isGreeting, onboardText, fallbackText } from "@cospi/router";
import { registryView } from "@cospi/webview";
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

/** issue#148 A 路:skill bundle 文件集(相对 bundle 根 → bytes)。
 *  目录形(basename=SKILL.md):根=该 SKILL.md 所在目录,递归收常规文件;单文件形:根=该文件本尊。
 *  符号链接一律不收(逃逸面,与 skillstore.fetchSkillFiles 同口径)。 */
function skillBundleFiles(skillsDir: string, entryPath: string): { files: Map<string, Buffer> } | undefined {
  const files = new Map<string, Buffer>();
  const add = (absPath: string, rel: string): void => {
    try {
      if (!lstatSync(absPath).isFile()) return; // 符号链接/目录/设备:不收
      files.set(rel, readFileSync(absPath));
    } catch {
      /* 读不到=不收 */
    }
  };
  if (basename(entryPath).toLowerCase() !== "skill.md") {
    const rel = relative(skillsDir, entryPath).split(sep).join("/");
    if (rel === "" || rel.startsWith("..")) return undefined;
    add(entryPath, basename(entryPath));
    return files.size > 0 ? { files } : undefined;
  }
  const walk = (dir: string, prefix: string): void => {
    try {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          walk(join(dir, ent.name), rel);
          continue;
        }
        if (ent.isFile()) add(join(dir, ent.name), rel);
      }
    } catch {
      /* 目录不可读 → 该支不收 */
    }
  };
  walk(dirname(entryPath), "");
  return files.size > 0 ? { files } : undefined;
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

// ---- issue#87 观测面(A1 全链 trace / A2 调用归因 / C1 effect 队列)共用小工具 ----

/** 时间线一行摘要:长文本截断(明细别进 summary)。 */
function snip(s: string, n = 160): string {
  return s.length <= n ? s : s.slice(0, n) + "…";
}

/** JSON 列读回:坏档原样回字符串,不当错误。 */
function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** 观测面出口脱敏:回包字符串叶子逐个过 vault.redact(与 engine.scrubOut 同口径)——凭据/派生形式不出进程。 */
function scrubDeep(engine: Engine, v: unknown): unknown {
  if (typeof v === "string") return engine.vault.redact(v).text;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(engine, x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(engine, x)]));
  return v;
}

// ---- issue#87 观测收尾(A5 OTLP 配置面板化 / B1 用量趋势对比 / B2 两本账对账 / C3 全局搜索)----

/** OTLP 三流(DESIGN §8:独立成败、各自游标,失败不拖垮 daemon)。 */
const OTLP_STREAMS = ["traces", "metrics", "logs"] as const;
type OtlpStream = (typeof OTLP_STREAMS)[number];

/** issue#87 A5:单流发送状态(otlp.status.json 侧车——daemon 每轮 flush 记一笔,面板读出失败计数/最近成功)。 */
export interface OtlpStreamSendState {
  /** 最近一轮 flush 结果串(sent N … / error: … / skipped / busy) */
  result: string | null;
  /** 累计失败轮数(仅 error 轮 +1;sent/busy/skipped 不动) */
  failures: number;
  /** 最近一次成功发送时刻 */
  last_success: string | null;
  /** 最近一次失败原因(成功不清除,排障看最后炸点;固定格式串,零凭据) */
  last_error: string | null;
  /** 最近一次记录时刻 */
  last_ts: string | null;
}
export type OtlpSendStatus = Record<OtlpStream, OtlpStreamSendState>;

const OTLP_STATUS_FILE = "otlp.status.json";

function emptySendState(): OtlpStreamSendState {
  return { result: null, failures: 0, last_success: null, last_error: null, last_ts: null };
}

/** 读出库状态侧车(缺档/坏档=空态,不当错误)。 */
function readOtlpSendStatus(stateDir: string): OtlpSendStatus {
  const out: OtlpSendStatus = { traces: emptySendState(), metrics: emptySendState(), logs: emptySendState() };
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, OTLP_STATUS_FILE), "utf8")) as Partial<Record<OtlpStream, OtlpStreamSendState>>;
    for (const s of OTLP_STREAMS) if (raw[s]) out[s] = { ...emptySendState(), ...raw[s] };
  } catch { /* 缺档/坏档=空态 */ }
  return out;
}

/**
 * issue#87 A5:记录一轮 OTLP flush 结果(daemon tick 调用;GET /v1/admin/otlp/status 读出)。
 * 写侧车 best-effort:失败吞掉只记 stderr,绝不影响 flush 语义/三流独立成败/daemon 生命周期(DESIGN §8 不变量)。
 */
export function recordOtlpFlush(stateDir: string, result: { traces: string; metrics: string; logs: string }): void {
  try {
    const cur = readOtlpSendStatus(stateDir);
    const ts = new Date().toISOString();
    for (const s of OTLP_STREAMS) {
      const r = result[s] ?? "";
      const st = cur[s];
      st.result = r;
      st.last_ts = ts;
      if (r.startsWith("error")) {
        st.failures += 1;
        st.last_error = r;
      } else if (r.startsWith("sent")) {
        st.last_success = ts;
      }
      // busy/skipped:本轮未真发,不动成败面
    }
    const p = join(stateDir, OTLP_STATUS_FILE);
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify(cur));
    renameSync(tmp, p);
  } catch (e) {
    console.error("otlp status 侧车写入失败(best-effort,不影响出库):", String(e).slice(0, 120));
  }
}

/** otlp.json 读回(缺=未配置;坏档显式报 parse_error,不当 500)。 */
function readOtlpConfigFile(stateDir: string): { exists: boolean; raw: OtlpConfig | null; parse_error: string | null } {
  const p = join(stateDir, "otlp.json");
  if (!existsSync(p)) return { exists: false, raw: null, parse_error: null };
  try {
    return { exists: true, raw: JSON.parse(readFileSync(p, "utf8")) as OtlpConfig, parse_error: null };
  } catch (e) {
    return { exists: true, raw: null, parse_error: String((e as Error)?.message ?? e).slice(0, 120) };
  }
}

/** issue#87 A5 生效语义=真:daemon 启动时载入 otlp.json,面板改完**重启 daemon 生效**——不静默假装已生效。 */
const OTLP_RESTART_NOTE = "配置已写入 otlp.json(daemon 启动时载入):重启 daemon 生效。";

/** 配置回显面:headers 只回键名(脱敏红线:凭据值不出进程);effective/note 说清生效语义。 */
function otlpConfigView(cfg: { exists: boolean; raw: OtlpConfig | null; parse_error: string | null }): Record<string, unknown> {
  const raw = cfg.raw;
  return {
    configured: !!raw && typeof raw.endpoint === "string" && raw.endpoint !== "" && raw.enabled !== false,
    config: raw
      ? {
          enabled: raw.enabled !== false,
          endpoint: raw.endpoint ?? "",
          service_name: raw.service_name ?? "cospi",
          interval_s: raw.interval_s ?? 60,
          traces: raw.traces !== false,
          metrics: raw.metrics !== false,
          logs: raw.logs !== false,
        }
      : null,
    header_keys: raw?.headers ? Object.keys(raw.headers) : [],
    parse_error: cfg.parse_error,
    effective: "restart",
    note: OTLP_RESTART_NOTE,
  };
}

/** otlp.cursor.json 读回(issue#90 同款迁移口径:旧版 tkt 不是 stage_history 水位,按 0 算)。 */
function readOtlpCursor(stateDir: string): { ev: number; tkt: number; v: number } {
  try {
    const c = JSON.parse(readFileSync(join(stateDir, "otlp.cursor.json"), "utf8")) as { ev?: number; tkt?: number; v?: number };
    return c.v === 2 ? { ev: c.ev ?? 0, tkt: c.tkt ?? 0, v: 2 } : { ev: c.ev ?? 0, tkt: 0, v: 2 };
  } catch {
    return { ev: 0, tkt: 0, v: 2 };
  }
}

/** issue#87 B1/B2:本地自然日界(engine.dayCost 同口径:本地零点切;#95 趋势同一日界,ts 存 UTC ISO 归本地日)。 */
function localDayOf(ts: string): string | null {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 本地今天零点 ± offset 天(偏移走本地日历日)。 */
function localMidnight(offsetDays: number): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
}

/** 用量聚合值(B1/B2 通用)。 */
interface UsageFig {
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

function emptyFig(): UsageFig {
  return { calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 };
}

function addFig(a: UsageFig, calls: number, tokens_in: number, tokens_out: number, cost: number): void {
  a.calls += calls;
  a.tokens_in += tokens_in;
  a.tokens_out += tokens_out;
  a.cost += cost;
}

/** 台账窗口行(比较/对账共用;alias=票面 model_alias,无票行回退 model_id)。 */
interface UsageWindowRow {
  ts: string;
  basis: string;
  /** issue#321:账行票面主体①=trigger(哪来);身份段经 triggerUser 取(下方 dimKey 同口径)。 */
  trigger: string | null;
  /** issue#321:账行票面主体②=consumer(为谁)。 */
  consumer: string | null;
  purpose: string | null;
  model_class: string | null;
  alias: string | null;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

function fetchUsageWindow(engine: Engine, startIso: string, endIso: string): UsageWindowRow[] {
  return engine.db
    .select({
      ts: schema.usageLedger.ts,
      basis: sql<string>`COALESCE(${schema.usageLedger.basis},'settled')`,
      trigger: schema.usageLedger.trigger,
      consumer: schema.usageLedger.consumer,
      purpose: schema.usageLedger.purpose,
      model_class: schema.usageLedger.model_class,
      alias: sql<string>`COALESCE(${schema.ticket.model_alias}, ${schema.usageLedger.model_id})`,
      calls: sql<number>`1`,
      tokens_in: sql<number>`COALESCE(${schema.usageLedger.tokens_in},0)`,
      tokens_out: sql<number>`COALESCE(${schema.usageLedger.tokens_out},0)`,
      cost: sql<number>`COALESCE(${schema.usageLedger.cost},0)`,
    })
    .from(schema.usageLedger)
    .leftJoin(schema.ticket, eq(schema.usageLedger.ticket, schema.ticket.id))
    .where(and(gte(schema.usageLedger.ts, startIso), lt(schema.usageLedger.ts, endIso)))
    .all() as unknown as UsageWindowRow[];
}

function intParam(url: URL, key: string, def: number, min: number, max: number): number {
  const v = Number(url.searchParams.get(key) ?? def);
  return Number.isFinite(v) ? Math.min(Math.max(Math.floor(v), min), max) : def;
}


/** 配对/认领码限流(P1 红线):6 位数字=10 万空间/300s,且这些口在 AuthGate.exempt(跳 auth.check 连 Origin 一起跳)。
 *  每码 60s 窗口内失败 5 次=烧码(回 401 与错码同形,不给爆破者「码存在」的反馈);只在失败时计次。 */
const codeAttempts = new Map<string, { n: number; until: number }>();
function codeSpent(code: string): boolean {
  const hit = codeAttempts.get(code);
  if (!hit) return false;
  if (hit.until <= Date.now()) {
    codeAttempts.delete(code);
    return false;
  }
  return hit.n >= 5;
}
function codeTried(code: string): void {
  if (codeAttempts.size > 1024) codeAttempts.clear();
  let hit = codeAttempts.get(code);
  if (!hit || hit.until <= Date.now()) hit = { n: 0, until: Date.now() + 60_000 };
  hit.n++;
  codeAttempts.set(code, hit);
}

/** 已验证具名票 → 票面 user(自报作废);legacy 共享票 / 无票 → undefined(自报是否采信见 selfReportTrusted)。 */
function verifiedUser(req: IncomingMessage): string | undefined {
  return isSharedTicket(req) ? undefined : principalOf(req)?.user;
}

/** 受信内部面:仅 legacy 共享票(daemon.secret/COSPI_TOKEN=CLI/渠道 adapter)。只采信 user 归因/identity 映射,**不采信自报 person**(#157)。 */
function selfReportTrusted(req: IncomingMessage): boolean {
  return isSharedTicket(req);
}

/** 票面 person 声明(issue#157 方案 B:自报「未绑定」也不得 cross-人——person 只认票面/verified):
 *  具名票只认本人,不能替别人声明;legacy/匿名自报 person 一律不采信(渠道身份只走 identity 映射 verified 路)。 */
function claimedPerson(req: IncomingMessage, raw: Record<string, unknown>): string | undefined {
  const v = typeof raw.person === "string" && raw.person ? raw.person : undefined;
  if (v === undefined) return undefined;
  const u = verifiedUser(req);
  return u !== undefined && v === u ? u : undefined;
}

/** 查看视角(?person=):管理档(admin/legacy)、或显式持有该人跨身份只读权限项的,可收窄到该人;
 *  其余票面夹回本人票面;无票=匿名主体(issue#157)。`grants` 缺省=不查权限项(只按档位收窄)。 */
function viewerPerson(req: IncomingMessage, url: URL, grants?: Grants): string | undefined {
  const q = url.searchParams.get("person");
  if (!q) return undefined;
  const scope = viewScopeOf(req, grants);
  return visibleTo(scope, q) ? q : scope.user;
}

/** 跨身份只读权限项只有两种形状:全量 = `perm:read.all`,按人委托 = `perm:read.person:<personId>`。
 *  两者共用这一条审计/写面 ⇒ 「谁能看全部账」与「谁能看某个人的票」在同一处可查、可撤销,不另建第二份名单。
 *  资源侧 `*` 与其余 `perm:` 值一律 400:`*` 由 `viewScopeOf` 答成 full(全量),不走这条口。 */
function permissionResource(raw: unknown): { ok: true; resource: string } | { ok: false; error: string } {
  const resource = typeof raw === "string" ? raw.trim() : "";
  if (!resource) return { ok: true, resource: READ_ALL_RESOURCE };
  if (resource === READ_ALL_RESOURCE) return { ok: true, resource };
  const person = resource.startsWith(READ_PERSON_PREFIX) ? resource.slice(READ_PERSON_PREFIX.length) : "";
  if (person !== "" && person !== "*") return { ok: true, resource };
  return { ok: false, error: `resource 只认 ${READ_ALL_RESOURCE} 或 ${READ_PERSON_PREFIX}<personId>` };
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
  "/v1/admin/grants": { scope: "admin", resource: "grants 授权面写(整表重导真源 + 重建派生索引)" },
  // 跨身份只读权限项:非管理档既看不到别人的持有情况,也不给自己发跨身份读(自授 = 没有审计)。
  "/v1/admin/permissions": { scope: "admin", resource: "跨身份只读权限项(全量 / 按人委托,授予/撤销)" },
  // 本人自管面:非管理档只碰**自己名下**那几条(放开自己的数据给谁),碰别人名下 = 403。
  "/v1/delegations": { scope: "owner", resource: "按人委托只读(仅自己名下的委托;碰他人名下=403)" },
  "/v1/exec/claim": { scope: "owner", resource: "executor 身份=token 票面(body 自报名与票面不符=伪造 403)" },
  "/v1/admin/ignored-files/clean": { scope: "admin", resource: "被忽略文件清理(仅 cache/、已终态 tmp/、过期日志、孤立无主)" },
  "/v1/admin/drift/scan": { scope: "admin", resource: "工程目录漂移处置(保底/清理/转 MR)" },
  "/v1/admin/drift/patch": { scope: "admin", resource: "漂移补丁导出(入档保底)" },
  "/v1/admin/drift/propose": { scope: "admin", resource: "漂移转 MR(调 onPropose)" },
  "/v1/trigger": { scope: "admin", resource: "全局触发队列(具名票仅允许 manual)" },
  "/v1/admin/otlp/config": { scope: "admin", resource: "OTLP 出库配置(外送端点=数据出口面,仅 admin/legacy)" },
  "/v1/admin/agents/lifecycle": { scope: "admin", resource: "子 agent 生命周期(启停/退役)" },
  "/v1/tokens/request": { scope: "owner", resource: "token 自助申请(本人 scoped 票;档位不得高于自身,admin 档仅 admin)" },
  "/v1/tokens/requests": { scope: "owner", resource: "token 申请状态(仅申请人本人或 admin;全票仅发放时回一次)" },
  // 落票整改 P0-2 止血:插件热重载=代码与工具注入面,此前任何带票请求可打;现收 admin/legacy(闸在 handler 内)。
  "/v1/plugin/reload": { scope: "admin", resource: "插件热重载(仅 admin/legacy)" },
  // 落票整改:worker 受控落票口(worker 白名单放行,票面归属强制;白名单真源=@cospi/core 的 WORKER_FACES)。
  "/v1/tickets": { scope: "owner", resource: "worker 派生票(归属=票面绑定;幂等键=<assignment>:<sha256(text) 前16位>)" },
};

/** issue#18 票据归属闸:管理档或票主(user/person 相符)才可动人回合;他票 403、查无 404——零副作用。 */
function ticketOwnerGate(engine: Engine, req: IncomingMessage, ticketId: string): { ok: true } | { ok: false; status: 403 | 404; error: string } {
  if (isAdmin(req)) return { ok: true };
  const t = engine.getTicket(ticketId);
  if (!t) return { ok: false, status: 404, error: "no such ticket (for this principal)" };
  const caller = verifiedUser(req);
  if (caller !== undefined && (t.consumer === caller || triggerUser(t.trigger) === caller)) return { ok: true };
  return { ok: false, status: 403, error: `ticket write denied: ${SENSITIVE_WRITE_PORTS["/v1/triage/reply"]?.resource}` };
}

/**
 * issue#256 人回合**写**闸:在票主闸之上加一层「按人委托写」(perm:op.person:<id>)。
 * 只持 perm:read.person:<id>(委托只读)在这里仍是 403 —— 读与写两条判定各答一次,不给「有读就有写」的梯子;
 * 委托恒落到**那一个人的票**(持 perm:op.person:alice 动不了 bob 的票),查无仍 404(不给枚举他人票的口子)。
 */
function ticketActorGate(engine: Engine, req: IncomingMessage, ticketId: string): { ok: true } | { ok: false; status: 403 | 404; error: string } {
  const gate = ticketOwnerGate(engine, req, ticketId);
  if (gate.ok || gate.status === 404) return gate;
  const t = engine.getTicket(ticketId);
  if (!t) return gate;
  const grants = new Grants(engine.db, { truth: { path: join(engine.stateDir, "config", "grants.json") } });
  // 一条票的归属主体是 consumer 或 trigger 第三段的身份(与只读侧 visibleTo 同口径),两个都查:只查一个会漏委托出身的票。
  const owners = [...new Set([t.consumer, triggerUser(t.trigger)].filter((x): x is string => Boolean(x)))];
  return owners.some((owner) => operableTo(req, owner, grants)) ? { ok: true } : gate;
}

// issue#67/#155:会话级在途 chat 取消表(/v1/chat/cancel 命中即 abort 对应上游调用)。
// 键=`<会话串>::<归属主体>`——会话串可猜(`<adapter>:<target>` 形),只按串索引=任意持票者可掐他人回合(#155 洞①)。
const chatAborts = new Map<string, AbortController>();
// issue#68:单插件热重载口(开发期;daemon 侧回调由 cmdStart 注入,路由只做鉴权转发)。
let pluginReloader: ((name: string) => Promise<boolean>) | undefined;
export function setPluginReloader(fn: (name: string) => Promise<boolean>): void {
  pluginReloader = fn;
}

// ---- issue#96 §3 webmcp:agent 自控面板 MCP 工具面(`/v1/mcp`,HTTP/SSE) ----
// 形态=MCP Streamable HTTP 子集:POST JSON-RPC 2.0(initialize/ping/tools/list/tools/call),
// Accept 含 text/event-stream 即以 SSE 帧回包(GET 面=心跳通道)。工具面=DESIGN §4.2 MCP 工具登记表:
// 仅出登记清单内工具;分权随 token(#77 / openapi 权限口径)——admin/legacy 全量,普通票(chat/panel/worker)
// 仅本人(票/账/事件/效果与 buildState 降权裁剪同口径),注册面与面板 `/panel/registry` 同闸;
// 写工具(admin-only,如触发漂移巡检)对非 admin 一律 403;回包统一过 vault.redact 出口脱敏。

interface WebMcpToolDef {
  name: string;
  title: string;
  description: string;
  /** 写操作类工具(触发巡检/清理等):仅 admin/legacy 可调,非 admin 403。 */
  write: boolean;
  /** issue#159(已定=B):按档位收窄的可调用集——缺省=四档全开。 */
  scopes?: SkillScope[];
  inputSchema: Record<string, unknown>;
  /** issue#147: 技能面档位(read=list/get;use=run)——scope 档位闸之外另过 ResourceResolver grants 闸(#146)。 */
  skillLevel?: "read" | "use";
}

/** issue#159:档位矩阵的缺省档(登记清单内、未单独标档的工具)。 */
const WEB_TOOL_ALL_SCOPES: SkillScope[] = ["admin", "panel", "chat", "worker"];

/**
 * issue#159(已定=B):HTTP /v1/mcp 的 scope 档位矩阵——**一张矩阵管两处**:tools/list 可见集与 tools/call 准入同源
 * (看不到=调不到,不存在「列得出调不到」半洞)。键=工具名(=DESIGN §4.2 登记表 web 行),值=可调用档位。
 * grants 不参与 list 收窄(资源级 skill:<id> 只在 call 期 404 同形);worker 档整面被鉴权闸拒(§82)。
 */
/** 登记表内未列出的工具=四档全开(fail-open 仅限 §4.2 登记清单内;清单外一律 -32602)。 */


function webMcpObjSchema(properties: Record<string, unknown>): Record<string, unknown> {
  return { type: "object", properties, additionalProperties: false };
}

/** issue#134 G5: 按渠道收窄后的输出契约清单(exec-claim payload 与 web 面 format_list/get 共用的形状)。 */
interface FormatCatalog {
  default: string;
  formats: { id: string; description: string; builtin: boolean }[];
}

/** issue#134 G5: 读 <stateDir>/config/output.json(缺文件=出厂默认全表;非法=抛)。 */
function readOutputText(engine: Engine): string | null {
  try {
    return readFileSync(join(engine.stateDir, "config", "output.json"), "utf8");
  } catch {
    return null;
  }
}
/** 落票整改:读 <stateDir>/config/chat.json(缺文件=默认开;非法=抛→400,fail-closed 同 output.json 口径)。 */
function readChatConfigText(engine: Engine): string | null {
  try {
    return readFileSync(join(engine.stateDir, "config", "chat.json"), "utf8");
  } catch {
    return null;
  }
}

// 落票整改:POST /v1/tickets 防刷(每 worker 票面 60s 窗口 ≤20 票);过期窗口条目随用随清,表有界。
const ticketPortRate = new Map<string, { n: number; since: number }>();
function ticketPortRateLimited(assignmentId: string, nowMs: number): boolean {
  for (const [k, v] of ticketPortRate) if (nowMs - v.since >= 60_000) ticketPortRate.delete(k);
  const e = ticketPortRate.get(assignmentId);
  if (!e) {
    ticketPortRate.set(assignmentId, { n: 1, since: nowMs });
    return false;
  }
  e.n++;
  return e.n > 20;
}

/**
 * issue#134 G5: 按票渠道取可用输出 format 清单(exec-claim payload 与 web 面 format_list 共用)。
 * 两步:resolveChannelOutput(渠道偏好,精确覆盖 "*" 通配)→ formatsForCapabilities(能力位 ∩ 注册表);渠道未声明能力位=全表。
 */
function formatCatalogForChannel(engine: Engine, channel: string | undefined): FormatCatalog {
  const config = parseOutputConfig(readOutputText(engine));
  const resolved = resolveChannelOutput(config, channel ?? "*");
  return { default: resolved.format, formats: listFormatsForChannel(channel, config) };
}

/** exec-claim payload 用:查不到票或 config 非法=不发契约块(fail-closed,执行体按全表自行处理,不猜偏好)。 */
function formatCatalogForTicket(engine: Engine, ticket: TicketRow | undefined): FormatCatalog | undefined {
  if (!ticket) return undefined;
  try {
    return formatCatalogForChannel(engine, engine.replyAddress(ticket) ?? "");
  } catch {
    return undefined;
  }
}

const WEB_MCP_TOOLS: WebMcpToolDef[] = [
  {
    name: "ticket_query",
    title: "查询票",
    description:
      "查询票(五词链 Ticket 面):带 ticket_id 回一票全链(阶段/派遣/用量/报告);不带回票列表。admin/legacy 全量,普通票仅本人票。" +
      "stdio 面 `task_status` 在本面由本工具覆盖(单票=给 ticket_id 查详情;多票=不带 id 列自己的票)。",
    write: false,
    inputSchema: webMcpObjSchema({
      ticket_id: { type: "string", description: "票 id(如 tkt_xxx);给=回该票全链详情" },
      stage: { type: "string", description: "按阶段过滤(open/queued/working/ready/failed…)" },
      limit: { type: "integer", description: "列表条数(缺省 50,上限 100)" },
    }),
  },
  {
    name: "usage_query",
    title: "查账(用量台账)",
    description:
      "查 token/成本台账(user × channel × purpose × model_class × transport,按 basis 两本账分列)。" +
      "admin/legacy 可查全量或指定 user;普通票仅本人——跨 user 查询与跨 user 聚合(by=user)一律 403(#77)。",
    write: false,
    inputSchema: webMcpObjSchema({
      user: { type: "string", description: "按归因 user 收窄(admin/legacy 可指定他人;普通票仅本人)" },
      by: { type: "string", enum: ["user", "channel", "purpose", "model_class", "transport"], description: "聚合维度(按 basis 分列;跨 user 聚合面 admin-only)" },
    }),
  },
  {
    name: "event_query",
    title: "查事件(domain_events)",
    description:
      "查域事件(只追加账面):按 type/subject/票过滤,自 since 游标向更旧翻页。admin/legacy 全量;普通票仅本人票事件(面板 eventsPage 降权同口径)。",
    write: false,
    inputSchema: webMcpObjSchema({
      type: { type: "string", description: "事件类型精确匹配(如 ticket.sourced / budget.soft)" },
      subject: { type: "string", description: "subject 精确匹配(如 ticket:<id>)" },
      ticket_id: { type: "string", description: "= subject `ticket:<id>` 的简写(普通票仅本人票)" },
      since: { type: "integer", description: "游标:已加载最早事件 id(不含),向更旧翻页" },
      limit: { type: "integer", description: "条数(缺省 50,上限 200)" },
    }),
  },
  {
    name: "registry_query",
    title: "查注册面",
    description:
      "注册盘点(cron/trigger/hook/channel 四类只读聚合,与面板 /panel/registry 同源):调度登记、触发裁决分布、hook 声明、渠道接入。" +
      "配置聚合面无本人切面:admin/legacy 全量;普通票 403(#77 聚合面对降权主体关闭)。",
    write: false,
    scopes: ["admin"],
    inputSchema: webMcpObjSchema({
      face: { type: "string", enum: ["cron", "trigger", "hook", "channel"], description: "只回某一类" },
    }),
  },
  {
    name: "effect_query",
    title: "查 effect 队列(只读)",
    description:
      "effect 队列只读(出站/退避重试/失败态;不触发任何执行):status 过滤 + limit/offset 分页 + total。admin/legacy 全量;普通票仅本人票效果行。",
    write: false,
    inputSchema: webMcpObjSchema({
      status: { type: "string", description: "按状态过滤(pending/failed/done…)" },
      limit: { type: "integer", description: "条数(缺省 50,上限 200)" },
      offset: { type: "integer", description: "分页偏移" },
    }),
  },
  {
    name: "drift_inspect",
    title: "触发漂移巡检",
    description: "触发一次工程目录漂移巡检(写:按模式保底/清理/转 MR,产 asset.drift 域事件)。admin-only:非 admin 一律 403。",
    write: true,
    scopes: ["admin"],
    inputSchema: webMcpObjSchema({}),
  },
  {
    name: "format_list",
    title: "查询输出契约(format 清单)",
    description:
      "查可用的输出 format 清单(id+简介,无 schema;#134)。缺省=全表;给 channel 或可查的 ticket_id(取其票面渠道)时按该渠道 config/output.json 偏好与 capabilities.formats 收窄。",
    write: false,
    inputSchema: webMcpObjSchema({
      channel: { type: "string", description: "按该渠道的 output 配置收窄" },
      ticket_id: { type: "string", description: "取该票面渠道收窄(非 admin 仅本人票,跨票 404)" },
    }),
  },
  {
    name: "format_get",
    title: "读取单个输出契约(带 schema)",
    description: "取单个输出 format 的 description + 完整 JSON Schema(#134)。渠道收窄同 format_list:未注册或在该渠道能力位/偏好外=404(不泄漏渠道外契约)。",
    write: false,
    inputSchema: webMcpObjSchema({
      id: { type: "string", description: "format id(report/brief/approval 或 <plugin>:<id>;见 format_list)" },
      channel: { type: "string", description: "按该渠道的 output 配置收窄" },
      ticket_id: { type: "string", description: "取该票面渠道收窄(非 admin 仅本人票,跨票 404)" },
    }),
  },
  // ---- issue#146/#147:技能/知识工具(与 stdio 面同工具名;两闸 = scope 档位闸 AND grants 闸,单一真源=ResourceResolver) ----
  {
    name: "skill_list",
    title: "列出场景技能",
    description:
      "列出技能(SKILL.md 指示文档)元数据:id/name/description/category/scope,不含正文(#147)。" +
      "可见 = scope 档位闸 且 grants 闸(ResourceResolver 判 `skill:<id>` read,#146);不可见技能不列出。",
    write: false,
    skillLevel: "read",
    inputSchema: webMcpObjSchema({}),
  },
  {
    name: "skill_get",
    title: "读取技能正文",
    description:
      "读一个技能的 description + meta + SKILL.md 全文(#147)。可见性同 skill_list(scope 档位 + grants read);" +
      "不可见与不存在同形:404 no such skill(for this principal)。",
    write: false,
    skillLevel: "read",
    inputSchema: webMcpObjSchema({
      name: { type: "string", description: "技能名(见 skill_list 的 name;资源 id 亦可)" },
    }),
  },
  {
    name: "submit_task",
    title: "投递任务(建票)",
    description:
      "建票投递(写):以给定简报文本建票并派工,回 { ticket_id }。归属=**当前 Bearer 票面主体**(自报 user 作废,同 #77/#155 口径);" +
      "不接 model_alias/scene 覆盖(不绕 scene 选模);预算与熔断走既有 ledger/闸。admin/panel/chat 可调,worker 档在本面不可达。",
    write: false,
    scopes: ["admin", "panel", "chat"],
    inputSchema: webMcpObjSchema({
      text: { type: "string", description: "任务简报(必填)" },
      repo: { type: "string", description: "指定仓库 id(=工作目录键)" },
      exec_hint: { type: "string", description: "external|human(仅提示,不减免费)" },
      max_calls: { type: "integer", description: "本票调用数上限(缺省走场景/档位)" },
      max_tokens: { type: "integer", description: "本票 token 硬顶(缺省走档位)" },
    }),
  },
  {
    name: "skill_run",
    title: "跑场景技能",
    description:
      "跑场景技能:以 SKILL.md 全文为任务简报,按当前 Bearer 身份建票派单(#119/#147),回 { ticket_id }。需 scope 档位闸 + grants use" +
      "(ResourceResolver 判 `skill:<id>` use,read 不够);不可见/无权=404 同形。",
    write: false,
    skillLevel: "use",
    inputSchema: webMcpObjSchema({
      skill: { type: "string", description: "技能名(见 skill_list 的 name)" },
    }),
  },
  {
    name: "wiki_search",
    title: "检索项目 wiki",
    description:
      "检索知识索引(项目 wiki + 外部源融合):按主体收窄(wiki_acl),admin/legacy 全量;中文子串可用(#147)。返回 {query, hits}。",
    write: false,
    inputSchema: webMcpObjSchema({
      query: { type: "string", description: "关键词(中英文;多词=AND)" },
      repo: { type: "string", description: "按 repo/来源名过滤" },
      source: { type: "string", description: "按来源标签过滤(如 feishu、workspace)" },
      limit: { type: "integer", description: "条数(缺省 20,上限 100)" },
    }),
  },
];

/** 注册面单类 → registryView 键。 */
const REGISTRY_FACE_KEYS: Record<string, "cron" | "triggers" | "hooks" | "channels"> = {
  cron: "cron", trigger: "triggers", hook: "hooks", channel: "channels",
};

type WebMcpOutcome = { payload: unknown } | { status: number; error: string };
const webMcpErr = (status: number, error: string): WebMcpOutcome => ({ status, error });

/** 工具执行:写工具 admin-only(登记表 write=true 统一闸),读工具按 token 分权收窄(回包另过 scrubDeep)。 */
function webMcpToolCall(engine: Engine, req: IncomingMessage, drift: DriftGuard | undefined, name: string, args: Record<string, unknown>): WebMcpOutcome {
  const tool = WEB_MCP_TOOLS.find((t) => t.name === name);
  if (!tool) return webMcpErr(404, `unknown tool: ${name}`);
  const p = principalOf(req);
  const admin = isAdmin(req);
  const subject = verifiedUser(req) ?? p?.user ?? "local";
  const str = (k: string): string | undefined => (typeof args[k] === "string" && args[k] !== "" ? (args[k] as string) : undefined);
  const argInt = (k: string, def: number, min: number, max: number): number => {
    const v = Number(args[k] ?? def);
    return Number.isFinite(v) ? Math.min(Math.max(Math.floor(v), min), max) : def;
  };
  // issue#159(已定=B):scope 档位矩阵**一处同源**——tools/list 可见集与 tools/call 准入读同一张表,
  // 故「列得出调不到」的半洞不存在(要收窄就两处一起窄),且拒时留痕(与 stdio 面同口径)。
  const scopes = tool.scopes ?? WEB_TOOL_ALL_SCOPES;
  const callerScope = (p?.scope ?? "chat") as SkillScope;
  if (!scopes.includes(callerScope)) {
    engine.emit("mcp.tool_denied", `user:${subject}`, { tool: name, scope: callerScope, user: p?.user ?? null, reason: `scope "${callerScope}" cannot call ${name} (need ${scopes.join("|")})` });
    return webMcpErr(403, `scope "${callerScope}" cannot call ${name} (need ${scopes.join("|")}; non-admin refused)`);
  }
  if (tool.write && !admin) return webMcpErr(403, `write tool admin-only (${name}; non-admin refused)`);
  // issue#146/#147: 技能面 grants 闸(ResourceResolver;catalog 懒同步同面板 state.ts,资源增删不改 grant)。
  // person = 具名票票面 user;legacy/无具名只吃 `*` 行(匿名基线)。每次现算,无共享可变状态(#152)。
  const skillGate = () => {
    const grants = new Grants(engine.db);
    try {
      grants.syncCatalog(loadResources(engine.stateDir).all);
    } catch {
      /* 无资源目录:grant 判不到资源 → fail-closed */
    }
    return { person: isSharedTicket(req) ? null : (p?.user ?? null), scope: (p?.scope ?? "chat") as SkillScope, resolver: new ResourceResolver(grants) };
  };

  switch (name) {
    case "ticket_query": {
      const id = str("ticket_id");
      if (id) {
        const show = engine.ticketShow(id);
        const t = show.ticket;
        // 降权主体(buildState 降权裁剪同口径):仅本人票(user/person 命中);不可见与不存在同形(面板 404 语义)。
        if (!t || (!admin && t.consumer !== subject && triggerUser(t.trigger) !== subject)) {
          return webMcpErr(404, "no such ticket (for this principal)");
        }
        return { payload: show };
      }
      const rows = admin ? engine.listTickets(str("stage")) : engine.listTickets(str("stage"), subject);
      return { payload: { tickets: rows.slice(0, argInt("limit", 50, 1, 100)) } };
    }
    case "submit_task": {
      const text = str("text") ?? str("brief");
      if (!text) return webMcpErr(400, "text required");
      // 建票语义与 /v1/admin/submit 同口径:主体取**已验证**票面 Bearer(自报 user 作废,同 #77/#155)、
      // 不给 alias 覆盖(不绕 scene 选模)、预算与熔断走既有 ledger/闸。
      const r = engine.submit({
        text,
        trigger: formatTrigger({ instance: engine.nodeId, lane: "mcp", identity: subject }),
        consumer: subject,
        replyTo: "mcp",
        ...(str("repo") ? { repo: str("repo") } : {}),
        ...(str("exec_hint") === "external" || str("exec_hint") === "human" ? { execHint: str("exec_hint") as "external" | "human" } : {}),
        ...(argInt("max_calls", 0, 0, 10_000) > 0 ? { maxCalls: argInt("max_calls", 0, 0, 10_000) } : {}),
        ...(argInt("max_tokens", 0, 0, 50_000_000) > 0 ? { maxTokens: argInt("max_tokens", 0, 0, 50_000_000) } : {}),
      });
      return { payload: { ticket_id: r.ticketId } };
    }
    case "usage_query": {
      const user = str("user");
      const by = str("by");
      if (!admin) {
        // 越权提问=拒绝并说明,不是模糊裁剪(#77 / issue#96 §2)。
        if (user !== undefined && user !== subject) return webMcpErr(403, "cross-user query closed for non-admin tokens (#77): own ledger only");
        if (by === "user") return webMcpErr(403, "cross-user aggregation closed for non-admin tokens (#77)");
      }
      const rows = engine.usageSummary(admin ? user : subject);
      if (!by) return { payload: { rows } };
      // 聚合按 basis 分列(DESIGN §6:两本账不混算)。
      type AggRow = { key: string; basis: string; calls: number; tokens_in: number; tokens_out: number; cost: number };
      const dims: AggRow[] = [];
      const seen = new Map<string, AggRow>();
      for (const r of rows) {
        const key = (by === "model_class" ? r.model_class : by === "user" ? r.identity : by === "channel" ? r.consumer : by === "purpose" ? r.purpose : r.transport) ?? "(none)";
        const k = `${key}\u0000${r.basis}`;
        let cell = seen.get(k);
        if (!cell) {
          cell = { key, basis: r.basis, calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 };
          seen.set(k, cell);
          dims.push(cell);
        }
        cell.calls += r.calls;
        cell.tokens_in += r.tokens_in;
        cell.tokens_out += r.tokens_out;
        cell.cost += r.cost;
      }
      dims.sort((a, b) => b.cost - a.cost);
      return { payload: { by, rows: dims } };
    }
    case "event_query": {
      const ticketId = str("ticket_id");
      const subjectFilter = str("subject") ?? (ticketId ? `ticket:${ticketId}` : undefined);
      let ownSubjects: string[] | null = null;
      if (!admin) {
        if (ticketId) {
          const t = engine.getTicket(ticketId);
          if (!t || (t.consumer !== subject && triggerUser(t.trigger) !== subject)) return webMcpErr(404, "no such ticket (for this principal)");
        }
        // 降权裁剪与面板 eventsPage 同口径:只留本人票的 ticket: 事件。
        ownSubjects = engine.listTickets(undefined, subject).map((t) => `ticket:${t.id}`);
        if (ownSubjects.length === 0) return { payload: { events: [] } };
      }
      const limit = argInt("limit", 50, 1, 200);
      const rows = engine.db.select({
        id: schema.domainEvents.id, ts: schema.domainEvents.ts, type: schema.domainEvents.type,
        subject: schema.domainEvents.subject, data: schema.domainEvents.data,
      })
        .from(schema.domainEvents)
        .where(and(
          lt(schema.domainEvents.id, argInt("since", Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER)),
          str("type") ? eq(schema.domainEvents.type, str("type")!) : undefined,
          subjectFilter ? eq(schema.domainEvents.subject, subjectFilter) : undefined,
          ownSubjects ? inArray(schema.domainEvents.subject, ownSubjects) : undefined,
        ))
        .orderBy(desc(schema.domainEvents.id))
        .limit(limit)
        .all();
      return { payload: { events: rows.map((e) => ({ id: e.id, ts: e.ts, type: e.type, subject: e.subject, data: e.data ? safeJson(e.data) : null })) } };
    }
    case "registry_query": {
      // 注册面=配置聚合面(触发裁决计数为跨 user 聚合,无本人切面):降权主体 403,同观测聚合面口径(#77)。
      if (!admin) return webMcpErr(403, "registry aggregate denied: admin/legacy required (#77)");
      const view = registryView(engine) as unknown as Record<string, unknown>;
      const face = str("face");
      return { payload: face ? { [face]: view[REGISTRY_FACE_KEYS[face] ?? face] } : view };
    }
    case "effect_query": {
      const status = str("status");
      const limit = argInt("limit", 50, 1, 200);
      const offset = argInt("offset", 0, 0, 100000);
      const conds = [status ? eq(schema.effects.status, status) : undefined];
      if (!admin) {
        const ids = engine.listTickets(undefined, subject).map((t) => t.id);
        if (ids.length === 0) return { payload: { rows: [], total: 0, limit, offset } };
        conds.push(inArray(sql`json_extract(payload,'$.ticketId')`, ids));
      }
      const where = and(...conds);
      const rows = engine.db.select().from(schema.effects).where(where)
        .orderBy(desc(schema.effects.id)).limit(limit).offset(offset).all();
      const total = engine.db.select({ n: count() }).from(schema.effects).where(where).get()?.n ?? 0;
      return {
        payload: {
          rows: rows.map((r) => {
            const pk = safeJson(r.payload);
            const pld = (pk && typeof pk === "object" ? pk : {}) as Record<string, unknown>;
            return {
              id: r.id,
              kind: r.kind,
              target: typeof pld.ticketId === "string" ? pld.ticketId : typeof pld.assignmentId === "string" ? pld.assignmentId : typeof pld.ref === "string" ? pld.ref : null,
              status: r.status,
              retries: r.attempts,
              attempts: r.attempts,
              next_ts: r.next_ts,
              last_error: r.last_error,
              updated_at: null,
              once_key: r.once_key,
              payload: pk,
            };
          }),
          total,
          limit,
          offset,
        },
      };
    }
    case "drift_inspect": {
      if (!drift) return webMcpErr(503, "drift guard 未接线(装配点由调度者接线)");
      return { payload: drift.scan() };
    }
    case "skill_list": {
      const g = skillGate();
      const skills = listSkillEntries(engine.stateDir, g.scope, g.person, g.resolver, "read").map((e) => ({
        id: e.id, name: e.name, description: e.description, category: e.category, scope: e.scope,
      }));
      return { payload: { skills } };
    }
    case "skill_get": {
      const skillName = str("name");
      if (!skillName) return webMcpErr(400, "name required");
      const g = skillGate();
      const hit = findSkillEntry(engine.stateDir, skillName, g.scope, g.person, g.resolver, "read");
      if (!hit) return webMcpErr(404, "no such skill (for this principal)");
      let body: string;
      try {
        body = readFileSync(hit.path, "utf8");
      } catch {
        return webMcpErr(404, "no such skill (for this principal)");
      }
      return { payload: { id: hit.id, name: hit.name, description: hit.description, category: hit.category, scope: hit.scope, body } };
    }
    case "skill_run": {
      const skillName = str("skill") ?? str("name");
      if (!skillName) return webMcpErr(400, "skill required");
      const g = skillGate();
      // 跑场景=use 档(read 不够);不可见/无 use 权与不存在同形(404)。
      const hit = findSkillEntry(engine.stateDir, skillName, g.scope, g.person, g.resolver, "use");
      if (!hit) return webMcpErr(404, "no such skill (for this principal)");
      let brief: string;
      try {
        brief = readFileSync(hit.path, "utf8");
      } catch {
        return webMcpErr(404, "no such skill (for this principal)");
      }
      const lane = str("channel") ?? "mcp";
      const r = engine.submit({ text: brief, trigger: formatTrigger({ instance: engine.nodeId, lane, identity: verifiedUser(req) ?? subject }), consumer: g.person ?? undefined, replyTo: lane });
      return { payload: { ticket_id: r.ticketId, skill: hit.name } };
    }
    case "wiki_search": {
      const q = str("query");
      if (!q) return webMcpErr(400, "query required");
      const wall = isAdmin(req);
      const hits = engine.wiki.search(q, {
        repo: str("repo"),
        source: str("source"),
        limit: argInt("limit", 20, 1, 100),
        person: wall ? undefined : p?.user,
        all: wall,
      });
      return { payload: { query: q, hits } };
    }
    case "format_list":
    case "format_get": {
      // issue#134 G5: 输出契约查询(只读;与 stdio 门面 format_list/format_get 同形制)。渠道解析:显式 channel 优先 > ticket_id 查票(跨主体 404 同形)。
      const tid = str("ticket_id");
      if (tid) {
        const t = engine.getTicket(tid);
        if (!t || (!admin && t.consumer !== subject && triggerUser(t.trigger) !== subject)) return webMcpErr(404, "no such ticket (for this principal)");
      }
      const forChannel = tid ? engine.getTicket(tid) : undefined;
      const channel = str("channel") ?? (forChannel ? engine.replyAddress(forChannel) ?? undefined : undefined);
      let config: OutputConfig;
      try {
        config = parseOutputConfig(readOutputText(engine)); // 每请求热读;非法=400(fail-closed:不发不可信的契约表)
      } catch (e) {
        return webMcpErr(400, `config/output.json 非法,不发契约表(fail-closed): ${String((e as Error)?.message ?? e)}`);
      }
      if (name === "format_list") {
        return { payload: { channel: channel ?? null, default: resolveChannelOutput(config, channel ?? "*").format, formats: listFormatsForChannel(channel, config) } };
      }
      const fmt = getFormatForChannel(String(args.id ?? ""), channel, config);
      if (!fmt) return webMcpErr(404, `unknown output format "${String(args.id ?? "")}" (未注册,或被该渠道能力位/配置偏好筛掉)`);
      return { payload: fmt };
    }
    default:
      return webMcpErr(404, `unknown tool: ${name}`);
  }
}
/** issue#123 场景路由:daemon 派发解析依赖(config/routes.json + gw.json alias 档位;缺省=未配置,现行为零破坏)。 */
export interface SceneDispatch {
  routes?: RoutesConfig;
  /** alias → class(gw.json aliases 的 class):class_cap 过滤 + 显式 alias 校验。 */
  aliasClasses?: Record<string, string>;
  /** gw.json default_alias(缺省落点,缺省 "worker")。 */
  defaultAlias?: string;
}

export async function adminRouter(engine: Engine, router: Router | undefined, req: IncomingMessage, res: ServerResponse, url: URL, workspace?: () => { store: WorkspaceStore; close: () => void }, drift?: DriftGuard, scene?: SceneDispatch): Promise<boolean> {
  // 契约:OpenAPI 文档面(纯文档,零鉴权、零运行时数据)——内容=JSON.stringify(OPENAPI_SPEC),生成物见 docs/openapi.json。
  if (req.method === "GET" && url.pathname === "/openapi.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(OPENAPI_SPEC));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/plugin/reload") {
    const body = (await readReqBody(req).then((b) => JSON.parse(b.toString("utf8"))).catch(() => ({}))) as { name?: unknown };
    const name = typeof body.name === "string" ? body.name : "";
    if (!pluginReloader) { sendJson(res, 400, { error: "reload 面未接线(daemon bug)" }); return true; }
    // 落票整改 P0-2:插件热重载收口 admin/legacy(与面板写面同款纪律)——带票不等于有权,重载=注入面。
    if (!isAdmin(req)) { sendJson(res, 403, { error: `plugin reload denied: ${SENSITIVE_WRITE_PORTS["/v1/plugin/reload"]?.resource}` }); return true; }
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
    // #155 洞①:取消面按主体收窄——只有管理档(admin 档 ∪ 受信共享票)可按会话串清场;其余票面只掐得动自己的在途回合。
    // **没带票面 = 没有身份**,同样 403:会话串是可猜的 `<adapter>:<target>` 串,放行匿名=任意够得着端口的对等体都能掐掉别人的回合。
    if (!isPrincipal(req)) {
      sendJson(res, 403, { error: `cancel denied: ${ckey} requires a verified principal (#155)` });
      return true;
    }
    const own = isAdmin(req) ? undefined : verifiedUser(req);
    const hits = [...chatAborts.entries()].filter(([k]) => {
      const i = k.indexOf("::");
      return (i < 0 ? k === ckey : k.slice(0, i) === ckey) && (own === undefined || (i >= 0 && k.slice(i + 2) === own));
    });
    if (own !== undefined && hits.length === 0) {
      // 别人的在途回合=查无,不给「掐掉了」的确认;留痕可审计(#155 反例 2)。
      engine.recordEvent({ source: "channel", kind: "chat.cancel", key: ckey, text: `chat 会话取消被拒(跨人/无在途):${ckey}(caller=${own})` });
      sendJson(res, 403, { error: `cancel denied: ${ckey} has no in-flight turn of this principal (#155)` });
      return true;
    }
    for (const [, ctrl] of hits) ctrl.abort();
    engine.recordEvent({ source: "channel", kind: "chat.cancel", key: ckey, text: `chat 会话取消:${ckey}` });
    sendJson(res, 200, { ok: true, cancelled: hits.length > 0 });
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
    // P0-3 冒充面收口:非 legacy 票面/无票自报 identity ⇒ 403 + 落账(面板 pendingIdentities 面可见)。
    // 此前非 legacy 一律静默忽略 ⇒ `identity:"person:tester"` 这类跨人冒充既不被采信也**不留痕**,审计/面板看不见。
    if (!selfReportTrusted(req) && (typeof raw.identity === "string" ? raw.identity.length > 0 : ident !== undefined)) {
      const prov = typeof raw.identity === "string" ? "self-reported" : String(ident?.provider);
      const ext = typeof raw.identity === "string" ? String(raw.identity) : String(ident?.external_id);
      engine.identityNote(prov, ext, "ignored");
      sendJson(res, 403, { error: "identity 自报未验证:无绑定映射且非受信渠道面(先 cospi identity bind 登记,或带已验证票面)" });
      return true;
    }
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
    // #155 洞①:在途回合按「会话串 + 归属主体」入表,主体取**已验证**出身(自报作废同口径)。
    chatAborts.set(`${sessionKey}::${person ?? user}`, ctrl);
    // issue#123 显式覆盖:--scene / --model-alias 随 body 进来(CLI 薄客户端只转发,解析归 Router/核心)。
    const explicitScene = str(raw.scene);
    const explicitAlias = str(raw.modelAlias) ?? str(raw["model-alias"]);
    try {
      // 落票整改(决策 #1/#2):对话回合默认落票——execInline 带票+派遣跑 runTurn(台账可按票对账;deliver=false 不向渠道回推)。
      // chat.json 缺文件=默认开;`ticket:false`=回滚老直答(无票无台账,回滚护栏);配置非法=400(fail-closed,不猜开关)。
      // 渠道内置引导:问候/帮助类消息直接返回功能概览,不走模型(零延迟、模型挂了也能用)。
      // 未认领身份的用户优先显示认领引导。
      if (isGreeting(message)) {
        let identityInfo: { provider: string; externalId: string; claimed: boolean; personName?: string } | undefined;
        if (ident && typeof ident.provider === "string" && typeof ident.external_id === "string") {
          const pid = engine.resolvePerson(ident.provider, ident.external_id);
          identityInfo = { provider: ident.provider, externalId: ident.external_id, claimed: !!pid, personName: pid ?? undefined };
        }
        sendJson(res, 200, { session: sessionKey, reply: onboardText({ userName: user, identity: identityInfo }) });
        return true;
      }

      let chatCfg: ChatConfig;
      try {
        chatCfg = parseChatConfig(readChatConfigText(engine));
      } catch (e) {
        sendJson(res, 400, { error: String(e instanceof Error ? e.message : e) });
        return true;
      }
      // `chatChannel` = 会话/归因键(不是票面列),沿用 `channel` 键名;票面两主体在 /v1/admin/submit 那侧改。
      const chatChannel = str(raw.channel) ?? "chat";
      const chatCtx = { session: sessionKey, user, channel: chatChannel, person, ...(explicitScene ? { scene: explicitScene } : {}), ...(explicitAlias ? { modelAlias: explicitAlias } : {}) };
      if (chatCfg.ticket === false) {
        const r = await router.chat(chatCtx, message, ctrl.signal);
        sendJson(res, 200, r);
      } else {
        const turnOut: { reply?: ChatReply; error?: { kind: string; message: string } } = {};
        const run = await engine.execInline(
          {
            text: message, trigger: formatTrigger({ instance: engine.nodeId, lane: chatChannel, identity: user }), consumer: person, replyTo: chatChannel, alias: "router", kind: "chat",
            // 票级帽默认不设(执法点在网关 429,中途打断=回合碎);chat.json 显式给 maxCalls/maxTokens 才设。
            ...(chatCfg.maxCalls ? { maxCalls: chatCfg.maxCalls } : {}),
            ...(chatCfg.maxTokens ? { maxTokens: chatCfg.maxTokens } : {}),
          },
          async (ids) => {
            try {
              const r = await router.runTurn(chatCtx, message, ctrl.signal, ids);
              if (ctrl.signal.aborted) return { ok: false, error: "cancelled", errorKind: "AbortError", deliver: false };
              turnOut.reply = r;
              return { ok: true, result: r.reply, deliver: false };
            } catch (e) {
              const kind = e instanceof Error ? e.name || "error" : "error";
              const messageText = e instanceof Error ? e.message : String(e);
              turnOut.error = { kind, message: messageText };
              return { ok: false, error: messageText, errorKind: kind, deliver: false };
            }
          },
        );
        // HTTP 语义不变:取消=499,上游/模型失败=502(但两种都已有票可查:stage=failed + report_json.error)。
        // 模型失败时附带内置引导(用户至少知道能做什么,不是干巴巴一个错误码)。
        if (ctrl.signal.aborted) sendJson(res, 499, { error: "cancelled" });
        else if (turnOut.error) sendJson(res, 502, { error: turnOut.error.message, reply: fallbackText(turnOut.error.message) });
        else if (turnOut.reply) sendJson(res, 200, { ...turnOut.reply, ticket_id: run.ticketId, assignment_id: run.assignmentId });
        else sendJson(res, 502, { error: "chat failed", reply: fallbackText() });
      }
    } catch (e) {
      if (ctrl.signal.aborted) sendJson(res, 499, { error: "cancelled" });
      else sendJson(res, 502, { error: e instanceof Error ? e.message : String(e) });
    } finally {
      chatAborts.delete(`${sessionKey}::${person ?? user}`);
    }
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/tickets") {
    // worker 受控落票口(落票整改决策 #4):执行体内环境不再靠读 daemon.secret 提权落票——这里就是合法落票口。
    // 身份=票面绑定(worker scope 且带 assignment);user/person 强制取 assignment 绑定票面,body 自报一律忽略;
    // kind 白名单 task|todo,不接 destructive/public/onBehalfOf(worker 不可自升档,fail-closed)。
    const wp = principalOf(req);
    if (!wp) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    if (wp.scope !== "worker" || !wp.assignment) {
      sendJson(res, 403, { error: `ticket write denied: ${SENSITIVE_WRITE_PORTS["/v1/tickets"]?.resource}` });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "text required" });
      return true;
    }
    const kindRaw: unknown = raw.kind ?? "task";
    if (kindRaw !== "task" && kindRaw !== "todo") {
      sendJson(res, 400, { error: 'kind 只接 "task" | "todo"(worker 不可自设票种档)' });
      return true;
    }
    const asg = engine.getAssignment(wp.assignment);
    const bound = asg ? engine.getTicket(asg.ticket_id) : undefined;
    if (!asg || !bound) {
      // 无绑定/已收口派遣 = 无归属上下文,拒(fail-closed:不接自报身份,也不凭空造无主票)。
      sendJson(res, 403, { error: `assignment not found for this principal: ${SENSITIVE_WRITE_PORTS["/v1/tickets"]?.resource}` });
      return true;
    }
    const key = `${wp.assignment}:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
    const dup = engine.db.$client.prepare("SELECT id FROM ticket WHERE turn_ref = ? LIMIT 1").get(key) as { id: string } | undefined;
    if (dup) {
      sendJson(res, 200, { ok: true, ticket_id: dup.id, deduped: true });
      return true;
    }
    if (ticketPortRateLimited(wp.assignment, Date.now())) {
      sendJson(res, 429, { error: "rate limit: 每票面每分钟 ≤20 票(防刷闸)" });
      return true;
    }
    try {
      const r = engine.submit({ text, trigger: formatTrigger({ instance: engine.nodeId, lane: triggerChannel(bound.trigger) ?? "cli", identity: triggerUser(bound.trigger) ?? "anonymous" }), consumer: bound.consumer ?? undefined, replyTo: engine.replyAddress(bound) ?? undefined, alias: "worker", kind: kindRaw, source: "channel", turnRef: key });
      sendJson(res, 201, { ok: true, ticket_id: r.ticketId, assignment_id: r.assignmentId });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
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
    if (!selfReportTrusted(req) && (typeof raw.identity === "string" ? raw.identity.length > 0 : ident !== undefined)) {
      const prov = typeof raw.identity === "string" ? "self-reported" : String(ident?.provider);
      const ext = typeof raw.identity === "string" ? String(raw.identity) : String(ident?.external_id);
      engine.identityNote(prov, ext, "ignored");
      sendJson(res, 403, { error: "identity 自报未验证:无绑定映射且非受信渠道面(先 cospi identity bind 登记,或带已验证票面)" });
      return true;
    }
    if (selfReportTrusted(req) && typeof ident?.provider === "string" && typeof ident?.external_id === "string") {
      engine.identityNote(ident.provider, ident.external_id, "submit");
      person = engine.resolvePerson(ident.provider, ident.external_id) ?? person;
    }
    const user = verifiedUser(req) ?? (selfReportTrusted(req) ? str(raw.user) : undefined);
    // issue#321 票面「为谁做」不再叫 `person`(那既是 person 表外键又是归因名,两义)。旧键直接拒,不做双读。
    if (raw.person !== undefined) {
      sendJson(res, 400, { error: "字段 person 已移除:这张票为谁做走 `consumer`" });
      return true;
    }
    const consumer = str(raw.consumer);
    let alias = str(raw.alias);
    // issue#123 派发选模:解析顺序 显式(--model-alias / --scene)＞ 个人场景(user 名)＞ purpose 场景("worker")＞ default_alias;
    // 显式 alias 绕组直选但仍归属解析场景(加帽执法归 #124);解析失败=400 可行动报错(fail-closed)。
    if (scene?.routes) {
      try {
        const def = scene.defaultAlias ?? "worker";
        const explicitAlias = str(raw.modelAlias) ?? str(raw["model-alias"]) ?? (alias && alias !== def ? alias : undefined);
        const sel = resolveRoute({
          cfg: scene.routes,
          ...(user ? { user } : {}),
          purpose: "worker",
          defaultAlias: def,
          ...(str(raw.scene) ? { explicitScene: str(raw.scene) } : {}),
          ...(explicitAlias ? { explicitAlias } : {}),
          ...(scene.aliasClasses ? { classes: scene.aliasClasses } : {}),
        });
        alias = sel.alias;
        engine.emit("route.selected", `scene:${sel.scene}`, { scene: sel.scene, chain: sel.chain, hop: sel.hop, user: sel.user });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
        return true;
      }
    }
    // issue#131 回执链(HTTP 式入站面):带 actionRef=「按钮被点」这类回执 → 引用反查先于建票(与事件面同一条闸
    // Engine.actionReply);反查失败=不建票、不派工、不进模型(引用侧 action.error 已落账),409 可行动报错不冒充 500。
    const actionRef = str(raw.actionRef) ?? "";
    if (actionRef !== "") {
      const rr = engine.actionReply({ ref: actionRef, text, consumer: consumer ?? user, replyTo: str(raw.replyTo), ...(typeof raw.cost === "number" && raw.cost >= 0 ? { cost: raw.cost } : {}) });
      if (!rr.ok) {
        sendJson(res, 409, { error: rr.note, refused: rr.kind });
        return true;
      }
      sendJson(res, 201, { ok: true, ticketId: rr.ticketId, triggerId: rr.triggerId, assignmentId: rr.assignmentId });
      return true;
    }
    // issue#321:trigger 是调用方给的整串(CLI 已按 node_id+lane+identity 拼好);给不出才用 lane/user 兜底拼。
    // 此前路由无视 raw.trigger 重拼 ⇒ CLI 的 --user/--channel 静默丢失(票面落 anonymous/cli)。
    const rawTrigger = str(raw.trigger);
    const r = engine.submit({
      text, trigger: rawTrigger ?? formatTrigger({ instance: engine.nodeId, lane: str(raw.lane) ?? "cli", identity: user }), consumer: consumer, replyTo: str(raw.replyTo), alias,
      envTier: raw.envTier === "l1" ? "l1" : undefined, repo: str(raw.repo),
      execHint: raw.execHint === "external" || raw.execHint === "human" ? raw.execHint : undefined,
      caps: Array.isArray(raw.caps) ? raw.caps.map(String) : undefined,
      kind: raw.kind === "triage" ? "triage" : undefined,
      maxCalls: typeof raw.maxCalls === "number" && raw.maxCalls > 0 ? raw.maxCalls : undefined,
      maxTokens: typeof raw.maxTokens === "number" && raw.maxTokens > 0 ? raw.maxTokens : undefined,
      public: raw.public === true,
      destructive: raw.destructive === "artifact" || raw.destructive === "reversible" || raw.destructive === "irreversible" ? raw.destructive : undefined,
      reviewOf: str(raw.reviewOf),
    });
    sendJson(res, 201, { ok: true, ...r });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/identity") {
    // 身份管理=管理档专属(admin 档 ∪ 受信共享票;chat/降权票连认领码都发不了)。
    const p = principalOf(req);
    if (!isAdmin(req)) {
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
        caller: isSharedTicket(req) ? undefined : (p?.user ?? undefined),
        admin: isAdmin(req),
      });
      sendJson(res, r.ok ? 200 : r.forbidden ? 403 : 400, r);
      return true;
    }
    if (op === "revoke") {
      const r = engine.revokeIdentity(str(raw.provider), str(raw.external_id));
      sendJson(res, r.ok ? 200 : 400, r);
      return true;
    }
    if (op === "person") {
      // 建人:person id 白名单与角色词表都在 Engine 里判,这里只把「重名」说出去(幂等,但不静默)。
      const id = str(raw.person);
      if (!id) {
        sendJson(res, 400, { error: "person required" });
        return true;
      }
      const r = engine.ensurePerson(id, str(raw.display) || undefined, str(raw.role) || "user");
      sendJson(res, r.ok ? 200 : 400, r);
      return true;
    }
    if (op === "role") {
      const id = str(raw.person);
      const role = str(raw.role);
      const r = engine.setPersonRole(id, role, verifiedUser(req) ?? "unknown");
      if (!r.ok) {
        sendJson(res, 400, { error: r.error });
        return true;
      }
      // 降级当场吊销该成员名下 admin 档票面:不留「角色降了、票还是 admin」的窗口;掉了哪几把入 domain_events(脱敏)。
      const dropped = r.from === "admin" && role !== "admin" ? revokeScopeForUser(engine.stateDir, id, "admin") : undefined;
      if (dropped && dropped.revoked.length > 0) engine.emit("token.revoked", `person:${id}`, { ...dropped, reason: "role-demoted" });
      sendJson(res, 200, { ...r, ...(dropped ? { revoked: dropped.revoked } : {}) });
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
    if (source !== "manual" && !isAdmin(req)) {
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
      // issue#134 G5: 租约 payload 同链接通输出契约——带该票渠道可用的输出 format 清单(id+一句话简介,**无 JSON Schema**:prompt/payload 不塞 schema)。
      // 与 worker CLI、MCP 门面同一套读接口:config/output.json 渠道偏好(精确渠道覆盖 "*" 通配)→ capabilities.formats 能力位收窄。
      // config/output.json 非法=省略 format 块(fail-closed:不发不可信的契约说明;租约照发)。
      const tk = engine.getTicket(String(raw.ticket_id ?? ""));
      sendJson(res, 200, { ...r, token: engine.mintWorkerToken(executor, r.leaseId), format: formatCatalogForTicket(engine, tk) });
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
    // 只读聚合面按档位收窄:只有管理档(admin 档 ∪ 受信共享票)看得到全量,并可 ?user= 指名;
    // 其余档(含**无身份**)一律夹回本人——「没带票面」不再等于「看全量」。?person= 同样只收窄不放宽。
    // 唯一的例外:被显式委托只读的那个人,可以指名看那个人的账(委托到谁就只能看谁,不给跨用户聚合)。
    const usageScope = viewScopeOf(req, new Grants(engine.db));
    const usageUser = url.searchParams.get("user");
    let user = usageScope.full ? (usageUser ?? undefined) : visibleTo(usageScope, usageUser) ? usageUser : usageScope.user;
    const person = viewerPerson(req, url, new Grants(engine.db));
    if (person) user = person;
    sendJson(res, 200, { rows: engine.usageSummary(user ?? undefined) });
    return true;
  }
  if (req.method === "GET" && url.pathname.startsWith("/v1/sessions/")) {
    // issue#284 会话读面:执行会话(assignment 粒度)是**执行上下文**,不是可授权资源 ⇒ 按 assignment 归属收窄。
    // 查无 与 他人名下 **同形 404**(同一条 error 文案),不给"枚举他人 assignment"的口子;
    // 无身份请求也走 404 —— 在这里"没带票面"不等于"看全量"。管理员档看全量。
    const assignmentId = decodeURIComponent(url.pathname.slice("/v1/sessions/".length));
    const asg = engine.getAssignment(assignmentId);
    const ticket = asg ? engine.getTicket(asg.ticket_id) : undefined;
    const caller = verifiedUser(req);
    const owns = !!asg && !!ticket && (isAdmin(req) === true || (caller !== undefined && (ticket.consumer === caller || triggerUser(ticket.trigger) === caller)));
    if (!asg || !ticket || !owns) {
      sendJson(res, 404, { error: "no such assignment (for this principal)" });
      return true;
    }
    sendJson(res, 200, engine.sessionView(assignmentId));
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
    // issue#256:票主之外再认「被委托操作这个人」(perm:op.person:<id>);只持委托只读仍 403。
    const gate = ticketActorGate(engine, req, String(raw.ticket_id ?? ""));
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
  // issue#119 token 自助申请(面板自助+TTL+需批模式):档位不得高于自身(单调降权);
  // 自助即发/需批走 config/token-policy.json(缺省:admin=自助即发,受邀者=需批);申请/发放全入 token.* 域事件。
  if (req.method === "POST" && url.pathname === "/v1/tokens/request") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const p = principalOf(req);
    const caller = p?.user;
    const callerScope = (p?.scope ?? "chat") as TokenScope;
    if (!caller) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    const want = String(raw.scope ?? "") as TokenScope;
    if (!["admin", "panel", "chat", "worker"].includes(want)) {
      sendJson(res, 400, { error: "bad scope(许 admin/panel/chat/worker)" });
      return true;
    }
    if (!canRequestScope(callerScope, want)) {
      engine.emit("token.requested", `user:${caller}`, { scope: want, mode: "denied" });
      sendJson(res, 403, { error: `越权申请:scope "${callerScope}" 不得申请 "${want}"(单调降权,fail-closed)` });
      return true;
    }
    // issue#263:自助申请也要过成员档案校验 —— 名字对不上时新票照样收窄不到东西,只是白多一份可被偷的凭据。
    const named = checkPrincipal(engine.persons(), caller, want);
    if (!named.ok) {
      engine.emit("token.requested", `user:${caller}`, { scope: want, mode: "denied" });
      sendJson(res, 403, { error: named.error });
      return true;
    }
    const ttl = typeof raw.ttl_hours === "number" && raw.ttl_hours > 0 ? Math.min(raw.ttl_hours, 720) : 72; // 默认 72h,上限 30d(#101 §6 时效哲学)
    const note = typeof raw.note === "string" ? raw.note.slice(0, 200) : undefined;
    const mode = requestMode(engine.stateDir, caller, callerScope);
    engine.emit("token.requested", `user:${caller}`, { scope: want, ttl_hours: ttl, mode });
    if (mode === "self") {
      const action = issueToken(engine.stateDir, { user: caller, scope: want, ttlHours: ttl, label: "self-service", created_by: caller });
      engine.emit("token.issued", `user:${caller}`, { scope: want, expires_ts: action.expires_ts ?? null, via: "self", by: caller });
      sendJson(res, 200, { ok: true, token: action.tokens[0], user: caller, scope: want, expires_ts: action.expires_ts ?? null });
      return true;
    }
    // 需批模式:进 Inbox 审批链(#106 渠道审批同链;role=approval 卡,票主=申请人本人可看)
    const r = engine.submit({ text: `token 自助申请:${want} 档(有效期 ${ttl}h)${note ? `;${note}` : ""}`, trigger: formatTrigger({ instance: engine.nodeId, lane: "system", identity: caller }), consumer: caller, kind: "token-request", execHint: "external" });
    engine.askHuman(r.ticketId, {
      question: `token 自助申请:${caller} 申请 ${want} 档(有效期 ${ttl}h)${note ? `;${note}` : ""}`,
      options: ["批准", "拒绝"],
      role: "approval",
    });
    const table = readTokenRequests(engine.stateDir);
    table[r.ticketId] = { ticket: r.ticketId, user: caller, scope: want, ttl_hours: ttl, ...(note !== undefined ? { note } : {}), created_ts: new Date().toISOString() };
    writeTokenRequests(engine.stateDir, table);
    sendJson(res, 200, { ok: true, pending: true, ticket: r.ticketId });
    return true;
  }
  if (req.method === "GET" && url.pathname.startsWith("/v1/tokens/requests/")) {
    const ticketId = url.pathname.slice("/v1/tokens/requests/".length);
    const gate = ticketOwnerGate(engine, req, ticketId);
    if (!gate.ok) {
      sendJson(res, gate.status, { error: gate.error });
      return true;
    }
    const rec = readTokenRequests(engine.stateDir)[ticketId];
    if (!rec) {
      sendJson(res, 404, { error: "no such token request" });
      return true;
    }
    const t = engine.getTicket(ticketId);
    let answer: string | null = null;
    try {
      const stack = t?.human ? (JSON.parse(t.human) as { role?: string; answer?: string | null }[]) : [];
      answer = stack.filter((s) => s.role === "approval").at(-1)?.answer ?? null;
    } catch { /* 坏人回合栈=按未答处理 */ }
    if (answer === null) {
      sendJson(res, 200, { status: "pending", ticket: ticketId, scope: rec.scope });
      return true;
    }
    if (answer !== "批准") {
      sendJson(res, 200, { status: "rejected", ticket: ticketId, scope: rec.scope });
      return true;
    }
    // 幂等发放:token-request:<ticket> 只发一次;首查回全票,再查脱敏(仅一次交付)。
    const label = `token-request:${ticketId}`;
    const prior = tokenByLabel(engine.stateDir, label);
    if (prior) {
      sendJson(res, 200, { status: "issued", token: maskToken(prior[0]), scope: rec.scope, masked: true });
      return true;
    }
    const approver = verifiedUser(req) ?? "approval";
    const action = issueToken(engine.stateDir, { user: rec.user, scope: rec.scope, ttlHours: rec.ttl_hours, label, created_by: approver });
    engine.emit("token.issued", `user:${rec.user}`, { scope: rec.scope, expires_ts: action.expires_ts ?? null, via: "approval", ticket: ticketId, by: approver });
    sendJson(res, 200, { status: "issued", token: action.tokens[0], scope: rec.scope, expires_ts: action.expires_ts ?? null });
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
    if (!isAdmin(req)) {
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
    if (!isAdmin(req)) {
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
      if (!isAdmin(req)) {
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
    const scope = viewScopeOf(req, new Grants(engine.db));
    const person = viewerPerson(req, url, new Grants(engine.db));
    const rows: TicketRow[] = engine.listTickets(stage).filter((t) =>
      (person === undefined || t.consumer === person || t.visibility === "public") &&
      (visibleTo(scope, triggerUser(t.trigger)) || visibleTo(scope, t.consumer)));
    sendJson(res, 200, { tickets: rows });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/ticket") {
    const scope = viewScopeOf(req, new Grants(engine.db));
    const person = viewerPerson(req, url, new Grants(engine.db));
    const show = engine.ticketShow(url.searchParams.get("id") ?? "");
    const t = show.ticket;
    const visible = !!t &&
      (person === undefined || t.consumer === person || t.visibility === "public") &&
      (visibleTo(scope, triggerUser(t.trigger)) || visibleTo(scope, t.consumer));
    if (!visible) {
      sendJson(res, 404, { error: "no such ticket (for this principal)" });
      return true;
    }
    // issue#236 &track=N:回包加 data.tool_trace(每派遣 ≤N 条,≤1024 clamp;跨派遣只读聚合)。缺省(不带 track)= 形状不变。
    const track = url.searchParams.get("track");
    if (track !== null && t) {
      const n = Math.min(Math.max(Number.parseInt(track, 10) || 1, 1), 1024);
      sendJson(res, 200, { ...show, data: { tool_trace: engine.toolTrace(t.id, { trace: n }) } });
      return true;
    }
    sendJson(res, 200, show);
    return true;
  }
  // ---- issue#148 A 路:跨实例 skill 只读取数面(GET /v1/skills 清单 + GET /v1/skills/<id>/<path> 正文) ----
  // 权限 = scope 档位闸 且 grants 闸(skill:<id> read,ResourceResolver);身份=票面(具名票 person=user;legacy 只吃 `*` 行)。
  // 不可见/不存在/越界一律 404 同形(no such skill (for this principal));清单带 dirHash 式 sha256(接收端本地重算比对)。
  if (req.method === "GET" && (url.pathname === "/v1/skills" || url.pathname.startsWith("/v1/skills/"))) {
    const p = principalOf(req);
    const person = isSharedTicket(req) ? null : (p?.user ?? null);
    const callerScope = (p?.scope ?? "worker") as SkillScope;
    const grants = new Grants(engine.db);
    try {
      grants.syncCatalog(loadResources(engine.stateDir).all);
    } catch {
      /* 无资源目录:grant 判不到资源 → fail-closed */
    }
    const resolver = new ResourceResolver(grants);
    const visible = listSkillEntries(engine.stateDir, callerScope, person, resolver, "read");
    const skillsDir = join(engine.stateDir, "skills");
    const relOf = (absPath: string): string => relative(skillsDir, absPath).split(sep).join("/");
    if (url.pathname === "/v1/skills") {
      const items = [];
      for (const e of visible) {
        const b = skillBundleFiles(skillsDir, e.path);
        if (!b) continue;
        items.push({
          id: e.id,
          name: e.name,
          description: e.description,
          category: e.category,
          scope: e.scope,
          path: relOf(e.path),
          sha256: dirHash(b.files),
          files: [...b.files.keys()].sort(),
        });
      }
      sendJson(res, 200, { skills: items });
      return true;
    }
    const notFound = (): true => {
      sendJson(res, 404, { error: "no such skill (for this principal)" });
      return true;
    };
    const restRaw = url.pathname.slice("/v1/skills/".length);
    const slash = restRaw.indexOf("/");
    const rawId = slash < 0 ? restRaw : restRaw.slice(0, slash);
    const rawFile = slash < 0 ? "" : restRaw.slice(slash + 1);
    let id: string;
    let file: string;
    try {
      id = decodeURIComponent(rawId);
      file = rawFile.split("/").map((seg) => decodeURIComponent(seg)).join("/");
    } catch {
      return notFound();
    }
    const segs = file.split("/");
    if (!file || file.includes("\\") || file.startsWith("/") || segs.includes("..") || segs.includes(".")) return notFound();
    const hit = visible.find((e) => e.id === id || e.name === id);
    const bundle = hit ? skillBundleFiles(skillsDir, hit.path) : undefined;
    const bytes = bundle?.files.get(file);
    if (!hit || !bundle || bytes === undefined) return notFound();
    sendJson(res, 200, { id: hit.id, name: hit.name, file, sha256: createHash("sha256").update(bytes).digest("hex"), content: bytes.toString("utf8") });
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
    const person = viewerPerson(req, url, new Grants(engine.db));
    const wall = person === undefined && isAdmin(req);
    const repo = url.searchParams.get("repo") ?? undefined;
    const src = url.searchParams.get("source") ?? undefined;
    sendJson(res, 200, { query: q, hits: engine.wiki.search(q, { repo, limit: Number(url.searchParams.get("limit") ?? "20"), person: person ?? wp?.user, all: wall, source: src }) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/tree") {
    const wp = principalOf(req);
    const person = viewerPerson(req, url, new Grants(engine.db));
    const wall = person === undefined && isAdmin(req);
    sendJson(res, 200, { repos: engine.wiki.tree({ person: person ?? wp?.user, all: wall }) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/page") {
    const repo = url.searchParams.get("repo") ?? "";
    const path = url.searchParams.get("path") ?? "";
    const wp = principalOf(req);
    // 与 search/tree 同闸(?person= 收窄):清单收窄了正文照给=泄漏原样在。
    const person = viewerPerson(req, url, new Grants(engine.db));
    const wall = person === undefined && isAdmin(req);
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
    // issue#112 一次性登录票兑换(魔法链接/配对码)+ 受邀认领:匿名可达(闸层只豁免这三口),票=一次性+短命 fail-closed;
    // 兑换成功即发设备票(principals.json,label=设备名)并落 httpOnly cookie——cookie 本体=票面,吊销即拒。
    if (url.pathname === "/v1/auth/exchange" || url.pathname === "/v1/auth/pair" || url.pathname === "/v1/auth/claim") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "POST required" });
        return true;
      }
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON body" });
        return true;
      }
      const code = typeof body.code === "string" ? body.code : "";
      const persistent = body.remember === true || body.remember === "true";
      if (code && codeSpent(code)) {
        sendJson(res, 401, { error: "兑换失败(已失效或被限流)" });
        return true;
      }
      if (url.pathname === "/v1/auth/claim") {
        // 受邀认领:认领码(claim_code 语义,一次性)→ person 绑定 → 发 chat 级设备票(§33.6 按人收窄面)。
        const person = typeof body.person === "string" ? body.person : "";
        const claimed = engine.claimBind(code, person);
        if (!claimed.ok) {
          codeTried(code);
          sendJson(res, 401, { error: claimed.error });
          return true;
        }
        // 时效两源同调(勾选=30 天档,不勾=10 分钟会话档):cookie Max-Age 与票面 expires_ts 必须同时给,
        // 否则「cookie 活着、票已死」→ 每次请求 401 空转到 cookie 自然过期。
        const invitee = issueToken(engine.stateDir, { user: person, scope: "chat", label: `邀请认领:${person}`, ttlHours: persistent ? TOKEN_TTL_HOURS.long : TOKEN_TTL_HOURS.session, created_by: verifiedUser(req) ?? "local" });
        engine.emit(invitee.event, `user:${invitee.user}`, { scope: invitee.scope, by: "invite-claim" });
        res.setHeader("set-cookie", `cospi_token=${encodeURIComponent(invitee.tokens[0]!)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${persistent ? 2592000 : 600}`);
        sendJson(res, 200, { ok: true, user: person, scope: "chat" });
        return true;
      }
      const hit = engine.loginTicketConsume(code);
      if (!hit.ok) {
        codeTried(code);
        sendJson(res, 401, { error: hit.error });
        return true;
      }
      const device = issueToken(engine.stateDir, {
        user: hit.user,
        scope: hit.scope === "admin" || hit.scope === "panel" || hit.scope === "worker" ? hit.scope : "chat",
        label: hit.kind === "pair" ? "配对设备" : "魔法链接设备",
        ttlHours: persistent ? TOKEN_TTL_HOURS.long : TOKEN_TTL_HOURS.session,
      });
      engine.emit(device.event, `user:${device.user}`, { scope: device.scope, by: hit.kind });
      res.setHeader("set-cookie", `cospi_token=${encodeURIComponent(device.tokens[0]!)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${persistent ? 2592000 : 600}`);
      sendJson(res, 200, { ok: true, user: hit.user, scope: hit.scope });
      return true;
    }
    // issue#112 受邀邀请(owner 面板生成):admin 专属;认领码=claim_code 语义(一次性+10 分钟,重发废旧)。
    if (url.pathname === "/v1/admin/invites") {
      if (!isAdmin(req)) {
        sendJson(res, 403, { error: "邀请管理仅 admin" });
        return true;
      }
      if (req.method === "GET") {
        sendJson(res, 200, engine.inviteList());
        return true;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "GET/POST required" });
        return true;
      }
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON body" });
        return true;
      }
      const externalId = typeof body.external_id === "string" ? body.external_id.trim() : "";
      if (!externalId) {
        sendJson(res, 400, { error: "external_id required(受邀者标识)" });
        return true;
      }
      const invite = engine.claimIssue("panel", externalId);
      sendJson(res, 201, { code: invite.code, expires_ts: invite.expiresTs, link: `/panel#claim=${invite.code}` });
      return true;
    }

    if (url.pathname === "/v1/admin/tokens") {
      // issue#77 凭据即身份:发新/轮换/作废票面(principals.json;admin 专属,fail-closed)。单写者=daemon 命令面,
      // 离线走 cospi token 的锁直写同语义;动作一律入 domain_events(token.issued|rotated|revoked)可审计。
      if (!isAdmin(req)) {
        sendJson(res, 403, { error: "token 管理仅 admin(凭据即身份:admin token=管理员)" });
        return true;
      }
      const tk = { read: readPrincipals, mask: maskToken, issue: issueToken, rotate: rotateToken, revoke: revokeToken };
      if (req.method === "GET") {
        // 时效与使用史随清单一同回显(#261):面板/CLI 要能分辨「这张票还有多久死」「上次什么时候被用过」「谁签发的」,否则 401 时只能猜。
        sendJson(res, 200, Object.entries(tk.read(engine.stateDir)).map(([t, d]) => ({ token: tk.mask(t), user: d.user, scope: d.scope ?? "chat", label: d.label ?? null, created_ts: d.created_ts ?? null, created_by: d.created_by ?? null, last_used_ts: d.last_used_ts ?? null, expires_ts: d.expires_ts ?? null })));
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
      // #261:按把(key)还是按人(user)定位必须显式。缺省 key = 最小口径:一次动作最多只影响一把,
      // 不会出现「以为全吊了、实际还剩两把」;要整人断开就显式 match:"user"。
      const match = raw.match === "user" ? ("user" as const) : ("key" as const);
      const by = verifiedUser(req) ?? "local";
      // issue#263 签发即校验:daemon 命令面与 CLI 离线直写同一条口径 —— user 对不上成员档案就拒发。
      // 作废(revoke)不查:清掉一个错名字恰恰是撤销这条动作,不能因为名字不存在就办不了。
      const tier = (raw.scope as "admin" | "panel" | "chat" | "worker" | undefined) ?? "chat";
      if (action === "issue" || (action === "rotate" && match === "user")) {
        const named = checkPrincipal(engine.persons(), who, tier);
        if (!named.ok) {
          sendJson(res, 400, { error: named.error });
          return true;
        }
      }
      const out =
        action === "rotate"
          ? tk.rotate(engine.stateDir, who, { match, by })
          : action === "revoke"
            ? tk.revoke(engine.stateDir, who, { match })
            : // --ttl 两把尺收口:CLI 在线走 daemon 命令面时也要带时效(ttl_hours→ttlHours),与 /v1/tokens/request 同一把尺(上限 720h)。
              tk.issue(engine.stateDir, { user: who, scope: tier, ...(typeof raw.hard_cny === "number" ? { hard_cny: raw.hard_cny } : {}), ...(typeof raw.soft_cny === "number" ? { soft_cny: raw.soft_cny } : {}), ...(typeof raw.label === "string" ? { label: raw.label } : {}), ...(typeof raw.ttl_hours === "number" ? { ttlHours: Math.min(Math.max(raw.ttl_hours, 0), 720) } : {}), created_by: by });
      if (!out) {
        sendJson(res, 404, { error: match === "user" ? `无匹配凭据:user "${who}" 名下没有票` : "无匹配凭据(match=key 时 who 需为 principals.json 里的完整票面;按人吊销请带 match:\"user\")" });
        return true;
      }
      // 域事件载荷恒脱敏(#261):作废票面只留掩码,加 remaining 让审计能分辨「这个人还剩几把」。
      engine.emit(out.event, `user:${out.user}`, { scope: out.scope, revoked: out.revoked.map(tk.mask), remaining: out.remaining, by });
      // 响应体:新票原文要交给调用方(否则轮换=把设备上的票打死又不再给一把),作废侧的旧票已失效 ⇒ 掩码。
      sendJson(res, 201, { ...out, revoked: out.revoked.map(tk.mask) });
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
    const admin = isAdmin(req);
    const caller = verifiedUser(req);
    const { store, close } = workspace();
    try {
      if (url.pathname === "/v1/admin/workspace/curate") {
        // 受信命令面(legacy=daemon.secret/CLI 命令面,admin 级)可代指定 person 提审(pending 归该人自审);
        // 这不是对话/归属面的身份声明(那些面自报 person 一律不采信,#157)。
        const person = claimedPerson(req, raw) ?? (selfReportTrusted(req) ? str(raw.person) : undefined) ?? (!admin ? caller : undefined);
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
  // 授权面写(issue#204):daemon 全程持 write.lock ⇒ 一程写者面(daemon 管理面)是唯一在线写入口。
  // 这一面的形状:读=纯读(答真源原文,不碰库);写=先在 daemon 单线程事件循环内把派生索引对回真源,
  // 再动那一行 ⇒ ① 不与 CLI 抢 write.lock(daemon 活着时 CLI 授权面拒写,这条是唯一的在线改动路);
  // ② 手工编辑 config/grants.json 后重启 daemon 就生效(过去读的是旧派生索引,漂移无 409 可查)。
/** 授权面读:解析真源文件(不 importGrantsText、不改库),坏文件回 undefined=拒(不猜)。 */
function readGrantsTruth(path: string): { subject: string; resource_id: string; level: "read" | "use"; note: string | null }[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  const file = raw as { version?: unknown; grants?: { subject?: unknown; resource_id?: unknown; level?: unknown; note?: unknown }[] };
  if (!file || typeof file !== "object" || file.version !== 1 || !Array.isArray(file.grants)) return undefined;
  const out: { subject: string; resource_id: string; level: "read" | "use"; note: string | null }[] = [];
  for (const g of file.grants) {
    if (!g || typeof g.subject !== "string" || typeof g.resource_id !== "string" || (g.level !== "read" && g.level !== "use")) return undefined;
    out.push({ subject: g.subject, resource_id: g.resource_id, level: g.level, note: typeof g.note === "string" ? g.note : null });
  }
  return out;
}

  if (url.pathname === "/v1/admin/grants") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "POST required" });
      return true;
    }
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: `grant write denied: ${SENSITIVE_WRITE_PORTS["/v1/admin/grants"]?.resource}` });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const action = typeof raw.action === "string" ? raw.action : "list";
    const truthPath = join(engine.stateDir, "config", "grants.json");
    try {
      const grants = new Grants(engine.db, { truth: { path: truthPath } });
      if (action === "list") {
        // 读=纯读(与 tools/grant-audit.mjs 同口径):真源在就答真源,并把「文件 vs 派生索引」的分叉标出来。
        // 只答派生索引 = 把漂移读成"一切正常";整表重导也不会自动追平 ⇒ 必须看得见。
        if (existsSync(truthPath)) {
          const truth = readGrantsTruth(truthPath);
          if (truth === undefined) {
            sendJson(res, 400, { ok: false, error: `grants 真源文件坏(整表重导会被拒):${truthPath}` });
            return true;
          }
          const db = grants.grants();
          const seen = new Set(db.map((r) => `${r.subject}\u0000${r.resource_id}\u0000${r.level}`));
          sendJson(res, 200, {
            ok: true,
            source: "truth" as const,
            drift: truth.some((r) => !seen.has(`${r.subject}\u0000${r.resource_id}\u0000${r.level}`)),
            grants: truth.map((r) => ({ subject: r.subject, resource_id: r.resource_id, level: r.level, note: r.note })),
          });
          return true;
        }
        sendJson(res, 200, { ok: true, source: "db" as const, drift: false, grants: grants.grants() });
        return true;
      }
      // 写:先在 daemon 事件循环内把派生索引整表对回真源(坏真源=抛=拒这一笔,不猜),再重建 catalog,最后动那一行。
      if (existsSync(truthPath)) importGrantsText(engine.db, readFileSync(truthPath, "utf8"), truthPath);
      else grants.syncTruth();
      grants.syncCatalog(loadResources(engine.stateDir).all);
      const subject = typeof raw.subject === "string" ? raw.subject : "";
      const resourceId = typeof raw.resource_id === "string" ? raw.resource_id : "";
      if (!subject || !resourceId) {
        sendJson(res, 400, { error: "subject 与 resource_id 必填" });
        return true;
      }
      if (action === "add") {
        if (grants.resource(resourceId) === undefined) {
          sendJson(res, 404, { ok: false, error: `未登记资源:${resourceId}(先装/建资源并同步 catalog,不给悬空 grant)` });
          return true;
        }
        const level = raw.level === "read" ? "read" : "use";
        grants.grant(subject, resourceId, level, typeof raw.note === "string" ? raw.note : "daemon 管理面");
        sendJson(res, 200, { ok: true, grant: { subject, resource_id: resourceId, level } });
        return true;
      }
      if (action === "remove") {
        const gone = grants.revoke(subject, resourceId);
        sendJson(res, gone ? 200 : 404, gone ? { ok: true } : { ok: false, error: `没有这条 grant:${subject} → ${resourceId}` });
        return true;
      }
      sendJson(res, 400, { error: `action 只认 list|add|remove,收到:${action}` });
      return true;
    } catch (e) {
      sendJson(res, 500, { error: String((e as Error)?.message ?? e) });
      return true;
    }
  }
  // ---- 跨身份只读权限项(read.all):审计面 + 写面(两把门都只给管理档;其余 403) ----
  // 一条权限项 = 一行 resource_grant(subject → perm:read.all,level=read),真源仍是 config/grants.json ⇒
  // 与技能/MCP 授权同一张清单,不另建第二份清单。读面答**此刻真的在效**的持有情况(派生索引=运行时读的
  // 就是它,答真源原文会把"改了文件但没重启"读成"一切正常");写面先对回真源再动那一行(同 /v1/admin/grants
  // 的单写者纪律)。非管理档 403 是两件事:既看不到别人的持有情况,也不给自己发跨身份读(自授 = 没有审计)。
  if (url.pathname === "/v1/admin/permissions") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: `read.all denied: ${SENSITIVE_WRITE_PORTS["/v1/admin/permissions"]?.resource}` });
      return true;
    }
    const truthPath = join(engine.stateDir, "config", "grants.json");
    const grants = new Grants(engine.db, { truth: { path: truthPath } });
    if (req.method === "GET" || req.method === "HEAD") {
      const now = new Date().toISOString();
      // 过期行照列但标出来:此刻已不生效,列出来是为了「谁曾经拿到过」也查得动。
      const active = (g: { expires_ts: string | null }) => g.expires_ts === null || g.expires_ts > now;
      const rows = grants.grants();
      const holders = rows
        .filter((g) => g.resource_id === READ_ALL_RESOURCE)
        .map((g) => ({ subject: g.subject, level: g.level, granted_by: g.granted_by, granted_ts: g.created_ts, expires_ts: g.expires_ts, active: active(g) }));
      // 按人委托同面可查:一条委托 = 一行授权,不另建第二份名单(否则「谁能看某个人的票」无处可查 = 审计空洞)。
      const delegations = rows
        .filter((g) => g.resource_id.startsWith(READ_PERSON_PREFIX))
        .map((g) => ({
          subject: g.subject,
          person: g.resource_id.slice(READ_PERSON_PREFIX.length),
          level: g.level,
          granted_by: g.granted_by,
          granted_ts: g.created_ts,
          expires_ts: g.expires_ts,
          active: active(g),
        }));
      sendJson(res, 200, { ok: true, permission: READ_ALL_RESOURCE, holders, delegations });
      return true;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "GET|POST required" });
      return true;
    }
    let pbody: Record<string, unknown>;
    try {
      pbody = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const action = typeof pbody.action === "string" ? pbody.action : "";
    if (action !== "grant" && action !== "revoke") {
      sendJson(res, 400, { error: "action 只认 grant|revoke" });
      return true;
    }
    const subject = typeof pbody.subject === "string" ? pbody.subject.trim() : "";
    // 不给 `*`:`*` = 任意主体(含匿名基线),拿来当跨身份通行证等于把「默认关闭」翻成「默认全开」。
    if (!subject || subject === "*") {
      sendJson(res, 400, { error: "subject 必填且必须是具名主体(person:<名> 或 group:@<组>)" });
      return true;
    }
    // 与 Grants 的存储键同一份归一:裸名补 `person:`、`@组` 补 `group:@组`(否则裸名落库后永远匹配不上读者)。
    const target = normalizeGrantSubject(subject);
    const resource = permissionResource(pbody.resource);
    if (!resource.ok) {
      sendJson(res, 400, { error: resource.error });
      return true;
    }
    const operator = verifiedUser(req) ?? principalOf(req)?.user;
    try {
      // 写前先把派生索引对回真源(坏真源=抛=拒这一笔,不猜),否则手工改过的文件会被旧索引覆盖回去。
      if (existsSync(truthPath)) importGrantsText(engine.db, readFileSync(truthPath, "utf8"), truthPath);
      else grants.syncTruth();
      if (action === "grant") {
        const expires = typeof pbody.expires === "string" && pbody.expires.trim() ? pbody.expires.trim() : undefined;
        if (expires !== undefined && !(Date.parse(expires) > Date.now())) {
          sendJson(res, 400, { error: "expires 必须是未来的 ISO 时刻(给一个已过期或读不出来的时刻没有意义:要长期有效就不填)" });
          return true;
        }
        grants.grant(target, resource.resource, "read", typeof pbody.note === "string" ? pbody.note : "面板授权面", {
          ...(expires ? { expires } : {}),
          ...(operator ? { by: operator } : {}),
        });
        sendJson(res, 200, { ok: true, grant: { subject: target, resource_id: resource.resource, level: "read", ...(expires ? { expires } : {}) } });
        return true;
      }
      const gone = grants.revoke(target, resource.resource);
      sendJson(res, gone ? 200 : 404, gone ? { ok: true } : { ok: false, error: `没有这条 grant:${target} → ${resource.resource}` });
      return true;
    } catch (e) {
      sendJson(res, 500, { error: String((e as Error)?.message ?? e) });
      return true;
    }
  }

  // issue#255:委托只读的**本人自管面**。一条委托 = 一行 resource_grant(读者 → `perm:read.person:<被读者>`),
  // 仍落那张授权清单 ⇒ 不新建第二份名单;与 /v1/admin/permissions 读写的也是同一张表。
  // 档位口径:非管理档只碰**自己名下**那几条(= 决定「谁能读我的票」),碰别人名下 = 403(不是静默忽略);
  // 管理档全量。自授一律拒(读者 = 被读者),且非管理档不能把自己写成读者 ⇒ 「给自己发跨身份读」仍无口子。
  if (url.pathname === "/v1/delegations") {
    const caller = verifiedUser(req) ?? principalOf(req)?.user;
    if (caller === undefined) {
      sendJson(res, 403, { error: `delegation requires a named principal: ${SENSITIVE_WRITE_PORTS["/v1/delegations"]?.resource}` });
      return true;
    }
    const admin = isAdmin(req);
    const truthPath = join(engine.stateDir, "config", "grants.json");
    const grants = new Grants(engine.db, { truth: { path: truthPath } });
    const nowIso = new Date().toISOString();
    const active = (g: { expires_ts: string | null }) => g.expires_ts === null || g.expires_ts > nowIso;
    // 「自己名下」= 被读者是本人。非管理档既查不到别人的委托,也写不进别人的名单。
    // 一条面管两种形状:perm:read.person:<id>(放开只读)与 perm:op.person:<id>(放开动手),都不给通配态。
    const ownerOf = (resourceId: string): string | undefined =>
      resourceId.startsWith(READ_PERSON_PREFIX)
        ? resourceId.slice(READ_PERSON_PREFIX.length)
        : resourceId.startsWith(OP_PERSON_PREFIX)
          ? resourceId.slice(OP_PERSON_PREFIX.length)
          : undefined;
    const mine = (g: { resource_id: string }) => {
      const owner = ownerOf(g.resource_id);
      return owner !== undefined && (admin || owner === caller);
    };
    type GrantRow = { subject: string; resource_id: string; level: string; granted_by: string | null; created_ts: string; expires_ts: string | null };
    const row = (g: GrantRow) => ({
      subject: g.subject,
      person: ownerOf(g.resource_id) ?? "",
      level: g.level,
      granted_by: g.granted_by,
      granted_ts: g.created_ts,
      expires_ts: g.expires_ts,
      active: active(g),
    });

    if (req.method === "GET" || req.method === "HEAD") {
      sendJson(res, 200, { ok: true, delegations: grants.grants().filter(mine).map(row) });
      return true;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "GET|POST required" });
      return true;
    }
    let dbody: Record<string, unknown>;
    try {
      dbody = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const action = typeof dbody.action === "string" ? dbody.action : "";
    if (action !== "grant" && action !== "revoke") {
      sendJson(res, 400, { error: "action 只认 grant|revoke" });
      return true;
    }
    const readerRaw = typeof dbody.subject === "string" ? dbody.subject.trim() : "";
    if (!readerRaw || readerRaw === "*") {
      sendJson(res, 400, { error: "subject(读者)必填且必须是具名主体(person:<名> 或 group:@<组>)" });
      return true;
    }
    // 读者键与 /v1/admin/permissions 同法先归一:裸名 `assistant` 落库后匹配不上任何读者(读面按
    // `person:<id>` 查),会写成「发出去了但永不生效」的哑授权 ⇒ 这里先归一再落。
    const reader = normalizeGrantSubject(readerRaw);
    // 被读者缺省 = 调用方自己(「放开我的数据给谁」);要写别人的名字得是管理档。
    const owner = typeof dbody.person === "string" && dbody.person.trim() ? dbody.person.trim() : caller;
    if (!admin && owner !== caller) {
      sendJson(res, 403, { error: `delegation write denied: ${SENSITIVE_WRITE_PORTS["/v1/delegations"]?.resource}` });
      return true;
    }
    if (reader === owner || reader === `person:${owner}`) {
      sendJson(res, 400, { error: "不能把自己委托给自己读(自授没有审计意义:要放开自己的数据,读者填别人)" });
      return true;
    }
    const level = dbody.level === undefined ? "read" : dbody.level;
    if (level !== "read" && level !== "use") {
      sendJson(res, 400, { error: "level 只认 read(放开只读)或 use(放开动手:流转/审批回复/派单)" });
      return true;
    }
    // 两种形状走同一条面:read = 看得动我的账,use = 动得了我的票;都只落到具体的人,不给通配态。
    const resource = level === "use" ? `${OP_PERSON_PREFIX}${owner}` : `${READ_PERSON_PREFIX}${owner}`;
    try {
      // 写前把派生索引对回真源(坏真源=拒这一笔,不猜),与 /v1/admin/permissions 同口径。
      if (existsSync(truthPath)) importGrantsText(engine.db, readFileSync(truthPath, "utf8"), truthPath);
      else grants.syncTruth();
      if (action === "grant") {
        const expires = typeof dbody.expires === "string" && dbody.expires.trim() ? dbody.expires.trim() : undefined;
        if (expires !== undefined && !(Date.parse(expires) > Date.now())) {
          sendJson(res, 400, { error: "expires 必须是未来的 ISO 时刻(要长期有效就不填)" });
          return true;
        }
        grants.grant(reader, resource, level, typeof dbody.note === "string" ? dbody.note : "本人自管委托", {
          ...(expires ? { expires } : {}),
          by: caller,
        });
        // 审计要答得出「谁给的、什么时候」:授予与撤销各落一条域事件,挂在**被放开的那个人**名下。
        engine.emit("delegation.granted", `person:${owner}`, { by: caller, reader, level, ...(expires ? { expires } : {}) });
        sendJson(res, 200, { ok: true, delegation: { subject: reader, person: owner, level, ...(expires ? { expires } : {}) } });
        return true;
      }
      // 收回按**人**收,不按形状收:一条委托的 read 与 use 两档一起收回。
      // 少收一档 = 调用方以为收回了、实际还能继续动手 ⇒ 宁可多收,不给「以为关了其实还开着」留口子。
      const gone = [READ_PERSON_PREFIX, OP_PERSON_PREFIX].map((p) => ({ level: p === OP_PERSON_PREFIX ? "use" : "read", resource: `${p}${owner}` })).filter((r) => grants.revoke(reader, r.resource));
      if (gone.length === 0) {
        sendJson(res, 404, { error: `没有这条委托:${reader} → ${owner}` });
        return true;
      }
      for (const r of gone) engine.emit("delegation.revoked", `person:${owner}`, { by: caller, reader, level: r.level });
      sendJson(res, 200, { ok: true, revoked: gone.map((r) => r.level) });
      return true;
    } catch (e) {
      sendJson(res, 500, { error: String((e as Error)?.message ?? e) });
      return true;
    }
  }

  if (req.method === "GET" && url.pathname === "/v1/admin/workspace/pending") {
    if (!workspace) {
      sendJson(res, 503, { error: "workspace store unavailable" });
      return true;
    }
    const { store, close } = workspace();
    try {
      const admin = isAdmin(req);
      const person = viewerPerson(req, url, new Grants(engine.db)) ?? verifiedUser(req);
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
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "ignored-files denied: admin/legacy required" });
      return true;
    }
    sendJson(res, 200, enumerateIgnored(resolveRuntime(engine.stateDir), { ticketStage: (id) => engine.getTicket(id)?.stage }));
    return true;
  }
  if (req.method === "GET" && (url.pathname === "/v1/admin/ignored-files/tail" || url.pathname === "/v1/admin/ignored-files/download")) {
    if (!isAdmin(req)) {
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
  // ---- 契约:daemon 日志只读 tail(<stateDir>/daemon.log;与 ignored-files/tail 的 tailText 同形游标;行出进程前过出口脱敏) ----
  if (url.pathname === "/v1/admin/logs/tail") {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" });
      return true;
    }
    // admin 门与 ignored-files 同口径(#77:admin 全量,普通票/foreign 一律 403)。
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "logs tail denied: admin/legacy required" });
      return true;
    }
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), TAIL_MAX_LINES);
    const offset = Math.max(Number(url.searchParams.get("offset") ?? 0) || 0, 0);
    const abs = join(engine.stateDir, "daemon.log");
    if (!existsSync(abs)) {
      // 文件缺失 = 200 空窗(与空文件的 tailText 同形),不是 500。
      sendJson(res, 200, { path: "daemon.log", lines: [], totalLines: 0, nextOffset: offset, eof: true, windowed: false });
      return true;
    }
    const t = tailText(abs, limit, offset);
    // 出口脱敏单一收口(core redactSecrets/SecretVault#redact,与 engine.scrubOut 同口径):每行出进程前过闸。
    sendJson(res, 200, { path: "daemon.log", lines: t.lines.map((l) => engine.vault.redact(l).text), totalLines: t.totalLines, nextOffset: t.nextOffset, eof: t.eof, windowed: t.windowed });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/ignored-files/clean") {
    if (!isAdmin(req)) {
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
  if (req.method === "POST" && url.pathname === "/v1/admin/agents/lifecycle") {
    // issue#117 子 agent 管理面:生命周期写口(启停/退役;retire=摘牌+活跃租约释放+存量票迁移)。
    // 敏感写口显式声明 + admin/legacy 门(#18 同口径);动作白名单校验后转 engine,回包 { ok, error?, migrated? }。
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: `agents lifecycle denied: ${SENSITIVE_WRITE_PORTS["/v1/admin/agents/lifecycle"]?.resource}` });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const action = typeof raw.action === "string" ? raw.action : "";
    if (!id || !["pause", "resume", "retire"].includes(action)) {
      sendJson(res, 400, { ok: false, error: "id 与 action(pause/resume/retire)必填" });
      return true;
    }
    sendJson(res, 200, engine.processorLifecycle(id, action as "pause" | "resume" | "retire"));
    return true;
  }
  if (url.pathname === "/v1/admin/drift/scan" || url.pathname === "/v1/admin/drift/patch" || url.pathname === "/v1/admin/drift/propose") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "POST required" });
      return true;
    }
    if (!isAdmin(req)) {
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
  // ---- issue#87 P0 观测三件套(A1 全链 trace / A2 调用归因 / C1 effect 队列):
  // 只读聚合(auditBundle 同源 + im_notify/effects 现成行,零新表零引擎改动);admin 门与 ignored-files
  // 同口径(#77:聚合面对降权主体关闭,普通/降权票一律 403);回包统一过 vault.redact 出口脱敏。 ----
  if (req.method === "GET" && url.pathname === "/v1/admin/trace") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "trace denied: admin/legacy required" });
      return true;
    }
    const ticketId = url.searchParams.get("ticket") ?? "";
    if (!ticketId) {
      sendJson(res, 400, { error: "ticket required" });
      return true;
    }
    const t = engine.getTicket(ticketId);
    if (!t) {
      sendJson(res, 404, { error: `no such ticket: ${ticketId}` });
      return true;
    }
    const assignments = engine.db.select().from(schema.assignment)
      .where(eq(schema.assignment.ticket_id, ticketId)).orderBy(schema.assignment.created_ts).all();
    const stages = engine.db.select().from(schema.stageHistory)
      .where(eq(schema.stageHistory.ticket_id, ticketId)).orderBy(schema.stageHistory.ts, schema.stageHistory.id).all();
    // 域事件按 subject 收口(auditBundle 同口径):ticket / 全部 assignment / 来源 trigger。
    const subjects = [`ticket:${ticketId}`, ...assignments.map((a) => `assignment:${a.id}`)];
    if (t.origin_trigger) subjects.push(`trigger:${t.origin_trigger}`);
    const events = engine.db.select().from(schema.domainEvents)
      .where(inArray(schema.domainEvents.subject, subjects)).orderBy(schema.domainEvents.id).all();
    const ledger = engine.db.select().from(schema.usageLedger)
      .where(eq(schema.usageLedger.ticket, ticketId)).orderBy(schema.usageLedger.ts, schema.usageLedger.id).all();
    // 出站环 effects:载荷 ticketId / assignmentId 命中即属本票(create_approval 等非票系效果不入链)。
    const effRefs = [sql`json_extract(payload,'$.ticketId') = ${ticketId}`];
    const asgIds = assignments.map((a) => a.id);
    if (asgIds.length) effRefs.push(inArray(sql`json_extract(payload,'$.assignmentId')`, asgIds));
    const effects = engine.db.select().from(schema.effects).where(or(...effRefs)).orderBy(schema.effects.id).all();
    // 出站环 im_notify:渠道侧懒建(表未建=本机无出站回执),缺席按空集,不当错误。
    let notifies: { ticket_id: string; assignment_id: string; sent_ts: string | null; claim_ts: string | null }[] = [];
    try {
      notifies = engine.db.select().from(schema.imNotify)
        .where(eq(schema.imNotify.ticket_id, ticketId)).all() as typeof notifies;
    } catch { /* 表未建 */ }
    // issue#236 &trace=N:每个 assignment 节点带 trace 数组(每派遣 N 条,≤1024 clamp);缺省(不带 trace)= 链形制不变。
    const traceN = url.searchParams.get("trace");
    const traces = traceN !== null ? engine.toolTrace(ticketId, { trace: Math.min(Math.max(Number.parseInt(traceN, 10) || 1, 1), 1024) }) : undefined;
    type ChainNode = { kind: string; id: string; ts: string; summary: string; detail?: unknown; trace?: unknown };
    const chain: ChainNode[] = [];
    if (t.origin_trigger) {
      const trg = engine.db.select().from(schema.triggerMsg).where(eq(schema.triggerMsg.id, t.origin_trigger)).get();
      if (trg) chain.push({ kind: "trigger", id: trg.id, ts: trg.ts, summary: snip(trg.text), detail: { source: trg.source, channel: trg.channel, sender: trg.sender } });
    }
    chain.push({
      kind: "ticket", id: t.id, ts: t.created_ts, summary: t.title,
      detail: { stage: t.stage, user: triggerUser(t.trigger), person: t.consumer, channel: engine.replyAddress(t) ?? "", model_alias: t.model_alias, stages },
    });
    for (const a of assignments) {
      chain.push({
        kind: "assignment", id: a.id, ts: a.created_ts,
        summary: `${a.status}${a.error ? `: ${snip(a.error, 80)}` : ""}`,
        detail: { status: a.status, started_ts: a.started_ts, ended_ts: a.ended_ts, tokens_in: a.tokens_in, tokens_out: a.tokens_out, cost: a.cost },
        ...(traces ? { trace: traces[a.id] ?? [] } : {}),
      });
    }
    if (t.report !== null) {
      chain.push({ kind: "report", id: t.id, ts: t.report_ts ?? t.updated_ts, summary: snip(t.report), detail: { report_ts: t.report_ts, dryrun: t.dryrun } });
    }
    for (const l of ledger) {
      chain.push({
        kind: "ledger", id: l.gw_request_id, ts: l.ts,
        summary: `${l.purpose ?? "-"} ${l.model_id ?? ""} cost=${l.cost}`,
        detail: {
          gw_request_id: l.gw_request_id, turn: l.assignment, ticket: l.ticket, purpose: l.purpose,
          alias: t.model_alias, user: l.identity, class: l.model_class, channel: l.consumer, basis: l.basis, amount: l.cost,
        },
      });
    }
    for (const e of events) {
      chain.push({ kind: "event", id: String(e.id), ts: e.ts, summary: e.type, detail: { subject: e.subject, data: e.data ? safeJson(e.data) : null } });
    }
    for (const n of notifies) {
      chain.push({
        kind: "im_notify", id: `${n.ticket_id}:${n.assignment_id}`, ts: n.sent_ts ?? n.claim_ts ?? t.created_ts,
        summary: n.sent_ts ? "im 回执已发" : "im 回执占位(在途)", detail: { assignment_id: n.assignment_id, sent_ts: n.sent_ts, claim_ts: n.claim_ts },
      });
    }
    for (const ef of effects) {
      chain.push({
        // effects 无 created/updated 列:时间线用 next_ts(入队=now,退避重试=下次到期)。
        kind: "effect", id: String(ef.id), ts: ef.next_ts,
        summary: `${ef.kind} ${ef.status}${ef.attempts > 1 ? ` ×${ef.attempts}` : ""}`,
        detail: { kind: ef.kind, status: ef.status, attempts: ef.attempts, next_ts: ef.next_ts, last_error: ef.last_error, once_key: ef.once_key, payload: safeJson(ef.payload) },
      });
    }
    chain.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    sendJson(res, 200, scrubDeep(engine, { ticket: t, chain }));
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/usage/attrib") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "usage attrib denied: admin/legacy required" });
      return true;
    }
    const ticket = url.searchParams.get("ticket");
    const gw = url.searchParams.get("gw_request_id");
    if (!ticket && !gw) {
      sendJson(res, 400, { error: "ticket or gw_request_id required" });
      return true;
    }
    // 环节归因直答用途:purpose=router/过滤/摘要/执行……;alias=票面 model_alias(无票行回退 model_id)。
    const rows = engine.db.select({
      gw_request_id: schema.usageLedger.gw_request_id, ts: schema.usageLedger.ts,
      identity: schema.usageLedger.identity, consumer: schema.usageLedger.consumer, purpose: schema.usageLedger.purpose,
      ticket: schema.usageLedger.ticket, assignment: schema.usageLedger.assignment,
      provider: schema.usageLedger.provider, model_id: schema.usageLedger.model_id, model_class: schema.usageLedger.model_class,
      tokens_in: schema.usageLedger.tokens_in, tokens_out: schema.usageLedger.tokens_out,
      cache_read: schema.usageLedger.cache_read, reasoning: schema.usageLedger.reasoning,
      transport: schema.usageLedger.transport, status: schema.usageLedger.status,
      latency_ms: schema.usageLedger.latency_ms, http_status: schema.usageLedger.http_status,
      cost: schema.usageLedger.cost, basis: schema.usageLedger.basis,
      t_alias: schema.ticket.model_alias,
    })
      .from(schema.usageLedger)
      .leftJoin(schema.ticket, eq(schema.usageLedger.ticket, schema.ticket.id))
      .where(and(ticket ? eq(schema.usageLedger.ticket, ticket) : undefined, gw ? eq(schema.usageLedger.gw_request_id, gw) : undefined))
      .orderBy(schema.usageLedger.ts, schema.usageLedger.id)
      .all();
    const entries = rows.map((r) => ({
      gw_request_id: r.gw_request_id,
      turn: r.assignment,
      ticket: r.ticket,
      purpose: r.purpose,
      alias: r.t_alias ?? r.model_id,
      user: r.identity,
      class: r.model_class,
      channel: r.consumer,
      basis: r.basis,
      amount: r.cost,
      ts: r.ts,
      assignment: r.assignment,
      provider: r.provider,
      model_id: r.model_id,
      model_class: r.model_class,
      tokens_in: r.tokens_in,
      tokens_out: r.tokens_out,
      cache_read: r.cache_read,
      reasoning: r.reasoning,
      transport: r.transport,
      status: r.status,
      latency_ms: r.latency_ms,
      http_status: r.http_status,
      cost: r.cost,
    }));
    sendJson(res, 200, scrubDeep(engine, { entries }));
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/effects") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "effects denied: admin/legacy required" });
      return true;
    }
    const status = url.searchParams.get("status") ?? undefined;
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
    const offset = Math.max(Number(url.searchParams.get("offset") ?? 0) || 0, 0);
    const where = status ? eq(schema.effects.status, status) : undefined;
    const rows = engine.db.select().from(schema.effects).where(where)
      .orderBy(desc(schema.effects.id)).limit(limit).offset(offset).all();
    const total = engine.db.select({ n: count() }).from(schema.effects).where(where).get()?.n ?? 0;
    sendJson(res, 200, scrubDeep(engine, {
      rows: rows.map((r) => {
        const p = safeJson(r.payload);
        const pk = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
        return {
          id: r.id,
          kind: r.kind,
          target: typeof pk.ticketId === "string" ? pk.ticketId : typeof pk.assignmentId === "string" ? pk.assignmentId : typeof pk.ref === "string" ? pk.ref : null,
          status: r.status,
          // 重试计数=effects.attempts 留痕(claim 每试 +1,含首试);失败态必带,排障看「试了几次」。
          retries: r.attempts,
          attempts: r.attempts,
          next_ts: r.next_ts,
          last_error: r.last_error,
          updated_at: null, // effects 无更新时间列(契约不加列):最近动作时间看 stage_history/domain_events
          once_key: r.once_key,
          payload: p,
        };
      }),
      total,
      limit,
      offset,
    }));
    return true;
  }
  // ---- issue#87 A5:OTLP 出库配置面板化(配置读写 + 三流游标/发送状态可视化) ----
  if (url.pathname === "/v1/admin/otlp/config") {
    if (req.method === "GET") {
      if (!isAdmin(req)) {
        sendJson(res, 403, { error: "otlp config denied: admin/legacy required" });
        return true;
      }
      sendJson(res, 200, scrubDeep(engine, otlpConfigView(readOtlpConfigFile(engine.stateDir))));
      return true;
    }
    if (req.method === "PUT") {
      // 敏感写口:外送端点=数据出口面,admin/legacy 专属(chat/降权/foreign 一律 403)。
      if (!isAdmin(req)) {
        sendJson(res, 403, { error: `otlp config write denied: ${SENSITIVE_WRITE_PORTS["/v1/admin/otlp/config"]?.resource}` });
        return true;
      }
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON body" });
        return true;
      }
      const prev: Partial<OtlpConfig> = readOtlpConfigFile(engine.stateDir).raw ?? {};
      // 与未给字段=沿用现值(合并语义:PUT 不清掉手工配过的 headers/service_name)。
      const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v.trim() : undefined);
      const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
      const endpoint = str(raw.endpoint) ?? prev.endpoint;
      if (typeof endpoint !== "string" || endpoint === "") {
        sendJson(res, 400, { error: "endpoint required" });
        return true;
      }
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch {
        sendJson(res, 400, { error: "endpoint 非合法 URL" });
        return true;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        sendJson(res, 400, { error: "endpoint 只接受 http(s) URL" });
        return true;
      }
      const intervalRaw = typeof raw.interval_s === "number" ? raw.interval_s : prev.interval_s ?? 60;
      if (!Number.isFinite(intervalRaw) || intervalRaw <= 0) {
        sendJson(res, 400, { error: "interval_s 非法" });
        return true;
      }
      const service_name = str(raw.service_name) ?? prev.service_name ?? "cospi";
      let headers = prev.headers;
      if (raw.headers !== undefined) {
        if (typeof raw.headers !== "object" || raw.headers === null || Array.isArray(raw.headers)) {
          sendJson(res, 400, { error: "headers 需为 string→string 对象" });
          return true;
        }
        const entries = Object.entries(raw.headers as Record<string, unknown>);
        if (entries.some(([, v]) => typeof v !== "string")) {
          sendJson(res, 400, { error: "headers 需为 string→string 对象" });
          return true;
        }
        headers = Object.fromEntries(entries.map(([k, v]) => [k, v as string]));
      }
      const cfg: OtlpConfig = {
        enabled: bool(raw.enabled, prev.enabled !== false),
        endpoint,
        service_name,
        interval_s: Math.max(10, Math.floor(intervalRaw)),
        traces: bool(raw.traces, prev.traces !== false),
        metrics: bool(raw.metrics, prev.metrics !== false),
        logs: bool(raw.logs, prev.logs !== false),
        ...(headers ? { headers } : {}),
      };
      // 落盘原子换(tmp+rename);生效语义=真:daemon 启动载入,改完重启生效(回包明示,不静默)。
      const p = join(engine.stateDir, "otlp.json");
      const tmp = `${p}.tmp`;
      writeFileSync(tmp, JSON.stringify(cfg, null, 2));
      renameSync(tmp, p);
      // 审计留痕(外送端点变更=数据出口面变更);端点过 vault.redact 再入事件,防夹带凭据。
      engine.emit("config.otlp", "otlp:config", {
        by: verifiedUser(req) ?? "admin",
        endpoint: engine.vault.redact(endpoint).text,
        enabled: cfg.enabled, traces: cfg.traces, metrics: cfg.metrics, logs: cfg.logs, interval_s: cfg.interval_s,
      });
      sendJson(res, 200, scrubDeep(engine, { ok: true, ...otlpConfigView(readOtlpConfigFile(engine.stateDir)) }));
      return true;
    }
    sendJson(res, 405, { error: "GET/PUT required" });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/otlp/status") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "otlp status denied: admin/legacy required" });
      return true;
    }
    // 三流各自游标 + 发送状态(失败计数/最近成功);游标=core 导出侧车 otlp.cursor.json,发送状态=daemon 每轮 flush 落的 otlp.status.json。
    const cfg = readOtlpConfigFile(engine.stateDir);
    const cursor = readOtlpCursor(engine.stateDir);
    const send = readOtlpSendStatus(engine.stateDir);
    const configured = !!cfg.raw && cfg.raw.enabled !== false && !!cfg.raw.endpoint;
    // 积压:logs=未出库事件行数;traces=未出库终态票数(与导出器同口径:每票首次进终态的 stage_history.id 水位);
    // metrics=累计口径全量重算,无游标无积压(null,不是 0)。
    const logsPending = engine.db.select({ n: count() }).from(schema.domainEvents).where(sql`rowid > ${cursor.ev}`).get()?.n ?? 0;
    const tracesPending = engine.db
      .select({ rid: sql<number>`MIN(${schema.stageHistory.id})` })
      .from(schema.stageHistory)
      .where(inArray(schema.stageHistory.stage, ["ready", "failed", "ended"]))
      .groupBy(schema.stageHistory.ticket_id)
      .having(sql`MIN(${schema.stageHistory.id}) > ${cursor.tkt}`)
      .all().length;
    const streamView = (s: OtlpStream): Record<string, unknown> => ({
      enabled: configured && (cfg.raw?.[s] !== false),
      cursor: s === "logs" ? cursor.ev : s === "traces" ? cursor.tkt : null,
      pending: s === "logs" ? logsPending : s === "traces" ? tracesPending : null,
      ...send[s],
    });
    sendJson(res, 200, scrubDeep(engine, {
      configured,
      cursor: { ev: cursor.ev, tkt: cursor.tkt, v: cursor.v },
      streams: { traces: streamView("traces"), metrics: streamView("metrics"), logs: streamView("logs") },
    }));
    return true;
  }
  // ---- issue#87 B1:用量趋势对比(两等长周期,本地自然日界;两本账分列不混算) ----
  if (req.method === "GET" && url.pathname === "/v1/admin/usage/compare") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "usage compare denied: admin/legacy required" });
      return true;
    }
    const days = intParam(url, "days", 7, 1, 90);
    // 窗口:近 N 本地日(含今日) 对 前 N 本地日;边界=本地零点(engine.dayCost/#95 同界)。
    const curStartDay = localDayOf(localMidnight(-(days - 1)).toISOString())!;
    const prevStartDay = localDayOf(localMidnight(-(2 * days - 1)).toISOString())!;
    const todayDay = localDayOf(localMidnight(0).toISOString())!;
    const rows = fetchUsageWindow(engine, localMidnight(-(2 * days - 1)).toISOString(), localMidnight(1).toISOString());
    type ByBasis = Map<string, UsageFig>;
    const bucket = (m: ByBasis, basis: string, r: UsageWindowRow): void => {
      let f = m.get(basis);
      if (!f) {
        f = emptyFig();
        m.set(basis, f);
      }
      addFig(f, r.calls, r.tokens_in, r.tokens_out, r.cost);
    };
    const curByDay = new Map<string, ByBasis>();
    const prevByDay = new Map<string, ByBasis>();
    const curTotal: ByBasis = new Map();
    const prevTotal: ByBasis = new Map();
    const dims: Record<string, Map<string, { cur: ByBasis; prev: ByBasis }>> = {
      user: new Map(), alias: new Map(), purpose: new Map(), class: new Map(), channel: new Map(),
    };
    // issue#321:分维五轴=user(身份段)/alias/purpose/class/channel(传输道=trigger 中段),与 state.ts 账行口径一致。
    const dimKey = (r: UsageWindowRow, dim: string): string =>
      (dim === "user" ? triggerUser(r.trigger) : dim === "alias" ? r.alias : dim === "purpose" ? r.purpose : dim === "class" ? r.model_class : triggerChannel(r.trigger)) ?? "(none)";
    for (const r of rows) {
      const day = localDayOf(r.ts);
      if (day === null) continue;
      const isCur = day >= curStartDay;
      const isPrev = !isCur && day >= prevStartDay;
      if (!isCur && !isPrev) continue;
      bucket(isCur ? curTotal : prevTotal, r.basis, r);
      const byDay = isCur ? curByDay : prevByDay;
      let dmap = byDay.get(day);
      if (!dmap) {
        dmap = new Map();
        byDay.set(day, dmap);
      }
      bucket(dmap, r.basis, r);
      for (const dim of Object.keys(dims)) {
        const key = dimKey(r, dim);
        let cell = dims[dim]!.get(key);
        if (!cell) {
          cell = { cur: new Map(), prev: new Map() };
          dims[dim]!.set(key, cell);
        }
        bucket(isCur ? cell.cur : cell.prev, r.basis, r);
      }
    }
    const dayRows = (byDay: Map<string, ByBasis>): ({ day: string; basis: string } & UsageFig)[] =>
      [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).flatMap(([day, m]) =>
        [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([basis, f]) => ({ day, basis, ...f })),
      );
    const totalRows = (m: ByBasis): ({ basis: string } & UsageFig)[] =>
      [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([basis, f]) => ({ basis, ...f }));
    const deltaRows = (): ({ basis: string } & UsageFig)[] => {
      const bases = new Set([...curTotal.keys(), ...prevTotal.keys()]);
      return [...bases].sort().map((basis) => {
        const c = curTotal.get(basis) ?? emptyFig();
        const p = prevTotal.get(basis) ?? emptyFig();
        return { basis, calls: c.calls - p.calls, tokens_in: c.tokens_in - p.tokens_in, tokens_out: c.tokens_out - p.tokens_out, cost: c.cost - p.cost };
      });
    };
    const dimRows = (dim: string): { key: string; basis: string; cur: UsageFig; prev: UsageFig; delta: UsageFig }[] => {
      const out: { key: string; basis: string; cur: UsageFig; prev: UsageFig; delta: UsageFig }[] = [];
      for (const [key, cell] of dims[dim]!) {
        for (const basis of new Set([...cell.cur.keys(), ...cell.prev.keys()])) {
          const c = cell.cur.get(basis) ?? emptyFig();
          const p = cell.prev.get(basis) ?? emptyFig();
          out.push({
            key, basis, cur: c, prev: p,
            delta: { calls: c.calls - p.calls, tokens_in: c.tokens_in - p.tokens_in, tokens_out: c.tokens_out - p.tokens_out, cost: c.cost - p.cost },
          });
        }
      }
      return out.sort((a, b) => b.cur.cost + b.prev.cost - (a.cur.cost + a.prev.cost));
    };
    sendJson(res, 200, scrubDeep(engine, {
      days,
      cur: { start: curStartDay, end: todayDay, byDay: dayRows(curByDay), total: totalRows(curTotal) },
      prev: { start: prevStartDay, end: curStartDay, byDay: dayRows(prevByDay), total: totalRows(prevTotal) },
      delta: deltaRows(),
      dims: Object.fromEntries(Object.keys(dims).map((d) => [d, dimRows(d)])),
    }));
    return true;
  }
  // ---- issue#87 B2:两本账对账视图(settled vs reported_external 逐日分列,差额可见不混算) ----
  if (req.method === "GET" && url.pathname === "/v1/admin/usage/recon") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "usage recon denied: admin/legacy required" });
      return true;
    }
    const days = intParam(url, "days", 7, 1, 90);
    const startDay = localDayOf(localMidnight(-(days - 1)).toISOString())!;
    const endDay = localDayOf(localMidnight(0).toISOString())!;
    const rows = fetchUsageWindow(engine, localMidnight(-(days - 1)).toISOString(), localMidnight(1).toISOString());
    const byDay = new Map<string, Map<string, UsageFig>>();
    for (const r of rows) {
      const day = localDayOf(r.ts);
      if (day === null) continue;
      let m = byDay.get(day);
      if (!m) {
        m = new Map();
        byDay.set(day, m);
      }
      let f = m.get(r.basis);
      if (!f) {
        f = emptyFig();
        m.set(r.basis, f);
      }
      addFig(f, r.calls, r.tokens_in, r.tokens_out, r.cost);
    }
    const dayList: string[] = [];
    for (let i = -(days - 1); i <= 0; i++) dayList.push(localDayOf(localMidnight(i).toISOString())!);
    const booksOf = (m: Map<string, UsageFig> | undefined): Record<string, unknown> => {
      const settled = m?.get("settled") ?? null;
      const external = m?.get("reported_external") ?? null;
      const other = [...(m ?? new Map<string, UsageFig>())].filter(([b]) => b !== "settled" && b !== "reported_external")
        .map(([basis, f]) => ({ basis, ...f }));
      // 差额=两本账对照值(展示用),不是并账:任何汇总仍按 basis 分列。
      return { settled, reported_external: external, other, diff: (settled?.cost ?? 0) - (external?.cost ?? 0) };
    };
    const dayRows = dayList.map((day) => ({ day, ...booksOf(byDay.get(day)) }));
    const totalM = new Map<string, UsageFig>();
    for (const m of byDay.values()) for (const [basis, f] of m) {
      let t = totalM.get(basis);
      if (!t) {
        t = emptyFig();
        totalM.set(basis, t);
      }
      addFig(t, f.calls, f.tokens_in, f.tokens_out, f.cost);
    }
    // recon.diff 事件(超阈值留痕,禁止静默改账)随视图展示;窗口内新→旧,至多 50 条。
    const diffs = engine.db.select({ id: schema.domainEvents.id, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
      .from(schema.domainEvents)
      .where(and(eq(schema.domainEvents.type, "recon.diff"), gte(schema.domainEvents.ts, localMidnight(-(days - 1)).toISOString()), lt(schema.domainEvents.ts, localMidnight(1).toISOString())))
      .orderBy(desc(schema.domainEvents.id))
      .limit(50)
      .all()
      .map((e) => ({ id: e.id, ts: e.ts, type: e.type, subject: e.subject, data: e.data ? safeJson(e.data) : null }));
    sendJson(res, 200, scrubDeep(engine, {
      days,
      start: startDay,
      end: endDay,
      rows: dayRows,
      totals: booksOf(totalM),
      recon_diffs: diffs,
    }));
    return true;
  }
  // ---- issue#87 C3:全局搜索(票/事件/日志跨面检索;输入 id/关键词直达对应面) ----
  if (req.method === "GET" && url.pathname === "/v1/admin/search") {
    if (!isAdmin(req)) {
      sendJson(res, 403, { error: "search denied: admin/legacy required" });
      return true;
    }
    const q = (url.searchParams.get("q") ?? "").trim();
    if (!q) {
      sendJson(res, 400, { error: "q required" });
      return true;
    }
    const limit = intParam(url, "limit", 20, 1, 100);
    const n = q.toLowerCase();
    // 票:id/标题;精确 id 命中置顶(搜 id 直达票详情)。
    const tickets = engine.db.select({ id: schema.ticket.id, title: schema.ticket.title, stage: schema.ticket.stage, trigger: schema.ticket.trigger, updated_ts: schema.ticket.updated_ts })
      .from(schema.ticket)
      .where(or(
        sql`instr(lower(COALESCE(${schema.ticket.id}, '')), ${n}) > 0`,
        sql`instr(lower(COALESCE(${schema.ticket.title}, '')), ${n}) > 0`,
      ))
      .orderBy(desc(schema.ticket.updated_ts))
      .limit(limit)
      .all()
      .sort((a, b) => Number(b.id.toLowerCase() === n) - Number(a.id.toLowerCase() === n));
    // 事件:id 精确命中(搜事件 id 直达)或 type/subject/data 关键词命中(排障搜关键词要能进事件行)。
    const events = engine.db.select({ id: schema.domainEvents.id, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
      .from(schema.domainEvents)
      .where(or(
        ...(/^\d+$/.test(q) ? [eq(schema.domainEvents.id, Number(q))] : []),
        sql`instr(lower(COALESCE(${schema.domainEvents.type}, '')), ${n}) > 0`,
        sql`instr(lower(COALESCE(${schema.domainEvents.subject}, '')), ${n}) > 0`,
        sql`instr(lower(COALESCE(${schema.domainEvents.data}, '')), ${n}) > 0`,
      ))
      .orderBy(desc(schema.domainEvents.id))
      .limit(limit)
      .all()
      .map((e) => ({ id: e.id, ts: e.ts, type: e.type, subject: e.subject, data: e.data ? safeJson(e.data) : null }));
    // 日志:daemon.log 尾窗(与 /v1/admin/logs/tail 同窗),命中行给行号直跳日志行查看器。
    const logLines: { line: number; text: string }[] = [];
    let logsWindowed = false;
    const logAbs = join(engine.stateDir, "daemon.log");
    if (existsSync(logAbs)) {
      const t = tailText(logAbs, TAIL_MAX_LINES, 0);
      logsWindowed = t.windowed;
      // tailText 只回尾 500 行;搜索扫整个尾窗(4MiB),行号=窗口内 1-based。
      const size = statSync(logAbs).size;
      const windowBytes = Math.min(size, TAIL_WINDOW_BYTES);
      const fd = openSync(logAbs, "r");
      let text: string;
      try {
        const buf = Buffer.allocUnsafe(windowBytes);
        readSync(fd, buf, 0, windowBytes, size - windowBytes);
        text = buf.toString("utf8");
      } finally {
        closeSync(fd);
      }
      if (logsWindowed) text = text.slice(text.indexOf("\n") + 1);
      const all = text.split("\n");
      if (all.length && all[all.length - 1] === "") all.pop();
      for (let i = 0; i < all.length && logLines.length < limit; i++) {
        if (all[i]!.toLowerCase().includes(n)) logLines.push({ line: i + 1, text: all[i]! });
      }
    }
    // 直达:精确票 id → 票详情;纯数字且事件 id 命中 → 事件行。
    const direct = tickets.some((t) => t.id.toLowerCase() === n)
      ? { kind: "ticket", id: tickets.find((t) => t.id.toLowerCase() === n)!.id }
      : /^\d+$/.test(q) && events.some((e) => String(e.id) === q)
        ? { kind: "event", id: q }
        : null;
    sendJson(res, 200, scrubDeep(engine, {
      q,
      tickets,
      events,
      logs: { lines: logLines, windowed: logsWindowed },
      direct: direct as { kind: "ticket" | "event"; id: string } | null,
    }));
    return true;
  }
  // ---- issue#96 §3 webmcp:agent 自控面板 MCP 工具面(JSON-RPC over HTTP;工具=DESIGN §4.2 登记表) ----
  // issue#152 无状态化(对齐 MCP 2026-07-28 修订的 Streamable HTTP):无 protocol session(不发/不校验
  // Mcp-Session-Id)、无 GET 长连接(修订已移除 GET stream,一律 405)、无心跳保活——每个 POST 自包含:
  // 默认回单个 JSON 对象;Accept 要求 SSE 时只回该请求作用域的 SSE 流(发完 final response 即关)。
  // 身份每请求现算(Bearer → principalOf),无 cookie/session;并发 POST 间零共享可变状态,daemon 重启不丢握手。
  if (url.pathname === "/v1/mcp") {
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      sendJson(res, 405, { error: "POST required (stateless MCP Streamable HTTP; GET stream removed in 2026-07-28)" });
      return true;
    }
    if (!isPrincipal(req)) {
      // fail-closed:上游鉴权闸缺席时工具面也不放行匿名(闸在场时匿名先被 401)。
      sendJson(res, 401, { error: "mcp face requires a verified principal" });
      return true;
    }
    const raw = (await readReqBody(req)).toString("utf8");
    let msg: { id?: number | string | null; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return true;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request (batch not supported)" } });
      return true;
    }
    // 通知(无 id / notifications/*):202 空体,不回消息。
    if (msg.id === undefined || msg.method.startsWith("notifications/")) {
      res.writeHead(202).end();
      return true;
    }
    const reply = (payload: unknown): void => {
      if ((req.headers.accept ?? "").includes("text/event-stream")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      } else {
        sendJson(res, 200, payload);
      }
    };
    const rpcResult = (result: unknown): void => reply({ jsonrpc: "2.0", id: msg.id, result });
    const rpcError = (code: number, message: string): void => reply({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    const params = (msg.params ?? {}) as Record<string, unknown>;
    if (msg.method === "initialize") {
      // 无状态(#152):不记「是否已初始化」,任意时刻可重发;不签 session 号(无 Mcp-Session-Id)。
      rpcResult({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2026-07-28",
        capabilities: { tools: {} },
        serverInfo: { name: "cospi", version: "0.1.0" },
        instructions:
          "cospi webmcp(issue#96 §3 agent 自控面板工具面):工具集=DESIGN §4.2 MCP 工具登记表,只出登记清单内工具;" +
          "返回面按 token 分权——admin/legacy 全量、普通票仅本人;写工具(触发漂移巡检)admin-only。" +
          "无状态 HTTP(MCP 2026-07-28):无 session、无 GET 流、每请求 Bearer,可直接 tools/call,无需先 initialize。",
      });
      return true;
    }
    if (msg.method === "ping") {
      rpcResult({});
      return true;
    }
    if (msg.method === "tools/list") {
      // issue#159:清单按票面档位收窄(=tools/call 准入同源)——看不见的档位也调不到。
      const listScope = (principalOf(req)?.scope ?? "chat") as SkillScope;
      rpcResult({
        tools: WEB_MCP_TOOLS.filter((t) => (t.scopes ?? WEB_TOOL_ALL_SCOPES).includes(listScope)).map(({ name, title, description, inputSchema }) => ({
          name,
          title,
          description,
          inputSchema,
        })),
      });
      return true;
    }
    if (msg.method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      if (!WEB_MCP_TOOLS.some((t) => t.name === name)) {
        // 不暴露未登记工具:登记表之外的名字一律 -32602。
        rpcError(-32602, `unknown tool: ${name}`);
        return true;
      }
      const toolArgs = (typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {}) as Record<string, unknown>;
      const r = webMcpToolCall(engine, req, drift, name, toolArgs);
      // issue#147: 审计留痕与 stdio 面同口径(mcp.tool_called / mcp.tool_denied,载荷带 tool/scope/user;拒另有 reason)。
      const callerP = principalOf(req);
      const auditBase = { tool: name, scope: callerP?.scope ?? null, user: callerP?.user ?? null };
      const auditSubject = callerP?.user ? `user:${callerP.user}` : "user:";
      if ("error" in r) {
        engine.emit("mcp.tool_denied", auditSubject, { ...auditBase, reason: `${r.status} ${r.error}` });
        rpcResult({ content: [{ type: "text", text: `${r.status} ${r.error}` }], isError: true });
      } else {
        engine.emit("mcp.tool_called", auditSubject, auditBase);
        rpcResult({ content: [{ type: "text", text: JSON.stringify(scrubDeep(engine, r.payload), null, 2) }] });
      }
      return true;
    }
    rpcError(-32601, `method not found: ${msg.method}`);
    return true;
  }
  // #347:员工包导出/导入 HTTP 面 —— 面板走服务面,不直接写 state 目录。
  if (req.method === "POST" && url.pathname === "/v1/admin/employee/export") {
    const body = JSON.parse((await readReqBody(req)).toString("utf8")) as { employeeId?: string; out?: string };
    if (!body.employeeId || !body.out) { sendJson(res, 400, { error: "employeeId 和 out 必填" }); return true; }
    const r = exportEmployee(engine.stateDir, body.employeeId, { out: body.out });
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/employee/import") {
    const body = JSON.parse((await readReqBody(req)).toString("utf8")) as { file?: string; employeeId?: string };
    if (!body.file) { sendJson(res, 400, { error: "file 必填" }); return true; }
    const r = importEmployee(engine.stateDir, body.file, body.employeeId ? { employeeId: body.employeeId } : {});
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }

  // ---- Phase 2: Automation Center API (issue #382) ----

  // GET /v1/admin/automations - list automations
  if (req.method === "GET" && url.pathname === "/v1/admin/automations") {
    const status = url.searchParams.get("status");
    const employeeId = url.searchParams.get("employee_id");
    
    let sql = "SELECT * FROM automation WHERE 1=1";
    const params: (string | number)[] = [];
    
    if (status) {
      sql += " AND status = ?";
      params.push(status);
    }
    
    if (employeeId) {
      sql += " AND employee_selector LIKE ?";
      params.push(`%${employeeId}%`);
    }
    
    sql += " ORDER BY created_at DESC";
    
    const results = await engine.db.$client.prepare(sql).all(...params);
    sendJson(res, 200, { automations: results });
    return true;
  }

  // POST /v1/admin/automations - create automation
  if (req.method === "POST" && url.pathname === "/v1/admin/automations") {
    const body = JSON.parse((await readReqBody(req)).toString("utf8")) as {
      name?: string;
      description?: string;
      employee_selector?: Record<string, unknown>;
      employee_scope?: string;
      trigger_config?: Record<string, unknown>;
      execution_mode?: string;
      max_retries?: number;
      timeout_seconds?: number;
      budget_limit?: number;
      permissions?: string[];
      reporting_config?: Record<string, unknown>;
    };
    
    if (!body.name || !body.employee_selector || !body.trigger_config) {
      sendJson(res, 400, { error: "name, employee_selector, trigger_config 必填" });
      return true;
    }
    
    const id = `auto_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();
    
    await engine.db.$client.prepare(`
      INSERT INTO automation (
        id, name, description, employee_selector, employee_scope, trigger_config,
        execution_mode, max_retries, timeout_seconds, budget_limit, permissions,
        reporting_config, enabled, status, version, total_runs, successful_runs,
        failed_runs, total_cost, created_at, created_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      body.name,
      body.description || null,
      JSON.stringify(body.employee_selector),
      body.employee_scope || "personal",
      JSON.stringify(body.trigger_config),
      body.execution_mode || "autonomous",
      body.max_retries || 3,
      body.timeout_seconds || null,
      body.budget_limit || null,
      JSON.stringify(body.permissions || []),
      JSON.stringify(body.reporting_config || {}),
      0,
      "draft",
      1,
      0,
      0,
      0,
      0,
      now,
      "admin",
      now,
    );
    
    sendJson(res, 200, { id, message: "Automation created successfully" });
    return true;
  }

  // GET /v1/admin/automations/:id - get automation details
  const automationMatch = url.pathname.match(/^\/v1\/admin\/automations\/([^\/]+)$/);
  if (req.method === "GET" && automationMatch) {
    const automationId = automationMatch[1];
    
    const results = await engine.db.$client.prepare(`
      SELECT * FROM automation WHERE id = ?
    `).all(automationId) as Array<Record<string, unknown>>;
    
    if (results.length === 0) {
      sendJson(res, 404, { error: "Automation not found" });
      return true;
    }
    
    sendJson(res, 200, { automation: results[0] });
    return true;
  }

  // PATCH /v1/admin/automations/:id - update automation
  if (req.method === "PATCH" && automationMatch) {
    const automationId = automationMatch[1];
    const body = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    
    const now = Date.now();
    const updates: string[] = [];
    const params: (string | number | null)[] = [];
    
    if (body.name !== undefined) {
      updates.push("name = ?");
      params.push(body.name as string);
    }
    if (body.description !== undefined) {
      updates.push("description = ?");
      params.push(body.description as string);
    }
    if (body.enabled !== undefined) {
      updates.push("enabled = ?");
      params.push(body.enabled ? 1 : 0);
    }
    if (body.status !== undefined) {
      updates.push("status = ?");
      params.push(body.status as string);
    }
    
    if (updates.length === 0) {
      sendJson(res, 400, { error: "No fields to update" });
      return true;
    }
    
    updates.push("updated_at = ?");
    params.push(now);
    params.push(automationId);
    
    await engine.db.$client.prepare(`
      UPDATE automation SET ${updates.join(", ")} WHERE id = ?
    `).run(...params);
    
    sendJson(res, 200, { message: "Automation updated successfully" });
    return true;
  }

  // GET /v1/admin/automations/:id/runs - list automation runs
  const runsMatch = url.pathname.match(/^\/v1\/admin\/automations\/([^\/]+)\/runs$/);
  if (req.method === "GET" && runsMatch) {
    const automationId = runsMatch[1];
    const limit = parseInt(url.searchParams.get("limit") || "50", 10);
    
    const results = await engine.db.$client.prepare(`
      SELECT * FROM automation_run
      WHERE automation_id = ?
      ORDER BY started_at DESC
      LIMIT ?
    `).all(automationId, limit);
    
    sendJson(res, 200, { runs: results });
    return true;
  }

  // GET /v1/admin/event-sources - list event sources
  if (req.method === "GET" && url.pathname === "/v1/admin/event-sources") {
    const results = await engine.db.$client.prepare(`
      SELECT * FROM event_source ORDER BY created_at DESC
    `).all();
    
    sendJson(res, 200, { event_sources: results });
    return true;
  }

  // POST /v1/admin/event-sources - create event source
  if (req.method === "POST" && url.pathname === "/v1/admin/event-sources") {
    const body = JSON.parse((await readReqBody(req)).toString("utf8")) as {
      name?: string;
      type?: string;
      config?: Record<string, unknown>;
    };
    
    if (!body.name || !body.type) {
      sendJson(res, 400, { error: "name and type 必填" });
      return true;
    }
    
    const id = `evtsrc_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();
    
    await engine.db.$client.prepare(`
      INSERT INTO event_source (id, name, type, config, enabled, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      body.name,
      body.type,
      JSON.stringify(body.config || {}),
      1,
      now,
      "admin",
    );
    
    sendJson(res, 200, { id, message: "Event source created successfully" });
    return true;
  }

  // GET /v1/admin/monitoring/stats - get monitoring statistics
  if (req.method === "GET" && url.pathname === "/v1/admin/monitoring/stats") {
    const automationStats = await engine.db.$client.prepare(`
      SELECT
        COUNT(*) as total_automations,
        SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) as enabled_automations,
        SUM(total_runs) as total_runs,
        SUM(successful_runs) as successful_runs,
        SUM(failed_runs) as failed_runs,
        SUM(total_cost) as total_cost
      FROM automation
    `).get();
    
    const runStats = await engine.db.$client.prepare(`
      SELECT
        COUNT(*) as total_runs,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_runs,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed_runs,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) as running_runs
      FROM automation_run
    `).get();
    
    sendJson(res, 200, {
      automation_stats: automationStats,
      run_stats: runStats,
    });
    return true;
  }

  return false;
}
