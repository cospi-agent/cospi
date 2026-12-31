// Starter Kit 系统(issue#50/#300):`cospi create --template <spec>` 在 scaffoldRepo 安全底座上叠加差异配置;
// `cospi template list|install|update|remove|source` 将企业/官方模板仓接成正式分发源(AssetFeed / MarketplaceSource)。
// 「统一底座 + 模板叠加」:create 始终先落标准目录树/.gitignore/.githooks 安全红线,再按模板契约叠加。
//
// 模板来源(--template <spec>,缺省 plain):
//  ① 内置短名 plain/personal/team(随 @cospi/cli 零网络开箱,builtin/templates/kits/<名>);
//  ② 已安装本地模板(bundles/templates/<名> + config/templates.lock.json,离线零网络);
//  ③ 任意 git 仓/子目录/本地目录(https://…git、git@…、github:owner/repo[/subdir][#ref]、./local-kit,
//     浅克隆并剥离 .git 后按白名单叠加);
//  ④ 模板分发源短名(state/sources.json 多源 + 默认源指针,COSPI_TEMPLATES_URL 可整段覆写缺省源)。
//
// 四道安全硬闸(fail-closed,全部在写盘前执行;任一不过=整体拒绝零写入):
//  ① 拒绝敏感文件(isSensitivePath:.env/…/cospi.db* 等;模板类名 .env.example 仅名字豁免);
//  ② 拒绝内联明文密钥(hasInlineSecrets + findSecretText;强制 env:VAR + .env.example 占位);
//  ③ 拒绝越权与路径穿越(禁 ..、禁符号链接、禁覆盖底座保护文件、只许叠加白名单面);
//  ④ 初始提交一致性:叠加先于 git 初始 commit 落盘,产物直接通过 cospi audit。
//
// 非目标(后置):交互式模板变量渲染({{org}}/{{repo}})、对已有仓库追加应用(cospi template apply)。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { findSecretText, hasInlineSecrets, isSensitivePath, isTemplateConfigPath, writeAtomic } from "@cospi/core";
import type { CapabilitySet } from "@cospi/core";
import {
  addFeedSource,
  detectCoreVersion,
  detectHostCapabilities,
  feedSourceUrl,
  hostGateReason,
  listFeedSources,
  manifestGateReason,
  probeFeedSources,
  removeFeedSource,
  setDefaultFeedSource,
  type AssetFeedProbeResult,
  type AssetFeedSource,
  type FeedSourcesConfig,
  type FetchLimits,
} from "@cospi/plugin";
import { isOfficialFeed } from "./assetfeed.ts";
import { TOP_LEVEL_WHITELIST } from "./manifest.ts";
import { builtinPluginNames, templateRoot } from "./scaffold.ts";

export const BUILTIN_TEMPLATES = ["plain", "personal", "team"] as const;

const OFFICIAL_TEMPLATES_URL = "https://raw.githubusercontent.com/cospi-agent/templates/main/templates.json";

/** 模板索引缺省源:`COSPI_TEMPLATES_URL` 覆写 = 整段缺省换掉(与 `COSPI_REPO` 语义分离,另起键)。
 *  原先它是 `resolveFromFeed` 里的一行内联 `??` 字面量 ⇒ "当前生效源"既查不到也拦不住回落。 */
export const DEFAULT_TEMPLATES_URL = (process.env.COSPI_TEMPLATES_URL ?? "").trim() || OFFICIAL_TEMPLATES_URL;

function envTemplatesOverride(): string {
  return (process.env.COSPI_TEMPLATES_URL ?? "").trim();
}

function templateFeedOpts(): { defaultUrl: string; envOverrideUrl: string } {
  return { defaultUrl: DEFAULT_TEMPLATES_URL, envOverrideUrl: envTemplatesOverride() };
}

/** 模板可写的顶层文件面(目录面走 contract.overlay ∩ 标准树白名单)。
 *  templates#2:含 starter 底座镜像面(soul.md/AGENTS.md)——镜像纪律=差异仅限 `cospi:workers` 适配块(模板仓 check.mjs 逐字 diff 断言)。 */
const ROOT_TEMPLATE_FILES = [".env.example", "oauth.json", "otlp.json", "principals.json", "soul.md", "AGENTS.md"] as const;

/** pi 扩展落位面(issue#50):模板可直接预置扩展源文件(pi-extensions.json 由生成面写,模板不许手写)。 */
const EXTRA_OVERLAY_DIRS = ["pi-extensions"];

/** 底座保护文件:模板碰=拒(整树 fail-closed)——半套仓库比拒绝更糟。 */
export const TEMPLATE_PROTECTED = ["cospi.json", ".gitignore", ".githooks/pre-commit", "package.json", "tsconfig.json"] as const;

const FLAT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** templates#2/env 声明纪律(marketplace#21 同款):desc 必填写人话;凭据类名必 secret: true(脱敏联动)。 */
const ENV_DESC_FILLER = /^(env|environment)[ _-]?(var|variable)s?$|^env$|^环境变量$/i;
const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AES_KEY|OAUTH|_AK$)/;

// ---------- 模板契约(template.json) ----------

export interface TemplatePiExtension {
  /** 扁平扩展名(落位 pi-extensions/<name>.ts / 推荐项同名)。 */
  name: string;
  /** 来源(npm:pkg / 市场名 / 仓内相对路径),推荐面与安装指引消费。 */
  source: string;
  /** worker=落 pi-extensions.json 随 Supervisor 注入 worker;interactive=仅本地 TUI,绝不注入无头 worker。 */
  mode: "worker" | "interactive";
  aliases?: string[];
  default?: boolean;
  note?: string;
}

/** issue#75 宿主能力声明(与 marketplace manifest 同名同词表;装载闸 hostGateReason 直读)。 */
export interface TemplateHostDecl {
  requires_host?: string[];
  min_core_version?: string;
  /** 清单格式版本(生成登记随声明透传;装载闸 manifestGateReason 判定)。 */
  manifest_version?: number;
  /** channel 派生字段(展示/过滤;⇔ requires_host 含 long-connection,不入词表)。 */
  transport?: "webhook" | "long-connection";
}

export interface TemplateMarketPlugin extends TemplateHostDecl {
  name: string;
  default?: boolean;
  note?: string;
  permissions?: string[];
  config?: unknown;
  requires?: string[];
}

/** issue#53 渠道声明:字符串=名(缺省 ["channel"]);对象带准确权限(webhook 型要 ["channel","http"],matrix/signal/imessage 仅 ["channel"])。 */
export type TemplateChannel = string | ({ name: string; permissions?: string[] } & TemplateHostDecl);

export interface TemplateEnvVar {
  name: string;
  required?: boolean;
  /** 必填写人话(marketplace#21 纪律,禁 "env var" 类废话/名字复读);`.env.example` 注释直出。 */
  desc: string;
  /** 凭据类必标 true(脱敏联动);名字特征命中(TOKEN/SECRET/KEY/PASSWORD/AK/OAUTH 等)由契约硬门强制。 */
  secret?: boolean;
}

