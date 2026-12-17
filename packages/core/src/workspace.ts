// issue#12 个人工作区:按 person 分的可沉淀数据面。
// 存储分层:memory 类(per-user 偏好/记忆)→ vfs_node 表 + FTS5(借 agent-vfs 表结构,同一 SQLite);
// knowledge 类(workspace knowledge)→ 真文件 workspaces/<person>/ + git(commit = 版本),并入 wiki 索引(source='workspace')。
// 归属:person_id 必须有(来自 principal→person 映射);无 person_id 的调用 fail-closed 拒写。
// 写入:直接写(个人空间)+ cospi curate → pending → review 批准 → 落地;拒绝不落地;_shared/ 写入必须走 curate 审批。
// 检索:vfs_node FTS5 + wiki FTS5 两源并查、标 source;可见范围(自己的 workspace + _shared + 共享条目 + 自己的 memory 树)在仓储层收口。
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "./db.ts";
import { vfsNode, workspacePending } from "./schema.ts";
import { assertLogicalPath, writeCas, type PathGuard } from "./paths.ts";
import type { WikiIndex } from "./wiki.ts";

export type VfsKind = "memory" | "preference" | "note";
export type CurateKind = "memory" | "knowledge";

export interface VfsNodeRow {
  person_id: string;
  path: string;
  kind: string;
  content: string;
  summary: string | null;
  tags: string | null;
  rev: number;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceHit {
  source: "memory" | string;
  path: string;
  person: string;
  snippet: string;
}

export interface PendingRow {
  id: string;
  person_id: string;
  path: string;
  kind: string;
  content: string;
  summary: string | null;
  tags: string | null;
  status: string;
  created_ts: string;
  decided_ts: string | null;
  decided_by: string | null;
}

const SHARED = "_shared";
const now = (): string => new Date().toISOString();
const hashOf = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

/** person_id fail-closed:空/未映射一律拒写(归属先于一切写入)。 */
function assertPerson(person: string | undefined | null): string {
  if (!person || !person.trim()) throw new Error("workspace: 缺 person_id,拒写(fail-closed)");
  return person.trim();
}

/** 逻辑路径归一:memory 类路径统一以 / 开头。 */
function logicalMemoryPath(path: string): string {
  return "/" + assertLogicalPath(path.replace(/^\/+/, ""));
}

export class WorkspaceStore {
  private readonly db: Db;
  private readonly wiki: WikiIndex | undefined;
  private readonly guard: PathGuard;
  private readonly commitAssets: ((msg: string, paths: string[]) => void) | undefined;

  constructor(db: Db, opts: { wiki?: WikiIndex; guard: PathGuard; commitAssets?: (msg: string, paths: string[]) => void }) {
    this.db = db;
    this.wiki = opts.wiki;
    this.guard = opts.guard;
    this.commitAssets = opts.commitAssets;
    WorkspaceStore.initSchema(db);
  }

  /** FTS5 虚拟表(⚠ 不可移植点):vfs_node 检索面;行同步在写路径手工维护。 */
  static initSchema(db: Db): void {
    db.$client.exec("CREATE VIRTUAL TABLE IF NOT EXISTS vfs_node_fts USING fts5(path, content, summary, tags, person_id UNINDEXED);"); // ⚠ 不可移植点(FTS5)
  }

  // ---------- memory 类:同一 SQLite 的 vfs_node + FTS5 ----------

  putMemory(person: string | undefined | null, path: string, content: string, opts: { kind?: VfsKind; summary?: string; tags?: string } = {}): VfsNodeRow {
    const p = assertPerson(person);
    if (p === SHARED) throw new Error("workspace: _shared/ 写入需审批(走 curate → review)");
    return this.writeMemoryRow(p, path, content, opts);
  }

  private writeMemoryRow(p: string, path: string, content: string, opts: { kind?: VfsKind; summary?: string; tags?: string }): VfsNodeRow {
    const logical = logicalMemoryPath(path);
    const t = now();
    const existing = this.getMemory(p, logical);
    const row = {
      person_id: p,
      path: logical,
      kind: opts.kind ?? "memory",
      content,
      summary: opts.summary ?? null,
      tags: opts.tags ?? null,
      rev: (existing?.rev ?? 0) + 1,
      content_hash: hashOf(content),
      created_at: existing?.created_at ?? t,
      updated_at: t,
    };
    if (existing) {
      this.db.update(vfsNode).set(row).where(and(eq(vfsNode.person_id, p), eq(vfsNode.path, logical))).run();
    } else {
      this.db.insert(vfsNode).values(row).run();
    }
    this.db.$client.prepare("DELETE FROM vfs_node_fts WHERE person_id=? AND path=?").run(p, logical); // ⚠ 不可移植点(FTS5)
    this.db.$client.prepare("INSERT INTO vfs_node_fts(path,content,summary,tags,person_id) VALUES(?,?,?,?,?)").run(logical, content, row.summary, row.tags, p); // ⚠ 不可移植点(FTS5)
    return row;
  }

