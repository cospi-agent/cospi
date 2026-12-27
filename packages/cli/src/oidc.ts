// issue#257:OIDC 依赖方(RP)协议层。与 oauth.ts 的分工 = 「去 IdP 换 token」↔「验别人发来的 token」,
// 两个配置文件各管一侧(oauth.json 验签 / oidc.json 换票),合并会让「哪些字段属于哪一侧」变成第二份真源。
// 本文件只做协议:Discovery / PKCE / state+nonce / Token Endpoint / JWKS / userinfo / refresh。
// 落点(签本地票面、写 person、发 cookie)不在这里——那是 #258 的登录会话面;混进来会让协议层被落点形状绑死。
import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  createVerify,
  constants,
  privateDecrypt,
  randomBytes,
} from "node:crypto";
import { resolveSecrets } from "@cospi/core";

/** `oidc.json` 的形状。缺文件 = 整条 OIDC 面不开(与 oauth.json 同纪律)。 */
export interface OidcConfig {
  /** IdP 发行方标识。**读取处归一**(去首尾空白 + 去尾斜杠),比较时不再二次加工。 */
  issuer: string;
  client_id: string;
  /** 纯 PKCE 公共客户端可缺省;机密客户端写 `"env:VAR"` 引用,缺失即加载即拒。 */
  client_secret?: string;
  redirect_uri?: string;
  scopes?: string[];
  /**
   * 显式白名单:**IdP claim 值 → cospi person id**(形如 `{"alice@corp.com": "alice"}`)。
   * 只认列出的键 ⇒ 外部目录改动不会「直写授权清单」;没列出的值一律不映射。
   */
  claim_map?: Record<string, string>;
  /** 去哪些 claim 里找 `claim_map` 的键(缺省 `["sub","email"]`)。不扫全部 claim:任意 claim 撞名就换人不成立。 */
  identity_claims?: string[];
  /** 未映射 sub 是否自动建 person(缺省 false = 先认证后认人,认人走认领)。 */
  auto_create_person?: boolean;
  /** 内网 IdP 常禁出网:给静态元数据即绕过 Discovery(缺省 = 走 Discovery)。 */
  static_metadata?: OidcMetadata;
  /** Discovery 缓存秒数,缺省 3600。 */
  discovery_ttl_s?: number;
  /** 登录换来的会话票时效(小时),缺省 72。会话票到期要重新走一次 IdP,不是永久凭据。 */
  session_ttl_h?: number;
}

/** Discovery 文档里本层真正用到的字段;其余原样保留,便于排错时整份回显。 */
export interface OidcMetadata {
  issuer: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  jwks_uri?: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  id_token_signing_alg_values_supported?: string[];
  [k: string]: unknown;
}

/** 出网面的最小形状:台架据此注入 loopback mock IdP,不必真出网。 */
export interface FetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchLike = (url: string, init: { headers?: Record<string, string>; method?: string; body?: string }) => Promise<FetchResponse>;

export interface OidcDeps {
  /** 测试缝:注入本地 mock IdP 或改写成不出网的 fetch。 */
  fetch?: FetchLike;
  /** 测试缝:秒级时间源。 */
  now?: () => number;
}

export type OidcFail = { ok: false; error: string };

/** 协议层任何一步不过都回 `{ok:false, error}`(带原因),不静默退回更弱的档位。 */
export type OidcResult<T> = { ok: true; value: T } | OidcFail;

const fail = (error: string): OidcFail => ({ ok: false, error });

/** 60s 时钟容差,与 oauth.ts 同值:两侧对同一个 IdP 的宽容度不该不一样。 */
const SKEW_S = 60;

/** issuer 归一。尾斜杠差异会让 `iss` 比对与 Discovery 拼接双双失败,故在读取处一次定死。 */
export function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

/** 读 `oidc.json`:缺文件/坏 JSON → 由调用方按「整条面不开」处理;`env:` 引用缺失 → 抛(fail-closed)。 */
export function parseOidc(text: string): OidcConfig {
  const raw = JSON.parse(text) as OidcConfig;
  const cfg = resolveSecrets(raw);
  return { ...cfg, issuer: normalizeIssuer(cfg.issuer) };
}

