import { existsSync, readFileSync, realpathSync , statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { formatTrigger, isFlatName } from "@cospi/core";
import { qualifyExtName, type PiExtensionDeclInput } from "./piExtension.ts";
import { resolveSecrets, validatePermissions, effectiveDomains, DEFAULT_PLUGIN_PERMISSIONS, hasInlineSecrets, envDeclIssues, envDeclKey, envDeclsOf, envKeysFor, parseEnvKeyName, ProcessorRegistry, ProcessorScanner, schema, eq, EventBus, Scheduler, SyncStore, LogSinkHub, qualifyFormatId, formatRegistry, type Db, type Engine, type Permission, type Domain, type EventSource, type OccurrenceJournal, type OutputDoc, type ChannelCapabilities, type RedactResult, type NodeIdentity, type SyncRecord, type SyncDelta, type SyncImportResult, type LogSink, type PluginEnvDecl, type ProcessorDef } from "@cospi/core";
export { principalOf, BUILTIN_OUTPUT_FORMATS, OutputDocToText } from "@cospi/core"; // 插件从 @cospi/plugin 拿得到已验证身份、内置输出 format 表与 OutputDoc 纯文本渲染,不必直依赖 core
export type { OutputDoc, ChannelCapabilities } from "@cospi/core"; // issue#128 输出契约型(单一真源 core):渠道插件 send/stream 直接可用
export type { NodeIdentity, SyncRecord, SyncCursor, SyncDelta, SyncImportResult } from "@cospi/core"; // issue#52:节点身份与同步原语型(单一真源 core)
export type { LogSink } from "@cospi/core"; // issue#87 A7②:daemon 日志流出库 sink 契约(单一真源 core)
export type { PluginEnvDecl, EnvEntryView } from "@cospi/core"; // issue#101:manifest env 声明形(单一真源 core)
export { listPiExtensions, piExtensionsFor, collectPiExtensions, planPiExtensions, gatePiExtensionLaunch, preflightPiExtension, piExtensionCatalog, qualifyExtName, type PiExtensionEntry, type PiExtensionRef, type PiExtensionDef, type PiExtensionDecl, type PiExtensionDeclInput, type PiExtensionCollection, type PiExtensionPlan, type PiExtensionIssue, type PiExtLaunchEngine } from "./piExtension.ts";
export { listPlugins, installPlugin, removePlugin, setEnabled, inspectPlugin, upgradeAction, outdatedPlugins, upgradePlugin, DEFAULT_MARKETPLACE_URL, listMarketplace, listMarketplaceAll, marketUrl, setMarketUrl, listSources, addSource, removeSource, setDefaultSource, listFeedSources, addFeedSource, removeFeedSource, setDefaultFeedSource, feedSourceUrl, probeFeedSources, flatPluginSegment, pluginExtDir, type MarketSource, type AssetFeedSource, type MarketplaceSource, type AssetFeedKind, type FeedSourcesConfig, type AssetFeedProbeResult, type FetchLimits, type PluginEntry, type PluginSource, type PiExtensionMeta, type MarketplaceIndex, type MarketplacePlugin, type InstallResult, type InspectResult, type UpgradeAction, type OutdatedRow, type UpgradeResult } from "./manager.ts";
import type { PluginEntry } from "./manager.ts"; // 唯一定义(manager):注册行 + 溯源;此处仅用不重定义

/**
 * Plugin protocol v2. The v1 surface (submit/cron/channel/onStop/log/stateDir) is
 * unchanged; v2 layers three declarations on top of it:
 * - `permissions`: capability whitelist, hard-gated. Every gated api.* member throws when
 *   undeclared; entries without the field keep the v1 trio (see DEFAULT_PERMISSIONS).
 * - `requires`: inter-extension dependencies. Entries load in topological order and each
 *   plugin may export `provides()` whose value is injected into dependents via api.deps.
 *   Missing dep or cycle fails only the affected entries — everyone else still loads.
 * - `exec`: worker-type capability slot. A plugin registers a remote-compute provider
 *   (e.g. the Cloudflare Code Mode runner) and the kernel exposes it to the Router as
 *   the one-shot `cospi fn`/`cospi runner` process. The kernel keeps a registry and nothing else — the capability
 *   itself is pure plugin code (DESIGN §23 ruling: CF is a plugin, not a kernel tier).
 * - `http`: webhook-style surface. A plugin mounts GET/POST handlers under
 *   `/v1/plugin/<plugin>/<path>` on the daemon port — the inbound lane HTTP-callback
 *   channels need (webapp control page, Telegram webhook, …).
 */

/** v1 compat: undeclared entries keep the legacy trio; anything newer (exec…) must be declared. */
// 能力名表与校验器与 hooks 共用(perms.ts,封闭);未写 permissions 的扩展沿用 v1 组。
const DEFAULT_PERMISSIONS: Permission[] = DEFAULT_PLUGIN_PERMISSIONS;

// ---- issue#75 宿主需求声明与能力面(provides_host 由检测得出,不是手写死的配置;词表封闭仅三项) ----
export const HOST_CAPABILITIES = ["long-connection", "local-process", "stdio"] as const;
export type HostCapability = (typeof HOST_CAPABILITIES)[number];

/** 宿主能力检测(issue#75):Node 常驻宿主=长连接/子进程/stdio 全量;非 Node 运行时返回空——
 *  能力差异是部署形态自带(§3.3),由装配侧覆写,不做静默降级。 */
export function detectHostCapabilities(): HostCapability[] {
  if (typeof process !== "object" || typeof process.versions?.node !== "string") return [];
  const out: HostCapability[] = ["long-connection", "local-process"];
  if (process.stdin && process.stdout) out.push("stdio");
  return out;
}

/** core 版本(min_core_version 闸):解析 @cospi/core 包根 package.json(源码树/安装态同法);解析不到=0.0.0(闸按不满足算并告警)。 */
export function detectCoreVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    let dir = dirname(req.resolve("@cospi/core"));
    for (let i = 0; i < 4; i++) {
      const p = join(dir, "package.json");
      if (existsSync(p)) {
        const raw: unknown = JSON.parse(readFileSync(p, "utf8"));
        if (raw && typeof raw === "object" && "version" in raw && typeof raw.version === "string") return raw.version;
      }
      dir = dirname(dir);
    }
  } catch {
    /* 打包形态解析不到 → 0.0.0 */
  }
  return "0.0.0";
}