export interface TemplateContract {
  version: 1;
  name: string;
  description?: string;
  /** issue#75 生成目标(local=本机 daemon,provides_host=运行时检测;cf-workers=非 Node 恒空,检测面是部署目标)。 */
  target?: "local" | "cf-workers";
  /** 随包内置插件(module 缺省 `@cospi/<名>`),create 启用进 plugins.json。 */
  plugins?: ({ name: string; module?: string; permissions: string[]; config?: unknown; requires?: string[] } & TemplateHostDecl)[];
  marketPlugins?: TemplateMarketPlugin[];
  channelChoices?: TemplateChannel[];
  piExtensions?: TemplatePiExtension[];
  /** issue#59:推荐/预置 skill(创建时 --skills 勾选;缺省不装——skill 安装要拉市场,create 保持离线可用)。 */
  skillChoices?: { name: string; default?: boolean; note?: string }[];
  /** 声明的配置模板文件名(必须真在叠加面里,防"声明了却没生成")。 */
  configTemplates?: string[];
  envVars?: TemplateEnvVar[];
  /** 允许叠加的顶层目录面(∩ 标准树白名单 + pi-extensions/);缺省=零目录叠加。 */
  overlay?: string[];
  /** #292 员工能力集合(§14.4 CapabilitySet);派发时单向只读投影到 ticket.caps + ProcessorDef.provides(DEC-01),不存第三份。 */
  capabilities?: CapabilitySet[];
}

export interface TemplateSource {
  kind: "builtin" | "installed" | "feed" | "git" | "local";
  root: string;
  label: string;
  /** git/feed 面的临时克隆清理(local/builtin/installed 无)。 */
  cleanup?: () => void;
}

export interface LoadedTemplate {
  contract: TemplateContract;
  /** rel(POSIX 分隔)→ 内容;全部已过 ①②③ 安全闸。 */
  files: Map<string, Buffer>;
}

export type TemplateSelection = string[] | "none";

export interface TemplateSelectOpts {
  /** --channels:精确勾选(契约 channelChoices 校验);缺省=无额外渠道。 */
  channels?: string[];
  /** issue#75 生成目标的能力面(缺省:cf-workers 契约=空;其余=本机 detectHostCapabilities())。 */
  providesHost?: readonly string[];
  /** --market-plugins:缺省=契约 default:true 勾选。 */
  marketPlugins?: TemplateSelection;
  /** --pi-ext:缺省=契约 default:true 勾选;none=一个不预置。 */
  piExt?: TemplateSelection;
  /** --skills(issue#59):缺省=契约 default:true 勾选;none=一个不装。 */
  skills?: TemplateSelection;
}

export interface TemplatePlan {
  contract: TemplateContract;
  /** rel → 内容(叠加文件 + 生成配置,已过安全闸;scaffold 先于初始 commit 写入)。 */
  writes: Map<string, Buffer>;
  channels: string[];
  /** 落 pi-extensions.json 的 worker 面(headless RPC worker 消费)。 */
  workerExt: TemplatePiExtension[];
  /** 记 package.json 推荐项的 interactive 面(TUI 渲染/快捷键,绝不注入 worker)。 */
  interactiveExt: TemplatePiExtension[];
  market: TemplateMarketPlugin[];
  envVars: TemplateEnvVar[];
  /** issue#59:选中安装的 skill 名(由 cmdCreate 走 skillstore 管线落盘+写 lock)。 */
  skills: string[];
  /** issue#75 生成期渠道过滤:宿主能力不满足而不生成的条目(跳过≠失败,原因对齐 hostGateReason;长连接=需外部桥接)。 */
  skipped: { name: string; reason: string }[];
}

// ---------- 交互式勾选(仅 TTY;非 TTY 全走参数,确定性落盘) ----------

/** 模板选择:回车=plain;也可给内置短名或自定义 spec。非 TTY 返回 undefined。 */
export async function askTemplate(): Promise<string | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const { promise, resolve } = Promise.withResolvers<string>();
  try {
    rl.question(`模板? (${BUILTIN_TEMPLATES.join("/")}/自定义 spec)[plain] `, resolve);
    const answer = await promise;
    return answer.trim() || undefined;
  } finally {
    rl.close();
  }
}

/**
 * issue#97 生成期分类翻页勾选(选项太多翻不动):按分类逐页问。
 * 每页:回车=本页契约缺省(default:true);none=本页不选;all=本页全选;否则逗号名精确选。结果=各页并集。
 * 非 TTY 返回 undefined(全走参数,确定性落盘)。
 */
export async function askGrouped(label: string, groups: { title: string; items: { name: string; default?: boolean }[] }[]): Promise<TemplateSelection | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  if (groups.length === 0) return [];
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const out: string[] = [];
    for (const [i, g] of groups.entries()) {
      const { promise, resolve } = Promise.withResolvers<string>();
      rl.question(`${label} [${i + 1}/${groups.length}] 分类 ${g.title}(可选:${g.items.map((x) => x.name).join(",") || "无"})[回车=本页缺省/none=不选/all=全选] `, resolve);
      const pick = (await promise).trim();
      if (!pick) {
        for (const x of g.items) if (x.default === true) out.push(x.name);
      } else if (pick.toLowerCase() === "all") {
        out.push(...g.items.map((x) => x.name));
      } else if (pick.toLowerCase() !== "none") {
        out.push(...pick.split(",").map((s) => s.trim()).filter(Boolean));
      }
    }
    return out;
  } finally {
    rl.close();
  }
}

/** 逗号勾选:回车=契约缺省;none=一个不选;否则精确选。非 TTY 返回 undefined。 */
export async function askComma(label: string, hint: string): Promise<TemplateSelection | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const { promise, resolve } = Promise.withResolvers<string>();
  try {
    rl.question(`${label}(可选:${hint || "无"})[回车=缺省/none=不选] `, resolve);
    const pick = (await promise).trim();
    if (!pick) return undefined;
    if (pick.toLowerCase() === "none") return "none";
    return pick.split(",").map((s) => s.trim()).filter(Boolean);
  } finally {
    rl.close();
  }
}

// ---------- 来源解析 ----------

/** git 面 spec 解析:`<repo>[/subdir][#ref]`,repo 支持 https://、git@、ssh://、file://、github: 短名与本地 .git 路径。 */
/** issue#53:subdir 越界面——`..`、绝对路径/盘符、反斜杠穿越一律拒(恶意 spec 不许逃出临时克隆目录)。 */
function assertSafeSubdir(subdir: string): void {
  const clean = subdir.split("\\").join("/");
  if (!clean || clean.includes("..") || clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) {
    throw new Error(`模板 subdir 不合法(禁 ..、绝对路径与反斜杠穿越): ${subdir}`);
  }
}

function parseGitSpec(spec: string): { repo: string; subdir?: string; ref?: string } | null {
  let body = spec;
  let ref: string | undefined;
  const hash = body.indexOf("#");
  if (hash >= 0) {
    ref = body.slice(hash + 1) || undefined;
    body = body.slice(0, hash);
  }
  const withSubdir = (repo: string, subdir?: string): { repo: string; subdir?: string; ref?: string } => {
    if (subdir !== undefined) assertSafeSubdir(subdir);
    return { repo, ...(subdir ? { subdir } : {}), ...(ref ? { ref } : {}) };
  };
  if (body.startsWith("github:")) {
    const parts = body.slice("github:".length).split("/").filter(Boolean);
    if (parts.length < 2) return null;
    return withSubdir(`https://github.com/${parts[0]}/${parts[1]}.git`, parts.length > 2 ? parts.slice(2).join("/") : undefined);
  }
  const urlish = /^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/.test(body);
  const pathish = body.includes(".git");
  if (!urlish && !pathish) return null;
  const m = /^(.*?\.git)(?:\/(.*))?$/.exec(body);
  if (m) return withSubdir(m[1], m[2] ?? undefined);
  return urlish ? { repo: body, ...(ref ? { ref } : {}) } : null;
}

