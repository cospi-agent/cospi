import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "./db.ts";
import * as schema from "./schema.ts";

export interface WikiHit {
  repo: string;
  path: string;
  title: string;
  snippet: string;
  score: number;
  source: string;
}

export interface WikiPageRef {
  path: string;
  title: string;
  size: number;
  mtime: string;
  source: string;
}

export interface WikiPage {
  repo: string;
  path: string;
  title: string;
  content: string;
  mtime: string;
}

/** Files above this size are skipped (wiki pages are prose; a runaway file must not stall queries). */
const MAX_BYTES = 2 * 1024 * 1024;
/** Trigram tokenizer needs >=3 chars per token; shorter queries take the LIKE path. */
const TRIGRAM_MIN = 3;

function firstTitle(text: string, fallback: string): string {
  for (const line of text.split("\n", 20)) {
    const m = /^#\s+(.+)$/.exec(line);
    if (m) return m[1].trim();
  }
  return fallback;
}

function countOcc(hay: string, needle: string): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0 && n < 30) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * Search index over deepwiki output (.md files under <stateDir>/wiki/<repo>/).
 * FTS5 trigram tokenizer → 中文子串可查;1-2 字短词走 LIKE 退路(语料小,代价可忽略)。
 * 增量:每次查询前 stat 扫描,只有 mtime/size 变化的文件才重读重索引——无需 cron,插件写完即搜得到。
 */
export class WikiIndex {
  private readonly db: Db;
  private readonly dir: string;

  constructor(db: Db, wikiDir: string, opts: { readOnly?: boolean } = {}) {
    this.db = db;
    this.dir = wikiDir;
    if (!opts.readOnly) {
      db.$client.exec(`
        CREATE TABLE IF NOT EXISTS wiki_meta(repo TEXT, path TEXT, title TEXT, size INTEGER, mtime REAL, source TEXT NOT NULL DEFAULT 'deepwiki', PRIMARY KEY(repo,path));
        CREATE VIRTUAL TABLE IF NOT EXISTS wiki_doc USING fts5(repo UNINDEXED, path UNINDEXED, title, body, tokenize='trigram');
        -- M15 检索期隔离(§33.5):一份索引 + ACL 维度。无行=public(deepwiki 存量零变化)。
        CREATE TABLE IF NOT EXISTS wiki_acl (
          repo TEXT, path TEXT, acl TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'deepwiki',
          PRIMARY KEY (repo, path)
        );
      `); // ⚠ 不可移植点:FTS5 虚表 + 建表 DDL
      // M18 外部源(§45):meta.source 区分文件行(deepwiki,参与磁盘清扫)与外部行(不参与);
      // sync_cursor=各源增量游标,重启不丢。
      db.$client.exec("CREATE TABLE IF NOT EXISTS sync_cursor(source TEXT PRIMARY KEY, cursor TEXT NOT NULL, ts TEXT NOT NULL)"); // ⚠ 不可移植点:建表 DDL
    }
  }

