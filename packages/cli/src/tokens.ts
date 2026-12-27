// issue#77 身份分权(凭据即身份,不建账号体系):principals.json = token→PrincipalDef(每次现读,改文件不重启生效)。
// admin token 持有者=管理员(全量读 + 审批/管理);普通 token 仅本人数据(foreign 审计包 403 语义保持);
// 轮换=发新→作废旧(时点切换、无停机;旧票即刻拒=天然 fail-closed),动作入 domain_events 可审计。
// 与 daemon.secret 同哲学:凭据即身份,不建账号/OAuth 体系。
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCOPE_RANK } from "@cospi/core";
import type { PrincipalDef } from "@cospi/modelgw";

export type TokenScope = "admin" | "panel" | "chat" | "worker";

/**
 * 主钥匙(#246):回答「这台机器认谁」的**唯一供给口** = `COSPI_TOKEN`(env 引用)+ `daemon.secret`(0600 文件)。
 *
 * 过去这两条分散在 4 处:闸门的 `required` 与 `resolve` 各问一次(命中后返回的还是同一个身份
 * `{user:"local", scope:"admin", legacy:true}`),CLI 的 `cliToken()` 与 `acp.ts` 又各抄一遍
 * 「COSPI_TOKEN 优先,否则 daemon.secret」这句话 ⇒ 「谁能进来」没有一处能答。现在 4 处问的都是这 1 个函数。
 *
 * 主钥匙**每机一把、重启不变**(旧口径是每启 `randomBytes(32)` 重铸 ⇒ 手上唯一可带走的凭据是一串重启即作废的
 * 残影,用户只能 `cat daemon.secret` 抄 64 位串,或者图省事把 `host` 开成 `0.0.0.0` 裸奔)。
 * 0600 + 在 .gitignore 清单内 ⇒ 可查但不进 git。
 */
export function masterKeys(stateDir: string): string[] {
  const keys: string[] = [];
  if (process.env.COSPI_TOKEN) keys.push(process.env.COSPI_TOKEN);
  try {
    const file = readFileSync(join(stateDir, "daemon.secret"), "utf8").trim();
    if (file && file !== keys[0]) keys.push(file); // 同一把不重复计
  } catch {
    /* 没有 daemon.secret */
  }
  return keys;
}

/** 本机没有主钥匙时新建一把(重启复用同一把 ⇒ 可带到第二台设备;`COSPI_TOKEN` 在位则不另铸)。 */
export function ensureMasterKey(stateDir: string): string {
  const existing = masterKeys(stateDir);
  if (existing.length > 0) return existing[0]!;
  const fresh = randomBytes(32).toString("hex");
  const path = join(stateDir, "daemon.secret");
  writeFileSync(path, fresh, { mode: 0o600 });
  chmodSync(path, 0o600); // 显式压 umask:mode 只在新建时生效,漏一次就退化成 0644
  return fresh;
}

/** 票面生成:24B 高熵 → 48 hex,tk_ 前缀便于识别与日志脱敏。 */
function mint(): string {
  return `tk_${randomBytes(24).toString("hex")}`;
}

export function readPrincipals(stateDir: string): Record<string, PrincipalDef> {
  try {
    return JSON.parse(readFileSync(join(stateDir, "principals.json"), "utf8")) as Record<string, PrincipalDef>;
  } catch {
    return {};
  }
}

export function writePrincipals(stateDir: string, table: Record<string, PrincipalDef>): void {
  writeFileSync(join(stateDir, "principals.json"), JSON.stringify(table, null, 2) + "\n", { mode: 0o600 });
}

/** 票面脱敏(展示用):只露前缀与末 4 位,日志/面板绝不落全票。 */
export function maskToken(token: string): string {
  return token.length <= 8 ? "****" : `${token.slice(0, 6)}****${token.slice(-4)}`;
}

/** 一次凭据动作(issued/rotated/revoked)——落 domain_events 的域事件名与载荷同形,消费端审计零特判。 */
export interface TokenAction {
  event: "token.issued" | "token.rotated" | "token.revoked";
  token: string;
  user: string;
  scope: TokenScope;
  /** 被作废的旧票(rotate/revoke;issued 无此字段)。 */
  revoked?: string;
  /** issue#119 TTL:有效截止(ISO;无=不过期)。 */
  expires_ts?: string;
}