/** min_core_version 闸:数字三段比较(声明面用纯 x.y.z;预发布后缀不参与)。 */
export function coreAtLeast(current: string, min: string): boolean {
  const a = current.split(".").map((x) => Number(x) || 0);
  const b = min.split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

/** 装载闸(issue#75):requires_host ⊄ provides_host 或 core 低于 min_core_version → 拒因(null=放行)。
 *  fail-closed 于能力,宽容于进程:不满足=显式跳过+告警(跳过≠失败,daemon 不崩),绝不静默降级放行。 */
export function hostGateReason(entry: PluginEntry, provides: readonly string[], coreVersion: string): string | null {
  const missing = (entry.requires_host ?? []).filter((c) => !provides.includes(c));
  if (missing.length) return `缺宿主能力 ${missing.join("/")}(${entry.requires_host?.join(",")} ⊄ provides_host=${provides.join(",") || "无"})`;
  if (entry.min_core_version && !coreAtLeast(coreVersion, entry.min_core_version)) return `需 core>=${entry.min_core_version},当前 ${coreVersion}`;
  return null;
}

// ---- issue#75 §3 五类声明之五:清单格式版本(manifest_version;对齐 Chrome manifest_version 语义) ----
export const MANIFEST_VERSION = 1;
/** 可读面 N/N-1:0=未声明的旧清单(废弃面,照读),1=当前格式;未知/更高=显式跳过+告警(绝不静默降级)。 */
export const MANIFEST_VERSION_MIN = MANIFEST_VERSION - 1;

/** issue#128 渠道输出契约版本(api.channel 的 def.manifest_version):2=当前(单形态 send(OutputDoc|string) + 可选 stream + caps 能力位);1=旧 sendCard 契约(已删,装载期显式跳过)。 */
export const CHANNEL_MANIFEST_VERSION = 2;

/** issue#128 纯函数:清单声明了 manifest_version 且 >= n 才通过;未声明=新旧契约无法区分 → fail-closed(false)。 */
export function manifestVersionAtLeast(source: { manifest_version?: number } | null | undefined, n: number = CHANNEL_MANIFEST_VERSION): boolean {
  const v = source?.manifest_version;
  return typeof v === "number" && Number.isFinite(v) && v >= n;
}

export function manifestGateReason(entry: PluginEntry): string | null {
  const v = entry.manifest_version ?? 0;
  if (v > MANIFEST_VERSION) return `清单格式版本 ${v} 高于本 core 支持的 ${MANIFEST_VERSION}:显式跳过(未知/更高版本不读)`;
  if (v < MANIFEST_VERSION_MIN) return `清单格式版本 ${v} 低于可读面 ${MANIFEST_VERSION_MIN}:显式跳过(废弃迁移未提供)`;
  return null;
}

/**
 * issue#101 env 声明闸:声明不合规(缺 desc 等)/ required 缺失(含过期,读取视同缺失)→ 拒因(null=放行)。
 * fail-closed 于声明,宽容于进程:不满足=显式跳过+告警(跳过≠失败),可行动报错写明缺哪个、desc 是什么。
 * 无 env 节=无要求(老插件天然兼容);`has` 是存储供给判定(键已设且未过期)。
 */
export function envGateReason(entry: PluginEntry, has: (key: string) => boolean): string | null {
  const decls = entry.env ?? [];
  if (decls.length === 0) return null;
  const issues = envDeclIssues(decls, entry.name ?? entry.module);
  if (issues.length) return `env 声明不合规:${issues.join("；")}`;
  const plugin = entry.name ?? entry.module;
  const missing = decls.filter((d) => {
    if (d.required !== true) return false;
    const keys = envDeclsOf(plugin, [d]);
    return keys.length > 0 && !keys.some((k) => has(k.key)); // 不在可读面 ⇒ 由「不合规」分支点名;在可读面但没值 ⇒ 缺
  });
  if (missing.length) {
    const list = missing.map((d) => { const key = envDeclKey(plugin, d.name) || d.name; return `${key}(${d.desc})——cospi env set ${key} <值>`; }).join("；");
    return `缺 required env:${list}(过期=同样缺失)`;
  }
  return null;
}

// ---- issue#75 装载器分层:清单 + 模块解析(本地=磁盘;Workers=构建期静态注册表,零 fs/createRequire/watch) ----
export type Loaded = { default?: PluginSetup; provides?: PluginProvides };
export interface ResolvedPlugin {
  mod: Loaded;
  /** 模块文件(本地解析基点;静态注册表无文件)。 */
  file?: string;
}

export interface PluginLoader {
  /** 插件清单(启用/only 过滤在宿主侧)。 */
  entries(): PluginEntry[];
  /** 解析插件模块;null=显式跳过(未登记)。bustCache=开发期热重载(静态表忽略)。 */
  resolve(entry: PluginEntry, opts?: { bustCache?: boolean }): Promise<ResolvedPlugin | null>;
}

/** 构建期静态注册表(issue#75):模块键 → 模块对象,零 fs/createRequire/watch——静态打包的 Workers 装配用。 */
export class StaticPluginLoader implements PluginLoader {
  private readonly manifest: PluginEntry[];
  private readonly registry: Map<string, Loaded>;
  constructor(manifest: PluginEntry[], registry: Record<string, Loaded>) {
    this.manifest = manifest;
    this.registry = new Map(Object.entries(registry));
  }
  entries(): PluginEntry[] {
    return this.manifest;
  }
  async resolve(entry: PluginEntry): Promise<ResolvedPlugin | null> {
    // issue#80 键口径统一:目录条目 name 为主键(市场名/包名/落盘路径三者归一的可解析键),
    // module 为次键(落盘相对路径形兼容)——DiskPluginLoader 与静态表同口径,未登记=返回 null 由宿主报「未登记」fail-closed。
    const mod = this.registry.get(entry.name ?? "") ?? this.registry.get(entry.module);
    return mod ? { mod } : null;
  }
}

/** 本地装载器(issue#75):磁盘 plugins.json + 三态模块解析(源码树落盘 → 项目 node_modules → fail-closed 报错)。 */
export class LocalPluginLoader implements PluginLoader {
  private readonly stateDir: string;
  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  entries(): PluginEntry[] {
    const file = join(this.stateDir, "plugins.json");
    if (!existsSync(file)) return [];
    try {
      return JSON.parse(readFileSync(file, "utf8")) as PluginEntry[];
    } catch (e) {
      console.error(`plugins: bad ${file}:`, e);
      return [];
    }
  }

  async resolve(entry: PluginEntry, opts: { bustCache?: boolean } = {}): Promise<ResolvedPlugin | null> {
    // Plugin loading from a runtime registry: specifier comes from plugins.json, static import impossible.
    // 三态解析:`@cospi/<name>`=官方内置(仓库 plugins/<name>.ts,存在即用;否则按包名);
    // 路径(.ts/./ 开头)=state 父级相对/绝对;其余=独立发包插件的包名(如 `magpie-plugin`),走 node_modules。
    // issue:路径/包名分类——相对/绝对路径、带文件扩展名、非 scope 含 / 的都是本地路径;裸名与 @scope/name 是包名。
    const looksPath = /^[./~]/.test(entry.module) || isAbsolute(entry.module) || /\.[cm]?[jt]s$/.test(entry.module) || (entry.module.includes("/") && !entry.module.startsWith("@"));
    const bare = !looksPath;
    const bust = opts.bustCache ? `?v=${Date.now()}` : "";
    let mod: Loaded;
    let modFile: string | undefined; // issue#49:api.piExtension 相对解析的基点(插件模块所在目录)
    if (entry.module.startsWith("@cospi/")) {
      const name = `${entry.module.slice("@cospi/".length).replace(/\.ts$/, "")}.ts`;
      // issue#13 标准树:plugins/ 在资产树内(白名单);state 父级为旧布局兜底。
      const candidates = [resolve(this.stateDir, "plugins", name), resolve(this.stateDir, "..", "plugins", name)];
      const bundled = candidates.find((p) => existsSync(p));
      modFile = bundled;
      if (bundled) {
        mod = (await import(`${pathToFileURL(bundled).href}${bust}`)) as Loaded;
      } else {
        // issue:三层解析(不读仓库源码):①随包 builtin/ 与 stateDir/plugins/ 落盘 → ②项目 node_modules 真包
        // (如 @cospi/magpie-plugin 独立发包;createRequire(stateDir) 锚定) → ③fail-closed 可行动报错。
        try {
          mod = (await import(`${pathToFileURL(createRequire(join(this.stateDir, "package.json")).resolve(entry.module)).href}${bust}`)) as Loaded;
        } catch {
          throw new Error(`${entry.module} 未内置且未落盘(stateDir/plugins/)且项目 node_modules 未安装;cospi plugin install <名> 或 npm install ${entry.module}`);
        }
      }
    } else if (bare) {
      // issue:包名插件以**项目** node_modules 为锚(createRequire(stateDir));不限 .ts——有 exports/dist 的包皆可。
      // 兜底裸 import(解析 @cospi/plugin 随附依赖树);两者都失败=未安装,报错可行动。
      const target = entry.module.startsWith("node:")
        ? entry.module
        : (() => {
            try {
              return pathToFileURL(createRequire(join(this.stateDir, "package.json")).resolve(entry.module)).href;
            } catch {
              return entry.module;
            }
          })();
      try {
        mod = (await import(`${target}${bust}`)) as Loaded;
      } catch (e) {
        throw new Error(`包名插件 ${entry.module} 未安装(项目 node_modules 未解析到:${String(e instanceof Error ? e.message : e).slice(0, 80)});npm install <包> 后重试`);
      }
    } else {
      // issue:本地路径双基点解析——repo 根布局(stateDir/…)优先,旧 .cospi 布局(stateDir/../…)兜底;
      // 不限 .ts,.js/.mjs 皆可(仅 pi 扩展面才要求 .ts)。
      const local = resolve(this.stateDir, entry.module);
      const legacy = resolve(this.stateDir, "..", entry.module);
      modFile = existsSync(local) ? local : legacy;
      mod = (await import(`${pathToFileURL(modFile).href}${bust}`)) as Loaded;
    }
    return { mod, ...(modFile ? { file: modFile } : {}) };
  }
}

export interface ExecRunInput {
  code: string;
  args?: unknown;
  timeoutMs?: number;
}

export interface ExecRunResult {
  ok: boolean;
  /** JSON-serialized result of the remote execution, when produced */
  output?: string;
  logs?: string[];
  error?: string;
}

/** issue#64:Runner 能力档——ephemeral=一次性轻量执行;deployed=固化函数部署/按名调用/下线。 */
export type RunnerCapability = "ephemeral" | "deployed";

/** issue#64:固化函数部署负载(来源 functions/<name>/ 的 function.json + 入口源码;零厂商语义)。 */
export interface FunctionSpec {
  name: string;
  version: string;
  entry: string;
  runtime: string;
  description?: string;
  inputSchema?: unknown;
  allowHosts?: string[];
  timeoutMs: number;
  maxArtifactBytes: number;
  /** 入口源码(运行器侧制品由 Runner 自行封箱;宿主只传源码与清单语义)。 */
  code: string;
}

/**
 * 平台中立 Runner 协议(issue#64 升级自 ExecProvider):轻量代码沙箱与固化函数层。
 * capabilities 缺省 ["ephemeral"];deploy/invoke/remove 仅 deployed 档需要。宿主零厂商名。
 */
export interface ExecProvider {
  name: string;
  capabilities?: RunnerCapability[];
  health(): Promise<{ ok: boolean; detail?: string }>;
  run(input: ExecRunInput): Promise<ExecRunResult>;
  deploy?(fn: FunctionSpec): Promise<{ id: string; version: string; endpoint?: string }>;
  invoke?(name: string, args: unknown, opts?: { timeoutMs?: number }): Promise<ExecRunResult>;
  remove?(name: string): Promise<void>;
}

/**
 * Kernel-side provider registry. The Router consumes it structurally
 * (tools.ExecToolBus), so no package dependency points back here.
 */
export class ExecRegistry {
  private readonly providers = new Map<string, ExecProvider>();

  register(provider: ExecProvider): void {
    if (this.providers.has(provider.name)) throw new Error(`exec provider "${provider.name}" already registered`);
    this.providers.set(provider.name, provider);
  }

  /** named provider; without a name the first registered one acts as default. */
  get(name?: string): ExecProvider | undefined {
    return name ? this.providers.get(name) : this.providers.values().next().value;
  }

  list(): { name: string }[] {
    return [...this.providers.keys()].map((n) => ({ name: n }));
  }

  unregister(name: string): void {
    this.providers.delete(name);
  }

  /** issue#64:全部已注册 Runner(fn/runner CLI 与 Router 共用)。 */
  all(): ExecProvider[] {
    return [...this.providers.values()];
  }
}

/** Web 形插件路由(issue#74 一等形):Request → Response,本地 daemon 与 Workers 同形可跑。 */
export type PluginFetchHandler = (req: Request) => Response | Promise<Response>;
/** legacy Node 形(本地插件存量):写 res 并返回 handled;双轨期保留,零回归。 */
export type PluginHttpHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean>;
/** issue#74 双轨:声明参数 ≤1 = Web 形,否则按 Node 形分派。 */
export type PluginRouteHandler = PluginFetchHandler | PluginHttpHandler;

const isFetchHandler = (h: PluginRouteHandler): h is PluginFetchHandler => h.length <= 1;

/** Node → Web 请求(缓冲 body:插件路由体量小,JSON/文本形语义不变)。 */
async function toWebRequest(req: IncomingMessage, url: URL): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
  }
  return new Request(url, {
    method: req.method ?? "GET",
    headers,
    ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
  });
}

/** Web 响应 → Node 写出(SSE/大 body 边到边发)。 */
async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!res.write(Buffer.from(value))) await new Promise((drained) => res.once("drain", drained));
  }
  res.end();
}

/**
 * Exact-match route table mounted into the daemon admin chain before the panel router
 * falls through. Paths are namespaced per plugin by api.http (`/v1/plugin/<name>/<path>`).
 */
/** issue#153:插件页面条目(对齐 magpie page)——面板「插件页」tab 的清单来源。 */
export interface PluginPageEntry {
  plugin: string;
  name: string;
  title: string;
  /** 挂载后的绝对路径(/v1/plugin/<plugin>/<path>)。 */
  path: string;
}

export class PluginHttpRegistry {
  private readonly routes = new Map<string, PluginRouteHandler>();
  private readonly pages = new Map<string, { entry: PluginPageEntry; html: string | (() => string) }>();

