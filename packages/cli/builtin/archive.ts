import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, schema, eq, gt, sql, asc } from "@cospi/core";
import type { PluginApi } from "@cospi/plugin";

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
    const db = openDb(join(api.stateDir, "cospi.db"), { readOnly: true });
    let touched = 0;
    try {
      // tickets: full snapshot (row + stage timeline), rewritten when updated
      const tickets = db.select({ id: schema.ticket.id }).from(schema.ticket).where(gt(schema.ticket.updated_ts, cursor.ts)).all();
      if (tickets.length > 0) {
        mkdirSync(join(dir, "tickets"), { recursive: true });
        for (const t of tickets) {
          const row = db.select().from(schema.ticket).where(eq(schema.ticket.id, t.id)).get();
          const stage_history = db.select({ stage: schema.stageHistory.stage, ts: schema.stageHistory.ts, note: schema.stageHistory.note }).from(schema.stageHistory).where(eq(schema.stageHistory.ticket_id, t.id)).orderBy(asc(schema.stageHistory.id)).all();
          writeFileSync(join(dir, "tickets", `${t.id}.json`), JSON.stringify({ ...row, stage_history }, null, 1) + "\n");
        }
        touched += tickets.length;
      }
      // Router conversations: merge per session by (session,seq) — idempotent append
      const msgs = db
        .select({ session_id: schema.routerMessage.session_id, seq: schema.routerMessage.seq, role: schema.routerMessage.role, content: schema.routerMessage.content, ts: schema.routerMessage.ts })
        .from(schema.routerMessage)
        .where(gt(schema.routerMessage.ts, cursor.ts))
        .orderBy(asc(schema.routerMessage.session_id), asc(schema.routerMessage.seq))
        .all();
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
          for (const m of list) merged.set(`${m.session_id}/${m.seq}`, JSON.stringify(m));
          writeFileSync(file, [...merged.values()].join("\n") + "\n");
        }
        touched += msgs.length;
      }
      const events = db
        .select({ rid: sql<number>`rowid`, ts: schema.domainEvents.ts, type: schema.domainEvents.type, subject: schema.domainEvents.subject, data: schema.domainEvents.data })
        .from(schema.domainEvents)
        .where(sql`rowid > ${cursor.event_rowid}`)
        .orderBy(sql`rowid`)
        .all() as { rid: number; ts: string; type: string; subject: string; data: string }[];
      if (events.length > 0) {
        appendByDay(join(dir, "events"), [events.map((e) => ({ ts: e.ts, type: e.type, subject: e.subject, data: JSON.parse(e.data) }))]);
        touched += events.length;
      }
      const usage = db
        .select({
          rid: sql<number>`rowid`,
          id: schema.usageLedger.id,
          gw_request_id: schema.usageLedger.gw_request_id,
          ts: schema.usageLedger.ts,
          user: schema.usageLedger.user,
          channel: schema.usageLedger.channel,
          purpose: schema.usageLedger.purpose,
          ticket: schema.usageLedger.ticket,
          assignment: schema.usageLedger.assignment,
          provider: schema.usageLedger.provider,
          model_id: schema.usageLedger.model_id,
          model_class: schema.usageLedger.model_class,
          tokens_in: schema.usageLedger.tokens_in,
          tokens_out: schema.usageLedger.tokens_out,
          cache_read: schema.usageLedger.cache_read,
          reasoning: schema.usageLedger.reasoning,
          transport: schema.usageLedger.transport,
          status: schema.usageLedger.status,
          latency_ms: schema.usageLedger.latency_ms,
          http_status: schema.usageLedger.http_status,
          cost: schema.usageLedger.cost,
          basis: schema.usageLedger.basis,
        })
        .from(schema.usageLedger)
        .where(sql`rowid > ${cursor.usage_rowid}`)
        .orderBy(sql`rowid`)
        .all() as { rid: number; ts: string }[];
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
            if (!existsSync(d) || statSync(d).size !== statSync(s).size) copyFileSync(s, d);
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
      const maxRowid = (table: typeof schema.domainEvents | typeof schema.usageLedger): number => {
        const row = db.select({ m: sql<number>`COALESCE(MAX(rowid), 0)` }).from(table).get();
        return row!.m; // 聚合查询恒有一行
      };
      writeFileSync(cursorFile, JSON.stringify({
        event_rowid: maxRowid(schema.domainEvents),
        usage_rowid: maxRowid(schema.usageLedger),
        ts: new Date().toISOString(),
      } satisfies Cursor));
    } finally {
      db.$client.close();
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