/** 拼 Discovery 文档地址。已带 `/.well-known/` 前缀的按规范整段当文档地址用。 */
export function discoveryUrl(issuer: string): string {
  const one = normalizeIssuer(issuer);
  return one.endsWith("/.well-known/openid-configuration") ? one : `${one}/.well-known/openid-configuration`;
}

// ---------------------------------------------------------------- Discovery

interface CacheSlot {
  at: number;
  meta: OidcMetadata;
}

/**
 * Discovery 缓存:按**归一后的 issuer** 分键,同 issuer 只谈一次。
 * 失败**不进缓存**也不静默回退静态配置——拿不到元数据就是配置错了,响亮失败才对。
 */
export class DiscoveryCache {
  private slots = new Map<string, CacheSlot>();
  private readonly deps: OidcDeps;

  constructor(deps: OidcDeps = {}) {
    this.deps = deps;
  }

  private nowS(): number {
    return (this.deps.now ?? (() => Math.floor(Date.now() / 1000)))();
  }

  /** 缓存命中直接回;否则出网取。`cfg.static_metadata` 存在 = 旁路,一次都不出网。 */
  async resolve(issuer: string, cfg: OidcConfig): Promise<OidcResult<OidcMetadata>> {
    const key = normalizeIssuer(issuer);
    if (cfg.static_metadata) return { ok: true, value: cfg.static_metadata };
    const ttl = cfg.discovery_ttl_s ?? 3600;
    const hit = this.slots.get(key);
    if (hit && this.nowS() - hit.at < ttl) return { ok: true, value: hit.meta };

    const fetch = this.deps.fetch ?? globalThis.fetch;
    if (typeof fetch !== "function") return fail(`Discovery 取不到:没有可用的 fetch(issuer=${key})`);
    let res: FetchResponse;
    try {
      res = await fetch(discoveryUrl(key), { headers: { accept: "application/json" } });
    } catch (e) {
      return fail(`Discovery 出网失败:${e instanceof Error ? e.message : String(e)}`);
    }
    if (!res.ok) return fail(`Discovery 返回 ${res.status}(issuer=${key})`);
    let meta: OidcMetadata;
    try {
      meta = (await res.json()) as OidcMetadata;
    } catch {
      return fail("Discovery 返回的不是 JSON");
    }
    if (typeof meta.issuer !== "string") return fail("Discovery 文档缺 issuer");
    // 文档里的 issuer 与配置写的对不上 = 配错了 IdP,不是「换个 IdP 试试」,故直接拒。
    if (normalizeIssuer(meta.issuer) !== key) return fail(`Discovery 文档 issuer=${meta.issuer} 与配置 issuer=${key} 不符`);
    this.slots.set(key, { at: this.nowS(), meta });
    return { ok: true, value: meta };
  }

  /** 换 IdP / 改配置后手动作废,否则最长要等满 TTL 才生效。 */
  invalidate(issuer?: string): void {
    if (issuer === undefined) this.slots.clear();
    else this.slots.delete(normalizeIssuer(issuer));
  }
}

// ---------------------------------------------------------------- PKCE

export interface Pkce {
  verifier: string;
  challenge: string;
  method: "S256";
}

/**
 * 只生成 S256。`plain` 的挑战码等于把 verifier 明文送出去,拦不住中继 ⇒ 本层不提供该形状。
 * verifier 48 字节 = 64 个 base64url 字符,落在 RFC 7636 §4.1 允许的 43..128 区间内。
 */
