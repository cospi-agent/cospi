// issue#72 升级流水线(cospi upgrade):多包锁步 → 计划预览 → 停服快照 → 一次安装 → 受管文件重放
// (以新装 CLI 为准)+ 版本迁移 → 零模型试跑验活 → 失败自动回滚。复用既有原语(applyManagedFiles /
// createBackup / write.lock 单写者 / doctor),不引入迁移框架;试跑探针全程零模型调用(零 token 成本)。
//
// 六步口径(与 docs/upgrade.md 对齐):
//   ① 预检:安装态判定(源码仓拒做)、包管理器(lockfile 优先)、@cospi/* 清单、registry 目标版本锁步校验、git 脏警告
//   ② 计划:包 diff、受管文件将更新/用户改写保留、市场插件与技能提示;--dry-run 在此退出(零写入)
//   ③ 快照:daemon 在跑先停(Windows 文件锁)→ package.json/lockfile 字节 + 受管文件字节 + PRAGMA user_version
//      → 默认 backup 到 <runtime>/upgrade-backups/pre-<from>-<ts>.tar.gz(不进 git、不进后续备份)
//   ④ 安装:package.json 全部 @cospi/* 一次改写到目标**精确版本**(锁步,不留半新半旧;issue#73 不留范围符)
//      → <pm> install 重算 lockfile;失败即按字节复原并退出
//   ⑤ 重放:新装 CLI 跑 managed-replay(applyManagedFiles + migrations/ 幂等迁移钩子)
//   ⑥ 试跑:拉起新 daemon → /admin/health 就绪且版本身份=目标 + doctor 无 error + 四层版本一致;
//      失败自动回滚(命令仍以非零退出码返回)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveRuntime, writeAtomic, SqliteDeployStore, contentDigest, openDb } from "@cospi/core";
import { createBackup } from "./backup.ts";
import { withWriteLock } from "./lock.ts";
import { chainGates, chainSourcesOf, compareStateFace, mainRepoRoot, readChainFile, resolveModuleRefs, stateFace } from "./marketresolve.ts";
import { cliCospiDeps, detectPm, detectPmByLock, planManagedFiles, PM_LOCKFILES, MANAGED_RECORD, type ManagedPlanItem, type PackageManager } from "./scaffold.ts";
import { apiHostAt } from "./listen.ts";

const COSPI_PREFIX = "@cospi/";

// ---------- 读取面(纯读,预检/状态/计划/体检共用) ----------

/** CLI 自身版本:源码布局(packages/cli/src)与发包布局(dist/)同一取法——模块上级的 package.json。 */
export function cliVersion(): string {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
    return manifest && typeof manifest === "object" && "version" in manifest && typeof manifest.version === "string" ? manifest.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** 运行中的 CLI 入口(工程没装 @cospi/cli 时的回落:managed-replay/doctor 用同一份代码自证)。 */
function selfCli(): string {
  const js = join(import.meta.dirname, "main.js");
  return existsSync(js) ? js : join(import.meta.dirname, "main.ts");
}

/** 已记号的迁移 id(防重放):读不到账本 = 空数组(不是「没有迁移」的断言)。 */
function appliedMigrations(home: string): string[] {
  try {
    return readUpgradeRecord(home).migrations;
  } catch {
    return [];
  }
}

/** daemon pid(存活才有);Windows 跨会话/跨用户 EPERM=进程在,只是不许探(同 cmdStop 口径)。 */
export function readDaemonPid(home: string): number | null {
  try {
    const pid = Number(readFileSync(join(home, "daemon.pid"), "utf8").trim());
    if (!Number.isFinite(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
      return pid;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM" ? pid : null;
    }
  } catch {
    return null;
  }
}

/** gw 端口(state 根 gw.json;缺省 3470)。 */
export function readGwPortAt(home: string): number {
  try {
    const gw: unknown = JSON.parse(readFileSync(join(home, "gw.json"), "utf8"));
    return gw && typeof gw === "object" && "port" in gw && typeof gw.port === "number" ? gw.port : 3470;
  } catch {
    return 3470;
  }
}

/** 工程内装的 @cospi/<name> 实装版本(node_modules)。 */
export function installedVersion(home: string, name: string): string | null {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(home, "node_modules", ...name.split("/"), "package.json"), "utf8"));
    return manifest && typeof manifest === "object" && "version" in manifest && typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

export interface InstalledCli {
  bin: string;
  version: string | null;
}

/** 工程内装的 @cospi/cli 入口:升级试跑/受管重放必须用「新装的这份」;没装才回落到运行中的 CLI。 */
export function installedCli(home: string): InstalledCli | null {
  const dir = join(home, "node_modules", "@cospi", "cli");
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (!manifest || typeof manifest !== "object" || !("bin" in manifest)) return null;
    const bin: unknown = manifest.bin;
    const rel = typeof bin === "string" ? bin : bin && typeof bin === "object" && "cospi" in bin && typeof bin.cospi === "string" ? bin.cospi : null;
    if (!rel) return null;
    const version = "version" in manifest && typeof manifest.version === "string" ? manifest.version : null;
    return { bin: join(dir, rel), version };
  } catch {
    return null;
  }
}

/** 源码仓闸:cospi 源码树(pnpm workspace + packages/core=@cospi/core)不许当安装态升级——改走 git pull。 */
export function isSourceRepo(dir: string): boolean {
  if (!existsSync(join(dir, "pnpm-workspace.yaml"))) return false;
  try {
    const core: unknown = JSON.parse(readFileSync(join(dir, "packages", "core", "package.json"), "utf8"));
    return !!core && typeof core === "object" && "name" in core && core.name === "@cospi/core";
  } catch {
    return false;
  }
}

export interface PkgDep {
  name: string;
  spec: string;
  kind: "dependencies" | "devDependencies";
}

