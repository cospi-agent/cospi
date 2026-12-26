// 标准 OIDC 浏览器登录面(基于 OpenID Certified 的 openid-client v6):
// Discovery / JWKS 轮换 / PKCE(S256) / state / nonce / id_token 全套密码学校验交由库兜底,
// 另以短命 HttpOnly 事务 cookie 绑定浏览器防 Login CSRF;复用既有 person+identity / issueToken + cospi_token。
// 端点(匿名豁免,与 passkey 登录面同形):
//   GET /v1/auth/oidc/status   → { enabled, display_name }
//   GET /v1/auth/oidc/login    → 302 跳转 IdP 授权页(种一次性 cospi_oidc_tx)
//   GET /v1/auth/oidc/callback → 验事务 cookie + authorizationCodeGrant 校验并种 cospi_token 跳回 /panel
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as client from "openid-client";
import type { Engine } from "@cospi/core";
import type { OAuthConfig } from "@cospi/modelgw";
import { TOKEN_TTL_HOURS, cookieMaxAgeSeconds, issueToken } from "./tokens.ts";

export interface OidcDeps {
  engine: Engine;
  oauth: () => OAuthConfig | undefined;
  /** 可选:来自 gw.json 的受信任 public_url,优先于 req.headers.host 推导回调地址。 */
  publicUrl?: string;
}

interface PendingAuth {
  verifier: string;
  nonce: string;
  txHash: Buffer;
  redirectUri: string;
  expiresAt: number;
}

const STATE_TTL_MS = 5 * 60_000;
const MAX_PENDING = 256;
const TX_COOKIE = "cospi_oidc_tx";
const pending = new Map<string, PendingAuth>();

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function sweep(nowMs: number): void {
  for (const [k, v] of pending) if (v.expiresAt <= nowMs) pending.delete(k);
}