  getMemory(person: string, path: string): VfsNodeRow | undefined {
    return this.db.select().from(vfsNode).where(and(eq(vfsNode.person_id, assertPerson(person)), eq(vfsNode.path, logicalMemoryPath(path)))).get();
  }

  // ---------- knowledge 类:真文件 + git,入 wiki 索引 ----------

  /** 写 knowledge 文件到本人工作区(逻辑相对路径);_shared/ 目标必须走 curate 审批。 */
  putKnowledge(person: string | undefined | null, relPath: string, content: string, opts: { summary?: string; acl?: "public" | string[] } = {}): string {
    const p = assertPerson(person);
    const logical = assertLogicalPath(relPath);
    if (logical.split("/")[0] === SHARED) throw new Error("workspace: _shared/ 写入需审批(走 curate → review)");
    return this.writeKnowledgeFile(p, logical, content, opts);
  }

  private writeKnowledgeFile(person: string, relPath: string, content: string, opts: { acl?: "public" | string[] }): string {
    // 路径首段即目标:_shared/<rel> 落共享目录(人前缀让位),其余落本人工作区。
    const shared = relPath.split("/")[0] === SHARED;
    const targetRel = shared ? relPath : `${person}/${relPath}`;
    const abs = this.guard.assetPath(`workspaces/${targetRel}`);
    mkdirSync(dirname(abs), { recursive: true }); // writeCas 的锁目录需要父目录在场
    // issue#26(c):CAS 写(落地窗口防并发改)+ 只提交本次批准的精确路径(绝不 git add -A;HEAD 移动由提交侧拒绝)。
    const expected = existsSync(abs) ? hashOf(readFileSync(abs)) : null;
    writeCas(abs, content, expected);
    this.commitAssets?.(`workspace(${shared ? SHARED : person}): ${relPath}`, [`workspaces/${targetRel}`]);
    this.wiki?.upsertPage({
      repo: "workspaces",
      path: targetRel,
      title: relPath.split("/").pop() ?? relPath,
      body: content,
      source: "workspace",
      acl: opts.acl ?? (shared ? "public" : [person]),
    });
    return abs;
  }

  // ---------- curate 全链:写入 → pending → review 批准 → 落地;拒绝不落地 ----------

  /** 提审:_shared 目标的唯一写入通道;个人空间亦可走审批。返回 pending id。 */
  curate(person: string | undefined | null, input: { kind: CurateKind; path: string; content: string; summary?: string; tags?: string }): string {
    const p = assertPerson(person);
    const id = `wsp_${randomUUID().slice(0, 8)}`;
    this.db.insert(workspacePending).values({
      id,
      person_id: p,
      path: input.kind === "memory" ? logicalMemoryPath(input.path) : assertLogicalPath(input.path),
      kind: input.kind,
      content: input.content,
      summary: input.summary ?? null,
      tags: input.tags ?? null,
      status: "pending",
      created_ts: now(),
    }).run();
    return id;
  }