/** 发新票(不带作废语义;换发走 rotateToken)。issue#112:label=设备名/发放场景,created_ts=发放时间(设备管理面用)。 */
export function issueToken(stateDir: string, input: { user: string; scope: TokenScope; hard_cny?: number; soft_cny?: number; label?: string; ttlHours?: number }): TokenAction {
  const token = mint();
  const table = readPrincipals(stateDir);
  // issue#119 TTL:ttlHours 缺省=不过期(owner 敲 CLI 的老口径);自助申请面带默认时效。
  const expires = input.ttlHours !== undefined && input.ttlHours > 0
    ? new Date(Date.now() + input.ttlHours * 3_600_000).toISOString()
    : undefined;
  table[token] = {
    user: input.user,
    scope: input.scope,
    ...(input.hard_cny !== undefined ? { hard_cny: input.hard_cny } : {}),
    ...(input.soft_cny !== undefined ? { soft_cny: input.soft_cny } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(expires !== undefined ? { expires_ts: expires } : {}),
    created_ts: new Date().toISOString(),
  };
  writePrincipals(stateDir, table);
  return { event: "token.issued", token, user: input.user, scope: input.scope, ...(expires !== undefined ? { expires_ts: expires } : {}) };
}

/** 轮换:发新→作废旧(who=用户名或旧票;同 user 多票=全作废再发一张)。旧票即刻拒,时点切换零停机。 */
export function rotateToken(stateDir: string, who: string): (TokenAction & { revoked: string }) | null {
  const table = readPrincipals(stateDir);
  const olds = Object.entries(table).filter(([t, d]) => t === who || d.user === who);
  if (olds.length === 0) return null;
  const [, def] = olds[0];
  const token = mint();
  table[token] = { ...def };
  for (const [t] of olds) delete table[t];
  writePrincipals(stateDir, table);
  return { event: "token.rotated", token, user: def.user, scope: (def.scope as TokenScope | undefined) ?? "chat", revoked: olds[0][0] };
}

/** 作废(who=用户名或旧票;同 user 多票=取命中第一张;全部作废用逐张 revoke)。 */
export function revokeToken(stateDir: string, who: string): (TokenAction & { revoked: string }) | null {
  const table = readPrincipals(stateDir);
  const hit = Object.entries(table).find(([t, d]) => t === who || d.user === who);
  if (!hit) return null;
  delete table[hit[0]];
  writePrincipals(stateDir, table);
  return { event: "token.revoked", token: "", user: hit[1].user, scope: (hit[1].scope as TokenScope | undefined) ?? "chat", revoked: hit[0] };
}

/**
 * 按人 + 按档吊销(#259):一次清掉这个人在这一档上的**全部**票面。
 * 与 revokeToken 的分工 = 那条答「作废一把」,这条答「这个人在这一档上不再有任何票面」,
 * 所以恒「全吊」:降级要的就是不留窗口,不给「只删命中的第一把、却照样回 ok」留静默漏吊的余地。
 * 返回脱敏后的票面清单(审计要能回查「掉了哪几把」,但日志里永不落全串)。
 */
export function revokeScopeForUser(stateDir: string, user: string, scope: TokenScope): { user: string; scope: TokenScope; revoked: string[] } {
  const table = readPrincipals(stateDir);
  const hit = Object.entries(table).filter(([, d]) => d.user === user && d.scope === scope).map(([t]) => t);
  if (hit.length === 0) return { user, scope, revoked: [] };
  for (const t of hit) delete table[t];
  writePrincipals(stateDir, table);
  return { user, scope, revoked: hit.map(maskToken) };
}

// ---- issue#119 token 自助申请(面板自助+TTL+需批模式) ----

/** 越权申请闸(单调降权):申请档不得高于自身——admin 档仅 admin 可申,其余只许降权或平权。
 *  档位阶梯用 @cospi/core 的 `SCOPE_RANK`(与鉴权闸同一把尺,不在这里再抄一份)。 */
export function canRequestScope(callerScope: TokenScope, want: TokenScope): boolean {
  return SCOPE_RANK[want] <= SCOPE_RANK[callerScope];
}

/** 自助申请策略(owner 可配置'自助即发/需批'):config/token-policy.json {default?, users?};缺省受邀者=需批。坏文件 fail-closed。 */
export interface TokenPolicy {
  default?: "self" | "approval";
  users?: Record<string, "self" | "approval">;
}

export function tokenPolicy(stateDir: string): TokenPolicy {
  const p = join(stateDir, "config", "token-policy.json");
  if (!existsSync(p)) return {};
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    throw new Error("config/token-policy.json 非法:不是合法 JSON(策略面 fail-closed,不静默兜底)");
  }
  const o = j as TokenPolicy;
  const mode = (v: unknown): v is "self" | "approval" => v === "self" || v === "approval";
  if (o.default !== undefined && !mode(o.default)) throw new Error("config/token-policy.json 非法:default 只许 self/approval");
  for (const [k, v] of Object.entries(o.users ?? {})) {
    if (!mode(v)) throw new Error(`config/token-policy.json 非法:users.${k} 只许 self/approval`);
  }
  return o;
}

