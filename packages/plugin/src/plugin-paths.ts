/**
 * 插件引用形状与依赖形状的唯一真源(issue#215)。
 *
 * ⛔ 本文件只 import node 内置(node:fs / node:path):`@cospi/plugin` 与 `@cospi/cli` 两条链都 import 它 ⇒ 依赖方向不成环。
 *
 * 为什么要有一份**共用**的形制判定:`cospi upgrade` / `cospi doctor` 的反查面与插件装载链
 * (`PluginHost.load` → `LocalPluginLoader.load` + `plugins.json` 的 `module`)过去各写一份引用形制判定
 * ⇒ 同一份声明解析出**不同清单** ⇒ 升级期反查扫不到 = 静默降级(装上了不干活且不报错)。
 * 所以:形制词表写在本文件一次,两条链都 import 它;⛔ 不在主仓 / 市场仓重抄「4 形」字面量。
 *
 * `plugins` 面 4 形(`module` 与模板 `plugins` 面写的都是引用,⚠ 4 形全部要认得):
 * ① `plugins/<name>.ts`(带 `plugins/` 前缀 + 带类型)② `plugins/<name>`(带 `plugins/` 前缀 + 无类型 ⇒ 包形态)
 * ③ `file:<路径>`(⚠ 市场条目:只当分发引用,⛔ 不是 npm 依赖 ⇒ 不去 `node_modules` 找它)
 * ④ 裸名:`@cospi/<name>` / `<name>` / `<name>@<version>`(npm 依赖形态 ⇒ 去 `node_modules/<键>` 找)
 *
 * 两条不飞仓外的纪律(= 反例① 的成因,写这套解析时必须守住):
 * - ⛔ `x.ts` 形态 = **相对 `plugins/` 的相对段** ⇒ 探主仓 `plugins/x.ts` + `<stateDir>/plugins/x.ts` 两处(同值);
 *   把它解析成 `<解析根>/x.ts`(仓库根 / `cospi-home/x.ts`)= 飞仓外 + 静默降级(那条链上它永远 0 命中)。
 * - ⛔ `plugins/<name>` 形态 = 包形态 ⇒ 探主仓 `plugins/<name>` + 项目 `node_modules/<name>`(键不转 scope)。
 * - ⛔ `@cospi/<name>` 与 `<name>` **同键** ⇒ `@cospi/<name>` 优先(主仓 `plugins/<name>.ts` 赢)。
 * - ⛔ `file:` 与归档尾缀(`tgz`/`tar.gz`/`zip`)**不是依赖**:主仓 `deps` 那条把 `file:` 也当依赖解析 = 错。
 *
 * 3 类尾缀(`!` 之后,不参与寻址 ⇒ 先剥):`!<sha256 前缀>` = 完整性校验;`!private` = 主仓自验面 ⇒ 不参与分发。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** 引用面/依赖面共用的类型段:文件形态必须带类型;裸包名(4 形之 ④)不带类型 ⇒ 走 `node_modules/<键>` 反查。 */
export const MODULE_FILE_EXTS: readonly string[] = [".md", ".txt", ".mjs", ".ts", ".js", ".json", ".wasm", ".node", ".cjs", ".esbuild", ".db", ".tsbuildinfo", ".log", ".sh"];

/** 归档形态尾缀(`file:` 之外允许的分发形态;与 `file:` **互斥**,都算市场条目)。 */
export const ARCHIVE_EXTS: readonly string[] = [".tgz", ".tar.gz", ".zip"];

/** 单实例禁令:插件不把 SDK / core 当第三方依赖再装一份(那会装出**第二个实例** = 行为不可预期)。 */
export const SELF_PACKAGES: readonly string[] = ["@cospi/plugin", "@cospi/core"];

/** 目录形态的入口候选(⚠ 单文件形态跳过这一面;⛔ 不是「取第一个 `.ts`」)。 */
export const PLUGIN_ENTRY_CANDIDATES: readonly string[] = ["src/index.ts", "index.ts"];

