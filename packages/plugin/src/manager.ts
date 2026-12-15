import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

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

export interface PluginEntry {
  module: string;
  name?: string;
  enabled?: boolean;
  permissions?: string[];
  config?: unknown;
  requires?: string[];
  /** 管理器附加的溯源字段(PluginHost 忽略) */
  source?: PluginSource;
}

export interface MarketplacePlugin {
  name: string;
  version?: string;
  description?: string;
  permissions: string[];
  entry?: string;
  file?: string;
  sha256?: string;
  author?: string;
}

export interface MarketplaceIndex {
  name?: string;
  plugins: MarketplacePlugin[];
}

/** 内置官方插件市场;state/market.json 的 url 可切换(面板/CLI 均可改),url=null 回到内置。 */
export const DEFAULT_MARKETPLACE_URL = "https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json";

/** 本地路径形 spec(不存在时报"路径不存在",而不是去市场里找):文件名/相对/绝对/家目录/Windows 路径。 */
const PATH_SPEC_RE = /^(?:[./~]|[A-Za-z]:)|\.ts$|\\/;

/** 当前商店地址:state/market.json 优先,缺失/损坏=回到内置官方市场。 */
export function marketUrl(stateDir: string): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(stateDir, "market.json"), "utf8"));
    if (raw && typeof raw === "object" && "url" in raw && typeof raw.url === "string" && raw.url) return raw.url;
  } catch {
    // 缺失或损坏即回内置:这里取默认值,不做校验(校验在 setMarketUrl)
  }
  return DEFAULT_MARKETPLACE_URL;
}

