import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isFlatName, type PluginEnvDecl, type Role } from "@cospi/core";

/**
 * 插件管理(§48):插件**留在本地**——用户插件住 `<stateDir>/plugins/`,随 state 目录一起备份/迁移;
 * 仓库里的 `plugins/` 只是内置参照。安装源两态:本地目录(文件/目录批量)或插件市场(JSON registry)。
 * 市场地址内置官方商店(DEFAULT_MARKETPLACE_URL),`state/market.json` 可切换,`--from` 即时换源。
 *
 * 市场契约(marketplace.json):
 *   { "name": "...", "plugins": [ { name, version?, description?, permissions: string[],
 *       entry?: "<url>", file?: "<相对 registry 的路径>", sha256?: "<hex>", author? } ] }
 * 安装=拉文件进 plugins/ + 登记 plugins.json(带 source 溯源);重装同名=升级覆盖(幂等)。
 * 信任模型:插件=受信代码(进程内无沙箱);市场只解决**分发**,permissions 是授予清单(装载时硬闸再执法)。
 */

export interface PluginSource {
  kind: "local" | "marketplace";
  /** 本地路径或市场 URL(溯源/升级用) */
  ref: string;
  version?: string;
}

/** 配套 pi 扩展的落位记录(entry)/ 分发声明(marketplace):file 语义随面不同,见字段注释。 */
export interface PiExtensionMeta {
  /** 扁平扩展名(落位名命名空间前缀在收口面按 `<插件段>__<名>` 合成)。 */
  name: string;
  /** entry:相对 stateDir 的落位路径(`pi-extensions/<插件段>/<name>.ts`);marketplace:相对 registry 的源路径。 */
  file: string;
  sha256?: string;
}

export interface PluginEntry {
  module: string;
  name?: string;
  enabled?: boolean;
  permissions?: string[];
  config?: unknown;
  requires?: string[];
  /** issue#52 防多机脑裂:只在指定节点角色装载(primary=常驻主节点 / satellite=便携从节点);缺省=哪都装。 */
  only_on?: "primary" | "satellite";
  /** issue#75 宿主能力需求(封闭词表 long-connection/local-process/stdio):装载前检测,不满足=显式跳过+告警。 */
  requires_host?: string[];
  /** issue#75 core 最小版本(对齐 Chrome minimum_chrome_version):低于=显式跳过+告警。 */
  min_core_version?: string;
  /** issue#75 §3 五类声明之五:清单格式版本(N/N-1 读取与废弃迁移;未知/更高=显式跳过+告警)。 */
  manifest_version?: number;
  /** issue#49:安装时落位到 stateDir/pi-extensions/<插件段>/ 的配套 pi 扩展(与运行期 api.piExtension 声明合并去重)。 */
  pi_extensions?: PiExtensionMeta[];
  /** issue#101 env 声明(manifest env 节):[{name,scope?,required?,desc,secret?}];无节=无要求(天然兼容)。 */
  env?: PluginEnvDecl[];
  /** 管理器附加的溯源字段(PluginHost 忽略) */
  source?: PluginSource;
  /** issue#109 角色(声明=给面,不自动推断):channel/source/executor/provider/tool → 域集模板;无 role=legacy 词表(零迁移)。 */
  role?: Role;
}

/** issue#75:宿主能力声明随元数据透传(市场条目 → 安装登记 → 装载闸 hostGateReason 同名字段)。 */
export interface HostDecl {
  requires_host?: string[];
  min_core_version?: string;
  /** 清单格式版本(声明面随元数据透传)。 */
  manifest_version?: number;
  /** issue#101 env 声明随元数据透传(市场条目 → 安装登记 → 装载闸/inspect 同一口径)。 */
  env?: PluginEnvDecl[];
  /** channel 派生字段(展示/过滤用;⇔ requires_host 含 long-connection,不入词表)。 */
  transport?: "webhook" | "long-connection";
}

export interface MarketplacePlugin extends HostDecl {
  name: string;
  version?: string;
  description?: string;
  permissions: string[];
  entry?: string;
  file?: string;
  sha256?: string;
  author?: string;
  /** issue#49:配套 pi 扩展声明(install 前 inspect 展示;install 校验 sha256 一并落位)。 */
  pi_extensions?: PiExtensionMeta[];
}

export interface MarketplaceIndex {
  name?: string;
  plugins: MarketplacePlugin[];
}

/** 内置插件市场缺省地址;state/market.json 的 url 可切换(面板/CLI 均可改),url=null 回到内置。
 *
 * `COSPI_MARKETPLACE_URL` 覆写 = **整段缺省换掉**,不是"再多挂一个可选源"。这一字之差是内网部署的前提:
 * 缺省值若钉死官方域名,`marketUrl()` 的 `?? DEFAULT_MARKETPLACE_URL` 缺省回落与 `readSources()` 缺省注入的
 * `official` 源都会把请求送回 raw.githubusercontent.com —— 配了内网源却仍在打官方源,且无人报错。
 * 与 `COSPI_REPO`/`COSPI_ROOT`(= 主仓 checkout 直读链的根)语义无关 ⇒ 另起键,不复用旧键。 */
export const DEFAULT_MARKETPLACE_URL = (process.env.COSPI_MARKETPLACE_URL ?? "").trim() || "https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json";

/** 本地路径形 spec(不存在时报"路径不存在",而不是去市场里找):文件名/相对/绝对/家目录/Windows 路径。 */
const PATH_SPEC_RE = /^(?:[./~]|[A-Za-z]:)|\.ts$|\\/;

/** 市场源 / 资产分发源(多源并存):官方内置 + 自建可同挂;`state/sources.json` 持久,旧 `state/market.json` 单 URL 自动迁移为 custom 源。 */
export interface MarketSource {
  name: string;
  url: string;
  /** 内置官方源:插件面 remove=重置回内置地址;模板面存在其他源时可彻底移除以保证内网零官方源。 */
  official?: boolean;
}

/** 统一分发源条目(与 MarketSource 同形;对外命名避开已占用的 Registry 词,用 AssetFeed / MarketplaceSource)。 */
export type AssetFeedSource = MarketSource;
export type MarketplaceSource = MarketSource;
export type AssetFeedKind = "plugin" | "template";

export interface FeedSourcesConfig {
  default: string;
  sources: MarketSource[];
}

