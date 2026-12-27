// issue#77 身份分权(凭据即身份,不建账号体系):principals.json = token→PrincipalDef(每次现读,改文件不重启生效)。
// admin token 持有者=管理员(全量读 + 审批/管理);普通 token 仅本人数据(foreign 审计包 403 语义保持);
// 轮换=发新→作废旧(时点切换、无停机;旧票即刻拒=天然 fail-closed),动作入 domain_events 可审计。
// 与 daemon.secret 同哲学:凭据即身份,不建账号/OAuth 体系。
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
  const path = join(stateDir, "principals.json");
  writeFileSync(path, JSON.stringify(table, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600); // 同 daemon.secret:mode 只在新建时生效,已存在的 0644 不会被压回去(#262 的 0600 判定要可信)
}

/** issue#262 本机免登录面:这台机器上那把「免登录会话票」的标签(按 label 定位,与 `tokenByLabel` 同口径)。 */
export const LOCAL_SESSION_LABEL = "local-session";

/** 本地凭据文件的权限态:宽于 0600 = 组内/其他用户可读 ⇒ 拒用(免登录不能顺手变成无凭据访问)。 */
function fileMode(stateDir: string, name: string): "missing" | "loose" | "strict" {
  try {
    return (statSync(join(stateDir, name)).mode & 0o077) === 0 ? "strict" : "loose";
  } catch {
    return "missing";
  }
}

/** 武装那把免登录会话票(个人单机:一次 `cospi panel local` 武装 30 天,不必每开一个浏览器抄一次票面)。 */
export function issueLocalSession(stateDir: string): TokenAction {
  return issueToken(stateDir, {
    user: "local",
    scope: "chat",
    label: LOCAL_SESSION_LABEL,
    ttlHours: TOKEN_TTL_HOURS.long,
    created_by: "local",
  });
}

export type LocalSessionTicket =
  | { ok: true; token: string; user: string; scope: TokenScope; expiresTs: string }
  | { ok: false; error: "loose" | "absent" };

/**
 * 取回那把会话票 = 免登录面唯一的取票口。
 *
 * 两条 fail-closed:① `principals.json` 权限宽于 0600 ⇒ 拒(`loose`);② 名单里没有这把或已过期 ⇒ 拒(`absent`),
 * **都不自动补铸** —— `cospi token revoke` 删掉它就该等于「这条面当场关掉」,自动补铸会让撤销变成一次空操作。
 * 档位给 `chat` 而不是 `admin`:免登录面只解决「不用每次抄凭据」,不解决「不用出示凭据」。
 */
export function localSessionTicket(stateDir: string): LocalSessionTicket {
  if (fileMode(stateDir, "principals.json") === "loose") return { ok: false, error: "loose" };
  const now = new Date().toISOString();
  for (const [token, def] of Object.entries(readPrincipals(stateDir))) {
    if (def.label !== LOCAL_SESSION_LABEL) continue;
    if (!def.expires_ts || def.expires_ts <= now) continue; // 过期视同没有(同 resolve 的 TTL 判定,不给过期票兜底)
    return { ok: true, token, user: def.user, scope: def.scope ?? "chat", expiresTs: def.expires_ts };
  }
  return { ok: false, error: "absent" };
}

/** issue#263 本地单用户别名:主钥匙与免登录面都落在这个名字上,它不指向 person 表 ⇒ 签发校验必须放过它。 */
export const LOCAL_ALIAS = "local";

export type PrincipalCheck = { ok: true } | { ok: false; error: string };

/**
 * 签发时校验(issue#263):票面 `user` 必须对得上一个成员档案,或是本地单用户别名。
 *
 * `principals.json` 的 `user` 与 `person.id` 过去是两套命名空间、互不校验:归因/台账收窄/审计回查
 * 全都按 `user` 这个名字对齐 ⇒ 名字写错时「只看本人」这条收窄**静默失效**(收敛到一个不存在的名字上 =
 * 什么都看不到,而管理档的账还会记到不存在的身份上)。现在签发时就把这条挡住。
 *
 * 只在**签发时**查(热路径每请求回查 person 表 = 白送一次查表),且两条例外保住单人实例:
 * `person` 表为空(个人/plain 模板默认形态)或名字是 `local` 别名 ⇒ 照发,不打断个人模式的默认登录。
 */