/** `pluginApi` 可加载区间:0 / 缺省 = legacy 面(照旧放行),1 = 当前面;区间外 = 显式跳过 + 告警(不猜面)。 */
export const PLUGIN_API_RANGE: readonly number[] = [0, 1];

/** 当前 Plugin SDK 面版本(`pluginApi` 缺省值)。 */
export const PLUGIN_API_VERSION = 1;

/** 运行时档封闭词表(声明面;`bun` / `bun-isolated` 走子进程档,缺 `bun` = 显式跳过)。 */
export const PLUGIN_RUNTIMES = ["node", "bun", "bun-isolated"] as const;
export type PluginRuntime = (typeof PLUGIN_RUNTIMES)[number];

/** `deps` 条数上限(超过 = 这个插件不该自带依赖树)。 */
export const DEPS_MAX = 8;

/** 单包解包体积上限(200 MiB;只在调用方给了实测值时比对,不做「先解包再试」)。 */
export const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;

/** 一条引用/依赖的形态:`file` = 文件 / 归档 / 市场条目,`package` = 包名或目录形态(无类型 ⇒ 去 `node_modules/<键>` 找)。 */
export type ModuleRefKind = "file" | "package";

/** 一条引用/依赖在每个解析根处的落点形态(2 类 ⇒ `plugins/` 内两处同值;⛔ 没有「解析根根目录」这一类)。 */
export type ModuleRefLanding = "main" | "state" | "node_modules";

/** 反查结果:`dir === null && resolved === null` = 4 形都 0 命中 = 假引用 ⇒ 调用方必须点名(不留静默空清单)。 */
export interface ModuleRef {
  ref: string;
  kind: ModuleRefKind;
  /** 命中的目录;null = 0 命中。 */
  dir: string | null;
  /** 解析标识:包形态 = `<name>@<version>`(单实例对账用),文件形态 = 相对 `plugins/` 的相对段。 */
  resolved: string | null;
}

/** 剥 `!` 尾缀后的引用头(空串 = 这条引用不成立)。 */
export function moduleRefHead(spec: unknown): string {
  if (typeof spec !== "string") return "";
  return spec.trim().split("!")[0]?.trim() ?? "";
}

/** `!` 尾缀拆解:`x!private` ⇒ `{private:true}`;`x!abc1234…` ⇒ `{integrity:"abc1234…"}`(不参与寻址)。 */
export function moduleRefTail(spec: string): { integrity: string | null; private: boolean } {
  const i = spec.indexOf("!");
  if (i < 0) return { integrity: null, private: false };
  const tail = spec.slice(i + 1).trim();
  return tail === "private" ? { integrity: null, private: true } : { integrity: tail === "" ? null : tail, private: false };
}

/** `pluginApi` 声明轴闸:声明 ≠ 支持 ⇒ 拒因(与 `hostGateReason` 同口径:不猜面,不静默降级)。 */
export function pluginApiGateReason(api: number | undefined): string | null {
  if (api === undefined || api === 0) return null;
  return PLUGIN_API_RANGE.includes(api) ? null : `pluginApi ${api} 不在可加载区间 [${PLUGIN_API_RANGE.join(", ")}]:显式跳过(不猜面)`;
}

/** `runtime` 轴闸:词表封闭 ⇒ 未知档 = 拒因(⛔ 不回落 `node`:回落 = 静默降级)。 */
export function runtimeGateReason(runtime: string | undefined): string | null {
  if (runtime === undefined) return null;
  return (PLUGIN_RUNTIMES as readonly string[]).includes(runtime) ? null : `未知运行时档 runtime: ${runtime}(词表封闭,不回落 node)`;
}

/** 是不是归档形态(③ 的另一写 `plugins/<n>.tgz`;⚠ 归档**不算** `file:` 依赖)。 */
export function archiveKind(spec: unknown): boolean {
  if (typeof spec !== "string") return false;
  const h = moduleRefHead(spec).toLowerCase();
  return ARCHIVE_EXTS.some((x) => h.endsWith(x));
}