export interface AssetFeedProbeResult {
  name: string;
  url: string;
  isDefault: boolean;
  official: boolean;
  ok: boolean;
  count?: number;
  error?: string;
  latencyMs: number;
}

interface SourcesConfig {
  default: string;
  sources: MarketSource[];
}

const SOURCES_FILE = "sources.json";
const SOURCE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const OFFICIAL: MarketSource = { name: "official", url: DEFAULT_MARKETPLACE_URL, official: true };

function readRawSourcesFile(stateDir: string | undefined): Record<string, unknown> {
  if (!stateDir) return {};
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, SOURCES_FILE), "utf8")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeRawSourcesFile(stateDir: string, doc: Record<string, unknown>): void {
  mkdirSync(stateDir, { recursive: true });
  const tmp = join(stateDir, `${SOURCES_FILE}.tmp`);
  writeFileSync(tmp, JSON.stringify(doc, null, 2));
  renameSync(tmp, join(stateDir, SOURCES_FILE));
}

function readSources(stateDir: string | undefined): SourcesConfig {
  const envOverride = (process.env.COSPI_MARKETPLACE_URL ?? "").trim();
  const officialEntry: MarketSource = { name: "official", url: envOverride || DEFAULT_MARKETPLACE_URL, official: true };
  if (!stateDir) return { default: "official", sources: [officialEntry] };
  try {
    const raw = readRawSourcesFile(stateDir) as Partial<SourcesConfig>;
    if (Array.isArray(raw.sources) && raw.sources.length) {
      const sources = raw.sources
        .filter((s) => s && typeof s.name === "string" && typeof s.url === "string")
        .map((s) => (s.official === true && envOverride ? { ...s, url: envOverride } : { ...s }));
      const def = sources.some((s) => s.name === raw.default) ? (raw.default as string) : "official";
      return { default: def, sources: sources.some((s) => s.name === "official") ? sources : [officialEntry, ...sources] };
    }
  } catch {
    /* 缺失/损坏走迁移或默认 */
  }
  // 旧单 URL 市场(state/market.json)→ 迁移为 custom 源:换过源的安装保持既有行为
  try {
    const legacy = JSON.parse(readFileSync(join(stateDir, "market.json"), "utf8")) as { url?: string };
    if (legacy.url) return { default: "custom", sources: [officialEntry, { name: "custom", url: legacy.url }] };
  } catch {
    /* 无旧配置 */
  }
  return { default: "official", sources: [officialEntry] };
}

function writeSources(stateDir: string, cfg: SourcesConfig): void {
  const raw = readRawSourcesFile(stateDir);
  writeRawSourcesFile(stateDir, { ...raw, default: cfg.default, sources: cfg.sources });
}

function readScopedFeedSources(stateDir: string | undefined, section: "templates", defaultUrl: string, envOverrideUrl?: string): FeedSourcesConfig {
  const effectiveDefault = (envOverrideUrl ?? "").trim() || defaultUrl;
  const fallback: FeedSourcesConfig = { default: "official", sources: [{ name: "official", url: effectiveDefault, official: true }] };
  if (!stateDir) return fallback;
  const raw = readRawSourcesFile(stateDir);
  const sub = raw[section];
  if (!sub || typeof sub !== "object" || Array.isArray(sub)) return fallback;
  const cfg = sub as Partial<FeedSourcesConfig>;
  if (!Array.isArray(cfg.sources) || cfg.sources.length === 0) return fallback;
  const override = (envOverrideUrl ?? "").trim();
  const sources = cfg.sources
    .filter((s): s is MarketSource => !!s && typeof s.name === "string" && typeof s.url === "string")
    .map((s) => (s.official === true && override ? { ...s, url: override } : { ...s }));
  if (sources.length === 0) return fallback;
  const def = typeof cfg.default === "string" && sources.some((s) => s.name === cfg.default) ? cfg.default : sources[0].name;
  return { default: def, sources };
}

function writeScopedFeedSources(stateDir: string, section: "templates", cfg: FeedSourcesConfig): void {
  const raw = readRawSourcesFile(stateDir);
  writeRawSourcesFile(stateDir, { ...raw, [section]: { default: cfg.default, sources: cfg.sources } });
}

function validUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`商店地址不是合法 URL: ${url}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`商店地址需为 http(s) URL: ${url}`);
  return url;
}

/** 全部市场源 + 当前默认源名(多源并存)。 */
export function listSources(stateDir: string): { default: string; sources: MarketSource[] } {
  return readSources(stateDir);
}

/** 登记/更新市场源(按名 upsert);官方源可换址但不可改名。 */
export function addSource(stateDir: string, name: string, url: string): MarketSource {
  if (!SOURCE_NAME_RE.test(name)) throw new Error(`源名不合法(小写字母/数字/._- 开头): ${name}`);
  const cfg = readSources(stateDir);
  const src: MarketSource = { name, url: validUrl(url) };
  const i = cfg.sources.findIndex((s) => s.name === name);
  if (i >= 0) cfg.sources[i] = { ...cfg.sources[i], url: src.url };
  else cfg.sources.push(src);
  writeSources(stateDir, cfg);
  return cfg.sources[i >= 0 ? i : cfg.sources.length - 1];
}

/** 移除市场源:official=重置回内置地址;移除默认源则回落 official。 */
export function removeSource(stateDir: string, name: string): boolean {
  const cfg = readSources(stateDir);
  const i = cfg.sources.findIndex((s) => s.name === name);
  if (i < 0) return false;
  if (name === "official") {
    cfg.sources[i] = { ...OFFICIAL };
  } else {
    cfg.sources.splice(i, 1);
    if (cfg.default === name) cfg.default = "official";
  }
  writeSources(stateDir, cfg);
  return true;
}

/** 设默认源(必须在册)。 */
export function setDefaultSource(stateDir: string, name: string): void {
  const cfg = readSources(stateDir);
  if (!cfg.sources.some((s) => s.name === name)) throw new Error(`未登记的市场源: ${name}(在册:${cfg.sources.map((s) => s.name).join(", ")})`);
  cfg.default = name;
  writeSources(stateDir, cfg);
}

/** 商店地址:source=源名或完整 URL(URL 直通=--from 即时换源);缺省=默认源。 */
export function marketUrl(stateDir: string, source?: string): string {
  const cfg = readSources(stateDir);
  if (!source) return cfg.sources.find((s) => s.name === cfg.default)?.url ?? DEFAULT_MARKETPLACE_URL;
  const named = cfg.sources.find((s) => s.name === source);
  if (named) return named.url;
  try {
    return validUrl(source);
  } catch {
    throw new Error(`未知市场源: ${source}(在册:${cfg.sources.map((s) => s.name).join(", ")})`);
  }
}

/** 统一多源查询(state/sources.json 共用一套多源机制 + 默认源指针;plugin 走顶层,template 走 templates 段)。 */
export function listFeedSources(stateDir: string | undefined, kind: AssetFeedKind, opts?: { defaultUrl?: string; envOverrideUrl?: string }): FeedSourcesConfig {
  if (kind === "plugin") return readSources(stateDir);
  return readScopedFeedSources(stateDir, "templates", opts?.defaultUrl ?? "", opts?.envOverrideUrl);
}

/** 统一多源登记/更新(按名 upsert,写入 state/sources.json 并保留其他资产面)。 */
export function addFeedSource(stateDir: string, kind: AssetFeedKind, name: string, url: string, opts?: { defaultUrl?: string; envOverrideUrl?: string }): MarketSource {
  if (kind === "plugin") return addSource(stateDir, name, url);
  if (!SOURCE_NAME_RE.test(name)) throw new Error(`源名不合法(小写字母/数字/._- 开头): ${name}`);
  const cfg = readScopedFeedSources(stateDir, "templates", opts?.defaultUrl ?? "", opts?.envOverrideUrl);
  const cleanUrl = validUrl(url);
  const i = cfg.sources.findIndex((s) => s.name === name);
  if (i >= 0) {
    cfg.sources[i] = { ...cfg.sources[i], url: cleanUrl, ...(name === "official" ? {} : { official: undefined }) };
  } else {
    cfg.sources.push({ name, url: cleanUrl });
  }
  writeScopedFeedSources(stateDir, "templates", cfg);
  return cfg.sources[i >= 0 ? i : cfg.sources.length - 1];
}

/** 统一多源移除:template 面存在其他源时允许彻底移除 official(保证内网零官方源);仅剩最后一个源时重置为内置缺省。 */
export function removeFeedSource(stateDir: string, kind: AssetFeedKind, name: string, opts?: { defaultUrl?: string; envOverrideUrl?: string }): boolean {
  if (kind === "plugin") return removeSource(stateDir, name);
  const cfg = readScopedFeedSources(stateDir, "templates", opts?.defaultUrl ?? "", opts?.envOverrideUrl);
  const i = cfg.sources.findIndex((s) => s.name === name);
  if (i < 0) return false;
  const fallbackUrl = (opts?.envOverrideUrl ?? "").trim() || (opts?.defaultUrl ?? "");
  if (cfg.sources.length <= 1) {
    cfg.sources = [{ name: "official", url: fallbackUrl, official: true }];
    cfg.default = "official";
  } else {
    cfg.sources.splice(i, 1);
    if (cfg.default === name) cfg.default = cfg.sources[0].name;
  }
  writeScopedFeedSources(stateDir, "templates", cfg);
  return true;
}

/** 统一设默认源(必须在册)。 */
export function setDefaultFeedSource(stateDir: string, kind: AssetFeedKind, name: string, opts?: { defaultUrl?: string; envOverrideUrl?: string }): void {
  if (kind === "plugin") {
    setDefaultSource(stateDir, name);
    return;
  }
  const cfg = readScopedFeedSources(stateDir, "templates", opts?.defaultUrl ?? "", opts?.envOverrideUrl);
  if (!cfg.sources.some((s) => s.name === name)) throw new Error(`未登记的模板源: ${name}(在册:${cfg.sources.map((s) => s.name).join(", ")})`);
  cfg.default = name;
  writeScopedFeedSources(stateDir, "templates", cfg);
}

/** 统一解析源地址:from=源名或完整 URL(直通);缺省=当前默认源。 */
export function feedSourceUrl(stateDir: string | undefined, kind: AssetFeedKind, from?: string, opts?: { defaultUrl?: string; envOverrideUrl?: string }): string {
  if (kind === "plugin") return marketUrl(stateDir ?? "", from);
  const cfg = readScopedFeedSources(stateDir, "templates", opts?.defaultUrl ?? "", opts?.envOverrideUrl);
  if (!from) return cfg.sources.find((s) => s.name === cfg.default)?.url ?? ((opts?.envOverrideUrl ?? "").trim() || (opts?.defaultUrl ?? ""));
  const named = cfg.sources.find((s) => s.name === from);
  if (named) return named.url;
  try {
    return validUrl(from);
  } catch {
    throw new Error(`未知模板源: ${from}(在册:${cfg.sources.map((s) => s.name).join(", ")})`);
  }
}

/** 统一逐源探活(多源并存:逐个拉取索引 JSON 并报告 ok/count/error/latencyMs,单源故障不拖垮其余)。 */
export async function probeFeedSources(
  stateDir: string | undefined,
  kind: AssetFeedKind,
  opts?: {
    from?: string;
    defaultUrl?: string;
    envOverrideUrl?: string;
    limits?: FetchLimits;
    countOf?: (raw: unknown) => number;
  },
): Promise<AssetFeedProbeResult[]> {
  const cfg = listFeedSources(stateDir, kind, { defaultUrl: opts?.defaultUrl, envOverrideUrl: opts?.envOverrideUrl });
  const targets: { name: string; url: string; isDefault: boolean; official: boolean }[] = opts?.from
    ? (() => {
        const named = cfg.sources.find((s) => s.name === opts.from);
        if (named) return [{ name: named.name, url: named.url, isDefault: named.name === cfg.default, official: !!named.official }];
        const url = feedSourceUrl(stateDir, kind, opts.from, { defaultUrl: opts.defaultUrl, envOverrideUrl: opts.envOverrideUrl });
        return [{ name: "(url)", url, isDefault: false, official: false }];
      })()
    : cfg.sources.map((s) => ({ name: s.name, url: s.url, isDefault: s.name === cfg.default, official: !!s.official }));

  const defaultCount = (raw: unknown): number => {
    if (!raw || typeof raw !== "object") throw new Error("索引不是合法 JSON 对象");
    const obj = raw as Record<string, unknown>;
    if (kind === "plugin") {
      if (!Array.isArray(obj.plugins)) throw new Error("市场索引缺 plugins 数组");
      return obj.plugins.length;
    }
    const t = obj.templates;
    if (Array.isArray(t)) return t.length;
    if (t && typeof t === "object") return Object.keys(t as Record<string, unknown>).length;
    throw new Error("模板源索引缺 templates 字段");
  };
  const countFn = opts?.countOf ?? defaultCount;
  const results: AssetFeedProbeResult[] = [];
  for (const s of targets) {
    const t0 = Date.now();
    try {
      const raw = JSON.parse((await fetchBytes(s.url, opts?.limits)).toString("utf8")) as unknown;
      const count = countFn(raw);
      results.push({ ...s, ok: true, count, latencyMs: Date.now() - t0 });
    } catch (e) {
      results.push({ ...s, ok: false, error: String((e as Error)?.message ?? e).slice(0, 160), latencyMs: Date.now() - t0 });
    }
  }
  return results;
}

/** 兼容旧面:url=登记 custom 源并设默认;null=回官方内置。 */
export function setMarketUrl(stateDir: string, url: string | null): string {
  if (url === null) {
    removeSource(stateDir, "custom");
    const cfg = readSources(stateDir);
    if (cfg.sources.some((s) => s.name === "official")) setDefaultSource(stateDir, "official");
    return DEFAULT_MARKETPLACE_URL;
  }
  addSource(stateDir, "custom", url);
  setDefaultSource(stateDir, "custom");
  return url;
}

/** 插件名:普通名或 `@scope/name` 命名空间(官方前缀 `@cospi/`);文件名=scope 保留的相对路径。 */
const NAME_RE = /^(@[a-z0-9][a-z0-9._-]{0,31}\/)?[a-z0-9][a-z0-9._-]{0,31}$/;

/** 插件名 → 扁平命名空间段(`@a/b` → `a__b`):pi 扩展落位目录/文件名不得含 `/`。 */
export function flatPluginSegment(plugin: string): string {
  return plugin.replace(/^@/, "").replace(/\//g, "__");
}

/** 插件配套 pi 扩展的落位根(`<stateDir>/pi-extensions/<插件段>`);卸载/升级联动清理用。 */
export function pluginExtDir(stateDir: string, plugin: string): string {
  return join(stateDir, "pi-extensions", flatPluginSegment(plugin));
}

function readEntries(stateDir: string): PluginEntry[] {
  try {
    return JSON.parse(readFileSync(join(stateDir, "plugins.json"), "utf8")) as PluginEntry[];
  } catch {
    return [];
  }
}

function writeEntries(stateDir: string, entries: PluginEntry[]): void {
  mkdirSync(stateDir, { recursive: true });
  const tmp = join(stateDir, "plugins.json.tmp");
  writeFileSync(tmp, JSON.stringify(entries, null, 2));
  renameSync(tmp, join(stateDir, "plugins.json"));
}

/**
 * 插件文件的登记路径:相对 state 目录父级的 `<basename>/plugins/<file>`。
 * PluginHost 按 `resolve(stateDir, "..", module)` 解析——跟着 state 目录走,
 * 备份还原/换机迁移后仍然装载得出来(目录名须保持一致,restore 有同名校验)。
 */
function modulePathFor(stateDir: string, file: string): string {
  return join(basename(stateDir), "plugins", file);
}

/** 插件文件=scope 保留的相对路径(`@a/foo` → `@a/foo.ts`):同名不同 scope 落不同文件,互不撞。 */
function fileOf(name: string): string {
  return `${name}.ts`;
}

/** 登记 module(`<stateBasename>/plugins/<rel>` 或绝对路径)→ plugins/ 下相对段;不含 plugins 段=按文件名容错。 */
function relOfModule(module: string): string {
  const parts = module.split(/[\\/]/);
  const i = parts.lastIndexOf("plugins");
  return i >= 0 ? parts.slice(i + 1).join("/") : parts[parts.length - 1] ?? module;
}

/** 条目对应的已装文件(兼容读路径):新安装=scope 保留路径;旧 flat 安装(去 scope 文件名)仍解析得到。 */
function installedFile(stateDir: string, entry: PluginEntry): string | undefined {
  const rel = relOfModule(entry.module);
  const scoped = join(stateDir, "plugins", rel);
  if (existsSync(scoped)) return scoped;
  const flat = join(stateDir, "plugins", basename(entry.module));
  return rel === basename(entry.module) ? undefined : existsSync(flat) ? flat : undefined;
}

export function listPlugins(stateDir: string): (PluginEntry & { installed: boolean })[] {
  return readEntries(stateDir).map((e) => ({ ...e, installed: installedFile(stateDir, e) !== undefined }));
}

export function setEnabled(stateDir: string, name: string, enabled: boolean): boolean {
  const entries = readEntries(stateDir);
  const hit = entries.find((e) => e.name === name);
  if (!hit) return false;
  hit.enabled = enabled;
  writeEntries(stateDir, entries);
  return true;
}

/** 卸载:登记移除;文件只删 `<stateDir>/plugins/` 与配套 pi 扩展落位目录下的(仓库内置插件的文件永不动)。 */
export function removePlugin(stateDir: string, name: string): { removed: boolean; fileRemoved: boolean; extRemoved: boolean } {
  const entries = readEntries(stateDir);
  const idx = entries.findIndex((e) => e.name === name);
  if (idx < 0) return { removed: false, fileRemoved: false, extRemoved: false };
  const [gone] = entries.splice(idx, 1);
  writeEntries(stateDir, entries);
  // 只删本条登记的精确路径(scope 保留,兼容旧 flat):绝不误删他 scope 同名文件。
  const file = installedFile(stateDir, gone);
  let fileRemoved = false;
  if (file) {
    rmSync(file);
    fileRemoved = true;
  }
  // issue#49 安装/卸载联动:配套 pi 扩展落位目录随插件清理(下一票不再进物化集合)。
  const extDir = pluginExtDir(stateDir, name);
  const extRemoved = existsSync(extDir);
  if (extRemoved) rmSync(extDir, { recursive: true, force: true });
  return { removed: true, fileRemoved, extRemoved };
}

function upsertEntry(stateDir: string, entry: PluginEntry): void {
  const entries = readEntries(stateDir).filter((e) => e.name !== entry.name);
  entries.push(entry);
  writeEntries(stateDir, entries);
}

/** issue#101:本地文件里的 env 声明(`env: [{ name, scope?, required?, desc, secret? }]`)随安装登记。 */
function parseEnvDecl(text: string): PluginEnvDecl[] {
  const block = /\benv\s*:\s*\[([\s\S]*?)\]/.exec(text)?.[1];
  if (!block) return [];
  const out: PluginEnvDecl[] = [];
  for (const chunk of block.match(/\{[^}]*\}/g) ?? []) {
    const name = /\bname\s*:\s*["']([^"']+)["']/.exec(chunk)?.[1];
    if (!name) continue;
    const decl: PluginEnvDecl = { name, desc: /\bdesc\s*:\s*["']([^"']*)["']/.exec(chunk)?.[1] ?? "" };
    const scope = /\bscope\s*:\s*["']?(private|shared)["']?/.exec(chunk)?.[1];
    if (scope === "shared" || scope === "private") decl.scope = scope;
    if (/\brequired\s*:\s*true\b/.test(chunk)) decl.required = true;
    if (/\bsecret\s*:\s*true\b/.test(chunk)) decl.secret = true;
    out.push(decl);
  }
  return out;
}

/** issue#75/#101:本地文件里的声明(requires_host/min_core_version/manifest_version/env)随安装登记——与 inspectPlugin 同一口径。 */
function parseHostDecl(text: string): HostDecl {
  const raw = /requires_host\s*:\s*\[([^\]]*)\]/.exec(text)?.[1] ?? "";
  const host = raw.split(",").map((s) => s.trim().replace(/['"]/g, "")).filter(Boolean);
  const min = /min_core_version\s*:\s*["']([^"']+)["']/.exec(text)?.[1];
  const manifest = Number(/manifest_version\s*:\s*(\d+)/.exec(text)?.[1] ?? NaN);
  const env = parseEnvDecl(text);
  return {
    ...(host.length ? { requires_host: host } : {}),
    ...(min ? { min_core_version: min } : {}),
    ...(Number.isFinite(manifest) ? { manifest_version: manifest } : {}),
    ...(env.length ? { env } : {}),
  };
}

function installFile(stateDir: string, name: string, srcPath: string, content: Buffer, permissions: string[], source: PluginSource, piExts?: PiExtensionMeta[], decl: HostDecl = {}): PluginEntry {
  if (!NAME_RE.test(name)) throw new Error(`非法插件名: ${name}`);
  if (!permissions.length) console.warn(`cospi: 插件 ${name} permissions 为空=全部能力默认拒绝(防呆);需要 api.trigger/api.wiki 等请手编 .cospi/plugins.json 该条目(issue#9 P3)`);
  const dir = join(stateDir, "plugins");
  const rel = fileOf(name); // scope 保留:`@a/foo` → `@a/foo.ts`
  const dest = join(dir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  // 暂存 → 原子切换(同目录 rename);切换前把旧版留底 plugins/.versions/(升级失败/断网可回滚)。
  const tmp = `${dest}.staging`;
  writeFileSync(tmp, content);
  if (existsSync(dest)) {
    const oldVer = readEntries(stateDir).find((e) => e.name === name)?.source?.version ?? `prev-${Date.now()}`;
    const backup = join(dir, ".versions", `${rel}.bak-${oldVer}`);
    mkdirSync(dirname(backup), { recursive: true });
    copyFileSync(dest, backup);
  }
  renameSync(tmp, dest);
  const entry: PluginEntry = {
    module: modulePathFor(stateDir, rel),
    name,
    enabled: true,
    permissions: [...permissions],
    ...(piExts && piExts.length > 0 ? { pi_extensions: piExts } : {}),
    ...(decl.requires_host?.length ? { requires_host: decl.requires_host } : {}),
    ...(decl.min_core_version ? { min_core_version: decl.min_core_version } : {}),
    ...(decl.manifest_version !== undefined ? { manifest_version: decl.manifest_version } : {}),
    ...(decl.env?.length ? { env: decl.env } : {}),
    source: { ...source, ref: source.ref || srcPath },
  };
  upsertEntry(stateDir, entry);
  return entry;
}

/** 下载显式上限:超时(缺省 30s)与包体大小(缺省 10MB);超限即拒(fail-closed),不缓冲整包再查。 */
export interface FetchLimits {
  timeoutMs?: number;
  maxBytes?: number;
}
const FETCH_TIMEOUT_MS = 30_000;
const FETCH_MAX_BYTES = 10 * 1024 * 1024;

async function fetchBytes(url: string, limits?: FetchLimits): Promise<Buffer> {
  const timeoutMs = limits?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = limits?.maxBytes ?? FETCH_MAX_BYTES;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`拉取失败 ${res.status}: ${url}`);
    const chunks: Buffer[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          throw new Error(`包体超限(>${maxBytes} 字节): ${url}`);
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks);
  } catch (e) {
    if ((e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError") throw new Error(`拉取超时(${timeoutMs}ms): ${url}`);
    throw e;
  }
}



/** 商店目录:--from 可给源名或 URL;缺省=默认源。 */
export async function listMarketplace(opts: { stateDir: string; from?: string; limits?: FetchLimits }): Promise<{ url: string; source: string; isDefault: boolean; plugins: MarketplacePlugin[] }> {
  const cfg = readSources(opts.stateDir);
  const named = opts.from && cfg.sources.some((s) => s.name === opts.from);
  const url = marketUrl(opts.stateDir, opts.from);
  const index = JSON.parse((await fetchBytes(url, opts.limits)).toString("utf8")) as MarketplaceIndex;
  return { url, source: named ? (opts.from as string) : opts.from ? "(url)" : cfg.default, isDefault: url === DEFAULT_MARKETPLACE_URL, plugins: index.plugins ?? [] };
}

/** 全源合并目录(多源并存):每条目标 source;同名条目默认源优先;单源故障不拖垮其余。 */
export async function listMarketplaceAll(opts: { stateDir: string; limits?: FetchLimits }): Promise<{
  sources: { name: string; url: string; ok: boolean; error?: string }[];
  plugins: (MarketplacePlugin & { source: string })[];
}> {
  const cfg = readSources(opts.stateDir);
  const sources: { name: string; url: string; ok: boolean; error?: string }[] = [];
  const seen = new Map<string, MarketplacePlugin & { source: string }>();
  for (const s of cfg.sources) {
    try {
      const index = JSON.parse((await fetchBytes(s.url, opts.limits)).toString("utf8")) as MarketplaceIndex;
      for (const p of index.plugins ?? []) {
        const prev = seen.get(p.name);
        if (!prev || s.name === cfg.default) seen.set(p.name, { ...p, source: s.name });
      }
      sources.push({ name: s.name, url: s.url, ok: true });
    } catch (e) {
      sources.push({ name: s.name, url: s.url, ok: false, error: String((e as Error)?.message ?? e).slice(0, 120) });
    }
  }
  return { sources, plugins: [...seen.values()] };
}

/** 市场寻源:from=源名/URL 只查该处;否则默认源优先、其余在册源依次找,先命中先返回(多源并存,单源故障不拖垮)。
 *
 * `degraded` = 因拉取失败被跳过的源(issue#287)。回落**必须留痕**:静默回落 = 用户配了内网源却打到官方源,
 * 而输出上看不出区别 ⇒ 调用方要把「实际取自哪个源 + 哪些源读失败」写进 warnings,不能只 `continue`。 */
async function findOnMarket(opts: { stateDir?: string; spec: string; from?: string; limits?: FetchLimits }): Promise<{ hit: MarketplacePlugin; market: string; source: string; defaultSource: string; degraded: { name: string; error: string }[] }> {
  const cfg = readSources(opts.stateDir);
  const order = opts.from ? [{ name: opts.from, url: marketUrl(opts.stateDir ?? "", opts.from) }] : [...cfg.sources.filter((s) => s.name === cfg.default), ...cfg.sources.filter((s) => s.name !== cfg.default)];
  const degraded: { name: string; error: string }[] = [];
  for (const s of order) {
    let index: MarketplaceIndex;
    try {
      index = JSON.parse((await fetchBytes(s.url, opts.limits)).toString("utf8")) as MarketplaceIndex;
    } catch (e) {
      if (opts.from) throw e; // 显式指定的源拉不到=明确报错
      degraded.push({ name: s.name, error: String((e as Error)?.message ?? e).slice(0, 120) });
      continue;
    }
    const hit = index.plugins?.find((p) => p.name === opts.spec);
    if (hit) return { hit, market: s.url, source: s.name, defaultSource: cfg.default, degraded };
  }
  throw new Error(`在册市场(${order.map((s) => s.name).join(", ")})都没有插件: ${opts.spec}`);
}

export interface InstallResult {
  entry: PluginEntry;
  path: string;
  warnings: string[];
}

/**
 * 安装:spec=本地 .ts 文件 / 本地目录(批量) / 市场插件名(from 换源,缺省=当前商店地址)。
 * 市场条目带 sha256 时校验;重装同名=升级覆盖(旧版留 plugins/.versions/ 可回滚)。
 * 市场条目无 sha256:全新安装可放行(带警告),自动升级硬拒——换掉旧文件必须能验来源完整性。
 */
export async function installPlugin(opts: { stateDir: string; spec: string; from?: string; limits?: FetchLimits }): Promise<InstallResult[]> {
  const { stateDir, spec, from, limits } = opts;
  const out: InstallResult[] = [];
  const warnings: string[] = [];

  // ① 本地文件/目录
  if (existsSync(spec)) {
    if (!statSync(spec).isDirectory()) {
      const name = basename(spec).replace(/\.ts$/, "");
      const entry = installFile(stateDir, name, spec, readFileSync(spec), [], { kind: "local", ref: spec }, undefined, parseHostDecl(readFileSync(spec, "utf8")));
      out.push({ entry, path: join(stateDir, "plugins", fileOf(name)), warnings });
      return out;
    }
    const files = readdirSync(spec).filter((f) => f.endsWith(".ts"));
    if (!files.length) throw new Error(`目录里没有 .ts 插件: ${spec}`);
    for (const f of files) {
      const name = f.replace(/\.ts$/, "");
      const entry = installFile(stateDir, name, join(spec, f), readFileSync(join(spec, f)), [], { kind: "local", ref: join(spec, f) }, undefined, parseHostDecl(readFileSync(join(spec, f), "utf8")));
      out.push({ entry, path: join(stateDir, "plugins", fileOf(name)), warnings });
    }
    return out;
  }

  // ② 市场:from=源名/URL 直查;否则默认源优先、其余在册源依次找(多源并存)
  if (!from && PATH_SPEC_RE.test(spec)) throw new Error(`本地路径不存在:${spec}`);
  const found = await findOnMarket({ stateDir, spec, from, limits });
  const { hit, market } = found;
  // issue#287:回落不是静默的 —— 被跳过的源与真正取到的源都要出现在输出上(CLI 与面板都渲染 warnings)。
  if (found.degraded.length) {
    warnings.push(`市场源降级:${found.degraded.map((d) => `${d.name} 拉取失败(${d.error})`).join("、")};本次实际取自 ${found.source}(配置默认源 = ${found.defaultSource},本次**没有**从它取到)`);
  }
  const fileUrl = hit.entry ?? (hit.file ? new URL(hit.file, market).href : undefined);
  if (!fileUrl) throw new Error(`市场条目缺 entry/file: ${spec}`);
  const bytes = await fetchBytes(fileUrl, limits);
  if (hit.sha256) {
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== hit.sha256) throw new Error(`sha256 不匹配:期望 ${hit.sha256.slice(0, 12)}…,实得 ${got.slice(0, 12)}…(拒绝安装)`);
    warnings.push("sha256 校验通过");
  } else {
    warnings.push("市场条目无 sha256:未做完整性校验(全新安装放行 = 由你自行判断来源可信;同名再装不接受无 sha256 条目,会直接拒绝)");
    // 无 sha256 只许全新安装:升级=换掉旧文件,来源完整性不可验就不许自动换(留旧版继续跑)。
    const prior = readEntries(stateDir).find((e) => e.name === hit.name);
    if (prior) throw new Error(`市场条目无 sha256:拒绝自动升级 ${hit.name}(已装 ${prior.source?.version ?? "未知版本"};请用带 sha256 的市场条目)`);
  }
  // issue#49/#51:配套 pi 扩展安装两段式(sha256 有则必验,不匹配拒装;无 sha256 带警告放行,同主文件口径)。
  // ① 先全量下载 + 名称/完整性校验进内存——任一不过=整体拒装零残留(绝不边下边写留半截);
  // ② 主文件落位成功后清空旧落位目录(升级移除的旧扩展文件一并消失)再一次性写入。
  // 落位名收口面按 `<插件段>__<名>` 命名空间合成。
  const pending: { name: string; bytes: Buffer; sha256?: string }[] = [];
  for (const meta of hit.pi_extensions ?? []) {
    if (!isFlatName(meta.name)) throw new Error(`pi 扩展名不合法(扁平名 ^[a-z0-9][a-z0-9._-]{0,63}$): ${meta.name}`);
    const extUrl = new URL(meta.file, market).href;
    const extBytes = await fetchBytes(extUrl, limits);
    if (meta.sha256) {
      const got = createHash("sha256").update(extBytes).digest("hex");
      if (got !== meta.sha256) throw new Error(`pi 扩展 ${meta.name} sha256 不匹配:期望 ${meta.sha256.slice(0, 12)}…,实得 ${got.slice(0, 12)}…(拒绝安装)`);
    } else {
      warnings.push(`pi 扩展 ${meta.name} 无 sha256:未做完整性校验`);
    }
    pending.push({ name: meta.name, bytes: extBytes, ...(meta.sha256 ? { sha256: meta.sha256 } : {}) });
  }
  const piMeta: PiExtensionMeta[] = pending.map((p) => ({
    name: p.name,
    file: join("pi-extensions", flatPluginSegment(hit.name), `${p.name}.ts`),
    ...(p.sha256 ? { sha256: p.sha256 } : {}),
  }));
  const entry = installFile(stateDir, hit.name, fileUrl, bytes, hit.permissions ?? [], {
    kind: "marketplace",
    ref: market,
    version: hit.version,
  }, piMeta, { requires_host: hit.requires_host, min_core_version: hit.min_core_version, manifest_version: hit.manifest_version, env: hit.env });
  const extDir = pluginExtDir(stateDir, hit.name);
  rmSync(extDir, { recursive: true, force: true }); // 升级清理:旧版本落位(含已移除扩展)整体作废
  if (pending.length > 0) {
    mkdirSync(extDir, { recursive: true });
    for (const p of pending) {
      writeFileSync(join(extDir, `${p.name}.ts`), p.bytes);
      warnings.push(`pi 扩展落位: ${join("pi-extensions", flatPluginSegment(hit.name), `${p.name}.ts`)}`);
    }
  }
  if (hit.description) warnings.push(`${hit.name} ${hit.version ?? ""}: ${hit.description}`);
  out.push({ entry, path: join(stateDir, "plugins", fileOf(hit.name)), warnings });
  return out;
}

