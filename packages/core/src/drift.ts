// issue#34 工程目录运行期零变更守卫 + 被忽略文件面板管理:
// ① 运行期漂移巡检:周期检测工程目录(git 跟踪区变脏 + 未被忽略的新增文件),发域事件 asset.drift,
//    携带变更文件清单 + diff 摘要(截断限长)。
//    清单/摘要严格吃 .gitignore(issue#88:嵌套 .gitignore、.git/info/exclude 与全局排除一处不漏,
//    命中忽略规则的变更 git 跟踪了也不算漂移)——被忽略文件永不进漂移卡片与 asset.drift 事件数据。
//    巡检面只扫 git 跟踪区(工程目录=git 仓根):外置 runtime(git 看不见的目录)不做 readdir 补扫,保守口径。
// ② 三态边界(issue#38 起,按「会不会动开发者正在写的代码」切分):
//    - prompt(默认):只检测 + 发事件 + 导出可恢复 patch 归档,**绝不动工作树**(不 reset/不删未跟踪文件);
//      归档成功后调 onPropose 出「转为 MR」提案,由人决定合入还是 `discard` 确认清理。
//    - auto(显式 COSPI_DRIFT_MODE=auto,无人值守托管):归档校验成功后才还原 clean 并通知「已清理,分支/补丁保留」;
//      归档/还原任一步失败一律 fail-closed 保持原状。
//    - local(显式 COSPI_DRIFT_MODE=local):只发事件提示,不归档、不还原、不提议。
// 装配点由调度者接线:本文件不 import evolve.ts;onPropose 回调由装配方注入(签名见 DriftPropose);
// 转 MR 需要的进化票由装配方经 ticketOf 供给(proposeEvolution 只认已存在且绑了托管仓的票)。
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ArchiveError, readArchive, writeAtomic } from "./paths.ts";
import { resolveRuntime, type RuntimeContext } from "./runtime.ts";
import { findSecretLeaks, isSensitivePath, type SecretVault } from "./secrets.ts"; // issue#42:敏感文件/凭据判定唯一真源,不在这里另立清单

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

// ---------- 对外形制 ----------

/** 域事件口(结构面:真 Engine 满足;测试可注桩)。不引 engine.ts/evolve.ts,装配点由调度者接线。 */
export interface DriftEngine {
  stateDir: string;
  emit(type: string, subject: string, data?: unknown): void;
  /**
   * 已知凭据名单(issue#46):真 Engine 上有,结构面可省(测试桩/只认特征规则的装配方)。
   * 只用于「把名单里的真凭据从补丁与事件摘要里拔掉」,不是任何注入口,也不回显原值。
   */
  vault?: SecretVault;
}

/** 转 MR 提案票面:工单号 + 标题 + 可恢复补丁 + 概要 + 风险 + 回滚口径。 */
export interface DriftProposeInput {
  ticket: string;
  title: string;
  patch: string;
  summary: string;
  risk: string;
  rollback: string;
}

export type DriftProposeResult = { ok: true; branch: string } | { ok: false; reason: string };
/**
 * 转 MR 回调。**二阶段口径(issue#38)**:提案 = ① 归档保底 + ② 转 MR;prompt 只出提案不动工作树,
 * auto 才校验后清理。装配方负责把提案变成真 MR(建进化票 + 调 evolve 流);本模块不认识 evolve.ts。
 * @param o 提案六字段
 * @param ctx.dir 漂移所在目录(guard.dir)——装配方据此判断漂移处是不是托管仓副本
 */
export type DriftPropose = (o: DriftProposeInput, ctx: { dir: string }) => DriftProposeResult;

/** 巡检模式:prompt=保底→清理→提示转 MR(缺省);auto=自动清理(无人值守);local=只提示不还原。 */
export type DriftMode = "prompt" | "auto" | "local";
/** 保底方式:patch=可恢复 patch 归档(缺省);branch=切隔离分支 cospi/drift/<ts>。 */
export type DriftPreserve = "patch" | "branch";

/** patch 归档面(archive 可取回):put 抛错=fail-closed,调用方一律不清理。 */
export interface DriftArchive {
  put(ticket: string, text: string): void;
  get(ticket: string): string | undefined;
  list(): string[];
  drop(ticket: string): boolean;
}

export interface DriftGuardOptions {
  /** 转 MR 回调(装配方注入;prompt 模式保底后调用)。 */
  onPropose: DriftPropose;
  mode?: DriftMode;
  /** 工程目录(git 仓根),缺省 engine.stateDir。 */
  dir?: string;
  /** patch 归档落点,缺省 <runtime>/archive。 */
  archiveDir?: string;
  /** 自定义归档面(缺省文件归档);put 失败即 fail-closed。 */
  archive?: DriftArchive;
  preserve?: DriftPreserve;
  /** 巡检周期 ms,缺省 60_000;<=0 不启周期(只手动 scan)。 */
  intervalMs?: number;
  /** diff 摘要截断限长(字符),缺省 4000;归档/转 MR 的补丁恒为全量。 */
  maxDiffChars?: number;
}