  /** Bring the index in sync with the files on disk. Cheap when nothing changed. */
  sync(): void {
    const seen = new Set<string>();
    if (existsSync(this.dir)) {
      for (const repo of readdirSync(this.dir, { withFileTypes: true })) {
        if (!repo.isDirectory()) continue;
        const repoDir = join(this.dir, repo.name);
        for (const rel of this.listMd(repoDir)) {
          const file = join(repoDir, rel);
          let st;
          try {
            st = statSync(file);
          } catch {
            continue;
          }
          if (!st.isFile() || st.size > MAX_BYTES) continue;
          const key = `${repo.name}\u0000${rel}`;
          seen.add(key);
          const old = this.db
            .select({ mtime: schema.wikiMeta.mtime, size: schema.wikiMeta.size })
            .from(schema.wikiMeta)
            .where(and(eq(schema.wikiMeta.repo, repo.name), eq(schema.wikiMeta.path, rel)))
            .get();
          if (old && old.mtime === st.mtimeMs && old.size === st.size) continue;
          let body: string;
          try {
            body = readFileSync(file, "utf8");
          } catch {
            continue;
          }
          const title = firstTitle(body, rel.replace(/\.md$/, ""));
          this.db.$client.prepare("DELETE FROM wiki_doc WHERE repo=? AND path=?").run(repo.name, rel); // ⚠ 不可移植点:FTS5 行删除
          this.db.$client.prepare("INSERT INTO wiki_doc(repo,path,title,body) VALUES(?,?,?,?)").run(repo.name, rel, title, body); // ⚠ 不可移植点:FTS5 行插入
          // 原 INSERT OR REPLACE 语义照旧:source 不在列里,冲突替换行的 source 复位默认 'deepwiki'。
          this.db
            .insert(schema.wikiMeta)
            .values({ repo: repo.name, path: rel, title, size: st.size, mtime: st.mtimeMs })
            .onConflictDoUpdate({
              target: [schema.wikiMeta.repo, schema.wikiMeta.path],
              set: { title, size: st.size, mtime: st.mtimeMs, source: "deepwiki" },
            })
            .run();
        }
      }
    }
    const stale = this.db
      .select({ repo: schema.wikiMeta.repo, path: schema.wikiMeta.path })
      .from(schema.wikiMeta)
      .where(eq(schema.wikiMeta.source, "deepwiki"))
      .all();
    for (const r of stale) {
      if (!seen.has(`${r.repo}\u0000${r.path}`)) {
        this.db.$client.prepare("DELETE FROM wiki_doc WHERE repo=? AND path=?").run(r.repo, r.path); // ⚠ 不可移植点:FTS5 行删除
        this.db.delete(schema.wikiMeta).where(and(eq(schema.wikiMeta.repo, r.repo), eq(schema.wikiMeta.path, r.path))).run();
        this.db.delete(schema.wikiAcl).where(and(eq(schema.wikiAcl.repo, r.repo), eq(schema.wikiAcl.path, r.path))).run(); // 页没了,ACL 不留僵尸(§35 删除对账)
      }
    }
  }

  /** 页级 ACL(§33.5):"public" 或 person id JSON 数组;无行=public。写入即校验,库里不会有脏 JSON。 */
  setAcl(repo: string, path: string, acl: string[] | "public", source = "deepwiki"): void {
    const val = acl === "public" ? "public" : JSON.stringify(acl.map(String));
    this.db
      .insert(schema.wikiAcl)
      .values({ repo, path, acl: val, source })
      .onConflictDoUpdate({ target: [schema.wikiAcl.repo, schema.wikiAcl.path], set: { acl: val, source } })
      .run();
  }

  /**
   * 外部源落同一索引(§45):repo=源名,path=源内文档 id;无文件行,不参与磁盘清扫。
   * 入库即 FTS 可搜;acl 每次同步重写(权限变更感知靠源重发该文档)。
   */
  upsertPage(input: { repo: string; path: string; title: string; body: string; source: string; acl?: "public" | string[]; mtime?: number }): boolean {
    const size = Buffer.byteLength(input.body, "utf8");
    if (size > MAX_BYTES) return false;
    const mtime = input.mtime ?? Date.now();
    this.db.$client.prepare("DELETE FROM wiki_doc WHERE repo=? AND path=?").run(input.repo, input.path); // ⚠ 不可移植点:FTS5 行删除
    this.db.$client.prepare("INSERT INTO wiki_doc(repo,path,title,body) VALUES(?,?,?,?)").run(input.repo, input.path, input.title, input.body); // ⚠ 不可移植点:FTS5 行插入
    this.db
      .insert(schema.wikiMeta)
      .values({ repo: input.repo, path: input.path, title: input.title, size, mtime, source: input.source })
      .onConflictDoUpdate({
        target: [schema.wikiMeta.repo, schema.wikiMeta.path],
        set: { title: input.title, size, mtime, source: input.source },
      })
      .run();
    if (input.acl !== undefined) this.setAcl(input.repo, input.path, input.acl, input.source);
    return true;
  }

  /** 外部源删除(delta 契约:源报 deleted 即删;ACL 行连带清理不留僵尸)。 */
  removePage(repo: string, path: string): void {
    this.db.$client.prepare("DELETE FROM wiki_doc WHERE repo=? AND path=?").run(repo, path); // ⚠ 不可移植点:FTS5 行删除
    this.db.delete(schema.wikiMeta).where(and(eq(schema.wikiMeta.repo, repo), eq(schema.wikiMeta.path, path))).run();
    this.db.delete(schema.wikiAcl).where(and(eq(schema.wikiAcl.repo, repo), eq(schema.wikiAcl.path, path))).run();
  }

