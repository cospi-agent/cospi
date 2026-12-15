import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginApi } from "@cospi/plugin";
import { findSecretText, isSensitivePath, redactSecrets } from "@cospi/core";

/** 出口脱敏:归档仓会被推到远端,明文密钥一旦入档=把密钥第二次发出去。只认文本,不认结构。 */
const scrub = (text: string): string => redactSecrets(text).text;
const scrubJson = (value: unknown): string => scrub(JSON.stringify(value));

/**
 * 会话树单份文件 → 归档形态。两种形状分开处理,因为「一律按文本改写」会把二进制打成乱码:
 * - 合法 UTF-8:整串脱敏后落盘,比对拿脱敏后的字节比(脱敏会改长度,比尺寸只会每轮重抄一遍);
 * - 非 UTF-8(二进制):扫描干净就原样带走,扫出凭据特征则整份不带出(宁可少归档,不做二次扩散)。
 */
function scrubFile(buf: Buffer): Buffer | null {
  const text = buf.toString("utf8");
  if (Buffer.from(text, "utf8").equals(buf)) return Buffer.from(scrub(text), "utf8");
  return findSecretText(text).length > 0 ? null : buf;
}

interface ArchiveConfig {
  interval_s?: number;
  /** Push destination; omit to keep the archive as a purely local git repo. */
  remote_url?: string;
  /** Copy pi worker session trees (full agent transcripts). Default true. */
  sessions?: boolean;
}

