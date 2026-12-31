// issue#76 Storage 缝接口族(DESIGN §13 四层职责分层的落点):VersionStore / DeployStore
// (+CursorStore 在 otlp.ts,同族)。不立新概念——版本/部署两个存储面 + 内容取用协议;会话状态单真源 = tool_history(DEC-28 / #317:SessionStore 整面退场,会话层防双写唯一归口 sessionHot);
// 实现可插拔(内存/本地目录/对象库/Git 对象库),Git 只是内容 provider 之一,不进运行时语义。
// 纯面:零 node:fs / node:child_process —— 本地目录与 Git 对象库实现在 localstores.ts。
import { createHash } from "node:crypto";
import type { Db } from "./db.ts";

export interface AssetEntry {
  path: string;
  /** 内容摘要(sha256;同 digest 恒同内容)。 */
  digest: string;
  size: number;
}

/** 资产版本 manifest(第一层):内容摘要 + 父版本 + 修改者/原因 + 条目清单 + 差异摘要。
 *  版本永远可核验(dirty 工作区也能出 manifest);HEAD sha 之类降级为来源元数据。 */
export interface AssetVersionManifest {
  digest: string;
  parent?: string;
  author: string;
  reason: string;
  entries: AssetEntry[];
  diff?: string;
  ts: string;
}

export function contentDigest(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 内容取用协议:fetch(digest) → verify(hash) → materialize(落位归部署层/本地面)。
 *  digest 命名空间由实现自定(内容寻址仓=sha256;Git 对象库=blob id)——同一 digest 恒同内容是硬要求。 */
export interface ContentProvider {
  fetch(digest: string): Uint8Array | null;
  verify(digest: string, content: Uint8Array | string): boolean;
}

/** sha256 命名空间的验 hash(内存/目录/对象库实现共用);Git 对象库自验(blob id 命名空间)。 */
export function verifyContent(digest: string, content: Uint8Array | string): boolean {
  return contentDigest(content) === digest;
}

/** manifest 内容身份(issue#76):摘要只认内容识别字段(parent/author/reason/entries/diff),ts 是元数据不入摘要——
 *  同内容恒同 digest(票面版本戳「touch 不改版」的前提);条目按 path 排序后确定性派生。 */
export function manifestDigest(m: Omit<AssetVersionManifest, "digest">): string {
  const entries = [...m.entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return contentDigest(JSON.stringify({ parent: m.parent ?? null, author: m.author, reason: m.reason, diff: m.diff ?? null, entries }));
}

/** issue#76 契约回填:自校验归档(captureWorktree/readArchive 形 {path,size,sha256})→ 版本条目清单——
 *  repofs 工单分支与 evolve 补丁的产出经此对接 manifest(基线版本 → 产出 → 评审合入)。 */
export function entriesFromArchive(files: { path: string; size: number; sha256: string }[]): AssetEntry[] {
  return files.map((f) => ({ path: f.path, digest: f.sha256, size: f.size }));
}

/** 版本对象存储:blob 内容寻址 + manifest 父链。 */
export interface VersionStore {
  putBlob(content: Uint8Array | string): string;
  getBlob(digest: string): Uint8Array | null;
  /** 条目清单确定性派生 digest(排序后计算;同内容恒同版本号)。 */
  putManifest(m: Omit<AssetVersionManifest, "digest">): string;
  getManifest(digest: string): AssetVersionManifest | null;
  /** 当前头部版本(部署层选择面)。 */
  latest(): string | null;
}

/** 内存实现(零磁盘、零 git 进程;DO/KV 形态同构可换)。 */
export class MemVersionStore implements VersionStore, ContentProvider {
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly manifests = new Map<string, AssetVersionManifest>();
  private head: string | null = null;

  verify(digest: string, content: Uint8Array | string): boolean {
    return verifyContent(digest, content);
  }

  /** ContentProvider 形:getBlob 即按摘要取。 */
  fetch(digest: string): Uint8Array | null {
    return this.blobs.get(digest) ?? null;
  }

  putBlob(content: Uint8Array | string): string {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const digest = contentDigest(bytes);
    this.blobs.set(digest, bytes);
    return digest;
  }

  getBlob(digest: string): Uint8Array | null {
    return this.blobs.get(digest) ?? null;
  }

  putManifest(m: Omit<AssetVersionManifest, "digest">): string {
    const entries = [...m.entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const digest = manifestDigest({ ...m, entries });
    this.manifests.set(digest, { ...m, entries, digest });
    this.head = digest;
    return digest;
  }

  getManifest(digest: string): AssetVersionManifest | null {
    return this.manifests.get(digest) ?? null;
  }

  latest(): string | null {
    return this.head;
  }
}

// ---- 部署层(第二层):激活记录 = 资产版本 × 组件版本 × 部署配置;状态机 validate → prepare → activate ----

export interface ActivationRecord {
  id: string;
  /** 资产版本(manifest digest)。 */
  assets: string;
  /** 组件版本面(@cospi/* 锁步版本)。 */
  components: Record<string, string>;
  /** 部署配置指纹(gw.json/managed.json 等配置面摘要)。 */
  config: string;
  status: "validated" | "prepared" | "activated" | "failed";
  /** 上一版激活(保留引用:回滚=它的 re-activate)。 */
  prev?: string;
  ts: string;
  error?: string;
}

export interface DeployStore {
  active(): ActivationRecord | null;
  get(id: string): ActivationRecord | null;
  put(rec: ActivationRecord): void;
  history(limit?: number): ActivationRecord[];
}

/** 本地缺省实现(SQLite 表 deploy_history;⚠ 裸 DDL,与 im_notify 同口径)。 */
export class SqliteDeployStore implements DeployStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
    db.$client.exec(
      `CREATE TABLE IF NOT EXISTS deploy_history(
        id TEXT PRIMARY KEY, assets TEXT NOT NULL, components TEXT NOT NULL, config TEXT NOT NULL,
        status TEXT NOT NULL, prev TEXT, ts TEXT NOT NULL, error TEXT
      )`,
    );
  }

  active(): ActivationRecord | null {
    // 按插入序取最新态(同毫秒时间戳不可排序;INSERT OR REPLACE=同 id 后写覆盖,序即状态序)。
    const row = this.db.$client
      .prepare("SELECT * FROM deploy_history WHERE status='activated' ORDER BY rowid DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    return row ? toActivation(row) : null;
  }

  get(id: string): ActivationRecord | null {
    const row = this.db.$client.prepare("SELECT * FROM deploy_history WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? toActivation(row) : null;
  }

  put(rec: ActivationRecord): void {
    this.db.$client
      .prepare("INSERT OR REPLACE INTO deploy_history(id, assets, components, config, status, prev, ts, error) VALUES (?,?,?,?,?,?,?,?)")
      .run(rec.id, rec.assets, JSON.stringify(rec.components), rec.config, rec.status, rec.prev ?? null, rec.ts, rec.error ?? null);
  }

  history(limit = 20): ActivationRecord[] {
    const rows = this.db.$client.prepare("SELECT * FROM deploy_history ORDER BY rowid DESC LIMIT ?").all(limit) as Record<string, unknown>[];
    return rows.map(toActivation);
  }
}

function toActivation(row: Record<string, unknown>): ActivationRecord {
  return {
    id: String(row.id),
    assets: String(row.assets),
    components: JSON.parse(String(row.components)) as Record<string, string>,
    config: String(row.config),
    status: String(row.status) as ActivationRecord["status"],
    ...(row.prev ? { prev: String(row.prev) } : {}),
    ts: String(row.ts),
    ...(row.error ? { error: String(row.error) } : {}),
  };
}