async function cloneGitTemplate(git: { repo: string; subdir?: string; ref?: string }): Promise<{ root: string; cleanup: () => void }> {
  const tmp = mkdtempSync(join(tmpdir(), "cospi-kit-"));
  const dest = join(tmp, "repo");
  try {
    execFileSync("git", ["clone", "--depth", "1", ...(git.ref ? ["--branch", git.ref] : []), git.repo, dest], { stdio: "pipe" });
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`模板仓克隆失败(${git.repo}${git.ref ? "#" + git.ref : ""}):${String(e).slice(0, 120)}`);
  }
  rmSync(join(dest, ".git"), { recursive: true, force: true }); // 模板 .git 绝不带进落盘面(issue#50 验收④)
  const root = git.subdir ? resolve(dest, git.subdir) : dest;
  // issue#53:落点必须留在克隆目录内(subdir 已拦 ..,这里再兜一层解析后的包含检查)。
  if (git.subdir && !(root.startsWith(dest + sep) && root !== dest)) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`模板 subdir 逃出克隆目录: ${git.subdir}`);
  }
  if (!existsSync(root)) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`模板子目录不存在: ${git.subdir}`);
  }
  return { root, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

// ---------- 模板分发源(AssetFeed / MarketplaceSource,共用 state/sources.json) ----------

export interface TemplateFeedEntry {
  name: string;
  version?: string;
  description?: string;
  url?: string;
  repo?: string;
  ref?: string;
  subdir?: string;
  sha256?: string;
  category?: string;
  tags?: string[];
  author?: string;
}

export interface TemplateFeedIndex {
  name?: string;
  templates: TemplateFeedEntry[];
}

export interface TemplateFeedMatch {
  entry: TemplateFeedEntry;
  feedUrl: string;
  source: string;
  defaultSource: string;
  degraded: { name: string; url: string; error: string }[];
}

export interface TemplateLockEntry {
  name: string;
  version: string;
  description?: string;
  source: string;
  sourceName?: string;
  sha256: string;
  installedAt: string;
  /** managed 文件清单 + 逐文件哈希:remove 只删未被用户改过的;update 检测冲突。 */
  files: Record<string, string>;
}

export type TemplateLock = Record<string, TemplateLockEntry>;

export interface TemplateInstallResult {
  name: string;
  version: string;
  source: string;
  sourceUrl: string;
  dir: string;
  sha256: string;
  installed: string[];
  conflict: string[];
  upToDate: boolean;
  warnings: string[];
}

/** 列出 state/sources.json 中登记的全部模板源 + 默认源指针。 */
export function listTemplateSources(stateDir?: string): FeedSourcesConfig {
  return listFeedSources(stateDir, "template", templateFeedOpts());
}

/** 登记或更新模板源(写入 state/sources.json,保留插件源)。 */
export function addTemplateSource(stateDir: string, name: string, url: string): AssetFeedSource {
  return addFeedSource(stateDir, "template", name, url, templateFeedOpts());
}

/** 移除模板源(存在其他源时允许彻底移除 official 以保证内网零外网访问)。 */
export function removeTemplateSource(stateDir: string, name: string): boolean {
  return removeFeedSource(stateDir, "template", name, templateFeedOpts());
}

/** 设置默认模板源指针(必须在册)。 */
export function setDefaultTemplateSource(stateDir: string, name: string): void {
  setDefaultFeedSource(stateDir, "template", name, templateFeedOpts());
}

/** 解析当前生效的模板源地址:from=源名或完整 URL;缺省=state/sources.json 默认模板源(或 COSPI_TEMPLATES_URL)。 */
export function templateFeedUrl(stateDir?: string, from?: string): string {
  return feedSourceUrl(stateDir, "template", from, templateFeedOpts());
}

/** 逐源探活模板源(单源故障不拖垮其余,返回每源 ok/count/error/latencyMs)。 */
export async function probeTemplateSources(stateDir?: string, opts?: { from?: string; limits?: FetchLimits }): Promise<AssetFeedProbeResult[]> {
  const timeoutMs = opts?.limits?.timeoutMs ?? Number(process.env.COSPI_TEMPLATES_TIMEOUT_MS ?? 10_000);
  return probeFeedSources(stateDir, "template", {
    ...templateFeedOpts(),
    from: opts?.from,
    limits: { ...opts?.limits, timeoutMs },
  });
}

function isOfficialTemplateSource(s: AssetFeedSource): boolean {
  return s.official === true || s.name === "official" || isOfficialFeed(s.url);
}

function parseTemplateFeedIndex(raw: unknown, url: string): TemplateFeedIndex {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`模板源索引坏(非 JSON 对象):${url}`);
  const obj = raw as { name?: unknown; templates?: unknown };
  const templates: TemplateFeedEntry[] = [];
  if (Array.isArray(obj.templates)) {
    for (const item of obj.templates) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.name !== "string" || !rec.name) continue;
      templates.push({
        name: rec.name,
        ...(typeof rec.version === "string" ? { version: rec.version } : {}),
        ...(typeof rec.description === "string" ? { description: rec.description } : {}),
        ...(typeof rec.url === "string" ? { url: rec.url } : {}),
        ...(typeof rec.repo === "string" ? { repo: rec.repo } : {}),
        ...(typeof rec.ref === "string" ? { ref: rec.ref } : {}),
        ...(typeof rec.subdir === "string" ? { subdir: rec.subdir } : {}),
        ...(typeof rec.sha256 === "string" ? { sha256: rec.sha256 } : {}),
        ...(typeof rec.category === "string" ? { category: rec.category } : {}),
        ...(Array.isArray(rec.tags) ? { tags: rec.tags.filter((t): t is string => typeof t === "string") } : {}),
        ...(typeof rec.author === "string" ? { author: rec.author } : {}),
      });
    }
  } else if (obj.templates && typeof obj.templates === "object") {
    for (const [name, val] of Object.entries(obj.templates as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      const rec = val as Record<string, unknown>;
      templates.push({
        name,
        ...(typeof rec.version === "string" ? { version: rec.version } : {}),
        ...(typeof rec.description === "string" ? { description: rec.description } : {}),
        ...(typeof rec.url === "string" ? { url: rec.url } : {}),
        ...(typeof rec.repo === "string" ? { repo: rec.repo } : {}),
        ...(typeof rec.ref === "string" ? { ref: rec.ref } : {}),
        ...(typeof rec.subdir === "string" ? { subdir: rec.subdir } : {}),
        ...(typeof rec.sha256 === "string" ? { sha256: rec.sha256 } : {}),
        ...(typeof rec.category === "string" ? { category: rec.category } : {}),
        ...(Array.isArray(rec.tags) ? { tags: rec.tags.filter((t): t is string => typeof t === "string") } : {}),
        ...(typeof rec.author === "string" ? { author: rec.author } : {}),
      });
    }
  } else {
    throw new Error(`模板源索引坏(缺 templates):${url}`);
  }
  return { ...(typeof obj.name === "string" ? { name: obj.name } : {}), templates };
}

