/**
 * issue#101 插件 env 声明与 scope 管理(纯函数面,零宿主依赖):
 * - manifest env 节:`[{ name, scope?, required?, desc, secret? }]`——desc 必填(声明即文档);无节=无要求(天然兼容)。
 * - 一个插件能拿到的 = 全局键(无前缀)+ 自己 scope 里的键(`NAME` 与 `<插件名>:NAME` 是同一把键的两种写法)。
 * - 写在他插件命名空间里的键 ⇒ 谁也拿不到(fail-closed):不给任何插件读第二个插件 scope 里的凭据。
 * - `secret: true`=凭据类,值永不回显明文(打码),出口走 vault.redact 单一收口。
 * - 键形/引用解析/清单聚合单一真源:CLI(inspect/doctor/env)、插件装载闸与 api.env、面板聚合面共用同一份判据。
 */

/** 变量名形(环境变量名;不含命名空间段)。 */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 键的命名空间段形(与插件名同规:可选 npm scope)。 */
const ENV_SPACE_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,31}\/)?[a-z0-9][a-z0-9._-]{0,31}$/;

/** 40/64 位十六进制摘要:内容摘要面 ⇒ 不是环境变量名。 */
const DIGEST_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** provider 段形(magpie 的 provider 名 / 主机名):`NAME@provider` 与 `cospienv://provider/path` 的右半边 ⇒ 不是变量名。 */
const PROVIDER_RE = /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** 配置里的 env 引用前缀(与 resolver 统一面同一口径:`env:NAME` / `cospienv://NAME`)。 */
const ENV_REF_PREFIX = "env:";
const COSPI_ENV_PREFIX = "cospienv://";

/**
 * magpie 客户端自己读的变量(白名单,封闭):不算 cospi 的 env 供给面,而是 magpie **进程从环境里读**的东西
 * (issue#159:`{env_tier:"l1"}` 的 processor 逐票起子进程,magpie 客户端自己从注入的 `env` 里取)。
 * ⇒ 既不在 env_kv 的读取面里,也不该被塞进脱敏名单 ⇒ 一律解析为「读不到」。改这行要与 modelgw 的 /v1/magpie/env 同步。
 */
export const MAGPIE_ENV_NAMES: readonly string[] = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];

/** manifest env 声明形(plugins.json 条目 `env` 节 / 场景 env 清单 / 技能 frontmatter 同名字段)。 */
export interface PluginEnvDecl {
  /** 变量名:`NAME`(全局)或 `<本插件名>:NAME`(自己 scope);写别的命名空间 ⇒ 没人读得到。 */
  name: string;
  /** `private`(缺省)=自己 scope(两种写法同键);`shared`=全局共享键;`stream`=magpie 自带变量(见 MAGPIE_ENV_NAMES)。 */
  scope?: "private" | "shared" | "stream";
  /** 必填:装载时缺失(含过期)→ 跳过+告警(跳过≠失败)。 */
  required?: boolean;
  /** 用途说明——必填(声明即文档,inspect/doctor/面板直接展示)。 */
  desc: string;
  /** 凭据类:值永不回显明文(残影也不给),可设置/更新/轮换。 */
  secret?: boolean;
}

/** 一条 env 需求(引用里点名的变量,或 manifest/清单里声明的变量)。 */
export type EnvNeed = { name: string; scope?: "private" | "shared" | "stream" };

/** env 声明来源(插件清单条目;enabled=false 的插件无装载要求,不入清单)。 */
export interface EnvDeclSource {
  plugin: string;
  enabled?: boolean;
  env?: PluginEnvDecl[] | undefined;
}

/** 一条 env 需求解析出的可查键(scope=作用域标签,给分组/优先级;key=查值用的物理键名)。 */
export interface EnvScopeKey {
  /** 裸变量名(去掉命名空间/provider 段后的写法)。 */
  name: string;
  /** `private`=某插件 scope 里的键;`shared`/`legacy`=全局面(声明过的共享键 / 没声明过的游离键)。 */
  scope: "private" | "shared" | "legacy";
  /** 要查的物理键名。 */
  key: string;
}

/** 存储行(engine.envRows 同形;绝不含 value)。 */
export interface EnvRowLike {
  key: string;
  /** 存储里的值(只在 envGet 内部流转 ⇒ 任何清单/日志/面板出口都不回显)。 */
  value?: string;
  hint?: string;
  updated_ts?: string;
  expires_ts?: string | null;
  expired?: boolean;
}