  /** issue#153:声明一个插件页面——GET 路由由 registry 直接提供(HTML),条目进 listPages() 供面板「插件页」渲染。 */
  registerPage(plugin: string, def: { name: string; title: string; path: string; html: string | (() => string) }): PluginPageEntry {
    const entry: PluginPageEntry = { plugin, name: def.name, title: def.title, path: `/v1/plugin/${plugin}/${def.path.replace(/^\/+/, "")}` };
    this.pages.set(`${plugin}/${def.name}`, { entry, html: def.html });
    const htmlOf = def.html;
    this.routes.set(`GET ${entry.path}`, () => new Response(typeof htmlOf === "function" ? htmlOf() : htmlOf, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }));
    return entry;
  }

  unregisterPage(plugin: string, name: string): void {
    const hit = this.pages.get(`${plugin}/${name}`);
    if (!hit) return;
    this.pages.delete(`${plugin}/${name}`);
    this.routes.delete(`GET ${hit.entry.path}`);
  }

  /** 面板「插件页」清单(只元信息:plugin/name/title/path,不含 html 体)。 */
  listPages(): PluginPageEntry[] {
    return [...this.pages.values()].map((p) => p.entry);
  }

  /** issue#86 #6 ingress 单例语义:同 (method, path)=同路由替换注册——每键恒一条,不重复注册、不双投递(热重载重挂即换句柄)。 */
  register(method: "GET" | "POST", path: string, handler: PluginRouteHandler): void {
    this.routes.set(`${method} ${path}`, handler);
  }

  unregister(method: string, path: string): void {
    this.routes.delete(`${method} ${path}`);
  }

  /** Node 装配面(daemon admin 链):双轨分派——Web 形经薄适配运行,Node 形直跑(存量零回归)。 */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const h = this.routes.get(`${req.method} ${url.pathname}`);
    if (!h) return false;
    if (isFetchHandler(h)) {
      await writeWebResponse(res, await h(await toWebRequest(req, url)));
      return true;
    }
    return h(req, res, url);
  }

  /** Web 装配面(issue#74/#75 fetch 直驱):只跑 Web 形;Node 形仍归本地 Node 装配(迁移是明面口径)。 */
  async handleFetch(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const h = this.routes.get(`${req.method} ${url.pathname}`);
    if (!h) return null;
    if (!isFetchHandler(h)) throw new Error(`插件路由 ${req.method} ${url.pathname} 仍是本地 Node 形态:迁到 (req: Request) => Response(#74 双轨)`);
    return h(req);
  }
}

/**
 * 效果命名空间(§49):插件产出/消费的 kind 一律前缀 `<插件名>:`——跨插件与内核互不可见,
 * onEffect 无法劫持他人效果。保留字=内核调度面(launch_worker/deliver_report)直接抛错;
 * 全局字=create_approval(公司集成消费钩子,core 产出、任意插件可接)不加前缀。
 */
const RESERVED_EFFECTS: Record<string, true> = { launch_worker: true, deliver_report: true };
// 全局字补充(issue#33 进化流):create_mr=核心出站建变更单、mr_created=托管插件建成回执,均不加前缀。
const GLOBAL_EFFECTS: Record<string, true> = { create_approval: true, create_mr: true, mr_created: true };
function effectKind(plugin: string, kind: string): string {
  if (RESERVED_EFFECTS[kind]) throw new Error(`effect kind "${kind}" 是内核保留字(调度面),插件不可注册或投递`);
  return GLOBAL_EFFECTS[kind] ? kind : `${plugin}:${kind}`;
}