/** Monotonic watermarks; each table family advances only what it exports. */
interface Cursor {
  event_rowid: number;
  usage_rowid: number;
  ts: string;
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function appendByDay(base: string, rows: { ts: string }[][]): void {
  mkdirSync(base, { recursive: true });
  const byDay = new Map<string, string[]>();
  for (const row of rows.flat()) {
    const day = row.ts.slice(0, 10);
    const list = byDay.get(day) ?? [];
    list.push(JSON.stringify(row));
    byDay.set(day, list);
  }
  for (const [day, lines] of byDay) {
    const file = join(base, `day-${day}.jsonl`);
    const prev = existsSync(file) ? readFileSync(file, "utf8").trimEnd() : "";
    writeFileSync(file, (prev ? prev + "\n" : "") + lines.join("\n") + "\n");
  }
}

/**
 * agent-git 会话归档:cron 把审计流(ticket 全量快照/Router 对话/域事件/用量/worker
 * 会话树)按游标增量导出为 JSON,git commit 到独立仓库(可配 remote 推送)。
 * 只读消费主库——归档器坏掉不影响执行内核;git 历史即审计历史。
 */
export default function setup(api: PluginApi, config: ArchiveConfig): void {
  const dir = join(api.stateDir, "archive");
  const cursorFile = join(api.stateDir, "archive-cursor.json");

  api.every(config.interval_s ?? 900, async () => {
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.name", "cospi-archive");
      git(dir, "config", "user.email", "archive@cospi.local");
      if (config.remote_url) git(dir, "remote", "add", "origin", config.remote_url);
    }
    const cursor: Cursor = existsSync(cursorFile)
      ? (JSON.parse(readFileSync(cursorFile, "utf8")) as Cursor)
      : { event_rowid: 0, usage_rowid: 0, ts: "1970-01-01T00:00:00.000Z" };
    const db = new DatabaseSync(join(api.stateDir, "cospi.db"), { readOnly: true });
    let touched = 0;
    try {
      // tickets: full snapshot (row + stage timeline), rewritten when updated
      const tickets = db.prepare("SELECT id FROM ticket WHERE updated_ts > ?").all(cursor.ts) as { id: string }[];
      if (tickets.length > 0) {
        mkdirSync(join(dir, "tickets"), { recursive: true });
        for (const t of tickets) {
          const row = db.prepare("SELECT * FROM ticket WHERE id=?").get(t.id);
          const stage_history = db.prepare("SELECT stage, ts, note FROM stage_history WHERE ticket_id=? ORDER BY id").all(t.id);
          writeFileSync(join(dir, "tickets", `${t.id}.json`), scrubJson({ ...(row as object), stage_history }) + "\n");
        }
        touched += tickets.length;
      }
      // Router conversations: merge per session by (session,seq) — idempotent append
      const msgs = db
        .prepare("SELECT session_id, seq, role, content, ts FROM router_message WHERE ts > ? ORDER BY session_id, seq")
        .all(cursor.ts) as { session_id: string; seq: number }[];
      if (msgs.length > 0) {
        mkdirSync(join(dir, "router"), { recursive: true });
        const bySession = new Map<string, typeof msgs>();
        for (const m of msgs) bySession.set(m.session_id, [...(bySession.get(m.session_id) ?? []), m]);
        for (const [sid, list] of bySession) {
          const file = join(dir, "router", `${safe(sid)}.jsonl`);
          const merged = new Map<string, string>();
          if (existsSync(file)) {
            for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
              const o = JSON.parse(line) as { session_id: string; seq: number };
              merged.set(`${o.session_id}/${o.seq}`, line);
            }
          }
          for (const m of list) merged.set(`${m.session_id}/${m.seq}`, scrubJson(m));
          writeFileSync(file, [...merged.values()].join("\n") + "\n");
        }
        touched += msgs.length;
      }
      const events = db
        .prepare("SELECT rowid AS rid, ts, type, subject, data FROM domain_events WHERE rowid > ? ORDER BY rowid")
        .all(cursor.event_rowid) as { rid: number; ts: string; type: string; subject: string; data: string }[];
      if (events.length > 0) {
        appendByDay(join(dir, "events"), [events.map((e) => ({ ts: e.ts, type: e.type, subject: e.subject, data: JSON.parse(scrub(e.data)) }))]);
        touched += events.length;
      }
      const usage = db
        .prepare("SELECT rowid AS rid, * FROM usage_ledger WHERE rowid > ? ORDER BY rowid")
        .all(cursor.usage_rowid) as { rid: number; ts: string }[];
      if (usage.length > 0) {
        appendByDay(join(dir, "usage"), [usage]);
        touched += usage.length;
      }
      // worker session trees: size-mismatch copy (pi appends to the jsonl until done)
      if (config.sessions !== false) {
        for (const t of tickets) {
          const src = join(api.stateDir, "workers", t.id, "session");
          if (!existsSync(src)) continue;
          const dst = join(dir, "sessions", t.id);
          mkdirSync(dst, { recursive: true });
          for (const name of readdirSafe(src)) {
            const s = join(src, name);
            const d = join(dst, name);
            // 会话树里可能带真凭据:敏感文件名一律不带出,其余过统一脱敏/扫描后才落盘。
            if (isSensitivePath(name)) continue;
            const raw = readFileSync(s);
            const safe = scrubFile(raw);
            if (safe === null) {
              api.log(`skip ${name}: 会话残件含明文凭据特征,不导出(归档留在原地)`);
              continue;
            }
            if (existsSync(d) && Buffer.compare(readFileSync(d), safe) === 0) continue;
            writeFileSync(d, safe);
          }
        }
      }
      git(dir, "add", "-A");
      if (git(dir, "status", "--porcelain") !== "") {
        git(dir, "commit", "-qm", `archive ${new Date().toISOString()} (${touched} items)`);
        if (config.remote_url) {
          try {
            git(dir, "push", "-q", "origin", "main");
          } catch (e) {
            api.log(`push failed: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
          }
        }
        api.log(`archived ${touched} items -> git commit`);
      }
      const maxOf = (sql: string): number => (db.prepare(sql).get() as { m: number }).m;
      writeFileSync(cursorFile, JSON.stringify({
        event_rowid: maxOf("SELECT COALESCE(MAX(rowid),0) AS m FROM domain_events"),
        usage_rowid: maxOf("SELECT COALESCE(MAX(rowid),0) AS m FROM usage_ledger"),
        ts: new Date().toISOString(),
      } satisfies Cursor));
    } finally {
      db.close();
    }
  });
}

function readdirSafe(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}