/** 切换商店地址:url=null 回到内置;落 state/market.json(随 state 备份/迁移)。 */
export function setMarketUrl(stateDir: string, url: string | null): string {
  const file = join(stateDir, "market.json");
  if (url === null) {
    rmSync(file, { force: true });
    return DEFAULT_MARKETPLACE_URL;
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`商店地址不是合法 URL: ${url}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`商店地址需为 http(s) URL: ${url}`);
  mkdirSync(stateDir, { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ url }, null, 2));
  renameSync(tmp, file);
  return url;
}

/** 插件名:普通名或 `@scope/name` 命名空间(官方前缀 `@cospi/`);文件名=scope 保留的相对路径。 */
const NAME_RE = /^(@[a-z0-9][a-z0-9._-]{0,31}\/)?[a-z0-9][a-z0-9._-]{0,31}$/;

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

/** 卸载:登记移除;文件只删 `<stateDir>/plugins/` 下的(仓库内置插件的文件永不动)。 */
export function removePlugin(stateDir: string, name: string): { removed: boolean; fileRemoved: boolean } {
  const entries = readEntries(stateDir);
  const idx = entries.findIndex((e) => e.name === name);
  if (idx < 0) return { removed: false, fileRemoved: false };
  const [gone] = entries.splice(idx, 1);
  writeEntries(stateDir, entries);
  // 只删本条登记的精确路径(scope 保留,兼容旧 flat):绝不误删他 scope 同名文件。
  const file = installedFile(stateDir, gone);
  let fileRemoved = false;
  if (file) {
    rmSync(file);
    fileRemoved = true;
  }
  return { removed: true, fileRemoved };
}

function upsertEntry(stateDir: string, entry: PluginEntry): void {
  const entries = readEntries(stateDir).filter((e) => e.name !== entry.name);
  entries.push(entry);
  writeEntries(stateDir, entries);
}

function installFile(stateDir: string, name: string, srcPath: string, content: Buffer, permissions: string[], source: PluginSource): PluginEntry {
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
/** 商店目录:拉当前商店(--from 即时换源)的 marketplace.json,供 CLI/面板陈列。 */
  const url = opts.from ?? marketUrl(opts.stateDir);
  return { url, isDefault: url === DEFAULT_MARKETPLACE_URL, plugins: index.plugins ?? [] };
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
      const entry = installFile(stateDir, name, spec, readFileSync(spec), [], { kind: "local", ref: spec });
      out.push({ entry, path: join(stateDir, "plugins", fileOf(name)), warnings });
      return out;
    }
    const files = readdirSync(spec).filter((f) => f.endsWith(".ts"));
    if (!files.length) throw new Error(`目录里没有 .ts 插件: ${spec}`);
    for (const f of files) {
      const name = f.replace(/\.ts$/, "");
      const entry = installFile(stateDir, name, join(spec, f), readFileSync(join(spec, f)), [], { kind: "local", ref: join(spec, f) });
      out.push({ entry, path: join(stateDir, "plugins", fileOf(name)), warnings });
    }
    return out;
  }

  // ② 市场:显式 from 优先,缺省走当前商店(内置官方市场;state/market.json 可切换)
  if (!from && PATH_SPEC_RE.test(spec)) throw new Error(`本地路径不存在:${spec}`);
  const market = from ?? marketUrl(stateDir);
  const index = JSON.parse((await fetchBytes(market)).toString("utf8")) as MarketplaceIndex;
  const hit = index.plugins?.find((p) => p.name === spec);
  if (!hit) throw new Error(`市场 ${index.name ?? market} 里没有插件: ${spec}(有:${(index.plugins ?? []).map((p) => p.name).join(", ") || "空"})`);
  const fileUrl = hit.entry ?? (hit.file ? new URL(hit.file, market).href : undefined);
  if (!fileUrl) throw new Error(`市场条目缺 entry/file: ${spec}`);
  const bytes = await fetchBytes(fileUrl, limits);
  if (hit.sha256) {
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== hit.sha256) throw new Error(`sha256 不匹配:期望 ${hit.sha256.slice(0, 12)}…,实得 ${got.slice(0, 12)}…(拒绝安装)`);
    warnings.push("sha256 校验通过");
  } else {
    warnings.push("市场条目无 sha256:未做完整性校验");
    // 无 sha256 只许全新安装:升级=换掉旧文件,来源完整性不可验就不许自动换(留旧版继续跑)。
    const prior = readEntries(stateDir).find((e) => e.name === hit.name);
    if (prior) throw new Error(`市场条目无 sha256:拒绝自动升级 ${hit.name}(已装 ${prior.source?.version ?? "未知版本"};请用带 sha256 的市场条目)`);
  }
  const entry = installFile(stateDir, hit.name, fileUrl, bytes, hit.permissions ?? [], {
    kind: "marketplace",
    ref: market,
    version: hit.version,
  });
  if (hit.description) warnings.push(`${hit.name} ${hit.version ?? ""}: ${hit.description}`);
  out.push({ entry, path: join(stateDir, "plugins", fileOf(hit.name)), warnings });
  return out;
}

/** 只看不装:市场条目或本地文件的元信息(权限/版本/来源)。 */
export async function inspectPlugin(opts: { spec: string; from?: string; stateDir?: string; limits?: FetchLimits }): Promise<{ name: string; version?: string; description?: string; permissions: string[]; source: string }> {
  const { spec, from, stateDir, limits } = opts;
  if (existsSync(spec)) {
    const text = readFileSync(spec, "utf8");
    const perms = /permissions\s*:\s*\[([^\]]*)\]/.exec(text)?.[1] ?? "";
    return {
      name: basename(spec).replace(/\.ts$/, ""),
      permissions: perms.split(",").map((s) => s.trim().replace(/['"]/g, "")).filter(Boolean),
      source: `local: ${spec}`,
    };
  }
  if (!from && PATH_SPEC_RE.test(spec)) throw new Error(`本地路径不存在:${spec}`);
  const market = from ?? (stateDir ? marketUrl(stateDir) : DEFAULT_MARKETPLACE_URL);
  const index = JSON.parse((await fetchBytes(market)).toString("utf8")) as MarketplaceIndex;
  const hit = index.plugins?.find((p) => p.name === spec);
  if (!hit) throw new Error(`市场里没有插件: ${spec}`);
  return { name: hit.name, version: hit.version, description: hit.description, permissions: hit.permissions ?? [], source: `marketplace: ${market}` };
}
