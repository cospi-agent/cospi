// issue#74 Web 标准装配面:纯 Request/Response 路由(鉴权/转发/计量),零 node:* ——
// 可直接 `createGwFetch(deps)(new Request(...))` 完成鉴权、转发与计量回调,不启 node:http 端口;
// Node 形态由 server.ts 薄包装接线,daemon admin 面(本地 Node 路由)在包装层兜底(返回 null=未接管)。
import type { LedgerRecord, SecretVault } from "@cospi/core";
import type { GwConfig } from "./config.ts";
import { chatRoute } from "./chat.ts";
import type { AuthGate } from "./auth.ts";

export type { Attribution } from "./chat.ts";

export interface GwAppDeps {
  config: GwConfig;
  reload: () => GwConfig;
  recordLedger: (rec: LedgerRecord) => void;
  /** issue#124 scene cap enforcement inputs (see ChatDeps). */
  sceneDayCost?: (scene: string) => number;
  /** issue#124 scene budget lookup (scene.budget, else same-named principal compat budget). */
  sceneBudgetOf?: (scene: string, user?: string | null) => { hard_cny?: number | null; soft_cny?: number | null } | undefined;
  /** M12 票级硬顶 enforcement input (see ChatDeps). */
  ticketOverBudget?: (ticket: string) => string | null;
  /** issue#35:worker 调用的预算主体从 token 绑定的 assignment 反查(缺省=无绑定不认自报)。 */
  accounteeOf?: (assignmentId: string) => { user: string; ticket: string } | undefined;
  /** issue#125/#101 §7:alias key 健康失效(env 标 invalid)→ 该候选跳过(见 ChatDeps). */
  aliasInvalid?: (aliasKey: string) => boolean;
  /** 可选全路由 Bearer 闸(/admin/health 与入口页零数据静态面豁免)。 */
  auth?: AuthGate;
  /** issue#41:已知凭据名单;给=发往上游前扫载荷,命中即拒发。 */
  vault?: SecretVault;
  /** issue#72:进程身份——/admin/health 回报的运行版本(升级试跑验活的版本身份探针,零数据)。 */
  version?: string;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MiB(issue#9 P3):超限即断,防同机野进程用大 body 撑爆内存

/**
 * 面板零数据静态面:HTML 壳 + Vite 哈希产物(/panel/assets/*)。必须免鉴权——
 * SPA 的登录层在 bundle 里,JS/CSS 先被闸成 401 就永远弹不出登录框(自锁)。
 * 数据面(/panel/state|events|audit)不在此列,照旧在闸内。
 */
function isPanelShell(path: string): boolean {
  return path === "/panel" || path === "/panel/" || path === "/panel/index.html" || path.startsWith("/panel/assets/");
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** 体量闸读取:超 8MiB 抛错(与 Node 形态同口径)。 */
async function readBody(req: Request): Promise<Uint8Array> {
  const body = req.body;
  if (!body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("body too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** 全量路由:返回 null=未接管(调用方可再走自己的面,如 daemon admin;此时请求体未被读取)。 */
export function createGwFetch(deps: GwAppDeps): (req: Request) => Promise<Response | null> {
  const chat = chatRoute(deps);
  return async (req) => {
    const url = new URL(req.url);
    // 鉴权闸覆盖除 health 与入口页零数据静态面外的一切(含 /v1/chat/completions——模型端点漏闸=白嫖烧钱)。
    const exempt =
      url.pathname === "/admin/health" ||
      // issue#112 一次性登录票兑换(魔法链接/配对码/受邀认领):匿名可达——票本身是一次性+短命凭据,
      // 处理面 fail-closed(伪造/重用/过期全拒);只开 POST 精确三口,别的一律走闸。
      // issue#161:passkey 登录两口同理匿名可达(challenge 一次性+短 TTL+origin/RP 绑定,fail-closed);注册面不豁免(要 admin 门)。
      // issue#262:/v1/auth/local 同理匿名可达,但**恒豁免**(不看监听地址):这条面存不存在由 daemon 路由层判定,
      // 不存在时回 404 而不是 401 —— 把豁免做成条件项会让「面不存在」在响应码上泄漏成「这里有个免登录口」。
      // 降档靠档位本身:换到的会话票是 chat 档 + 绑 person,跨人读仍要 READ_ALL_RESOURCE 或委托项。
      (req.method === "POST" && (url.pathname === "/v1/auth/exchange" || url.pathname === "/v1/auth/pair" || url.pathname === "/v1/auth/claim" || url.pathname === "/v1/auth/passkey/login/options" || url.pathname === "/v1/auth/passkey/login/verify" || url.pathname === "/v1/auth/local")) ||
      // issue#258:OIDC 登录两面同理匿名可达——还没登录自然没有票。fail-closed 由 handleOidc 自己扛
      // (state 一次性 + 5 分钟时效 + PKCE S256 + id_token 必须验签且 nonce 绑本次请求)。
      (req.method === "GET" && (url.pathname === "/v1/oidc/login" || url.pathname === "/v1/oidc/callback")) ||
      // /openapi.json:零数据静态契约文档(#84 §2),与入口页零数据静态面同类豁免。
      // issue#260 /panel/login:登录面清单探针,与登录框同侧 ⇒ 同豁免。登录框只在闸内数据面回 401 之后才渲染,
      // 探针若也压在闸内就永远问不到「这台部署开没开 OIDC」(自锁,与 /panel/assets/* 同一条理由)。
      (req.method === "GET" && (isPanelShell(url.pathname) || url.pathname === "/panel/login" || url.pathname === "/favicon.ico" || url.pathname === "/openapi.json"));
    if (!exempt && deps.auth) {
      const challenge = await deps.auth.check(req, url);
      if (challenge) return challenge;
    }
    if (req.method === "GET" && url.pathname === "/admin/health") {
      return json(200, { ok: true, aliases: Object.keys(deps.config.aliases), ...(deps.version ? { version: deps.version } : {}) });
    }
    if (req.method === "POST" && url.pathname === "/admin/reload") {
      deps.config = deps.reload();
      return json(200, { ok: true, aliases: Object.keys(deps.config.aliases) });
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      // issue#45:只投影非敏感元信息。整份 AliasConfig 里 key 是**已解析**的上游密钥
      // (config.ts 的 resolveSecrets 把 "env:VAR" 就地解开),原样回显等于把全部上游凭据
      // 交给任何持票面的人——chat/worker 级票面都读得到这个口。base 一并去掉:
      // 内网端点+模型名足够拼出直连目标,列表形状(object/data[].id)不变。
      return json(200, {
        object: "list",
        data: Object.entries(deps.config.aliases).map(([id, a]) => ({
          id,
          object: "model",
          owned_by: `cospi-${a.provider ?? "openai-compatible"}`,
          cospi: { provider: a.provider ?? "openai-compatible", model: a.model, class: a.class, transport: a.transport },
        })),
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      return chat(req, await readBody(req));
    }
    return null;
  };
}