/** 工程 package.json 里全部 @cospi/* 官方依赖(含 devDependencies;可选包同锁步)。 */
export function readCospiDeps(pkg: Record<string, unknown>): PkgDep[] {
  const out: PkgDep[] = [];
  for (const kind of ["dependencies", "devDependencies"] as const) {
    const sec = pkg[kind] as Record<string, string> | undefined;
    for (const [name, spec] of Object.entries(sec ?? {})) if (name.startsWith(COSPI_PREFIX)) out.push({ name, spec, kind });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function npmViewVersion(name: string, spec: string, cwd: string): string {
  let out = "";
  try {
    out = execFileSync("npm", ["view", `${name}@${spec}`, "version", "--json"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    throw new Error(`registry 查不到 ${name}@${spec}:${String((e as Error).message ?? e).slice(0, 200)}`);
  }
  const parsed: unknown = JSON.parse(out.trim() || "null");
  const v = Array.isArray(parsed) ? parsed.at(-1) : parsed;
  if (typeof v !== "string" || !v) throw new Error(`registry 查不到 ${name}@${spec}(返回 ${out.trim().slice(0, 120)})`);
  return v;
}

/** 目标版本解析 + 锁步校验:所有在册 @cospi/* 必须在同一目标版本上可用,否则拒(绝不半新半旧)。 */
export function resolveTargets(deps: PkgDep[], spec: string, cwd: string): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const d of deps) versions[d.name] = npmViewVersion(d.name, spec, cwd);
  const uniq = [...new Set(Object.values(versions))];
  if (uniq.length > 1) throw new Error(`锁步不齐:registry 上 @cospi/* 目标版本不一致 ${JSON.stringify(versions)}(拒绝半新半旧升级)`);
  return versions;
}

// issue#73:依赖声明一律**精确版本**(不留 ^ ~ * latest 任何范围符)。升级改写与脚手架落盘同此口径——
// 「同一次发布、同一份代码」必须装出同一棵依赖树,浮动解析一律拒。

// ---------- issue#73:lockfile 与依赖树一致性(package.json / lockfile / node_modules / 实装 四层) ----------

export interface DepRow {
  name: string;
  spec: string;
  locked: string | null;
  installed: string | null;
}

export interface DepIssue {
  /** lockstep|lockfile = 升级管线探针也认的硬错;tree = 第三方树告警(doctor 认,试跑不因它回滚)。 */
  code: "lockstep" | "lockfile" | "tree";
  level: "error" | "warn";
  text: string;
}

export interface DepCheck {
  pm: PackageManager;
  lockfile: string | null;
  rows: DepRow[];
  issues: DepIssue[];
}

/** 工程当前包管理器的 lockfile(pnpm→npm→yarn→bun 顺序找现存文件)。 */
export function lockfileOf(home: string, pm: PackageManager): string | null {
  for (const [file, p] of PM_LOCKFILES) if (p === pm && existsSync(join(home, file))) return file;
  return existsSync(join(home, "package-lock.json")) ? "package-lock.json" : null;
}

/** 从 lockfile 读指定包的解析版本(按格式分支;读不出返回 null=显式告警,绝不猜)。issue#83:严格键行配对——
 *  任意依赖键行(不限 @cospi)都切换游标,version 行只归属其键行;四格式按真实语法解析,不靠缩进猜。 */
export function lockedVersions(lockPath: string, names: string[]): Record<string, string | null> | null {
  const out: Record<string, string | null> = Object.fromEntries(names.map((n) => [n, null]));
  const raw = readFileSync(lockPath, "utf8");
  if (lockPath.endsWith(".lockb")) return null; // 二进制 bun 锁:解析留白,调用方显式告警
  if (lockPath.endsWith("package-lock.json")) {
    // npm v1-v3:v3=`packages["node_modules/<n>"].version`;v1=`dependencies["<n>"].version`。
    // issue#103:目录型 file: 依赖在 v3 是 link 形(node_modules 条目无 version、只有 resolved 目标),
    // 版本在目标块(`packages["<resolved>"]`)——跟读目标块;仍拿不到=真缺,留 null 给上层报错。
    const doc = JSON.parse(raw) as {
      packages?: Record<string, { version?: string; link?: boolean; resolved?: string }>;
      dependencies?: Record<string, { version?: string }>;
    };
    for (const name of names) {
      const entry = doc.packages?.[`node_modules/${name}`];
      const linkTarget = entry?.link === true && typeof entry.resolved === "string" ? doc.packages?.[entry.resolved] : undefined;
      out[name] = entry?.version ?? linkTarget?.version ?? doc.dependencies?.[name]?.version ?? null;
    }
    return out;
  }
  if (lockPath.endsWith("pnpm-lock.yaml")) return parsePnpmVersions(raw, names, out);
  if (lockPath.endsWith("bun.lock")) return parseBunVersions(raw, names, out);
  return parseYarnVersions(raw, names, out);
}

const DEP_SECTIONS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);
const ENTRY_CHILD_KEYS = new Set(["specifier", "version", "peer", "dev", "optional", "engines", "peerDependenciesMeta", "resolution", "requiresBuild", "bundledDependencies", "hasBin"]);

/** pnpm-lock.yaml(v5/v6/v9 同构 importers):键行=包名(任意依赖),version 子行/内联值=解析版本。
 *  游标随键行切换;specifier/其他子行绝不冒领;specifiers: 段是声明范围不是版本,整体跳过。 */
function parsePnpmVersions(raw: string, names: string[], out: Record<string, string | null>): Record<string, string | null> {
  let inImporters = false;
  let sectionIndent = -1;
  let entry: { name: string; indent: number } | null = null;
  for (const line of raw.split("\n")) {
    if (/^\S/.test(line)) {
      inImporters = line === "importers:";
      sectionIndent = -1;
      entry = null;
      continue;
    }
    if (!inImporters) continue;
    const m = line.match(/^(\s+)(?:'([^']+)'|"([^"]+)"|([^:'"\s]+)):\s*(\S*)\s*$/);
    if (!m) continue;
    const indent = m[1].length;
    const key = m[2] ?? m[3] ?? m[4];
    const value = m[5]?.replace(/^['"]|['"]$/g, "") ?? "";
    if (DEP_SECTIONS.has(key)) {
      sectionIndent = indent;
      entry = null;
      continue;
    }
    if (sectionIndent < 0 || indent <= sectionIndent) {
      sectionIndent = -1;
      entry = null;
      continue;
    }
    if (key === "version" && entry) {
      if (names.includes(entry.name)) out[entry.name] = value || null;
      continue;
    }
    if (ENTRY_CHILD_KEYS.has(key)) continue; // 子行不动游标
    // 依赖键行:切换游标(任意依赖名——issue#83 串行误报病根即此处漏切)
    entry = { name: key, indent };
    if (value && names.includes(key)) out[key] = value;
  }
  return out;
}

/** yarn.lock(v1 顶格多 spec 逗号表 / berry `name@npm:ver`)与 bun.lock(文本 `"name@ver": [..]`)。 */
function parseYarnVersions(raw: string, names: string[], out: Record<string, string | null>): Record<string, string | null> {
  let pending: string[] = [];
  for (const line of raw.split("\n")) {
    if (/^\S/.test(line)) {
      // 键行:可能逗号拼多 spec(`"a@x", "a@^y":`),任一 spec 命中即归属该名
      pending = names.filter((n) => new RegExp(`["']?${n.replace("/", "\\/")}@`).test(line));
      continue;
    }
    // issue#103:值放开非数字形——本地依赖的解析值就是路径(file:./p);path-pin 形比对层跳过 semver。
    const ver = line.match(/^\s+version[:=]?\s*["']?([^"'\s,\])]*)/);
    if (ver && pending.length) for (const n of pending) out[n] = ver[1];
  }
  return out;
}

/** bun.lock(文本 JSONC):`"name@version": [...]` 键行内联版本,无 version 子行。 */
function parseBunVersions(raw: string, names: string[], out: Record<string, string | null>): Record<string, string | null> {
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*['"]((?:@[^/'"\s]+\/)?[^@'"\s]+)@([^'"\s]+)['"]:/);
    if (m && names.includes(m[1])) out[m[1]] = m[2];
  }
  return out;
}

/** issue#103:path-pin(lock 解析值是 file:/link: 路径或 yarn link 哨兵 0.0.0-use.local)——
 *  本地依赖以路径为锁,不是 semver,不做版本比对;缺条目/实装缺失照常报错。 */
const isPathPin = (v: string): boolean => /^(?:file:|link:)/.test(v) || v === "0.0.0-use.local";

/**
 * issue#73 四层校验:package.json 声明 / lockfile / node_modules / (@cospi/cli 实装)必须同版本;
 * lockfile 缺失或与声明不符=报错(绝不静默重算)。第三方树 invalid/extraneous 走 npm ls --all。
 */
export function checkDeps(home: string): DepCheck {
  const pm = detectPmByLock(home) ?? detectPm();
  const issues: DepIssue[] = [];
  const rows: DepRow[] = [];
  let deps: PkgDep[] = [];
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(home, "package.json"), "utf8"));
    deps = readCospiDeps((pkg ?? {}) as Record<string, unknown>);
    const thirdParty = Object.entries({ ...(pkg as Record<string, Record<string, string>>).dependencies, ...(pkg as Record<string, Record<string, string>>).devDependencies })
      .filter(([n]) => !n.startsWith(COSPI_PREFIX))
      .map(([n, s]) => ({ name: n, spec: s, kind: "dependencies" as const }));
    const lockFile = lockfileOf(home, pm);
    if (!lockFile) {
      issues.push({ code: "lockfile", level: "error", text: `缺 lockfile(${pm} 应有 ${PM_LOCKFILES.find(([, p]) => p === pm)?.[0] ?? "?"}):先 \`<pm> install\` 生成并提交,勿手删` });
    }
    const all = [...deps, ...thirdParty];
    const locked = lockFile ? lockedVersions(join(home, lockFile), all.map((d) => d.name)) : null;
    if (lockFile && locked === null) {
      issues.push({ code: "lockfile", level: "warn", text: `${lockFile} 为二进制格式,版本比对跳过(仅校验 node_modules)——建议改用文本 lockfile` });
    }
    for (const d of all) {
      const installed = installedVersion(home, d.name);
      const lock = locked?.[d.name] ?? null;
      rows.push({ name: d.name, spec: d.spec, locked: lock, installed });
      if (installed === null) {
        if (d.name.startsWith(COSPI_PREFIX)) issues.push({ code: "lockstep", level: "error", text: `${d.name} 未安装(声明 ${d.spec}):先 \`<pm> install\`` });
        continue;
      }
      if (locked !== null && lock === null) {
        issues.push({ code: "lockfile", level: "error", text: `lockfile 缺 ${d.name} 解析版本(与 package.json 不同步):跑 \`${pm} install\` 重算后提交` });
      } else if (locked !== null && lock !== null && lock !== installed && !isPathPin(lock)) {
        issues.push({ code: "lockfile", level: "error", text: `${d.name} lockfile=${lock} 与 node_modules=${installed} 不一致:勿手改 lockfile/\`npm i <单包>\`,走 \`cospi upgrade\`` });
      }
    }
    // 锁步:实装层(node_modules + cli 实装)全等;声明层精确版本全等(issue#73;file:/范围声明只提示收敛)。
    const cospi = rows.filter((r) => r.name.startsWith(COSPI_PREFIX));
    const cliLoaded = installedVersion(home, `${COSPI_PREFIX}cli`);
    const installedSet = new Set([...cospi.map((r) => r.installed), cliLoaded].filter(Boolean));
    if (installedSet.size > 1) {
      issues.push({
        code: "lockstep",
        level: "error",
        text: `@cospi/* 锁步被破坏(实装不齐):${cospi.map((r) => `${r.name.replace(COSPI_PREFIX, "")}=${r.installed ?? "-"}`).join(" ")} cli=${cliLoaded ?? "-"} → \`cospi upgrade\` 对齐`,
      });
    }
    const pinned = cospi.filter((r) => /^\d/.test(r.spec));
    const floating = cospi.filter((r) => !/^\d/.test(r.spec));
    if (new Set(pinned.map((r) => r.spec)).size > 1) {
      issues.push({ code: "lockstep", level: "error", text: `@cospi/* 声明不齐:${pinned.map((r) => `${r.name}=${r.spec}`).join(" ")}` });
    }
    if (floating.length) {
      issues.push({ code: "lockstep", level: "warn", text: `@cospi/* 声明非精确版本:${floating.map((r) => `${r.name}=${r.spec}`).join(" ")} —— \`cospi upgrade\` 收敛为精确版本(issue#73)` });
    }
    // 第三方树(npm ls --all 语义):invalid/extraneous=硬错(issue#73 点名);missing(可选/peer)只告警,防误伤。
    if (pm === "npm") {
      let problems: string[] = [];
      try {
        const ls = execFileSync("npm", ["ls", "--all", "--json", "--no-audit", "--no-fund"], { cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        problems = (JSON.parse(ls || "{}") as { problems?: string[] }).problems ?? [];
      } catch (e) {
        const err = e as Error & { stdout?: string };
        try {
          problems = (JSON.parse(err.stdout || "{}") as { problems?: string[] }).problems ?? [];
        } catch {
          issues.push({ code: "tree", level: "warn", text: `npm ls 校验跑不动:${String(err.message ?? e).slice(0, 120)}` });
        }
      }
      for (const p of problems) {
        const hard = /^(invalid|extraneous):/.test(p.trim());
        // file:/link:/workspace: 装法下 npm ls 会把「声明非 semver」的包一律标 invalid(安装形态噪声,非漂移;
        // install-acceptance/release-smoke 同形):这类降级为告警;semver 声明包的 invalid|extraneous 仍硬错(issue#73)。
        const name = p.match(/^(?:invalid|extraneous):\s+((?:@[^/\s]+\/)?[^@\s]+)@/)?.[1] ?? "";
        const row = rows.find((r) => r.name === name);
        const looseSpec = row !== undefined && !/^\d/.test(row.spec);
        issues.push({ code: "tree", level: hard && !looseSpec ? "error" : "warn", text: `依赖树 ${p}${looseSpec ? "(声明非 semver,安装形态噪声)" : ""}` });
      }
    }
  } catch (e) {
    issues.push({ code: "lockfile", level: "error", text: `依赖体检失败:${String((e as Error).message ?? e).slice(0, 160)}` });
  }
  return { pm, lockfile: lockfileOf(home, pm), rows, issues };
}

// ---------- 迁移钩子(<cli 包>/migrations/NNNN-*.mjs,仅 breaking 变更登记;按文件名顺序幂等) ----------

export interface UpgradeRecord {
  version: 1;
  /** 上次升级到的版本(迁移 ctx 的 from)。 */
  lastVersion?: string;
  /** 已执行过的迁移文件名(幂等账:重跑跳过;回滚时回退本轮记录,迁移本体是加法不回退)。 */
  migrations: string[];
}

export interface MigrationResult {
  applied: string[];
  irreversible: boolean;
}

function readUpgradeRecord(home: string): UpgradeRecord {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(home, "config", "upgrade.json"), "utf8"));
    const rec = (raw ?? {}) as Partial<UpgradeRecord>;
    return { version: 1, ...(rec.lastVersion ? { lastVersion: rec.lastVersion } : {}), migrations: Array.isArray(rec.migrations) ? rec.migrations : [] };
  } catch {
    return { version: 1, migrations: [] };
  }
}

function writeUpgradeRecord(home: string, rec: UpgradeRecord): void {
  writeAtomic(join(home, "config", "upgrade.json"), JSON.stringify(rec, null, 2) + "\n");
}

/** 按文件名顺序跑未登记迁移(每个幂等);irreversible 钩子=试跑失败时不可自动回滚,只能 restore 备份。 */
export async function runMigrations(cliRoot: string, home: string, to: string): Promise<MigrationResult> {
  const dir = join(cliRoot, "migrations");
  const rec = readUpgradeRecord(home);
  const from = rec.lastVersion ?? null;
  const applied: string[] = [];
  let irreversible = false;
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter((f) => /^\d.*\.mjs$/.test(f)).sort()) {
      if (rec.migrations.includes(name)) continue;
      // 动态导入是本机制的契约:migration 文件在发布包里按版本登记,作者期不可枚举(类插件装载面)。
      const mod = (await import(pathToFileURL(join(dir, name)).href)) as {
        default?: (ctx: { home: string; from: string | null; to: string }) => unknown;
        irreversible?: boolean;
      };
      const fn = mod.default;
      if (typeof fn !== "function") throw new Error(`迁移钩子无 default 导出函数:${name}`);
      await fn({ home, from, to });
      applied.push(name);
      if (mod.irreversible) irreversible = true;
    }
  }
  if (applied.length) {
    rec.migrations.push(...applied);
    writeUpgradeRecord(home, rec);
  }
  return { applied, irreversible };
}

