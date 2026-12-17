// 本地真源与 runtime 契约(issue#13):两棵树 + 写边界 + runtime 三区。
// assets root(COSPI_HOME,git 仓):订阅 / 技能 / 工作流 / 配置 / 工作区 / 插件 ——人可编辑、走 review、跟版本。
// runtime root(COSPI_RUNTIME ?? COSPI_HOME/runtime,不进 git):state.db / sessions / logs / cache / wiki / worktrees / tmp。
// 写边界:一切写入只收逻辑相对路径(拒绝绝对路径、"..",symlink 逃逸);读允许只读挂载;越界抛 PathEscapeError 并记事件。
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync, rmSync } from "node:fs";
import { TEMPLATE_CONFIG_NAMES } from "./secrets.ts";
import { resolveRuntime } from "./runtime.ts";
import type { AssetStamp, EngineHost } from "./host.ts";
import { execFileSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { findSecretText, isSensitivePath } from "./secrets.ts"; // issue#42:密钥面判定不在这里另立清单
import { entriesFromArchive } from "./stores.ts";
import type { VersionStore } from "./stores.ts";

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
  readonly state: AssetState;
  constructor(tier: string, state: AssetState = "dirty") {
    super(
      state === "dirty"
        ? `资产目录 dirty,${tier} 档 fail-closed(普通票打标可跑;先 commit 或恢复干净树)`
        : `资产状态不可核验(unknown),${tier} 档 fail-closed(只接受可验证的 clean;装好 git 或修好资产仓)`,
    );
    this.name = "DirtyGateError";
    this.tier = tier;
    this.state = state;
  }
}

export type Violation = { rel: string; reason: string };

/** 扁平安全名(落位文件名/资源段用):字母数字开头,只收 [a-z0-9._-],≤64——拒绝 `/`、`\`、`..` 与空名(路径穿越面)。 */
export const FLAT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function isFlatName(name: unknown): name is string {
  return typeof name === "string" && FLAT_NAME_RE.test(name);
}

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

// ---------- expected-SHA CAS 写(issue#30):独占锁 + 校验 + 临时文件 rename,多写者串行 ----------

const sha256Hex = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