/** 变更文件清单一项:path 相对工程目录("/" 分隔);status=git 状态字母,`??`=未被忽略的新增。命中忽略规则的变更不入清单(issue#88)。 */
export interface DriftFileChange {
  path: string;
  status: string;
}

export interface DriftSnapshot {
  /** 本次漂移关联工单号(drift-<ts>),归档/转 MR/丢弃共用。 */
  ticket: string;
  ts: string;
  files: DriftFileChange[];
  /** diff 摘要(截断限长,full 补丁只走归档与 onPropose)。 */
  diff: string;
  truncated: boolean;
  /** issue#46:diff 命中凭据面=整段抑制(事件里不留原文),清单照给。 */
  redacted: boolean;
}

export interface DriftScanResult {
  drift: boolean;
  mode: DriftMode;
  snapshot: DriftSnapshot | null;
  /** clean=无漂移;kept=只提示或 fail-closed 保留;prompted=已还原并提示转 MR;cleaned=已还原 clean 并通知;skipped=巡检不可用。 */
  action: "clean" | "kept" | "prompted" | "cleaned" | "skipped";
  archived: boolean;
  restored: boolean;
  branch: string | null;
  proposal: DriftProposeResult | null;
  notice: string;
}

export type DriftPatchResult =
  | { ok: true; ticket: string; patch: string; archived: boolean }
  | { ok: false; reason: string; /** issue#46:补丁命中凭据面=拒绝给全文(与「无漂移」区分)。 */ redacted?: true };

export interface DriftGuard {
  readonly mode: DriftMode;
  readonly dir: string;
  /** 立即巡检一次:有漂移发 asset.drift(清单 + 截断摘要),按模式保底/清理/转 MR。 */
  scan(): DriftScanResult;
  /** 手动导出可恢复 patch(不动工程目录;同时入档保底,失败仅降级 archived=false)。 */
  exportPatch(): DriftPatchResult;
  /** 手动转 MR:导出补丁后调 onPropose;无漂移 → ok:false。 */
  propose(): DriftProposeResult;
  /** 确认丢弃(onPropose 被拒后):删归档 + 删同 ts 隔离分支;有动作才 true。 */
  discard(ticket: string): boolean;
  /** 归档清单(ticket 列表)。 */
  archiveList(): string[];
  /** 归档取回:校验自洽(各段 sha256/size)后回补丁全文;缺失抛 ArchiveError。 */
  archiveGet(ticket: string): string;
  /** 周期巡检(同一警卫只有一只定时器);intervalMs<=0 时是空操作。 */
  start(): void;
  stop(): void;
}

// ---------- git 面 ----------

function git(dir: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    maxBuffer: MAX_GIT_OUTPUT,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
}

interface DriftCapture {
  /** 漂移清单(严格吃 .gitignore,issue#88):只含跟踪区变脏 + 未忽略新增。 */
  changes: DriftFileChange[];
  /** diff 摘要(截断限长;与清单同口径,不含被忽略变更的噪音)。 */
  summary: string;
  truncated: boolean;
  /** 全量可恢复补丁(git apply 即还原:跟踪区改动 + 未被忽略的新增/删除,二进制照收)。
   *  含命中忽略规则的跟踪变更——还原 clean 是全量动作,保底口径必须覆盖它动过的一切,清单口径不减保底面。 */
  patch: string;
  /**
   * issue#46 凭据面命中清单:敏感文件名 + 命中的凭据规则名(不含原值)。
   * 非空 = 这份补丁不许原样出任何出口(事件摘要、归档、导出、转 MR 同口径整段抑制)。
   */
  leaks: string[];
}

/**
 * 补丁里的凭据面(issue#46,与 #42 的归档闸门同一真源):
 * ① 敏感文件名(isSensitivePath:被跟踪进去的 .env/私钥/原始库…);② 明文凭据特征与已知名单命中。
 * 只回类别名/文件名,永不回显原值;无命中回空数组 = 原文逐字不变。
 */
function secretFaces(changes: DriftFileChange[], patch: string, vault?: SecretVault): string[] {
  const hits = new Set<string>(changes.filter((c) => isSensitivePath(c.path)).map((c) => c.path));
  for (const h of findSecretLeaks(patch, vault)) hits.add(h);
  return [...hits];
}

/** 抑制说明:不含原值,只说「为什么这里没有 diff」。 */
function suppressed(leaks: string[]): string {
  return `[已抑制:补丁含凭据面 ${leaks.join(", ")};摘要与补丁全文均不投递]`;
}

