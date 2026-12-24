// issue#148 B路③:daemon 回环 MCP 代理——worker 的 mcp.json 只指向 127.0.0.1 回环代理,不持上游凭据;
// 代理每请求:① 票面由 daemon 鉴权闸解析(Bearer worker 票,scope=worker)→ ② resolver.can(person, `mcp:<name>`, "use")
//   → ③ 按 config/mcp.json 的 env:<VAR> 引用现解析上游 headers(每请求新取,不落盘、不进 worker) → ④ 转发并流式回包。
// 不可见=不存在:无 grant / 未登记 / 坏形制 / 自指向 一律同一 404 体;错误回包经 vault.redact 脱敏。
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { principalOf, type Engine, type ResourceResolver } from "@cospi/core";

export const MCP_PROXY_PREFIX = "/mcp-proxy/";
/** worker 侧 mcp.json 的 Bearer 占位引用的环境变量名(值=本派遣 worker 票面;由 supervisor 注入 env)。 */
export const MCP_PROXY_TOKEN_ENV = "COSPI_MCP_TOKEN";

const NOT_FOUND = { error: "no such mcp server" };
const HOP_BY_HOP: Record<string, true> = {
  connection: true,
  "keep-alive": true,
  "transfer-encoding": true,
  te: true,
  trailer: true,
  upgrade: true,
  "proxy-authorization": true,
  "proxy-authenticate": true,
  "content-encoding": true,
  "content-length": true,
};

/** 明文凭据嫌疑(与注入面同一口径):非 `env:` 引用、非 `${VAR}` 占位、长度像真票(12 位起)。 */
function literalSecret(value: string): boolean {
  return value !== "" && !value.startsWith("env:") && !value.startsWith("${") && value.length >= 12;
}

export interface McpServerConfig {
  url: string;
  headers: Record<string, string>;
}

/**
 * 上游条目形制闸(注入面与代理面共用同一套判定——单一真源):
 * 只认 streamable-HTTP 的 url 形(http/https);stdio `command/args` 拒;自指向本 daemon `/v1/mcp` 拒;
 * headers 只许 `env:<VAR>` 引用或 `${VAR}` 占位(明文凭据嫌疑拒)。不合法=null。
 */
export function parseMcpServerConfig(name: string, raw: unknown): McpServerConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = raw as { url?: unknown; command?: unknown; headers?: unknown };
  if (s.command !== undefined) return null;
  if (typeof s.url !== "string" || s.url === "") return null;
  let u: URL;
  try {
    u = new URL(s.url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (name === "cospi" || u.pathname === "/v1/mcp") return null;
  const headers: Record<string, string> = {};
  if (s.headers !== undefined) {
    if (!s.headers || typeof s.headers !== "object" || Array.isArray(s.headers)) return null;
    for (const [hk, hv] of Object.entries(s.headers as Record<string, unknown>)) {
      if (typeof hv !== "string") return null;
      if (literalSecret(hv)) return null;
      headers[hk] = hv;
    }
  }
  return { url: u.toString(), headers };
}

/** worker 的 mcp.json 条目:url 统一指回环代理;Bearer 由 ${COSPI_MCP_TOKEN} 在连接期展开(不落明文)。 */
export function proxyMcpEntry(name: string, port: number): Record<string, unknown> {
  return {
    type: "streamable-http",
    url: `http://127.0.0.1:${port}${MCP_PROXY_PREFIX}${encodeURIComponent(name)}`,
    headers: { Authorization: `Bearer \${${MCP_PROXY_TOKEN_ENV}}` },
  };
}

export interface McpProxyDeps {
  engine: Engine;
  resolver: ResourceResolver;
  stateDir: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(body));
}

/**
 * `env:VAR` 引用现解析(只认**全局键**与未过期的值;缺失=undefined,fail-closed,报 502 不回显细节)。
 * 带命名空间段的写法(`env:<插件名>:<KEY>`)点的是某个 provider 服务自己的鉴权面 ⇒ 不在 env_kv 供给面里 ⇒ 同样不给值。
 */
