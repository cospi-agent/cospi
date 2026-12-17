// issue#77 身份分权(凭据即身份,不建账号体系):principals.json = token→PrincipalDef(每次现读,改文件不重启生效)。
// admin token 持有者=管理员(全量读 + 审批/管理);普通 token 仅本人数据(foreign 审计包 403 语义保持);
// 轮换=发新→作废旧(时点切换、无停机;旧票即刻拒=天然 fail-closed),动作入 domain_events 可审计。
// 与 daemon.secret 同哲学:凭据即身份,不建账号/OAuth 体系。
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PrincipalDef } from "@cospi/modelgw";

export type TokenScope = "admin" | "panel" | "chat" | "worker";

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
}

/** 发新票(不带作废语义;换发走 rotateToken)。 */
export function issueToken(stateDir: string, input: { user: string; scope: TokenScope; hard_cny?: number; soft_cny?: number }): TokenAction {
  const token = mint();
  const table = readPrincipals(stateDir);
  table[token] = {
    user: input.user,
    scope: input.scope,
    ...(input.hard_cny !== undefined ? { hard_cny: input.hard_cny } : {}),
    ...(input.soft_cny !== undefined ? { soft_cny: input.soft_cny } : {}),
  };
  writePrincipals(stateDir, table);
  return { event: "token.issued", token, user: input.user, scope: input.scope };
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