/**
 * 忽略判定(issue#88:巡检面严格吃 .gitignore):走 git 自己的排除引擎批量判命中——
 * 嵌套 .gitignore、.git/info/exclude 与全局排除一处不漏;--no-index 让「被跟踪但命中忽略规则」也算命中
 * (git status 照旧把跟踪区变脏列出来,巡检清单按严格吃 .gitignore 口径剔除)。
 * 回命中的路径;一条都没命中(退出码 1)= 空集;其余 git 失败照旧抛(取样失败口径)。
 */
function ignoredHits(dir: string, paths: string[]): Set<string> {
  const hits = new Set<string>();
  if (paths.length === 0) return hits;
  let raw: string;
  try {
    raw = execFileSync("git", ["-C", dir, "check-ignore", "--no-index", "--stdin", "-z"], {
      encoding: "utf8",
      maxBuffer: MAX_GIT_OUTPUT,
      stdio: ["pipe", "pipe", "pipe"],
      input: paths.map((p) => `${p}\0`).join(""),
    });
  } catch (e) {
    if (typeof e === "object" && e !== null && "status" in e && e.status === 1) return hits; // 无命中:没有被忽略的变更
    throw e;
  }
  for (const p of raw.split("\0")) if (p) hits.add(p);
  return hits;
}

/**
 * 取样补丁(共用一次临时索引(GIT_INDEX_FILE)把工作区状态对 HEAD 出 diff——不碰真索引,
 * 零变更原则贯彻到取样本身;未跟踪非忽略文件经 add -A 进补丁):
 * - full=全量(跟踪区改动 + 未被忽略的新增/删除,二进制照收):归档/导出/转 MR 恒为全量,还原逐字可恢复;
 * - clean=只含漂移清单内路径(issue#88 摘要口径,下游不收被忽略变更的噪音;路径数与事件清单同上限)。
 */
function driftPatches(dir: string, scopePaths: string[]): { full: string; clean: string } {
  const idx = join(tmpdir(), `cospi-drift-idx-${randomBytes(6).toString("hex")}`);
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  const diff = (spec: string[]): string => {
    try {
      return git(dir, ["diff", "HEAD", "--binary", ...spec], env);
    } catch {
      return git(dir, ["diff", "--cached", "--binary", ...spec], env);
    }
  };
  try {
    try {
      git(dir, ["read-tree", "HEAD"], env);
    } catch {
      /* HEAD 未诞生:空索引起步,下面对照空树出全量 */
    }
    git(dir, ["add", "-A"], env);
    const spec = scopePaths.length ? ["--", ...scopePaths.map((p) => `:(literal)${p}`)] : [];
    return { full: diff([]), clean: spec.length ? diff(spec) : "" };
  } finally {
    rmSync(idx, { force: true });
  }
}

/** 漂移取样:git 跟踪区变脏 + 未被忽略的新增(`??`),清单严格吃 .gitignore(issue#88);diff 摘要截断限长。 */
function captureDrift(dir: string, maxDiffChars: number, vault?: SecretVault): DriftCapture {
  const raw = git(dir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const seen: { path: string; orig?: string; status: string }[] = [];
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0];
    const y = e[1];
    const path = e.slice(3);
    let orig: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") orig = parts[++i]; // 下一段是原路径,记录新路径
    const status = x === "?" && y === "?" ? "??" : `${x === " " ? "" : x}${y === " " ? "" : y}` || "M";
    seen.push(orig === undefined ? { path, status } : { path, orig, status });
  }
  // issue#88 两面边界:巡检面与被忽略文件管理面(enumerateIgnored,列被忽略文件是它的本职)不共用清单口径。
  // 这里严格吃 .gitignore:命中忽略规则的变更(git 跟踪了也一样)永不进清单/摘要/事件。
  const ignored = ignoredHits(dir, seen.flatMap((e) => (e.orig === undefined ? [e.path] : [e.path, e.orig])));
  const changes: DriftFileChange[] = [];
  for (const e of seen) {
    const newIgn = ignored.has(e.path);
    const oldIgn = e.orig === undefined || ignored.has(e.orig);
    if (newIgn && oldIgn) continue; // 两侧都命中忽略规则:纯噪音
    if (newIgn) changes.push({ path: e.orig!, status: "D" }); // 改名收进忽略目录:可见面是旧路径被删
    else changes.push({ path: e.path, status: e.status });
  }
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (changes.length === 0) return { changes, summary: "", truncated: false, patch: "", leaks: [] };
  const { full: patch, clean: cleanDiff } = driftPatches(dir, changes.slice(0, EVENT_FILES_CAP).map((c) => c.path));
  // issue#46 闸门看全量面(归档/导出/转 MR 走的是全量补丁):敏感件命中忽略规则也照样拦出口,安全口径不因清单过滤让步。
  const leaks = secretFaces(seen.map(({ path, status }) => ({ path, status })), patch, vault);
  const truncated = cleanDiff.length > maxDiffChars;
  // 命中凭据面 = 摘要整段抑制(不给原文,连截断片段都不给);无命中时与改动前逐字一致。
  const summary = leaks.length ? suppressed(leaks) : truncated ? `${cleanDiff.slice(0, maxDiffChars)}\n…(diff 摘要截断:全文 ${cleanDiff.length} 字)` : cleanDiff;
  return { changes, summary, truncated, patch, leaks };
}