function resolveEnvRef(engine: Engine, value: string): string | undefined {
  if (value.startsWith("env:")) {
    const name = value.slice(4).trim();
    if (name === "") return undefined;
    // 无命名空间面 ⇒ 只有全局键可读;`env:<插件名>:<KEY>` 这类写法压根不在 env_kv 供给面里(fail-closed ⇒ 502,不回显细节)。
    return engine.envGet("", name) ?? process.env[name];
  }
  if (value.startsWith("${") && value.endsWith("}")) return process.env[value.slice(2, -1).trim()];
  return value;
}

/** 代理面入口:命中 `/mcp-proxy/<name>` 返回 true(已接管),否则 false(交给后续路由)。 */
export async function handleMcpProxy(req: IncomingMessage, res: ServerResponse, url: URL, deps: McpProxyDeps): Promise<boolean> {
  if (!url.pathname.startsWith(MCP_PROXY_PREFIX)) return false;
  const raw = url.pathname.slice(MCP_PROXY_PREFIX.length);
  const name = (() => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return "";
    }
  })();
  const p = principalOf(req);
  if (!p) {
    sendJson(res, 401, { error: "unauthorized" });
    return true;
  }
  // 不可见=不存在:无 grant / 未登记 / 坏形制 一律同一 404 体(不区分「没权限」与「没有」)。
  if (name === "" || name.includes("/") || !deps.resolver.can(p.user, `mcp:${name}`, "use")) {
    deps.engine.emit("mcp.refused", `person:${p.user}`, { server: name || "(invalid)", reason: "no grant or unknown" });
    sendJson(res, 404, NOT_FOUND);
    return true;
  }
  let server: McpServerConfig | null = null;
  try {
    const cfg = JSON.parse(readFileSync(join(deps.stateDir, "config", "mcp.json"), "utf8")) as { mcpServers?: Record<string, unknown> };
    server = parseMcpServerConfig(name, cfg?.mcpServers?.[name]);
  } catch {
    server = null;
  }
  if (server === null) {
    sendJson(res, 404, NOT_FOUND);
    return true;
  }
  if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
    sendJson(res, 405, { error: "method not allowed" }, { allow: "POST, GET, DELETE" });
    return true;
  }
  // 上游 headers:每请求现解析(不缓存、不落盘);env 引用缺失=fail-closed。
  const headers: Record<string, string> = {};
  for (const [hk, hv] of Object.entries(server.headers)) {
    const resolved = resolveEnvRef(deps.engine, hv);
    if (resolved === undefined || resolved === "") {
      sendJson(res, 502, { error: "upstream credential unavailable" });
      return true;
    }
    headers[hk] = resolved;
  }
  // 透传 MCP streamable-HTTP 相关请求头;绝不把 worker 自己的票面转发给上游。
  for (const k of ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
    const v = req.headers[k];
    if (typeof v === "string" && v !== "") headers[k] = v;
  }
  const ctrl = new AbortController();
  res.on("close", () => ctrl.abort());
  try {
    const hasBody = req.method === "POST";
    const body = hasBody ? (Readable.toWeb(req) as unknown as BodyInit) : undefined;
    const upstream = await fetch(server.url, {
      method: req.method,
      headers,
      ...(body !== undefined ? { body, duplex: "half" } : {}),
      signal: ctrl.signal,
    } as RequestInit & { duplex?: "half" });
    const outHeaders: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      if (HOP_BY_HOP[k.toLowerCase()] !== true) outHeaders[k] = v;
    });
    if (upstream.statusText) res.writeHead(upstream.status, upstream.statusText, outHeaders);
    else res.writeHead(upstream.status, outHeaders);
    // 代理层审计(issue#148 B路④):只记谁调了哪个 server + 方法 + 上游状态,不记参数/结果体。
    deps.engine.emit("mcp.proxy", `person:${p.user}`, { server: name, method: req.method, status: upstream.status });
    if (!upstream.body) {
      res.end();
      return true;
    }
    await new Promise<void>((resolveDone, rejectDone) => {
      Readable.fromWeb(upstream.body as never)
        .on("error", rejectDone)
        .on("end", () => resolveDone())
        .pipe(res);
    });
    return true;
  } catch (e) {
    const text = deps.engine.vault.redact(String((e as Error)?.message ?? e)).text;
    sendJson(res, 502, { error: text.slice(0, 200) });
    return true;
  }
}