/** Narrow surface handed to every extension; gated members throw unless declared. */
export interface PluginApi {
  /**
   * issue#52 节点身份(只读,无需声明权限):跨节点信封 from 字段与 only_on 门的判据。
   * primary=常驻主节点,satellite=便携/从节点(防多机脑裂)。
   */
  node: { id: string; role: "primary" | "satellite" };
  /**
   * permission "sync"(issue#52,不进默认组,必须显式声明)。跨节点同步原语:
   * `exportDelta(cursor)`=按游标增量导出脱敏(已知凭据+特征密钥)后的工单/消息/事件/台账摘要;
   * `importRecords(records)`=按 (origin_node, entity_type, entity_id, seq) 幂等导入远端只读事实
   * (独立 sync_record 表,永不覆盖本地主状态机)。具体同步/主从协议归 marketplace 插件(node-sync/agent-mesh)。
   */
  sync: {
    exportDelta(cursor?: { tickets?: number; messages?: number; events?: number; ledger?: number; chats?: number }): SyncDelta;
    importRecords(records: SyncRecord[]): SyncImportResult;
  };
  /** permission "submit"。issue#52:hop_count/origin_node 跨节点委派防环(超上限 fail-closed 拒建单)。 */
  submit(input: { text: string; trigger?: string; replyTo?: string; consumer?: string; alias?: string; origin?: string; public?: boolean; hop_count?: number; origin_node?: string }): { ticketId: string };
  /**
   * permission "submit"。外部来源引用反查(§43 双来源归并):已建过票的 origin 不再重复派单。
   * 返回 null=无票。
   */
  findTicket(origin: string): { id: string; stage: string } | null;
  /** permission "submit"。按票 id 窄查(回写联动定位 origin 用);无票=null。 */
  getTicket(ticketId: string): { id: string; stage: string; origin: string | null } | null;
  /** permission "submit"。外部联动收口:仅未落地的 open/queued 可关单→ended(assignment 一并作废);返回是否生效(§43 冲突优先级)。 */
  closeTicket(ticketId: string, note: string): boolean;
  /**
   * permission "knowledge"。外部源落同一索引(§45 数据源):repo=源名,path=源内文档 id。
   * 工具面不按源分裂——检索统一走 wiki_search(query, source?)。
   * acl 三态:未声明=public(源自证)/ public / 显式列表;external 身份经 identity 映射(归中心),
   * 未映射 fail-closed 丢弃并计 dropped(审计用);显式声明但解析为空=仅 admin 可见。
   */
  knowledge: {
    upsert(input: {
      repo: string;
      path: string;
      title: string;
      body: string;
      source: string;
      mtime?: number;
      acl?: { public?: boolean; persons?: string[]; external?: { provider: string; external_id: string }[] };
    }): { ok: boolean; dropped: number };
    remove(repo: string, path: string): void;
    cursor(source: string): string | null;
    setCursor(source: string, cursor: string): void;
    /** 源身份 → person(映射归中心);未映射=null。 */
    resolvePerson(provider: string, external_id: string): string | null;
  };
  /**
   * permission "effect"。幂等效果入队:once_key 给定时同一逻辑效果至多一行——失败由引擎退避
   * 重试复用原行,「回写失败重试不重复生效」由此保证。kind 处理器经 onEffect 注册。
   */
  effect(input: { kind: string; payload: unknown; once?: string }): { effectId: number; deduped: boolean };
  /** permission "effect"。注册效果处理器(与内核 launch_worker 同一队列/退避)。 */
  onEffect(kind: string, handler: (payload: Record<string, unknown>) => void | Promise<void>): void;
  /** permission "events"。订阅共享事件总线(与 hooks 订阅同一条,只差权限闸;域事件落库后同步回调),type 形如 `stage.changed`(域)或 `family:action`;出站联动(如 stage.changed→回写)入口。 */
  /** 注册事件订阅;返回退订函数(issue#62:幂等,PluginHost.stop() 会统一兜底清理,手动调用也安全)。 */
  onEvent(fn: (e: { ts: string; type: string; subject: string; data: unknown }) => void | Promise<void>): () => void;
  /**
   * permission "trigger"。外部事件入过滤队列(规则→廉价模型→Router),不直接烧大模型:
   * 观察者型插件(仓库变更/群聊监控/CI 回调)的标准入口。key 去重:同 key 在 pending
   * 或(sameSince 之后已处置)直接吞掉——watchdog 式"同一进展点只报一次"。
   * source 取事件源词表(manual/webhook/cron/domain/watchdog/channel),缺省 webhook(外部入站)。
   * issue#109:五词面 api.trigger 的可调用形态(旧语义零迁移),分流规则注册走 .rule。
   */
  trigger: {
    (input: { kind: string; text: string; source?: EventSource; key?: string; sameSince?: string }): { triggerId: string; deduped: boolean };
    /** 注册分流规则(三出口/双轨窗口同一判据源;规则=宪法层,冲突人裁)。 */
    rule(def: { source?: string; kind?: string; match?: string; action: "accept" | "ignore" | "human" }): void;
  };
  /**
   * permission "cron". Run `job` every `seconds`. Job id is stable — `<plugin>#every-<seconds>-<n>`
   * with n = declaration order within this plugin — so reordering plugins never renames a job.
   * Next-fire time persists in plugin_cron and every occurrence is journaled (fired → done/failed):
   * a daemon restart never double-fires within one period and a kill mid-run leaves the occurrence
   * recoverable as fired-but-not-done. Overdue jobs run once at boot (misfire catch-up once);
   * overlap default = skip (a still-running job is never re-entered).
   */
  every(seconds: number, job: () => Promise<void>): void;
  /**
   * permission "channel". Register an IM transport (channel plugin). The returned ingest
   * pushes inbound messages into Router chat and answers back through `send`. The plugin
   * owns its own lifecycle: connect during setup, teardown via onStop.
   * issue#128:输出契约 v2(manifest_version=2)——单形态 send(target, OutputDoc|string)、可选 stream 实时面、
   * caps 能力位与 capabilities 平台能力串;sendCard 已删,旧契约/未声明版本装载期跳过并告警。
   */
  channel(def: {
    name: string;
    /** issue#128 渠道输出契约版本(必声明:>= CHANNEL_MANIFEST_VERSION 才装载;缺失/旧 v1 装载期显式跳过 + 可行动告警,daemon 不崩)。 */
    manifest_version?: number;
    /** 整份投递(单形态,issue#128):OutputDoc 或纯文本。旧 sendCard 卡片中间形已删。 */
    send(target: string, output: OutputDoc | string, opts?: { sessionKey?: string }): Promise<void>;
    /** 实时面(可选,issue#128):只消费整份快照(核心已折叠 + 每 coalesceMs(默认 500ms)合并为最新一份,不逐 delta 直发);同 (target, sessionKey) 后续快照=同一张 live 文档的整份替换(upsert)。 */
    stream?(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string }): Promise<void>;
    /**
     * worker 报告事件面(issue#86 #2):报告也是 Event——引擎报告回流处在单一事件总线发 `worker-report`
     * (与 api.onEvent 同一条总线),宿主按 sessionKey 归属 `<name>:` 前缀派给本渠道,把报告并入对应会话
     * live 文档(upsert,整份替换);无归属不派发=退回独立投递(既有 notify 行为不回归)。
     */
    onWorkerReport?(ev: ChannelWorkerReport): void | Promise<void>;
    /** 无状态翻译(§33.4):入站事件 → 渠道身份;映射归中心 identity 表。返回 null=本事件无人称(系统消息)。 */
    resolveSender?(e: { target: string; user: string; text: string; raw?: unknown }): { provider: string; external_id: string } | null;
    /** target 形态翻译:dm=私聊、group=群(输出侧隔离 33.5 的输入)。 */
    resolveTarget?(target: string): { kind: "dm" | "group"; id: string };
    /** 输出能力位(issue#128,与 core ChannelCapabilitiesSchema 同形):stream=消费实时快照;formats=支持的 format id 列表(缺省/["*"]=不限);callbacks=交互回调(#131)。 */
    caps?: { stream?: boolean; formats?: string[]; callbacks?: boolean };
    /** 平台能力串(dm/group/media):缺省=空数组(未声明任何平台能力→投递降级为纯文本)。 */
    capabilities?: string[];
  }): (e: { target: string; user: string; text: string; raw?: unknown; ref?: string }) => Promise<void>;
  /** permission "exec". Register a remote-compute provider; consumed only by `cospi fn run` / `cospi runner` inside a Ticket, never by the Router chat surface. */
  exec(provider: ExecProvider): void;
  /**
   * permission "http". Mount a handler at `/v1/plugin/<this-plugin>/<def.path>` on the daemon
   * port. Return true once the response is (or will be) written — SSE handlers keep `res`
   * open and still return true immediately.
   */
  http(def: { method: "GET" | "POST"; path: string; handler: PluginRouteHandler }): void;
  /**
   * permission "http". Declare a plugin page(对齐 magpie page):a GET `/v1/plugin/<this-plugin>/<path>`
   * HTML page listed in the panel's plugin-page area. Panels render it in an iframe with no Authorization
   * header(默认不发 Bearer);the auth gate still applies.
   */
  page(def: { name: string; title: string; path: string; html: string | (() => string) }): void;
  /**
   * permission "log_sink"(issue#87 A7②,不进默认组,必须显式声明;词表演进走 manifest_version
   * 同款纪律:只增不改,旧插件不声明即不受影响)。daemon 运行日志流(<stateDir>/daemon.log 行流)
   * 可插拔出库:注册的 sink 经 core LogSinkHub 统一 fan-out——多 sink 并存、失败统一指数退避
   * (超上限丢弃并计数)、单 sink 失败绝不拖垮 daemon/其他 sink;行出进程前统一过脱敏收口
   * (vault.redact/redactSecrets 同口径),凭据不出去。sink 名自动命名空间 `<插件名>:<name>`
   * (与 effect kind 同款防跨插件劫持);插件重载/拆卸自动注销。
   */
  logSink(sink: LogSink): void;
  /**
   * permission "pi_extension"(issue#49,不进默认组,必须显式声明)。
   * 声明本插件自带的 pi 执行期扩展:落位名强制 `<插件段>__<name>.ts` 命名空间(防跨插件覆盖),
   * 逐票经 ResourceResolver `pi_ext:<插件段>__<name>` 的 `use` 闸后物化进 `.agentdir/extensions/`。
   * `file` 相对插件目录或 stateDir 的 .ts 路径(禁 `..` 与外部逃逸);`config` 须非敏感(明文密钥即抛)。
   * `required: true` = 物化/装载失败时整票 fail-closed 中止(发 assignment.pi_ext_failed)。
   */
  piExtension(def: {
    name: string;
    file: string;
    aliases?: string[];
    readOnlySafe?: boolean;
    required?: boolean;
    config?: Record<string, unknown>;
  }): void;
  /**
   * issue#101 env 声明面读取(scope 收口):只能读自己 manifest env 节声明的变量——
   * `private`(缺省)按 `<插件名>:<KEY>` 收口,`shared`=显式声明的全局共享键;
   * 未声明的键名/带命名空间的跨插件键名 → 抛错(fail-closed),缺失/过期 → undefined(读取视同缺失)。
   * 不设权限闸:manifest env 节就是声明面(声明即文档),声明了才给。
   */
  env: {
    get(name: string): string | undefined;
    /** 同 get,但缺失/过期即抛可行动报错(含变量名与 desc)。 */
    require(name: string): string;
    /** issue#109 凭据自治:标记自己 scope 的键失效(读取视同缺失,复检走装载闸)。 */
    invalidate(name: string): void;
  };
  /** issue#109 五词动词面 + 两支撑面(api.<域> 是插件能力唯一命名;角色给面,越权 fail-closed 报角色与缺域)。 */
  /** 发布/订阅事件、webhook 收变更(与 onEvent/trigger 同一机制,域闸版)。 */
  event: {
    on(fn: (e: { ts: string; type: string; subject: string; data: unknown }) => void | Promise<void>): () => void;
    publish(input: { kind: string; text: string; source?: EventSource; key?: string; sameSince?: string }): { triggerId: string; deduped: boolean };
  };
  /** 票面读写 + 挂人工环节/卡片回执(转 waiting_human、人答回灌)。 */
  ticket: {
    submit(input: { text: string; trigger?: string; replyTo?: string; consumer?: string; alias?: string; origin?: string; public?: boolean; hop_count?: number; origin_node?: string }): { ticketId: string };
    find(origin: string): { id: string; stage: string } | null;
    get(ticketId: string): { id: string; stage: string; origin: string | null } | null;
    close(ticketId: string, note: string): boolean;
    hold(ticketId: string, question: string, options: string[], defaultOption?: string): { ok: boolean; error?: string };
    /** 卡片回执(人答回灌);via=渠道名(渠道审批留痕,#106 §6;双渠道双批天然幂等)。 */
    receipt(ticketId: string, choice: string, opts?: { via?: string }): { ok: boolean; error?: string };
  };
  /** 处理器注册与 agent 发现(issue#110 收编于此:三族同契约 + 扫描规则)。 */
  executor: {
    register(provider: ExecProvider): void;
    /** 处理器登记(函数/Mastra workflow/agent 三族同契约;注册落 resource_catalog type=processor)。 */
    processor(def: { id: string; family: "function" | "workflow" | "agent"; provides: string[]; invoke: ProcessorDef["invoke"]; compat?: ProcessorDef["compat"] }): void;
    /** agent 发现(magpie 模式):声明扫描规则;扫描=CLI 执行,core/daemon 永不扫描(requires_host)。 */
    scanRule(def: { id: string; scan: () => ProcessorDef[] | Promise<ProcessorDef[]> }): void;
  };
  /** 发布/通知(仅通知类推送,幂等出站效果 once 去重;深链=link 回面板)。 */
  report: {
    notify(input: { text: string; target?: string; link?: string; once?: string }): { effectId: number; deduped: boolean };
    /**
     * 输出 format 注册口(issue#127;权限=report 域):插件自管输出模板 `{ id, description, schema }`——
     * id 自动收口为命名空间 `<插件名>:<id>`(显式带命名空间必须是自己前缀,防跨插件劫持/撞内置 report/approval/brief);
     * schema 必须是 Zod schema(可从 @cospi/core 取 `z`)且能导出对象型 JSON Schema;description 必填。
     * 重复注册拒、坏 schema/空 description 装载期抛(fail-closed,插件装载失败);拆卸/重载自动注销。
     */
    format(def: { id: string; description: string; schema: unknown }): { id: string };
  };
  /** 模型供给(provides.model / ModelGW provider 登记面,#99 接线消费)。 */
  model: {
    provide(def: { alias: string; class?: string; endpoint?: string }): { ok: true };
  };
  /** `provides()` exports of the plugins named in this entry's `requires`, keyed by name. */
  deps: Record<string, unknown>;
  /** Daemon-shutdown hook; hooks run in reverse order of registration. */
  onStop(fn: () => void | Promise<void>): void;
  log(msg: string): void;
  /**
   * 出口脱敏(无闸,与 log/stateDir 同列):已知凭据名单 + 特征规则兜底。
   * 只给"改写后的文本 + 命中计数",拿不到名单本身——能读回原值的口一个都不开
   * (issue#41 不变量)。不设权限闸的理由:它是**减少**信息的外出口,不是对外行动的能力;
   * 要声明才能用,等于让没声明 cron 的老配置在升级后每轮抛错。
   */
  redact(text: string): RedactResult;
  stateDir: string;
}

export type PluginSetup = (api: PluginApi, config: any) => void | Promise<void>;
export type PluginProvides = () => unknown | Promise<unknown>;

/** worker 报告合并面(issue#86 #2):事件体带 ticketId/body/sessionKey 归属;error 形 {kind,message} 已脱敏。 */
export interface ChannelWorkerReport {
  ticketId: string;
  assignmentId: string | null;
  body: string;
  sessionKey: string;
  ok: boolean;
  error?: { kind: string; message: string };
}
export type ChannelReportHook = (ev: ChannelWorkerReport) => void | Promise<void>;

/** Kernel surface the host needs for api.channel — @cospi/channel's ChannelManager
 * satisfies it structurally; typing it narrowly keeps ext free of a channel dependency.
 */
export interface PluginChannelBus {
  register(adapter: {
    name: string;
    send(target: string, output: OutputDoc | string, opts?: { sessionKey?: string }): Promise<void>;
    stream?(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string }): Promise<void>;
    caps?: ChannelCapabilities;
    capabilities?: string[];
    resolveSender?(e: unknown): { provider: string; external_id: string } | null;
    resolveTarget?(target: string): { kind: "dm" | "group"; id: string };
  }): void;
  unregister?(adapterName: string): void;
  /** #129/#143 在途投递流清场口:给渠道名=清该渠道全部会话级在途流(前缀匹配),不给=清全部;中断并 await 迭代器 return()。 */
  clearLive?(adapterName?: string): void | Promise<void>;
  ingest(adapterName: string, target: string, user: string, text: string, identity?: { provider: string; external_id: string }, ref?: string): Promise<void>;
}