// ---------- 保底 / 清理 ----------

/** 自校验归档文本(复用 [cospi-gc v1] 单文件格式,readArchive 可读回校验):补丁即 diff 段,无附件段。 */
function serializeDriftArchive(ticket: string, patch: string): string {
  const diffBuf = Buffer.from(patch, "utf8");
  return (
    `[cospi-gc v1]\nticket: ${ticket}\ndiff-sha256: ${createHash("sha256").update(diffBuf).digest("hex")}\ndiff-bytes: ${diffBuf.length}\n[diff]\n` +
    patch +
    `\n[files]\ncount: 0\n[end]\n`
  );
}

/** 落档 + 读回校验(各段 sha256/size、ticket、补丁全文对得上);任何一步失败抛错 → 调用方 fail-closed 不清理。 */
function archiveVerified(archive: DriftArchive, ticket: string, patch: string): void {
  archive.put(ticket, serializeDriftArchive(ticket, patch));
  const back = archive.get(ticket);
  if (back === undefined) throw new ArchiveError("归档写后读不回");
  const parsed = readArchive(back);
  if (parsed.ticket !== ticket || parsed.diff !== patch) throw new ArchiveError("归档内容与补丁不符");
}

/** 缺省文件归档:<archiveDir>/<ticket>.archive(写入原子化,读回可取)。 */
function fileArchive(archiveDir: string): DriftArchive {
  return {
    put(ticket, text) {
      mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      writeAtomic(join(archiveDir, `${ticket}.archive`), text, 0o600);
    },
    get(ticket) {
      const p = join(archiveDir, `${ticket}.archive`);
      return existsSync(p) ? readFileSync(p, "utf8") : undefined;
    },
    list() {
      if (!existsSync(archiveDir)) return [];
      return readdirSync(archiveDir)
        .filter((f) => f.endsWith(".archive"))
        .map((f) => f.slice(0, -".archive".length))
        .sort();
    },
    drop(ticket) {
      const p = join(archiveDir, `${ticket}.archive`);
      const had = existsSync(p);
      rmSync(p, { force: true });
      return had;
    },
  };
}

/** 还原 clean:跟踪区回 HEAD(失败即抛,新增文件一个都不动)+ 删除已入档的未跟踪新增。 */
function restoreClean(dir: string, changes: DriftFileChange[]): void {
  execFileSync("git", ["-C", dir, "reset", "--hard", "HEAD"], { stdio: "pipe" });
  for (const c of changes) {
    if (c.status !== "??") continue;
    rmSync(join(dir, ...c.path.split("/")), { recursive: true, force: true });
  }
}

/** 切隔离分支 cospi/drift/<ts>:变更随行提交到隔离分支,原分支回到 clean(分支即保底)。 */
function cutIsolationBranch(dir: string, ts: string): string {
  const branch = `cospi/drift/${ts}`;
  const prev = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const back = prev && prev !== "HEAD" ? prev : git(dir, ["rev-parse", "HEAD"]).trim();
  git(dir, ["checkout", "-q", "-b", branch]);
  try {
    git(dir, ["add", "-A"]);
    git(dir, ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", `drift:${branch} 运行期漂移隔离保底`]);
  } finally {
    git(dir, ["checkout", "-q", back]);
  }
  return branch;
}

// ---------- 转 MR 票面 ----------

function changeStats(changes: DriftFileChange[]): { added: number; modified: number; deleted: number } {
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const c of changes) {
    if (c.status === "??" || c.status.includes("A")) added++;
    else if (c.status.includes("D")) deleted++;
    else modified++;
  }
  return { added, modified, deleted };
}