/** 清单/面板/CLI 共用的 env 条目视图(已设 + 声明缺项并列;绝不含明文值)。 */
export interface EnvEntryView {
  key: string;
  /** 裸变量名(带命名空间段时只留 NAME,供跨插件同名匹配)。 */
  name: string;
  /** 该键属于谁的命名空间(全局面 ⇒ null)。 */
  plugin: string | null;
  /** private=某插件 scope 里的键;shared/legacy=全局面(声明过的共享键 / 没声明过的游离键)。 */
  scope: "private" | "shared" | "legacy";
  /** 是否有 manifest/env 声明(false=游离键 ⇒ 没有任何引用者)。 */
  declared: boolean;
  required: boolean;
  secret: boolean;
  desc: string | null;
  /** 存储里有值(不代表未过期——过期读取视同缺失)。 */
  set: boolean;
  /** secret=全打码(不给尾4/长度);未设置=null。 */
  hint: string | null;
  updated_ts: string | null;
  expires_ts: string | null;
  expired: boolean;
  /** 距过期毫秒数(未设过期/已过期=null)。 */
  remaining_ms: number | null;
}

/** secret 键残影:全打码,尾4/长度一律不给(残影语义只留「有值」)。 */
export const SECRET_ENV_HINT = "••••(secret)";

/** `env.expiring` 提前量:到期前 24h 发一次提醒(与 #77 凭据轮换同哲学:时效到就该换)。 */
export const ENV_EXPIRING_LEAD_MS = 24 * 3_600_000;

/** 变量名是否 magpie 客户端自带(与 modelgw 的 /v1/magpie/env 同一词表;cospi 不给值,magpie 进程自取)。 */
export function isMagpieEnvName(name: string): boolean {
  return MAGPIE_ENV_NAMES.includes(name);
}

/**
 * 过期判定(过期即失效,读取视同缺失):null/undefined=不过期;
 * 无法解析的时刻按已过期算(fail-closed:绝不带可疑凭据干活)。
 */
export function envExpired(expires: string | null | undefined): boolean {
  if (!expires) return false;
  const at = Date.parse(expires);
  return Number.isNaN(at) ? true : at <= Date.now();
}

/** 存储行算不算「有供给」(未过期 = 视同缺失)。 */
function envRowSupplied(row: EnvRowLike): boolean {
  return row.expired !== true && !envExpired(row.expires_ts);
}

/** 键名解析:`<插件名>:<NAME>` ⇒ { plugin, name };裸 `NAME` ⇒ { plugin: null, name };非键名形 ⇒ null。 */
export function parseEnvKeyName(key: string): { plugin: string | null; name: string } | null {
  const colon = key.indexOf(":");
  if (colon < 0) return ENV_NAME_RE.test(key) && !DIGEST_RE.test(key) ? { plugin: null, name: key } : null;
  const plugin = key.slice(0, colon);
  const bare = key.slice(colon + 1);
  if (!ENV_SPACE_RE.test(plugin) || !ENV_NAME_RE.test(bare)) return null;
  return { plugin, name: bare };
}

/** 键名里的命名空间段(`NAME` ⇒ null;`<插件名>:<NAME>` ⇒ 插件名;非键名形 ⇒ null)。 */
export function envSpaceOf(key: string): string | null {
  return parseEnvKeyName(key)?.plugin ?? null;
}

/** 私有键收口:`<插件名>:<NAME>`;`space` 为空 ⇒ 原样(全局键)。 */
export function envKeyFor(space: string, name: string): string {
  return space === "" ? name : `${space}:${name}`;
}

/**
 * 引用写法 ⇒ 它点名的**完整键名**(引用合法性由 resolver 统一面判 ⇒ 解析与「能不能给值」必须成对用):
 * `env:NAME` / `env:<插件名>:NAME` ⇒ 去掉 `env:` 后的键名;`cospienv://<provider>[/<path>]` ⇒ null(provider 服务自己的鉴权面);
 * 不带前缀的整串 ⇒ 只有合键名形才算点了名(`https://x/v1`、`Bearer x:y`、40 位摘要 ⇒ null ⇒ 不是 env 需求 ⇒ 不进脱敏名单)。
 */