/** 拉取单个模板源索引(templates.json);带超时(缺省 10s,COSPI_TEMPLATES_TIMEOUT_MS 可调)。 */
export async function loadTemplateFeedIndex(url: string, opts?: { timeoutMs?: number }): Promise<TemplateFeedIndex> {
  const timeoutMs = opts?.timeoutMs ?? Number(process.env.COSPI_TEMPLATES_TIMEOUT_MS ?? 10_000);
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`模板源索引拉取失败(超时/网络 ${timeoutMs}ms):${url}——${String(e).slice(0, 80)}`);
  }
  if (!res.ok) throw new Error(`模板源索引拉取失败(${res.status}):${url}`);
  return parseTemplateFeedIndex(await res.json(), url);
}

/** 浏览单个模板源(缺省=默认源;可 --from 指定源名或 URL;绝不静默回落其他源)。 */
export async function listTemplateFeed(opts: { stateDir?: string; from?: string; timeoutMs?: number } = {}): Promise<{
  url: string;
  source: string;
  isDefault: boolean;
  templates: TemplateFeedEntry[];
}> {
  const cfg = listTemplateSources(opts.stateDir);
  const named = opts.from && cfg.sources.some((s) => s.name === opts.from);
  const url = templateFeedUrl(opts.stateDir, opts.from);
  const idx = await loadTemplateFeedIndex(url, { timeoutMs: opts.timeoutMs });
  return {
    url,
    source: named ? (opts.from as string) : opts.from ? "(url)" : cfg.default,
    isDefault: !opts.from || opts.from === cfg.default,
    templates: idx.templates,
  };
}

