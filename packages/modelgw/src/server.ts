import http from "node:http";
import type { LedgerRecord, SecretVault } from "@cospi/core";
import type { GwConfig } from "./config.ts";
import { chatRoute } from "./chat.ts";

export type { Attribution } from "./chat.ts";

import type { AuthGate } from "./auth.ts";

export interface GwDeps {
  config: GwConfig;
  reload: () => GwConfig;
  recordLedger: (rec: LedgerRecord) => void;
  /** M9 hard-budget enforcement input (see ChatDeps). */
  dayCost?: (user: string) => number;
  /** M12 票级硬顶 enforcement input (see ChatDeps). */
  ticketOverBudget?: (ticket: string) => string | null;
  /** issue#35:worker 调用的预算主体从 token 绑定的 assignment 反查(缺省=无绑定不认自报)。 */
  accounteeOf?: (assignmentId: string) => { user: string; ticket: string } | undefined;
  /** issue#35:worker 路由以任务归属人的 hard_cny 执行日预算硬顶。 */
  hardLimitOf?: (user: string) => number | undefined;
  /** Extra routes (daemon admin API). Return true when the request was handled. */
  admin?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>;
  /** Optional static-Bearer gate covering every route except /admin/health (model endpoints included — an open gateway invites token burn). */
  auth?: AuthGate;
  /** issue#41:已知凭据名单;给=发往上游前扫载荷,命中即拒发。 */
  vault?: SecretVault;
  /** issue#72:进程身份——/admin/health 回报的运行版本(升级试跑验活的版本身份探针,零数据)。 */
  version?: string;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MiB(issue#9 P3):超限即断,防同机野进程用大 body 撑爆内存
function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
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
  req.on("end", () => resolve(Buffer.concat(chunks)));
  req.on("error", reject);
  return promise;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * 面板零数据静态面:HTML 壳 + Vite 哈希产物(/panel/assets/*)。必须免鉴权——
 * SPA 的登录层在 bundle 里,JS/CSS 先被闸成 401 就永远弹不出登录框(自锁)。
 * 数据面(/panel/state|events|audit)不在此列,照旧在闸内。
 */
function isPanelShell(path: string): boolean {
  return path === "/panel" || path === "/panel/" || path === "/panel/index.html" || path.startsWith("/panel/assets/");
}

export function createGwServer(deps: GwDeps): http.Server {
  const chat = chatRoute(deps);
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://gw.local");
    // 鉴权闸覆盖除 health 与入口页零数据静态面外的一切(含 /v1/chat/completions——模型端点漏闸=白嫖烧钱)。
    // 入口页 + 构建资产豁免才可能弹 token 层:静态面本身零数据,数据全走被闸住的 API/SSE。
    const exempt =
      url.pathname === "/admin/health" ||
      (req.method === "GET" && (isPanelShell(url.pathname) || url.pathname === "/favicon.ico"));
    if (!exempt && deps.auth?.handle(req, res, url)) return;
    if (req.method === "GET" && url.pathname === "/admin/health") {
      json(res, 200, { ok: true, aliases: Object.keys(deps.config.aliases), ...(deps.version ? { version: deps.version } : {}) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/reload") {
      deps.config = deps.reload();
      json(res, 200, { ok: true, aliases: Object.keys(deps.config.aliases) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      // issue#45:只投影非敏感元信息。整份 AliasConfig 里 key 是**已解析**的上游密钥
      // (config.ts 的 resolveSecrets 把 "env:VAR" 就地解开),原样回显等于把全部上游凭据
      // 交给任何持票面的人——chat/worker 级票面都读得到这个口。base 一并去掉:
      // 内网端点+模型名足够拼出直连目标,列表形状(object/data[].id)不变。
      json(res, 200, {
        object: "list",
        data: Object.entries(deps.config.aliases).map(([id, a]) => ({
          id,
          object: "model",
          owned_by: `cospi-${a.provider ?? "openai-compatible"}`,
          cospi: { provider: a.provider ?? "openai-compatible", model: a.model, class: a.class, transport: a.transport },
        })),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      void readBody(req)
        .then((buf) => chat(req, res, buf))
        .catch((err: unknown) => json(res, 500, { error: { message: String((err as Error).message ?? err) } }));
      return;
    }
    void Promise.resolve(deps.admin?.(req, res, url)).then((handled) => {
      if (!handled) json(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } });
    }).catch((err: unknown) => json(res, 500, { error: { message: String((err as Error).message ?? err) } }));
  });
}
