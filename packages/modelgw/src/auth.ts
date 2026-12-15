import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { principalOf, setPrincipal, type Principal } from "@cospi/core";
import { verifyJwt, type OAuthConfig } from "./oauth.ts";

/** principals.json 的票面:`{ "<token>": { user, scope?, hard_cny?, soft_cny? } }`。传函数=热改不重启。 */
export interface PrincipalDef {
  user: string;
  /** panel=只读观察(看板全量只读,不能派单对话);chat=可对话派单(默认,只看本人数据);admin=全部;worker=执行体工作票面(只到任务面) */
  scope?: "panel" | "chat" | "admin" | "worker";
  hard_cny?: number;
  /** 日预算软线(元):越过当日报警一次 */
  soft_cny?: number;
  /** issue#31 归因随绑定:worker 票面绑定的可信任务上下文(assignment id)——预算主体从它派生,自报换不了账。 */
  assignment?: string;
}

export interface AuthGate {
  required: boolean;
  /** true=响应已发出,调用方必须立刻 return,不再走后续路由 */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

// worker(执行体工作票面)只到任务面:模型端点 + /v1/exec/*(poll/claim/heartbeat/report)——
// /v1/admin、插件、配置写口、派单一律拒(即使票面在场);panel/chat/admin 的面不变。
const SCOPE_RANK = { worker: 0, panel: 1, chat: 2, admin: 3 } as const;

/** worker 票面可达的任务面(白名单,fail-closed:不列=拒)。 */
function workerAllowed(path: string): boolean {
  return path === "/v1/chat/completions" || path === "/v1/models" || path.startsWith("/v1/exec/");
}

/** 配置重载口:改的是**运行中**的网关配置(别名/上游/密钥),改坏一次全体 worker 立刻断线。
 *  与 /admin/health 不同——health 只读且零数据,重载是写口,不给 chat/worker 级票面。 */
const ADMIN_ONLY = ["/admin/reload"];

/** health/auth/面板 HTML 已在 server 层豁免到这里;其余按 scope 等级卡(worker 走白名单)。 */
function rankOfPath(path: string): number {
  if (path === "/panel" || path.startsWith("/panel/")) return 1;
  if (ADMIN_ONLY.some((p) => path === p || path.startsWith(p + "/"))) return 3; // 只有 admin 级票面够得着
  return 2; // 其余(模型端点/submit/chat/wiki/插件路由)至少 chat 级
}

/**
 * Bearer/cookie 鉴权闸(M9 起为多票面):
 * - `COSPI_TOKEN` 共享票 → legacy Principal(user=local,有全部访问、**不覆盖自报归因**,存量零变化)
 * - `principals.json` 具名票 → Principal{user,scope,预算}:归因以票面为准(自报 header 无效),
 *   scope 卡访问面,hard_cny 由 chat 路由执法(429),soft_cny 由 ledger 收口处报警。
 * - **OAuth 人票(M14/§33.1)**:三段式 JWT → `verifyJwt`(oauth.json HS256/RS256)→ sub 交
 *   `identityOf`(中心 identity 表)→ person+role 定 scope;未映射 → `oauth:<sub>` chat 级降权,
 *   不拒绝对话但无委托人。票=机器、JWT=人,各服务一类主体。
 * - POST /v1/auth {token} 换 httpOnly cookie(面板/SSE 用,EventSource 不能带 header)
 * - GET /v1/auth/check {required, ok, user?} 无鉴权(bootstrap 用,不回显 token)
 */
export function makeAuthGate(
  token: string | undefined,
  principals: () => Record<string, PrincipalDef> = () => ({}),
  oauth: {
    config: () => OAuthConfig | undefined;
    identityOf: (sub: string, autoProject: boolean) => { user: string; scope: "chat" | "admin" } | null;
  } = { config: () => undefined, identityOf: () => null },
  /** 本地凭据(daemon.secret,每启生成 0600):同机其他用户进程读不到——闸必开的根基(§49)。 */
  localSecret?: string,
): AuthGate {
  const cookieName = "cospi_token=";
  const present = (req: IncomingMessage): string | undefined => {
    const h = req.headers.authorization;
    if (h?.startsWith("Bearer ")) return h.slice(7);
    const c = (req.headers.cookie ?? "").match(/(?:^|;\s*)cospi_token=([^;]*)/);
    return c ? safeDecode(c[1]) : undefined;
  };
  // 常数时间比较(低危#10):逐字节等值比较可被计时侧信道猜出;比定长哈希。
  const eqSafe = (a: string, b: string): boolean =>
    timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
  const resolve = (t: string | undefined): Principal | undefined => {
    if (!t) return undefined;
    if (token && eqSafe(t, token)) return { user: "local", scope: "admin", legacy: true };
    if (localSecret && eqSafe(t, localSecret)) return { user: "local", scope: "admin", legacy: true };
    const def = principals()[t];
    if (def) return { user: def.user, scope: def.scope ?? "chat", hardCny: def.hard_cny, softCny: def.soft_cny, assignment: def.assignment };
    const cfg = oauth.config();
    if (cfg && (cfg.secret || cfg.public_key_pem) && t.split(".").length === 3) {
      const claims = verifyJwt(t, cfg);
      if (!claims) return undefined; // 像 JWT 但验不过:不给票面路径兜底
      const mapped = oauth.identityOf(claims.sub!, cfg.auto_project_person === true);
      if (mapped) return { user: mapped.user, scope: mapped.scope };
      return { user: `oauth:${claims.sub}`, scope: "chat" }; // 未认人:降权可对话,无委托人
    }
    return undefined;
  };
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  return {
    get required() {
      const cfg = oauth.config();
      // 有本地密钥即必验:同机任意进程不再裸进(§49);显式构造无任何凭据才保持开放(测试/嵌入方自担)。
      return (localSecret !== undefined && localSecret !== "") || (token !== undefined && token !== "") || Object.keys(principals()).length > 0 || (!!cfg && !!(cfg.secret || cfg.public_key_pem));
    },
    handle(req, res, url): boolean {
      const p = resolve(present(req));
      if (url.pathname === "/v1/auth/check") {
        json(res, 200, { required: this.required, ok: !this.required || p !== undefined, ...(p ? { user: p.user } : {}) });
        return true;
      }
      if (url.pathname === "/v1/auth" && req.method === "POST") {
        const done = (buf: Buffer): void => {
          let t = "";
          try {
            t = String((JSON.parse(buf.toString("utf8")) as { token?: unknown }).token ?? "");
          } catch {
            /* 非法体按错 token 处理 */
          }
          const hit = resolve(t);
          if (hit) {
            res.writeHead(200, {
              "content-type": "application/json",
              "set-cookie": `${cookieName}${encodeURIComponent(t)}; Path=/; HttpOnly; SameSite=Strict`,
            });
            res.end(JSON.stringify({ ok: true, user: hit.user, scope: hit.scope }));
          } else {
            json(res, 401, { error: "bad token" });
          }
        };
        const chunks: Buffer[] = [];
        let authBodySize = 0;
        req.on("data", (c: Buffer) => {
          authBodySize += c.length;
          if (authBodySize > 65536) {
            req.destroy();
            json(res, 413, { error: "body too large" });
            return;
          }
          chunks.push(c);
        });
        req.on("end", () => done(Buffer.concat(chunks)));
        req.on("error", () => json(res, 400, { error: "body read failed" }));
        return true;
      }
      if (!this.required) return false;
      if (!p) {
        json(res, 401, { error: "unauthorized", hint: "Authorization: Bearer <token> 或先 POST /v1/auth 换 cookie" });
        return true;
      }
      if (p.scope === "worker" ? !workerAllowed(url.pathname) : SCOPE_RANK[p.scope] < rankOfPath(url.pathname)) {
        json(res, 403, { error: `scope "${p.scope}" cannot access this surface` });
        return true;
      }
      setPrincipal(req, p);
      return false;
    },
  };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export { principalOf, type Principal };