function buildProposal(ticket: string, cap: DriftCapture, opts: { branch: string | null; archived: boolean }): DriftProposeInput {
  const s = changeStats(cap.changes);
  const names = cap.changes.map((c) => c.path);
  const head = names.slice(0, 10).join("、");
  return {
    ticket,
    title: `工程目录漂移:${cap.changes.length} 个文件变更(${head}${names.length > 10 ? " 等" : ""})`,
    patch: cap.patch,
    summary: `运行期检出漂移:新增 ${s.added} / 修改 ${s.modified} / 删除 ${s.deleted};清单:${head}${names.length > 10 ? ` 等 ${names.length} 项` : ""}`,
    risk: `${s.deleted > 0 ? `含删除 ${s.deleted} 个文件(高风险,须补丁/分支恢复);` : ""}工程目录运行期应零变更,变更来源未明${cap.truncated ? ";diff 摘要已截断,全文见补丁" : ""}`,
    rollback: opts.branch
      ? `隔离分支 ${opts.branch} 保留全部变更;工作区已还原 clean,git checkout ${opts.branch} 取回`
      : `补丁归档 ${ticket}${opts.archived ? "(archive 可取回)" : "(归档未落库,补丁随本票面交付)"};git apply 补丁即恢复,工作区已还原 clean`,
  };
}

// ---------- 巡检守卫 ----------

const EVENT_FILES_CAP = 500; // 域事件清单上限(超限截断标记,防事件行膨胀);摘要口径补丁的路径数与之同上限