export class PluginHost {
  private readonly bus: EventBus;
  private readonly scheduler: Scheduler;
  private readonly db: Db;
  private readonly engine: Engine;
  private readonly stateDir: string;
  private readonly entries: PluginEntry[];
  /** issue#75 装载器缝(本地磁盘 / 静态注册表 / 自定义)。 */
  private readonly loader: PluginLoader;
  /** issue#75 能力闸跳过账(跳过≠失败;inspect/doctor 展示,绝不静默)。 */
  private readonly skipped = new Map<string, string>();
  private readonly providesHost: readonly string[];
  private readonly coreVersion: string;
  private readonly channels: PluginChannelBus | undefined;
  private readonly execs: ExecRegistry | undefined;
  private readonly http: PluginHttpRegistry | undefined;
  /** issue#52:节点身份(only_on 门 + api.node + 同步信封 from);缺省单机 primary。 */
  readonly node: NodeIdentity;
  /** issue#52:同步原语(导出脱敏/幂等导入,收口 core SyncStore;api.sync 经权限闸转发)。 */
  readonly syncStore: SyncStore;
  /** issue#87 A7②:daemon 日志流 fan-out 管线(api.logSink 注册口;daemon 装配注入共享实例)。 */
  readonly logSinks: LogSinkHub;
  /** issue#127:本宿主装载的插件注册的输出 format 名(拆卸/stop 时从 core formatRegistry 注销,防残影)。 */
  private readonly ownedFormats = new Set<string>();
  private readonly services = new Map<string, unknown>();
  private readonly piExtDecls: PiExtensionDeclInput[] = []; // issue#49:api.piExtension 运行期注册的 pi 扩展
  /** issue#109 api.trigger.rule 注册的分流规则(daemon 并入 Triage 规则源;三出口/双轨窗口同一判据)。 */
  readonly pluginRules: { source?: string; kind?: string; match?: string; action: "accept" | "ignore" | "human" }[] = [];
  /** issue#109 api.model.provide 的供给声明(provides.model/#99 ModelGW 接线消费;键=<插件>:<alias>)。 */
  readonly modelProvides = new Map<string, { plugin: string; alias: string; class?: string; endpoint?: string }>();
  /** issue#110 处理器登记面(三族同契约;注册落 resource_catalog type=processor,零新表;构造器内挂 engine)。 */
  readonly processors: ProcessorRegistry;
  /** issue#110 agent 发现(插件声明扫描规则;扫描=CLI 执行,core 永不扫描)。 */
  readonly processorScanner = new ProcessorScanner();
  private readonly stopHooks: (() => void | Promise<void>)[] = [];
  /** issue#62:插件事件订阅的退订句柄登记表(stop() 兜底清理;手动退订自动摘除,重复无害)。 */
  private readonly eventUnsubs = new Set<() => void>();
  /** issue#62:插件注册的效果 kind 登记表(stop() 时经 engine.off 注销,重载不再撞"重复注册")。 */
  readonly effectKinds = new Set<string>();

  /** issue#62:登记事件退订句柄,返回包装后的幂等退订函数(调用即摘表 + 退订;重复调用无害)。 */
  // issue#68 开发期热重载:每插件副作用拆卸清单 + 模块句柄(失败回滚用)。
  private readonly pluginCleanup = new Map<string, (() => void | Promise<void>)[]>();
  private readonly pluginModule = new Map<string, { file?: string; mod: unknown; entry: PluginEntry }>();
  /** issue#86 #6:同名 reload 串行链(旧实例收尾未完绝不进新实例;watch 自动重载与手动重载并发也零交错)。 */
  private readonly reloadQueue = new Map<string, Promise<unknown>>();
  /** issue#86 #2:渠道侧 worker 报告合并钩子(键=渠道名)与总线订阅句柄(stop 回收;钩子随 teardown 摘除)。 */
  private readonly reportHooks = new Map<string, ChannelReportHook>();
  private reportBusOff: (() => void) | undefined;
  private watchTimer: NodeJS.Timeout | undefined;

  /** issue#109 分流规则快照(daemon 装配时并入 Triage)。 */
  triggerRules(): { source?: string; kind?: string; match?: string; action: "accept" | "ignore" | "human" }[] {
    return [...this.pluginRules];
  }

  /** issue#109 模型供给登记面(#99 接线消费)。 */
  modelProviders(): { plugin: string; alias: string; class?: string; endpoint?: string }[] {
    return [...this.modelProvides.values()];
  }

  private trackCleanup(name: string, fn: () => void | Promise<void>): void {
    const list = this.pluginCleanup.get(name) ?? [];
    list.push(fn);
    this.pluginCleanup.set(name, list);
  }

  private trackEventUnsub(unsub: () => void): () => void {
    this.eventUnsubs.add(unsub);
    return () => {
      this.eventUnsubs.delete(unsub);
      unsub();
    };
  }
  /** issue#86 #6:同名 reload 串行——排队执行,并发调用不交错拆装(否则旧实例句柄与新实例并存=双投递/端口占用)。 */
  async reload(name: string): Promise<boolean> {
    const prev = this.reloadQueue.get(name) ?? Promise.resolve();
    const task = prev.then(() => this.reloadOnce(name));
    this.reloadQueue.set(name, task.catch(() => undefined));
    return task;
  }

  /**
   * issue#68:单插件热重载(cache-busting ?v)。语义:先拆旧副作用(含 onStop 钩子:server close 等收尾
   * **await 完成**之后才继续,issue#86 #6)→ 新模块 import+setup 成功才替换;
   * 任一步失败 → 用旧模块实例重新 setup 回滚并告警;同版本不自动重试(等文件再变或手动 reload)。
   */
  private async reloadOnce(name: string): Promise<boolean> {
    const rec = this.pluginModule.get(name);
    if (!rec) throw new Error(`ext ${name}: 未装载,无可重载`);
    // issue#101 env 闸同款:required env 缺失(含过期)=跳过+告警,旧实例保留——绝不带缺供给硬换。
    const gate = envGateReason(rec.entry, (k) => Boolean(this.engine.envValue(k)));
    if (gate) {
      console.warn(`ext ${name}: reload 跳过(${gate})`);
      this.skipped.set(name, gate);
      return false;
    }
    await this.teardown(name);
    const { entry, file, mod: oldMod } = rec;
    type SetupMod = { default?: (api: PluginApi, cfg: unknown) => Promise<void> | void };
    try {
      const fresh = file ? ((await import(`${pathToFileURL(file).href}?v=${Date.now()}`)) as SetupMod) : (oldMod as SetupMod);
      if (!fresh || typeof fresh.default !== "function") throw new Error("新模块无 default setup 导出");
      await fresh.default(this.makeApi(name, entry, file), resolveSecrets(entry.config ?? {}));
      this.pluginModule.set(name, { file, mod: fresh, entry });
      console.log(`ext ${name}: reloaded`);
      // issue#68:requires 级联——依赖该插件者一并重载(仅成功路径;失败路径保留旧面不惊动依赖)。
      for (const e of this.entries) {
        const depName = e.name ?? e.module;
        if (depName !== name && (e.requires ?? []).includes(name) && this.pluginModule.has(depName)) {
          await this.reload(depName).catch((err) => console.error(`ext ${depName}: 级联重载失败 ${String(err).slice(0, 80)}`));
        }
      }
      return true;
    } catch (e) {
      console.error(`ext ${name}: reload 失败(${String(e instanceof Error ? e.message : e).slice(0, 120)})——回滚旧实例`);
      await this.teardown(name);
      const old = oldMod as SetupMod;
      try {
        if (old && typeof old.default === "function") await old.default(this.makeApi(name, entry, file), resolveSecrets(entry.config ?? {}));
      } catch (e2) {
        console.error(`ext ${name}: 回滚亦失败(${String(e2 instanceof Error ? e2.message : e2).slice(0, 80)});修复后手动 reload`);
      }
      return false;
    }
  }

  /** issue#68:开发期 watch(仅 COSPI_PLUGIN_WATCH=1;只盯本地模块 mtime,node_modules 不盯;requires 级联)。 */
  startWatch(): void {
    if (process.env.COSPI_PLUGIN_WATCH !== "1" || this.watchTimer) return;
    const stamps = new Map<string, number>();
    for (const [name, rec] of this.pluginModule) if (rec.file) stamps.set(name, statSync(rec.file).mtimeMs);
    this.watchTimer = setInterval(() => {
      for (const [name, rec] of this.pluginModule) {
        if (!rec.file) continue;
        const t = statSync(rec.file).mtimeMs;
        if (t === stamps.get(name)) continue;
        stamps.set(name, t);
        const cascade = this.entries.filter((e) => (e.requires ?? []).includes(name)).map((e) => e.name ?? e.module);
        void this.reload(name).then((done) => {
          if (done) for (const dep of cascade) void this.reload(dep).catch((err) => console.error(`ext ${dep}: 级联重载失败 ${String(err).slice(0, 80)}`));
        });
      }
    }, 5000);
    this.watchTimer.unref?.();
    console.log("plugin watch: 开发期热重载已启用(COSPI_PLUGIN_WATCH=1)");
  }

  /** issue#68:拆卸某插件全部副作用(cron/http/channel/exec/事件/效果/stop 钩子);幂等。 */
  private async teardown(name: string): Promise<void> {
    for (const fn of (this.pluginCleanup.get(name) ?? []).reverse()) {
      try { await fn(); } catch (e) { console.error(`ext ${name}: teardown ${String(e instanceof Error ? e.message : e).slice(0, 80)}`); }
    }
    this.pluginCleanup.set(name, []);
  }

  /**
   * issue#86 #2:worker 报告 → 渠道 live 卡合并面。单一事件总线订阅(api.onEvent 同源,不开第二条总线),
   * 按事件体 sessionKey 归属的 `<渠道名>:` 前缀派给对应渠道钩子;无归属不派发=退回独立卡(既有 notify 行为不回归)。
   */
  private setReportHook(adapterName: string, hook: ChannelReportHook | undefined): void {
    if (hook) this.reportHooks.set(adapterName, hook);
    else this.reportHooks.delete(adapterName);
    if (this.reportHooks.size === 0 || this.reportBusOff) return;
    this.reportBusOff = this.bus.subscribe((e) => {
      if (e.type !== "cospi" || e.action !== "worker-report") return;
      const c = e.context;
      const key = typeof c.sessionKey === "string" ? c.sessionKey : "";
      const sep = key.indexOf(":");
      if (sep <= 0) return;
      const target = this.reportHooks.get(key.slice(0, sep));
      if (!target) return;
      const rawErr = c.error;
      let error: { kind: string; message: string } | undefined;
      if (rawErr && typeof rawErr === "object" && "message" in rawErr && typeof rawErr.message === "string" && rawErr.message) {
        error = { kind: "kind" in rawErr && typeof rawErr.kind === "string" && rawErr.kind ? rawErr.kind : "turn_error", message: rawErr.message };
      }
      const ev: ChannelWorkerReport = {
        ticketId: typeof c.ticketId === "string" ? c.ticketId : "",
        assignmentId: typeof c.assignmentId === "string" ? c.assignmentId : null,
        body: typeof c.body === "string" ? c.body : "",
        sessionKey: key,
        ok: c.ok !== false,
        ...(error ? { error } : {}),
      };
      void Promise.resolve(target(ev)).catch((err) => console.error("ext onWorkerReport:", String(err).slice(0, 120)));
    });
  }

  private readonly cronNames = new Set<string>(); // api.every 注册进共享 Scheduler 的调度名(stop 逐个摘除)
  private readonly journal: OccurrenceJournal | undefined; // api.every 的 occurrence 流水(CLI 落 trigger_queue)