/** 全源合并浏览模板源(多源并存:每源标 ok/error,同名默认源优先,单源故障不拖垮其余)。 */
export async function listTemplateFeedsAll(opts: { stateDir?: string; timeoutMs?: number } = {}): Promise<{
  sources: { name: string; url: string; isDefault: boolean; ok: boolean; error?: string }[];
  templates: (TemplateFeedEntry & { source: string })[];
}> {
  const cfg = listTemplateSources(opts.stateDir);
  const sources: { name: string; url: string; isDefault: boolean; ok: boolean; error?: string }[] = [];
  const seen = new Map<string, TemplateFeedEntry & { source: string }>();
  for (const s of cfg.sources) {
    const isDefault = s.name === cfg.default;
    try {
      const idx = await loadTemplateFeedIndex(s.url, { timeoutMs: opts.timeoutMs });
      for (const t of idx.templates) {
        const prev = seen.get(t.name);
        if (!prev || isDefault) seen.set(t.name, { ...t, source: s.name });
      }
      sources.push({ name: s.name, url: s.url, isDefault, ok: true });
    } catch (e) {
      sources.push({ name: s.name, url: s.url, isDefault, ok: false, error: String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }
  return { sources, templates: [...seen.values()] };
}

/**
 * 在已配置模板源中寻源(issue#300 + P0-6 #287 纪律统一):
 * - 显式 `--from`:只查指定源,不可达直接报错;
 * - 默认源为自建/内网源:绝不回落到官方源(official / GitHub 域名硬拦,保证内网零外网访问且不静默回落);
 *   若配置了多个自建内网源且默认源不可达,允许降级到其余自建源但**必须通过 degraded 留痕**。
 */
export async function findTemplateInFeed(opts: { stateDir?: string; name: string; from?: string; timeoutMs?: number }): Promise<TemplateFeedMatch> {
  const cfg = listTemplateSources(opts.stateDir);
  if (opts.from) {
    const named = cfg.sources.find((s) => s.name === opts.from);
    const url = templateFeedUrl(opts.stateDir, opts.from);
    const idx = await loadTemplateFeedIndex(url, { timeoutMs: opts.timeoutMs });
    const entry = idx.templates.find((t) => t.name === opts.name);
    if (!entry) throw new Error(`模板源(${opts.from})未命中模板: ${opts.name}`);
    return { entry, feedUrl: url, source: named ? named.name : "(url)", defaultSource: cfg.default, degraded: [] };
  }

  const def = cfg.sources.find((s) => s.name === cfg.default) ?? cfg.sources[0];
  const defIsOfficial = isOfficialTemplateSource(def);
  const candidates = defIsOfficial
    ? [def, ...cfg.sources.filter((s) => s.name !== def.name)]
    : [def, ...cfg.sources.filter((s) => s.name !== def.name && !isOfficialTemplateSource(s))];
  const blockedOfficial = defIsOfficial ? [] : cfg.sources.filter((s) => s.name !== def.name && isOfficialTemplateSource(s));

  const degraded: { name: string; url: string; error: string }[] = [];
  for (const s of candidates) {
    let idx: TemplateFeedIndex;
    try {
      idx = await loadTemplateFeedIndex(s.url, { timeoutMs: opts.timeoutMs });
    } catch (e) {
      degraded.push({ name: s.name, url: s.url, error: String((e as Error)?.message ?? e).slice(0, 160) });
      continue;
    }
    const entry = idx.templates.find((t) => t.name === opts.name);
    if (entry) return { entry, feedUrl: s.url, source: s.name, defaultSource: cfg.default, degraded };
  }

  const blockedNote = blockedOfficial.length ? `；已拒绝静默回落到官方源(${blockedOfficial.map((b) => b.name).join(", ")})` : "";
  if (degraded.length > 0 && degraded.length === candidates.length) {
    throw new Error(`${degraded.map((d) => `${d.name}: ${d.error}`).join("；")}${blockedNote}`);
  }
  if (degraded.length > 0) {
    throw new Error(`模板未命中: ${opts.name}(部分模板源不可达: ${degraded.map((d) => `${d.name}: ${d.error}`).join("；")}${blockedNote})`);
  }
  throw new Error(`模板未命中(内置短名/已装模板/本地路径/git URL/模板源均不识别): ${opts.name}`);
}

function feedEntryToGitSpec(entry: TemplateFeedEntry): { repo: string; subdir?: string; ref?: string } {
  if (entry.subdir !== undefined) assertSafeSubdir(entry.subdir);
  const base = (entry.url ?? entry.repo ?? "").trim();
  if (!base) throw new Error(`模板源条目缺 repo/url: ${entry.name}`);
  const parsed = parseGitSpec(base);
  if (!parsed) throw new Error(`模板源条目坏: ${entry.name}`);
  const subdir = entry.subdir ? (parsed.subdir ? `${parsed.subdir}/${entry.subdir}` : entry.subdir) : parsed.subdir;
  if (subdir !== undefined) assertSafeSubdir(subdir);
  const ref = entry.ref ?? parsed.ref;
  return { repo: parsed.repo, ...(subdir ? { subdir } : {}), ...(ref ? { ref } : {}) };
}

/** 模板分发源短名解析(state/sources.json 多源 + COSPI_TEMPLATES_URL 覆写;不静默回落官方源)。 */
async function resolveFromFeed(name: string, opts?: { stateDir?: string; from?: string; timeoutMs?: number }): Promise<TemplateSource> {
  const found = await findTemplateInFeed({ stateDir: opts?.stateDir, name, from: opts?.from, timeoutMs: opts?.timeoutMs });
  const git = feedEntryToGitSpec(found.entry);
  return { kind: "feed", ...(await cloneGitTemplate(git)), label: `feed:${found.source}:${name}` };
}

// ---------- 本地模板库(bundles/templates/<name> + config/templates.lock.json) ----------

const sha256Hex = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/** 整目录确定性哈希(与 skillstore.dirHash 同口径:按相对路径排序,rel + \0 + bytes + \0)。 */
export function templateDirHash(files: Map<string, Buffer>): string {
  const h = createHash("sha256");
  for (const rel of [...files.keys()].sort()) {
    h.update(rel);
    h.update("\0");
    h.update(files.get(rel) as Buffer);
    h.update("\0");
  }
  return h.digest("hex");
}

/** 已安装模板根目录(落位在顶层白名单 bundles/ 下,不新增顶层目录,进版本层)。 */
export function installedTemplatesDir(stateDir: string): string {
  return join(stateDir, "bundles", "templates");
}

/** 单个已安装模板目录(校验扁平名,防路径穿越)。 */
export function installedTemplateDir(stateDir: string, name: string): string {
  if (!FLAT_RE.test(name)) throw new Error(`模板名不合法(禁路径穿越/非法字符): ${name}`);
  return join(installedTemplatesDir(stateDir), name);
}

export function readTemplateLock(stateDir: string): TemplateLock {
  const p = join(stateDir, "config", "templates.lock.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as TemplateLock) : {};
}

function writeTemplateLock(stateDir: string, lock: TemplateLock): void {
  const p = join(stateDir, "config", "templates.lock.json");
  mkdirSync(join(stateDir, "config"), { recursive: true });
  writeAtomic(p, Buffer.from(JSON.stringify(lock, null, 2) + "\n"));
}

export function listInstalledTemplates(stateDir: string): (TemplateLockEntry & { exists: boolean })[] {
  const lock = readTemplateLock(stateDir);
  return Object.values(lock).map((e) => ({
    ...e,
    exists: existsSync(join(installedTemplatesDir(stateDir), e.name, "template.json")),
  }));
}

function hashTemplateFilesOnDisk(dir: string, rels: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of rels) {
    const p = join(dir, rel);
    out.set(rel, existsSync(p) && lstatSync(p).isFile() ? sha256Hex(readFileSync(p)) : "");
  }
  return out;
}

function collectVerifiedBundleFiles(root: string, loaded: LoadedTemplate): Map<string, Buffer> {
  const bundle = new Map<string, Buffer>();
  bundle.set("template.json", readFileSync(join(root, "template.json")));
  for (const [rel, buf] of loaded.files) bundle.set(rel, buf);
  return bundle;
}

function pruneEmptyDirs(root: string, dir: string): void {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) pruneEmptyDirs(root, join(dir, ent.name));
  }
  if (dir !== root && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
}

/**
 * 从模板源安装或更新模板到 bundles/templates/<name> + config/templates.lock.json。
 * 全程先拉取 → 过四道安全闸(敏感文件/内联明文密钥/路径穿越/symlink)+ sha256 校验 → 原子落盘(任一不过零写入)。
 * 冲突保护:update 不静默覆盖用户改过的 managed 文件(除非 force:true)。
 */
export async function installTemplate(opts: {
  stateDir: string;
  name: string;
  from?: string;
  timeoutMs?: number;
  update?: boolean;
  force?: boolean;
}): Promise<TemplateInstallResult> {
  if (!FLAT_RE.test(opts.name)) throw new Error(`模板名不合法(禁路径穿越/非法字符): ${opts.name}`);
  const lock = readTemplateLock(opts.stateDir);
  const prev = lock[opts.name];
  const destDir = installedTemplateDir(opts.stateDir, opts.name);

  if (opts.update && !prev) {
    throw new Error(`未安装模板: ${opts.name}(先运行 cospi template install ${opts.name})`);
  }

  // 冲突预检(update 查本地改动;install 遇非受管目录拒覆写)
  if (prev && opts.update && !opts.force) {
    const onDisk = hashTemplateFilesOnDisk(destDir, Object.keys(prev.files));
    const conflict = [...onDisk.entries()].filter(([rel, h]) => h && h !== prev.files[rel]).map(([rel]) => rel);
    if (conflict.length) {
      return {
        name: opts.name,
        version: prev.version,
        source: prev.sourceName ?? prev.source,
        sourceUrl: prev.source,
        dir: destDir,
        sha256: prev.sha256,
        installed: [],
        conflict,
        upToDate: false,
        warnings: [],
      };
    }
  } else if (!opts.update && !prev && existsSync(destDir)) {
    return {
      name: opts.name,
      version: "",
      source: "",
      sourceUrl: "",
      dir: destDir,
      sha256: "",
      installed: [],
      conflict: ["(目录非本工具管理)"],
      upToDate: false,
      warnings: [],
    };
  }

  // 更新时优先沿用原登记源(若仍在册且未显式 --from),否则走默认源(均遵循不静默回落官方源纪律)。
  const cfg = listTemplateSources(opts.stateDir);
  const effectiveFrom = opts.from ?? (opts.update && prev?.sourceName && cfg.sources.some((s) => s.name === prev.sourceName) ? prev.sourceName : undefined);
  const found = await findTemplateInFeed({ stateDir: opts.stateDir, name: opts.name, from: effectiveFrom, timeoutMs: opts.timeoutMs });
  const warnings: string[] = [];
  if (found.degraded.length) {
    warnings.push(
      `模板源降级:${found.degraded.map((d) => `${d.name} 拉取失败(${d.error})`).join("、")};本次实际取自 ${found.source}(配置默认源 = ${found.defaultSource},本次**没有**从它取到)`,
    );
  }

  const git = feedEntryToGitSpec(found.entry);
  const cloned = await cloneGitTemplate(git);
  let loaded: LoadedTemplate;
  let bundleFiles: Map<string, Buffer>;
  try {
    // 四道安全硬闸(敏感文件 / 内联明文密钥 / 路径穿越与保护面 / symlink):任一不过直接抛错,零写入。
    loaded = loadTemplate(cloned.root);
    bundleFiles = collectVerifiedBundleFiles(cloned.root, loaded);
  } finally {
    cloned.cleanup();
  }

  const digest = templateDirHash(bundleFiles);
  if (found.entry.sha256 && digest !== found.entry.sha256) {
    throw new Error(`模板 ${opts.name} sha256 不匹配(fail-closed 零写入):期望 ${found.entry.sha256.slice(0, 12)}…,实得 ${digest.slice(0, 12)}…`);
  }

  const version = found.entry.version ?? "0.0.0";
  if (prev) {
    if (!opts.update) {
      const onDisk = hashTemplateFilesOnDisk(destDir, Object.keys(prev.files));
      const conflict = [...onDisk.entries()].filter(([rel, h]) => h && h !== prev.files[rel]).map(([rel]) => rel);
      if (conflict.length) {
        return { name: opts.name, version: prev.version, source: found.source, sourceUrl: found.feedUrl, dir: destDir, sha256: prev.sha256, installed: [], conflict, upToDate: false, warnings };
      }
      if (prev.sha256 === digest) {
        return { name: opts.name, version: prev.version, source: found.source, sourceUrl: found.feedUrl, dir: destDir, sha256: digest, installed: [], conflict: [], upToDate: true, warnings };
      }
      return { name: opts.name, version: prev.version, source: found.source, sourceUrl: found.feedUrl, dir: destDir, sha256: prev.sha256, installed: [], conflict: ["(已安装旧版,请运行 cospi template update)"], upToDate: false, warnings };
    }
    if (prev.sha256 === digest && !opts.force) {
      return { name: opts.name, version, source: found.source, sourceUrl: found.feedUrl, dir: destDir, sha256: digest, installed: [], conflict: [], upToDate: true, warnings };
    }
    for (const rel of Object.keys(prev.files)) rmSync(join(destDir, rel), { force: true });
    pruneEmptyDirs(destDir, destDir);
  }

  const hashes: Record<string, string> = {};
  for (const [rel, buf] of bundleFiles) {
    const outPath = join(destDir, rel);
    mkdirSync(dirname(outPath), { recursive: true });
    writeAtomic(outPath, buf);
    hashes[rel] = sha256Hex(buf);
  }
  lock[opts.name] = {
    name: opts.name,
    version,
    ...(found.entry.description ?? loaded.contract.description ? { description: found.entry.description ?? loaded.contract.description } : {}),
    source: `${found.source}:${found.feedUrl}`,
    sourceName: found.source,
    sha256: digest,
    installedAt: new Date().toISOString(),
    files: hashes,
  };
  writeTemplateLock(opts.stateDir, lock);
  return {
    name: opts.name,
    version,
    source: found.source,
    sourceUrl: found.feedUrl,
    dir: destDir,
    sha256: digest,
    installed: Object.keys(hashes),
    conflict: [],
    upToDate: false,
    warnings,
  };
}

/** 更新已安装模板(过全部安全闸 + 冲突保护)。 */
export async function updateTemplate(opts: {
  stateDir: string;
  name: string;
  from?: string;
  timeoutMs?: number;
  force?: boolean;
}): Promise<TemplateInstallResult> {
  return installTemplate({ ...opts, update: true });
}

/** 卸载已安装模板(纯本地零网络;只删未被用户修改的 managed 文件,保留用户改动与自建文件)。 */
export function removeTemplate(stateDir: string, name: string): { removed: string[]; kept: string[] } {
  if (!FLAT_RE.test(name)) throw new Error(`模板名不合法(禁路径穿越/非法字符): ${name}`);
  const lock = readTemplateLock(stateDir);
  const prev = lock[name];
  if (!prev) throw new Error(`未安装模板: ${name}`);
  const destDir = installedTemplateDir(stateDir, name);
  const onDisk = hashTemplateFilesOnDisk(destDir, Object.keys(prev.files));
  const removed: string[] = [];
  const kept: string[] = [];
  for (const [rel, h] of onDisk) {
    if (h && h !== prev.files[rel]) kept.push(rel);
    else {
      rmSync(join(destDir, rel), { force: true });
      removed.push(rel);
    }
  }
  if (existsSync(destDir)) {
    pruneEmptyDirs(destDir, destDir);
    if (existsSync(destDir) && readdirSync(destDir).length === 0) rmSync(destDir, { recursive: true, force: true });
  }
  delete lock[name];
  writeTemplateLock(stateDir, lock);
  return { removed, kept };
}

/** `--template <spec>` 解析(①内置 → ②本地已装模板 → ③本地目录 → ④git 面 → ⑤模板分发源短名)。 */
export async function resolveTemplate(spec: string, opts?: { stateDir?: string; from?: string; timeoutMs?: number }): Promise<TemplateSource> {
  const trimmed = spec.trim();
  if (!trimmed) throw new Error("--template 空 spec");
  if ((BUILTIN_TEMPLATES as readonly string[]).includes(trimmed)) {
    return { kind: "builtin", root: join(templateRoot(), "kits", trimmed), label: `builtin:${trimmed}` };
  }
  if (opts?.stateDir && FLAT_RE.test(trimmed)) {
    const lock = readTemplateLock(opts.stateDir);
    const dir = installedTemplateDir(opts.stateDir, trimmed);
    if (lock[trimmed] && existsSync(join(dir, "template.json"))) {
      return { kind: "installed", root: dir, label: `installed:${trimmed}` };
    }
  }
  const local = resolve(trimmed);
  if (!trimmed.includes(".git") && existsSync(local) && statSync(local).isDirectory()) {
    return { kind: "local", root: local, label: `local:${local}` };
  }
  const git = parseGitSpec(trimmed);
  if (git) return { kind: "git", ...(await cloneGitTemplate(git)), label: `git:${trimmed}` };
  return resolveFromFeed(trimmed, opts);
}

// ---------- 契约解析 + 安全闸 ----------

function parseContract(text: string): TemplateContract {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("模板契约 template.json 不是合法 JSON");
  }
  const c = raw as Record<string, unknown>;
  if (c.version !== 1 || typeof c.name !== "string" || !c.name) throw new Error("模板契约坏:需要 version:1 与 name");
  const problem = (m: string): never => {
    throw new Error(`模板契约坏:${m}`);
  };
  if (hasInlineSecrets(c)) problem("template.json 含内联明文密钥(强制 env:VAR + .env.example)");
  const exts = (c.piExtensions ?? []) as TemplatePiExtension[];
  if (!Array.isArray(c.piExtensions ?? [])) problem("piExtensions 须为数组");
  for (const e of exts) {
    if (!FLAT_RE.test(e.name)) problem(`piExtensions.name 不合法: ${e.name}`);
    if (e.mode !== "worker" && e.mode !== "interactive") problem(`piExtensions.mode 只认 worker|interactive: ${e.name}`);
    if (typeof e.source !== "string" || !e.source) problem(`piExtensions.source 缺失: ${e.name}`);
  }
  for (const v of (c.envVars ?? []) as TemplateEnvVar[]) {
    if (!ENV_NAME_RE.test(v.name)) problem(`envVars.name 不合法: ${v.name}`);
    if (typeof v.desc !== "string" || !v.desc.trim() || ENV_DESC_FILLER.test(v.desc.trim()) || v.desc.trim() === v.name) problem(`envVars.${v.desc ?? v.name}: desc 必填写人话(marketplace#21 纪律,禁废话/名字复读)`);
    if (v.secret !== undefined && typeof v.secret !== "boolean") problem(`envVars.${v.name}: secret 只认布尔`);
    if (SECRET_ENV_NAME.test(v.name) && v.secret !== true) problem(`envVars.${v.name}: 凭据类必标 secret: true(脱敏联动硬门)`);
    if (v.required !== undefined && typeof v.required !== "boolean") problem(`envVars.${v.name}: required 只认布尔`);
  }
  for (const ch of (c.channelChoices ?? []) as TemplateChannel[]) {
    const chName = typeof ch === "string" ? ch : ch.name;
    if (!FLAT_RE.test(chName)) problem(`channelChoices.name 不合法: ${chName}`);
    if (typeof ch !== "string" && ch.permissions !== undefined && !Array.isArray(ch.permissions)) problem(`channelChoices.permissions 须为数组: ${chName}`);
  }
  const overlay = ((c.overlay ?? []) as string[]).map((d) => d.replace(/\/+$/, ""));
  for (const d of overlay) {
    if (d.includes("..") || isAbsolute(d) || d.includes("\\")) problem(`overlay 目录不合法: ${d}`);
    if (!(TOP_LEVEL_WHITELIST as readonly string[]).includes(d) && !EXTRA_OVERLAY_DIRS.includes(d)) problem(`overlay 目录不在可叠加面: ${d}`);
  }
  for (const p of (c.plugins ?? []) as { name: string; permissions?: unknown }[]) {
    if (!FLAT_RE.test(p.name)) problem(`plugins.name 不合法: ${p.name}`);
    if (!Array.isArray(p.permissions)) problem(`plugins.permissions 须为数组: ${p.name}`);
  }
  for (const p of (c.marketPlugins ?? []) as TemplateMarketPlugin[]) {
    if (!FLAT_RE.test(p.name)) problem(`marketPlugins.name 不合法: ${p.name}`);
    if (p.config !== undefined && hasInlineSecrets(p.config)) problem(`marketPlugins.config 含内联明文密钥: ${p.name}`);
  }
  return c as unknown as TemplateContract;
}

/** 递归收集模板文件(跳过 .git/node_modules/template.json;符号链接一律拒)。 */
function walkTemplate(root: string, dir: string, onFile: (rel: string, abs: string) => void): void {
  for (const ent of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      walkTemplate(root, rel, onFile);
    } else {
      onFile(rel, join(root, rel));
    }
  }
}

