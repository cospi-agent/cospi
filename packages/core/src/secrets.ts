/**
 * 密钥不落盘(§49):配置里的引用串在加载时解析成实值——`"env:VAR"` / `"cospienv://VAR"`(同一变量面,
 * 后者=resolver 统一面的内置特例)解析为 `process.env[VAR]`;`"sha256:<64hex>"`/裸 40 位 hex 等**引用形态**
 * 不注入值(摘要不是密钥,但也不许当明文喂给上游)。
 * fail-closed:变量缺失或 provider 未登记=加载即拒(空密钥是静默故障,响亮失败才是对的;#148/#169 教训)。
 * 解析深度=全结构递归(对象/数组);其余字符串原样通过。
 */

import { defaultResolvers, isResolverRef, resolverRefPath, type ResolverRegistry } from "./resolver.ts";

const ENV_PREFIX = "env:";

/** 是否引用形态(要给 resolver 解析的串);普通文本/普通 URL 不算。 */
export function isSecretRef(value: string, registry: ResolverRegistry = defaultResolvers()): boolean {
  if (value.startsWith(ENV_PREFIX) || value.startsWith("cospienv://")) return true;
  return isResolverRef(value, registry);
}

/** 引用里的路径/键段(供比较与脱敏);非引用 = null。 */
export function resolverRefPathOf(value: string, registry: ResolverRegistry = defaultResolvers()): string | null {
  return resolverRefPath(value, registry);
}

export function resolveSecrets<T>(value: T, registry: ResolverRegistry = defaultResolvers()): T {
  if (typeof value === "string") {
    if (!isSecretRef(value, registry)) return value;
    const got = registry.resolve(value, { env: process.env });
    if (!got.ok) throw new Error(`配置引用解析失败 ⇒ 拒(fail-closed):${got.reason}`);
    if (got.spec.kind !== "secret") return value; // 摘要/传输引用:引用面认得,但不往配置里注值
    const name = got.spec.key;
    const raw = process.env[name];
    if (raw === undefined || raw === "") throw new Error(`环境变量未设置: ${name}(配置引用 ${value})`);
    return raw as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => resolveSecrets(v, registry)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = resolveSecrets(v, registry);
    return out as unknown as T;
  }
  return value;
}

/** 明文探测(doctor 用):配置文本里是否存在不走 env: 的疑似密钥字段。 */
export function hasInlineSecrets(cfg: unknown, fields = ["key", "token", "secret", "apiKey", "app_secret", "webhook_secret"]): boolean {
  const walk = (v: unknown): boolean => {
    if (typeof v === "string") return false;
    if (Array.isArray(v)) return v.some(walk);
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        // 引用形态(可换、不落盘)不算明文;认不出的 scheme 也不算 ⇒ 由 resolveSecrets 那一侧 fail-closed
        if (fields.includes(k) && typeof val === "string" && val.length > 0 && !isSecretRef(val) && val !== "any-string") return true;
        if (walk(val)) return true;
      }
    }
    return false;
  };
  return walk(cfg);
}

/**
 * 敏感文件判定唯一真源(issue#42):文件名形态,不给内容/内容扫描另立一份清单。
 * 面板预览下载(/tail、/download)、备份打包、提交审计、进化流补丁都要复用这一份——
 * 各处手写副本必然漏项(.env 系列与 .npmrc 这类就是这么漏掉的)。
 */

/** 模板类文件名:文件名本身放行(常态不含真凭据),但内容仍要过 findSecretText。 */
export const TEMPLATE_CONFIG_NAMES: readonly string[] = [".env.example", ".env.sample", ".env.template"];

const SENSITIVE_NAME_RES: RegExp[] = [
  /^\.env(\..+)?$/, // .env / .env.local / .env.production…(模板三件按名放行,见 TEMPLATE_CONFIG_NAMES)
  /^\.npmrc$/,
  /^\.netrc$/,
  /^\.pypirc$/,
  /\.secret$/, // 含 daemon.secret
  /^principals\.json$/,
  /^oauth\.json$/,
  /^credentials\.json$/,
  /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/,
  /^cospi\.db(\-.+)?$/, // 原始库文件与其 -wal/-shm/-journal 伴生件
];

/** 文件名是否属敏感面(模板类 .env 变体除外——它们按名放行,由内容扫描兜底)。 */
export function isSensitiveFileName(name: string): boolean {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  if (TEMPLATE_CONFIG_NAMES.includes(base)) return false;
  return SENSITIVE_NAME_RES.some((re) => re.test(base));
}