export function createPkce(rand: (n: number) => Buffer = randomBytes): Pkce {
  const verifier = rand(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url"), method: "S256" };
}

// ---------------------------------------------------------------- state / nonce

interface PendingAuth {
  state: string;
  nonce: string;
  verifier: string;
  at: number;
  next: string;
}

/**
 * 授权请求的一次性台账:重放即拒,过期即拒。
 * 上限 1000 条 + 只留 5 分钟:未完成的授权请求不该无限期占内存,也不该攒成可重放的池子。
 */
export class PendingAuths {
  private rows = new Map<string, PendingAuth>();
  private readonly deps: OidcDeps;

  constructor(deps: OidcDeps = {}) {
    this.deps = deps;
  }

  private nowS(): number {
    return (this.deps.now ?? (() => Math.floor(Date.now() / 1000)))();
  }

  issue(nonce: string, verifier: string, next: string): string {
    if (this.rows.size >= 1000) this.sweep();
    const state = randomBytes(16).toString("base64url");
    this.rows.set(state, { state, nonce, verifier, at: this.nowS(), next });
    return state;
  }

  /** 一次性:无论成功失败都从台账里摘掉,不给第二次机会。 */
  consume(state: string, nowS = this.nowS()): PendingAuth | null {
    const row = this.rows.get(state);
    if (!row) return null;
    this.rows.delete(state);
    if (nowS - row.at > PendingAuths.TTL_S) return null;
    return row;
  }

  sweep(nowS = this.nowS()): number {
    let n = 0;
    for (const [k, v] of this.rows) {
      if (nowS - v.at > PendingAuths.TTL_S) {
        this.rows.delete(k);
        n++;
      }
    }
    return n;
  }

  static readonly TTL_S = 300;
}

// ---------------------------------------------------------------- JWKS

export interface Jwk {
  kty: string;
  use?: string;
  alg?: string;
  kid?: string;
  n?: string;
  e?: string;
}

/**
 * JWK → PEM 公钥。`n`/`e` 原样交给 Node 的 jwk 装载器:它要的是 base64url **字符串**,
 * 自己先 decode 成 Buffer 反而必抛 Invalid JWK RSA key(踩过一次,别再来一次)。
 */
function jwkToPem(jwk: Jwk): string | null {
  if (!jwk.n || !jwk.e) return null;
  try {
    const key = createPublicKey({ format: "jwk", key: { kty: "RSA", n: jwk.n, e: jwk.e } as unknown as JsonWebKey });
    return key.export({ type: "spki", format: "pem" }) as unknown as string;
  } catch {
    return null;
  }
}

/**
 * JWKS 取钥:按 `kid` 选,`kid` 不在清单里 ⇒ **重取一次**再找(密钥轮换的常态就是新钥先到)。
 * 重取按 issuer 分 TTL 缓存,否则每次登录都要拉一遍 JWK 集。
 */
export class Jwks {
  private byIssuer = new Map<string, { at: number; keys: Jwk[] }>();
  private readonly deps: OidcDeps;

  constructor(deps: OidcDeps = {}) {
    this.deps = deps;
  }

  private nowS(): number {
    return (this.deps.now ?? (() => Math.floor(Date.now() / 1000)))();
  }

  private async load(issuer: string, jwksUri: string, ttlS = 300): Promise<OidcResult<Jwk[]>> {
    const key = normalizeIssuer(issuer);
    const hit = this.byIssuer.get(key);
    if (hit && this.nowS() - hit.at < ttlS) return { ok: true, value: hit.keys };
    const fetch = this.deps.fetch ?? globalThis.fetch;
    if (typeof fetch !== "function") return fail(`JWKS 取不到:没有可用的 fetch(${jwksUri})`);
    let res: FetchResponse;
    try {
      res = await fetch(jwksUri, { headers: { accept: "application/json" } });
    } catch (e) {
      return fail(`JWKS 出网失败:${e instanceof Error ? e.message : String(e)}`);
    }
    if (!res.ok) return fail(`JWKS 返回 ${res.status}`);
    let set: { keys?: Jwk[] };
    try {
      set = (await res.json()) as { keys?: Jwk[] };
    } catch {
      return fail("JWKS 返回的不是 JSON");
    }
    if (!Array.isArray(set.keys)) return fail("JWKS 文档缺 keys 数组");
    // 只留能验签的 RSA 钥;标了 use=enc 的钥不签 id_token,拿来验签必假阴。
    const keys = set.keys.filter((k) => k.kty === "RSA" && (k.use === undefined || k.use === "sig"));
    this.byIssuer.set(key, { at: this.nowS(), keys });
    return { ok: true, value: keys };
  }

  /** 命中回 PEM 公钥;`kid` 缺失或轮换后找不到 ⇒ 绕开 TTL 重取一次,仍无则拒。 */
  async publicKey(issuer: string, jwksUri: string, kid: string | undefined): Promise<OidcResult<string>> {
    if (!kid) return fail("id_token 头里没有 kid,无法定位验签钥");
    const first = await this.load(issuer, jwksUri);
    if (!first.ok) return first;
    const hit = first.value.find((k) => k.kid === kid);
    if (hit) {
      const pem = jwkToPem(hit);
      if (pem) return { ok: true, value: pem };
      return fail(`kid=${kid} 的 JWK 形状不对(缺 n/e)`);
    }
    // 没找到 ⇒ 认定是轮换,绕开 TTL 重取一次。
    this.byIssuer.delete(normalizeIssuer(issuer));
    const again = await this.load(issuer, jwksUri);
    if (!again.ok) return again;
    const rotated = again.value.find((k) => k.kid === kid);
    if (!rotated) return fail(`JWKS 里没有 kid=${kid}(重取后仍无)⇒ 拒`);
    const pem = jwkToPem(rotated);
    return pem ? { ok: true, value: pem } : fail(`kid=${kid} 的 JWK 形状不对(缺 n/e)`);
  }
}

// ---------------------------------------------------------------- 签名与加密

const b64uJson = (s: string): unknown => {
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    return null;
  }
};

