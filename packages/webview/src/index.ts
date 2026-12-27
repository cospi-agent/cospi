import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { isAdmin, principalOf, rankAtLeast, viewScopeOf, visibleTo, visibleSubjects, parseEnvKeyName, parseEnvExpiry, envExpired, Grants, type Engine, type EnvDeclSource } from "@cospi/core";
import { openEventStream } from "./events.ts";
import { askQuestion } from "./ask.ts";
import { archivePreview, buildState, driftSnapshot, envView, eventsAggregate, eventsPage, historyIndex, registryView, traceChain, treeView, type ArchivePreview, type DriftSnapshotView, type EnvView, type EventsAggregate, type EventsPage, type HistoryResult, type PiExtensionView, type RegistryView, type TreeView } from "./state.ts";

export type PanelRouter = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/** issue#150 面板「技能」tab 数据面(provider 由 daemon 注入,实现=cospi/cli skillspanel;改形状两侧同步 ui/api.ts)。 */
export interface PanelSkillEnvRequirement {
  key: string;
  required: boolean;
  secret: boolean;
  set: boolean;
}
export interface PanelSkillRow {
  name: string;
  description: string;
  category: string;
  scope: string | null;
  relPath: string;
  version: string | null;
  sha256: string | null;
  source: string | null;
  env: PanelSkillEnvRequirement[];
  /** grant 覆盖(谁可用):subject=票面上的 person/组名,level=read|use。只给覆盖,不含敏感信息。 */
  grants: { subject: string; level: string }[];
}
export interface PanelSkillsView {
  generated_ts: string;
  installed: PanelSkillRow[];
  hint?: string;
}
export interface PanelMarketRow {
  name: string;
  description: string;
  category: string;
  version: string;
  installed: boolean;
  updatable: boolean;
}
export interface PanelMarketView {
  source: string;
  entries: PanelMarketRow[];
  error?: string;
}
export interface PanelSkillsProvider {
  list(engine: Engine, req: object): PanelSkillsView;
  market(engine: Engine, q: { search?: string; category?: string; source?: string }): Promise<PanelMarketView>;
  act(engine: Engine, body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  /** 技能声明的 env 键(无插件命名空间)是否 secret:写面据此打码,不让残影漏出。 */
  isSecretKey(engine: Engine, key: string): boolean;
  /** issue#150:技能 env 声明并入 /panel/env 聚合面(scope:shared,键名原样;secret 按声明打码)。 */
  envDecls(engine: Engine): EnvDeclSource[];
}

/** issue#153:插件页面区域——插件 api.page 声明的页面清单(只元信息,不含 html 体)。 */
export interface PanelPluginPage {
  plugin: string;
  name: string;
  title: string;
  path: string;
}

/**
 * issue#260 登录面清单:面板登录页该渲染哪些登录入口,由后端答,UI 只渲染结果。
 * 形状镜像 `packages/webview/ui/src/api.ts` 的同名接口(那边 `local` 可缺,缺=没有 ⇒ 消费侧不猜),改一侧两处同步。
 */
export interface PanelLoginView {
  /** true=`<stateDir>/oidc.json` 配到了能用的程度 ⇒ OIDC 主 CTA 上板;false=这条门不存在。 */
  oidc: boolean;
  /** OIDC 授权入口前缀(CTA 的 href 由它拼);`oidc:false` 时不给——没有门就不给按钮。 */
  oidc_url?: string;
  /**
   * issue#277 本机免登录面此刻存不存在(环回绑定 ∧ 名单里有那把会话票 ∧ 名单 0600)。
   * 恒有值:这条门不存在时答 `false`,不给 `undefined`——探针回包是「这台部署开了哪些入口」的完整陈述,少答一个入口也算说谎。
   * 判定式不在本包(见 `mountPanel` 的 `keylessOpen`):本包只转述注入的结论,不自己判。
   */
  local: boolean;
}

/** Vite 构建产物(pnpm --filter @cospi/webview build);未构建时给 503 提示而不是空页。 */
const DIST_DIR = fileURLToPath(new URL("../web", import.meta.url));
/** OIDC 授权入口的路径真源在 `packages/cli/src/oidc-login.ts`(`OIDC_LOGIN_PATH`);这里只镜像字面量,两侧同改。 */
const OIDC_LOGIN_PATH = "/v1/oidc/login";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/** 文本类构建产物才值得 gzip;图片/字体已压缩,再压是白烧 CPU。 */
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".map", ".txt"]);