  /**
   * 审批落地状态机(issue#26):pending → approved → applying → applied|failed。approve=落地
   * (memory 入库 / knowledge 落文件+commit);reject=只记状态,不落地、不可复审。
   * 落地失败可重试(applying/failed 再 approve 即续跑),绝不出现「approved 但没落地」。
   */
  review(pendingId: string, decision: "approve" | "reject", by: string): boolean {
    const row = this.db.select().from(workspacePending).where(eq(workspacePending.id, pendingId)).get();
    if (!row) return false;
    if (row.status === "rejected") return false; // 已拒不可复审
    // 幂等仅同向(issue#91):已落地再 approve=成功(重放安全);反向 reject=冲突(409,决定已生效不许推翻)。
    if (row.status === "applied") return decision === "approve";
    if (row.status === "pending") {
      this.db.update(workspacePending).set({ status: decision === "approve" ? "approved" : "rejected", decided_ts: now(), decided_by: by }).where(eq(workspacePending.id, pendingId)).run();
      if (decision !== "approve") return true;
    } else if (decision !== "approve") {
      return false; // 已批待落地:不许改判 reject(决定已留痕)
    }
    // approved / applying / failed → 落地(可重试)
    this.db.update(workspacePending).set({ status: "applying", apply_error: null }).where(eq(workspacePending.id, pendingId)).run();
    try {
      if (row.kind === "memory") {
        this.writeMemoryRow(row.person_id, row.path, row.content, { summary: row.summary ?? undefined, tags: row.tags ?? undefined });
      } else {
        // 批准即授权:_shared 目标由此落地(acl=public),个人空间按本人 acl。
        this.writeKnowledgeFile(row.person_id, row.path, row.content, { acl: row.path.split("/")[0] === SHARED ? "public" : [row.person_id] });
      }
    } catch (e) {
      this.db.update(workspacePending).set({ status: "failed", apply_error: String((e as Error)?.message ?? e).slice(0, 400) }).where(eq(workspacePending.id, pendingId)).run();
      return false;
    }
    this.db.update(workspacePending).set({ status: "applied", apply_error: null }).where(eq(workspacePending.id, pendingId)).run();
    return true;
  }

  pending(): PendingRow[] {
    return this.db.select().from(workspacePending).where(eq(workspacePending.status, "pending")).orderBy(asc(workspacePending.created_ts)).all();
  }

  /** issue#26 落地卡壳面:approved/applying/failed(待续跑/待重试)——「approved 但没落地」在此可见、可重试。
   *  issue#91:applied=已落地、rejected=已拒,都不算卡壳,不出现在待办/卡壳队列。 */
  stuck(): PendingRow[] {
    return this.db.select().from(workspacePending).orderBy(asc(workspacePending.created_ts)).all()
      .filter((r) => r.status === "approved" || r.status === "applying" || r.status === "failed");
  }

  // ---------- 检索:vfs_node FTS + wiki FTS 两源并查,标 source;可见范围仓储层收口 ----------

  search(query: string, opts: { person: string; limit?: number }): WorkspaceHit[] {
    const p = assertPerson(opts.person);
    const limit = opts.limit ?? 20;
    const hits: WorkspaceHit[] = [];
    // ① memory 树:自己的 + _shared(共享条目)
    // FTS5 询词引号化:连字符等会被当查询语法(alpha-secret → alpha - secret),逐词成短语再 AND。
    const match = query.trim().toLowerCase().split(/\s+/).filter(Boolean).map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
    const rows = this.db.$client.prepare(
      "SELECT path, content, person_id, snippet(vfs_node_fts, 1, '[', ']', '…', 8) AS snip FROM vfs_node_fts WHERE vfs_node_fts MATCH ? AND person_id IN (?, ?) LIMIT ?",
    ).all(match, p, SHARED, limit) as unknown as { path: string; content: string; person_id: string; snip: string }[]; // ⚠ 不可移植点(FTS5 MATCH/snippet)
    for (const r of rows) hits.push({ source: "memory", path: r.path, person: r.person_id, snippet: r.snip || r.content.slice(0, 60) });
    // ② wiki 索引(含 workspace knowledge):person 可见性在 wiki.search 收口
    if (this.wiki && hits.length < limit) {
      for (const h of this.wiki.search(query, { person: p, limit: limit - hits.length })) {
        hits.push({ source: h.source, path: `${h.repo}/${h.path}`, person: h.repo === "workspaces" ? (h.path.split("/")[0] ?? SHARED) : SHARED, snippet: h.snippet });
      }
    }
    return hits.slice(0, limit);
  }

  // ---------- 生命周期:工作区可导出 ----------

  exportWorkspace(person: string): { files: { path: string; content: string }[]; memory: VfsNodeRow[] } {
    const p = assertPerson(person);
    const files: { path: string; content: string }[] = [];
    const walk = (dir: string, rel: string): void => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, e.name);
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(abs, r);
        else files.push({ path: r, content: readFileSync(abs, "utf8") });
      }
    };
    walk(this.guard.assetPath(`workspaces/${p}`), "");
    const memory = this.db.select().from(vfsNode).where(eq(vfsNode.person_id, p)).orderBy(asc(vfsNode.path)).all();
    return { files, memory };
  }
}