function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function readCookie(req: IncomingMessage, name: string): string {
  const m = String(req.headers.cookie ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  if (!m) return "";
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

export function isOidcLoginEnabled(cfg: OAuthConfig | undefined): boolean {
  return Boolean(cfg && cfg.issuer && cfg.client_id);
}

function isLoopbackHttp(u: URL): boolean {
  return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
}

/** 回调地址优先级:oauth.json 显式 redirect_uri → gw.json 受信任 public_url → 当前请求 host(不盲信 x-forwarded-*)。 */
function resolveRedirectUri(req: IncomingMessage, url: URL, cfg: OAuthConfig, publicUrl?: string): string {
  if (cfg.redirect_uri) return cfg.redirect_uri;
  if (publicUrl) {
    try {
      const u = new URL(publicUrl);
      if (u.protocol === "http:" || u.protocol === "https:") return `${u.origin}/v1/auth/oidc/callback`;
    } catch {
      /* 非法 public_url 回落请求 host */
    }
  }
  const proto = url.protocol === "https:" ? "https" : "http";
  const host = String(req.headers.host ?? url.host).trim();
  return `${proto}://${host}/v1/auth/oidc/callback`;
}

async function discoverConfig(cfg: OAuthConfig): Promise<client.Configuration> {
  const issuerUrl = new URL(cfg.issuer!);
  const execute: Array<(config: client.Configuration) => void> = [client.enableNonRepudiationChecks];
  if (isLoopbackHttp(issuerUrl)) execute.push(client.allowInsecureRequests);
  return client.discovery(issuerUrl, cfg.client_id!, cfg.client_secret, undefined, { execute });
}

/** 从 OIDC claims 提取域账号(domain):显式 username_claim → preferred_username → 已验证 email 前缀 → sub。 */
function domainUsernameOf(claims: Record<string, unknown>, cfg: OAuthConfig): string {
  const pick = (k: string): string => (typeof claims[k] === "string" ? String(claims[k]).trim() : "");
  if (cfg.username_claim) {
    const v = pick(cfg.username_claim);
    if (v) return v.includes("@") ? v.split("@")[0] : v;
  }
  const pref = pick("preferred_username");
  if (pref) return pref.includes("@") ? pref.split("@")[0] : pref;
  if (claims.email_verified === true) {
    const email = pick("email");
    if (email && email.includes("@")) return email.split("@")[0];
  }
  return pick("sub");
}

/** 入口:命中 OIDC 登录端点返回 true(已接管),否则 false。 */
export async function handleOidc(req: IncomingMessage, res: ServerResponse, url: URL, deps: OidcDeps): Promise<boolean> {
  const p = url.pathname;
  if (p !== "/v1/auth/oidc/status" && p !== "/v1/auth/oidc/login" && p !== "/v1/auth/oidc/callback") return false;
  if (req.method !== "GET") {
    json(res, 405, { error: "GET required" }, { allow: "GET" });
    return true;
  }

  const cfg = deps.oauth();
  if (p === "/v1/auth/oidc/status") {
    json(res, 200, {
      enabled: isOidcLoginEnabled(cfg),
      display_name: cfg?.display_name || "企业账号 (OIDC)",
    });
    return true;
  }
  if (!isOidcLoginEnabled(cfg) || !cfg) {
    json(res, 404, { error: "OIDC 登录未配置(在 oauth.json 填 issuer 与 client_id)" });
    return true;
  }

  sweep(Date.now());

  if (p === "/v1/auth/oidc/login") {
    if (pending.size >= MAX_PENDING) {
      json(res, 429, { error: "OIDC 登录请求过多,请稍后重试" });
      return true;
    }
    try {
      const config = await discoverConfig(cfg);
      const state = client.randomState();
      const nonce = client.randomNonce();
      const tx = randomBytes(24).toString("base64url");
      const verifier = client.randomPKCECodeVerifier();
      const challenge = await client.calculatePKCECodeChallenge(verifier);
      const redirectUri = resolveRedirectUri(req, url, cfg, deps.publicUrl);
      const secureAttr = redirectUri.startsWith("https://") ? "; Secure" : "";
      pending.set(state, { verifier, nonce, txHash: sha256(tx), redirectUri, expiresAt: Date.now() + STATE_TTL_MS });

      const authUrl = client.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: cfg.scopes || "openid profile email",
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      res.writeHead(302, {
        location: authUrl.href,
        "cache-control": "no-store",
        "set-cookie": `${TX_COOKIE}=${encodeURIComponent(tx)}; Path=/v1/auth/oidc/callback; HttpOnly; SameSite=Lax; Max-Age=300${secureAttr}`,
      });
      res.end();
    } catch (e) {
      json(res, 502, { error: `OIDC 登录初始化失败: ${String((e as Error)?.message ?? e)}` });
    }
    return true;
  }

  // GET /v1/auth/oidc/callback
  const clearTx = `${TX_COOKIE}=; Path=/v1/auth/oidc/callback; HttpOnly; SameSite=Lax; Max-Age=0`;
  const state = url.searchParams.get("state") ?? "";
  const entry = state ? pending.get(state) : undefined;
  if (state) pending.delete(state);
  const txCookie = readCookie(req, TX_COOKIE);
  const txOk = Boolean(entry && txCookie && timingSafeEqual(sha256(txCookie), entry.txHash));
  if (!entry || entry.expiresAt <= Date.now() || !txOk) {
    json(res, 400, { error: "OIDC state 或登录事务校验失败,请重新登录" }, { "set-cookie": clearTx });
    return true;
  }

  try {
    const config = await discoverConfig(cfg);
    const currentUrl = new URL(entry.redirectUri);
    currentUrl.search = url.search;
    const tokens = await client.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: entry.verifier,
      expectedState: state,
      expectedNonce: entry.nonce,
    });
    const claims = tokens.claims();
    if (!claims?.sub) {
      json(res, 401, { error: "OIDC 响应缺少有效 id_token claims" }, { "set-cookie": clearTx });
      return true;
    }

    const domainUser = domainUsernameOf(claims as Record<string, unknown>, cfg);
    const display = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim() : domainUser;
    const resolved = deps.engine.oidcResolveOrBind(claims.sub, domainUser, display);
    if (!resolved.ok) {
      json(res, 403, { error: resolved.error }, { "set-cookie": clearTx });
      return true;
    }

    const issued = issueToken(deps.engine.stateDir, {
      user: resolved.user,
      scope: resolved.scope,
      label: `OIDC:${domainUser}`,
      ttlHours: TOKEN_TTL_HOURS.long,
    });
    deps.engine.emit(issued.event, `user:${issued.user}`, { scope: issued.scope, by: "oidc" });

    const maxAge = cookieMaxAgeSeconds(issued.expires_ts) ?? 30 * 24 * 3600;
    const secureAttr = entry.redirectUri.startsWith("https://") ? "; Secure" : "";
    res.writeHead(302, {
      location: "/panel",
      "cache-control": "no-store",
      "set-cookie": [
        clearTx,
        `cospi_token=${encodeURIComponent(issued.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureAttr}`,
      ],
    });
    res.end();
  } catch (e) {
    json(res, 401, { error: `OIDC 回调校验失败: ${String((e as Error)?.message ?? e)}` }, { "set-cookie": clearTx });
  }
  return true;
}