  private constructor(opts: {
    stateDir: string;
    engine: Engine;
    bus?: EventBus;
    scheduler?: Scheduler;
    /** issue#75 装载器缝:本地磁盘 / 构建期静态注册表 / 自定义;清单与模块解析都归它。 */
    loader: PluginLoader;
    /** issue#52:仅装载声明了指定权限的已启用插件(fn/runner CLI 避让 daemon 长连接面)。 */
    only?: Permission[];
    /** issue#75 宿主能力面(缺省=detectHostCapabilities();装配侧可覆写,绝不静默降级)。 */
    providesHost?: readonly string[];
    /** issue#75 core 版本(缺省=detectCoreVersion(),min_core_version 闸用)。 */
    coreVersion?: string;
    channels?: PluginChannelBus;
    execs?: ExecRegistry;
    http?: PluginHttpRegistry;
    journal?: OccurrenceJournal;
    node?: NodeIdentity;
    /** issue#87 A7②:日志流 fan-out 管线(缺省=引擎 vault 脱敏口径的独立 hub;daemon 注入共享实例接日志流)。 */
    logSinks?: LogSinkHub;
  }) {
    this.stateDir = opts.stateDir;
    this.engine = opts.engine;
    this.processors = new ProcessorRegistry(opts.engine.db);
    this.node = opts.node ?? { id: "local", role: "primary" };
    this.syncStore = new SyncStore(opts.engine.db, opts.engine.vault, this.node.id);
    this.logSinks = opts.logSinks ?? new LogSinkHub({ redact: (text) => this.engine.vault.redact(text).text });
    this.bus = opts.bus ?? opts.engine.bus; // 缺省随 engine 的总线:engine.emit 恒可达订阅方(daemon 注入共享实例)
    this.scheduler = opts.scheduler ?? new Scheduler();
    this.loader = opts.loader;
    this.providesHost = opts.providesHost ?? detectHostCapabilities();
    this.coreVersion = opts.coreVersion ?? detectCoreVersion();
    this.entries = opts.loader
      .entries()
      .filter((x) => x.enabled && x.module && (!opts.only || opts.only.some((p) => (x.permissions ?? DEFAULT_PLUGIN_PERMISSIONS).includes(p))));
    this.channels = opts.channels;
    this.execs = opts.execs;
    this.http = opts.http;
    this.journal = opts.journal;
    this.db = opts.engine.db;
    this.db.$client.exec(`CREATE TABLE IF NOT EXISTS plugin_cron(name TEXT PRIMARY KEY, next_ts TEXT NOT NULL)`); // ⚠ 不可移植点
  }

  /** Reads <stateDir>/plugins.json (LocalPluginLoader); undefined when absent or nothing enabled. */
  static fromConfig(opts: {
    stateDir: string;
    engine: Engine;
    bus: EventBus;
    scheduler: Scheduler;
    channels?: PluginChannelBus;
    execs?: ExecRegistry;
    http?: PluginHttpRegistry;
    journal?: OccurrenceJournal;
    node?: NodeIdentity;
    /** issue#87 A7②:日志流 fan-out 管线(缺省按引擎 vault 口径自建;daemon 注入共享实例)。 */
    logSinks?: LogSinkHub;
    /** issue#65:仅装载声明了指定权限的已启用插件(fn/runner CLI 避让 daemon 长连接面)。 */
    only?: Permission[];
    /** issue#75:装配侧覆写宿主能力面/core 版本(缺省=运行时检测)。 */
    providesHost?: readonly string[];
    coreVersion?: string;
  }): PluginHost | undefined {
    return PluginHost.fromLoader(new LocalPluginLoader(opts.stateDir), opts);
  }

  /** issue#75 注入装载器:StaticPluginLoader=构建期注册表(零 node:fs,Workers 装配);自定义=远程/混合装配。 */
  static fromLoader(
    loader: PluginLoader,
    opts: Omit<Parameters<typeof PluginHost.fromConfig>[0], "stateDir"> & { stateDir: string },
  ): PluginHost | undefined {
    const host = new PluginHost({ ...opts, loader });
    return host.entries.length > 0 ? host : undefined;
  }

  /** issue#75 装载结果里被能力闸跳过的插件(inspect/doctor 展示:跳过≠失败,原因必须可见)。 */
  skippedPlugins(): { name: string; reason: string }[] {
    return [...this.skipped].map(([name, reason]) => ({ name, reason }));
  }

