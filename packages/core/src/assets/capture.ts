import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AssetStore, SweepPolicy } from "../assets.ts";
import type { Db } from "../db.ts";
import { auditArtifactLinks, listArtifactLinks, putArtifactLink, purgeArtifactLinks } from "../artifactlink.ts";
import type { ArtifactLink } from "../artifactlink.ts";

/**
 * 产物采集 + 关联面(issue#200 线 A)。
 *
 * 采集 = 工作区改动 → AssetStore(内容)+ `report_artifact`(关联);两半都在才叫闭环。
 * 读取只有一条路 = `auditArtifactLinks`(已存在,本模块不重写第二套鉴权/脱敏)。
 *
 * 硬边界:
 * - 相对路径一律相对 `cwd` 解析 ⇒ 主仓绝对路径不进产物引用;
 * - 单文件/整轮上限在本模块执法(平台级 `maxArtifactBytes` 管固化函数代码体积,管不到产物);
 * - 引用 = `asset:<key>` + 完整 64 位摘要(40 位裸写落 `gitsha1:` ⇒ 语义不明 ⇒ 拒)。
 */

export interface CaptureLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export const DEFAULT_CAPTURE_LIMITS: CaptureLimits = {
  maxFiles: 32,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
};

/** 一条产物引用:内容不在引用里(引用 = key + 摘要)。 */
export interface ArtifactRef {
  /** AssetStore 逻辑 key(`<prefix>/<rel>`,分隔符恒为 `/`)。 */
  ref: string;
  /** `sha256:<64hex>`;采集失败 = 空串(坏引用 ⇒ 调用方必须点名,不许静默丢)。 */
  digest: string;
  size: number;
  /** 跳过原因 ⇒ 坏引用要能指回工作区 + 标坏。 */
  skipped?: "out-of-root" | "symlink" | "over-file-cap" | "over-round-cap";
}

export interface CaptureOptions {
  /** 采集根(worktree 或工作区目录);一切相对路径以它为底。 */
  cwd: string;
  /** AssetStore 前缀(例:`workers/<ticketId>/session/<key>`)。 */
  prefix: string;
  /** 归属票(写进 AssetStore 元数据 ⇒ 逐票过期/审计能反查)。 */
  ticketId: string;
  /** 显式给定 ⇒ 只采这些;未给 ⇒ 采集根是 git 仓就取改动集,否则枚举一层。 */
  files?: string[];
  limits?: Partial<CaptureLimits>;
}

/** 采集根下面包屑:真值 = AssetStore 的 kind(不是权限位)。 */
export type AssetReadState = "live" | "archived" | "deleted";

