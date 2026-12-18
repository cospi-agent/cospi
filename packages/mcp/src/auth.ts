// issue#119 一票通行:MCP 门面鉴权与 REST 同源同口径——复用 auth.ts 的解析口径(不改其本体):
// token→<stateDir>/principals.json 命中 + scope 取值 + expires_ts 过期即拒(401=无票·过期·已撤销);
// daemon.secret=本地凭据(auth.ts localSecret 分支同口径,admin 级受信内部面)。票表每次现读(改文件不重启生效)。
// 无票表且无本地凭据=开放面(嵌入方自担,与 makeAuthGate required=false 同语义)。
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type TokenScope = "admin" | "panel" | "chat" | "worker";

/** 票面表条目(<stateDir>/principals.json;形制真源=@cospi/modelgw PrincipalDef,这里只读不写)。 */
interface PrincipalEntry {
  user: string;
  scope?: TokenScope;
  expires_ts?: string;
}

export interface Caller {
  /** 归属主体:具名票=票面 user(on-behalf-of 不换人,自报作废);本地凭据/开放面=门面归属(COSPI_MCP_USER)。 */
  user: string;
  scope: TokenScope;
  /** 具名票(principals.json 命中);false=daemon.secret 本地凭据或开放面(归属沿用门面 env)。 */
  named: boolean;
  /** daemon.secret 本地凭据(auth.ts 同口径:admin 级 legacy)。 */
  legacy?: boolean;
}

export type CallerResult = { caller: Caller } | { denied: string };

/** scope 等级(worker < panel < chat < admin,与 auth.ts SCOPE_RANK 同一口径):skill 可见性按它比档。 */
export const SCOPE_RANK: Record<TokenScope, number> = { worker: 0, panel: 1, chat: 2, admin: 3 };

export function readPrincipalEntries(stateDir: string): Record<string, PrincipalEntry> {
  try {
    return JSON.parse(readFileSync(join(stateDir, "principals.json"), "utf8")) as Record<string, PrincipalEntry>;
  } catch {
    return {};
  }
}

export function readLocalSecret(stateDir: string): string | undefined {
  try {
    return readFileSync(join(stateDir, "daemon.secret"), "utf8").trim();
  } catch {
    return undefined;
  }
}

// 常数时间比较(低危#10):与 auth.ts 同款定长哈希比对。
const eqSafe = (a: string, b: string): boolean =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * 票面解析(auth.ts resolve 口径的 mcp 侧镜像):token→PrincipalDef 命中 + scope 取值;
 * 401=无票·过期·已撤销。每次现读凭据表——发新/作废无需重启门面。
 */
export function resolveCaller(stateDir: string, token: string | undefined, fallbackUser: string): CallerResult {
  const table = readPrincipalEntries(stateDir);
  const secret = readLocalSecret(stateDir);
  const required = Object.keys(table).length > 0 || (secret !== undefined && secret !== "");
  if (!token) {
    return required ? { denied: "401 unauthorized: no token(先 `cospi token issue` 签发具名票)" } : { caller: { user: fallbackUser, scope: "admin", named: false } };
  }
  const def = table[token];
  if (def) {
    // issue#119 TTL:过期票=fail-closed 拒(不给旧票兜底,与 auth.ts 同口径)。
    if (def.expires_ts && def.expires_ts <= new Date().toISOString()) return { denied: "401 unauthorized: token expired" };
    return { caller: { user: def.user, scope: def.scope ?? "chat", named: true } };
  }
  if (secret !== undefined && secret !== "" && eqSafe(token, secret)) {
    return { caller: { user: fallbackUser, scope: "admin", named: false, legacy: true } };
  }
  return required
    ? { denied: "401 unauthorized: bad token(无票·过期·已撤销——重新签发具名票)" }
    : { caller: { user: fallbackUser, scope: "admin", named: false } };
}