  /**
   * Topological load. ensure() walks each entry's `requires` first; any failure (missing
   * dep, cycle, import/permission throw, load timeout) fails that subtree explicitly —
   * a FAILED dependency makes every dependent fail too (dependents never reach setup with
   * undefined services); the remaining entries still load.
   */
  async start(opts: { timeoutMs?: number } = {}): Promise<void> {
    const byName = new Map<string, PluginEntry>();
    for (const entry of this.entries) byName.set(entry.name ?? entry.module, entry);
    const status = new Map<string, "loading" | "ok" | Error>(); // fail 状态即失败原因(重访重抛,依赖链可追)

    const ensure = async (name: string): Promise<void> => {
      const st = status.get(name);
      if (st === "ok") return;
      if (st instanceof Error) throw st; // 失败重访=重抛原失败原因给依赖方,绝不当成功放行
      if (st === "loading") throw new Error(`dependency cycle at "${name}"`);
      const entry = byName.get(name);
      if (!entry) throw new Error(`unknown extension "${name}"`);
      status.set(name, "loading");
      try {
        for (const dep of entry.requires ?? []) {
          if (!byName.has(dep)) throw new Error(`missing dependency "${dep}"`);
          try {
            await ensure(dep);
          } catch (e) {
            // 依赖失败/成环/超时:依赖子树整体显式失败,绝不带病装载。
            throw new Error(`dependency "${dep}" failed to load: ${String((e as Error)?.message ?? e)}`);
          }
        }
        const load = this.loadOne(name, entry);
        if (opts.timeoutMs) {
          // 装载预算:import/setup/provides 全程;超时=该插件失败并连坐依赖方(挂起的装载其迟到拒绝已被接住)。
          const gate = Promise.withResolvers<void>();
          const t = setTimeout(() => gate.reject(new Error(`ext ${name}: load timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs);
          // 计时器不 unref:进程只剩这桩装载时也必须等到预算到点把挂死 setup 判负
          load.then(
            () => {
              clearTimeout(t);
              gate.resolve();
            },
            (e) => {
              clearTimeout(t);
              gate.reject(e);
            },
          );
          await gate.promise;
        } else {
          await load;
        }
        status.set(name, "ok");
      } catch (e) {
        status.set(name, e as Error);
        throw e;
      }
    };

    for (const entry of this.entries) {
      const name = entry.name ?? entry.module;
      try {
        await ensure(name);
      } catch (e) {
        console.error(`ext ${name}: load failed:`, e);
      }
    }
  }

  private async loadOne(name: string, entry: PluginEntry): Promise<void> {
    // issue#52 only_on 门(防多机脑裂):节点角色不匹配=显式跳过并记日志——从根上阻止便携从节点
    // 重复跑定时任务或抢占外部 IM 渠道。跳过≠失败:标记已处理,依赖方看到无服务。
    if (entry.only_on && entry.only_on !== this.node.role) {
      console.log(`ext ${name}: skipped(only_on=${entry.only_on},本节点 role=${this.node.role};issue#52 防多机脑裂)`);
      return;
    }
    // issue#75 宿主能力/min_core_version/manifest_version 闸:不满足=显式跳过+告警(跳过≠失败,daemon 不崩,绝不静默降级放行)。
    const gateReason = hostGateReason(entry, this.providesHost, this.coreVersion) ?? manifestGateReason(entry);
    if (gateReason) {
      console.warn(`ext ${name}: skipped(${gateReason})`);
      this.skipped.set(name, gateReason);
      return;
    }
    // issue#101 env 声明闸:required env 缺失(含过期)=跳过+告警(跳过≠失败,可行动报错含变量名与 desc)。
    const envGate = envGateReason(entry, (k) => Boolean(this.engine.envValue(k)));
    if (envGate) {
      console.warn(`ext ${name}: skipped(${envGate})`);
      this.skipped.set(name, envGate);
      return;
    }
    // issue#75 装载器缝:模块解析归 PluginLoader(本地=三态磁盘解析 LocalPluginLoader;Workers=StaticPluginLoader)。
    const resolved = await this.loader.resolve(entry);
    if (!resolved) throw new Error(`${entry.module} 未登记于装载器(StaticPluginLoader 缺项;或 LocalPluginLoader 解析失败)`);
    const { mod, file: modFile } = resolved;
    if (typeof mod.default !== "function") throw new Error(`${entry.module} has no default setup export`);
    this.pluginModule.set(name, { file: modFile, mod, entry }); // issue#68:热重载句柄
    await mod.default(this.makeApi(name, entry, modFile), resolveSecrets(entry.config ?? {}));
    if (typeof mod.provides === "function") this.services.set(name, await mod.provides());
    console.log(`ext ${name}: loaded`);
  }

  /**
   * 关停收口(issue#39):逆序 await 每个 onStop,单个钩子抛错只记日志、不阻断其余。
   * 同步放飞等于没等——插件的异步收尾(关连接/写库)会在库连接关完之后才落地,那时已无连接可写。
   */
  async stop(): Promise<void> {
    for (const n of this.cronNames) this.scheduler.remove(n); // 共享 Scheduler:只摘自己的 schedule,不动公共 timer
    this.cronNames.clear();
    // #129 停机收口:先中断所有渠道的在途投递流(不给 key=清全部),再走插件 onStop。
    await this.channels?.clearLive?.();
    // Reverse order: later plugins may depend on earlier ones (e.g. channel bus consumers).
    for (const fn of this.stopHooks.reverse()) {
      try {
        await fn();
      } catch (e) {
        console.error("ext onStop hook failed:", e);
      }
    }
    this.stopHooks.length = 0;
    // issue#62:退订面收口——事件监听与效果处理器一并清,不留跨重载残影。
    for (const k of this.effectKinds) this.engine.off(k);
    this.effectKinds.clear();
    for (const unsub of this.eventUnsubs) unsub();
    this.eventUnsubs.clear();
    this.reportBusOff?.(); // issue#86 #2:worker 报告订阅句柄一并回收
    this.reportBusOff = undefined;
    this.reportHooks.clear();
    // issue#127:插件自管输出 format 随宿主关停注销(内置三 spec 不可注销;unregister 自带兜底)。
    for (const id of this.ownedFormats) formatRegistry().unregister(id);
    this.ownedFormats.clear();
  }

  /** issue#49:已注册 pi 扩展(诊断/派单共用)——来源、目标 alias、readOnlySafe、required 与解析后源路径。 */
  piExtensions(): PiExtensionDeclInput[] {
    return [...this.piExtDecls];
  }

  /**
   * issue#49:扩展源文件解析——相对插件目录(模块所在目录)或 stateDir;禁 `..`、绝对路径与非 .ts
   * (外部逃逸面)。不存在不在此处报:present 归派单闸现算(required 缺文件=fail-closed)。
   */
  private resolveExtFile(modFile: string | undefined, file: string): string {
    const clean = file.split("\\").join("/");
    if (!clean.endsWith(".ts") || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) {
      throw new Error(`pi 扩展 file 须为相对插件目录或 stateDir 的 .ts 路径(禁 .. 与外部逃逸): ${file}`);
    }
    const bases = modFile ? [dirname(modFile), this.stateDir] : [this.stateDir];
    for (const base of bases) {
      const abs = resolve(base, clean);
      if (!existsSync(abs)) continue;
      // issue#51:符号链接逃逸面——真实路径必须留在允许根(插件目录/stateDir)内。
      const root = realpathSync(base);
      const real = realpathSync(abs);
      if (!real.startsWith(root + sep)) throw new Error(`pi 扩展 file 解析出允许根之外(符号链接逃逸): ${file}`);
      return real;
    }
    return resolve(bases[0], clean); // 都不存在:按插件目录解析报缺文件(诊断面可见),不在此处抛
  }

  /** 出口脱敏走引擎同一份名单(不给插件读回原值的口,issue#41)。 */
  private redact(text: string): RedactResult {
    return this.engine.vault.redact(text);
  }

  private makeApi(name: string, entry: PluginEntry, modFile?: string): PluginApi {
    const host = this;
    const granted = new Set(validatePermissions(entry.permissions ?? DEFAULT_PERMISSIONS) as string[]); // 未知能力 → 装载失败
    const deny = (perm: string): never => {
      throw new Error(`permission "${perm}" not declared`);
    };
    // issue#109 域闸(五词面):角色模板/老词映射给域;越权 fail-closed 报错含角色与缺域。
    const domains = effectiveDomains({ role: entry.role, permissions: entry.permissions ?? DEFAULT_PERMISSIONS });
    const needDomain = (domain: Domain): void => {
      if (!domains.has(domain)) {
        throw new Error(`越权:角色 "${entry.role ?? "legacy"}" 无 ${domain} 域(缺 api.${domain};fail-closed)`);
      }
    };
    let everySeq = 0; // 每插件独立声明序号:job id 与其他插件的装载顺序无关
    // issue#101 env scope 收口:声明才给(private=<插件名>:<KEY>,shared=全局键),跨插件/未声明一律 fail-closed。
    /**
     * 插件 env 读取面:只能读自己**声明过**、且落在自己命名空间里的键。
     * `NAME` 与 `<本插件名>:NAME` 是同一把键的两种写法(先查自己 scope,再查全局);
     * 写在他插件命名空间里的键 ⇒ 拒(不给跨插件 scope);没声明过 ⇒ 拒(声明才给)。
     */
    /**
     * 一个插件能拿到的环境变量 = 全局键(无前缀)+ 自己 scope 的键(`NAME` 与 `<本插件名>:NAME` 是同一把键的两种写法)。
     * 两道闸(fail-closed):① 没在 manifest env 声明过 ⇒ 拒(声明才给);② 写在他插件命名空间里 ⇒ 拒(不给跨插件 scope)。
     */
    const envLookup = (envName: string): { key: string; value: string | undefined } => {
      const parsed = parseEnvKeyName(envName);
      const own = parsed !== null && (parsed.plugin === null || parsed.plugin === name);
      const keys = own ? host.engine.envDeclsOf(name, entry.env ?? []).filter((k) => k.name === parsed.name).map((k) => k.key) : [];
      if (keys.length === 0) throw new Error(`env "${envName}" 读拒(fail-closed):未在 manifest env 声明(或未落在本插件命名空间)——api.env 只给声明过的键`);
      const key = keys.find((k) => host.engine.envValue(k) !== undefined) ?? keys[0]!;
      return { key, value: host.engine.envValue(key) };
    };
    return {
      node: { ...host.node }, // issue#52:只读节点身份(无需声明权限)
      sync: {
        // issue#52:permission "sync"(不进默认组)——数据原语在 core SyncStore,网络协议归 marketplace 插件。
        exportDelta(cursor) {
          if (!granted.has("sync")) deny("sync");
          return host.syncStore.exportDelta(cursor ?? {});
        },
        importRecords(records) {
          if (!granted.has("sync")) deny("sync");
          return host.syncStore.importRecords(records);
        },
      },
      submit(input) {
        if (!granted.has("submit")) deny("submit");
        const r = host.engine.submit({
          text: input.text,
          // issue#321 插件侧不再各拼 `@…` 串:缺省由「本机 node_id + cron 道 + 自称身份」拼,拼不出就不写。
          trigger: input.trigger ?? formatTrigger({ instance: host.engine.nodeId, lane: "cron", identity: input.consumer ?? "cron" }),
          replyTo: input.replyTo ?? `cron:${name}`,
          consumer: input.consumer,
          alias: input.alias,
          origin: input.origin,
          public: input.public,
          hop_count: input.hop_count, // issue#52:跨节点委派防环,引擎层硬闸
          origin_node: input.origin_node,
        });
        return { ticketId: r.ticketId };
      },
      findTicket(origin) {
        if (!granted.has("submit")) deny("submit");
        const t = host.engine.ticketByOrigin(origin);
        return t ? { id: t.id, stage: t.stage } : null;
      },
      getTicket(ticketId) {
        if (!granted.has("submit")) deny("submit");
        const t = host.engine.getTicket(ticketId);
        return t ? { id: t.id, stage: t.stage, origin: t.origin } : null;
      },
      closeTicket(ticketId, note) {
        if (!granted.has("submit")) deny("submit");
        return host.engine.closeTicket(ticketId, note);
      },
      effect(input) {
        if (!granted.has("effect")) deny("effect");
        return host.engine.addEffect(effectKind(name, input.kind), input.payload, input.once);
      },
      onEffect(kind, handler) {
        if (!granted.has("effect")) deny("effect");
        const k = effectKind(name, kind);
        host.engine.on(k, handler as (p: Record<string, unknown>) => void);
        host.effectKinds.add(k); // issue#62:登记 kind,PluginHost.stop() 时注销(重载不再撞"重复注册")
        host.trackCleanup(name, () => { host.engine.off(k); });
      },
      onEvent(fn) {
        if (!granted.has("events")) deny("events");
        // ONE event bus:与 hooks 订阅同一条(只差权限闸);适配与 engine.onEvent 完全一致({ts,type,subject,data})。
        // fn 的返回值交回总线:异步订阅者的 rejection 由总线接住(隔离+计数),不成 unhandledRejection。
        const unsub = host.bus.subscribe((e) => {
          const { subject: _subject, ts: _ts, ...data } = e.context;
          return fn({
            ts: typeof e.context.ts === "string" ? e.context.ts : e.timestamp.toISOString(),
            type: e.type === "cospi" ? e.action : `${e.type}:${e.action}`,
            subject: e.sessionKey,
            data,
          });
        });
        host.trackCleanup(name, () => { unsub(); });
        return host.trackEventUnsub(unsub); // issue#62:退订句柄入登记表;包装后幂等
      },
      get knowledge(): PluginApi["knowledge"] {
        if (!granted.has("knowledge")) deny("knowledge");
        const wiki = host.engine.wiki;
        return {
          upsert(input) {
            const persons: string[] = [...(input.acl?.persons ?? [])];
            let dropped = 0;
            for (const e of input.acl?.external ?? []) {
              const p = host.engine.resolvePerson(e.provider, e.external_id);
              if (p) persons.push(p);
              else dropped++;
            }
            // acl 未声明=public(源自证);声明了就照实落——空列表=仅 admin,坏映射不得变 public。
            const acl = input.acl === undefined ? undefined : input.acl.public ? ("public" as const) : persons;
            const ok = wiki.upsertPage({ repo: input.repo, path: input.path, title: input.title, body: input.body, source: input.source, mtime: input.mtime, acl });
            return { ok, dropped };
          },
          remove: (repo, path) => wiki.removePage(repo, path),
          cursor: (source) => wiki.syncCursor(source),
          setCursor: (source, cursor) => wiki.setSyncCursor(source, cursor),
          resolvePerson: (provider, external_id) => host.engine.resolvePerson(provider, external_id),
        };
      },
      trigger: Object.assign(
        (input: { kind: string; text: string; source?: EventSource; key?: string; sameSince?: string }) => {
          if (!granted.has("trigger")) deny("trigger");
          return host.engine.addTrigger({
            source: input.source ?? "webhook",
            kind: input.kind,
            text: input.text,
            key: input.key,
            sameSince: input.sameSince,
          });
        },
        {
          rule(def: { source?: string; kind?: string; match?: string; action: "accept" | "ignore" | "human" }) {
            needDomain("trigger");
            host.pluginRules.push({ source: def.source, kind: def.kind, match: def.match, action: def.action });
          },
        },
      ),
      every(seconds, job) {
        if (!granted.has("cron")) deny("cron");
        // 稳定 schedule_id = 插件名 + 每插件声明序号(改插件顺序不变身份);occurrence id 挂其下可对账。
        const jobName = `${name}#every-${seconds}-${everySeq++}`;
        // 持久化 next_ts 决定首触发(plugin_cron):无记录=开机即触发一次,有记录且在未来=只 arm 不触发;
        // persist 在 run 落定后回写(成功/失败都写,节奏按声明时刻);occurrence 流水走 journal(可恢复)。
        const stored = host.db.select({ next_ts: schema.extCron.next_ts }).from(schema.extCron).where(eq(schema.extCron.name, jobName)).get();
        const nextTs = stored?.next_ts ?? new Date(Date.now() - 1).toISOString();
        if (!stored) host.db.insert(schema.extCron).values({ name: jobName, next_ts: nextTs }).run();
        host.cronNames.add(jobName);
        host.trackCleanup(name, () => { host.scheduler.remove(jobName); host.cronNames.delete(jobName); });
        host.scheduler.add({
          name: jobName,
          everyMs: seconds * 1000,
          nextTs,
          journal: host.journal,
          persist: (iso) => {
            host.db.update(schema.extCron).set({ next_ts: iso }).where(eq(schema.extCron.name, jobName)).run();
          },
          run: async () => {
            try {
              await job();
            } catch (e) {
              console.error(`ext ${jobName}: job failed:`, e);
              throw e; // 抛回调度器:该 occurrence 记 "failed"(失败可审计;不吞成成功)
            }
          },
        });
      },
      channel(def) {
        if (!granted.has("channel")) deny("channel");
        const bus = host.channels;
        if (!bus) throw new Error(`ext ${name}: channel bus unavailable (daemon bug)`);
        // issue#128 渠道输出契约装载闸:仍带已删除的 sendCard(旧 v1 契约),或未声明 manifest_version(新旧无法区分)→ 显式跳过该渠道 + 可行动告警;
        // 跳过≠失败,daemon 不崩,绝不静默降级放行(旧 send(target, text) 拿到 OutputDoc 会渲染成垃圾/把 [object Object] 发出)。
        const legacyCard = "sendCard" in def && typeof def.sendCard === "function";
        if (legacyCard || !manifestVersionAtLeast(def, CHANNEL_MANIFEST_VERSION)) {
          const why = legacyCard
            ? "仍带已删除的 sendCard(issue#128 渠道输出契约 v2 已删卡片中间形)"
            : `manifest_version 缺失或低于 ${CHANNEL_MANIFEST_VERSION}(新旧契约无法区分,fail-closed 跳过)`;
          console.warn(
            `ext ${name}: channel "${def.name}" skipped(${why})——迁移:api.channel({ name, manifest_version: ${CHANNEL_MANIFEST_VERSION}, send(target, OutputDoc|string), stream?(target, snapshots), caps: { stream, formats, callbacks }, capabilities: ["dm","group","media"] });旧契约不静默降级`,
          );
          return async () => {};
        }
        bus.register(def);
        // #129 重载/拆卸先中断该渠道(按适配器名前缀)全部在途投递流(await 迭代器 return()),再摘适配器。
        host.trackCleanup(name, async () => {
          await bus.clearLive?.(def.name);
          bus.unregister?.(def.name);
        });
        if (def.onWorkerReport) {
          host.setReportHook(def.name, def.onWorkerReport);
          host.trackCleanup(name, () => host.setReportHook(def.name, undefined)); // issue#86 #6:重载零双投递
        }
        // issue#131 回执链:入站信封可带不透明引用 ref(「按钮被点」这类回执);原样交 ChannelManager.ingest 过引用闸
        // (反查失败=不建票不进模型;成功=消费后建票并把引用记进票面归属)。
        return (e) => bus.ingest(def.name, e.target, e.user, e.text, def.resolveSender ? def.resolveSender(e) ?? undefined : undefined, e.ref);
      },
      exec(provider) {
        if (!granted.has("exec")) deny("exec");
        if (!host.execs) throw new Error(`ext ${name}: exec registry unavailable (daemon bug)`);
        host.execs.register(provider);
        console.log(`ext ${name}: exec provider "${provider.name}" registered`);
        host.trackCleanup(name, () => host.execs?.unregister(provider.name));
      },
      http(def) {
        if (!granted.has("http")) deny("http");
        if (!host.http) throw new Error(`ext ${name}: http registry unavailable (daemon bug)`);
        const path = `/v1/plugin/${name}/${def.path.replace(/^\/+/, "")}`;
        host.http.register(def.method, path, def.handler);
        console.log(`ext ${name}: http ${def.method} ${path} mounted`);
        host.trackCleanup(name, () => host.http?.unregister(def.method, path));
      },
      page(def) {
        if (!granted.has("http")) deny("http");
        if (!host.http) throw new Error(`ext ${name}: http registry unavailable (daemon bug)`);
        const entry = host.http.registerPage(name, def);
        console.log(`ext ${name}: page ${entry.name} → ${entry.path}`);
        host.trackCleanup(name, () => host.http?.unregisterPage(name, def.name));
      },
      logSink(sink) {
        // issue#87 A7②:未声明 "log_sink" 直接 fail-closed(不进默认组);sink 名命名空间防跨插件劫持。
        if (!granted.has("log_sink")) deny("log_sink");
        const qualified = `${name}:${sink.name}`;
        const off = host.logSinks.register({
          name: qualified,
          append: (batch) => sink.append(batch),
          flush: () => sink.flush(),
        });
        console.log(`ext ${name}: log sink "${qualified}" registered`);
        host.trackCleanup(name, off); // 注销句柄幂等,随插件拆卸/重载摘除
      },
      piExtension(def) {
        // issue#49:未声明 "pi_extension" 直接 fail-closed(不进默认组);声明面校验全在装载期抛。
        if (!granted.has("pi_extension")) deny("pi_extension");
        if (!isFlatName(def.name)) throw new Error(`pi 扩展名不合法(扁平名 ^[a-z0-9][a-z0-9._-]{0,63}$): ${def.name}`);
        const qualifiedName = qualifyExtName(name, def.name);
        if (!isFlatName(qualifiedName)) throw new Error(`插件名 "${name}" 无法命名空间化,pi 扩展 ${def.name} 声明被拒`);
        if (def.config !== undefined && hasInlineSecrets(def.config)) {
          throw new Error(`pi 扩展 ${def.name} config 含明文密钥:走 env: 引用或宿主代办(配置注入拒写明文,issue#49)`);
        }
        host.piExtDecls.push({
          name: def.name,
          qualifiedName,
          source: `plugin:${name}`,
          file: host.resolveExtFile(modFile, def.file),
          ...(def.aliases ? { aliases: def.aliases } : {}),
          readOnlySafe: def.readOnlySafe === true,
          required: def.required === true,
          ...(def.config !== undefined ? { config: def.config } : {}),
        });
        console.log(`ext ${name}: pi extension "${qualifiedName}" declared${def.required ? " (required)" : ""}`);
      },
      env: {
        get: (envName: string): string | undefined => envLookup(envName).value,
        require(envName: string): string {
          const { key, value } = envLookup(envName);
          if (!value) throw new Error(`env "${envName}" 缺失或已过期(读取视同缺失)——cospi env set ${key} <值> 供给`);
          return value;
        },
        invalidate(envName: string): void {
          const { key } = envLookup(envName); // 闸:只许动自己 scope 声明过的键
          host.engine.envInvalidate(key);
        },
      },
      // ---- issue#109 五词动词面 + 两支撑面(域闸;机制与老成员同源,老成员保持零迁移) ----
      event: {
        on(fn) {
          needDomain("event");
          const unsub = host.bus.subscribe((e) => {
            const { subject: _subject, ts: _ts, ...data } = e.context;
            return fn({
              ts: typeof e.context.ts === "string" ? e.context.ts : e.timestamp.toISOString(),
              type: e.type === "cospi" ? e.action : `${e.type}:${e.action}`,
              subject: e.sessionKey,
              data,
            });
          });
          host.trackCleanup(name, () => { unsub(); });
          return host.trackEventUnsub(unsub);
        },
        publish(input) {
          needDomain("event");
          return host.engine.addTrigger({ source: input.source ?? "webhook", kind: input.kind, text: input.text, key: input.key, sameSince: input.sameSince });
        },
      },
      ticket: {
        submit(input) {
          needDomain("ticket");
          const r = host.engine.submit({
            text: input.text,
            trigger: input.trigger ?? formatTrigger({ instance: host.engine.nodeId, lane: "cron", identity: input.consumer ?? "cron" }),
            replyTo: input.replyTo ?? `cron:${name}`,
            consumer: input.consumer,
            alias: input.alias,
            origin: input.origin,
            public: input.public,
            hop_count: input.hop_count,
            origin_node: input.origin_node,
          });
          return { ticketId: r.ticketId };
        },
        find(origin) {
          needDomain("ticket");
          const t = host.engine.ticketByOrigin(origin);
          return t ? { id: t.id, stage: t.stage } : null;
        },
        get(ticketId) {
          needDomain("ticket");
          const t = host.engine.getTicket(ticketId);
          return t ? { id: t.id, stage: t.stage, origin: t.origin } : null;
        },
        close(ticketId, note) {
          needDomain("ticket");
          return host.engine.closeTicket(ticketId, note);
        },
        hold(ticketId, question, options, defaultOption) {
          needDomain("ticket");
          return host.engine.askHuman(ticketId, { question, options, defaultOption });
        },
        receipt(ticketId, choice, opts) {
          needDomain("ticket");
          return host.engine.replyHuman(ticketId, choice, opts ?? {});
        },
      },
      executor: {
        register(provider) {
          needDomain("executor");
          if (!host.execs) throw new Error(`ext ${name}: exec registry unavailable (daemon bug)`);
          host.execs.register(provider);
          console.log(`ext ${name}: exec provider "${provider.name}" registered`);
          host.trackCleanup(name, () => host.execs?.unregister(provider.name));
        },
        processor(def) {
          needDomain("executor");
          host.processors.register(def, { plugin: name });
          console.log(`ext ${name}: processor "${def.id}" (${def.family}) registered`);
        },
        scanRule(def) {
          needDomain("executor");
          host.processorScanner.add({ id: `${name}:${def.id}`, scan: def.scan }, { plugin: name });
        },
      },
      report: {
        notify(input) {
          needDomain("report");
          return host.engine.addEffect(effectKind(name, "notify"), { text: input.text, target: input.target ?? null, link: input.link ?? null }, input.once);
        },
        format(def) {
          needDomain("report");
          // 命名空间收口 → 注册表装载期校验(重复注册/坏 schema/空 description 直接抛,插件装载失败)。
          const qualified = qualifyFormatId(name, def.id);
          const spec = formatRegistry().register({ id: qualified, description: def.description, schema: def.schema });
          host.ownedFormats.add(spec.id);
          host.trackCleanup(name, () => {
            host.ownedFormats.delete(spec.id);
            formatRegistry().unregister(spec.id);
          });
          console.log(`ext ${name}: output format "${spec.id}" registered`);
          return { id: spec.id };
        },
      },
      model: {
        provide(def) {
          needDomain("model");
          if (!def.alias) throw new Error("model.provide 需要 alias(模型供给声明)");
          host.modelProvides.set(`${name}:${def.alias}`, { plugin: name, alias: def.alias, ...(def.class !== undefined ? { class: def.class } : {}), ...(def.endpoint !== undefined ? { endpoint: def.endpoint } : {}) });
          host.engine.emit("model.provided", `model:${def.alias}`, { plugin: name, class: def.class ?? null });
          return { ok: true };
        },
      },
      get deps(): Record<string, unknown> {
        // requires entries are guaranteed loaded (ok status) before setup runs, so services are settled.
        return Object.fromEntries((entry.requires ?? []).map((r) => [r, host.services.get(r)]));
      },
      onStop(fn) {
        host.stopHooks.push(fn);
        // issue#86 #6:teardown 摘出全局表并 await 完成(含 server close)——旧实例收尾完成之后才装载新实例;
        // 全局 stop() 不再重跑已拆实例的钩子(零双收尾)。
        host.trackCleanup(name, async () => {
          const i = host.stopHooks.indexOf(fn);
          if (i >= 0) host.stopHooks.splice(i, 1);
          await fn();
        });
      },
      log(msg) {
        console.log(`[ext:${name}] ${msg}`);
      },
      redact(text) {
        return host.redact(text); // 无闸:脱敏只会少给信息,不会多出能力
      },
      stateDir: host.stateDir,
    };
  }
}