/** 现文件内容 sha256(全 hex);不存在 → null(其他读错照旧抛)。 */
function fileSha256(path: string): string | null {
  try {
    return sha256Hex(readFileSync(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export class CasConflictError extends Error {
  readonly path: string;
  readonly expected: string | null;
  readonly actual: string | null;
  constructor(path: string, expected: string | null, actual: string | null) {
    super(`CAS 冲突:${path}(期望 ${expected ?? "不存在"},实际 ${actual ?? "不存在"})`);
    this.name = "CasConflictError";
    this.path = path;
    this.expected = expected;
    this.actual = actual;
  }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 独占锁:mkdir 原子占有 + 限时自旋;锁目录超龄(崩溃残留)回收;超时抛错。 */
function withLock<T>(lockDir: string, fn: () => T, timeoutMs = 5000): T {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > timeoutMs) rmSync(lockDir, { recursive: true, force: true });
      } catch {
        /* 刚被释放:重试即可 */
      }
      if (Date.now() >= deadline) throw new Error(`CAS 锁获取超时:${lockDir}`);
      sleepMs(2);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * expected-SHA CAS 写:独占锁内核对现内容 sha256 == expectedSha(null = 要求尚不存在),
 * 相符才临时文件 + rename 提交,返回新内容 sha256(全 hex,可作下次 expectedSha);
 * 不符抛 CasConflictError 且绝不落盘。并发写者同一 expectedSha:恰一个成功。
 */
export function writeCas(path: string, content: string | Buffer, expectedSha: string | null, mode?: number): string {
  return withLock(`${path}.lock`, () => {
    const actual = fileSha256(path);
    const expected = expectedSha === null ? null : expectedSha.toLowerCase();
    if (actual !== expected) throw new CasConflictError(path, expected, actual);
    writeAtomic(path, content, mode);
    return sha256Hex(content);
  });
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

// ---------- 工单归档(issue#23):diff HEAD(含 staged/二进制)+ 未跟踪全量,校验可读才许删 ----------

export class ArchiveError extends Error {
  constructor(reason: string) {
    super(`工单归档校验失败:${reason}`);
    this.name = "ArchiveError";
  }
}

export interface ArchiveFile {
  /** 相对 worktree 的路径("/" 分隔)。 */
  path: string;
  size: number;
  sha256: string;
  /** symlink:数据是链接目标字节;普通文件:原始字节(二进制照收)。 */
  link: boolean;
  data: Buffer;
}

export interface WorktreeCapture {
  /** tracked+staged+unstaged 全量 diff(git diff HEAD --binary,二进制进 GIT binary patch)。 */
  diff: string;
  /** 未跟踪清单 + 原始字节;非独立 git 根时是全树内容(绝不盲删)。 */
  files: ArchiveFile[];
  /** 自校验归档文本(单文件格式,各段带 sha256),经 exportPatch 落 archive。 */
  text: string;
}

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

/** dir 是不是独立 worktree 根(宿主仓里的普通目录不算,防 diff 扫到整棵宿主仓)。 */
function gitTopLevel(dir: string): string | null {
  try {
    const top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return top && realpathSync(top) === realpathSync(dir) ? top : null;
  } catch {
    return null;
  }
}

function captureEntry(abs: string, rel: string): ArchiveFile {
  const st = lstatSync(abs);
  const link = st.isSymbolicLink();
  const data = link ? Buffer.from(readlinkSync(abs), "utf8") : readFileSync(abs);
  return { path: rel, size: data.length, sha256: sha256Hex(data), link, data };
}

function walkCaptureTree(dir: string, base: string, out: ArchiveFile[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name === ".git") continue;
    const abs = join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) walkCaptureTree(abs, rel, out);
    else out.push(captureEntry(abs, rel));
  }
}

function gitDiffHead(dir: string): string {
  try {
    return execFileSync("git", ["-C", dir, "diff", "HEAD", "--binary"], { encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT });
  } catch {
    // HEAD 未诞生等:worktree↔index 与 index↔空树相合仍全量;两段任一失败照旧抛错 fail-closed
    const wt = execFileSync("git", ["-C", dir, "diff", "--binary"], { encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT });
    const staged = execFileSync("git", ["-C", dir, "diff", "--cached", "--binary"], { encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT });
    return wt + staged;
  }
}

/** 归档前抓取:diff HEAD(含 staged/二进制)+ 未跟踪全量(含二进制原始字节);任何一步抛错 → 调用方 fail-closed 留目录。 */
function captureWorktree(dir: string, ticketId: string, opts: { diffPatch?: (dir: string) => string }): WorktreeCapture {
  const top = gitTopLevel(dir);
  let diff = "";
  const files: ArchiveFile[] = [];
  if (opts.diffPatch) diff = opts.diffPatch(dir);
  else if (top) diff = gitDiffHead(dir);
  if (top) {
    const list = execFileSync("git", ["-C", dir, "ls-files", "--others", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT });
    for (const rel of list.split("\0").filter(Boolean).sort()) files.push(captureEntry(join(dir, ...rel.split("/")), rel));
  } else {
    // 非独立 git 根(git 缺失/宿主仓内目录):整棵树当内容入档,内容永不丢。
    walkCaptureTree(dir, "", files);
  }
  return { diff, files, text: serializeArchive(ticketId, diff, files) };
}

/** 自校验归档文本:头部 diff-sha256/diff-bytes + [diff] 原文 + [files] 逐文件 base64(带 size/sha256)。 */
function serializeArchive(ticket: string, diff: string, files: ArchiveFile[]): string {
  const diffBuf = Buffer.from(diff, "utf8");
  const parts: Buffer[] = [
    Buffer.from(`[cospi-gc v1]\nticket: ${ticket}\ndiff-sha256: ${sha256Hex(diffBuf)}\ndiff-bytes: ${diffBuf.length}\n[diff]\n`, "utf8"),
    diffBuf,
    Buffer.from(`\n[files]\ncount: ${files.length}\n`, "utf8"),
  ];
  files.forEach((f, i) => {
    parts.push(Buffer.from(`[files ${i}]\npath: ${f.path}\nsize: ${f.size}\nsha256: ${f.sha256}\nlink: ${f.link ? 1 : 0}\n[content ${i}]\n`, "utf8"));
    parts.push(Buffer.from(f.data.toString("base64").replace(/(.{76})/g, "$1\n"), "utf8"));
    parts.push(Buffer.from(`\n[end ${i}]\n`, "utf8"));
  });
  parts.push(Buffer.from("[end]\n", "utf8"));
  return Buffer.concat(parts).toString("utf8");
}

/** 读回并校验归档(可读 + 各段 sha256/size 全对才算可恢复);坏档抛 ArchiveError。 */
/** issue#76 契约回填:自校验归档 → 版本层(blobs 内容寻址 + manifest 父链)——基线版本与产出提交同口径。
 *  内容可回看:每段 data 入 store(同 digest 恒同内容,sha256 与归档自校验同口径);父链给版本追溯。 */
export function archiveToManifest(
  store: VersionStore,
  archive: { diff?: string; files: Pick<ArchiveFile, "path" | "size" | "sha256" | "data">[] },
  meta: { author: string; reason: string; parent?: string },
): string {
  for (const f of archive.files) store.putBlob(f.data);
  return store.putManifest({
    ...(meta.parent ? { parent: meta.parent } : {}),
    author: meta.author,
    reason: meta.reason,
    entries: entriesFromArchive(archive.files),
    ...(archive.diff ? { diff: archive.diff } : {}),
    ts: new Date().toISOString(),
  });
}

export function readArchive(text: string): { ticket: string; diff: string; files: ArchiveFile[] } {
  const buf = Buffer.from(text, "utf8");
  const headerEnd = buf.indexOf("\n[diff]\n");
  if (headerEnd < 0) throw new ArchiveError("缺 [diff] 段");
  const header = buf.subarray(0, headerEnd).toString("utf8");
  const ticket = header.match(/^ticket: (.*)$/m)?.[1] ?? "";
  const diffSha = header.match(/^diff-sha256: ([0-9a-f]{64})$/m)?.[1];
  const diffLen = Number(header.match(/^diff-bytes: (\d+)$/m)?.[1]);
  if (!diffSha || !Number.isInteger(diffLen)) throw new ArchiveError("头部元数据缺失");
  const diffStart = headerEnd + "\n[diff]\n".length;
  const diffBuf = buf.subarray(diffStart, diffStart + diffLen);
  if (diffBuf.length !== diffLen || sha256Hex(diffBuf) !== diffSha) throw new ArchiveError("diff 段校验不符");
  const rest = buf.subarray(diffStart + diffLen).toString("utf8");
  const fm = rest.match(/^\n\[files\]\ncount: (\d+)\n/);
  if (!fm) throw new ArchiveError("缺 [files] 段");
  const count = Number(fm[1]);
  let pos = fm[0].length;
  const files: ArchiveFile[] = [];
  for (let i = 0; i < count; i++) {
    const re = new RegExp(`\\[files ${i}\\]\\npath: (.*)\\nsize: (\\d+)\\nsha256: ([0-9a-f]{64})\\nlink: ([01])\\n\\[content ${i}\\]\\n`, "y");
    re.lastIndex = pos;
    const head = re.exec(rest);
    if (!head) throw new ArchiveError(`第 ${i} 个文件元数据缺失`);
    pos = re.lastIndex;
    const endTag = `\n[end ${i}]\n`;
    const endPos = rest.indexOf(endTag, pos);
    if (endPos < 0) throw new ArchiveError(`第 ${i} 个文件内容被截断`);
    const data = Buffer.from(rest.slice(pos, endPos).replace(/\s+/g, ""), "base64");
    pos = endPos + endTag.length;
    const size = Number(head[2]);
    const sha = head[3];
    if (data.length !== size || sha256Hex(data) !== sha) throw new ArchiveError(`第 ${i} 个文件校验不符:${head[1]}`);
    files.push({ path: head[1], size, sha256: sha, link: head[4] === "1", data });
  }
  if (rest.slice(pos) !== "[end]\n") throw new ArchiveError("归档尾标缺失");
  return { ticket, diff: diffBuf.toString("utf8"), files };
}

export interface FinalizeOptions {
  /** 归档落库回调:确实收到归档文本才记 patchExported;抛错=fail-closed 留目录。 */
  exportPatch?: (patch: string, ticketId: string) => void;
  /** 覆盖 tracked 段 diff 提取(缺省 git diff HEAD --binary,含 staged/二进制);抛错=fail-closed 留目录。 */
  diffPatch?: (dir: string) => string;
  /** 票的终态阶段:failed 默认留 worktree 供续跑。 */
  stage?: string;
  /** failed 票也回收(默认不回收 = 留脏续跑)。 */
  retainFailed?: boolean;
}

export interface FinalizeResult {
  tmpDeleted: boolean;
  worktreeRemoved: boolean;
  /** exportPatch 回调确实收到过归档才为 true。 */
  patchExported: boolean;
  /** worktree 未回收:归档失败 fail-closed,或 failed 票保留续跑;可重入重试。 */
  kept: boolean;
  /** kept 时的告警原因。 */
  reason?: string;
}

function linkedCommonDir(dir: string): string | null {
  try {
    const dotGit = join(dir, ".git");
    if (statSync(dotGit).isDirectory()) return null; // 独立仓(主 worktree)
    const m = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
    if (!m) return null;
    const gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(dir, m[1].trim());
    const cf = join(gitDir, "commondir");
    if (!existsSync(cf)) return null;
    return resolve(gitDir, readFileSync(cf, "utf8").trim());
  } catch {
    return null;
  }
}

/** worktree 回收:linked worktree 走 git worktree remove --force + prune(元数据一致),否则 rmSync 兜底再 prune 清注册。 */
function removeWorktreeDir(wsDir: string): void {
  const common = linkedCommonDir(wsDir);
  const mainRoot = common ? dirname(common) : null;
  if (mainRoot) {
    try {
      execFileSync("git", ["-C", mainRoot, "worktree", "remove", "--force", wsDir], { stdio: "pipe" });
      execFileSync("git", ["-C", mainRoot, "worktree", "prune"], { stdio: "pipe" });
      return;
    } catch {
      /* git 收拾不动(锁/坏注册等)→ 物理删除兜底,注册随后 prune */
    }
    rmSync(wsDir, { recursive: true, force: true });
    try {
      execFileSync("git", ["-C", mainRoot, "worktree", "prune"], { stdio: "pipe" });
    } catch {
      /* 注册清理尽力而为 */
    }
    return;
  }
  rmSync(wsDir, { recursive: true, force: true });
}

/**
 * 票终态收口:tmp/<ticket> 即删(不入索引/git/审计);worktrees/<ticket> 先全量归档
 * (diff HEAD 含 staged/二进制 + 未跟踪全量,归档校验可读)再回收;任何一步失败 fail-closed 留目录告警。
 * failed 票默认留脏续跑(retainFailed=false 才回收);重复调用幂等,留下的目录可重入重试。
 */
export function finalizeTicket(guard: PathGuard, ticketId: string, opts: FinalizeOptions = {}): FinalizeResult {
  const result: FinalizeResult = { tmpDeleted: false, worktreeRemoved: false, patchExported: false, kept: false };
  const tmpDir = guard.tmpPath(ticketId);
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
    result.tmpDeleted = true;
  }
  const wsDir = guard.workspacePath(ticketId);
  if (!existsSync(wsDir)) return result;
  const keep = (reason: string): FinalizeResult => {
    result.kept = true;
    result.reason = reason;
    return result;
  };
  if (opts.stage === "failed" && opts.retainFailed !== false) return keep("failed 票保留续跑(retainFailed 默认留,跑完或 retainFailed=false 再收)");
  let capture: WorktreeCapture;
  try {
    capture = captureWorktree(wsDir, ticketId, { diffPatch: opts.diffPatch });
  } catch (e) {
    return keep(`归档提取失败,目录保留:${String((e as Error)?.message ?? e).slice(0, 120)}`);
  }
  if (capture.diff.trim() || capture.files.length > 0) {
    if (!opts.exportPatch) return keep("有改动但无 exportPatch 回调,无法归档,目录保留");
    // 密钥面硬闸(issue#42):敏感文件与明文凭据都不许进归档文本——归档会被整体导出甚至推远端,
    // 明文一旦入档等于二次扩散。命中=fail-closed 保留原目录(既不归档也不回收),宁可占位不泄密。
    const secretFaces = [
      ...new Set([
        ...capture.files.filter((f) => isSensitivePath(f.path)).map((f) => f.path),
        ...findSecretText(capture.diff),
        ...capture.files.filter((f) => findSecretText(f.data.toString("utf8")).length > 0).map((f) => f.path),
      ]),
    ];
    if (secretFaces.length) return keep(`归档含密钥面,目录保留(不导出、不回收):${secretFaces.slice(0, 3).join(", ")}${secretFaces.length > 3 ? ` 等 ${secretFaces.length} 项` : ""}`);
    try {
      readArchive(capture.text); // 归档自校验:可读且各段 sha256/size 对得上才许删
    } catch (e) {
      return keep(`归档校验失败,目录保留:${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
    try {
      opts.exportPatch(capture.text, ticketId);
    } catch (e) {
      return keep(`归档落库失败,目录保留:${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
    result.patchExported = true;
  }
  removeWorktreeDir(wsDir);
  result.worktreeRemoved = true;
  return result;
}

// ---------- dirty 闸 ----------

export type AssetState = "clean" | "dirty" | "unknown";

export interface AssetVersion {
  sha: string;
  /** 已确认有未提交改动(state=dirty);unknown 不可核验不算 dirty,由 state 表达。 */
  dirty: boolean;
  /** 三态:clean/dirty 可验证;unknown=git 缺失或失败,不可核验(绝不当干净放行)。 */
  state: AssetState;
}

/** HEAD sha:先 git rev-parse(packed-refs、linked worktree 都认);git 缺失退回手读 .git(含 gitdir:/commondir 间接与 packed-refs)。 */
function headSha(assetsRoot: string): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: assetsRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().slice(0, 12);
  } catch {
    /* git 缺失或坏仓:手读 */
  }
  return headShaFromGitDir(assetsRoot).slice(0, 12);
}

function headShaFromGitDir(assetsRoot: string): string {
  try {
    let gitDir = join(assetsRoot, ".git");
    if (!statSync(gitDir).isDirectory()) {
      // linked worktree 的 .git 是文件:gitdir: 间接
      const m = readFileSync(gitDir, "utf8").match(/^gitdir:\s*(.+)$/m);
      if (!m) return "";
      gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(assetsRoot, m[1].trim());
    }
    let common = gitDir;
    const cf = join(gitDir, "commondir");
    if (existsSync(cf)) common = resolve(gitDir, readFileSync(cf, "utf8").trim());
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (!head.startsWith("ref:")) return head; // 游离 HEAD:HEAD 即 sha
    const ref = head.slice(4).trim();
    for (const d of [gitDir, common]) {
      const loose = join(d, ref);
      if (existsSync(loose)) return readFileSync(loose, "utf8").trim();
    }
    for (const d of [gitDir, common]) {
      const pf = join(d, "packed-refs");
      if (!existsSync(pf)) continue;
      for (const line of readFileSync(pf, "utf8").split(/\r?\n/)) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const sp = line.indexOf(" ");
        if (sp > 0 && line.slice(sp + 1).trim() === ref) return line.slice(0, sp).trim();
      }
    }
  } catch {
    /* 读不出 = 解析失败 */
  }
  return "";
}

/** 资产版本 = git HEAD sha + dirty 三态(commit 即配置版本 CAS)。 */
export function assetVersion(assetsRoot: string): AssetVersion {
  const sha = headSha(assetsRoot);
  let state: AssetState = "unknown";
  try {
    // porcelain 非空 = 工作区 dirty;git 缺失/失败 = unknown(不可核验,绝不当干净)。
    state = execFileSync("git", ["status", "--porcelain"], { cwd: assetsRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().length > 0 ? "dirty" : "clean";
  } catch {
    state = "unknown";
  }
  return { sha: sha || (existsSync(join(assetsRoot, ".git")) ? "(unknown)" : "(no-git)"), dirty: state === "dirty", state };
}

export type TicketTier = "normal" | "irreversible" | "selfdev";

/**
 * dirty 闸分层(不变量):普通票在 clean 之外打标继续(dirty/unknown 都标);
 * 不可逆档 / 自进化只接受可验证的 clean —— dirty 与 unknown(不可核验)一律 fail-closed。
 */
export function checkDirtyGate(version: AssetVersion, tier: TicketTier): { runnable: boolean; flagged: boolean } {
  const state: AssetState = version.state ?? (version.dirty ? "dirty" : "clean"); // 无 state 的旧形态对象按 dirty 兼容
  if (state === "clean") return { runnable: true, flagged: false };
  if (tier === "normal") return { runnable: true, flagged: true };
  throw new DirtyGateError(tier, state);
}

/** 票面记录:资产 commit SHA + dirty 标记 + 资产状态三态。 */
export function ticketAssetStamp(version: AssetVersion): { assetSha: string; assetDirty: boolean; assetState: AssetState } {
  return { assetSha: version.sha, assetDirty: version.dirty, assetState: version.state ?? (version.dirty ? "dirty" : "clean") };
}

function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** 托管仓克隆副本目录(runtime/repos/*):这些目录里的 .env 与工程根同源(issue#41)。 */
function localRepoDirs(stateDir: string): string[] {
  try {
    const repos = join(resolveRuntime(stateDir).runtime, "repos");
    if (!existsSync(repos)) return [];
    return readdirSync(repos, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(repos, d.name));
  } catch {
    return [];
  }
}

/**
 * issue#74 本地宿主组件面(本地全量实现):Engine 的磁盘/Git 行为全在这组缝上——
 * 纯域/云端模式换 PURE_HOST 即零磁盘运行;能力不裁剪,版本/部署/同步/会话契约归 #76。
 */
export function createLocalFace(stateDir: string): EngineHost {
  return {
    asset: {
      stamp: () => ticketAssetStamp(assetVersion(stateDir)),
      check: (tier: "normal" | "irreversible" | "selfdev", stamp: AssetStamp): void => {
        checkDirtyGate({ sha: stamp.assetSha, dirty: stamp.assetDirty, state: stamp.assetState }, tier);
      },
    },
    ensureDirs: (root) => {
      mkdirSync(root, { recursive: true });
      mkdirSync(join(root, "workers"), { recursive: true });
    },
    envTexts: () => {
      // issue#41 .env 名单面:只按名单收文件、纯文本解析,不执行 shell、不扫用户家目录;
      // 模板三件(.env.example 等)跳过——那是给人抄的样例,里面的串不是真凭据。
      const roots = [stateDir, ...localRepoDirs(stateDir)];
      const out: string[] = [];
      for (const root of roots) {
        if (out.length >= 64) break; // 名单规模闸:每多一个文件就多一轮全文扫描
        let names: string[];
        try {
          names = readdirSync(root).filter((n) => /^\.env(\..+)?$/.test(n) && !TEMPLATE_CONFIG_NAMES.includes(n));
        } catch {
          continue;
        }
        for (const n of names) {
          if (out.length >= 64) break;
          try {
            out.push(readFileSync(join(root, n), "utf8"));
          } catch {
            /* 读不动=不进名单(不改写、不删除原文件:.env 是依赖要加载的配置) */
          }
        }
      }
      return out;
    },
    sessionMtimes: (dir) => {
      const out: number[] = [];
      try {
        for (const name of readdirSync(dir)) out.push(statSync(join(dir, name)).mtimeMs);
      } catch {
        /* 目录不在/读不动=恒冷 */
      }
      return out;
    },
    removeDir: (dir) => {
      if (!existsSync(dir)) return false;
      rmSync(dir, { recursive: true, force: true });
      return true;
    },
    executorsJson: () => readTextOrNull(join(stateDir, "executors.json")),
    approvalTemplatesJson: () => readTextOrNull(join(stateDir, "approval-templates.json")),
  };
}