export function envRefName(ref: string): { name: string; named: boolean } | null {
  if (ref.startsWith(COSPI_ENV_PREFIX)) {
    const segs = ref.slice(COSPI_ENV_PREFIX.length).split("/");
    if (segs.length === 1) return { name: segs[0]!, named: false }; // `cospienv://magpie` ⇒ 点的是 provider,不是变量
    return { name: segs[segs.length - 1]!, named: ENV_NAME_RE.test(segs[segs.length - 1]!) && segs[segs.length - 1]!.includes("_") };
  }
  if (ref.startsWith(ENV_REF_PREFIX)) {
    const body = ref.slice(ENV_REF_PREFIX.length).trim();
    if (body.includes("/")) return { name: "", named: false }; // `env:https://…` ⇒ transport 端点,不是变量
    const split = body.indexOf(":");
    if (split > 0) {
      const owner = body.slice(0, split);
      return ENV_SPACE_RE.test(owner) && ENV_NAME_RE.test(body.slice(split + 1)) ? { name: body, named: true } : { name: "", named: false };
    }
    return ENV_NAME_RE.test(body) && (body.includes("_") || body === body.toUpperCase()) ? { name: body, named: true } : null;
  }
  if (ref.includes("://") || ref.includes("/")) return { name: "", named: false }; // 普通 URL / 路径 ⇒ 不是 env 引用
  const at = ref.lastIndexOf("@");
  if (at > 0) {
    const head = ref.slice(0, at);
    const tail = ref.slice(at + 1);
    if (!ENV_NAME_RE.test(head) || DIGEST_RE.test(head)) return null;
    return tail.includes("/") || tail.includes(":") || PROVIDER_RE.test(tail) || ENV_SPACE_RE.test(tail) ? { name: head, named: false } : { name: head, named: true };
  }
  return ENV_NAME_RE.test(ref) && !DIGEST_RE.test(ref) && (ref.includes("_") || ref === ref.toUpperCase()) ? { name: ref, named: true } : null;
}

/** 这条串是不是「点名了一个 cospi 托管的变量」(引用写法或键名形)。 */
export function isEnvRef(ref: string): boolean {
  return envRefName(ref) !== null;
}

/**
 * 一条引用/需求 ⇒ 该命名空间**能查的键**(空数组 = 这条串压根没点名变量,或点了名但这个命名空间查不到)。
 * `space` = 引用者的命名空间(插件名;`""` = 无命名空间面 ⇒ 只有全局键)。
 * - 无前缀(`NAME`)⇒ 自己 scope 的 `<space>:NAME` + 全局 `NAME`(前者在前:同名键先落自己 scope,不会被别人的同名键串味);
 * - 带自己前缀(`<space>:NAME`)⇒ 只有它自己(与裸 `NAME` 同一个键,只是写法不同);
 * - 带别人前缀(`<别人>:NAME`)⇒ 空数组:不给任何插件读第二个插件 scope 里的凭据(fail-closed);
 * - magpie 自带变量 ⇒ 空数组:cospi 侧压根没有这把键(magpie 进程自己从注入的环境变量里取)。
 * `rows` 给 ⇒ 只回存储里真存在且未过期的那几把(= 此刻真拿得到的);不给 ⇒ 只按写法解析(清单/文案展示用)。
 */
export function envKeysFor(space: string, ref: string, rows?: readonly EnvRowLike[]): EnvScopeKey[] {
  const parts = envRefName(ref);
  if (parts === null) return []; // 整串不是键名形(URL / 端点 / 随机文本)⇒ 压根不是 env 需求 ⇒ 也不给静默透传
  if (!parts.named) return []; // 点的是 provider 端点或它自己的鉴权面 ⇒ cospi 侧压根给不出值
  const keys = envKeysOfName(space, parts.name);
  return rows === undefined ? keys : keys.filter((k) => rows.some((r) => r.key === k.key && envRowSupplied(r)));
}

/** 按完整键名取该命名空间能查的键(不做存储存在性判断);别人的命名空间 ⇒ 空数组。 */
function envKeysOfName(space: string, key: string): EnvScopeKey[] {
  const parsed = parseEnvKeyName(key);
  if (parsed === null) return [];
  if (parsed.plugin === null) return space === "" ? [{ name: parsed.name, scope: "shared", key: key }] : [{ name: parsed.name, scope: "private", key: `${space}:${parsed.name}` }, { name: parsed.name, scope: "shared", key: key }];
  return parsed.plugin === space ? [{ name: parsed.name, scope: "private", key: key }] : [];
}

/**
 * 需求/引用清单 ⇒ 该命名空间可查的键(同键去重):插件 manifest env 节 / 场景 env 清单 / 技能声明 → 面板与 CLI 的清单聚合都走这条。
 */
export function envDeclsOf(space: string, needs: readonly (EnvNeed | string)[], rows?: readonly EnvRowLike[]): EnvScopeKey[] {
  const seen = new Set<string>();
  const out: EnvScopeKey[] = [];
  for (const one of needs) {
    for (const k of envKeysFor(space, typeof one === "string" ? one : one.name, rows)) {
      if (seen.has(k.key)) continue;
      seen.add(k.key);
      out.push(k);
    }
  }
  return out;
}