/** `file:<路径>` = 市场条目 ⇒ 不进依赖安装链、不进 `node_modules` 解析(缺供给 = 403 `ENV_PROVIDE_MISSING` ⇒ 502,不是「网络故障」)。 */
export function fileLike(spec: unknown): boolean {
  return typeof spec === "string" && moduleRefHead(spec).startsWith("file:");
}

/**
 * 剥掉引用/依赖尾上的 `@<version>` 段(`!` 尾缀已由 `moduleRefHead` 剥掉)。
 * ⚠ 段里带 `/` ⇒ 整串是作用域包名(`@cospi/x`)⇒ 不剥;裸名带版本(`telegram@2.0.0`)⇒ 剥 ⇒ 拿去 `node_modules/<键>` 反查。
 */
function stripDepVersion(spec: unknown): string {
  const h = moduleRefHead(spec);
  const at = h.lastIndexOf("@");
  if (at <= 0 || h.indexOf("/", at + 1) >= 0) return h;
  return h.slice(0, at);
}

/** 是不是自引用(SDK / core 自己;⚠ `@cospi/x@<version>` 与 `@cospi/x/sub` 同判定 = 单实例纪律不漏锁版写法)。 */
export function isSelfPackage(ref: unknown): boolean {
  const name = stripDepVersion(ref);
  return SELF_PACKAGES.some((p) => name === p || name.startsWith(`${p}/`));
}

/**
 * 把引用折回**寻址用的 name 键**:`x.ts` / `plugins/x.ts` / `./plugins/x.ts` / `home/plugins/x.ts` ⇒ `x`;
 * `@cospi/x` / `@cospi/x@1.2.3` ⇒ `x`;`x@1.2.3` ⇒ `x`;`x.ts!abc1234` ⇒ `x`(⚠ `!` 尾缀与 `@version` 段都先剥)。
 * 主仓 `plugins/<name>` 路径键与包名键 `@cospi/<name>` **同键** ⇒ 两条链认同一份声明(⚠ 同键时主仓优先)。
 */