/** RS256 验签。`alg=none` 与未列出算法一律拒(与 oauth.ts 同纪律)。 */
export function verifyRs256(alg: unknown, signed: string, signature: Buffer, pem: string): boolean {
  if (alg !== "RS256") return false;
  try {
    return createVerify("RSA-SHA256").update(signed).end().verify(createPublicKey(pem), signature);
  } catch {
    return false;
  }
}

/**
 * compact JWE 解密(签名 + 加密的 id_token / userinfo 响应)。
 * 只支持 RSA-OAEP-256 包 CEK + A128GCM/A256GCM:这两档是 OIDC 核心里唯一被广泛部署的组合,
 * 其余(128CBC+HS256、dir+A128GCM…)遇到就拒——猜错填充方式会静默产出垃圾明文,不如响亮失败。
 */
export function decryptJwe(jwe: string, privateKeyPem: string): OidcResult<string> {
  const p = jwe.split(".");
  if (p.length !== 5) return fail("JWE 不是五段 compact 形制");
  let header: { alg?: unknown; enc?: unknown };
  try {
    header = JSON.parse(Buffer.from(p[0], "base64url").toString("utf8")) as { alg?: unknown; enc?: unknown };
  } catch {
    return fail("JWE 头解不开");
  }
  if (header.alg !== "RSA-OAEP-256") return fail(`JWE 密钥封装算法不支持:${String(header.alg)}`);
  if (header.enc !== "A128GCM" && header.enc !== "A256GCM") return fail(`JWE 内容加密算法不支持:${String(header.enc)}`);
  const cipher = header.enc === "A128GCM" ? "aes-128-gcm" : "aes-256-gcm";
  const cekLen = header.enc === "A128GCM" ? 16 : 32;
  const cek = Buffer.from(p[1], "base64url");
  const iv = Buffer.from(p[2], "base64url");
  const ct = Buffer.from(p[3], "base64url");
  const tag = Buffer.from(p[4], "base64url");
  if (tag.length !== 16) return fail("JWE 认证标签长度不对");
  try {
    const unwrapped = privateDecrypt({ key: createPrivateKey(privateKeyPem), oaepHash: "sha256", padding: constants.RSA_PKCS1_OAEP_PADDING }, cek);
    if (unwrapped.length !== cekLen) return fail("JWE 内容密钥长度与 enc 不符");
    const d = createDecipheriv(cipher, unwrapped, iv, { authTagLength: 16 });
    d.setAuthTag(tag);
    return { ok: true, value: Buffer.concat([d.update(ct), d.final()]).toString("utf8") };
  } catch (e) {
    return fail(`JWE 解密失败:${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---------------------------------------------------------------- Token / userinfo

export interface TokenSet {
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  [k: string]: unknown;
}

export interface TokenEndpointDeps extends OidcDeps {
  /** 测试缝:注入 RP 私钥以解开加密的 id_token / userinfo;缺省 = 不加密(遇到加密响应即拒)。 */
  rpPrivateKeyPem?: string;
}

/**
 * 授权请求 URL。`state`/`nonce` 由调用方给(它们绑定浏览器会话,归 #258 的会话面持有),
 * PKCE 强制 S256;`prompt=none` 之类的静默续期由调用方自己往 extra 里塞。
 */
export function buildAuthorizeUrl(
  meta: OidcMetadata,
  cfg: OidcConfig,
  input: { state: string; nonce: string; pkce: Pkce; redirectUri?: string; extra?: Record<string, string> },
): OidcResult<string> {
  const endpoint = meta.authorization_endpoint;
  if (!endpoint) return fail("Discovery 文档缺 authorization_endpoint");
  const u = new URL(endpoint);
  // 走 authorization_code + PKCE:码从 Token 端点换,故 response_type 只要 `code`。
  // 写成 `code id_token`(混合流)会把 id_token 同时从前端通道回传,而本层的验签链要拿它比 nonce ⇒ 两条通道各一份就是两份真源。
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cfg.client_id);
  u.searchParams.set("scope", (cfg.scopes ?? ["openid"]).join(" "));
  u.searchParams.set("state", input.state);
  u.searchParams.set("nonce", input.nonce);
  u.searchParams.set("code_challenge", input.pkce.challenge);
  u.searchParams.set("code_challenge_method", input.pkce.method);
  const redirect = input.redirectUri ?? cfg.redirect_uri;
  if (redirect) u.searchParams.set("redirect_uri", redirect);
  for (const [k, v] of Object.entries(input.extra ?? {})) u.searchParams.set(k, v);
  return { ok: true, value: u.toString() };
}

async function postForm(
  url: string,
  form: Record<string, string>,
  deps: OidcDeps,
): Promise<OidcResult<Record<string, unknown>>> {
  const fetch = deps.fetch ?? globalThis.fetch;
  if (typeof fetch !== "function") return fail(`Token 端点取不到:没有可用的 fetch(${url})`);
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    });
  } catch (e) {
    return fail(`Token 端点出网失败:${e instanceof Error ? e.message : String(e)}`);
  }
  let body: Record<string, unknown>;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    return fail(`Token 端点返回的不是 JSON(status=${res.status})`);
  }
  if (!res.ok) return fail(`Token 端点返回 ${res.status}:${String(body.error ?? "无 error 字段")}`);
  return { ok: true, value: body };
}

/** code → token。`grant_type=authorization_code`,PKCE 的 verifier 与 `scope` 一并带回。 */
export async function exchangeCode(
  meta: OidcMetadata,
  cfg: OidcConfig,
  input: { code: string; verifier: string; redirectUri?: string },
  deps: TokenEndpointDeps = {},
): Promise<OidcResult<TokenSet>> {
  if (!meta.token_endpoint) return fail("Discovery 文档缺 token_endpoint");
  const form: Record<string, string> = {
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.verifier,
    client_id: cfg.client_id,
  };
  if (cfg.client_secret) form.client_secret = cfg.client_secret;
  const redirect = input.redirectUri ?? cfg.redirect_uri;
  if (redirect) form.redirect_uri = redirect;
  const got = await postForm(meta.token_endpoint, form, deps);
  return got.ok ? { ok: true, value: got.value as TokenSet } : got;
}

/** refresh_token 续期。IdP 回 `invalid_grant`/`invalid_client` ⇒ 视为会话终止,调用方该清 cookie 而不是重试。 */
export async function refreshTokens(
  meta: OidcMetadata,
  cfg: OidcConfig,
  refreshToken: string,
  deps: OidcDeps = {},
): Promise<OidcResult<TokenSet>> {
  if (!meta.token_endpoint) return fail("Discovery 文档缺 token_endpoint");
  const form: Record<string, string> = { grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.client_id };
  if (cfg.client_secret) form.client_secret = cfg.client_secret;
  const got = await postForm(meta.token_endpoint, form, deps);
  return got.ok ? { ok: true, value: got.value as TokenSet } : got;
}

/** 吊销端点(可选):没有 end_session/revocation 端点时回 `{ok:true}`,由调用方决定要不要清本地票。 */
export async function endSession(
  meta: OidcMetadata,
  cfg: OidcConfig,
  refreshToken: string,
  deps: OidcDeps = {},
): Promise<OidcResult<boolean>> {
  if (!meta.end_session_endpoint) return { ok: true, value: false };
  const form: Record<string, string> = { refresh_token: refreshToken, client_id: cfg.client_id };
  if (cfg.client_secret) form.client_secret = cfg.client_secret;
  const got = await postForm(meta.end_session_endpoint, form, deps);
  return got.ok ? { ok: true, value: true } : got;
}

export interface IdTokenCheck {
  /** 已验签 + 已核过 iss/aud/exp/nbf/nonce 的 id_token 声明。 */
  claims: Record<string, unknown>;
}

/**
 * 校验 id_token:验签 → iss/aud → exp/nbf → nonce。
 * 任一步不过都拒,且**不回落**成「只信 sub」——那等于把 IdP 配错当成没有 IdP。
 */
export async function checkIdToken(
  idToken: string,
  cfg: OidcConfig,
  meta: OidcMetadata,
  expect: { nonce: string },
  deps: TokenEndpointDeps = {},
): Promise<OidcResult<IdTokenCheck>> {
  if (!meta.jwks_uri) return fail("Discovery 文档缺 jwks_uri");
  let signed = idToken;
  let payload: unknown;
  if (idToken.split(".").length === 5) {
    // 加密的 id_token:先拆 JWE,再对内层 JWT 走同一套验签。
    if (!deps.rpPrivateKeyPem) return fail("id_token 是加密的,但 oidc.json 没给 RP 私钥");
    const unwrapped = decryptJwe(idToken, deps.rpPrivateKeyPem);
    if (!unwrapped.ok) return unwrapped;
    signed = unwrapped.value;
    const inner = signed.split(".");
    if (inner.length !== 3) return fail("内层 id_token 不是三段 compact JWT");
    payload = b64uJson(inner[1]);
  } else {
    const parts = idToken.split(".");
    if (parts.length !== 3) return fail("id_token 不是三段 compact JWT");
    payload = b64uJson(parts[1]);
  }
  if (payload === null || typeof payload !== "object") return fail("id_token 声明段解不开");
  const claims = payload as Record<string, unknown>;

  const parts = signed.split(".");
  let header: { alg?: unknown; kid?: unknown };
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as { alg?: unknown; kid?: unknown };
  } catch {
    return fail("id_token 头段解不开");
  }
  if (meta.id_token_signing_alg_values_supported && !meta.id_token_signing_alg_values_supported.includes(String(header.alg))) {
    return fail(`id_token 算法 ${String(header.alg)} 不在 Discovery 声明的支持列表里`);
  }
  const jwks = new Jwks(deps);
  const pem = await jwks.publicKey(cfg.issuer, meta.jwks_uri, typeof header.kid === "string" ? header.kid : undefined);
  if (!pem.ok) return pem;
  const signed2 = `${parts[0]}.${parts[1]}`;
  if (!verifyRs256(header.alg, signed2, Buffer.from(parts[2], "base64url"), pem.value)) return fail("id_token 验签不过");

  const nowS = (deps.now ?? (() => Math.floor(Date.now() / 1000)))();
  if (cfg.issuer && normalizeIssuer(String(claims.iss ?? "")) !== cfg.issuer) return fail(`id_token iss=${String(claims.iss)} 与配置 issuer=${cfg.issuer} 不符`);
  const aud = claims.aud;
  const inAud = Array.isArray(aud) ? aud.map(String).includes(cfg.client_id) : String(aud ?? "") === cfg.client_id;
  if (!inAud) return fail(`id_token aud=${String(aud)} 不含 client_id=${cfg.client_id}`);
  if (typeof claims.exp === "number" && claims.exp + SKEW_S < nowS) return fail("id_token 已过期(容差外)");
  if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > nowS) return fail("id_token 尚未生效(nbf)");
  if (claims.nonce !== expect.nonce) return fail("id_token nonce 与本次授权请求不符 ⇒ 拒(可能是重放)");
  if (typeof claims.sub !== "string" || !claims.sub) return fail("id_token 缺 sub");
  return { ok: true, value: { claims } };
}

/**
 * userinfo 取用:回 202 之外的状态一律视为「没有附加声明」,不猜形状。
 * 加密响应要 RP 私钥;签名响应要再验一次 RS256——**签名不验等于没签**。
 */
export async function fetchUserinfo(
  meta: OidcMetadata,
  issuer: string,
  accessToken: string,
  deps: TokenEndpointDeps = {},
): Promise<OidcResult<Record<string, unknown>>> {
  if (!meta.userinfo_endpoint) return { ok: true, value: {} };
  const fetch = deps.fetch ?? globalThis.fetch;
  if (typeof fetch !== "function") return fail("userinfo 取不到:没有可用的 fetch");
  let res: FetchResponse;
  try {
    res = await fetch(meta.userinfo_endpoint, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
  } catch (e) {
    return fail(`userinfo 出网失败:${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) return fail(`userinfo 返回 ${res.status}`);
  const text = await res.text();
  // 加密响应:先拆 JWE,内层可能还是签名 JWT,要继续走完验签才算数。
  let body = text;
  if (text.split(".").length === 5) {
    if (!deps.rpPrivateKeyPem) return fail("userinfo 是加密的,但 oidc.json 没给 RP 私钥");
    const unwrapped = decryptJwe(text, deps.rpPrivateKeyPem);
    if (!unwrapped.ok) return unwrapped;
    body = unwrapped.value;
  }
  // 签名响应(JWS):签名不验等于没签,验不过一律拒,不当成明文 JSON 用。
  if (body.split(".").length === 3) {
    const parts = body.split(".");
    let header: { alg?: unknown; kid?: unknown };
    try {
      header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as { alg?: unknown; kid?: unknown };
    } catch {
      return fail("userinfo 签名响应的头段解不开");
    }
    if (header.alg !== "RS256") return fail(`userinfo 签名算法不支持:${String(header.alg)}`);
    if (!meta.jwks_uri) return fail("userinfo 是签名的,但 Discovery 缺 jwks_uri");
    const pem = await new Jwks(deps).publicKey(issuer, meta.jwks_uri, typeof header.kid === "string" ? header.kid : undefined);
    if (!pem.ok) return pem;
    if (!verifyRs256(header.alg, `${parts[0]}.${parts[1]}`, Buffer.from(parts[2], "base64url"), pem.value)) return fail("userinfo 验签不过");
    const inner = b64uJson(parts[1]);
    if (inner === null || typeof inner !== "object") return fail("userinfo 签名响应的声明段解不开");
    return { ok: true, value: inner as Record<string, unknown> };
  }
  try {
    return { ok: true, value: JSON.parse(body) as Record<string, unknown> };
  } catch {
    return fail("userinfo 返回的既不是 JSON 也不是 JWS/JWE");
  }
}

/** 显式白名单映射:claim 值 → person id。没列出的键一律不映射(外部数据不直写授权面)。 */
export function mapPerson(claims: Record<string, unknown>, cfg: OidcConfig): string | null {
  const map = cfg.claim_map;
  if (!map) return null;
  for (const name of cfg.identity_claims ?? ["sub", "email"]) {
    const got = claims[name];
    for (const v of Array.isArray(got) ? got : [got]) {
      if (typeof v === "string" && map[v] !== undefined) return map[v];
    }
  }
  return null;
}