  /** 增量同步游标(§45):按源一格,重启不丢。 */
  syncCursor(source: string): string | null {
    const r = this.db
      .select({ cursor: schema.syncCursor.cursor })
      .from(schema.syncCursor)
      .where(eq(schema.syncCursor.source, source))
      .get();
    return r?.cursor ?? null;
  }

  setSyncCursor(source: string, cursor: string): void {
    const ts = new Date().toISOString();
    this.db
      .insert(schema.syncCursor)
      .values({ source, cursor, ts })
      .onConflictDoUpdate({ target: schema.syncCursor.source, set: { cursor, ts } })
      .run();
  }

  private aclMap(): Map<string, { acl: string; source: string }> {
    const rows = this.db.select().from(schema.wikiAcl).all();
    return new Map(rows.map((r) => [`${r.repo}Ā${r.path}`, { acl: r.acl, source: r.source }]));
  }

  /** 检索期过滤:一份索引,谓词在宿主。无 ACL 行/public=可见;数组=仅列名 person;坏值=fail-closed 不可见。 */
  private static visible(a: { acl: string; source: string } | undefined, person: string | undefined): boolean {
    if (!a || a.acl === "public") return true;
    if (!person) return false;
    try {
      const arr = JSON.parse(a.acl) as unknown;
      return Array.isArray(arr) && arr.map(String).includes(person);
    } catch {
      return false;
    }
  }