/**
 * 加载模板并过四道安全闸的 ①②③(敏感文件/明文密钥/越权穿越):任一命中=抛错,零写入。
 * 返回的 files 已是"可叠加面"的全部内容。
 */
export function loadTemplate(root: string): LoadedTemplate {
  const contractPath = join(root, "template.json");
  if (!existsSync(contractPath)) throw new Error(`模板缺 template.json 契约: ${root}`);
  if (lstatSync(contractPath).isSymbolicLink()) throw new Error("模板安全闸拒绝(1 处,fail-closed 零写入):\n  template.json: 符号链接不入模板(逃逸面)");
  const contract = parseContract(readFileSync(contractPath, "utf8"));
  const overlayDirs = (contract.overlay ?? []).map((d) => d.replace(/\/+$/, ""));
  const problems: string[] = [];
  const files = new Map<string, Buffer>();

  walkTemplate(root, "", (rel, abs) => {
    if (rel === "template.json") return;
    // ③ 越权与路径穿越:符号链接/路径穿越/保护面/白名单都在这拦。
    const cleanRel = rel.split("\\").join("/");
    if (cleanRel.includes("..") || cleanRel.startsWith("/") || /^[A-Za-z]:/.test(cleanRel)) {
      problems.push(`${rel}: 路径穿越/绝对路径不入模板`);
      return;
    }
    const lstat = lstatSync(abs);
    if (lstat.isSymbolicLink()) {
      problems.push(`${rel}: 符号链接不入模板(逃逸面)`);
      return;
    }
    if (!lstat.isFile()) return;
    // ① 敏感文件:.env/…/cospi.db*/*.key/*.pem/*.secret 一律拒(先于可叠加面检查,保证根目录敏感文件也报出清晰拒因)。
    //    模板类名(.env.example 与 oauth/otlp/principals 骨架)按名放行,内容闸(下面 ②)兜底。
    const skeleton = (ROOT_TEMPLATE_FILES as readonly string[]).includes(rel);
    if (isSensitivePath(rel) && !isTemplateConfigPath(rel) && !skeleton) {
      problems.push(`${rel}: 敏感文件不入模板`);
      return;
    }
    if ((TEMPLATE_PROTECTED as readonly string[]).includes(rel)) {
      problems.push(`${rel}: 覆盖底座保护文件(禁止)`);
      return;
    }
    const top = rel.split("/")[0];
    const inOverlayDir = rel.includes("/") && overlayDirs.includes(top);
    const isRootFile = !rel.includes("/") && (ROOT_TEMPLATE_FILES as readonly string[]).includes(rel);
    if (!inOverlayDir && !isRootFile) {
      problems.push(`${rel}: 不在模板可叠加面(顶层 ${overlayDirs.join("/") || "无"} + ${ROOT_TEMPLATE_FILES.join(", ")})`);
      return;
    }
    const buf = readFileSync(abs);
    // ② 内联明文密钥:全叠加文本跑 findSecretText;JSON 再过 hasInlineSecrets(字段名面)。
    if (isUtf8(buf)) {
      const text = buf.toString("utf8");
      const hits = findSecretText(text);
      if (hits.length > 0) {
        problems.push(`${rel}: 明文密钥特征(${hits.slice(0, 2).join(", ")})——强制 env:VAR + .env.example`);
        return;
      }
      if (rel.endsWith(".json")) {
        try {
          if (hasInlineSecrets(JSON.parse(text))) {
            problems.push(`${rel}: 内联明文密钥字段(强制 env:VAR)`);
            return;
          }
        } catch {
          problems.push(`${rel}: JSON 不合法`);
          return;
        }
      }
    }
    files.set(rel, buf);
  });

  // configTemplates 声明了却没生成 = 契约自相矛盾,同 fail-closed。
  for (const f of contract.configTemplates ?? []) {
    if (f !== ".env.example" && !files.has(f)) problems.push(`configTemplates 声明 ${f} 但叠加面没有它`);
  }
  if (problems.length > 0) throw new Error(`模板安全闸拒绝(${problems.length} 处,fail-closed 零写入):\n  ${problems.join("\n  ")}`);
  return { contract, files };
}

