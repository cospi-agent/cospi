import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { Engine } from "@cospi/core";
import { principalOf } from "@cospi/core";
import { openEventStream } from "./events.ts";
import { buildState, type PiExtensionView } from "./state.ts";

export type PanelRouter = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/** Vite 构建产物(pnpm --filter @cospi/webview build);未构建时给 503 提示而不是空页。 */
const DIST_DIR = fileURLToPath(new URL("../web", import.meta.url));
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
export function mountPanel(engine: Engine, opts: { budgets?: () => { user: string; used: number; hard: number | null; soft: number | null }[]; piExtensions?: () => PiExtensionView[]; publicUrl?: string;
    approvals?: () => { pending: { id: string; kind: string; person_id: string; path: string; status: string; created_ts: string }[]; stuck: { id: string; kind: string; person_id: string; path: string; status: string; created_ts: string }[] } } = {}): PanelRouter {
  return (req, res, url) => {
    const path = url.pathname;
    const isPanel = path === "/panel" || path === "/panel/" || path.startsWith("/panel/");
    const isState = path === "/panel/state";
    const isEvents = path === "/panel/events";
    const isAudit = path === "/panel/audit";
    if (!isPanel && !isState && !isEvents && !isAudit) return false;
    if (req.method !== "GET" && req.method !== "HEAD") return false;

    const p = principalOf(req);
    // panel=只读观察角色=全量读(M8 取齐:观察员看板恒空的矛盾以「panel 视为 full 读」收口);chat/降权=仅本人。
    const full = !p || p.scope === "admin" || p.scope === "panel" || p.legacy === true;
    const scope = { user: p?.user ?? "local", full };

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
      // §33.6:非 admin/legacy 只许导出本人票(别人的审计包=整条执行史,不存在"看一眼")。
      if (!full && b.ticket.user !== scope.user && b.ticket.person !== scope.user) {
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

    if (path === "/panel/state") {
      const ticket = url.searchParams.get("ticket") ?? undefined;
      let body: string;
      try {
        const state = buildState(engine, ticket, opts.budgets?.() ?? [], scope, opts.piExtensions?.() ?? []);
        // issue#77 审批面按 principal 出数据(admin/panel 全量;chat=无面,UI 不渲染同一份 SPA)。
        if (scope?.full && opts.approvals) state.approvals = opts.approvals();
        if (opts.publicUrl) state.public_url = opts.publicUrl;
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
        res.end(JSON.stringify({ error: "live event stream requires panel/admin scope" }));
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
export type { PanelState, PanelStats, TicketView, TicketDetail, UsageGroup, StageDurationRow, TriggerView, BudgetRow, BudgetTrendRow, PiExtensionView, ResourceSummary } from "./state.ts";
