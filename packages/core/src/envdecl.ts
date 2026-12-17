/**
 * issue#101 插件 env 声明与 scope 管理(纯函数面,零宿主依赖):
 * - manifest env 节:`[{ name, scope?, required?, desc, secret? }]`——desc 必填(声明即文档);无节=无要求(天然兼容)。
 * - scope:`private`(缺省)=键按 `<插件名>:<KEY>` 收口,插件只能读自己 scope;`shared`=显式声明才可读的全局共享键。
 * - `secret: true`=凭据类,值永不回显明文(打码),出口走 vault.redact 脱敏单一收口。
 * - 键形/过期解析/清单聚合单一真源:CLI(inspect/doctor/env)、插件装载闸、面板聚合面共用同一份判定。
 */

/** 变量名形(环境变量名):大写开头字母数字下划线。 */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 键的插件段形(与插件名同规:可选 npm scope)。 */
const ENV_PLUGIN_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,31}\/)?[a-z0-9][a-z0-9._-]{0,31}$/;

/** manifest env 声明形(plugins.json 条目 `env` 节 / 市场条目同名字段)。 */
export interface PluginEnvDecl {
  /** 变量名(ENV_NAME_RE)。 */
  name: string;
  /** `private`(缺省)=按 `<插件名>:<KEY>` 收口;`shared`=显式声明才可读的全局共享键。 */
  scope?: "private" | "shared";
  /** 必填:装载时缺失(含过期)→ 跳过+告警(跳过≠失败)。 */
  required?: boolean;
  /** 用途说明——必填(声明即文档,inspect/doctor/面板直接展示)。 */
  desc: string;
  /** 凭据类:值永不回显明文(残影也不给),可设置/更新/轮换。 */
  secret?: boolean;
}

/** env 声明来源(插件清单条目;enabled=false 的插件无装载要求,不入清单)。 */
export interface EnvDeclSource {
  plugin: string;
  enabled?: boolean;
  env?: PluginEnvDecl[] | undefined;
}

/** 存储行(engine.envRows 同形;绝不含 value)。 */
export interface EnvRowLike {
  key: string;
  hint: string;
  updated_ts: string;
  expires_ts?: string | null;
  expired?: boolean;
}

/** 清单/面板/CLI 共用的 env 条目视图(已设 + 声明缺项并列;绝不含明文值)。 */
export interface EnvEntryView {
  key: string;
  /** 裸变量名(shared/legacy=键名;private=命名空间后的 KEY)。 */
  name: string;
  /** private 形归属插件;shared/legacy=null。 */
  plugin: string | null;
  /** private=<插件名>:<KEY> 收口;shared=显式声明的全局共享键;legacy=旧全局形(照读,建议迁移)。 */
  scope: "private" | "shared" | "legacy";
  /** 是否有 manifest 声明(false=旧全局形或游离键)。 */
  declared: boolean;
  required: boolean;
  secret: boolean;
  desc: string | null;
  /** 存储里有行(不代表未过期——过期读取视同缺失)。 */
  set: boolean;
  /** secret=全打码(不给尾4/长度);未设置=null。 */
  hint: string | null;
  updated_ts: string | null;
  expires_ts: string | null;
  expired: boolean;
  /** 距过期毫秒数(未设过期/已过期=null)。 */
  remaining_ms: number | null;
}

/** secret 键残影:全打码,尾4/长度一律不给(残影语义只留"有值")。 */
export const SECRET_ENV_HINT = "••••(secret)";

/** `env.expiring` 提前量:到期前 24h 发一次提醒(与 #77 凭据轮换同哲学:时效到就该换)。 */
export const ENV_EXPIRING_LEAD_MS = 24 * 3_600_000;

/**
 * 过期判定(过期即失效,读取视同缺失):null/undefined=不过期;
 * 无法解析的时刻按已过期算(fail-closed:绝不带可疑凭据干活)。
 */
export function envExpired(expires: string | null | undefined): boolean {
  if (!expires) return false;
  const at = Date.parse(expires);
  return Number.isNaN(at) ? true : at <= Date.now();
}

/** private 形存储键收口:`<插件名>:<KEY>`。 */
export function envKeyFor(plugin: string, name: string): string {
  return `${plugin}:${name}`;
}

/** 声明对应的存储键:shared=全局键名原样;private=按 `<插件名>:<KEY>` 收口。 */
export function envDeclKey(plugin: string, decl: { name: string; scope?: "private" | "shared" }): string {
  return decl.scope === "shared" ? decl.name : envKeyFor(plugin, decl.name);
}

/** 键名解析:`<插件名>:<KEY>` → { plugin, name };裸 `KEY` → { plugin: null, name };非法 → null。 */
export function parseEnvKeyName(key: string): { plugin: string | null; name: string } | null {
  const colon = key.indexOf(":");
  if (colon < 0) return ENV_NAME_RE.test(key) ? { plugin: null, name: key } : null;
  const plugin = key.slice(0, colon);
  const bare = key.slice(colon + 1);
  if (!ENV_PLUGIN_RE.test(plugin) || !ENV_NAME_RE.test(bare)) return null;
  return { plugin, name: bare };
}