// ---- issue#121 插件升级机制(magpie bundle 语义:version=变更标识/同版本 no-op/缺目标=跳过+告警不崩) ----
// 词表钉死不许混:version=插件自身版本(变更标识,semver 或内容 hash,安装器只做等值比较);
// manifest_version=清单格式版本(装载闸,issue#75)。二者字段严格分工。

export type UpgradeAction = "no-op" | "upgrade" | "downgrade";

/** issue#121 版本比对:同=变更标识等值(magpie no-op);双方 semver 可排序→升/降;否则不可排序=按变更升级。 */
export function upgradeAction(current: string | undefined, target: string | undefined): UpgradeAction {
  if ((current ?? "") === (target ?? "")) return "no-op";
  const sem = (v: string): [number, number, number] | null => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v.trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = current ? sem(current) : null;
  const b = target ? sem(target) : null;
  if (a && b) {
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? "upgrade" : "downgrade";
    }
    return "no-op";
  }
  return "upgrade"; // hash 形变更标识不可排序:不等即变更(等值仍 no-op)
}

export interface OutdatedRow {
  name: string;
  current: string | null;
  latest: string | null;
  action: UpgradeAction;
  summary: string | null;
}

/** issue#121 outdated 检测:对照市场元数据列可升级清单(名/当前/最新/变更摘要);市场缺条目=跳过+告警不崩(magpie 语义)。 */
export async function outdatedPlugins(opts: { stateDir: string; from?: string; limits?: FetchLimits }): Promise<{ rows: OutdatedRow[]; warnings: string[] }> {
  const warnings: string[] = [];
  const rows: OutdatedRow[] = [];
  for (const e of readEntries(opts.stateDir)) {
    if (!e.name) continue;
    let hit: MarketplacePlugin;
    try {
      hit = (await findOnMarket({ stateDir: opts.stateDir, spec: e.name, from: opts.from, limits: opts.limits })).hit;
    } catch {
      warnings.push(`${e.name}: 市场查不到/不可达,跳过(告警不崩)`);
      continue;
    }
    const current = e.source?.version ?? null;
    const latest = hit.version ?? null;
    const action = upgradeAction(current ?? undefined, latest ?? undefined);
    if (action !== "no-op") rows.push({ name: e.name, current, latest, action, summary: hit.description ?? null });
  }
  return { rows, warnings };
}