export function checkPrincipal(persons: { id: string; role: string }[], user: string, scope: TokenScope): PrincipalCheck {
  if (persons.length === 0) return { ok: true };
  if (user === LOCAL_ALIAS) return { ok: true };
  const hit = persons.find((p) => p.id === user);
  if (!hit) return { ok: false, error: `person 表里没有 "${user}" —— 票面 user 必须对得上成员档案(名字对不上时「只看本人」会静默收窄到一个不存在的名字上);要发机器票就用 --user ${LOCAL_ALIAS}` };
  if (scope === "admin" && hit.role !== "admin") return { ok: false, error: `"${user}" 的档案角色是 "${hit.role}",拿不到 admin 档票面(角色是档位真源:先改角色,再发票)` };
  return { ok: true };
}

/** 票面脱敏(展示用):只露前缀与末 4 位,日志/面板绝不落全票。 */
export function maskToken(token: string): string {
  return token.length <= 8 ? "****" : `${token.slice(0, 6)}****${token.slice(-4)}`;
}

/**
 * 票面定位口径(issue#261 一人多 key):`key` = 精确票面(只这一把),`user` = 该人**全部**票。
 *
 * 过去 rotate/revoke 只收一个 `who`,匹配式写成 `t === who || d.user === who` ⇒ 同一个串既可能指「某一把票」
 * 也可能指「某个人」,而 `revokeToken` 用 `.find()` 只删命中的第一把 ⇒ 传人名时「以为全吊了,实际还剩两把」。
 * 一人多 key 之后这个歧义必须消:两口径改成显式参数,不再靠猜。
 */
export type TokenMatch = "key" | "user";

/** 一次凭据动作(#261 起 = 一次动作可覆盖**多把**票)——落 domain_events 的域事件名与载荷同形,消费端审计零特判。 */
export interface TokenAction {
  event: "token.issued" | "token.rotated" | "token.revoked";
  /** 本次动作新发的票面(revoke=空;issue=1 把;rotate=每把旧票 1:1 换 1 把新票)。 */
  tokens: string[];
  user: string;
  /** 首个受影响票面的档位(跨多把时取第一把;只作展示/审计提示,不参与判权)。 */
  scope: TokenScope;
  /** 本次动作作废的票面。 */
  revoked: string[];
  /** 动作后该人**还剩**几把活票(0 = 该人已无票可登)。非 0 就不等于「人已断开」,展示面必须把它说出来。 */
  remaining: number;
  /** issue#119 TTL:有效截止(ISO;无=不过期)。 */
  expires_ts?: string;
}

/** 按人还是按把定位(#261)。 */
function matchPrincipals(table: Record<string, PrincipalDef>, who: string, match: TokenMatch): [string, PrincipalDef][] {
  const rows = Object.entries(table);
  return match === "user" ? rows.filter(([, d]) => d.user === who) : rows.filter(([t]) => t === who);
}

/** 动作后该人还剩几把活票(在**改过**的表上数 ⇒ 调用方必须先删再数)。 */
function remainingOf(table: Record<string, PrincipalDef>, user: string): number {
  return Object.values(table).filter((d) => d.user === user).length;
}

/**
 * 发新票(不带作废语义;换发走 rotateToken)。issue#112:label=设备名/发放场景,created_ts=发放时间(设备管理面用)。
 * issue#261:`created_by` = 谁签发的(签发者本人的 person 名;主钥匙/共享票签发 = `local`)。
 */
export function issueToken(
  stateDir: string,
  input: { user: string; scope: TokenScope; hard_cny?: number; soft_cny?: number; label?: string; ttlHours?: number; created_by?: string },
): TokenAction {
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
    ...(input.created_by !== undefined ? { created_by: input.created_by } : {}),
    created_ts: new Date().toISOString(),
  };
  writePrincipals(stateDir, table);
  return {
    event: "token.issued",
    tokens: [token],
    user: input.user,
    scope: input.scope,
    revoked: [],
    remaining: remainingOf(table, input.user),
    ...(expires !== undefined ? { expires_ts: expires } : {}),
  };
}