  search(query: string, opts: { repo?: string; limit?: number; person?: string; all?: boolean; source?: string } = {}): WikiHit[] {
    this.sync();
    const rawLimit = Number(opts.limit ?? 20);
    const limit = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? rawLimit : 20));
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];
    const filter = !opts.all;
    const acl = this.aclMap(); // source 标注需全量(all 模式也要);可见性才按 filter 门控
    const visible = (repo: string, path: string): boolean =>
      !filter || WikiIndex.visible(acl.get(`${repo}Ā${path}`), opts.person);
    const sourceOf = (repo: string, path: string): string => acl.get(`${repo}Ā${path}`)?.source ?? "deepwiki";

    if (tokens.every((t) => t.length >= TRIGRAM_MIN)) {
      const match = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
      // ACL 过滤在宿主(issue#9 P3):窗口自适应扩大到取满 limit 条可见命中,私有页占位不再误空;封顶 500 防病态放大。
      const out: WikiHit[] = [];
      for (let win = filter ? limit * 4 : limit; ; win = Math.min(win * 4, 500)) {
        // ⚠ 不可移植点:FTS5 MATCH/snippet/bm25(sql 模板;换库需换检索函数)。
        const rows = this.db
          .select({
            repo: schema.wikiDoc.repo,
            path: schema.wikiDoc.path,
            title: schema.wikiDoc.title,
            sn: sql<string>`snippet(wiki_doc,3,'[',']','…',24)`,
            sc: sql<number>`bm25(wiki_doc,0,0,4,1)`,
          })
          .from(schema.wikiDoc)
          .where(opts.repo ? and(sql`wiki_doc MATCH ${match}`, eq(schema.wikiDoc.repo, opts.repo)) : sql`wiki_doc MATCH ${match}`)
          .orderBy(sql`bm25(wiki_doc,0,0,4,1)`)
          .limit(win)
          .all();
        out.length = 0;
        for (const r of rows.filter((r) => visible(r.repo, r.path) && (!opts.source || sourceOf(r.repo, r.path) === opts.source)).slice(0, limit)) {
          out.push({ repo: r.repo, path: r.path, title: r.title, snippet: r.sn, score: -r.sc, source: sourceOf(r.repo, r.path) });
        }
        if (!filter || out.length >= limit || rows.length < win || win >= 500) break;
      }
      return out;
    }

    // LIKE 退路:短词全表打分(语料=百级文件,微秒级)。title 命中权重×3,body 命中封顶 20。
    const cand = opts.repo
      ? this.db.select().from(schema.wikiDoc).where(eq(schema.wikiDoc.repo, opts.repo)).all()
      : this.db.select().from(schema.wikiDoc).all();
    const hits: WikiHit[] = [];
    for (const r of cand) {
      if (!visible(r.repo, r.path) || (opts.source && sourceOf(r.repo, r.path) !== opts.source)) continue;
      const tl = r.title.toLowerCase();
      const bl = r.body.toLowerCase();
      let score = 0;
      let firstIdx = -1;
      let firstTok = tokens[0];
      let ok = true;
      for (const t of tokens) {
        if (tl.indexOf(t) < 0 && bl.indexOf(t) < 0) {
          ok = false;
          break;
        }
        score += countOcc(tl, t) * 3 + Math.min(countOcc(bl, t), 20);
        if (firstIdx < 0) {
          firstIdx = bl.indexOf(t);
          if (firstIdx >= 0) firstTok = t;
        }
      }
      if (!ok) continue;
      let snippet: string;
      if (firstIdx >= 0) {
        const from = Math.max(0, firstIdx - 40);
        snippet = (from > 0 ? "…" : "") + r.body.slice(from, firstIdx + 80).replace(/\s+/g, " ") + "…";
        snippet = snippet.replace(new RegExp(firstTok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), (m) => `[${m}]`);
      } else {
        snippet = `[${tokens[0]}] ` + r.body.slice(0, 70).replace(/\s+/g, " ") + "…";
      }
      hits.push({ repo: r.repo, path: r.path, title: r.title, snippet, score, source: sourceOf(r.repo, r.path) });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  /** 取页前鉴权用:该页对主体是否可看(all=admin 旁路)。 */
  viewable(repo: string, path: string, person: string | undefined, all = false): boolean {
    const a = this.aclMap().get(`${repo}Ā${path}`);
    return all || WikiIndex.visible(a, person);
  }

  tree(opts: { person?: string; all?: boolean } = {}): { repo: string; pages: WikiPageRef[] }[] {
    this.sync();
    const filter = !opts.all;
    const acl = filter ? this.aclMap() : new Map<string, { acl: string; source: string }>();
    const rows = this.db
      .select()
      .from(schema.wikiMeta)
      .orderBy(schema.wikiMeta.repo, schema.wikiMeta.path)
      .all();
    const visibleRows = rows.filter((r) => !filter || WikiIndex.visible(acl.get(`${r.repo}Ā${r.path}`), opts.person));
    const out: { repo: string; pages: WikiPageRef[] }[] = [];
    for (const r of visibleRows) {
      const last = out[out.length - 1];
      const page: WikiPageRef = {
        path: r.path,
        title: r.title,
        size: r.size,
        mtime: new Date(r.mtime).toISOString(),
        source: r.source,
      };
      if (last && last.repo === r.repo) last.pages.push(page);
      else out.push({ repo: r.repo, pages: [page] });
    }
    return out;
  }

  /** Read one page; null on traversal attempts or missing files. */
  page(repo: string, path: string): WikiPage | null {
    if (!repo || repo.includes("/") || repo.includes("..") || !path || path.includes("\u0000")) return null;
    const repoRoot = resolve(this.dir, repo);
    const abs = resolve(repoRoot, path);
    if (abs !== repoRoot && !abs.startsWith(repoRoot + sep)) return null;
    let st;
    try {
      st = statSync(abs);
    } catch {
      // 外部源行无文件:正文在 wiki_doc(§45 同一索引两维,取页面不按源分裂)。
      const m = this.db
        .select({ title: schema.wikiMeta.title, mtime: schema.wikiMeta.mtime })
        .from(schema.wikiMeta)
        .where(and(eq(schema.wikiMeta.repo, repo), eq(schema.wikiMeta.path, path)))
        .get();
      const d = this.db
        .select({ body: schema.wikiDoc.body })
        .from(schema.wikiDoc)
        .where(and(eq(schema.wikiDoc.repo, repo), eq(schema.wikiDoc.path, path)))
        .get();
      if (!m || !d) return null;
      return { repo, path, title: m.title, content: d.body, mtime: new Date(m.mtime).toISOString() };
    }
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const content = readFileSync(abs, "utf8");
    return {
      repo,
      path,
      title: firstTitle(content, path.replace(/\.md$/, "")),
      content,
      mtime: new Date(st.mtimeMs).toISOString(),
    };
  }

  private listMd(repoDir: string): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && e.name.endsWith(".md")) out.push(relative(repoDir, p).split(sep).join("/"));
      }
    };
    walk(repoDir);
    return out;
  }
}