export function pluginModuleId(spec: string): string {
  const h = moduleRefHead(spec);
  if (h === "" || h.startsWith("file:")) return "";
  // ⛔ 先取相对 `plugins/` 的相对段 ⇒ `plugins/x.ts` 与 `x.ts` 折回同一颗键(⛔ 不折成 `<根>/x.ts` = 飞仓外)。
  const rel = pluginRelativePath(h);
  return stripDepVersion(rel).replace(/^@cospi\//, "").replace(/\.ts$/, "");
}

/** `module` / `plugins` 面引用 → 相对 `plugins/` 的**相对段**(⛔ 解析成 `<解析根>/x.ts` = 飞仓外 = 静默降级)。 */
export function pluginRelativePath(module: string): string {
  const h = moduleRefHead(module);
  if (h === "") return "";
  const i = h.lastIndexOf("plugins/");
  if (i >= 0) return h.slice(i + "plugins/".length);
  return h.replace(/^\.?\//, "").replace(/^file:/, "");
}

/**
 * 一条引用在每个解析根处的**探序**(顺序即优先级;`landing` 只用于报错时点名是哪一处 0 命中)。
 *
 * - ① `plugins/<n>.ts` 与 `x.ts` ⇒ `plugins/<n>.ts`:主仓 `plugins/`(main)+ state 目录 `plugins/`(state)**同值两处**。
 * - ② `plugins/<n>` 与 `n`(目录形态)⇒ `plugins/<n>`(main + state)+ `node_modules/<n>`(项目 `node_modules`)。
 * - ④ `@cospi/<n>` / `@cospi/<n>@<ver>` ⇒ `plugins/<n>.ts`(主仓优先)→ `node_modules/<@cospi/n>` → `node_modules/<n>`。
 */
export function moduleRefCandidates(spec: unknown): { landing: ModuleRefLanding; probe: string }[] {
  const h = moduleRefHead(spec);
  if (h === "" || h.startsWith("/") || h.startsWith("..") || /^[A-Za-z]:[\\/]/.test(h) || isSelfPackage(h)) return [];

  const out: { landing: ModuleRefLanding; probe: string }[] = [];
  const push = (landing: ModuleRefLanding, probe: string): void => {
    if (probe !== "" && !out.some((x) => x.probe === probe && x.landing === landing)) out.push({ landing, probe });
  };

  // ③ `file:<路径>` / 归档 = 市场条目:只当分发引用 ⇒ 两个落点探完就点名(⛔ 不去 node_modules 找它)。
  if (fileLike(h) || archiveKind(h)) {
    const rel = pluginRelativePath(h);
    push("main", join("plugins", rel));
    push("state", join(".cospi", "plugins", rel));
    return out;
  }
  const rel = pluginRelativePath(h);
  const scoped = rel.replace(/@[^/]*$/, "");
  const bare = scoped.replace(/^@cospi\//, "");

  // ① 单文件形态(带类型):`plugins/<段>` 与 `.cospi/plugins/<段>` 两处同值 ⇒ `x.ts` 与 `plugins/x.ts` 同值。
  if (MODULE_FILE_EXTS.some((x) => h.endsWith(x))) {
    push("main", join("plugins", rel));
    push("state", join(".cospi", "plugins", rel));
    return out;
  }
  // ②④ 包形态(无类型 ⇒ 4 形之 ② 与 ④ 同物):主仓/状态目录 `plugins/<键>` → 项目 `node_modules/<键>`(单实例)。
  push("main", join("plugins", scoped));
  push("state", join(".cospi", "plugins", scoped));
  if (bare !== scoped) {
    push("main", join("plugins", bare));
    push("state", join(".cospi", "plugins", bare));
  }
  push("node_modules", join("node_modules", scoped));
  if (bare !== scoped) push("node_modules", join("node_modules", bare));
  return out;
}

/** 是不是「引用」形状(4 形之一,⛔ `file:` / 绝对路径 / 自引用引用都不算 ⇒ 那些不是引用也不是依赖)。 */
export function isModuleRef(spec: unknown): spec is string {
  return moduleRefCandidates(spec).length > 0;
}

/** 别名(与 `isModuleRef` 同物:主仓与 market 仓两侧都按这个名字 import,少一处抄写)。 */
export function isPluginModuleRef(spec: unknown): spec is string {
  return isModuleRef(spec);
}

/**
 * 解析根(⚠ `stateDir`/`home` 排第一:同名时 state 目录副本赢;⚠ `../cospi` 是**相对 `home` 的父级**)。
 * `COSPI_REPO` = `COSPI_ROOT` 别名(同键,与 `marketresolve.ts` 的 `mainRepoRoot` 同源 ⇒ 不引第二套键名)。
 */
export function moduleRefRoots(home: string, env: Record<string, string | undefined> = process.env): string[] {
  const repo = env.COSPI_REPO ?? env.COSPI_ROOT ?? join(home, "..", "cospi");
  return [home, join(home, ".cospi"), join(home, "node_modules"), repo];
}

/**
 * 反查(升级链 + 装载链 + 安装链共用):一条引用至少命中一处才算「可解析」。
 * 0 命中 ⇒ `dir`/`resolved` 同时为 null ⇒ 调用方必须点名(= 假引用 = 静默降级 ⇒ 拒,不静默)。
 */
export function resolveModuleRefs(refs: readonly string[], roots: readonly string[]): ModuleRef[] {
  const out: ModuleRef[] = [];
  for (const raw of refs) {
    const ref = raw.trim();
    if (ref === "") continue;
    const cands = moduleRefCandidates(ref);
    if (cands.length === 0 || moduleRefTail(ref).private) {
      out.push({ ref, kind: fileLike(ref) || archiveKind(ref) ? "file" : "package", dir: null, resolved: null });
      continue;
    }
    let hit: { path: string; pkg: string | null } | undefined;
    for (const root of roots) {
      for (const cand of cands) {
        const abs = join(root, cand.probe);
        if (!existsSync(abs)) continue;
        if (cand.probe.endsWith(".ts")) {
          hit = { path: abs, pkg: null };
          break;
        }
        const pkg = join(abs, "package.json");
        if (existsSync(pkg)) {
          const json = readName(readFileSync(pkg, "utf8"));
          hit = { path: abs, pkg: json ?? null };
          break;
        }
        const entry = PLUGIN_ENTRY_CANDIDATES.map((e) => join(abs, e)).find((e) => existsSync(e));
        if (entry !== undefined) {
          hit = { path: entry, pkg: null };
          break;
        }
      }
      if (hit !== undefined) break;
    }
    if (hit === undefined) {
      out.push({ ref, kind: MODULE_FILE_EXTS.some((x) => ref.endsWith(x)) ? "file" : "package", dir: null, resolved: null });
      continue;
    }
    const dir = dirname(hit.path);
    out.push({ ref, kind: hit.pkg === null ? "file" : "package", dir, resolved: hit.pkg ?? (fileLike(ref) ? pluginRelativePath(ref) : null) });
  }
  return out;
}

function readName(json: string): string | null {
  try {
    const o = JSON.parse(json) as { name?: string; version?: string };
    return o.name === undefined ? null : `${o.name}@${o.version ?? "?"}`;
  } catch {
    return null;
  }
}

/** `deps` 项的形状(⚠ `file:` 只当市场条目;归档尾缀不算 `file:`,两者都**不参与依赖安装**)。 */
export interface DepRef {
  pkg: string;
  version: string | null;
  fileLike: boolean;
  archive: boolean;
  self: boolean;
}

/**
 * `deps` 键:空 / 缺省 = 零运行时依赖 = **离线可装**;写了必须**精确锁版**(`名@版本`)。
 * `*` / `^1.2.3` / `latest` ⇒ `version: null` = 不合规声明 ⇒ `installDeps` 拒(与「通配 ⇒ 502 拒」同源)。
 * `@cospi/plugin` / `@cospi/core` 不算依赖(`self: true` ⇒ 主仓侧跳过 = 单实例纪律,不是「少一个依赖」)。
 */
export function packageDeps(deps: readonly string[] | undefined): DepRef[] {
  if (deps === undefined || deps.length === 0) return [];
  const out: DepRef[] = [];
  for (const one of deps) {
    const clean = one.trim();
    if (clean === "" || clean === "*") continue;
    if (archiveKind(clean)) {
      out.push({ pkg: clean, version: null, fileLike: false, archive: true, self: false });
      continue;
    }
    if (isSelfPackage(clean)) {
      const name = stripDepVersion(clean);
      out.push({ pkg: name, version: name === clean ? null : clean.slice(name.length + 1), fileLike: false, archive: false, self: true });
      continue;
    }
    const colons = (clean.match(/:/g) ?? []).length;
    if (colons === 2) {
      const [pkg, protocol, tail] = clean.split(":");
      if (pkg === undefined || protocol === undefined || tail === undefined) continue;
      out.push({ pkg: `${pkg}:${protocol}`, version: /^\d+\.\d+\.\d+$/.test(tail) ? tail : null, fileLike: protocol === "file", archive: false, self: false });
      continue;
    }
    if (colons > 2) continue;
    const at = clean.lastIndexOf("@");
    if (at <= 0) {
      out.push({ pkg: clean, version: null, fileLike: false, archive: false, self: false });
      continue;
    }
    const pkg = clean.slice(0, at);
    const version = clean.slice(at + 1);
    out.push({ pkg, version: /^\d+\.\d+\.\d+$/.test(version) ? version : null, fileLike: false, archive: false, self: false });
  }
  return out;
}

/** 依赖安装结果:⚠ 离线 / 未锁版 / 超数 / 缺执行面 = **拒 + 点名**,不降级放行、不自动重试。 */
export type DepInstall = { ok: true; installed: string[]; skipped: false } | { ok: false; skipped: true; reason: string };

/**
 * 插件包依赖安装的安全闸(#215 第 6 项):`--ignore-scripts` 默认开 + 只装 production 依赖 + **离线 = 拒装**。
 * **不设依赖白名单**(白名单 = 把生态挡在门外):封闭词表 + 版本钉死挡住 90% 的 supply-chain 面,
 * 其余靠 scripts 关 / production 过滤 / 条数上限兜 ⇒ 缺供给不静默降级。
 */
export function installDeps(opts: {
  /** 插件包落盘根(`<stateDir>/plugins/<id>` 或主仓 `plugins/<id>`)。 */
  pkgDir: string;
  /** `deps` 键值;省略 / 空 = 不装依赖(= 离线可装)。 */
  deps?: readonly string[];
  /** `cospi plugin install --no-deps`(显式给值才生效)。 */
  noDeps?: boolean;
  /** `cospi plugin install --pm <pm>`;缺值 ⇒ 用 `projectPm`,两者都缺 ⇒ 拒(缺执行面不硬装)。 */
  pm?: "pnpm" | "npm";
  /** 注入执行面(CLI 与测试共用这一套):跑 `pm` 并返回退出码与输出。 */
  spawn?: (cmd: string, args: readonly string[], opts: { cwd: string; timeout: number }) => { code: number; out: string };
  /** 离线判定(false = 拒装)。 */
  online?: boolean;
  /** 项目包管理器探测结果(`--pm` 没给值时的缺省)。 */
  projectPm?: "pnpm" | "npm";
  /** 单包解包体积上限(字节);`undefined` = 不查(用 `MAX_UNPACKED_BYTES` 传进来)。 */
  maxBytes?: number;
  /** 实际解包体积(字节)。 */
  unpackedBytes?: number;
}): DepInstall {
  const all = packageDeps(opts.deps);
  const deps = all.filter((d) => !d.archive && !d.fileLike && !d.self);
  if (all.length > DEPS_MAX) {
    return { ok: false, skipped: true, reason: `deps 超过 ${DEPS_MAX} 条(${all.length} 条):一个插件不该背这么多运行时依赖` };
  }
  const unpinned = deps.filter((d) => d.version === null).map((d) => d.pkg);
  if (unpinned.length > 0) {
    return { ok: false, skipped: true, reason: `deps 未钉精确版本(要 名@版本):${unpinned.join(", ")};无依赖请省略 deps 键` };
  }
  if (opts.maxBytes !== undefined && opts.unpackedBytes !== undefined && opts.unpackedBytes > opts.maxBytes) {
    return { ok: false, skipped: true, reason: `包体超限(${opts.unpackedBytes} > ${opts.maxBytes} 字节):拒装,不做「先解包再试」` };
  }
  if (deps.length === 0) return { ok: true, installed: [], skipped: false };
  if (opts.noDeps === true) {
    return { ok: false, skipped: true, reason: `--no-deps:不装第三方依赖(${deps.map((d) => `${d.pkg}@${d.version}`).join(", ")}),该包缺依赖 ⇒ 装载会失败` };
  }
  if (opts.online === false) {
    return { ok: false, skipped: true, reason: `离线环境:拒绝安装第三方依赖(${deps.map((d) => `${d.pkg}@${d.version}`).join(", ")})。要离线用插件请把依赖随包分发(精确锁版)` };
  }
  const pm = opts.pm ?? opts.projectPm;
  const spawn = opts.spawn;
  if (pm === undefined || spawn === undefined) {
    return { ok: false, skipped: true, reason: `缺包管理器执行面(pm=${pm ?? "未声明"}):拒绝安装依赖(不做「先装再试」)` };
  }
  const specs = deps.map((d) => `${d.pkg}@${d.version}`);
  const args = pm === "pnpm" ? ["add", "--ignore-scripts", "--prod", ...specs] : ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
  const run = spawn(pm, args, { cwd: opts.pkgDir, timeout: 120_000 });
  if (run.code !== 0) return { ok: false, skipped: true, reason: `依赖安装失败(${pm} exit ${run.code}):${run.out.slice(0, 160)}` };
  return { ok: true, installed: specs, skipped: false };
}