// ---------- 叠加计划(选择面 → 生成配置) ----------

function pickSelected<T extends { name: string; default?: boolean }>(all: T[], sel: TemplateSelection | undefined, label: string): T[] {
  if (sel === "none") return [];
  if (sel === undefined) return all.filter((x) => x.default === true);
  const out: T[] = [];
  for (const n of sel) {
    const hit = all.find((x) => x.name === n);
    if (!hit) throw new Error(`--${label} 未命中契约声明: ${n}(可选:${all.map((x) => x.name).join(", ") || "无"})`);
    out.push(hit);
  }
  return out;
}

function pluginEntry(p: { name: string; module?: string; permissions: string[]; config?: unknown; requires?: string[] } & TemplateHostDecl, source?: { kind: "local" | "marketplace"; ref: string }): Record<string, unknown> {
  return {
    module: p.module ?? `plugins/${p.name}.ts`, // issue#69:内置=真落盘相对路径(applyManagedFiles 已拷入 plugins/)。
    name: p.name,
    enabled: true,
    permissions: [...p.permissions],
    ...(p.config !== undefined ? { config: p.config } : {}),
    ...(p.requires ? { requires: p.requires } : {}),
    // issue#75 宿主能力声明随生成登记(装载闸 hostGateReason 直读同名字段)。
    ...(p.requires_host?.length ? { requires_host: p.requires_host } : {}),
    ...(p.min_core_version ? { min_core_version: p.min_core_version } : {}),
    ...(p.manifest_version !== undefined ? { manifest_version: p.manifest_version } : {}),
    ...(source ? { source } : {}),
  };
}

