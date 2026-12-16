// issue#74 Node 薄包装:IncomingMessage ↔ Web Request/Response 的形制适配——路由/鉴权/转发全在 app.ts
// (可 `createGwFetch(deps)(new Request(...))` 直驱,零 node:http);daemon admin 面(本地 Node 形态路由)
// 在此兜底:fetch 面返回 null=未接管,请求体原样留给 admin 链(流式透传,不预读)。
import http from "node:http";
import { Readable } from "node:stream";
import { principalOf, setPrincipal } from "@cospi/core";
import { createGwFetch, json, type GwAppDeps } from "./app.ts";

export type { Attribution } from "./chat.ts";
export type { GwAppDeps } from "./app.ts";

export interface GwDeps extends GwAppDeps {
  /** Extra routes (daemon admin API,本地 Node 形态)。Return true when the request was handled. */
  admin?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>;
}

/** Node 侧直写 Web 响应:SSE/大 body 边到边发,不整包缓冲。 */
async function sendResponse(res: http.ServerResponse, response: Response): Promise<void> {
  if (res.headersSent) {
    res.end();
    return;
  }
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!res.write(Buffer.from(value))) await new Promise((drained) => res.once("drain", drained));
  }
  res.end();
}

export function createGwServer(deps: GwDeps): http.Server {
  const fetchHandler = createGwFetch(deps);
  return http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://gw.local");
      const method = req.method ?? "GET";
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
      }
      // 客户端断开 → Request.signal(Chat 层把上游 AbortSignal 接在它上面)。守 response 的 close:
      // 请求流读完也会发 close(那是 body 收尾,不是断开),只有响应关闭才是「客户端没了」——与旧 res.on("close") 同语义。
      const ctrl = new AbortController();
      res.on("close", () => ctrl.abort());
      const body = method === "GET" || method === "HEAD" ? undefined : Readable.toWeb(req);
      const request = new Request(url, {
        method,
        headers,
        signal: ctrl.signal,
        ...(body ? { body, duplex: "half" } : {}),
      } as RequestInit & { duplex: "half" });
      const response = await fetchHandler(request);
      if (response) {
        await sendResponse(res, response);
        return;
      }
      // fetch 面未接管:daemon admin 面。principal 从 Request 透传到 Node 请求对象(同一身份语义)。
      const p = principalOf(request);
      if (p) setPrincipal(req, p);
      const handled = await deps.admin?.(req, res, url);
      if (!handled) await sendResponse(res, json(404, { error: { message: `no route ${req.method} ${url.pathname}` } }));
    })().catch((err: unknown) => {
      void sendResponse(res, json(500, { error: { message: String((err as Error).message ?? err) } })).catch(() => res.end());
    });
  });
}
