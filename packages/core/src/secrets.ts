/**
 * 密钥不落盘(§49):配置里的 `"env:VAR"` 字符串在加载时解析为 `process.env[VAR]`——
 * gw.json 的 key、plugins.json 的 token/secret、oauth.json 的 secret 都走这一约定。
 * fail-closed:变量缺失=加载即拒(空密钥是静默故障,响亮失败才是对的)。
 * 解析深度=全结构递归(对象/数组);非 env: 前缀的字符串原样通过。
 */

const ENV_PREFIX = "env:";

export function resolveSecrets<T>(value: T): T {
  if (typeof value === "string") {
    if (!value.startsWith(ENV_PREFIX)) return value;
    const name = value.slice(ENV_PREFIX.length).trim();
    const got = name ? process.env[name] : undefined;
    if (got === undefined || got === "") throw new Error(`环境变量未设置: ${name}(配置引用 env:${name})`);
    return got as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => resolveSecrets(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = resolveSecrets(v);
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
        if (fields.includes(k) && typeof val === "string" && val.length > 0 && !val.startsWith(ENV_PREFIX) && val !== "any-string") return true;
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
];

/** 文本里是否含明文凭据特征(提交审计/进化流/归档导出的内容闸门)。 */
export function findSecretText(text: string): string[] {
  const hits = new Set<string>();
  for (const p of SECRET_TEXT_RES) {
    if (new RegExp(p.re.source, p.re.flags.replace("g", "")).test(text)) hits.add(p.name);
  }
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
  const known = new Set<string>();
  for (const v of values ?? []) {
    if (typeof v === "string" && v.length >= 6) for (const f of secretForms(v)) known.add(f);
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