/** env 声明合规检查(声明即文档:desc 必填):返回可行动问题清单,空=合规。 */
export function envDeclIssues(decls: PluginEnvDecl[] | undefined): string[] {
  const issues: string[] = [];
  for (const d of decls ?? []) {
    const label = typeof d?.name === "string" && d.name ? d.name : "(无名)";
    if (!ENV_NAME_RE.test(d?.name ?? "")) issues.push(`env 声明 "${label}" 名字须为 [A-Za-z_][A-Za-z0-9_]*`);
    if (typeof d?.desc !== "string" || !d.desc.trim()) issues.push(`env 声明 "${label}" 缺 desc(声明即文档,必填)`);
    if (d?.scope !== undefined && d.scope !== "private" && d.scope !== "shared") issues.push(`env 声明 "${label}" scope 只认 private|shared`);
  }
  return issues;
}

const TTL_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** `--expires` 解析:TTL(`30s`/`15m`/`2h`/`7d`/`1w`)或绝对时间(ISO 8601)→ ISO;无法解析=可行动报错。 */
export function parseEnvExpiry(arg: string): string {
  const t = arg.trim();
  const ttl = /^(\d+)([smhdw])$/.exec(t);
  if (ttl) return new Date(Date.now() + Number(ttl[1]) * TTL_MS[ttl[2]]).toISOString();
  const ts = Date.parse(t);
  if (Number.isNaN(ts)) throw new Error(`--expires 认 TTL(30s/15m/2h/7d/1w)或绝对时间(ISO 8601),无法解析: ${arg}`);
  return new Date(ts).toISOString();
}

/**
 * 清单聚合(纯函数):存储行 + 声明面 → 统一条目视图(已设与声明缺项并列)。
 * 排序:private(按插件)→ shared → legacy;组内必填缺项在前(可行动者先看到)。secret 行 hint 全打码。
 */
export function envEntries(rows: EnvRowLike[], decls: EnvDeclSource[]): EnvEntryView[] {
  const out: EnvEntryView[] = [];
  const byKey = new Map<string, EnvRowLike>(rows.map((r) => [r.key, r]));
  const declaredKeys = new Set<string>();
  const now = Date.now();
  const view = (row: EnvRowLike | undefined, base: Omit<EnvEntryView, "set" | "hint" | "updated_ts" | "expires_ts" | "expired" | "remaining_ms">): EnvEntryView => {
    const expires = row?.expires_ts ?? null;
    const expired = row ? row.expired === true || envExpired(expires) : false;
    const remaining = expires !== null && !expired ? Date.parse(expires) - now : null;
    return {
      ...base,
      set: row !== undefined,
      hint: row ? (base.secret ? SECRET_ENV_HINT : row.hint) : null,
      updated_ts: row?.updated_ts ?? null,
      expires_ts: expires,
      expired,
      remaining_ms: remaining,
    };
  };
  for (const src of decls) {
    if (src.enabled === false) continue;
    for (const d of src.env ?? []) {
      if (!ENV_NAME_RE.test(d?.name ?? "")) continue; // 不合规声明归 gate/inspect 报,聚合面只收合法键
      const key = envDeclKey(src.plugin, d);
      declaredKeys.add(key);
      out.push(view(byKey.get(key), {
        key,
        name: d.name,
        plugin: d.scope === "shared" ? null : src.plugin,
        scope: d.scope === "shared" ? "shared" : "private",
        declared: true,
        required: d.required === true,
        secret: d.secret === true,
        desc: typeof d.desc === "string" && d.desc.trim() ? d.desc : null,
      }));
    }
  }
  for (const r of rows) {
    if (declaredKeys.has(r.key)) continue;
    const parsed = parseEnvKeyName(r.key);
    out.push(view(r, {
      key: r.key,
      name: parsed?.name ?? r.key,
      plugin: parsed?.plugin ?? null,
      scope: parsed?.plugin ? "private" : "legacy",
      declared: false,
      required: false,
      secret: false,
      desc: null,
    }));
  }
  const rank = (e: EnvEntryView): number => (e.scope === "private" ? 0 : e.scope === "shared" ? 1 : 2);
  return out.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const pa = a.plugin ?? "";
    const pb = b.plugin ?? "";
    if (pa !== pb) return pa < pb ? -1 : 1;
    // 必填缺项在前(可行动者先看到);其余按名字稳定序
    const am = a.required && (!a.set || a.expired) ? 0 : 1;
    const bm = b.required && (!b.set || b.expired) ? 0 : 1;
    if (am !== bm) return am - bm;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}
