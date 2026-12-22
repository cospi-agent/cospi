/**
 * 引用形态（ref）统一面（issue#186）：只回答「这个串**是不是**引用、是什么形态、从哪一层取」；
 * 「**谁能用**」仍归 `grants.ts` 的 `ResourceResolver`（授权闸）。两职分家，不许再叠回一处 ——
 * #158 的根因就是同一个串被身份与路由双用（改 transport 写法会静默改资源 id 与 grants 键）。
 *
 * 引用 = `身份段 + 路由段`。认得的四类形态（其余一律**不是**引用，行为与改动前一致）：
 *  1. `env:NAME` / `cospienv://NAME` —— 同一变量面的两种写法（后者 = 统一面里的内置特例，语义等价）；
 *  2. `sha256:<64hex>` —— 内容摘要命名空间（#185 的「整体可核验」单位）；
 *  3. `<40hex>` 裸写 —— 命名空间不明 ⇒ 不注入值，且 `resolve()` 点名要写哪种命名空间（#186 验收 2）；
 *  4. `KEY@provider[/路径]` —— 带凭据的跨机引用（provider 段 = 插件 provider 名或 `host[:port]`，**剥掉端口**才是键）。
 *
 * 单一真源：注入扫面（`resolverDecls`）、执行期反查（`resolverRefPath`）、权限键派生（`resolverKeysFromConfig`）
 * 与 mcp 代理面的明文闸**共用 `refParts` 一个判据** ⇒ 一侧改形状，另一侧一定跟着变（#152 单表单源 / #158 双用同一病灶）。
 */

/** 语义层：账本/审计面（恒等摘要、写放大敏感）vs 流式/工作区面（transient）。 */
export type RefLayer = "ledger" | "stream";
/** 引用种类：内容摘要 / 密钥 / 跨机端点 / provider 路由。 */
export type RefKind = "content" | "secret" | "endpoint" | "provider";

/** 一条引用拆出来的四件（身份段、路由段、语义层、种类）。 */
export interface RefParts {
  /** 身份段（值的键：变量名 / 摘要 / 凭据 id）。 */
  key: string;
  /** 路由段（写进引用串的 transport 面；已剥端口 ⇒ 同一资源换写法不改 grants 键）。 */
  handle: string;
  layer: RefLayer;
  kind: RefKind;
}

/** 解析结果：认不出 = `ok:false` + 原因（调用侧据此拒并落审计，不静默透传）。 */
export type ResolveOutcome = { ok: true; spec: RefParts } | { ok: false; ref: string; reason: string };

/** 引用形态登记表的一行（与 MCP 工具登记表同口径：未登记 = 拒）。 */
export interface ResolverEntry {
  /** 登记名：`sha256:` / `cospienv://` 这类标记，或插件 provider 名（默认 = 插件名）。 */
  name: string;
  kind: RefKind;
  layer: RefLayer;
}

const DIGEST40 = /^[0-9a-f]{40}$/;
const DIGEST64 = /^[0-9a-f]{64}$/;
/** 身份段候选（`KEY@provider` 的左半边）：字符安全、不含路径与端口冒号。 */
const SECRET_ID = /^[A-Za-z0-9._~-]+$/;

/** 引用形态登记表（**唯一真源**）。 */
export class ResolverRegistry {
  private readonly names = new Set<string>();
  private readonly kinds = new Map<string, RefKind>();
  private readonly layers = new Map<string, RefLayer>();

  constructor(entries: readonly ResolverEntry[] = []) {
    for (const e of entries) this.register(e);
  }

