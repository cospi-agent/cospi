// 本地真源与 runtime 契约(issue#13):两棵树 + 写边界 + runtime 三区。
// assets root(COSPI_HOME,git 仓):hooks / skills / workflows / config / workspaces / extensions ——人可编辑、走 review、跟版本。
// runtime root(COSPI_RUNTIME ?? COSPI_HOME/runtime,不进 git):state.db / sessions / logs / cache / wiki / worktrees / tmp。
// 写边界:一切写入只收逻辑相对路径(拒绝绝对路径、"..",symlink 逃逸);读允许只读挂载;越界抛 PathEscapeError 并记事件。
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

export class PathEscapeError extends Error {
  readonly rel: string;
  constructor(rel: string, reason: string) {
    super(`路径越界:${rel}(${reason})`);
    this.name = "PathEscapeError";
    this.rel = rel;
  }
}

export class DirtyGateError extends Error {
  readonly tier: string;
  constructor(tier: string) {
    super(`资产目录 dirty,${tier} 档 fail-closed(普通票打标可跑;先 commit 或恢复干净树)`);
    this.name = "DirtyGateError";
    this.tier = tier;
  }
}

export type Violation = { rel: string; reason: string };

/** 逻辑相对路径校验:拒绝绝对路径与任何 ".." 段(空段与 "." 忽略)。 */
export function assertLogicalPath(rel: string): string {
  if (!rel || isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(rel)) throw new PathEscapeError(rel, "绝对路径不收");
  const segs = rel.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  if (segs.some((s) => s === "..")) throw new PathEscapeError(rel, '".." 不收');
  return segs.join("/");
}

/** 最深存在祖先 realpath + 不存在尾段拼回:根与落点同法解析,防 /var 类符号链接误判。 */
function resolveReal(p: string): string {
  const tail: string[] = [];
  let probe = p;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    tail.unshift(basename(probe));
    probe = parent;
  }
  return existsSync(probe) ? join(realpathSync(probe), ...tail) : p;
}

/** 落点必须在可写根内:symlink 逃逸或出根即拒。 */
function safeJoin(root: string, rel: string): string {
  const logical = assertLogicalPath(rel);
  const target = resolve(root, logical);
  const rootReal = resolveReal(root);
  const targetReal = resolveReal(target);
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) throw new PathEscapeError(rel, "symlink 逃逸或落点出根");
  return target;
}

export interface PathGuardOptions {
  home: string;
  runtime?: string;
  /** 只读挂载:逻辑前缀 → 外部目录;可读不可写。 */
  mounts?: Record<string, string>;
  onViolation?: (v: Violation) => void;
}

/**
 * 两棵树的写边界。写:assetPath / runtimePath / workspacePath / tmpPath 只认逻辑相对路径;
 * 读:readPath 额外允许 mounts 里的只读外部目录。
 */
export class PathGuard {
  readonly home: string;
  readonly runtime: string;
  private readonly mounts: Record<string, string>;
  private readonly onViolation: ((v: Violation) => void) | undefined;

  constructor(opts: PathGuardOptions) {
    this.home = resolve(opts.home);
    this.runtime = resolve(opts.runtime ?? join(opts.home, "runtime"));
    this.mounts = opts.mounts ?? {};
    this.onViolation = opts.onViolation;
  }

  private guard(rel: string, fn: (r: string) => string): string {
    try {
      return fn(rel);
    } catch (e) {
      if (e instanceof PathEscapeError) {
        this.onViolation?.({ rel: e.rel, reason: e.message });
      }
      throw e;
    }
  }

  /** 资产树内的写落点(可写根 = home)。 */
  assetPath(rel: string): string {
    if (this.isMounted(rel)) {
      const e: Violation = { rel, reason: "挂载区只读,写必拒" };
      this.onViolation?.(e);
      throw new PathEscapeError(rel, e.reason);
    }
    return this.guard(rel, (r) => safeJoin(this.home, r));
  }

  /** runtime 树内的写落点(可写根 = runtime)。 */
  runtimePath(rel: string): string {
    if (this.isMounted(rel)) {
      const e: Violation = { rel, reason: "挂载区只读,写必拒" };
      this.onViolation?.(e);
      throw new PathEscapeError(rel, e.reason);
    }
    return this.guard(rel, (r) => safeJoin(this.runtime, r));
  }

  /** 读路径:先试只读挂载前缀,再落资产树 → runtime 树;挂载区写必拒。 */
  readPath(rel: string): string {
    const logical = assertLogicalPath(rel);
    for (const [prefix, dir] of Object.entries(this.mounts)) {
      if (logical === prefix || logical.startsWith(prefix + "/")) {
        return safeJoin(dir, logical.slice(prefix.length + 1) || ".");
      }
    }
    return safeJoin(this.home, logical);
  }

  /** 挂载区是否覆盖该逻辑路径(写必拒)。 */
  isMounted(rel: string): boolean {
    try {
      const logical = assertLogicalPath(rel);
      return Object.keys(this.mounts).some((p) => logical === p || logical.startsWith(p + "/"));
    } catch {
      return false;
    }
  }

  /** 票的半持久分区:worktrees/<ticket>/。 */
  workspacePath(ticketId: string): string {
    assertLogicalPath(ticketId);
    return safeJoin(join(this.runtime, "worktrees"), ticketId);
  }

  /** 票的一次性分区:tmp/<ticket>/(0700,终态即删)。 */
  tmpPath(ticketId: string): string {
    assertLogicalPath(ticketId);
    return safeJoin(join(this.runtime, "tmp"), ticketId);
  }