/** `.env.example` 合并契约 envVars(缺失才补;已有行不覆盖)。 */
function mergeEnvExample(base: string, vars: TemplateEnvVar[]): string {
  const lines = base.split("\n");
  const missing = vars.filter((v) => !lines.some((l) => l.trim().startsWith(`${v.name}=`)));
  if (missing.length === 0) return base;
  const add = ["", "# Starter Kit 环境变量(issue#50:配置经 env: 引用,凭据绝不落盘)"];
  for (const v of missing) {
    add.push(`# ${v.required ? "必填" : "可选"}:${v.desc}${v.secret ? "(secret,脱敏联动)" : ""}`, `${v.name}=`);
  }
  return base + add.join("\n") + "\n";
}

/**
 * 选择面 → 生成配置(plugins.json / pi-extensions.json / .env.example)+ 模板叠加文件。
 * 只有 worker 模式扩展进 pi-extensions.json;interactive 只进 package.json 推荐项——
 * TUI 渲染/快捷键扩展绝不误注入无头 RPC worker(issue#50 验收③)。
 */
export function planTemplate(loaded: LoadedTemplate, opts: TemplateSelectOpts = {}): TemplatePlan {
  const { contract } = loaded;
  // issue#75 生成期过滤消费面:provides_host 由部署目标决定(cf-workers=非 Node 恒空),判定复用 hostGateReason 单一真源。
  const providesHost = opts.providesHost ?? (contract.target === "cf-workers" ? [] : detectHostCapabilities());
  const skipped: { name: string; reason: string }[] = [];
  const gateOf = (name: string, d: TemplateHostDecl): boolean => {
    const reason = hostGateReason({ module: name, requires_host: d.requires_host, min_core_version: d.min_core_version }, providesHost, detectCoreVersion()) ?? manifestGateReason({ module: name, manifest_version: d.manifest_version });
    if (reason) {
      skipped.push({ name, reason: d.requires_host?.includes("long-connection") && !providesHost.includes("long-connection") ? `${reason}——长连接型:经 RemoteChannelAdapter 外部桥接接入` : reason });
      return true;
    }
    return false;
  };
  // issue#53:渠道权限按契约逐条声明(webhook 型 ["channel","http"];字符串条目缺省 ["channel"]),不写死单一值。
  const chanPerms = new Map<string, string[]>();
  for (const c of contract.channelChoices ?? []) {
    if (typeof c === "string") chanPerms.set(c, ["channel"]);
    else chanPerms.set(c.name, c.permissions ?? ["channel"]);
  }
  const chanDecl = new Map<string, TemplateHostDecl>();
  for (const c of contract.channelChoices ?? []) {
    if (typeof c !== "string") chanDecl.set(c.name, c);
  }
  const channels = (opts.channels ?? []).filter((ch) => {
    if (chanPerms.size > 0 && !chanPerms.has(ch)) throw new Error(`--channels 未命中契约 channelChoices: ${ch}(可选:${[...chanPerms.keys()].join(", ")})`);
    if (!FLAT_RE.test(ch)) throw new Error(`渠道名不合法: ${ch}`);
    return !gateOf(ch, chanDecl.get(ch) ?? {});
  });
  const market = pickSelected(contract.marketPlugins ?? [], opts.marketPlugins, "market-plugins");
  const piExt = pickSelected(contract.piExtensions ?? [], opts.piExt, "pi-ext");
  // issue#59:skill 选择(与市场插件同语义:缺省=契约 default:true;none=一个不装;名字须在 skillChoices 内)。
  const skillChoices = contract.skillChoices ?? [];
  const skills = pickSelected(skillChoices, opts.skills, "skills").map((s) => s.name);
  if (opts.skills !== undefined && opts.skills !== "none" && skillChoices.length > 0) {
    for (const n of opts.skills) if (!skillChoices.some((s) => s.name === n)) throw new Error(`--skills 未命中契约 skillChoices: ${n}(可选:${skillChoices.map((s) => s.name).join(", ")})`);
  }

  const writes = new Map<string, Buffer>(loaded.files);

  // plugins.json:随包内置插件(契约 plugins)+ 选中渠道(有内置 .ts 的走 @cospi/<名>,其余按市场条目预登记待装)。
  // 市场面未落位条目 enabled:false——`cospi plugin install <名>` 落位即启用(upsert 同名条目),引导期不起装载错。
  const entries: Record<string, unknown>[] = [];
  for (const p of contract.plugins ?? []) {
    if (gateOf(p.name, p)) continue;
    entries.push(pluginEntry(p));
  }
  const builtin = builtinPluginNames();
  for (const ch of channels) {
    // 渠道与 plugins 声明重名(如 personal 的 webapp)→ 以 plugins 那条为准,不重复登记。
    if (entries.some((e) => e.name === ch)) continue;
    const perms = chanPerms.get(ch) ?? ["channel"];
    const decl = chanDecl.get(ch) ?? {};
    entries.push(builtin.has(ch) ? pluginEntry({ name: ch, permissions: perms, ...decl }) : { ...pluginEntry({ name: ch, module: `@cospi/${ch}`, permissions: perms, ...decl }, { kind: "marketplace", ref: "https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json" }), enabled: false });
  }
  for (const m of market) {
    if (gateOf(m.name, m)) continue;
    entries.push({ ...pluginEntry({ name: m.name, module: `@cospi/${m.name}`, permissions: m.permissions ?? ["submit"], ...(m.config !== undefined ? { config: m.config } : {}), ...(m.requires ? { requires: m.requires } : {}), ...(m.requires_host?.length ? { requires_host: m.requires_host } : {}), ...(m.min_core_version ? { min_core_version: m.min_core_version } : {}) }, { kind: "marketplace", ref: "https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json" }), enabled: false });
  }
  if (entries.length > 0) writes.set("plugins.json", Buffer.from(JSON.stringify(entries, null, 2) + "\n"));

  // pi-extensions.json:仅 worker 面(name=落位名;source 字段仅人读,装载面忽略)。
  const workerExt = piExt.filter((e) => e.mode === "worker");
  const interactiveExt = piExt.filter((e) => e.mode === "interactive");
  if (workerExt.length > 0) {
    const list = workerExt.map((e) => ({
      name: e.name,
      file: `pi-extensions/${e.name}.ts`,
      enabled: true,
      ...(e.aliases ? { aliases: e.aliases } : {}),
      source: e.source,
    }));
    writes.set("pi-extensions.json", Buffer.from(JSON.stringify(list, null, 2) + "\n"));
  }

  // .env.example:模板稿 ∪ 契约 envVars。
  const envBase = writes.get(".env.example")?.toString("utf8") ?? "";
  const envVars = contract.envVars ?? [];
  if (envBase || envVars.length > 0) writes.set(".env.example", Buffer.from(mergeEnvExample(envBase, envVars)));

  return { contract, writes, channels, workerExt, interactiveExt, market, envVars, skills, skipped };
}