interface CachedAsset {
  mtimeMs: number;
  size: number;
  raw: Buffer;
  gzip?: Buffer;
}

/**
 * dist/ 是构建产物、进程内不可变。按 (mtime,size) 缓存原文与 gzip 结果:
 * 每请求只做一次 stat(微秒级),不再同步读 340KB 大盘、也避免压缩重复计算。
 */
const ASSET_CACHE = new Map<string, CachedAsset>();

function loadAsset(file: string): CachedAsset | undefined {
  let st;
  try {
    st = statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  const hit = ASSET_CACHE.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  const raw = readFileSync(file);
  const fresh: CachedAsset = { mtimeMs: st.mtimeMs, size: st.size, raw };
  ASSET_CACHE.set(file, fresh);
  return fresh;
}

function acceptsGzip(req: IncomingMessage): boolean {
  const h = req.headers["accept-encoding"];
  const v = Array.isArray(h) ? h.join(",") : h ?? "";
  return /\bgzip\b/i.test(v);
}

/** issue#96 问一问:模型网关=面板同进程端口(回环自调,socket 实际落点最准;IPv6 加括号)。 */
function gatewayBase(req: IncomingMessage): string {
  const port = req.socket?.localPort ?? 0;
  const addr = req.socket?.localAddress ?? "127.0.0.1";
  if (!port) throw new Error("无法定位模型网关(请求无本地端口)");
  const host = addr.startsWith("::ffff:") ? addr.slice(7) : addr.includes(":") ? `[${addr}]` : addr;
  return `http://${host}:${port}`;
}

/**
 * issue#260:`<stateDir>/oidc.json` 配到位了没有。
 *
 * 判定式与 `packages/cli/src/oidc-login.ts` 的 `handleOidc` 同一条(缺文件 / 读不进 / 缺 `issuer` / 缺 `client_id`
 * 在那边回 503,在这里回 `oidc:false`)。面板不自己判这条门开没开,只把结论交给 UI 渲染。
 * 每请求现读、不缓存:热改 `oidc.json` 刷新即见,与 `OidcFaceDeps.config` 同一纪律。
 */
function oidcFaceOpen(engine: Engine): boolean {
  let raw: string;
  try {
    raw = readFileSync(join(engine.stateDir, "oidc.json"), "utf8");
  } catch {
    return false;
  }
  try {
    const cfg = JSON.parse(raw) as { issuer?: unknown; client_id?: unknown };
    return typeof cfg.issuer === "string" && cfg.issuer.trim() !== "" && typeof cfg.client_id === "string" && cfg.client_id.trim() !== "";
  } catch {
    return false; // 坏 JSON 与缺文件同档:这条门不开(与 handleOidc 的 503 同口径)
  }
}

/** 发一个 dist/ 文件;不存在返回 false(调用方决定回退 index 还是 503)。 */
function serveAsset(req: IncomingMessage, res: ServerResponse, file: string): boolean {
  const asset = loadAsset(file);
  if (!asset) return false;
  const ext = `.${(file.split(".").pop() ?? "").toLowerCase()}`;
  const isIndex = file === join(DIST_DIR, "index.html");
  const headers: Record<string, string | number> = {
    "content-type": MIME[ext] ?? "application/octet-stream",
    // 部署后 index.html 必须立刻失效,哈希资产可永久缓存。
    "cache-control": isIndex ? "no-store" : "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    vary: "accept-encoding",
  };
  let body = asset.raw;
  if (acceptsGzip(req) && COMPRESSIBLE.has(ext) && asset.raw.length >= 1024) {
    asset.gzip ??= gzipSync(asset.raw, { level: 6 });
    body = asset.gzip;
    headers["content-encoding"] = "gzip";
  }
  // 显式 length:浏览器可显示进度,也避免 chunked 传输的额外开销。
  headers["content-length"] = String(body.length);
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}

/**
 * Router for the task-flow panel under `/panel`: the single-page UI, its JSON
 * snapshot and the SSE event tail. Returns false for anything else so the host
 * server can keep handling its own routes.
 */
export function mountPanel(engine: Engine, opts: { budgets?: () => { user: string; used: number; hard: number | null; soft: number | null }[]; piExtensions?: () => PiExtensionView[]; publicUrl?: string; skills?: PanelSkillsProvider; pluginPages?: () => PanelPluginPage[];
    approvals?: () => { pending: { id: string; kind: string; person_id: string; path: string; status: string; created_ts: string }[]; stuck: { id: string; kind: string; person_id: string; path: string; status: string; created_ts: string }[] };
    /** issue#277 免登录门此刻开没开 = 注入的判定式(缺省=没有这条门,不猜)。 */
    keylessOpen?: () => boolean } = {}): PanelRouter {
  return (req, res, url) => {
    const path = url.pathname;
    const isPanel = path === "/panel" || path === "/panel/" || path.startsWith("/panel/");
    const isState = path === "/panel/state";
    const isEvents = path === "/panel/events";
    const isAudit = path === "/panel/audit";
    // issue#84 只读查看器端点(report 全文 / drift 全量 diff)+ 事件游标页(/panel/events?since=「加载更多」)
    // + §6 终态回溯(/panel/history)与 §7 注册盘点(/panel/registry)。
    const isReport = path === "/panel/report";
    const isDrift = path === "/panel/drift";
    const isHistory = path === "/panel/history";
    const isRegistry = path === "/panel/registry";
    const isAsk = path === "/panel/ask";
    // issue#236 只读聚合面:/panel/trace(全链 trace,assignment 节点带 trace 数组)+ /panel/decisions(决策回放,库 ∪ 归档)。
    const isTrace = path === "/panel/trace";
    const isDecisions = path === "/panel/decisions";
    // issue#241 票树(父子链)只读面:/panel/tree(面板画派生树;父子链真源=ticket.parent_id)。
    const isTree = path === "/panel/tree";
    const isEventsPage = isEvents && url.searchParams.has("since");
    if (!isPanel && !isState && !isEvents && !isAudit && !isReport && !isDrift && !isHistory && !isRegistry) return false;

    if (path === "/panel/login") {
      // issue#260 登录面清单:登录页要渲染哪些登录入口,由这一处答(面板不自己判,也不猜配置)。
      // 匿名可达 ⇒ 已列进 `packages/modelgw/src/app.ts` 的豁免名单:登录框本身就在闸内数据面 401 之后才渲染,
      // 探针若在闸内就永远问不到「这台部署开没开 OIDC」——与 /panel/assets/* 同一条自锁理由。
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json", allow: "GET" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return true;
      }
      const oidc = oidcFaceOpen(engine);
      // 免登录门同理:本包不判「这台部署有没有免登录门」(判定式要读 stateDir 的名单与绑定,都在 cli 那侧),
      // 只转述注入的 `keylessOpen`。没注入 ⇒ 答 false:宁可少给一个入口,也不给一个点不动的按钮。
      const local = opts.keylessOpen?.() === true;
      const view: PanelLoginView = { oidc, ...(oidc ? { oidc_url: OIDC_LOGIN_PATH } : {}), local };
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(view));
      return true;
    }

    if (path === "/panel/env") {
      // issue#101 env 面板面:GET=清单/残影/作用域/必填/过期状态(secret 全打码,值零明文);
      // POST/DELETE=管理档写(设置动作入域事件 env.set:操作者+键名,不含值)。
      if (req.method === "GET" || req.method === "HEAD") {
        const view: EnvView = envView(engine, opts.skills?.envDecls(engine));
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(view));
        return true;
      }
      if (!isAdmin(req)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "admin scope required(env 写)" }));
        return true;
      }
      // 走到这里必有已验证身份(isAdmin 已含「有身份」),取票面身份名只为一行审计留痕。
      const operator = principalOf(req)!.user;
      if (req.method === "POST") {
        void (async () => {
          try {
            const chunks: Buffer[] = [];
            for await (const c of req) {
              chunks.push(c as Buffer);
              if (chunks.reduce((n, b) => n + b.length, 0) > 16_384) throw new Error("body too large");
            }
            const raw = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { key?: unknown; value?: unknown; expires?: unknown };
            const key = typeof raw.key === "string" ? raw.key : "";
            const value = typeof raw.value === "string" ? raw.value : "";
            if (!parseEnvKeyName(key)) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "key 须为 <插件名>:<KEY>(scope 形)或旧全局形 [A-Za-z_][A-Za-z0-9_]*" }));
              return;
            }
            if (!value) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "value 必填(空密钥是静默故障)" }));
              return;
            }
            let expires: string | undefined;
            if (typeof raw.expires === "string" && raw.expires.trim()) {
              expires = parseEnvExpiry(raw.expires); // 无法解析=可行动报错
              if (envExpired(expires)) throw new Error(`--expires 已过期(${expires}),没有意义:要失效就 rm,要供给就给未来时刻`);
            }
            const declared = envView(engine, opts.skills?.envDecls(engine)).entries.find((e) => e.key === key);
            // issue#150:技能声明的 env 键不在插件 envView 里,同样按 secret 声明打码(设进来也不许回显残影)。
            const secret = declared?.secret === true || (opts.skills !== undefined && opts.skills.isSecretKey(engine, key));
            const r = engine.envSet(key, value, { operator, ...(expires ? { expires } : {}), ...(secret ? { secret: true } : {}) });
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: true, key, hint: r.hint }));
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: String((err as Error)?.message ?? err).slice(0, 300) }));
          }
        })();
        return true;
      }
      if (req.method === "DELETE") {
        engine.envDelete(url.searchParams.get("key") ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return true;
      }
      res.writeHead(405, { "content-type": "application/json", allow: "GET, POST, DELETE" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return true;
    }

    if (path === "/panel/plugins/pages") {
      // issue#153 插件页面区域:GET /panel/plugins/pages = 插件 api.page 声明清单(只元信息;HTML 由 /v1/plugin/<名>/<路径> 提供)。
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json", allow: "GET" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ pages: opts.pluginPages?.() ?? [] }));
      return true;
    }

    if (opts.skills !== undefined && (path === "/panel/skills" || path === "/panel/skills/market")) {
      // issue#150 面板「技能」tab:GET /panel/skills=已装清单(按票面 .can 过滤;env 只给键名+设/未设,零明文);
      // GET /panel/skills/market=市场浏览(管理档专属的目录面);POST /panel/skills=install|update|remove(写,门同 env 写)。
      const skills = opts.skills;
      if (req.method === "GET" || req.method === "HEAD") {
        if (path === "/panel/skills/market") {
          if (!isAdmin(req)) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "market requires the admin tier (admin scope or the trusted shared ticket)" }));
            return true;
          }
          void (async () => {
            try {
              const view = await skills.market(engine, {
                ...(url.searchParams.get("search") ? { search: url.searchParams.get("search")! } : {}),
                ...(url.searchParams.get("category") ? { category: url.searchParams.get("category")! } : {}),
                ...(url.searchParams.get("source") ? { source: url.searchParams.get("source")! } : {}),
              });
              res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
              res.end(JSON.stringify(view));
            } catch (err) {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: String((err as Error)?.message ?? err).slice(0, 300) }));
            }
          })();
          return true;
        }
        try {
          const view = skills.list(engine, req);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(req.method === "HEAD" ? undefined : JSON.stringify(view));
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String((err as Error)?.message ?? err).slice(0, 300) }));
        }
        return true;
      }
      if (req.method === "POST" && path === "/panel/skills") {
        if (!isAdmin(req)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "admin scope required(技能写)" }));
          return true;
        }
        void (async () => {
          try {
            const chunks: Buffer[] = [];
            for await (const c of req) {
              chunks.push(c as Buffer);
              if (chunks.reduce((n, b) => n + b.length, 0) > 16_384) throw new Error("body too large");
            }
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            const r = await skills.act(engine, body);
            res.writeHead(r.status, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(r.body));
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: String((err as Error)?.message ?? err).slice(0, 300) }));
          }
        })();
        return true;
      }
      res.writeHead(405, { "content-type": "application/json", allow: "GET, POST" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return true;
    }

    if (isAsk) {
      // issue#96 问一问:建票(purpose=analysis,归属提问者)→ 按提问者可见面组装数据面 → 结论回贴票报告。
      // 派单要**已验证身份**(轴一):没带票面就不给发起;档位再低也不叠加档位条件——
      // 只读观察(panel)与执行体工作(worker)档在闸上就到不了派单档,这里再兜一层。
      const scope = viewScopeOf(req, new Grants(engine.db));
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json", allow: "POST" });
        res.end(JSON.stringify({ error: "POST {text} required" }));
        return true;
      }
      if (!rankAtLeast(req, "chat")) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "当前票面只读/任务面,不能派单问一问;请用 chat/admin 票面发起" }));
        return true;
      }
      // 异步当轮执行(模型调用秒级);同步面已认领本请求,回包落点在下面的任务里。
      void (async () => {
        try {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const c of req) {
            size += (c as Buffer).length;
            if (size > 16_384) {
              res.writeHead(413, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "body too large" }));
              return;
            }
            chunks.push(c as Buffer);
          }
          let text = "";
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text?: unknown };
            text = typeof body.text === "string" ? body.text.trim() : "";
          } catch { /* 坏体落到缺 text 400 */ }
          if (!text) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "text required" }));
            return;
          }
          const result = await askQuestion(engine, {
            text,
            scope,
            gateway: gatewayBase(req),
            credentials: {
              ...(typeof req.headers.authorization === "string" ? { authorization: req.headers.authorization } : {}),
              ...(typeof req.headers.cookie === "string" ? { cookie: req.headers.cookie } : {}),
            },
          });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String((err as Error)?.message ?? err).slice(0, 300) }));
        }
      })();
      return true;
    }

    if (req.method !== "GET" && req.method !== "HEAD") return false;

    const p = principalOf(req);
    // 只读数据面按档位收窄(轴二):只有管理档(admin 档 ∪ 受信共享票)拿全量;
    // 其余一律按 user 收敛到本人——**含无身份**(否则「没带票面」反而比带票面看得多)。
    // 唯一的例外:被显式授予跨身份只读权限项(read.all)的非管理档身份。授权面每请求现算,
    // 所以撤销/过期即时生效(不给「撤了但缓存里还有效」留口子)。
    const scope = viewScopeOf(req, new Grants(engine.db));
    const full = scope.full;

    if (isAudit) {
      // M10 审计包导出:一票全记录(原始行)。json=整包存档;jsonl=一行一记录流式喂 grep/jq
      const ticket = url.searchParams.get("ticket");
      if (!ticket) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ticket=<id> required" }));
        return true;
      }
      const b = engine.auditBundle(ticket);
      if (!b.ticket) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no such ticket: ${ticket}` }));
        return true;
      }
      // §33.6:非 admin/legacy 只许导出本人票(别人的审计包=整条执行史,不存在"看一眼");被委托的人除外。
      if (!visibleTo(scope, b.ticket.user) && !visibleTo(scope, b.ticket.person)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "audit of foreign ticket" }));
        return true;
      }
      if (url.searchParams.get("format") === "jsonl") {
        const lines = [JSON.stringify({ kind: "export", exported_ts: b.exported_ts, ticket_id: ticket })];
        // 记录标记 kind 优先(M10 契约);票自身票种让位为 ticket_kind(M12 起 ticket.kind 有值)。
        lines.push(JSON.stringify({ ...b.ticket, kind: "ticket", ticket_kind: b.ticket.kind ?? null }));
        for (const a of b.assignments) lines.push(JSON.stringify({ ...a, kind: "assignment" }));
        for (const t of b.timeline) lines.push(JSON.stringify({ ...t, kind: "stage" }));
        for (const l of b.ledger) lines.push(JSON.stringify({ ...l, kind: "ledger" }));
        for (const e of b.events) lines.push(JSON.stringify({ ...e, kind: "event" }));
        // issue#236 工具轨迹 + 投递账四类行,排在既有 6 类之后(一行一记录流式;auditBundle 同源,各带份数上限)。
        for (const [asgId, rows] of Object.entries(b.tool_history)) for (const r of rows) lines.push(JSON.stringify({ ...r, kind: "tool_history", assignment: asgId }));
        for (const a of b.artifact_links) lines.push(JSON.stringify({ ...a, kind: "artifact_link" }));
        for (const n of b.im_notify) lines.push(JSON.stringify({ ...n, kind: "im_notify" }));
        for (const ef of b.effects) lines.push(JSON.stringify({ ...ef, kind: "effect" }));
        res.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "content-disposition": `attachment; filename="audit-${ticket}.jsonl"`,
          "cache-control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : lines.join("\n") + "\n");
        return true;
      }
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="audit-${ticket}.json"`,
        "cache-control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(b, null, 2));
      return true;
    }

    if (isTrace) {
      // issue#236 面板全链 trace(只读):{ticket, chain} 与 /v1/admin/trace 同形制;assignment 节点带 trace 数组
      // (limit=每派遣条数上限,缺省 1024 不截 20;扫描各 ≤500 条,面板 5 秒轮询的读面带份数上限)。
      // 权限与 /panel/audit 完全同口径:非 full 且该票 user/person 都不等于 scope.user → 403(与 audit 同形);查无此票 → 404(与 audit 同形)。
      const ticket = url.searchParams.get("ticket");
      if (!ticket) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ticket=<id> required" }));
        return true;
      }
      const t = engine.getTicket(ticket);
      if (!t) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no such ticket: ${ticket}` }));
        return true;
      }
      if (!visibleTo(scope, t.user) && !visibleTo(scope, t.person)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "audit of foreign ticket" }));
        return true;
      }
      const traceCap = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 1024) || 1024, 1), 1024);
      const body = JSON.stringify(traceChain(engine, ticket, { trace: traceCap }));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }

    if (isDecisions) {
      // issue#236 决策回放(只读):库内 decision_log ∪ 归档 JSONL(Engine.decisionReplay 收口,limit ≤200,缺省 50)。
      // §33.6 同口径:非 full 只回放本人票的决策——subject 直指他人票 = 403(与 audit 同形),其余(含无 subject/trigger:/actionRef:)不外漏。
      const point = url.searchParams.get("point");
      const subject = url.searchParams.get("subject") ?? "";
      const since = url.searchParams.get("since");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
      if (!full && subject.startsWith("ticket:")) {
        const t = engine.getTicket(subject.slice(7));
        if (t && !visibleTo(scope, t.user) && !visibleTo(scope, t.person)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "audit of foreign ticket" }));
          return true;
        }
      }
      const rows = engine.decisionReplay({
        limit,
        ...(point !== null ? { point } : {}),
        ...(subject !== "" ? { subject } : {}),
        ...(since !== null ? { since } : {}),
      });
      // 逐人下推 SQL 过滤(listTickets 带 LIMIT 100,先取全量再筛会让别人的票挤掉自己的)。
      const own = visibleSubjects(scope);
      const listed = own === null ? null : new Set(own.flatMap((who) => engine.listTickets(undefined, who).map((t) => t.id)));
      const visible = listed === null ? rows : rows.filter((r) => r.subject !== null && r.subject.startsWith("ticket:") && listed.has(r.subject.slice(7)));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ rows: visible }));
      return true;
    }

    if (isEvents && url.searchParams.has("scope")) {
      // issue#236 事件聚合面:scope=ticket|assign|trigger|actions|all(按 category 聚合,每行带跳票锚点)。
      // 缺省(不带 scope)= SSE / ?since= 游标页行为完全不变(不给 400);带 scope 才走聚合分支(坏值 400)。
      const cat = (url.searchParams.get("scope") ?? "").toLowerCase();
      if (!["ticket", "assign", "trigger", "actions", "all"].includes(cat)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad scope(许 ticket/assign/trigger/actions/all)" }));
        return true;
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 500) || 500, 1), 500);
      const agg: EventsAggregate = eventsAggregate(engine, cat, limit, scope);
      const format = url.searchParams.get("format");
      if (format === "csv" || format === "jsonl") {
        // 导出面(与 /panel/audit jsonl 同口径):一行一记录流式喂 grep/jq;CSV 含逗号/引号/换行的字段按 RFC4180 转义。
        const cell = (x: unknown): string => {
          const s = String(x);
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const lines = format === "csv"
          ? ["category,subject,ticket,count,last_id,last_ts,last_type", ...agg.groups.map((g) => [g.category, g.subject, g.ticket ?? "", g.count, g.last_id, g.last_ts, g.last_type].map(cell).join(","))]
          : agg.groups.map((g) => JSON.stringify(g));
        res.writeHead(200, {
          "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
          "content-disposition": `attachment; filename="events-${cat}.${format}"`,
          "cache-control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : lines.join("\n") + "\n");
        return true;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(agg));
      return true;
    }

    if (isReport) {
      // issue#84:report 全文(截断预览的查看器数据源)。鉴权与 /panel/audit 同口径:
      // 只有管理档全量;其余档(含无身份)仅本人(user/person 对得上),foreign 403(#77)。
      const ticket = url.searchParams.get("ticket");
      if (!ticket) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ticket=<id> required" }));
        return true;
      }
      let text: string | null = null;
      let owner: { user: string; person: string | null } | null = null;
      try {
        const t = engine.ticketShow(ticket).ticket;
        if (t) {
          text = t.report ?? "";
          owner = { user: t.user, person: t.person };
        }
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
        return true;
      }
      if (!owner || text === null) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no such ticket: ${ticket}` }));
        return true;
      }
      if (!visibleTo(scope, owner.user) && !visibleTo(scope, owner.person)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "report of foreign ticket" }));
        return true;
      }
      const body = JSON.stringify({ ticket, text });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }

    if (isDrift) {
      // issue#84:drift 全量 diff(SSE 快照里 truncated 的查看器数据源)。漂移无属主,
      // 按 #77 foreign 语义收口:整面只归管理档,其余档(含无身份)403——没有"本人"可收窄,就不给看。
      const ticket = url.searchParams.get("ticket");
      if (!ticket) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ticket=<id> required" }));
        return true;
      }
      if (!full) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "drift of foreign ticket" }));
        return true;
      }
      let snap: DriftSnapshotView | null = null;
      try {
        snap = driftSnapshot(engine, ticket);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
        return true;
      }
      if (!snap) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no drift snapshot: ${ticket}` }));
        return true;
      }
      const body = JSON.stringify(snap);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }

    if (isTree) {
      // issue#241 票树(父子链)只读面:锚点票所在的整棵父子链(父→子层级 + 每子 stage + 每子两本账成本 + 逐 stage 耗时)。
      // 权限与 /panel/audit、/panel/trace 完全同口径:非 full 且该票 user/person 都不等于 scope.user → 403(与 audit 同形);查无此票 → 404(与 audit 同形)。
      const ticket = url.searchParams.get("ticket");
      if (!ticket) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ticket=<id> required" }));
        return true;
      }
      const t = engine.getTicket(ticket);
      if (!t) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no such ticket: ${ticket}` }));
        return true;
      }
      if (!visibleTo(scope, t.user) && !visibleTo(scope, t.person)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "audit of foreign ticket" }));
        return true;
      }
      const view: TreeView | null = treeView(engine, ticket, scope);
      if (!view) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no such ticket: ${ticket}` }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(view));
      return true;
    }

    if (isHistory) {
      // issue#84 §6 终态回溯:库内票行 ∪ GC 归档,按票 id/时间/状态检索。
      // ?archive=<id> 取归档补丁全文;检索模式按 §33.6:非 full 主体只看本人票,归档面归 full。
      const archiveId = url.searchParams.get("archive");
      if (archiveId) {
        if (!full) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "archive of foreign ticket" }));
          return true;
        }
        let preview: ArchivePreview | null = null;
        try {
          preview = archivePreview(engine, archiveId);
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
          return true;
        }
        if (!preview) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `no archived capture: ${archiveId}` }));
          return true;
        }
        const body = JSON.stringify(preview);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(req.method === "HEAD" ? undefined : body);
        return true;
      }
      const q = {
        ...(url.searchParams.get("ticket") ? { ticket: url.searchParams.get("ticket")! } : {}),
        ...(url.searchParams.get("stage") ? { stage: url.searchParams.get("stage")! } : {}),
        ...(url.searchParams.get("since") ? { since: url.searchParams.get("since")! } : {}),
        ...(url.searchParams.get("until") ? { until: url.searchParams.get("until")! } : {}),
        limit: Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), 1000),
      };
      let result: HistoryResult;
      try {
        result = historyIndex(engine, q, scope);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
        return true;
      }
      const body = JSON.stringify(result);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }

    if (isRegistry) {
      // issue#84 §7 注册面盘点:cron/trigger/hook/channel 四类只读聚合。配置面归 full(panel/admin/legacy)。
      if (!full) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "registry requires the admin tier (admin scope or the trusted shared ticket)" }));
        return true;
      }
      let view: RegistryView;
      try {
        view = registryView(engine);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(view));
      return true;
    }

    if (isEventsPage) {
      // issue#84 事件表「加载更多」游标页:since=已加载最早一条 id(不含),向更旧翻页。
      // SSE 形制不动;仅 ?since= 且非 event-stream Accept 才走 JSON 页。
      if (req.headers.accept !== undefined && req.headers.accept.includes("text/event-stream")) {
        openEventStream(engine, req, res);
        return true;
      }
      const since = Number.parseInt(url.searchParams.get("since") ?? "", 10);
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100) || 100, 1), 500);
      const page = eventsPage(engine, Number.isFinite(since) ? since : Number.MAX_SAFE_INTEGER, limit, scope);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(page));
      return true;
    }

    if (path === "/panel/state") {
      const ticket = url.searchParams.get("ticket") ?? undefined;
      let body: string;
      try {
        // 回合落票整改(决策 #6):回合票默认从看板排除;?includeChat=1 显式包含(列表与统计同步)。
        const state = buildState(engine, ticket, opts.budgets?.() ?? [], scope, opts.piExtensions?.() ?? [], url.searchParams.get("includeChat") === "1");
        // issue#77 审批面按 principal 出数据(只有管理档拿全量;其余=无面,UI 不渲染同一份 SPA)。
        if (scope.full && opts.approvals) state.approvals = opts.approvals();
        if (opts.publicUrl) state.public_url = opts.publicUrl;
        // issue#113 #7 当前登录人(名/票面 scope/身份来源):面板页头「我是谁」,越权动作可对账。
        // `scope` 回显**票面档位本身**(UI 按 =="admin" 决定身份 Tab 渲染),所以无身份不能报 admin。
        state.me = {
          user: scope.user,
          scope: p?.scope ?? "anon",
          source: p?.legacy ? "共享票(daemon.secret/COSPI_TOKEN)" : p ? "专属票面" : "开放模式(无鉴权)",
        };
        body = JSON.stringify(state);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }

    if (path === "/panel/events") {
      if (!full) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "live event stream requires the admin tier (admin scope or the trusted shared ticket)" }));
        return true;
      }
      if (req.headers.accept !== undefined && !req.headers.accept.includes("text/event-stream")) {
        res.writeHead(406, { "content-type": "text/plain; charset=utf-8" });
        res.end("expected Accept: text/event-stream");
        return true;
      }
      openEventStream(engine, req, res);
      return true;
    }

    // 静态面:Vite 构建产物(dist/)。index.html no-store + gzip;哈希 assets 恒久缓存 + 进程内缓存。
    // 未知前端路由回退 index.html(SPA 深链),未构建给 503 指路而不是空页。
    const rel = path === "/panel" || path === "/panel/" ? "index.html" : normalize(path.slice("/panel/".length));
    const safe = !rel.startsWith("..") && !rel.startsWith("/") && !rel.includes("\0");
    if (safe && serveAsset(req, res, join(DIST_DIR, rel))) return true;
    if (serveAsset(req, res, join(DIST_DIR, "index.html"))) return true;
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end("panel assets not built: pnpm --filter @cospi/webview build");
    return true;
  };
}

export type { EventRow, RawEventRow } from "./events.ts";
export type { PanelState, PanelStats, TicketView, TicketDetail, UsageGroup, StageDurationRow, TriggerView, BudgetRow, BudgetTrendRow, PiExtensionView, ResourceSummary, TreeMemberView, TreeView } from "./state.ts";
export { archivePreview, driftSnapshot, envView, eventsAggregate, eventsPage, historyIndex, registryView, traceChain } from "./state.ts";
export type { ArchivePreview, DriftSnapshotView, EnvView, EventsPage, EventsAggregate, EventGroupRow, TraceChainNode, HistoryEntry, HistoryResult, RegistryView } from "./state.ts";