export function createDriftGuard(engine: DriftEngine, opts: DriftGuardOptions): DriftGuard {
  const dir = resolve(opts.dir ?? engine.stateDir);
  const mode: DriftMode = opts.mode ?? "prompt";
  const preserve: DriftPreserve = opts.preserve ?? "patch";
  const maxDiffChars = opts.maxDiffChars ?? 4000;
  const intervalMs = opts.intervalMs ?? 60_000;
  const archive = opts.archive ?? fileArchive(opts.archiveDir ?? join(resolveRuntime(dir).runtime, "archive"));
  const subject = `project:${basename(dir)}`;
  let timer: NodeJS.Timeout | undefined;

  const emit = (phase: string, data: Record<string, unknown>): void => {
    engine.emit("asset.drift", subject, { phase, mode, ...data });
  };

  /** 取样 + 落档保底(导出/转 MR 共用一次取样;归档失败仅降级 archived=false,不清理)。 */
  const captureTicket = (): { ok: true; ticket: string; cap: DriftCapture; archived: boolean } | { ok: false; reason: string; redacted?: true } => {
    let cap: DriftCapture;
    try {
      cap = captureDrift(dir, maxDiffChars, engine.vault);
    } catch (e) {
      return { ok: false, reason: `取样失败:${String((e as Error)?.message ?? e).slice(0, 120)}` };
    }
    if (cap.changes.length === 0) return { ok: false, reason: "工程目录 clean,无漂移" };
    // issue#46:补丁里带明文凭据 = 拒绝给全文(归档一旦可导,等于把密钥二次扩散)。
    if (cap.leaks.length) return { ok: false, reason: `补丁含凭据面(${cap.leaks.slice(0, 3).join(", ")}),拒绝导出全文`, redacted: true };
    const ticket = `drift-${Date.now()}`;
    let archived = true;
    try {
      archiveVerified(archive, ticket, cap.patch);
    } catch {
      archived = false;
    }
    return { ok: true, ticket, cap, archived };
  };

  const guard: DriftGuard = {
    mode,
    dir,

    scan(): DriftScanResult {
      let cap: DriftCapture;
      try {
        cap = captureDrift(dir, maxDiffChars, engine.vault);
      } catch (e) {
        return {
          drift: false, mode, snapshot: null, action: "skipped", archived: false, restored: false, branch: null, proposal: null,
          notice: `巡检不可用(工程目录非 git 仓或 git 不可用):${String((e as Error)?.message ?? e).slice(0, 120)}`,
        };
      }
      if (cap.changes.length === 0) {
        return { drift: false, mode, snapshot: null, action: "clean", archived: false, restored: false, branch: null, proposal: null, notice: "工程目录 clean" };
      }

      const ts = Date.now();
      const ticket = `drift-${ts}`;
      const snapshot: DriftSnapshot = {
        ticket,
        ts: new Date(ts).toISOString(),
        files: cap.changes,
        diff: cap.summary,
        truncated: cap.truncated,
        redacted: cap.leaks.length > 0,
      };
      // ① 巡检:asset.drift 域事件(变更文件清单 + diff 摘要,摘要截断限长)
      emit("detected", {
        ticket,
        files: cap.changes.slice(0, EVENT_FILES_CAP),
        files_truncated: cap.changes.length > EVENT_FILES_CAP,
        diff: cap.summary,
        truncated: cap.truncated,
        // issue#46:命中凭据面时 diff 已是抑制说明(原文不进事件表/SSE)
        ...(cap.leaks.length ? { redacted: true, leaks: cap.leaks } : {}),
      });

      if (mode === "local") {
        return { drift: true, mode, snapshot, action: "kept", archived: false, restored: false, branch: null, proposal: null, notice: "本地开发态:只提示,不归档不还原不提议" };
      }

      // ② 凭据面闸门(issue#46):命中 = 不归档、不清理、不提案。
      //    归档/提案都要交补丁全文,而改写过的补丁 git apply 不回来——宁可让改动原样留在工作树里
      //    (面板看得见、人可判断),也不让明文密钥换个地方住,或把唯一的改动副本抹掉。
      if (cap.leaks.length) {
        const notice = `补丁含凭据面(${cap.leaks.slice(0, 3).join(", ")}),fail-closed 保留原状:不归档、不还原、不提案`;
        emit("kept", { ticket, notice, archived: false, restored: false, redacted: true });
        return { drift: true, mode, snapshot, action: "kept", archived: false, restored: false, branch: null, proposal: null, notice };
      }

      // ③ 保底(patch 归档校验 或 切隔离分支);失败一律 fail-closed 不清理
      let branch: string | null = null;
      let archived = false;
      try {
        if (preserve === "branch") {
          branch = cutIsolationBranch(dir, String(ts));
        } else {
          archiveVerified(archive, ticket, cap.patch);
          archived = true;
        }
      } catch (e) {
        const notice = `归档失败,fail-closed 保留原状:${String((e as Error)?.message ?? e).slice(0, 120)}`;
        emit("kept", { ticket, notice, archived: false, restored: false });
        return { drift: true, mode, snapshot, action: "kept", archived: false, restored: false, branch: null, proposal: null, notice };
      }

      // ④ 清理:issue#38 起只有 auto(显式开启的无人值守托管)才动工作树。
      //    prompt 是缺省模式,工作树里可能是开发者刚写到一半的插件/配置,硬 reset 等于删劳动成果——
      //    因此 prompt 只归档保底,改动原样留着,由人决定「转 MR」还是「确认清理(discard)」。
      const cleaned = mode === "auto" && preserve !== "branch";
      if (cleaned) {
        try {
          restoreClean(dir, cap.changes);
        } catch (e) {
          const notice = `还原 clean 失败,保留原状(补丁已归档 ${ticket}):${String((e as Error)?.message ?? e).slice(0, 120)}`;
          emit("kept", { ticket, notice, archived, restored: false });
          return { drift: true, mode, snapshot, action: "kept", archived, restored: false, branch: null, proposal: null, notice };
        }
      }

      // ⑤ 转 MR:prompt 只出提案(不动工作树);auto 已清理,不再打扰人。onPropose 由装配方注入,
      //    它才知道「漂移处到底是资产树还是某个托管仓」——所以第二参把 dir 交回去,由装配方裁决。
      const proposal: DriftProposeResult | null = mode === "prompt" ? opts.onPropose(buildProposal(ticket, cap, { branch, archived }), { dir }) : null;
      const notice = proposal
        ? proposal.ok
          ? `已转 MR(分支 ${proposal.branch});补丁归档 ${ticket} 保留为回滚依据`
          : `转 MR 未通过:${proposal.reason};补丁/分支保留,待确认丢弃(discard ${ticket})`
        : "已清理,分支/补丁保留";
      emit(proposal ? "prompted" : "cleaned", { ticket, notice, archived, restored: cleaned, branch, proposal });
      return {
        drift: true, mode, snapshot,
        action: proposal ? "prompted" : "cleaned",
        archived, restored: cleaned, branch, proposal, notice,
      };
    },

    exportPatch(): DriftPatchResult {
      const r = captureTicket();
      return r.ok ? { ok: true, ticket: r.ticket, patch: r.cap.patch, archived: r.archived } : r;
    },

    propose(): DriftProposeResult {
      const r = captureTicket();
      if (!r.ok) return { ok: false, reason: r.reason };
      return opts.onPropose(buildProposal(r.ticket, r.cap, { branch: null, archived: r.archived }), { dir });
    },

    discard(ticket: string): boolean {
      const dropped = archive.drop(ticket);
      let branchDropped = false;
      const ts = ticket.replace(/^drift-/, "");
      if (/^\d+$/.test(ts)) {
        try {
          git(dir, ["branch", "-D", `cospi/drift/${ts}`]);
          branchDropped = true;
        } catch {
          /* 无隔离分支(patch 路线) */
        }
      }
      return dropped || branchDropped;
    },

    archiveList: () => archive.list(),

    archiveGet(ticket: string): string {
      const back = archive.get(ticket);
      if (back === undefined) throw new ArchiveError(`归档缺失:${ticket}`);
      const parsed = readArchive(back); // 自校验:坏档抛 ArchiveError
      return parsed.diff;
    },

    start(): void {
      if (timer || intervalMs <= 0) return;
      timer = setInterval(() => {
        try {
          guard.scan();
        } catch {
          /* 巡检异常不外溢 */
        }
      }, intervalMs);
      timer.unref?.();
    },

    stop(): void {
      clearInterval(timer);
      timer = undefined;
    },
  };
  return guard;
}