/**
 * 一条引用/需求在该空间**真拿到的值**(缺省 scope ⇒ 自己 scope 优先,再落全局;`decls` 给 ⇒ 只认这些声明点名的键)。
 * 读不到 ⇒ undefined:没声明过、写在他插件命名空间里、或 provider 端点面,都一样不给(fail-closed)。
 */
export function envGet(space: string, ref: string, rows: readonly EnvRowLike[], decls?: readonly (EnvNeed | string)[]): string | undefined {
  const parts = envRefName(ref);
  if (parts === null || !parts.named) return undefined;
  for (const k of envDeclsOf(space, decls ?? [ref], rows)) {
    if (k.name !== parts.name) continue;
    const row = rows.find((r) => r.key === k.key);
    if (row !== undefined && envRowSupplied(row)) return row.value;
  }
  return undefined;
}

/** 一条引用/键名对应的存储键(报错文案与清单显示用;非引用形态 ⇒ 空数组)。 */
export function envDeclKeys(space: string, ref: string): string[] {
  return envKeysFor(space, ref).map((k) => k.key);
}

/** 一条引用对应的存储键(报错文案用:告诉用户去哪儿设值;非引用形态 ⇒ 空串)。 */
export function envDeclKey(space: string, ref: string): string {
  return envDeclKeys(space, ref)[0] ?? "";
}

/** env 声明合规检查(声明即文档:desc 必填 + 键名可解析):返回可行动问题清单,空=合规。 */
export function envDeclIssues(decls: PluginEnvDecl[] | undefined, space = ""): string[] {
  const issues: string[] = [];
  for (const d of decls ?? []) {
    const label = typeof d?.name === "string" && d.name ? d.name : "(无名)";
    if ((envKeysFor(space, d?.name ?? "") ?? []).length === 0) issues.push(`env 声明 "${label}" 键名不在可读面(须 NAME 或 <自己命名空间>:NAME;写别人命名空间里的键没人读得到)`);
    if (typeof d?.desc !== "string" || !d.desc.trim()) issues.push(`env 声明 "${label}" 缺 desc(声明即文档,必填)`);
    if (d?.scope !== undefined && d.scope !== "private" && d.scope !== "shared" && d.scope !== "stream") issues.push(`env 声明 "${label}" scope 只认 private|shared|stream`);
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
 * 排序:某命名空间 scope 里的键 → 全局键;组内必填缺项在前(可行动者先看到)。secret 行 hint 全打码。
 */
export function envEntries(rows: EnvRowLike[], sources: EnvDeclSource[]): EnvEntryView[] {
  const out: EnvEntryView[] = [];
  const byKey = new Map<string, EnvRowLike>(rows.map((r) => [r.key, r]));
  const declaredKeys = new Set<string>();
  const now = Date.now();
  const view = (row: EnvRowLike | undefined, base: Omit<EnvEntryView, "set" | "hint" | "updated_ts" | "expires_ts" | "expired" | "remaining_ms">): EnvEntryView => {
    const expires = row?.expires_ts ?? null;
    const expired = row ? !envRowSupplied(row) : false;
    const remaining = expires !== null && !expired ? Date.parse(expires) - now : null;
    return {
      ...base,
      set: row !== undefined,
      hint: row ? (base.secret ? SECRET_ENV_HINT : row.hint ?? null) : null,
      updated_ts: row?.updated_ts ?? null,
      expires_ts: expires,
      expired,
      remaining_ms: remaining,
    };
  };
  for (const src of sources) {
    if (src.enabled === false) continue;
    for (const d of src.env ?? []) {
      const keys = envDeclsOf(src.plugin, [d]);
      if (keys.length === 0) continue; // 读不到的声明(他插件命名空间 / 非键名形)由 gate/inspect 点名,不进清单
      for (const { scope, key } of keys) {
        if (declaredKeys.has(key)) continue;
        declaredKeys.add(key); // 声明过的键不再当游离键列第二遍
        out.push(view(byKey.get(key), {
          key,
          name: parseEnvKeyName(key)?.name ?? key,
          plugin: scope === "private" ? src.plugin : null,
          scope,
          declared: true,
          required: d.required === true,
          secret: d.secret === true,
          desc: typeof d.desc === "string" && d.desc.trim() ? d.desc : null,
        }));
      }
    }
  }
  for (const r of rows) {
    if (declaredKeys.has(r.key)) continue;
    const parsed = parseEnvKeyName(r.key);
    out.push(view(r, {
      key: r.key,
      name: parsed?.name ?? r.key,
      plugin: parsed?.plugin ?? null,
      scope: parsed === null || parsed.plugin === null ? "legacy" : "private",
      declared: false,
      required: false,
      secret: false,
      desc: null,
    }));
  }
  const rank = (e: EnvEntryView): number => (e.scope === "private" ? 0 : 1);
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