/** 逻辑/相对/绝对路径统一入口:取末段文件名判定,斜杠两种写法都吃。 */
export function isSensitivePath(rel: string): boolean {
  return isSensitiveFileName(rel.replace(/\\/g, "/").split("/").pop() ?? rel);
}

/** 模板类文件名(.env.example 等):文件名豁免,内容仍要过 findSecretText——豁免只到名字为止。 */
export function isTemplateConfigPath(rel: string): boolean {
  const base = rel.replace(/\\/g, "/").split("/").pop() ?? rel;
  return TEMPLATE_CONFIG_NAMES.includes(base);
}

/** 明文凭据特征(值形态):命中只回规则名,绝不回显原值。 */
const SECRET_TEXT_RES: { name: string; re: RegExp }[] = [
  { name: "api-key", re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: "chat-bot-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/gi },
  { name: "quoted-secret", re: /[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY)[A-Z0-9_]*[ \t]*[:=][ \t]*["'][^"'\s]{6,}["']/g },
  // 带口令的连接串(postgres://user:pass@host、mysql://…):整串就是凭据,不要求口令本身像密钥。
  { name: "conn-string", re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql|sqlserver):\/\/[^\s/'"]*:[^\s/'"]+@[^\s"']+/gi },
  // 键名带凭据词 + 值带引号(≥8 位):"token: value" 与 password = computeHash(x) 这类散文/代码形状
  // 不算凭据——宁可少拦,也不要让文档和代码片段把审计与备份闸门永久弄红。
  { name: "secret-name", re: /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[:=]\s*["'][^"'\s]{8,}["']/g },
  // .env 形状(行首大写变量名 = 裸值):.env / .env.example / 配置样例里的真实赋值。
  { name: "env-assign", re: /^[ \t]*[A-Z0-9_]*_(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*[ \t]*=[ \t]*\S/gm },
];

/** 文本里是否含明文凭据特征(提交审计/进化流/归档导出的内容闸门)。 */
export function findSecretText(text: string): string[] {
  const hits = new Set<string>();
  for (const p of SECRET_TEXT_RES) {
    if (new RegExp(p.re.source, p.re.flags.replace("g", "")).test(text)) hits.add(p.name);
  }
  return [...hits];
}

/**
 * 出口内容闸门的总判定(issue#46):特征规则 + 已知名单两层一起问,只回命中的类别名。
 * 给「宁可整段抑制」的调用方用——它们不要改写后的文本(改写在途 = 补丁对不上原文),
 * 只要一个诚实的「这段还能不能原样出去」。名单命中记作 known-value:类别名不是凭据,原值不回显。
 */
export function findSecretLeaks(text: string, vault?: SecretVault): string[] {
  const hits = new Set<string>(findSecretText(text));
  if (vault?.known(text)) hits.add("known-value");
  return [...hits];
}

/** 特征规则命中后的替换值:不含原值,也不含可猜长度(末四位/长度一律不给)。 */
const REDACTED = (rule: string): string => `[REDACTED:${rule}]`;

/** 凭据值的编码派生形式:原文 + JSON 转义 + URL 编码 + 标准/URL-safe base64。 */
function secretForms(value: string): string[] {
  const buf = Buffer.from(value, "utf8");
  const b64 = buf.toString("base64");
  const b64url = b64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const forms = new Set<string>([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]);
  if (value.length >= 8) {
    if (b64.length > 8) forms.add(b64);
    if (b64url.length > 8) forms.add(b64url);
  }
  return [...forms].filter((f) => f.length >= 6);
}

export interface RedactResult {
  text: string;
  /** 命中规则名 → 次数(审计只记规则与次数,不记原值)。 */
  hits: Record<string, number>;
}

/**
 * 出口脱敏唯一真源(§49 / issue#41):任何要离开可信内存的文本(上行请求体、工具回包、
 * 归档与备份内容)先过这里。两层:
 *  ① values 里的已知凭据值连同 URL 编码/JSON 转义/base64 派生形式一并替换——跨块与换编码都拦得住;
 *  ② SECRET_TEXT_RES 特征兜底,拦住清单外的新凭据。
 * 只替换不截断:改写不了的整段由调用方按 hits 自行决定抑制与否。绝不抛错,永不回显原值。
 */
export function redactSecrets(text: string, values?: Iterable<string>): RedactResult {
  const hits: Record<string, number> = {};
  let out = text;
  // 调用方可以直接给已编码好的片段(SecretVault 缓存过),也可以是原值——这里一律再展开一次,
  // 子串命中才能被连根拔掉。
  const known = new Set<string>();
  for (const v of values ?? []) {
    if (typeof v !== "string" || v.length < 6) continue;
    for (const f of secretForms(v)) known.add(f);
  }
  // 长的先替:短片段往往是长值的子串,后替会把残留拼回去。
  for (const form of [...known].sort((a, b) => b.length - a.length)) {
    if (!out.includes(form)) continue;
    const re = new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    const n = (out.match(re) ?? []).length;
    if (n > 0) hits["known-value"] = (hits["known-value"] ?? 0) + n;
    out = out.replace(re, REDACTED("known-value"));
  }
  for (const p of SECRET_TEXT_RES) {
    const re = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : p.re.flags + "g");
    const n = (out.match(re) ?? []).length;
    if (n > 0) hits[p.name] = (hits[p.name] ?? 0) + n;
    out = out.replace(re, REDACTED(p.name));
  }
  return { text: out, hits };
}

/**
 * 已知凭据集合(issue#41):只驻留内存,不给任何出口读回原值。
 * 两个来源:① env_kv 键值(含轮换前的旧值——活跃会话窗口里它们仍然解得开);
 * ② 任务自己那份 .env/.env.*(纯文本解析,不执行 shell、不扫家目录)。
 * 名单只用于把 ② 这类低熵短口令从输出里拔掉:工具照常能读 .env(靠引用与白名单供给),
 * 回显与落盘面见不到明文。
 */
export class SecretVault {
  private readonly forms = new Set<string>();

  /** 清空名单(重算用:轮换后旧值也要重新展开,免得漏掉新值)。 */
  clear(): void {
    this.forms.clear();
  }

  /**
   * 已知值的编码派生形式(私有名单,不给任何出口读回原值)。
   * 只用于「订阅/审计里把明文再扫一遍」这类只问有无的场合。
   */
  formsOf(value: string): string[] {
    return secretForms(value);
  }

  /** 名单规模上限:超过就不再收录(每多一个片段,出口脱敏就多扫一遍全文)。 */
  get full(): boolean {
    return this.forms.size >= 512;
  }

  /** 登记一个已知凭据值(含其编码派生形式);短于 6 位不参与——必然误伤。 */
  add(value: string | null | undefined): this {
    if (this.full) return this;
    if (typeof value === "string" && value.length >= 6) for (const f of secretForms(value)) this.forms.add(f);
    return this;
  }

  /** 从 .env 风格文本收键值(行级解析,不猜 shell 语法)。 */
  addEnvText(text: string): this {
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+?)\s*$/);
      if (m) this.add(m[1].replace(/^["']|["']$/g, ""));
    }
    return this;
  }

  get size(): number {
    return this.forms.size;
  }

  /** 出口脱敏:先拨已知值(含派生形式),再用特征规则兜底。 */
  redact(text: string): RedactResult {
    return redactSecrets(text, this.forms);
  }

  /** 只问「有没有命中」,不改写:给「宁可整段抑制」的调用方当开关用。 */
  leaks(text: string): boolean {
    const r = this.redact(text);
    return Object.keys(r.hits).length > 0;
  }

  /**
   * 只问「这段里有没有已知的真实凭据」(含其编码派生形式),不看形态猜测。
   * 硬拦口用这个:按形态拦会把「代码里引用了 token 字样」一并拒掉——那是把工具废掉,
   * 不是安全。已知值漏出去才是真泄漏。
   */
  known(text: string): boolean {
    if (this.forms.size === 0) return false;
    for (const f of this.forms) if (text.includes(f)) return true;
    return false;
  }
}

/**
 * 递归扫一段结构化载荷(数组/对象/嵌套字符串),问「有没有夹带凭据」。
 * 上行请求体走这里:结构里的密钥和散在文本里的密钥一样要拦。
 */
export function payloadLeaks(vault: SecretVault, value: unknown): boolean {
  if (typeof value === "string") return vault.known(value);
  if (Array.isArray(value)) return value.some((v) => payloadLeaks(vault, v));
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some((v) => payloadLeaks(vault, v));
  return false;
}