/** 回滚口径:迁移账回退本轮记录(迁移是加法不回退库,重放由幂等钩子自证);版本身份一并复原。 */
function dropMigrations(home: string, names: string[], lastVersion: string | undefined): void {
  if (!names.length && lastVersion === undefined) return;
  const rec = readUpgradeRecord(home);
  rec.migrations = rec.migrations.filter((n) => !names.includes(n));
  if (lastVersion !== undefined) rec.lastVersion = lastVersion;
  writeUpgradeRecord(home, rec);
}

// ---------- 运行面(装/停/起/探活) ----------

function runCli(home: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const cli = installedCli(home);
  const entry = cli ? cli.bin : selfCli();
  const r = spawnSync(process.execPath, [entry, ...args], { cwd: home, encoding: "utf8", timeout: 180_000, stdio: ["ignore", "pipe", "pipe"], env: process.env });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function pmInstall(pm: PackageManager, home: string): void {
  const args = pm === "npm" ? ["install", "--no-audit", "--no-fund"] : ["install"];
  try {
    execFileSync(pm, args, { cwd: home, encoding: "utf8", timeout: 1_800_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = e as Error & { stderr?: string };
    throw new Error(`${pm} install 失败:${String(err.stderr ?? err.message ?? e).trim().slice(-600)}`);
  }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** 停 daemon 并确认进程真正退出(Windows 文件锁:没退干净就动 node_modules 必撞占用)。 */
export async function stopDaemon(home: string): Promise<number | null> {
  const pid = readDaemonPid(home);
  if (pid === null) return null;
  try {
    process.kill(pid, "SIGTERM"); // Windows 下即终止,ESRCH 由 catch 收口
  } catch {
    /* 已退/无权限:下面按存活探测收口 */
  }
  for (let i = 0; i < 100 && readDaemonPid(home) !== null; i++) await sleep(150);
  if (readDaemonPid(home) !== null) throw new Error(`daemon(pid ${pid})停不下来:先 \`cospi stop\` 或手工结束该进程,再重跑升级`);
  return pid;
}

/** 零模型验活:/admin/health 就绪 + 版本身份=目标(有回报版本才比;不静默放过不符)。
 *  `host`=实例监听面(`apiHostAt`:0.0.0.0/:: 落环回,绑具体网卡口则用该口)——写死 127.0.0.1 会让非环回绑定永远探不到,把可用装态判成失败并回滚。 */
export async function probeHealth(host: string, port: number, expectVersion: string | null, timeoutMs = 30_000): Promise<{ ok: boolean; detail: string; version: string | null }> {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://${host}:${port}/admin/health`, { signal: AbortSignal.timeout(2_000) });
      const body = (await r.json()) as { ok?: boolean; version?: string };
      if (r.ok && body.ok === true) {
        const version = typeof body.version === "string" ? body.version : null;
        if (expectVersion && version && version !== expectVersion) {
          return { ok: false, detail: `版本身份不符:${version} ≠ 目标 ${expectVersion}`, version };
        }
        return { ok: true, detail: `health 就绪${version ? `(version ${version})` : ""}`, version };
      }
    } catch {
      /* 未就绪,继续等 */
    }
    if (Date.now() - t0 > timeoutMs) return { ok: false, detail: `health 超时(${timeoutMs / 1000}s, ${host}:${port})`, version: null };
    await sleep(500);
  }
}

export interface ProbeResult {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * 试跑验收(零模型):@cospi/* 四层一致(issue#73)+ doctor + 运行中 daemon 的 /admin/health。
 * 第三方树告警(tree 码)只归 doctor 报,不因它触发回滚(避免环境性噪声引发回滚风暴)。
 */
async function runProbes(home: string, to: string, expectDaemon: boolean): Promise<{ probes: ProbeResult[]; version: string | null }> {
  const probes: ProbeResult[] = [];
  const cli = installedCli(home);
  const version = cli?.version ?? null;
  probes.push({ name: "version", ok: version === to, detail: `@cospi/cli 实装 ${version ?? "(未装)"} / 目标 ${to}` });
  const deps = checkDeps(home);
  const hard = deps.issues.filter((i) => i.level === "error" && i.code !== "tree");
  probes.push({ name: "deps", ok: hard.length === 0, detail: hard.length === 0 ? `@cospi/* 四层一致(${deps.lockfile ?? "无 lockfile"})` : hard.map((i) => i.text).join("; ").slice(0, 240) });
  const doctor = runCli(home, ["doctor"]);
  probes.push({ name: "doctor", ok: doctor.status === 0, detail: doctor.status === 0 ? "无 error" : (doctor.stdout + doctor.stderr).trim().split("\n").at(-1)?.slice(0, 200) ?? "doctor 失败" });
  if (expectDaemon) {
    const h = await probeHealth(apiHostAt(home, process.env.COSPI_HOST), readGwPortAt(home), to);
    probes.push({ name: "health", ok: h.ok, detail: h.detail });
    return { probes, version: h.version };
  }
  return { probes, version };
}

// ---------- 流水线 ----------

export interface UpgradeOpts {
  /** 工程根(create 生成的树;cospi.json/daemon.pid/配置都在这)。 */
  home: string;
  /** 目标:缺省 latest;可给版本号或 dist-tag(beta…),回滚=给旧版本号。 */
  target?: string;
  dryRun?: boolean;
  yes?: boolean;
  /** 升级前 daemon 在跑时,完成后自动拉起(默认 true;--no-restart 关)。 */
  restart?: boolean;
  /** 升级前快照(默认 true;--no-backup 显式跳过)。 */
  backup?: boolean;
  /** 跳过市场插件/技能更新提示(默认提示、绝不静默覆盖)。 */
  skipPlugins?: boolean;
  /** TTY 确认闸(非交互/--yes 传 undefined 即直跑)。 */
  confirm?: () => Promise<boolean>;
}

export interface UpgradeReport {
  ok: boolean;
  dryRun: boolean;
  home: string;
  from: string;
  to: string;
  pm: PackageManager;
  packages: { name: string; from: string; to: string }[];
  managed: { update: string[]; kept: string[] };
  migrations: MigrationResult;
  backup: string | null;
  schema: { before: number | null; after: number | null };
  daemon: { wasRunning: boolean; pidBefore: number | null; restarted: boolean };
  probes: ProbeResult[];
  rolledBack: boolean;
  rollbackProbes: ProbeResult[];
  /** issue#176 面比对缺项(升级后该有的文件/表/列/授权键没了):非空 = 拒本升级(与探针失败同口径)。 */
  refused: string[];
  warnings: string[];
  durationMs: number;
  error: string | null;
}

function readUserVersion(dbPath: string): number | null {
  if (!existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    db.close();
    return row && typeof row.user_version === "number" ? row.user_version : null;
  } catch {
    return null;
  }
}

/** 受管文件 + 基线账的字节快照(回滚时按字节复原,不猜内容)。 */
function snapshotManaged(home: string, rels: string[]): Map<string, Buffer | null> {
  const snap = new Map<string, Buffer | null>();
  for (const rel of [...rels, MANAGED_RECORD]) {
    const p = join(home, rel);
    snap.set(rel, existsSync(p) ? readFileSync(p) : null);
  }
  return snap;
}

function restoreManaged(home: string, snap: Map<string, Buffer | null>): void {
  for (const [rel, buf] of snap) {
    const p = join(home, rel);
    if (buf === null) rmSync(p, { force: true });
    else writeAtomic(p, buf);
  }
}

/** issue#73:声明与 overrides(yarn=resolutions)同步钉到目标精确版本——传递 @cospi/* 也锁死。 */
function pinCospiDeps(pkg: Record<string, unknown>, deps: PkgDep[], version: string, pm: PackageManager): void {
  for (const d of deps) (pkg[d.kind] as Record<string, string>)[d.name] = version;
  const pins: Record<string, string> = {};
  for (const name of new Set([...deps.map((d) => d.name), ...cliCospiDeps()])) pins[name] = version;
  const field = pm === "yarn" ? "resolutions" : "overrides";
  const prev: unknown = pkg[field];
  pkg[field] = { ...((prev && typeof prev === "object" ? (prev as Record<string, string>) : {})), ...pins };
}

function emptyReport(opts: UpgradeOpts, pm: PackageManager): UpgradeReport {
  return {
    ok: false,
    dryRun: opts.dryRun === true,
    home: resolve(opts.home),
    from: "unknown",
    to: "unknown",
    pm,
    packages: [],
    managed: { update: [], kept: [] },
    migrations: { applied: [], irreversible: false },
    backup: null,
    schema: { before: null, after: null },
    daemon: { wasRunning: false, pidBefore: null, restarted: false },
    probes: [],
    rolledBack: false,
    rollbackProbes: [],
    refused: [],
    warnings: [],
    durationMs: 0,
    error: null,
  };
}

/**
 * 六步升级流水线。失败一律自动回滚到升级前状态(不可自动回滚时给出 restore 指令),报告 ok=false,
 * 调用方据此返回非零退出码——回滚成功也不掩盖升级失败。
 */
export async function runUpgrade(opts: UpgradeOpts): Promise<UpgradeReport> {
  const home = resolve(opts.home);
  const pm = detectPmByLock(home) ?? detectPm();
  const report = emptyReport(opts, pm);
  const t0 = Date.now();
  try {
    // ① 预检
    if (isSourceRepo(home)) throw new Error(`检测到 cospi 源码仓(${home}):源码开发请走 \`git pull && pnpm install\`,安装态升级不适用`);
    const pkgPath = join(home, "package.json");
    if (!existsSync(pkgPath)) throw new Error(`工程 package.json 不存在:${pkgPath}(cospi upgrade 面向 cospi create 生成的工程根)`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    const deps = readCospiDeps(pkg);
    if (deps.length === 0) throw new Error("工程里没有 @cospi/* 依赖,无可升级");
    const spec = opts.target ?? "latest";
    const targets = resolveTargets(deps, spec, home);
    report.to = targets[deps[0].name];
    report.from = installedVersion(home, `${COSPI_PREFIX}cli`) ?? deps.find((d) => d.name === `${COSPI_PREFIX}cli`)?.spec ?? "unknown";
    report.packages = deps.map((d) => ({ name: d.name, from: d.spec, to: targets[d.name] }));
    try {
      const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (dirty) report.warnings.push(`git 工作区有未提交变更(${dirty.split("\n").length} 项):升级只动 package.json/lockfile 与受管文件,其余不覆盖`);
    } catch {
      /* 非 git 仓:不警告 */
    }
    // issue#157:旧默认 `*→*` 通配种子(事实全开,含匿名/冒名)在升级计划里**显式告警**,不静默放过;
    // 授权真源归用户,不自动改写(提示用 owner 白名单 / cospi grant 收紧)。
    try {
      const gf = join(home, "config", "grants.json");
      if (existsSync(gf)) {
        const g = JSON.parse(readFileSync(gf, "utf8")) as { grants?: { subject?: string; resource_id?: string }[] };
        if ((g.grants ?? []).some((x) => x.subject === "*" && (x.resource_id === "*" || x.resource_id === undefined))) {
          report.warnings.push("config/grants.json 仍含旧默认通配行 `*→*`(issue#157:事实全开,含匿名/冒名)——请用 owner 白名单或 `cospi grant` 收紧(不自动改写你的授权)");
        }
      }
    } catch {
      /* 坏 grants.json:不阻塞升级计划(doctor/grant-audit 会报) */
    }
    const plan: ManagedPlanItem[] = planManagedFiles(home);
    report.managed = {
      update: plan.filter((p) => p.action === "write").map((p) => p.rel),
      kept: plan.filter((p) => p.action === "keep").map((p) => p.rel),
    };
    report.schema.before = readUserVersion(join(home, "cospi.db"));

    // ② 主链解析 + 链判(issue#176):两条链两码事 = 主仓直读链(COSPI_REPO / 别名 COSPI_ROOT,缺省 ../cospi,
    // 相对 cwd)与主链直读链(COSPI_MARKETPLACE_URL:file:/本地路径相对 cwd;git:/裸名 = 显式跳空)。
    // 未配置主链源 = 合法空清单(只点名不拒,否则 4 类主仓自验直读的离线脚本全红 = 误报);
    // 扫 (from,to] 标 break 的链条目:缺配套迁移或 rollback:"none" ⇒ 拒 + 点名(缺哪个键/字段/文件)。
    const chainSources = chainSourcesOf(home, process.env);
    report.warnings.push(...chainSources.map((s) => `主链 ${s.kind}:${s.spec}${s.skip === undefined ? "" : ":" + s.skip}`));
    const chainRoot = chainSources.find((s) => s.root !== null);
    const chainFile = chainRoot === undefined || report.to === null ? null : readChainFile(chainRoot.root!, report.to);
    if (chainFile?.note) report.warnings.push(chainFile.note);
    if (chainFile !== null && report.to !== null) report.refused.push(...chainGates(chainFile.chain, report.from, report.to, chainRoot?.root ?? null, appliedMigrations(home)));

    // 引用面双反例(issue#176):① plugins.json 不留指向不存在文件的引用;② 空 node_modules 不许静默 0 可载
    // 0 渠道(包名形态一律点名)。两条主链两码事:文件形态查三处落点,包名形态走 createRequire 单实例。
    for (const file of [join(home, "plugins.json"), join(home, ".cospi", "plugins.json")]) {
      if (!existsSync(file)) continue;
      let list: unknown = null;
      try {
        list = JSON.parse(readFileSync(file, "utf8"));
      } catch (e) {
        report.warnings.push(`${file} 读不动:${String((e as Error)?.message ?? e).slice(0, 80)}(不参与比对)`);
        continue;
      }
      if (!Array.isArray(list)) continue;
      const refs = (list as Record<string, unknown>[]).map((x) => (typeof x?.["module"] === "string" ? (x["module"] as string) : "")).filter((x) => x !== "");
      const unresolved = resolveModuleRefs(refs, [home, join(home, ".cospi"), mainRepoRoot(home, process.env)]).filter((r) => r.dir === null && r.resolved === null);
      report.refused.push(...unresolved.map((r) => `${file}:引用 ${r.ref} 三处落点(工程内 plugins/、stateDir/plugins/、项目 node_modules)都不可解析`));
    }
    if (report.refused.length > 0) {
      report.error = `主链/引用面比对不上(${report.refused.length} 项),已拒绝本升级,未动任何文件`;
      report.durationMs = Date.now() - t0;
      return report;
    }

    // ② 计划预览(--dry-run 在此退出:零写入、不启停 daemon、不取锁)
    if (opts.dryRun) {
      report.ok = true;
      report.durationMs = Date.now() - t0;
      return report;
    }
    if (!opts.yes && opts.confirm && !(await opts.confirm())) {
      report.error = "用户取消(未做任何改动)";
      report.durationMs = Date.now() - t0;
      return report;
    }
    if (!opts.skipPlugins) {
      // 市场插件与技能是本地拷贝,核心升级不替用户动它们——只提示可核对项(issue#72 §5)。
      let pluginCount = 0;
      try {
        const plist: unknown = JSON.parse(readFileSync(join(home, "plugins.json"), "utf8"));
        pluginCount = Array.isArray(plist) ? plist.length : 0;
      } catch {
        /* 无插件清单 */
      }
      if (pluginCount > 0) report.warnings.push(`市场插件 ${pluginCount} 个为本地拷贝,升级不自动更新——\`cospi plugin market\` 核对`);
    }

    // ③ 停服与升级前快照(daemon 全程持有 write.lock:不停服就备份/覆盖 node_modules 必失败,Windows 尤甚)
    report.daemon.pidBefore = await stopDaemon(home);
    report.daemon.wasRunning = report.daemon.pidBefore !== null;

    const lockPath = join(home, "write.lock");
    const managedRels = plan.map((p) => p.rel);
    let pkgBytes = Buffer.alloc(0);
    let lockBytes: Buffer | null = null;
    let managedSnap = new Map<string, Buffer | null>();
    let migrationsApplied: string[] = [];
    const recBefore = readUpgradeRecord(home);

    // issue#76:升级流水线即 Deploy 层首个实现(DESIGN §13)——激活留痕进 DeployStore:
    // assets=受管文件集内容摘要、components=@cospi/* 锁步版本、config=配置指纹;装/重放=prepare/activate,
    // 验活=激活后试跑,回滚=re-activate 上一版(留痕写清回滚结果)。内容寻址快照(managedSnap)即版本层第一手素材。
    const deployStore = new SqliteDeployStore(openDb(join(home, "cospi.db")));
    const deployId = `dep_${Date.now().toString(36)}`;
    const components = Object.fromEntries(deps.map((d) => [d.name, report.to]));
    const configPrint = (): string => contentDigest(["gw.json", "config/managed.json"].map((f) => `${f}:${existsSync(join(home, f)) ? contentDigest(readFileSync(join(home, f))) : "-"}`).join("\n"));
    const snapDigest = (): string => contentDigest([...managedSnap.entries()].map(([rel, buf]) => `${rel}:${buf ? contentDigest(buf) : "-"}`).sort().join("\n"));
    const preAssets = snapDigest();

    // ⑤→⑥ 前后各跑一次数据面比对(.cospi 与 plugins/ 两树 sha256 + 库表/列 + grants 键,issue#176):
    // 缺项 = 升级静默吞掉老用户数据 ⇒ 与探针失败同口径(拒 + 自动回滚 + 非零码),不静默降档。
    const faceBefore = stateFace(home);
    const faceExempt = managedRels;
    const mutated = withWriteLock(lockPath, () => {
      const rt = resolveRuntime(home);
      if (opts.backup !== false) {
        const dir = join(rt.runtime, "upgrade-backups");
        mkdirSync(dir, { recursive: true });
        report.backup = join(dir, `pre-${report.from.replace(/[^\w.@-]/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}.tar.gz`);
        createBackup(home, report.backup); // 备份工具拒绝 daemon 在跑:能落盘=停服已确认
      }
      pkgBytes = readFileSync(pkgPath);
      const lockName = PM_LOCKFILES.find(([, p]) => p === pm)?.[0] ?? "package-lock.json";
      const lp = join(home, lockName);
      lockBytes = existsSync(lp) ? readFileSync(lp) : null;
      managedSnap = snapshotManaged(home, managedRels);
      deployStore.put({ id: deployId, assets: preAssets, components, config: configPrint(), status: "validated", ts: new Date().toISOString() });

      // ④ 多包锁步安装(一次改写 + 一次 install;失败即按字节整段复原)
      const next = JSON.parse(pkgBytes.toString("utf8")) as Record<string, unknown>;
      pinCospiDeps(next, deps, report.to, pm);
      writeAtomic(pkgPath, JSON.stringify(next, null, 2) + "\n");
      try {
        pmInstall(pm, home);
      } catch (e) {
        writeAtomic(pkgPath, pkgBytes);
        if (lockBytes) writeAtomic(lp, lockBytes);
        deployStore.put({ id: deployId, assets: preAssets, components, config: configPrint(), status: "failed", ts: new Date().toISOString(), error: `prepare: ${String((e as Error)?.message ?? e).slice(0, 200)}` });
        throw e;
      }
      deployStore.put({ id: deployId, assets: preAssets, components, config: configPrint(), status: "prepared", ts: new Date().toISOString() });

      // ⑤ 受管文件重放 + 迁移:以**新装 CLI** 的 builtin 为准(升级换的就是它),migrations/ 幂等执行
      const replay = runCli(home, ["managed-replay", "--json"]);
      if (replay.status !== 0) throw new Error(`受管文件重放失败:${(replay.stderr || replay.stdout).trim().slice(-400)}`);
      const parsed = JSON.parse(replay.stdout.trim().split("\n").at(-1) ?? "{}") as {
        written?: string[];
        kept?: string[];
        migrations?: MigrationResult;
      };
      report.managed = { update: parsed.written ?? [], kept: parsed.kept ?? [] };
      report.migrations = parsed.migrations ?? { applied: [], irreversible: false };
      migrationsApplied = report.migrations.applied;
      return true;
    });
    if (mutated !== true) throw new Error("升级写入阶段未完成");

    // ⑥ 试跑验活(零模型);失败自动回滚
    const expectDaemon = report.daemon.wasRunning && opts.restart !== false;
    if (expectDaemon) {
      runCli(home, ["service", "start"]); // 拉起的是新装 CLI 的 daemon(升级对象自证)
      report.daemon.restarted = true;
    }
    const faceAfter = stateFace(home);
    report.refused.push(...compareStateFace(faceAfter, faceBefore, faceExempt).map((g) => `数据面 ${g}`));
    const after = await runProbes(home, report.to, expectDaemon);
    report.probes = after.probes;
    report.schema.after = readUserVersion(join(home, "cospi.db"));
    if (report.refused.length > 0) {
      report.error = `升级后数据面缺项(${report.refused.length} 项,详见 --json 的 refused):已回滚,未落账`;
      if (report.backup) report.warnings.push(`恢复指令:cospi restore ${report.backup} --force`);
      deployStore.put({ id: deployId, assets: snapDigest(), components, config: configPrint(), status: "failed", ts: new Date().toISOString(), error: `面比对: ${report.refused.slice(0, 4).join("; ").slice(0, 200)}` });
      await stopDaemon(home);
      withWriteLock(lockPath, () => {
        writeAtomic(pkgPath, pkgBytes);
        const lockName2 = PM_LOCKFILES.find(([, p]) => p === pm)?.[0] ?? "package-lock.json";
        const lp2 = join(home, lockName2);
        if (lockBytes) writeAtomic(lp2, lockBytes);
        else rmSync(lp2, { force: true });
        restoreManaged(home, managedSnap);
      });
      report.durationMs = Date.now() - t0;
      return report;
    }

    if (after.probes.every((p) => p.ok) && report.refused.length === 0) {
      const rec = readUpgradeRecord(home);
      rec.lastVersion = report.to;
      writeUpgradeRecord(home, rec);
      deployStore.put({ id: deployId, assets: snapDigest(), components, config: configPrint(), status: "activated", ts: new Date().toISOString() });
      report.ok = true;
      report.durationMs = Date.now() - t0;
      return report;
    }

    // ---- 自动回滚:不可逆迁移已落账 → 只给 restore 指令,绝不二次破坏 ----
    if (report.migrations.irreversible) {
      report.error = `试跑失败且已有不可逆迁移(${report.migrations.applied.join(", ")}):不自动回滚`;
      if (report.backup) report.warnings.push(`恢复指令:cospi restore ${report.backup} --force`);
      deployStore.put({ id: deployId, assets: snapDigest(), components, config: configPrint(), status: "failed", ts: new Date().toISOString(), error: `试跑: ${report.error}` });
      report.durationMs = Date.now() - t0;
      return report;
    }
    await stopDaemon(home);
    withWriteLock(lockPath, () => {
      writeAtomic(pkgPath, pkgBytes);
      const lockName = PM_LOCKFILES.find(([, p]) => p === pm)?.[0] ?? "package-lock.json";
      const lp = join(home, lockName);
      if (lockBytes) writeAtomic(lp, lockBytes);
      else rmSync(lp, { force: true });
      restoreManaged(home, managedSnap);
      dropMigrations(home, migrationsApplied, recBefore.lastVersion);
      pmInstall(pm, home);
    });
    if (expectDaemon) {
      runCli(home, ["service", "start"]);
      report.daemon.restarted = true;
    }
    const rolled = await runProbes(home, report.from, expectDaemon);
    report.rollbackProbes = rolled.probes;
    report.rolledBack = rolled.probes.every((p) => p.ok);
    report.error = `试跑失败(${after.probes.filter((p) => !p.ok).map((p) => `${p.name}: ${p.detail}`).join("; ")})${report.refused.length > 0 ? `;数据面缺 ${report.refused.length} 项:${report.refused.slice(0, 4).join("; ")}` : ""}`;
    if (!report.rolledBack) report.warnings.push(`回滚后仍未验活通过:cospi restore ${report.backup ?? "(见 runtime/upgrade-backups/)"} --force`);
    // issue#76:回滚=re-activate 上一版(留痕写清;不撤销已发副作用,语义见 §13)。
    deployStore.put({ id: deployId, assets: preAssets, components, config: configPrint(), status: "failed", ts: new Date().toISOString(), error: `${report.error};${report.rolledBack ? `已 re-activate 上一版 ${report.from}` : "回滚未完成,按 cospi restore 人工收口"}` });
    deployStore.put({ id: `dep_${Date.now().toString(36)}_rb`, assets: preAssets, components: Object.fromEntries(deps.map((d) => [d.name, report.from])), config: configPrint(), status: report.rolledBack ? "activated" : "failed", prev: deployId, ts: new Date().toISOString(), ...(report.rolledBack ? {} : { error: "回滚后验活未过" }) });
    report.durationMs = Date.now() - t0;
    return report;
  } catch (e) {
    report.error = String((e as Error)?.message ?? e);
    report.durationMs = Date.now() - t0;
    return report;
  }
}

// ---------- cospi upgrade status ----------

export interface UpgradeStatusReport {
  home: string;
  pm: PackageManager;
  packages: { name: string; spec: string; installed: string | null; latest: string | null }[];
  lockstep: boolean;
  deps: DepCheck;
  managed: { update: string[]; kept: string[] };
  migrations: { applied: string[]; lastVersion?: string };
  daemon: number | null;
  warnings: string[];
}

/** 只读体检:装了什么/是否锁步/最新版/依赖树与 lockfile 一致/受管文件漂移/迁移账/daemon 状态。 */
export function upgradeStatus(home: string): UpgradeStatusReport {
  const h = resolve(home);
  const deps = checkDeps(h);
  const warnings: string[] = deps.issues.map((i) => i.text);
  let packages: UpgradeStatusReport["packages"] = [];
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(h, "package.json"), "utf8"));
    packages = readCospiDeps((pkg ?? {}) as Record<string, unknown>).map((d) => {
      const installed = installedVersion(h, d.name);
      let latest: string | null = null;
      try {
        latest = npmViewVersion(d.name, "latest", h);
      } catch {
        warnings.push(`查不到 ${d.name} 的最新版本(registry 不可达?)`);
      }
      return { name: d.name, spec: d.spec, installed, latest };
    });
  } catch (e) {
    warnings.push(`读不到工程 package.json:${String((e as Error).message ?? e).slice(0, 120)}`);
  }
  const plan = planManagedFiles(h);
  const rec = readUpgradeRecord(h);
  return {
    home: h,
    pm: deps.pm,
    packages,
    lockstep: !deps.issues.some((i) => i.code === "lockstep" && i.level === "error"),
    deps,
    managed: {
      update: plan.filter((p) => p.action === "write").map((p) => p.rel),
      kept: plan.filter((p) => p.action === "keep").map((p) => p.rel),
    },
    migrations: { applied: rec.migrations, ...(rec.lastVersion ? { lastVersion: rec.lastVersion } : {}) },
    daemon: readDaemonPid(h),
    warnings,
  };
}