export interface UpgradeResult {
  name: string;
  action: "no-op" | "upgraded" | "downgraded";
  from: string | null;
  to: string | null;
  warnings: string[];
}

/**
 * issue#121 插件升级(三保):
 * ① 配置保留:用户配置面(permissions/enabled/env)升级不覆盖(managed.json 纪律),声明面随市场更新;
 * ② 快照回滚:升级前旧文件留底,坏包/装载失败自动回滚旧版照常跑;
 * ③ 热重载单例:reload 钩子每次升级至多一次(不双投递),no-op 零动作零重载。
 * 版本语义(magpie):同版本 no-op;低→升级;高→降级拒(allowDowngrade 缺省 false=fail-closed,--force+人批才过)。
 */
export async function upgradePlugin(opts: {
  stateDir: string;
  name: string;
  from?: string;
  limits?: FetchLimits;
  /** 降级放行(=CLI --force + 人批后传入);缺省拒(fail-closed)。 */
  allowDowngrade?: boolean;
  /** 热重载钩子(宿主 daemon reload 单例语义;false=装载失败→自动回滚)。 */
  reload?: () => boolean | Promise<boolean>;
  /** 升级留痕钩子(plugin.upgraded from→to;引擎侧接域事件)。 */
  onUpgraded?: (info: { name: string; from: string | null; to: string | null }) => void;
}): Promise<UpgradeResult> {
  const warnings: string[] = [];
  const prior = readEntries(opts.stateDir).find((e) => e.name === opts.name);
  if (!prior) throw new Error(`未安装:${opts.name}(先 cospi plugin install ${opts.name})`);
  const from = prior.source?.version ?? null;
  const found = await findOnMarket({ stateDir: opts.stateDir, spec: opts.name, from: opts.from, limits: opts.limits });
  const hit = found.hit;
  // issue#287:升级路径同样要报出「实际取自哪个源」—— 升级换的是正在跑的文件,来源与配置不符比首装更该显眼。
  if (found.degraded.length) {
    warnings.push(`市场源降级:${found.degraded.map((d) => `${d.name} 拉取失败(${d.error})`).join("、")};本次实际取自 ${found.source}(配置默认源 = ${found.defaultSource},本次**没有**从它取到)`);
  }
  const to = hit.version ?? null;
  const action = upgradeAction(from ?? undefined, to ?? undefined);
  if (action === "no-op") {
    return { name: opts.name, action: "no-op", from, to, warnings: [...warnings, `同版本 ${from ?? "无版本号"}:no-op(零动作,不覆盖不重载)`] };
  }
  if (action === "downgrade" && !opts.allowDowngrade) {
    throw new Error(`降级拒:${opts.name} ${from ?? "无版本号"} → ${to ?? "无版本号"}(--force + 人批才许降级)`);
  }
  // ② 快照:升级前旧文件留底(失败回滚)
  const dest = join(opts.stateDir, "plugins", fileOf(opts.name));
  const snapshot = `${dest}.bak-upgrade`;
  if (existsSync(dest)) copyFileSync(dest, snapshot);
  try {
    const fileUrl = hit.entry ?? (hit.file ? new URL(hit.file, found.market).href : undefined);
    if (!fileUrl) throw new Error(`市场条目缺 entry/file: ${opts.name}`);
    const bytes = await fetchBytes(fileUrl, opts.limits);
    if (hit.sha256) {
      const got = createHash("sha256").update(bytes).digest("hex");
      if (got !== hit.sha256) throw new Error(`sha256 不匹配:期望 ${hit.sha256.slice(0, 12)}…,实得 ${got.slice(0, 12)}…(拒绝升级)`);
    } else {
      warnings.push("市场条目无 sha256:未做完整性校验(手动 `cospi plugin upgrade` 放行;自动升级路径一律拒绝 ⇒ 本条**不表示**可放心升级)");
    }
    // ① 配置保留:permissions/enabled/env 取用户配置面(不被市场覆盖),声明面(requires_host/min_core_version/manifest_version)随市场更新。
    const entry = installFile(opts.stateDir, opts.name, fileUrl, bytes, prior.permissions ?? [], {
      kind: "marketplace", ref: found.market, version: hit.version,
    }, undefined, { requires_host: hit.requires_host, min_core_version: hit.min_core_version, manifest_version: hit.manifest_version, env: hit.env });
    // 用户配置面=permissions(授予)+enabled(启停);env/requires_host 等属声明面,随版本更新(值在 env_kv,升级不动)。
    upsertEntry(opts.stateDir, {
      ...entry,
      enabled: prior.enabled ?? true,
    });
  } catch (e) {
    if (existsSync(snapshot)) {
      copyFileSync(snapshot, dest);
      rmSync(snapshot, { force: true });
    }
    throw new Error(`升级失败已自动回滚旧版(${from ?? "无版本号"})照常跑:${(e as Error).message}`);
  }
  // ③ 热重载单例:每次升级至多一次;装载失败=回滚旧版再恢复
  const reloaded = opts.reload ? await opts.reload() : true;
  if (!reloaded) {
    if (existsSync(snapshot)) {
      copyFileSync(snapshot, dest);
      rmSync(snapshot, { force: true });
      upsertEntry(opts.stateDir, prior);
    }
    await opts.reload?.();
    throw new Error(`升级后装载失败:已自动回滚旧版(${from ?? "无版本号"})照常跑`);
  }
  if (existsSync(snapshot)) rmSync(snapshot, { force: true });
  opts.onUpgraded?.({ name: opts.name, from, to });
  return {
    name: opts.name,
    action: action === "downgrade" ? "downgraded" : "upgraded",
    from, to, warnings,
  };
}