// ---------- 被忽略文件面板(枚举/分类/敏感红线/安全可删) ----------

export type IgnoredCategory = "logs" | "cache" | "artifacts" | "worktrees-tmp" | "mirrors" | "db-sessions" | "other";

export const IGNORED_CATEGORIES: readonly IgnoredCategory[] = ["logs", "cache", "artifacts", "worktrees-tmp", "mirrors", "db-sessions", "other"];

export interface IgnoredFile {
  /** 逻辑路径("/" 分隔):home 相对;runtime 在 home 外时带 "runtime/" 逻辑前缀。 */
  path: string;
  size: number;
  /** mtime(ISO 8601)。 */
  mtime: string;
  category: IgnoredCategory;
  /** 敏感红线(daemon.secret/*.secret/principals.json/oauth.json/私钥/库原始文件):预览/下载一律拒。 */
  sensitive: boolean;
  /** 清理安全可删项(仅 cache/、已终态 tmp/、过期日志、孤立无主)。 */
  deletable: boolean;
  /** 不可删原因(deletable=false 时)。 */
  reason?: string;
}

export interface IgnoredCategoryTotal {
  category: IgnoredCategory;
  count: number;
  bytes: number;
}

export interface IgnoredListing {
  files: IgnoredFile[];
  /** 分类磁盘总占用。 */
  categories: IgnoredCategoryTotal[];
  totalBytes: number;
  /** 枚举触顶截断。 */
  truncated: boolean;
}

export interface IgnoredOptions {
  /** 票阶段查询(tmp/worktrees 终态判定);缺省=不认任何终态,只放行孤立无主。 */
  ticketStage?: (ticketId: string) => string | undefined;
  /** 日志过期天数(过期日志=安全可删),缺省 7。 */
  logTtlDays?: number;
  /** 枚举条数上限,缺省 5000(超出即截断标记)。 */
  maxFiles?: number;
}

/** 终态阶段(engine Stage 封闭词表内):tmp 分区终态即删。 */
const TERMINAL_STAGES = ["ended", "failed"];