  /** 登记一个引用形态；重复登记 = 拒（防第二份清单，§13 落点审计法）。 */
  register(entry: ResolverEntry): this {
    const name = entry.name.trim();
    if (!name) throw new Error("resolver 登记拒:登记名不能为空");
    const base = name.replace(/:\/\//, "").replace(/:\d{2,5}$/, "");
    if (base !== name && this.has(base)) {
      throw new Error(`resolver 登记拒:${name} 与已登记形态同 host ⇒ 同 host 只允许一个 provider(不允许多个 provider 抢同一 host)`);
    }
    if (this.has(name)) throw new Error(`resolver 登记拒:${name} 已登记 ⇒ 拒(要换实现请先注销)`);
    this.names.add(name.toLowerCase());
    this.kinds.set(name.toLowerCase(), entry.kind);
    this.layers.set(name.toLowerCase(), entry.layer);
    return this;
  }

  /** 登记表里有没有这一形态/端点（键与带端口的写法同形）。 */
  has(handle: string): boolean {
    const h = handle.toLowerCase();
    return this.names.has(h) || this.names.has(h.replace(/:\d{2,5}$/, ""));
  }

  /**
   * 引用 ⇒ 身份段 + 路由段；**不是**引用 = null（四处共用的唯一判据）。
   * 2 段点分名（`gists.example.com` = 3 段点分 ⇒ 同理）与单段裸名不算 provider 路由 ⇒ 交回普通 transport 面。
   */
  refParts(ref: string): RefParts | null {
    if (ref.startsWith("env:") && ref.length > 4 && !ref.slice(4).includes("/") && SECRET_ID.test(ref.slice(4).trim())) {
      return { key: ref.slice(4).trim(), handle: "env:", layer: "ledger", kind: "secret" };
    }
    if (ref.startsWith("cospienv://")) {
      const rest = ref.slice("cospienv://".length);
      const name = rest.split("/")[0];
      if (name === "") return null;
      const path = rest.slice(name.length);
      return { key: name, handle: `cospienv://${name}${path}`, layer: "ledger", kind: "secret" };
    }
    if (ref.startsWith("sha256:")) return DIGEST64.test(ref.slice(7)) ? { key: ref.slice(7), handle: "sha256:", layer: "ledger", kind: "content" } : null;
    if (DIGEST40.test(ref) || DIGEST64.test(ref)) return { key: ref, handle: DIGEST40.test(ref) ? "gitsha1:" : "sha256:", layer: "ledger", kind: "content" };
    const at = ref.lastIndexOf("@");
    if (at <= 0) return null;
    const key = ref.slice(0, at);
    if (!SECRET_ID.test(key) || DIGEST40.test(key) || DIGEST64.test(key) || !/[A-Za-z]/.test(key)) return null; // 纯 hex/纯符号 ⇒ 不是「凭据 + 端点」形
    const tail = ref.slice(at + 1);
    if (tail === "" || tail.startsWith("http://") || tail.startsWith("https://") || tail.startsWith("mcp:")) return null; // 普通 transport / 资源 id 形
    const head = tail.split("/")[0];
    if (!tail.includes(":") && !tail.includes("/")) return null; // 无端口无路径 = 资源名/host 写法 ⇒ 普通 transport 形态(行为不变)
    const host = head.replace(/:\d{2,5}$/, ""); // 端口随 transport 漂 ⇒ 不算身份(同一资源换写法不改 grants 键)
    if (tail.includes(":") || tail.includes("/")) return { key, handle: host, layer: "stream", kind: "endpoint" }; // 带端口/路径 = 非内置 transport 写法 ⇒ 引用(未登记 ⇒ 拒并点名)
    if (this.has(head) || this.has(host)) return { key, handle: host, layer: "stream", kind: "provider" }; // 登记过的 provider ⇒ 引用(要解析,不能当明文)
    return null; // 其余(2/3 段点分名、单段裸名、未登记 host) = 普通 transport 形态 ⇒ 行为不变
  }

  /** 解析引用；**认不出 = 拒**（`ok:false` + 原因），不给静默透传留口子。 */
  resolve(ref: string, opts: { env?: Record<string, string | undefined> } = {}): ResolveOutcome {
    const parts = this.refParts(ref);
    if (parts === null) return { ok: false, ref, reason: `引用形态认不出:${ref}(未登记 = 拒;新 provider 须先登记入表 + 同步链测试)` };
    if (parts.kind === "content") {
      if (DIGEST40.test(parts.key)) return { ok: false, ref, reason: `digest 命名空间不明:${ref}(40 位 = Git blob id;内容摘要要写 sha256:<64hex>,Git 侧写 gitsha1:<40hex>)` };
      return { ok: true, spec: parts };
    }
    if (parts.kind === "secret") {
      const got = opts.env?.[parts.key];
      if (got === undefined || got === "") return { ok: false, ref, reason: `环境变量未设置: ${parts.key}(配置引用 ${ref})` };
      return { ok: true, spec: parts };
    }
    if (!this.has(parts.handle)) return { ok: false, ref, reason: `provider 未登记:${parts.handle}(引用 ${ref} ⇒ 拒;不给静默透传)` };
    return { ok: true, spec: parts };
  }

  /** 配置/清单文本里的引用（`;`/`,`/空格/换行分隔多段）⇒ 注入扫面 + 脱敏 + 审计用。 */
  declsIn(cfg: unknown): string[] {
    const out = new Set<string>();
    const walk = (v: unknown): void => {
      if (typeof v === "string") {
        for (const one of v.split(/[;,\s\r\n]+/)) {
          const trimmed = one.trim();
          if (trimmed.length > 0 && this.refParts(trimmed) !== null) out.add(trimmed);
        }
      } else if (Array.isArray(v)) {
        for (const one of v) walk(one);
      } else if (v && typeof v === "object") {
        for (const val of Object.values(v as Record<string, unknown>)) walk(val);
      }
    };
    walk(cfg);
    return [...out];
  }
}

/** 缺省登记表:内置标记 + 主仓已有的两个取数 provider（**不写真实端点** ⇒ 防 0 命中假锚点）。 */
export function defaultResolvers(): ResolverRegistry {
  return new ResolverRegistry([
    { name: "env:", kind: "secret", layer: "ledger" },
    { name: "cospienv://", kind: "secret", layer: "ledger" },
    { name: "sha256:", kind: "content", layer: "ledger" },
    { name: "gitsha1:", kind: "content", layer: "stream" },
  ]);
}

/** 插件自带 resolver 时的登记（默认前缀 = 插件名 ⇒ 一插件一行；`file:`/`git:` 是主仓目录面，不算 provider）。 */
export function pluginResolvers(plugin: string, handles: readonly string[] = []): ResolverEntry[] {
  const out: ResolverEntry[] = [{ name: plugin, kind: "provider", layer: "stream" }];
  for (const handle of handles) if (handle !== "file:" && handle !== "git:" && !out.some((one) => one.name === handle)) out.push({ name: handle, kind: "provider", layer: "stream" });
  return out;
}

/** 是否引用形态（注入扫面 / 执行反查 / 权限键 / 脱敏 四处共用的唯一判据）。 */
export function isResolverRef(ref: string, registry: ResolverRegistry = defaultResolvers()): boolean {
  return registry.refParts(ref) !== null;
}

/** 引用里的身份段（非引用 = null）；反查 grants 键、脱敏、审计都从这里取。 */
export function resolverRefPath(ref: string, registry: ResolverRegistry = defaultResolvers()): string | null {
  return registry.refParts(ref)?.key ?? null;
}

/** 配置里的引用清单（注入扫面与执行期反查**同源**）。 */
export function resolverDecls(cfg: unknown, registry: ResolverRegistry = defaultResolvers()): string[] {
  return registry.declsIn(cfg);
}

/** 声明了但解析不出 = 悬空引用（doctor / 审计面点名用；§13 落点审计法「谁调」答不出即点名）。 */
export function danglingResolverDecls(cfg: unknown, registry: ResolverRegistry = defaultResolvers()): string[] {
  return registry.declsIn(cfg).filter((one) => !registry.resolve(one).ok);
}

/** 权限键派生：引用 ⇒ `resolver:<路由段>`（端口已剥 ⇒ 同一资源换写法不改键 = #152/#158 验收依据）。 */
export function resolverKeysFromConfig(cfg: unknown, registry: ResolverRegistry = defaultResolvers()): string[] {
  return [...new Set(registry.declsIn(cfg).map((one) => `resolver:${registry.refParts(one)?.handle ?? "未登记"}`))];
}