/**
 * 申请模式:用户显式配置 > 全局 default > 缺省。
 *
 * 缺省里 `approval` 的前提是**存在第二个角色**可批(#247):名单里只有申请人自己时,没有人可批 ——
 * 那张 `askHuman` 卡只会由申请人自己点掉(申请档又不得高于自身 ⇒ `canRequestScope` 只放降权/平权,
 * 连"申请一个自己已有的档"都走得通),三段式「申请→批→发」就退化成自己批自己的空转票。
 * 所以名单里**只有申请人这 1 个主体**时恒 `self`,与 `cospi token issue` 等价;名单里还有别人就照旧要批。
 * 显式配了 `config/token-policy.json` 仍照配置走(要多人语义就自己开)。
 */
export function requestMode(stateDir: string, user: string, callerScope: TokenScope): "self" | "approval" {
  const pol = tokenPolicy(stateDir);
  const configured = pol.users?.[user] ?? pol.default;
  if (configured !== undefined) return configured;
  const roster = new Set(Object.values(readPrincipals(stateDir)).map((d) => d.user));
  if (roster.size === 1 && roster.has(user)) return "self";
  return callerScope === "admin" ? "self" : "approval";
}

/** issue#119 申请记录(token_requests.json,与 principals.json 同哲学:文件即状态,每次现读;无密钥,0600 同纪律)。 */
export interface TokenRequestRecord {
  ticket: string;
  user: string;
  scope: TokenScope;
  ttl_hours?: number;
  note?: string;
  created_ts: string;
}

export function readTokenRequests(stateDir: string): Record<string, TokenRequestRecord> {
  try {
    return JSON.parse(readFileSync(join(stateDir, "token_requests.json"), "utf8")) as Record<string, TokenRequestRecord>;
  } catch {
    return {};
  }
}

export function writeTokenRequests(stateDir: string, table: Record<string, TokenRequestRecord>): void {
  writeFileSync(join(stateDir, "token_requests.json"), JSON.stringify(table, null, 2) + "\n", { mode: 0o600 });
}

/** 按 label 找票(自助发放幂等键:token-request:<ticket> 只发一次)。 */
export function tokenByLabel(stateDir: string, label: string): [string, PrincipalDef] | undefined {
  return Object.entries(readPrincipals(stateDir)).find(([, d]) => d.label === label);
}

/** 票面时效档(小时):session=10 分钟对话档(面板登录不勾选的默认),default=72h 自助申请档,long=720h=30 天持久档(勾选「记住此设备」)。
 *  Set-Cookie 的 Max-Age 与票面 expires_ts 必须同源从此派生——只给一边 = 「cookie 活着、票已死」401 空转。 */
export const TOKEN_TTL_HOURS = { session: 1 / 6, default: 72, long: 720 } as const;
export function cookieMaxAgeSeconds(expiresTs?: string): number | undefined {
  if (!expiresTs) return undefined;
  const ms = Date.parse(expiresTs) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(Math.floor(ms / 1000), 30 * 24 * 3600);
}