/** 分类:日志/缓存/制品/工单分区 worktrees-tmp/托管仓库镜像/数据库与会话/其他。 */
export function classifyIgnored(rel: string): IgnoredCategory {
  const p = `/${rel.replace(/\\/g, "/")}`;
  if (/^\/(runtime\/)?logs?\//.test(p)) return "logs";
  if (/^\/(runtime\/)?cache\//.test(p)) return "cache";
  if (/^\/assets\//.test(p)) return "artifacts";
  if (/^\/(runtime\/)?(worktrees|tmp)\//.test(p)) return "worktrees-tmp";
  if (/^\/(runtime\/)?repos\//.test(p)) return "mirrors";
  if (/^\/(runtime\/)?sessions\//.test(p) || /^\/workers\//.test(p)) return "db-sessions";
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (name === "cospi.db" || name.startsWith("cospi.db-") || /\.(db|sqlite|sqlite3)$/.test(name) || /\.(db|sqlite|sqlite3)-(wal|shm|journal)$/.test(name)) return "db-sessions";
  return "other";
}

/** 清理安全口径:仅 cache/、已终态 tmp/、过期日志、孤立无主可删;敏感红线恒拒(判定=secrets.ts isSensitivePath)。 */
function deletableOf(rel: string, mtimeMs: number, opts: IgnoredOptions): { deletable: boolean; reason?: string } {
  if (isSensitivePath(rel)) return { deletable: false, reason: "敏感红线文件,清理拒绝" };
  const cat = classifyIgnored(rel);
  if (cat === "cache") return { deletable: true };
  if (cat === "logs") {
    const ttl = (opts.logTtlDays ?? 7) * 86_400_000;
    return Date.now() - mtimeMs > ttl ? { deletable: true } : { deletable: false, reason: `日志未过期(${opts.logTtlDays ?? 7} 天内)` };
  }
  if (cat === "worktrees-tmp") {
    const p = rel.replace(/\\/g, "/");
    const tm = p.match(/^(?:runtime\/)?tmp\/([^/]+)\//);
    const wm = p.match(/^(?:runtime\/)?worktrees\/([^/]+)\//);
    const owner = tm?.[1] ?? wm?.[1];
    if (!owner) return { deletable: true }; // 散在分区根下、无票目录的孤立无主件
    const stage = opts.ticketStage?.(owner);
    if (stage === undefined) return { deletable: true }; // 孤立无主:票已不存在
    if (tm && TERMINAL_STAGES.includes(stage)) return { deletable: true }; // 已终态 tmp/
    return { deletable: false, reason: tm ? `工单 ${owner} 未终态(${stage}),分区保留` : `工单 ${owner} 分区未回收,由终态收口清理` };
  }
  return { deletable: false, reason: "仅 cache/、已终态 tmp/、过期日志、孤立无主可删" };
}

/** git 忽略清单(!! 条目,目录折叠);非 git 仓返回 null(调用方降级全树枚举)。 */
function gitIgnoredEntries(home: string): string[] | null {
  try {
    const raw = git(home, ["status", "--ignored", "--porcelain", "-z"]);
    const out: string[] = [];
    for (const e of raw.split("\0")) {
      if (e.startsWith("!! ")) out.push(e.slice(3).replace(/\/$/, ""));
    }
    return out;
  } catch {
    return null;
  }
}

/** 收集目录树下的文件(lstat,不追符号链接;.git 不入);budget 耗尽即截断。 */
function collectUnder(abs: string, push: (p: string, st: Stats) => void, budget: { left: number; overflow: () => void }): void {
  if (budget.left <= 0) {
    budget.overflow();
    return;
  }
  let st: Stats;
  try {
    st = lstatSync(abs);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || st.isFile()) {
    budget.left--;
    push(abs, st);
    return;
  }
  if (!st.isDirectory() || abs.endsWith(`${sep}.git`)) return;
  for (const e of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name === ".git") continue;
    collectUnder(join(abs, e.name), push, budget);
    if (budget.left <= 0) return;
  }
}

/** 逻辑路径:home 相对;runtime 在 home 外时带 "runtime/" 前缀(DURABILITY 口径)。 */
function logicalPath(abs: string, rt: RuntimeContext): string {
  const relOf = (base: string): string | null => {
    const r = relative(base, abs);
    return r && !r.startsWith("..") && !isAbsolute(r) ? r.split(sep).join("/") : null;
  };
  return relOf(rt.home) ?? `runtime/${relOf(rt.runtime) ?? abs.split(sep).join("/")}`;
}


/** 逻辑路径 → 绝对路径:home 相对优先;"runtime/" 前缀落运行树(外置 runtime 场景),两树不错位。 */
export function resolveIgnoredPath(rt: Pick<RuntimeContext, "home" | "runtime">, logical: string): string {
  if (!logical.startsWith("runtime/")) return join(rt.home, logical);
  const atHome = join(rt.home, logical);
  return existsSync(atHome) ? atHome : join(rt.runtime, logical.slice("runtime/".length));
}
/** 枚举被忽略文件:git status --ignored + RuntimeContext 运行树(外置 runtime git 看不见,补走这里)。
 *  issue#88 两面边界:列被忽略文件是本面本职(node_modules 等正该列在这);漂移巡检面(captureDrift)
 *  另有严格吃 .gitignore 的清单口径,两面不共用输出/判定。 */
export function enumerateIgnored(rt: RuntimeContext, opts: IgnoredOptions = {}): IgnoredListing {
  const maxFiles = opts.maxFiles ?? 5000;
  const seen = new Set<string>();
  const items: { abs: string; st: Stats }[] = [];
  let overflow = false;
  const budget = { left: maxFiles, overflow: () => (overflow = true) };
  const push = (abs: string, st: Stats): void => {
    if (seen.has(abs)) return;
    seen.add(abs);
    items.push({ abs, st });
  };

  const ign = gitIgnoredEntries(rt.home);
  if (ign) {
    for (const rel of ign) collectUnder(join(rt.home, ...rel.split("/")), push, budget);
  } else {
    // 非 git 仓:整树即忽略面(.git 除外),运行树另行合并
    collectUnder(rt.home, push, budget);
  }
  if (existsSync(rt.runtime)) collectUnder(rt.runtime, push, budget);

  const files: IgnoredFile[] = items.map(({ abs, st }) => {
    const path = logicalPath(abs, rt);
    const d = deletableOf(path, st.mtimeMs, opts);
    return {
      path,
      size: st.size,
      mtime: new Date(st.mtimeMs).toISOString(),
      category: classifyIgnored(path),
      sensitive: isSensitivePath(path),
      deletable: d.deletable,
      ...(d.reason ? { reason: d.reason } : {}),
    };
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const totals = new Map<IgnoredCategory, IgnoredCategoryTotal>();
  for (const c of IGNORED_CATEGORIES) totals.set(c, { category: c, count: 0, bytes: 0 });
  let totalBytes = 0;
  for (const f of files) {
    const t = totals.get(f.category)!;
    t.count++;
    t.bytes += f.size;
    totalBytes += f.size;
  }
  return { files, categories: [...totals.values()], totalBytes, truncated: overflow };
}