/**
 * 轮换:发新→作废旧,旧票即刻拒(时点切换零停机,fail-closed)。
 *
 * issue#261 契约变更:缺省口径是**单把轮换**——`{match:"key"}` 只换票面给定的那一把,同人其余各把**照旧可用**
 * (旧口径会把该人全部票一起作废)。`{match:"user"}` 才是「全量轮换」:该人全部票 1:1 换发,档位/预算/时效逐把沿用。
 * `by` = 本次动作的执行者,写进新票的 `created_by`。旧票的 `last_used_ts` 不随轮换继承:新票是新凭据,使用史从零起算。
 */
export function rotateToken(stateDir: string, who: string, target: { match: TokenMatch; by?: string }): TokenAction | null {
  const table = readPrincipals(stateDir);
  const olds = matchPrincipals(table, who, target.match);
  if (olds.length === 0) return null;
  const user = olds[0]![1].user;
  const now = new Date().toISOString();
  const fresh: string[] = [];
  for (const [t, def] of olds) {
    const next: PrincipalDef = { ...def };
    delete next.last_used_ts;
    if (target.by !== undefined) next.created_by = target.by;
    next.created_ts = now;
    const replacement = mint();
    table[replacement] = next;
    delete table[t];
    fresh.push(replacement);
  }
  writePrincipals(stateDir, table);
  return {
    event: "token.rotated",
    tokens: fresh,
    user,
    scope: (olds[0]![1].scope as TokenScope | undefined) ?? "chat",
    revoked: olds.map(([t]) => t),
    remaining: remainingOf(table, user),
  };
}

/**
 * 作废:删除登记并留痕。
 *
 * issue#261 契约变更:`{match:"key"}` 只作废那一把;`{match:"user"}` = 该人**全部**作废。
 * 旧口径用 `.find()` 只删命中的第一把却照样回 `ok`,一人多 key 时就是「按用户吊销」静默漏吊 ⇒ 现在两口径
 * 分开,且 `remaining` 如实回显剩余把数(按把作废后该人仍可登录,这条必须让调用方看见)。
 */
export function revokeToken(stateDir: string, who: string, target: { match: TokenMatch }): TokenAction | null {
  const table = readPrincipals(stateDir);
  const hits = matchPrincipals(table, who, target.match);
  if (hits.length === 0) return null;
  const user = hits[0]![1].user;
  for (const [t] of hits) delete table[t];
  writePrincipals(stateDir, table);
  return {
    event: "token.revoked",
    tokens: [],
    user,
    scope: (hits[0]![1].scope as TokenScope | undefined) ?? "chat",
    revoked: hits.map(([t]) => t),
    remaining: remainingOf(table, user),
  };
}

/** `last_used_ts` 的写盘节流窗(毫秒):同一把票每窗至多 1 次写盘。 */
export const LAST_USED_TOUCH_WINDOW_MS = 60_000;

/**
 * 鉴权热路径的 `last_used_ts` 回写供给口(issue#261)——交给 `makeAuthGate` 的第 4 个参数。
 *
 * 为什么不是「每请求写盘」:`check` 每请求都会 resolve 票面,照直写就是每请求一次 `writeFileSync` + 整表重写。
 * 这里给的上界是**每票每 60 秒 1 次**:窗内的命中只查内存 Map(O(1),零 I/O),出窗才读一次文件、改一个字段、
 * 写回去。于是「鉴权后会推进」成立(首次命中与 60 秒后的命中都写),而 1000 请求/分钟也只写 1 次。
 * 不在 `principals.json` 里的票面(worker 工作票面 / OAuth 人票)一律不写:它们没有「票面元数据」这一层。
 */
export function createPrincipalTouch(stateDir: string, windowMs: number = LAST_USED_TOUCH_WINDOW_MS): (token: string, ts: string) => void {
  const written = new Map<string, number>();
  return (token, ts) => {
    const now = Date.parse(ts);
    if (!Number.isFinite(now)) return;
    const prev = written.get(token);
    if (prev !== undefined && now - prev < windowMs) return;
    // 节流窗**先记下这次命中**再决定要不要动盘:不在 principals.json 里的票面(worker 工作票面 / OAuth 人票)
    // 没有票面元数据这一层,但查表本身也受同一个窗约束,否则热路径仍会每请求读一次文件。
    written.set(token, now);
    const table = readPrincipals(stateDir);
    const def = table[token];
    if (!def) return;
    def.last_used_ts = ts;
    writePrincipals(stateDir, table);
  };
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