/** 只看不装:市场条目或本地文件的元信息(权限/版本/来源 + 会注入的 pi 扩展,issue#49)。 */
export interface InspectResult extends HostDecl {
  name: string;
  version?: string;
  description?: string;
  permissions: string[];
  source: string;
  /** 该插件会注入的 pi 扩展(市场元数据 + 本地文件里 api.piExtension 声明名)。 */
  pi_extensions: { name: string; file?: string; sha256?: string }[];
}

export async function inspectPlugin(opts: { spec: string; from?: string; stateDir?: string; limits?: FetchLimits }): Promise<InspectResult> {
  const { spec, from, stateDir, limits } = opts;
  if (existsSync(spec)) {
    const text = readFileSync(spec, "utf8");
    const perms = /permissions\s*:\s*\[([^\]]*)\]/.exec(text)?.[1] ?? "";
    // 本地文件:扫描 api.piExtension({… name: "x" …}) 声明名(安装前展示注入面)
    const declared = [...text.matchAll(/piExtension\s*\(\s*\{[^}]*?name:\s*["']([^"']+)["']/g)].map((m) => ({ name: m[1] }));
    return {
      name: basename(spec).replace(/\.ts$/, ""),
      permissions: perms.split(",").map((s) => s.trim().replace(/['"]/g, "")).filter(Boolean),
      source: `local: ${spec}`,
      pi_extensions: declared,
      ...parseHostDecl(text),
    };
  }
  if (!from && PATH_SPEC_RE.test(spec)) throw new Error(`本地路径不存在:${spec}`);
  const { hit, market } = await findOnMarket({ stateDir, spec, from, limits });
  return {
    name: hit.name,
    version: hit.version,
    description: hit.description,
    permissions: hit.permissions ?? [],
    source: `marketplace: ${market}`,
    pi_extensions: (hit.pi_extensions ?? []).map((m) => ({ name: m.name, file: m.file, ...(m.sha256 ? { sha256: m.sha256 } : {}) })),
    ...(hit.requires_host?.length ? { requires_host: hit.requires_host } : {}),
    ...(hit.min_core_version ? { min_core_version: hit.min_core_version } : {}),
    ...(hit.manifest_version !== undefined ? { manifest_version: hit.manifest_version } : {}),
    ...(hit.transport ? { transport: hit.transport } : {}),
    ...(hit.env?.length ? { env: hit.env } : {}),
  };
}