/** 采集根内的改动文件清单。git 仓 ⇒ `git status --porcelain`(取仓内相对路径);否则枚举顶层一层。 */
export function listChangedFiles(cwd: string, limit = DEFAULT_CAPTURE_LIMITS.maxFiles): string[] {
  const out = new Set<string>();
  if (existsSync(join(cwd, ".git"))) {
    try {
      // --untracked-files=all ⇒ 新建目录逐文件展开(默认形制会把整个新目录折叠成一条目录引用 ⇒ 目录外=不进引用面)。
    const raw = execSync("git status --porcelain --untracked-files=all", { cwd, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
      for (const line of raw.split("\n")) {
        const rel = line.slice(3).trim().split(" -> ").pop();
        if (rel && rel !== ".") out.add(rel);
        if (out.size >= limit) break;
      }
      return [...out];
    } catch {
      return []; // 不是仓 / git 不可用 ⇒ 空清单(采集跳过,不猜)
    }
  }
  try {
    for (const name of readdirSync(cwd)) {
      if (name === ".git" || name === "node_modules") continue;
      if (statSync(join(cwd, name)).isFile()) out.add(name);
      if (out.size >= limit) break;
    }
  } catch {
    return [];
  }
  return [...out];
}

/** `kind:<identity>[@sha256:<digest>]` 的 digest 面引用(与 provider 面 `@main` 形同形 ⇒ 命名空间明确)。 */
export function assetRef(ref: ArtifactRef): string {
  return ref.digest ? `asset:${ref.ref}@${ref.digest}` : `asset:${ref.ref}`;
}

/** 采集:改动文件 → AssetStore,回引用清单(不含内容 ⇒ 读取仍走 auditArtifactLinks 一条路)。 */
export function listWorkProducts(store: AssetStore, opts: CaptureOptions): ArtifactRef[] {
  const limits: CaptureLimits = { ...DEFAULT_CAPTURE_LIMITS, ...(opts.limits ?? {}) };
  const cwd = join("/", ...opts.cwd.split("/"));
  const rels = opts.files && opts.files.length > 0 ? opts.files : listChangedFiles(opts.cwd, limits.maxFiles);
  const out: ArtifactRef[] = [];
  let total = 0;
  for (const rel of rels) {
    const abs = join(cwd, ...rel.split("/"));
    if (!abs.startsWith(cwd + "/") && abs !== cwd) {
      out.push({ ref: rel, digest: "", size: 0, skipped: "out-of-root" });
      continue;
    }
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue; // 文件不在 ⇒ 不进引用面(无内容可引)
    }
    // 符号链 ⇒ 跳过(lstat 只看链本身;跟链会把采集根外的文件搬进资产面)
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (st.size > limits.maxFileBytes) {
      out.push({ ref: rel, digest: "", size: st.size, skipped: "over-file-cap" });
      continue;
    }
    if (total + st.size > limits.maxTotalBytes) {
      out.push({ ref: rel, digest: "", size: st.size, skipped: "over-round-cap" });
      break;
    }
    const data = readFileSync(abs);
    total += data.length;
    const key = `${opts.prefix}/${rel}`;
    if (key.split("/").some((s) => s === "." || s === ".." || s.startsWith("."))) continue;
    store.put(key, data, { contentType: "application/octet-stream", ticket: opts.ticketId, expiresTs: null });
    out.push({ ref: key, digest: `sha256:${createHash("sha256").update(data).digest("hex")}`, size: data.length });
  }
  return out;
}

/** 读取面的"有没有":活跃/归档都算"在"(归档只改层级 ⇒ 仍可 get)。 */
export function fileExists(store: AssetStore, ref: string): boolean {
  return store.get(ref) !== null;
}

/** 摘要核对:接受 `<kind>:<hex>` 或裸 hex(40 位不进引用面 ⇒ 只认 64 位)。 */
export function fileHashMatches(store: AssetStore, ref: string, sha256: string): boolean {
  const hit = store.get(ref);
  if (!hit) return false;
  const hex = sha256.startsWith("sha256:") ? sha256.slice(7) : sha256;
  return hex.length === 64 && createHash("sha256").update(hit.data).digest("hex") === hex.toLowerCase();
}

export interface RecordOptions {
  ticketId: string;
  /** 派遣面;缺省 = 票级(空派遣 ⇒ 只给审计/历史读,不进执行上下文)。 */
  assignmentId?: string;
  /** 一产物 N deliver 目标 = N 行(主键含 target);缺省 = 一条不指向具体目标的行。 */
  targets?: string[];
  products: ArtifactRef[];
  ts: string;
  /** 私密 scope(`scope:<id>`);缺省 = 不公开(不是"默认全开")。 */
  scope?: string | null;
}

/** 把采集到的产物写进关联面。同主键(派遣 + 引用 + 目标)重入 = dedup ⇒ 重放不重铸。 */
export function recordWorkProducts(db: Db, opts: RecordOptions): { inserted: number; deduped: number } {
  const targets = opts.targets && opts.targets.length > 0 ? opts.targets : [""];
  let inserted = 0;
  let deduped = 0;
  for (const p of opts.products) {
    if (p.skipped) continue;
    for (const target of targets) {
      const r = putArtifactLink(db, {
        ticketId: opts.ticketId,
        assignmentId: opts.assignmentId ?? "",
        artifactRef: p.ref,
        target: target,
        kind: "file",
        sha256: p.digest.slice("sha256:".length),
        scope: opts.scope ?? null,
        ts: opts.ts,
      });
      if (r.inserted) inserted += 1;
      else if (r.deduped) deduped += 1;
    }
  }
  return { inserted, deduped };
}

/** 关联行读取(唯一入口 ⇒ 不在别处重写鉴权):缺引用/缺摘要/取不到 ⇒ issues 点名。 */
export function readWorkProducts(
  store: AssetStore,
  db: Db,
  opts: { ticketId: string; strict?: boolean; authorize?: (link: ArtifactLink) => boolean },
) {
  // 授权判定只在 auditArtifactLinks 一处(前置 filter ⇒ 撤销授权会从 readable 里滑出去)。
  return auditArtifactLinks(store, listArtifactLinks(db, { ticketId: opts.ticketId }), {
    strict: opts.strict ?? true,
    authorize: opts.authorize,
  });
}

/** 关联行与内容同生命周期:先逐出关联行,再扫内容(只 sweep 不 purge ⇒ 过期后引用悬挂)。 */
export function sweepAndPurge(
  store: AssetStore & { sweep(policy?: SweepPolicy, now?: number): { archived: number; deleted: number } },
  db: Db,
  opts: { ticketIds?: string[]; beforeTs?: string } = {},
): { purged: number; archived: number; deleted: number } {
  const purged = purgeArtifactLinks(db, { ticketIds: opts.ticketIds, beforeTs: opts.beforeTs });
  const r = store.sweep();
  return { purged, archived: r.archived, deleted: r.deleted };
}

export interface CollectOptions {
  /** 采集根 = 执行体工作目录(worktree 或 worker 工作区)。 */
  cwd: string;
  /** 引用面前缀(例:`workers/<ticketId>/session/<assignmentId>`);与 rel 组成 AssetStore key。 */
  prefix: string;
  ticketId: string;
  /** 派遣面;空派遣 ⇒ 只给审计/历史读,不进执行上下文。 */
  assignmentId?: string;
  /** deliver 目标(引用面主键含 target);缺省 = [""] ⇒ effects.once_key / deliver 主键语义不动。 */
  targets?: string[];
  /** 私密 scope(`scope:<id>`);缺省 null = 不公开(默认 deny 才有依据)。 */
  scope?: string | null;
}

/**
 * 执行侧采集收口(issue#202 线 B):工作区改动 ⇒ AssetStore(内容)+ `report_artifact`(关联)一步做完——
 * 外部 worker 三处收口(done / turn 错误 / 异常 catch)都走这一条闸,派单收口不再把产物丢在磁盘外 ⇒ 采集面=引用面。
 * `session/` 与 `.agentdir/` 是执行残留不是产物 ⇒ 整目录排除(会话转写与注入配置不进引用面)。
 * 坏引用(出根/符号链/超限)仍带原因回 ⇒ 调用方点名,悬挂≠通过;读取仍走 auditArtifactLinks 一条路(不再写第二套鉴权)。
 */
export function captureWorkProducts(store: AssetStore, db: Db, opts: CollectOptions): { taken: ArtifactRef[]; inserted: number; deduped: number } {
  const rels = listChangedFiles(opts.cwd).filter((rel) => !rel.startsWith("session/") && !rel.startsWith(".agentdir/"));
  const taken = listWorkProducts(store, { cwd: opts.cwd, prefix: opts.prefix, ticketId: opts.ticketId, files: rels });
  const r = recordWorkProducts(db, { ticketId: opts.ticketId, assignmentId: opts.assignmentId, targets: opts.targets, products: taken, ts: new Date().toISOString(), scope: opts.scope ?? null });
  return { taken, inserted: r.inserted, deduped: r.deduped };
}