  /** 票绑定的写边界:票只能写自己的分区,连别人的 ticketId 都无从表达。 */
  forTicket(ticketId: string): TicketPaths {
    return new TicketPaths(this, ticketId);
  }
}

/** 按票写边界:workspace/tmp 分区仅本票可用;逻辑路径校验顺带挡掉跨票引用。 */
export class TicketPaths {
  readonly ticketId: string;
  private readonly guard: PathGuard;
  constructor(guard: PathGuard, ticketId: string) {
    assertLogicalPath(ticketId);
    this.guard = guard;
    this.ticketId = ticketId;
  }

  workspace(rel = "."): string {
    return safeJoin(this.guard.workspacePath(this.ticketId), rel);
  }

  tmp(rel = "."): string {
    return safeJoin(this.guard.tmpPath(this.ticketId), rel);
  }
}

/** 写入串行化:临时文件 + rename(同目录),读方才见旧或新,不见半截。 */
export function writeAtomic(path: string, content: string | Buffer, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content, mode ? { mode } : undefined);
  renameSync(tmp, path);
}

// ---------- runtime 三区 ----------

export const RESIDENT_DIRS = ["sessions", "logs", "cache", "wiki"] as const;

export interface RuntimeLayout {
  resident: string[];
  worktrees: string;
  tmp: string;
}

/** runtime 三区布局:常驻 / 半持久 worktrees / 一次性 tmp。 */
export function runtimeLayout(guard: PathGuard): RuntimeLayout {
  return {
    resident: [...RESIDENT_DIRS],
    worktrees: join(guard.runtime, "worktrees"),
    tmp: join(guard.runtime, "tmp"),
  };
}

export function ensureRuntime(guard: PathGuard): void {
  mkdirSync(guard.runtime, { recursive: true, mode: 0o700 });
  for (const d of RESIDENT_DIRS) mkdirSync(join(guard.runtime, d), { recursive: true });
  mkdirSync(join(guard.runtime, "worktrees"), { recursive: true });
  mkdirSync(join(guard.runtime, "tmp"), { recursive: true, mode: 0o700 });
}

export interface FinalizeResult {
  tmpDeleted: boolean;
  worktreeRemoved: boolean;
  patchExported: boolean;
}

/**
 * 票终态收口:tmp/<ticket> 即删(不入索引/git/审计);worktrees/<ticket> 回收前
 * 未提交改动导出 patch(经 exportPatch 落 archive)后删除。
 */
export function finalizeTicket(guard: PathGuard, ticketId: string, opts: { exportPatch?: (patch: string, ticketId: string) => void; diffPatch?: (dir: string) => string } = {}): FinalizeResult {
  const result: FinalizeResult = { tmpDeleted: false, worktreeRemoved: false, patchExported: false };
  const tmpDir = guard.tmpPath(ticketId);
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
    result.tmpDeleted = true;
  }
  const wsDir = guard.workspacePath(ticketId);
  if (existsSync(wsDir)) {
    const patch = opts.diffPatch?.(wsDir) ?? "";
    if (patch.trim()) {
      opts.exportPatch?.(patch, ticketId);
      result.patchExported = true;
    }
    rmSync(wsDir, { recursive: true, force: true });
    result.worktreeRemoved = true;
  }
  return result;
}

// ---------- dirty 闸 ----------

export interface AssetVersion {
  sha: string;
  dirty: boolean;
}

/** 资产版本 = git HEAD sha + dirty 标记(commit 即配置版本 CAS)。 */
export function assetVersion(assetsRoot: string): AssetVersion {
  const gitDir = join(assetsRoot, ".git");
  if (!existsSync(gitDir)) return { sha: "(no-git)", dirty: false };
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  let sha = head;
  if (head.startsWith("ref:")) {
    const refPath = join(gitDir, head.slice(4).trim());
    sha = existsSync(refPath) ? readFileSync(refPath, "utf8").trim() : head;
  }
  let dirty = false;
  try {
    // porcelain 非空 = 工作区 dirty
    dirty = execFileSync("git", ["status", "--porcelain"], { cwd: assetsRoot, encoding: "utf8" }).trim().length > 0;
  } catch {
    dirty = false;
  }
  return { sha: sha.slice(0, 12), dirty };
}

export type TicketTier = "normal" | "irreversible" | "selfdev";

/**
 * dirty 闸分层:普通票打标继续(返回可跑标记);不可逆档 / 自进化在 dirty 时 fail-closed。
 */
export function checkDirtyGate(version: AssetVersion, tier: TicketTier): { runnable: boolean; flagged: boolean } {
  if (!version.dirty) return { runnable: true, flagged: false };
  if (tier === "normal") return { runnable: true, flagged: true };
  throw new DirtyGateError(tier);
}

/** 票面记录:资产 commit SHA + dirty 标记。 */
export function ticketAssetStamp(version: AssetVersion): { assetSha: string; assetDirty: boolean } {
  return { assetSha: version.sha, assetDirty: version.dirty };
}

// ---------- 标准目录 manifest(cospi create) ----------

export const MANIFEST_NAME = "cospi.json";

/** 顶层白名单写死:create 只生成这些,别的不进树。 */
export const TOP_LEVEL_WHITELIST = ["hooks", "skills", "workflows", "config", "workspaces", "extensions"] as const;

export interface CreateManifest {
  version: 1;
  createdAt: string;
  topLevel: string[];
  runtime: string;
}

export function buildManifest(runtimeRel: string): CreateManifest {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    topLevel: [...TOP_LEVEL_WHITELIST],
    runtime: runtimeRel,
  };
}

export function readManifest(home: string): CreateManifest | null {
  const p = join(home, MANIFEST_NAME);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as CreateManifest;
}
