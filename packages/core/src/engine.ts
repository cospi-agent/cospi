import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { openDb } from "./db.ts";
import { assetVersion, checkDirtyGate, ticketAssetStamp } from "./paths.ts";
import { WikiIndex } from "./wiki.ts";
import { sanitizeReport } from "./triage.ts";
import { candidateDue } from "./selfdev.ts";

export type Stage = "open" | "queued" | "working" | "waiting_exec" | "waiting_human" | "ready" | "failed" | "ended";

/** ExecRegistry 名册条目(§32.7;owner/stale 硬闸见 02 单实现)。 */
export interface ExecDef {
  id: string;
  caps: string[];
  enabled?: boolean;
  max_parallel?: number;
  owner?: string;
}

export interface SubmitInput {
  text: string;
  user?: string;
  channel?: string;
  alias?: string;
  envTier?: string;
  /** 绑定的托管仓库名(repofs `repo add` 注册过);worker 直接在 cospi/<ticket> worktree 里干活。 */
  repo?: string;
  /** M11 拉取面:external=不外派本机 worker,等外部执行体 poll/claim;human=人执行(02 单:提交即 waiting_human,自由回执即交付)。 */
  execHint?: "external" | "human";
  /** 任务声明能力(§32 封闭词表);缺省=最小集 fail-closed。 */
  caps?: string[];
  /** 票种:triage=排障链(证据链报告契约+宿主裁决可用)。 */
  kind?: "triage";
  /** 票级硬顶(M12):网关预检执法,超限 429——不能只靠模型自觉收口。 */
  maxCalls?: number;
  maxTokens?: number;
  /** M14 委托人(identity 表解析后的 person id;未映射=调用方不传,票面 null)。 */
  person?: string;
  /** M15 输出侧隔离(§33.5):true=public(群/渠道可发全文);默认 owner=全文只回私聊+面板。 */
  public?: boolean;
  /** M16 外部同步(§43):外部来源引用(如 `github:owner/repo#12`);同一 origin 不重复建票(双来源归并)。 */
  origin?: string;
  /** M18 破坏性四档(§46):readonly/artifact=无审批;reversible=可回滚副作用;irreversible=不可逆——dry-run 清单+人批后才执行。 */
  destructive?: "readonly" | "artifact" | "reversible" | "irreversible";
  /** M18 review 换执行体(§46):被审票 id。硬闸:alias 不得与被审票相同(写的人不能审自己的活,fail-closed)。 */
  reviewOf?: string;
  /** issue#13 票面资产版本:提交时资产 commit SHA + dirty 标记(普通票打标跑;不可逆/自进化 dirty fail-closed)。 */
  assetSha?: string;
  assetDirty?: boolean;
}

export interface LedgerRecord {
  gw_request_id: string;
  ts: string;
  user: string | null;
  channel: string | null;
  purpose: string | null;
  ticket: string | null;
  assignment: string | null;
  provider: string | null;
  model_id: string | null;
  model_class: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read: number | null;
  reasoning: number | null;
  transport: string;
  status: string;
  latency_ms: number;
  http_status: number | null;
  cost: number;
  /** M11 两本账:实测=settled(默认),外部执行体自报=reported_external。 */
  basis?: "settled" | "reported_external";
}

export interface TicketRow {
  id: string;
  created_ts: string;
  updated_ts: string;
  stage: Stage;
  title: string;
  brief: string;
  user: string;
  channel: string;
  origin_trigger: string | null;
  model_alias: string;
  env_tier: string;
  repo: string | null;
  report: string | null;
  report_ts: string | null;
  exec_hint: string | null;
  caps: string | null;
  exec_attempts: number;
  kind: string | null;
  budget_calls: number | null;
  budget_tokens: number | null;
  report_json: string | null;
  human: string | null;
  person: string | null;
  visibility: string;
  origin: string | null;
  destructive: string;
  review_of: string | null;
  dryrun: string | null;
  asset_sha: string | null;
  asset_dirty: number;
}

export interface AssignmentRow {
  id: string;
  ticket_id: string;
  created_ts: string;
  started_ts: string | null;
  ended_ts: string | null;
  status: string;
  cwd: string | null;
  session_dir: string | null;
  pid: number | null;
  result: string | null;
  error: string | null;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

export interface TriggerQueueRow {
  id: string;
  ts: string;
  source: string;
  kind: string;
  key: string | null;
  text: string;
  status: "pending" | "ignored" | "routed" | "failed";
  verdict: string | null;
  verdict_by: string | null;
  ticket_id: string | null;
  next_ts: string | null;
}

export class BusyError extends Error {}

interface EffectRow {
  id: number;
  kind: string;
  payload: string;
  attempts: number;
}

type Handler = (payload: Record<string, unknown>) => Promise<void> | void;

const now = () => new Date().toISOString();
const uid = (p: string) => `${p}_${randomUUID().slice(0, 8)}`;

/** sqlite rows come back as loose records; single narrowing point for typed reads. */
function typed<T>(stmt: StatementSync, ...params: (string | number | null)[]): T | undefined {
  return stmt.get(...params) as T | undefined;
}
function typedAll<T>(stmt: StatementSync, ...params: (string | number | null)[]): T[] {
  return stmt.all(...params) as T[];
}

/** env 残影:只显尾 4 位+长度——「只能设不能读」的显示面。 */
const envHint = (v: string): string => `••••${v.slice(-4)}(${v.length}字)`;

export class Engine {
  db: DatabaseSync;
  stateDir: string;
  workersDir: string;
  /** Search index over deepwiki output (<stateDir>/wiki); lazily re-syncs on every query. */
  wiki: WikiIndex;
  /** Presentation hook: called when a report lands (daemon console/SSE in M3). */
  onReport: ((ticket: TicketRow, assignmentId: string | null) => void | Promise<void>) | undefined;
  private handlers = new Map<string, Handler>();
  private listeners: ((e: { ts: string; type: string; subject: string; data: unknown }) => void)[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(stateDir: string, opts: { readOnly?: boolean } = {}) {
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true });
    this.workersDir = join(stateDir, "workers");
    mkdirSync(this.workersDir, { recursive: true });
    this.db = openDb(join(stateDir, "cospi.db"), opts);
    this.wiki = new WikiIndex(this.db, join(stateDir, "wiki"), opts);
    this.on("deliver_report", async (p) => {
      const ticketId = String(p.ticketId);
      this.db.prepare("UPDATE ticket SET report_ts=?, updated_ts=? WHERE id=?").run(now(), now(), ticketId);
      this.emit("report.delivered", `ticket:${ticketId}`, p);
      const ticket = this.getTicket(ticketId);
      // onReport 抛错=effects 队列退避重试(中危#10):IM 报告不再丢——排期由退避承担,attempts 留痕。
      if (ticket) await this.onReport?.(ticket, typeof p.assignmentId === "string" ? p.assignmentId : null);
    });
  }

  /** 每个 kind 只许一个处理器:重复注册=劫持/误配,直接抛错(§49)。 */
  on(kind: string, h: Handler): void {
    if (this.handlers.has(kind)) throw new Error(`effect handler 重复注册: ${kind}(一个 kind 只能有一个处理器)`);
    this.handlers.set(kind, h);
  }

  /** 域事件订阅(§43 github-sync 出站联动用):每条 emit 落库后同步回调;监听者异常不外溢。 */
  onEvent(fn: (e: { ts: string; type: string; subject: string; data: unknown }) => void): void {
    this.listeners.push(fn);
  }

  emit(type: string, subject: string, data: unknown = {}): void {
    const ts = now();
    this.db.prepare("INSERT INTO domain_events(ts,type,subject,data) VALUES(?,?,?,?)").run(ts, type, subject, JSON.stringify(data));
    for (const fn of this.listeners) {
      try {
        fn({ ts, type, subject, data });
      } catch {
        /* 监听者故障不得影响事件主链 */
      }
    }
  }

  /**
   * 长跑磁盘治理:终态(ready/failed/ended)工单超过 days 天 → 删 workers/<id>/session
   * (会话 JSONL 已由 archive 插件入归档仓,报告在库,本地无需长留)。产物目录保留。
   * days<=0 关闭。返回清理的目录数。启动时跑一次即可。
   */
  gcWorkerSessions(days: number): number {
    if (!(days > 0)) return 0;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db
      .prepare("SELECT id FROM ticket WHERE stage IN ('ready','failed','ended') AND updated_ts < ?")
      .all(cutoff) as unknown as { id: string }[];
    let n = 0;
    for (const r of rows) {
      const dir = join(this.workersDir, r.id, "session");
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
        n++;
      }
      // 表清理(低危#10):im_notify/tool_history 随终态票清掉,不再无上限累积(表未建时静默)。
      try {
        this.db.prepare("DELETE FROM im_notify WHERE ticket_id=?").run(r.id);
        this.db.prepare("DELETE FROM tool_history WHERE assignment_id IN (SELECT id FROM assignment WHERE ticket_id=?)").run(r.id);
      } catch { /* 表未建(无渠道/无工具历史) */ }
    }
    return n;
  }

  setStage(ticketId: string, stage: Stage, note?: string): void {
    this.db.prepare("UPDATE ticket SET stage=?, updated_ts=? WHERE id=?").run(stage, now(), ticketId);
    this.db.prepare("INSERT INTO stage_history(ticket_id,stage,ts,note) VALUES(?,?,?,?)").run(ticketId, stage, now(), note ?? null);
    // sendCard 数据面(issue#9 P2):事件自带卡片要素(title/channel/durationMs/stageSeq),消费方零补查。
    const t = this.getTicket(ticketId);
    const seq = typed<{ n: number }>(this.db.prepare("SELECT COUNT(*) AS n FROM stage_history WHERE ticket_id=?"), ticketId)?.n ?? 0;
    this.emit("stage.changed", `ticket:${ticketId}`, {
      stage,
      note: note ?? null,
      title: t?.title ?? null,
      channel: t?.channel ?? null,
      durationMs: t ? Math.max(0, Date.now() - Date.parse(t.created_ts)) : null,
      stageSeq: seq,
    });
  }

  /** 逐工具轨迹(issue#9 P2):卡片 toolTrace 与复盘共用;seq=作业内工具序号(从 1 起)。 */
  private toolHistoryReady = false;
  logTool(assignmentId: string, seq: number, tool: string, ok: boolean, durationMs: number): void {
    if (!this.toolHistoryReady) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS tool_history(assignment_id TEXT NOT NULL, seq INTEGER NOT NULL, tool TEXT NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER, ts TEXT NOT NULL)`);
      this.toolHistoryReady = true;
    }
    this.db.prepare("INSERT INTO tool_history(assignment_id,seq,tool,ok,duration_ms,ts) VALUES(?,?,?,?,?,?)")
      .run(assignmentId, seq, tool, ok ? 1 : 0, Math.max(0, durationMs), now());
  }

  toolHistory(assignmentId: string, limit = 20): { seq: number; tool: string; ok: boolean; durationMs: number }[] {
    const rows = typedAll<{ seq: number; tool: string; ok: number; duration_ms: number }>(
      this.db.prepare("SELECT seq,tool,ok,duration_ms FROM tool_history WHERE assignment_id=? ORDER BY seq DESC LIMIT ?"), assignmentId, limit);
    return rows.reverse().map((r) => ({ seq: r.seq, tool: r.tool, ok: r.ok === 1, durationMs: r.duration_ms }));
  }

  /** 外部来源引用反查(github-sync 归并/回写定位)。 */
  ticketByOrigin(origin: string): TicketRow | undefined {
    return typed<TicketRow>(this.db.prepare("SELECT * FROM ticket WHERE origin=? LIMIT 1"), origin) ?? undefined;
  }

  /**
   * 幂等效果入队(§43):once_key 给定时全表至多一行(唯一索引兜底,查重给明确返回)。
   * 内部 kind 强制确定性键(issue#9 P1):launch=<launch:assignmentId>、create_approval=<create_approval:模板:hash12(字段+人)>,
   * 缺键要素即抛(fail-fast);崩溃重放/恢复自动去重,「恰好一次」名实相符。
   * 出站回写=同一逻辑效果失败重试复用原行,绝不重复生效。
   */
  addEffect(kind: string, payload: unknown, onceKey?: string): { effectId: number; deduped: boolean } {
    let key = onceKey;
    if (!key && kind === "launch_worker") {
      const p = payload as { assignmentId?: string };
      key = p.assignmentId ? `launch:${p.assignmentId}` : undefined;
    } else if (!key && kind === "create_approval") {
      const p = payload as { template_id?: string; fields?: unknown; user?: unknown };
      key = p.template_id
        ? `create_approval:${p.template_id}:${createHash("sha256").update(JSON.stringify([p.fields ?? null, p.user ?? null])).digest("hex").slice(0, 16)}`
        : undefined;
    }
    if ((kind === "launch_worker" || kind === "create_approval") && !key) throw new Error(`effect ${kind}: 缺少确定性键要素,拒绝入队`);
    if (key) {
      const dup = typed<{ id: number }>(this.db.prepare("SELECT id FROM effects WHERE once_key=? LIMIT 1"), key);
      if (dup) return { effectId: dup.id, deduped: true };
    }
    const r = this.db.prepare("INSERT INTO effects(kind,payload,status,next_ts,once_key) VALUES(?,?,?,?,?)")
      .run(kind, JSON.stringify(payload), "pending", now(), key ?? null);
    return { effectId: Number(r.lastInsertRowid), deduped: false };
  }

  /**
   * 外部联动收口(§43 冲突优先级):仅未落地的 open/queued 可被外部关单→ended——
   * 连 pending assignment 与 launch_worker effect 一并作废(关了单还冒出 worker=事故)。
   * working/waiting_* 与终态返回 false:内部执行中不许外部改写,由调用方落 verdict。
   */
  closeTicket(ticketId: string, note: string): boolean {
    const t = this.getTicket(ticketId);
    if (!t || (t.stage !== "open" && t.stage !== "queued")) return false;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE assignment SET status='cancelled' WHERE ticket_id=? AND status='pending'").run(ticketId);
      this.db.prepare(`UPDATE effects SET status='done', last_error=? WHERE kind='launch_worker' AND status='pending' AND json_extract(payload,'$.ticketId')=?`)
        .run("cancelled by external close", ticketId);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.setStage(ticketId, "ended", note);
    return true;
  }

  submit(input: SubmitInput): { ticketId: string; triggerId: string; assignmentId: string } {
    // issue#13 dirty 闸:票面记资产 SHA + dirty;普通票打标跑,不可逆/自进化 dirty fail-closed。
    const ver = assetVersion(this.stateDir);
    checkDirtyGate(ver, input.destructive === "irreversible" ? "irreversible" : "normal");
    input.assetSha ??= ticketAssetStamp(ver).assetSha;
    input.assetDirty ??= ticketAssetStamp(ver).assetDirty;
    const user = input.user ?? "local";
    const channel = input.channel ?? "cli";
    const alias = input.alias ?? "worker";
    const external = input.execHint === "external";
    const humanExec = input.execHint === "human";
    // M18 review 换执行体硬闸(§46):写的人不能审自己的活——同 alias 即拒,fail-closed。
    if (input.reviewOf) {
      const target = this.getTicket(input.reviewOf);
      if (!target) throw new Error(`reviewOf 不存在: ${input.reviewOf}`);
      if ((input.alias ?? "worker") === target.model_alias) throw new Error("review 必须换执行体:review alias 与被审票相同");
    }
    const noLocalWorker = external || humanExec;
    const triggerId = uid("trg");
    const ticketId = uid("tkt");
    const assignmentId = noLocalWorker ? "" : uid("asg");
    const title = input.text.slice(0, 72).replace(/\s+/g, " ");
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT INTO trigger_msg(id,ts,source,channel,sender,text) VALUES(?,?,?,?,?,?)")
        .run(triggerId, now(), channel, channel, user, input.text);
      this.db.prepare(`INSERT INTO ticket(id,created_ts,updated_ts,stage,title,brief,user,channel,origin_trigger,model_alias,env_tier,repo,exec_hint,caps,kind,budget_calls,budget_tokens,person,visibility,origin,destructive,review_of,dryrun,asset_sha,asset_dirty)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(ticketId, now(), now(), "open", title, input.text, user, channel, triggerId, alias, input.envTier ?? "l0",
          input.repo ?? null, input.execHint ?? null, input.caps?.length ? JSON.stringify(input.caps) : null,
          input.kind ?? null, input.maxCalls ?? null, input.maxTokens ?? null, input.person ?? null, input.public ? "public" : "owner",
          input.origin ?? null, input.destructive ?? "readonly", input.reviewOf ?? null,
          input.destructive === "irreversible" ? "plan" : null, input.assetSha ?? null, input.assetDirty ? 1 : 0);
      this.db.prepare("INSERT INTO stage_history(ticket_id,stage,ts,note) VALUES(?,?,?,?)").run(ticketId, "open", now(), null);
      if (!noLocalWorker) {
        this.db.prepare("INSERT INTO assignment(id,ticket_id,created_ts,status) VALUES(?,?,?,?)").run(assignmentId, ticketId, now(), "pending");
        this.addEffect("launch_worker", { assignmentId, ticketId });
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.setStage(ticketId, "queued");
    if (external) {
      const need = input.caps?.length ? input.caps : Engine.MIN_CAPS;
      const { defs, staleAfterS } = this.registry();
      const stale = this.staleIds(staleAfterS);
      const eligible = defs.filter((e) => e.enabled !== false && !stale.has(e.id) && Engine.ownerOk(e, user));
      if (defs.length && !eligible.some((e) => need.every((c) => e.caps.includes(c)))) {
        // 名册存在却无人能盖住声明能力(停用/健康过期/owner 不符都不算):转 waiting_exec 明示"没有可派对象",不静默排队。
        this.setStage(ticketId, "waiting_exec", `no executor covers ${need.join(",")}`);
        this.emit("exec.unavailable", `ticket:${ticketId}`, { need, registry: defs.map((e) => e.id) });
      }
    }
    if (humanExec) {
      // 02 单 human 执行体:动作本体归人,agent 只登记。提交即挂开放人回合→waiting_human,回执即交付。
      const stack = this.humanStack(this.getTicket(ticketId)!);
      stack.push({
        question: title, options: null, default: null,
        asked_ts: now(), deadline_ts: new Date(Date.now() + 72 * 3_600_000).toISOString(), answer: null,
      });
      this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), ticketId);
      this.setStage(ticketId, "waiting_human", "human executor:等执行人回执");
      this.emit("human.requested", `ticket:${ticketId}`, { executor: "human", seq: stack.length });
    }
    this.emit("trigger.received", `trigger:${triggerId}`, { user, channel, ticketId });
    this.emit("ticket.created", `ticket:${ticketId}`, { alias, user, channel, exec: external ? "external" : humanExec ? "human" : "local", person: input.person ?? null });
    return { ticketId, triggerId, assignmentId };
  }

  recordLedger(rec: LedgerRecord): void {
    this.db.prepare(`INSERT INTO usage_ledger(gw_request_id,ts,user,channel,purpose,ticket,assignment,provider,model_id,model_class,
      tokens_in,tokens_out,cache_read,reasoning,transport,status,latency_ms,http_status,cost,basis)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(rec.gw_request_id, rec.ts, rec.user, rec.channel, rec.purpose, rec.ticket, rec.assignment, rec.provider,
        rec.model_id, rec.model_class, rec.tokens_in, rec.tokens_out, rec.cache_read, rec.reasoning,
        rec.transport, rec.status, rec.latency_ms, rec.http_status, rec.cost, rec.basis ?? "settled");
  }

  getAssignment(id: string): AssignmentRow | undefined {
    return typed<AssignmentRow>(this.db.prepare("SELECT * FROM assignment WHERE id=?"), id);
  }

  getTicket(id: string): TicketRow | undefined {
    return typed<TicketRow>(this.db.prepare("SELECT * FROM ticket WHERE id=?"), id);
  }

  markAssignmentStarted(assignmentId: string, cwd: string, sessionDir: string, pid: number | null): void {
    this.db.prepare("UPDATE assignment SET status='running', started_ts=?, cwd=?, session_dir=?, pid=? WHERE id=?")
      .run(now(), cwd, sessionDir, pid, assignmentId);
    const a = this.getAssignment(assignmentId);
    if (a) this.setStage(a.ticket_id, "working");
  }

  finishAssignment(assignmentId: string, ok: boolean, data: {
    result?: string; error?: string; tokensIn?: number; tokensOut?: number; cost?: number;
  }): void {
    this.db.prepare("UPDATE assignment SET status=?, ended_ts=?, result=?, error=?, tokens_in=?, tokens_out=?, cost=? WHERE id=?")
      .run(ok ? "done" : "failed", now(), data.result ?? null, data.error ?? null,
        data.tokensIn ?? 0, data.tokensOut ?? 0, data.cost ?? 0, assignmentId);
    const a = this.getAssignment(assignmentId);
    if (!a) return;
    if (ok) {
      this.db.prepare("UPDATE ticket SET report=?, updated_ts=? WHERE id=?").run(data.result ?? "", now(), a.ticket_id);
      const done = this.getTicket(a.ticket_id);
      if (done?.dryrun === "plan") {
        // M18 不可逆档 dry-run(§46):报告即清单,先人批后执行;不批不落地。
        this.db.prepare("UPDATE ticket SET dryrun='awaiting' WHERE id=?").run(a.ticket_id);
        this.askHuman(a.ticket_id, {
          question: "dry-run 清单已生成(报告即清单)。批准执行?", options: ["批准执行", "拒绝"],
          deadlineHours: 168, role: "approval",
        });
      } else {
        this.setStage(a.ticket_id, "ready");
      }
      if (this.getTicket(a.ticket_id)?.kind === "triage" && data.result) {
        // 排障票:报告必须过证据链铁律。解析不了=不结构化,留痕不入库。
        try {
          this.reportJsonSet(a.ticket_id, JSON.parse(data.result));
        } catch {
          this.emit("triage.report_unstructured", `ticket:${a.ticket_id}`, {});
        }
      }
      this.db.prepare("INSERT INTO effects(kind,payload,status,next_ts) VALUES(?,?,?,?)")
        .run("deliver_report", JSON.stringify({ ticketId: a.ticket_id, assignmentId }), "pending", now());
    } else {
      this.setStage(a.ticket_id, "failed", data.error ?? "assignment failed");
    }
  }

  startLoop(ms = 400): void {
    this.timer ??= setInterval(() => this.tick(), ms);
  }

  stopLoop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Crash recovery: effects stuck in running and assignments never finished
   * are re-queued so their side effects replay exactly once more.
   */
  recoverOnBoot(): number {
    this.db.prepare("UPDATE effects SET status='pending', next_ts=? WHERE status='running'").run(now());
    // 修复:external 票的崩溃恢复归 recoverExecLeases(租约过期回收/attempt++),本地重放绝不掺和。
    // 自愈:旧库可能给 external 派遣排过 launch_worker——见到即作废。
    this.db.prepare(`UPDATE effects SET status='done', last_error='cancelled: external ticket' WHERE kind='launch_worker' AND status IN ('pending','running')
      AND json_extract(payload,'$.assignmentId') IN (SELECT a.id FROM assignment a JOIN ticket t ON t.id=a.ticket_id WHERE t.exec_hint='external')`).run();
    return this.recoverLocalAssignments();
  }

  /** 会话目录热度:最新文件 mtime 在 60s 内=可能有孤儿 pi 还在写(中危#10)——冷却后再重派,避免双进程写同一 session。 */
  private sessionHot(sessionDir: string | null): boolean {
    if (!sessionDir) return false;
    try {
      let newest = 0;
      for (const name of readdirSync(sessionDir)) {
        const m = statSync(join(sessionDir, name)).mtimeMs;
        if (m > newest) newest = m;
      }
      return newest > 0 && Date.now() - newest < 60_000;
    } catch {
      return false;
    }
  }

  /** 本地派遣恢复(boot 与 tick 共用,幂等):running 孤儿冷却后转 pending 重派;pending 缺 launch 补队。 */
  recoverLocalAssignments(): number {
    const stale = typedAll<{ id: string; ticket_id: string; status: string; session_dir: string | null }>(
      this.db.prepare(`SELECT a.id, a.ticket_id, a.status, a.session_dir FROM assignment a JOIN ticket t ON t.id = a.ticket_id
        WHERE a.status IN ('running','pending') AND (t.exec_hint IS NULL OR t.exec_hint NOT IN ('external','human'))`),
    );
    let n = 0;
    for (const a of stale) {
      if (a.status === "running" && this.sessionHot(a.session_dir)) continue; // 孤儿还热:等冷却,下轮 tick 再来(不计回收)
      n++; // 口径=本地滞留派遣数(与旧 recoverOnBoot 返回值一致)
      const due = typed<{ id: number }>(
        this.db.prepare(`SELECT id FROM effects WHERE kind='launch_worker' AND status IN ('pending','running') AND json_extract(payload,'$.assignmentId')=?`),
        a.id,
      );
      if (a.status === "running") {
        this.db.prepare("UPDATE assignment SET status='pending', error=COALESCE(error,'')||? WHERE id=?")
          .run(" [recovered after restart]", a.id);
      } else if (due) {
        continue; // pending 且 launch 已在队:不重复动作(tick 幂等的关键)
      }
      if (!due) this.addEffect("launch_worker", { assignmentId: a.id, ticketId: a.ticket_id });
      this.emit("assignment.recovered", `assignment:${a.id}`, {});
    }
    return n;
  }

  tick(): void {
    this.recoverExecLeases();
    this.recoverLocalAssignments();
    this.recoverHumanTimeouts();
    const due = typedAll<EffectRow>(
      this.db.prepare("SELECT id,kind,payload,attempts FROM effects WHERE status='pending' AND next_ts<=? ORDER BY id LIMIT 8"),
      now(),
    );
    for (const row of due) {
      const claimed = this.db.prepare("UPDATE effects SET status='running', attempts=attempts+1 WHERE id=? AND status='pending'").run(row.id);
      if (Number(claimed.changes) === 0) continue;
      const handler = this.handlers.get(row.kind);
      if (!handler) {
        this.db.prepare("UPDATE effects SET status='failed', last_error=? WHERE id=?").run(`no handler for ${row.kind}`, row.id);
        continue;
      }
      Promise.resolve()
        .then(() => handler(JSON.parse(row.payload) as Record<string, unknown>))
        .then(() => this.db.prepare("UPDATE effects SET status='done', last_error=NULL WHERE id=?").run(row.id))
        .catch((err: unknown) => {
          const busy = err instanceof BusyError;
          const backoffMs = busy ? 2000 : Math.min(2 ** Math.min(row.attempts + 1, 5) * 1000, 60_000);
          this.db.prepare("UPDATE effects SET status='pending', next_ts=?, last_error=? WHERE id=?")
            .run(new Date(Date.now() + backoffMs).toISOString(), String((err as Error)?.message ?? err), row.id);
        });
    }
  }

  // ------- 预算(M9) -------

  /** 本地日切口的累计成本(元)。ts 存 UTC ISO,lexicographic 比较成立。 */
  dayCost(user: string): number {
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const row = typed<{ c: number }>(this.db.prepare("SELECT COALESCE(SUM(cost),0) AS c FROM usage_ledger WHERE user=? AND ts>=?"), user, start);
    return row?.c ?? 0;
  }

  /**
   * 软预算报警,每人每天至多一条(domain_events 即去重状态,零新表)。
   * 返回是否刚发出(调用方据此打日志)。
   */
  maybeSoftBudget(user: string, softCny: number): boolean {
    if (!(softCny > 0) || this.dayCost(user) < softCny) return false;
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const seen = typed<{ n: number }>(
      this.db.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE type='budget.soft' AND subject=? AND ts>=?"),
      `user:${user}`, start,
    );
    if ((seen?.n ?? 0) > 0) return false;
    this.emit("budget.soft", `user:${user}`, { used: Number(this.dayCost(user).toFixed(4)), soft: softCny });
    return true;
  }

  // ------- trigger queue(M8:主动事件驱动 + 两级过滤) -------

  /**
   * 外部事件入队等 Router 注意。key 去重:同 key 尚在 pending、或自 `sameSince`
   * 以来已处理过(=watchdog 的"同一进展点只报警一次")即吞掉。
   */
  addTrigger(input: { source: string; kind: string; text: string; key?: string; sameSince?: string }): { triggerId: string; deduped: boolean } {
    if (input.key) {
      const dup = typed<{ id: string }>(
        this.db.prepare("SELECT id FROM trigger_queue WHERE key=? AND (status='pending' OR ts>=?)"),
        input.key,
        input.sameSince ?? new Date(Date.now() - 300_000).toISOString(),
      );
      if (dup) return { triggerId: dup.id, deduped: true };
    }
    const triggerId = uid("evt");
    this.db.prepare("INSERT INTO trigger_queue(id,ts,source,kind,key,text,status) VALUES(?,?,?,?,?,?,?)")
      .run(triggerId, now(), input.source, input.kind, input.key ?? null, input.text, "pending");
    this.emit("trigger.enqueued", `evt:${triggerId}`, { source: input.source, kind: input.kind });
    return { triggerId, deduped: false };
  }

  triageTrigger(id: string, status: "ignored" | "routed" | "failed", verdict: string, verdictBy: string, ticketId?: string): void {
    this.db.prepare("UPDATE trigger_queue SET status=?, verdict=?, verdict_by=?, ticket_id=? WHERE id=?")
      .run(status, verdict.slice(0, 400), verdictBy, ticketId ?? null, id);
    this.emit("trigger.triaged", `evt:${id}`, { status, verdict_by: verdictBy, ticket: ticketId ?? null });
  }

  /** 瞬时失败(如 gw 抖动)退回 pending 带退避,事件不丢。 */
  retryTrigger(id: string, afterMs: number): void {
    this.db.prepare("UPDATE trigger_queue SET next_ts=? WHERE id=?").run(new Date(Date.now() + afterMs).toISOString(), id);
  }

  // ------- 拉取面(M11:外部执行体 poll/claim/heartbeat/report,§32) -------

  /** 未声明能力的任务按最小集(fail-closed,§32.2)。 */
  static readonly MIN_CAPS = ["model.local"];
  static readonly LEASE_TTL_MS = 900_000;
  static readonly MAX_ATTEMPTS = 3;

  /**
   * ExecRegistry 名册(`<stateDir>/executors.json`,热读):裸数组或 `{ stale_after_s?, executors: [...] }`。
   * 条目 `{ id, caps, enabled?, max_parallel?, owner?, kind? }`——名册是名册不是调度器。
   * `stale_after_s`:last_seen 超窗视为不可用(02 单健康降级);未声明不降级。
   * `owner`:归属硬闸(02 单)——只接 person 相符的票(person=user 前段)。
   * 文件缺失/坏=空名册=闸门关闭(维持 queued,由 poll/claim 当场校验兜底)。
   */
  registry(): { defs: ExecDef[]; staleAfterS: number | null } {
    try {
      const raw = JSON.parse(readFileSync(join(this.stateDir, "executors.json"), "utf8")) as unknown;
      const arr = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as { executors?: unknown }).executors)
          ? (raw as { executors: unknown[] }).executors
          : null;
      if (!arr) return { defs: [], staleAfterS: null };
      const top = !Array.isArray(raw) ? (raw as { stale_after_s?: unknown }) : {};
      const defs = arr
        .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
        .filter((e) => typeof e.id === "string" && Array.isArray(e.caps))
        .map((e) => ({
          id: String(e.id),
          caps: (e.caps as unknown[]).map(String),
          enabled: e.enabled !== false,
          max_parallel: typeof e.max_parallel === "number" ? e.max_parallel : undefined,
          owner: typeof e.owner === "string" ? e.owner : undefined,
        }));
      return { defs, staleAfterS: typeof top.stale_after_s === "number" && top.stale_after_s > 0 ? top.stale_after_s : null };
    } catch {
      return { defs: [], staleAfterS: null };
    }
  }

  executors(): ExecDef[] {
    return this.registry().defs;
  }

  /** last_seen 超窗=过期集;从未露面(无健康行)不算过期——新执行体随时可出现。 */
  private staleIds(staleAfterS: number | null): Set<string> {
    if (staleAfterS === null) return new Set();
    const cutoff = new Date(Date.now() - staleAfterS * 1000).toISOString();
    return new Set(typedAll<{ executor: string }>(
      this.db.prepare("SELECT executor FROM exec_health WHERE last_seen < ?"), cutoff).map((r) => r.executor));
  }

  /** owner 硬闸:无 owner=不限;票无主时对 owner 限定执行体不放行(fail-closed)。 */
  private static ownerOk(def: ExecDef | undefined, user: string | null): boolean {
    if (!def?.owner) return true;
    if (!user) return false;
    return def.owner === user || def.owner === user.split("@")[0];
  }

  private touchHealth(executor: string): void {
    this.db.prepare("INSERT INTO exec_health(executor,last_seen) VALUES(?,?) ON CONFLICT(executor) DO UPDATE SET last_seen=excluded.last_seen")
      .run(executor, now());
  }

  private declaredCaps(ticket: TicketRow): string[] {
    if (!ticket.caps) return Engine.MIN_CAPS;
    try {
      const arr = JSON.parse(ticket.caps) as unknown;
      return Array.isArray(arr) && arr.length ? arr.map(String) : Engine.MIN_CAPS;
    } catch {
      return Engine.MIN_CAPS;
    }
  }

  /** 可领任务=external 且 queued/waiting_exec 且无有效租约,且执行体能力 ⊇ 任务声明(双 fail-closed)。 */
  execPoll(executorCaps: string[], limit = 5, executor?: string): { ticket_id: string; title: string; brief: string; caps: string[]; attempt: number }[] {
    if (!executorCaps.length) return [];
    if (executor) this.touchHealth(executor);
    const rows = typedAll<TicketRow>(this.db.prepare(`
      SELECT t.* FROM ticket t
      WHERE t.exec_hint='external' AND t.stage IN ('queued','waiting_exec')
        AND NOT EXISTS (SELECT 1 FROM exec_leases l WHERE l.ticket_id=t.id AND l.status='active' AND l.expires_ts>?)
      ORDER BY t.created_ts LIMIT 50`), now());
    const out: { ticket_id: string; title: string; brief: string; caps: string[]; attempt: number }[] = [];
    const self = executor ? this.executors().find((e) => e.id === executor) : undefined;
    for (const t of rows) {
      const need = this.declaredCaps(t);
      if (need.every((c) => executorCaps.includes(c))) {
        if (!Engine.ownerOk(self, t.user)) continue; // owner 硬闸:别人的票不进本执行体可领清单(也不触发解锁)
        if (t.stage === "waiting_exec") {
          this.setStage(t.id, "queued", "capable executor appeared");
          this.emit("exec.resumed", `ticket:${t.id}`, { executor: executor ?? "anon" });
        }
        out.push({ ticket_id: t.id, title: t.title, brief: t.brief, caps: need, attempt: t.exec_attempts });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /** 单行 CAS:并发双 claim 恰好一成功,其余 409(taken)。disabled/stale/forbidden(busy)=名册硬闸。 */
  execClaim(executor: string, ticketId: string, executorCaps: string[], ttlMs = Engine.LEASE_TTL_MS):
    { ok: true; leaseId: string; expiresAt: string } | { ok: false; conflict: "no_ticket" | "stage" | "taken" | "caps" | "disabled" | "busy" | "stale" | "forbidden" } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const t = this.getTicket(ticketId);
      if (!t || t.exec_hint !== "external") {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "no_ticket" };
      }
      const held = typed<{ id: string }>(
        this.db.prepare("SELECT id FROM exec_leases WHERE ticket_id=? AND status='active' AND expires_ts>?"), ticketId, now());
      if (held) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "taken" };
      }
      if (t.stage !== "queued" && t.stage !== "waiting_exec") {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "stage" };
      }
      const need = this.declaredCaps(t);
      if (!executorCaps.length || !need.every((c) => executorCaps.includes(c))) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "caps" };
      }
      const def = this.executors().find((e) => e.id === executor);
      // fail-closed(中危#10):名册非空且自报名字不在册=非法执行体直接拒——否则 owner/禁用/并发硬闸全被绕过。
      const allExecs = this.executors();
      if (allExecs.length && !allExecs.some((e) => e.id === executor)) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "disabled" };
      }
      if (def && def.enabled === false) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "disabled" };
      }
      if (def && this.staleIds(this.registry().staleAfterS).has(executor)) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "stale" };
      }
      if (!Engine.ownerOk(def, t.user)) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "forbidden" };
      }
      if (def?.max_parallel !== undefined) {
        const active = typed<{ n: number }>(
          this.db.prepare("SELECT COUNT(*) AS n FROM exec_leases WHERE executor=? AND status='active' AND expires_ts>?"), executor, now());
        if ((active?.n ?? 0) >= def.max_parallel) {
          this.db.exec("ROLLBACK");
          return { ok: false, conflict: "busy" };
        }
      }
      this.touchHealth(executor);
      const leaseId = uid("lse");
      const assignmentId = uid("asg");
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();
      this.db.prepare("INSERT INTO assignment(id,ticket_id,created_ts,started_ts,status,cwd) VALUES(?,?,?,?,?,?)")
        .run(assignmentId, ticketId, now(), now(), "running", `external:${executor}`);
      this.db.prepare("INSERT INTO exec_leases(id,ticket_id,executor,created_ts,expires_ts,assignment_id,status) VALUES(?,?,?,?,?,?,?)")
        .run(leaseId, ticketId, executor, now(), expiresAt, assignmentId, "active");
      this.db.exec("COMMIT");
      this.setStage(ticketId, "working", `claimed by ${executor}`);
      this.emit("exec.claimed", `ticket:${ticketId}`, { executor, lease: leaseId });
      return { ok: true, leaseId, expiresAt };
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch { /* outer caller surfaces */ }
      throw e;
    }
  }

  execHeartbeat(leaseId: string, ttlMs = Engine.LEASE_TTL_MS): { ok: true; expiresAt: string } | { ok: false; gone: true } {
    const l = typed<{ id: string; ticket_id: string; executor: string; assignment_id: string | null; status: string; expires_ts: string }>(
      this.db.prepare("SELECT * FROM exec_leases WHERE id=?"), leaseId);
    if (!l || l.status !== "active") return { ok: false, gone: true };
    if (l.expires_ts <= now()) {
      this.reclaimLease(l); // 心跳撞见过期=同一回收路径(attempt++/回 queued),不得只标状态
      return { ok: false, gone: true };
    }
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db.prepare("UPDATE exec_leases SET expires_ts=? WHERE id=?").run(expiresAt, leaseId);
    return { ok: true, expiresAt };
  }

  /** 迟到回写(租约过期/已消费/未知)一律拒绝并留痕——已重新派发的票不得被旧结果覆盖。 */
  execReport(leaseId: string, ok: boolean, data: { result?: string; error?: string; usage?: { tokens_in?: number; tokens_out?: number; cost?: number } }):
    { ok: true } | { ok: false; rejected: "late" } {
    const l = typed<{ id: string; ticket_id: string; executor: string; assignment_id: string | null; status: string; expires_ts: string; created_ts: string }>(
      this.db.prepare("SELECT * FROM exec_leases WHERE id=?"), leaseId);
    if (!l || l.status !== "active" || l.expires_ts <= now()) {
      this.emit("exec.late_report", `ticket:${l?.ticket_id ?? "unknown"}`, { lease: leaseId, reason: l ? l.status : "unknown_lease" });
      return { ok: false, rejected: "late" };
    }
    // 原子收口(issue#9 P3):先落终态与台账、最后置 consumed——中途抛错整体回滚,租约仍在,
    // 由 watchdog 回收路径一致接手;绝不留「票卡 working 且无租约」的半态。
    const t = this.getTicket(l.ticket_id);
    this.db.exec("BEGIN");
    try {
      if (l.assignment_id) {
        this.finishAssignment(l.assignment_id, ok, {
          result: data.result,
          error: data.error,
          tokensIn: data.usage?.tokens_in ?? 0,
          tokensOut: data.usage?.tokens_out ?? 0,
          cost: data.usage?.cost ?? 0,
        });
      }
      if (data.usage) {
        this.recordLedger({
          gw_request_id: leaseId, ts: now(), user: t?.user ?? null, channel: "exec", purpose: "exec.external",
          ticket: l.ticket_id, assignment: l.assignment_id, provider: l.executor, model_id: null, model_class: null,
          tokens_in: data.usage.tokens_in ?? 0, tokens_out: data.usage.tokens_out ?? 0, cache_read: 0, reasoning: 0,
          transport: "external", status: ok ? "ok" : "error",
          latency_ms: Math.max(0, Date.now() - Date.parse(l.created_ts)), http_status: null, cost: data.usage.cost ?? 0,
          basis: "reported_external",
        });
      }
      this.db.prepare("UPDATE exec_leases SET status='consumed' WHERE id=?").run(leaseId);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.emit("exec.reported", `ticket:${l.ticket_id}`, { executor: l.executor, ok, basis: data.usage ? "reported_external" : "none" });
    return { ok: true };
  }

  /** watchdog:过期租约回收(assignment 记失败、attempt++、回 queued);attempt 到顶弃单。tick 内周期跑。 */
  recoverExecLeases(): number {
    const due = typedAll<{ id: string; ticket_id: string; executor: string; assignment_id: string | null }>(
      this.db.prepare("SELECT id, ticket_id, executor, assignment_id FROM exec_leases WHERE status='active' AND expires_ts<=?"), now());
    for (const l of due) this.reclaimLease(l);
    return due.length;
  }

  private reclaimLease(l: { id: string; ticket_id: string; executor: string; assignment_id: string | null }): void {
    this.db.prepare("UPDATE exec_leases SET status='expired' WHERE id=?").run(l.id);
    if (l.assignment_id) {
      this.db.prepare("UPDATE assignment SET status='failed', ended_ts=?, error='lease expired' WHERE id=? AND status='running'")
        .run(now(), l.assignment_id);
    }
    const t = this.getTicket(l.ticket_id);
    const attempts = (t?.exec_attempts ?? 0) + 1;
    this.db.prepare("UPDATE ticket SET exec_attempts=?, updated_ts=? WHERE id=?").run(attempts, now(), l.ticket_id);
    if (attempts >= Engine.MAX_ATTEMPTS) {
      this.setStage(l.ticket_id, "failed", "external executor abandoned");
      this.emit("exec.abandoned", `ticket:${l.ticket_id}`, { attempts, executor: l.executor });
    } else {
      this.setStage(l.ticket_id, "queued", `lease reclaimed (attempt ${attempts})`);
      this.emit("exec.lease_reclaimed", `ticket:${l.ticket_id}`, { lease: l.id, attempt: attempts });
    }
  }

  pendingTriggers(limit = 8): TriggerQueueRow[] {
    return typedAll<TriggerQueueRow>(
      this.db.prepare("SELECT * FROM trigger_queue WHERE status='pending' AND (next_ts IS NULL OR next_ts<=?) ORDER BY id LIMIT ?"),
      now(), limit,
    );
  }

  listTriggers(limit = 30): TriggerQueueRow[] {
    return typedAll<TriggerQueueRow>(this.db.prepare("SELECT * FROM trigger_queue ORDER BY ts DESC, id DESC LIMIT ?"), limit);
  }

  /**
   * Watchdog 信号:running 中的 assignment,以 session JSONL 最新 mtime 为进展证据
   * (agent 每轮写会话文件;长时间停更 = 卡死/挂等的可疑信号)。started_ts 兜底。
   */
  stalledAssignments(stallMs: number): { id: string; ticket_id: string; title: string; started_ts: string; progress_ts: string; stall_ms: number }[] {
    if (!(stallMs > 0)) return [];
    const rows = typedAll<{ id: string; started_ts: string | null; session_dir: string | null; ticket_id: string; title: string }>(
      this.db.prepare("SELECT a.id,a.started_ts,a.session_dir,a.ticket_id,t.title FROM assignment a JOIN ticket t ON t.id=a.ticket_id WHERE a.status='running'"),
    );
    const out: { id: string; ticket_id: string; title: string; started_ts: string; progress_ts: string; stall_ms: number }[] = [];
    for (const a of rows) {
      let prog = Date.parse(a.started_ts ?? now());
      if (a.session_dir && existsSync(a.session_dir)) {
        for (const f of readdirSync(a.session_dir)) {
          try {
            const m = statSync(join(a.session_dir, f)).mtimeMs;
            if (m > prog) prog = m;
          } catch {
            /* raced delete: ignore */
          }
        }
      }
      const stall = Date.now() - prog;
      if (stall >= stallMs) out.push({ id: a.id, ticket_id: a.ticket_id, title: a.title, started_ts: a.started_ts ?? "", progress_ts: new Date(prog).toISOString(), stall_ms: stall });
    }
    return out;
  }

  // ------- 排障链(M12:report_json 铁律 / 票级硬顶 / 人回合,§36) -------

  /** 结构化报告落库:无证据 claim 由 sanitizeReport 降级进 pending(宿主铁律)。 */
  reportJsonSet(ticketId: string, raw: unknown): { ok: boolean; demoted: number; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, demoted: 0, error: "no ticket" };
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, demoted: 0, error: "report must be an object" };
    const { clean, demoted } = sanitizeReport(raw as Record<string, unknown>);
    this.db.prepare("UPDATE ticket SET report_json=?, updated_ts=? WHERE id=?").run(JSON.stringify(clean), now(), ticketId);
    if (demoted > 0) this.emit("triage.demoted", `ticket:${ticketId}`, { demoted });
    return { ok: true, demoted };
  }

  /** 票级硬顶=达顶即拒下一笔(M9 同款语义):超限返回拒因,未超 null。票面账(settled+外报)全计入。 */
  ticketOverBudget(ticketId: string): string | null {
    const t = this.getTicket(ticketId);
    if (!t || (t.budget_calls === null && t.budget_tokens === null)) return null;
    const { calls, tokens } = this.ticketUsage(ticketId);
    if (t.budget_calls !== null && calls >= t.budget_calls) return `票级调用上限耗尽:${calls} ≥ ${t.budget_calls}`;
    if (t.budget_tokens !== null && tokens >= t.budget_tokens) return `票级 token 上限耗尽:${tokens} ≥ ${t.budget_tokens}`;
    return null;
  }

  /** 本票台账权威计数(宿主裁决用:calls/tokens 不信任模型自报)。 */
  ticketUsage(ticketId: string): { calls: number; tokens: number } {
    const agg = typed<{ calls: number; tokens: number }>(
      this.db.prepare("SELECT COUNT(*) AS calls, COALESCE(SUM(COALESCE(tokens_in,0)+COALESCE(tokens_out,0)),0) AS tokens FROM usage_ledger WHERE ticket=?"), ticketId);
    return { calls: agg?.calls ?? 0, tokens: agg?.tokens ?? 0 };
  }

  /**
   * 自我进化候选(§47.2):同类第 n 次出现才提名——事前询问只在计数命中时,不打扰。
   * 计数=trigger_queue 该 kind 全量;命中即发域事件,候选走 trigger 全链(L2 验收)。
   */
  selfdevTick(kind: string, everyN: number): { due: boolean; count: number } {
    const agg = typed<{ c: number }>(this.db.prepare("SELECT COUNT(*) AS c FROM trigger_queue WHERE kind=?"), kind);
    const count = agg?.c ?? 0;
    const due = candidateDue(count, everyN);
    if (due) this.emit("selfdev.candidate", `kind:${kind}`, { kind, count, everyN });
    return { due, count };
  }

  /**
   * 窄接口(§46):公司审批单创建——模板注册表 <stateDir>/approval-templates.json(host 侧校验,
   * 字段枚举/必填 fail-closed,越界即拒);成功=入 effects(create_approval,公司集成插件注册
   * handler 消费)+域事件。模型只递参,不认识字段语义。
   */
  approvalCreate(templateId: string, fields: Record<string, string>, who: { user?: string; channel?: string; person?: string }): { ok: boolean; ref?: string; error?: string } {
    type Tpl = { fields: Record<string, { required?: boolean; enum?: string[] }> };
    let reg: Record<string, Tpl>;
    try {
      reg = JSON.parse(readFileSync(join(this.stateDir, "approval-templates.json"), "utf8")) as Record<string, Tpl>;
    } catch {
      return { ok: false, error: "无审批模板注册表(approval-templates.json)" };
    }
    const tpl = reg[templateId];
    if (!tpl) return { ok: false, error: `未知模板: ${templateId}` };
    for (const [k, spec] of Object.entries(tpl.fields)) {
      if (spec.required && !(k in fields)) return { ok: false, error: `缺必填字段: ${k}` };
    }
    for (const [k, v] of Object.entries(fields)) {
      const spec = tpl.fields[k];
      if (!spec) return { ok: false, error: `未知字段: ${k}` };
      if (spec.enum && !spec.enum.includes(v)) return { ok: false, error: `字段 ${k} 值越界: ${v}` };
    }
    const ref = uid("apr");
    // 确定性键由 addEffect 统一派生(create_approval:<模板>:hash12(字段+人))——重放/重试不重复开单。
    this.addEffect("create_approval", { ref, template_id: templateId, fields, user: who.user ?? null, channel: who.channel ?? null, person: who.person ?? null });
    this.emit("approval.created", `apr:${ref}`, { template_id: templateId, user: who.user ?? null });
    return { ok: true, ref };
  }

  /** 人回合(§32.5):反问必须给候选(开放式追问装载即拒),默认=首个候选,超时 assumed。 */
  askHuman(ticketId: string, q: { question: string; options: string[]; defaultOption?: string; deadlineHours?: number; role?: "approval" }): { ok: boolean; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "no ticket" };
    const options = q.options.slice(0, 6).map(String);
    if (options.length === 0) return { ok: false, error: "必须给候选选项(不做开放式追问)" };
    const stack = this.humanStack(t);
    stack.push({
      question: q.question.slice(0, 500), options, role: q.role,
      default: options.includes(q.defaultOption ?? "") ? q.defaultOption! : options[0]!,
      asked_ts: now(), deadline_ts: new Date(Date.now() + (q.deadlineHours ?? 72) * 3_600_000).toISOString(), answer: null,
    });
    this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), ticketId);
    this.setStage(ticketId, "waiting_human", q.question.slice(0, 80));
    this.emit("human.requested", `ticket:${ticketId}`, { options: options.length, seq: stack.length });
    return { ok: true };
  }

  replyHuman(ticketId: string, choice: string): { ok: boolean; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "no ticket" };
    if (t.stage !== "waiting_human") return { ok: false, error: "票不在人回合" };
    const stack = this.humanStack(t);
    let open = -1;
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].answer === null) { open = i; break; }
    if (open < 0) return { ok: false, error: "无待答人回合" };
    const item = stack[open]!;
    if (item.options === null) {
      // human 执行体票:自由文本回执即交付,无候选限制(不得为空)。
      if (!choice.trim()) return { ok: false, error: "自由回执不能为空" };
    } else if (!item.options.includes(choice)) {
      return { ok: false, error: "choice 必须是给出的候选之一" };
    }
    item.answer = choice;
    item.answer_ts = now();
    this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), ticketId);
    this.emit("human.answered", `ticket:${ticketId}`, { choice: choice.slice(0, 200), seq: open + 1 });
    if (item.role === "approval") {
      // M18 不可逆档人批(§46):批准=建执行派遣重跑(计划随票面);拒绝=收口不留尾巴。
      if (choice === "批准执行") {
        this.db.prepare("UPDATE ticket SET dryrun='approved' WHERE id=?").run(ticketId);
        const aid = uid("asg");
        this.db.prepare("INSERT INTO assignment(id,ticket_id,created_ts,status) VALUES(?,?,?,?)").run(aid, ticketId, now(), "pending");
        this.addEffect("launch_worker", { assignmentId: aid, ticketId });
        this.setStage(ticketId, "queued", "dry-run approved → 执行");
      } else {
        this.db.prepare("UPDATE ticket SET dryrun='rejected' WHERE id=?").run(ticketId);
        this.setStage(ticketId, "ended", "dry-run rejected");
      }
    } else if (t.exec_hint === "human") {
      // 人执行即动作本体:回执=交付,票收口(不经 worker,零模型成本)。
      this.db.prepare("UPDATE ticket SET report=?, updated_ts=? WHERE id=?").run(choice, now(), ticketId);
      this.setStage(ticketId, "ended", "human executor done");
    } else {
      this.setStage(ticketId, "working", `human: ${choice}`);
    }
    return { ok: true };
  }

  private humanStack(t: TicketRow): { question: string; options: string[] | null; default: string | null; asked_ts: string; deadline_ts: string; answer: string | null; answer_ts?: string; assumed?: boolean; role?: string }[] {
    if (!t.human) return [];
    try {
      const a: unknown = JSON.parse(t.human);
      return Array.isArray(a) ? a as ReturnType<Engine["humanStack"]> : [];
    } catch {
      return [];
    }
  }

  /** 超时人回合:按默认选项继续并标 assumed,不死等(§36 反问超限同款语义)。tick 周期调用。 */
  recoverHumanTimeouts(): number {
    const due = typedAll<TicketRow>(this.db.prepare("SELECT * FROM ticket WHERE stage='waiting_human'"));
    let n = 0;
    for (const t of due) {
      const stack = this.humanStack(t);
      let open = -1;
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i].answer === null) { open = i; break; }
      if (open < 0 || stack[open]!.deadline_ts > now()) continue;
      const item = stack[open]!;
      if (item.options === null) {
        // human 执行体票超时:不能替人"假设已做完"——failed 升级,人来处置。
        item.assumed = true;
        this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), t.id);
        this.setStage(t.id, "failed", "human executor 超时无人回执");
        this.emit("human.timeout", `ticket:${t.id}`, { seq: open + 1, unattended: true });
        n++;
        continue;
      }
      if (item.role === "approval") {
        // 不可逆动作不允许超时自动批准(fail-closed):按拒绝收口,留 assumed 痕。
        item.answer = "拒绝";
        item.assumed = true;
        item.answer_ts = now();
        this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), t.id);
        this.db.prepare("UPDATE ticket SET dryrun='rejected' WHERE id=?").run(t.id);
        this.setStage(t.id, "ended", "dry-run approval timeout → 拒绝(fail-closed)");
        this.emit("human.timeout", `ticket:${t.id}`, { seq: open + 1, assumed: true });
        n++;
        continue;
      }
      item.answer = item.default;
      item.assumed = true;
      item.answer_ts = now();
      this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), t.id);
      this.setStage(t.id, "working", "human timeout → 默认选项(assumed)");
      this.emit("human.timeout", `ticket:${t.id}`, { choice: item.answer, seq: open + 1 });
      n++;
    }
    return n;
  }

  // ------- 身份基座(M14,§33.2):identity ↔ person 多对一;认领=一次性 code,解绑=revoked -------

  /** person id 白名单:入库前必过(auto-project 的 sub 也要 sanitize)。 */
  static readonly PERSON_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

  /** 渠道入站登记:未知身份落账(可见性降权归检索/呈现侧),返回是否新身份。 */
  identityNote(provider: string, externalId: string, note?: string): boolean {
    const r = this.db.prepare("INSERT OR IGNORE INTO identity(provider,external_id,note) VALUES(?,?,?)")
      .run(provider, externalId, note ?? null);
    return Number(r.changes) > 0;
  }

  /** 有效映射 → person id;未映射/已解绑一律 null(fail-closed,不做模糊匹配)。 */
  resolvePerson(provider: string, externalId: string): string | null {
    const row = typed<{ person_id: string | null }>(
      this.db.prepare("SELECT person_id FROM identity WHERE provider=? AND external_id=? AND revoked_ts IS NULL"),
      provider, externalId);
    return row?.person_id ?? null;
  }

  pendingIdentities(): { provider: string; external_id: string; note: string | null }[] {
    return typedAll<{ provider: string; external_id: string; note: string | null }>(this.db.prepare(
      "SELECT provider,external_id,note FROM identity WHERE person_id IS NULL AND revoked_ts IS NULL ORDER BY rowid DESC LIMIT 200"));
  }

  identities(): { provider: string; external_id: string; person_id: string | null; claimed_ts: string | null; revoked_ts: string | null }[] {
    return typedAll<{ provider: string; external_id: string; person_id: string | null; claimed_ts: string | null; revoked_ts: string | null }>(this.db.prepare("SELECT provider,external_id,person_id,claimed_ts,revoked_ts FROM identity ORDER BY provider,external_id"));
  }

  persons(): { id: string; display: string | null; role: string }[] {
    return typedAll<{ id: string; display: string | null; role: string }>(this.db.prepare("SELECT id,display,role FROM person ORDER BY id"));
  }

  ensurePerson(id: string, display?: string, role = "user"): { ok: boolean; error?: string } {
    if (!Engine.PERSON_ID_RE.test(id)) return { ok: false, error: `person id 不合白名单(小写字母开头,[a-z0-9._-],≤32):${id}` };
    this.db.prepare("INSERT OR IGNORE INTO person(id,display,role,created_ts) VALUES(?,?,?,?)").run(id, display ?? id, role, now());
    return { ok: true };
  }

  /** 认领码:一次性、10 分钟;重发即废旧码——同一身份同时至多一个有效码。8 hex=32bit:10 分钟窗+单码在效,暴力余地有限;放宽有效期需同步加宽位数(issue#9 P3)。 */
  claimIssue(provider: string, externalId: string): { code: string; expiresTs: string } {
    this.db.prepare("DELETE FROM claim_code WHERE provider=? AND external_id=? AND used_ts IS NULL").run(provider, externalId);
    const code = randomBytes(4).toString("hex").toUpperCase();
    const expiresTs = new Date(Date.now() + 10 * 60_000).toISOString();
    this.db.prepare("INSERT INTO claim_code(code,provider,external_id,created_ts,expires_ts) VALUES(?,?,?,?,?)")
      .run(code, provider, externalId, now(), expiresTs);
    this.emit("identity.claim_issued", `identity:${provider}:${externalId}`, { expires: expiresTs });
    return { code, expiresTs };
  }

  /** 绑码:验码(未用过+未过期)→ person 自动建立 → 绑定 + `identity.claim` 留痕。 */
  claimBind(code: string, personId: string): { ok: boolean; error?: string } {
    if (!Engine.PERSON_ID_RE.test(personId)) return { ok: false, error: `person id 不合白名单:${personId}` };
    const row = typed<{ provider: string; external_id: string; expires_ts: string; used_ts: string | null }>(
      this.db.prepare("SELECT provider,external_id,expires_ts,used_ts FROM claim_code WHERE code=?"), code.trim().toUpperCase());
    if (!row) return { ok: false, error: "认领码不存在" };
    if (row.used_ts) return { ok: false, error: "认领码已使用(一次性)" };
    if (row.expires_ts < now()) return { ok: false, error: "认领码已过期,请重新生成" };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR IGNORE INTO person(id,display,role,created_ts) VALUES(?,?,?,?)").run(personId, personId, "user", now());
      this.db.prepare("INSERT OR IGNORE INTO identity(provider,external_id) VALUES(?,?)").run(row.provider, row.external_id);
      this.db.prepare("UPDATE identity SET person_id=?, claimed_ts=?, revoked_ts=NULL WHERE provider=? AND external_id=?")
        .run(personId, now(), row.provider, row.external_id);
      this.db.prepare("UPDATE claim_code SET used_ts=? WHERE code=?").run(now(), code.trim().toUpperCase());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.emit("identity.claim", `identity:${row.provider}:${row.external_id}`, { person: personId });
    return { ok: true };
  }

  /** 解绑:置 revoked_ts 不删行(审计可溯),事件留痕。 */
  revokeIdentity(provider: string, externalId: string): { ok: boolean; error?: string } {
    const r = this.db.prepare("UPDATE identity SET person_id=NULL, revoked_ts=? WHERE provider=? AND external_id=? AND person_id IS NOT NULL")
      .run(now(), provider, externalId);
    if (Number(r.changes) === 0) return { ok: false, error: "该身份本就未绑定" };
    this.emit("identity.revoke", `identity:${provider}:${externalId}`, {});
    return { ok: true };
  }

  /**
   * OAuth sub → Principal 身份(auto-project 仅在调用方明确允许时发生)。
   * 命中映射 → person(角色 admin→admin 否则 chat);未命中且允许自动建 → `oid-<sha1前8>` sanitize 建 person;
   * 都不满足 → null(由闸回落为 `oauth:<sub>` 降权身份,不拒绝对话但无委托人)。
   */
  oauthPerson(sub: string, autoProject: boolean): { user: string; scope: "chat" | "admin" } | null {
    const mapped = this.resolvePerson("oauth", sub);
    if (mapped) {
      const p = typed<{ role: string }>(this.db.prepare("SELECT role FROM person WHERE id=?"), mapped);
      return { user: mapped, scope: p?.role === "admin" ? "admin" : "chat" };
    }
    if (!autoProject) return null;
    const slug = sub.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 24);
    const pid = (`oid-${slug}-${createHash("sha1").update(sub).digest("hex").slice(0, 8)}`).slice(0, 32);
    this.db.prepare("INSERT OR IGNORE INTO person(id,display,role,created_ts) VALUES(?,?,?,?)").run(pid, sub, "user", now());
    this.db.prepare("INSERT INTO identity(provider,external_id,person_id,claimed_ts,note) VALUES('oauth',?,?,?,?) ON CONFLICT(provider,external_id) DO NOTHING")
      .run(sub, pid, now(), "oauth auto-project");
    this.emit("identity.auto", "identity:oauth:" + sub, { person: pid });
    return { user: pid, scope: "chat" };
  }

  // ------- read views -------
  listTickets(stage?: string, forUser?: string | null): TicketRow[] {
    // 过滤下推(低危#10):WHERE user/person 进 SQL——否则非全量主体在别人票挤满 LIMIT 100 时看不到自己的。
    const where: string[] = [];
    const params: string[] = [];
    if (stage) { where.push("stage=?"); params.push(stage); }
    if (forUser) { where.push("(user=? OR person=?)"); params.push(forUser, forUser); }
    return typedAll<TicketRow>(
      this.db.prepare(`SELECT * FROM ticket ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_ts DESC LIMIT 100`), ...params);
  }

  ticketShow(ticketId: string): { ticket: TicketRow | undefined; assignments: AssignmentRow[]; timeline: { stage: Stage; ts: string; note: string | null }[]; usage: { calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }; by_basis: { basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }[] } {
    const ticket = this.getTicket(ticketId);
    const assignments = typedAll<AssignmentRow>(
      this.db.prepare("SELECT * FROM assignment WHERE ticket_id=? ORDER BY created_ts"), ticketId);
    const timeline = typedAll<{ stage: Stage; ts: string; note: string | null }>(
      this.db.prepare("SELECT stage,ts,note FROM stage_history WHERE ticket_id=? ORDER BY ts,id"), ticketId);
    const usage = typed<{ calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }>(
      this.db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
        COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cost),0) AS cost FROM usage_ledger WHERE ticket=?`),
      ticketId) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cost: 0 };
    // 两本账分列(§32.4):汇总不得跨 basis 混算,unreported 呈现为缺列。
    const byBasis = typedAll<{ basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }>(
      this.db.prepare(`SELECT COALESCE(basis,'settled') AS basis, COUNT(*) AS calls,
        COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
        COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cost),0) AS cost
        FROM usage_ledger WHERE ticket=? GROUP BY 1 ORDER BY 1`), ticketId);
    return { ticket, assignments, timeline, usage, by_basis: byBasis };
  }

  // ------- env KV(运行环境变量:只能设不能读,列表只给残影) -------
  private ensureEnvKv(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS env_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL)");
  }

  /** 设置运行环境变量:落库 + 即时进 process.env(新 worker/hooks/插件/进程内即刻生效)。 */
  envSet(key: string, value: string): { ok: true; hint: string } {
    this.ensureEnvKv();
    this.db.prepare("INSERT INTO env_kv(key,value,updated_ts) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_ts=excluded.updated_ts")
      .run(key, value, now());
    process.env[key] = value;
    return { ok: true, hint: envHint(value) };
  }

  /** 列表只回残影(尾 4 位+长度)——值只能设不能读,任何出口都不得回明文。 */
  envList(): { key: string; hint: string; updated_ts: string }[] {
    this.ensureEnvKv();
    return typedAll<{ key: string; value: string; updated_ts: string }>(this.db.prepare("SELECT key,value,updated_ts FROM env_kv ORDER BY key"))
      .map((r) => ({ key: r.key, hint: envHint(r.value), updated_ts: r.updated_ts }));
  }

  envDelete(key: string): boolean {
    this.ensureEnvKv();
    delete process.env[key];
    return this.db.prepare("DELETE FROM env_kv WHERE key=?").run(key).changes > 0;
  }

  /** 启动注入:库内变量进 process.env(store 权威);env:KEY 解析、worker、插件全部即刻生效。 */
  envApply(): number {
    this.ensureEnvKv();
    const rows = typedAll<{ key: string; value: string }>(this.db.prepare("SELECT key,value FROM env_kv"));
    for (const r of rows) process.env[r.key] = r.value;
    return rows.length;
  }

  usageSummary(user?: string): { user: string; channel: string; purpose: string; model_class: string | null; transport: string; basis: string; calls: number; tokens_in: number; tokens_out: number; cost: number }[] {
    return typedAll(this.db.prepare(`SELECT COALESCE(user,'(none)') AS user, COALESCE(channel,'(none)') AS channel,
      COALESCE(purpose,'(none)') AS purpose, model_class, transport, COALESCE(basis,'settled') AS basis, COUNT(*) AS calls,
      COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
      COALESCE(SUM(cost),0) AS cost
      FROM usage_ledger ${user ? "WHERE user=?" : ""} GROUP BY 1,2,3,4,5,6 ORDER BY cost DESC`), ...(user ? [user] : []));
  }

  /** Stage-to-stage durations per ticket (ms) from stage_history. */
  stageDurations(): { ticket_id: string; stage: Stage; ms: number | null }[] {
    const rows = typedAll<{ ticket_id: string; stage: Stage; ts: string }>(
      this.db.prepare("SELECT ticket_id, stage, ts FROM stage_history ORDER BY ticket_id, ts, id"),
    );
    const out: { ticket_id: string; stage: Stage; ms: number | null }[] = [];
    const last = new Map<string, number>();
    for (const r of rows) {
      const t = Date.parse(r.ts);
      const prev = last.get(r.ticket_id);
      out.push({ ticket_id: r.ticket_id, stage: r.stage, ms: prev === undefined ? null : t - prev });
      last.set(r.ticket_id, t);
    }
    return out;
  }

  /** Per-user daily cost trend since an ISO instant (budget history chart). */
  budgetTrend(sinceIso: string): { user: string; day: string; cost: number; calls: number }[] {
    return typedAll<{ user: string; day: string; cost: number; calls: number }>(
      this.db.prepare(`SELECT COALESCE(user,'(none)') AS user, substr(ts,1,10) AS day,
        COALESCE(SUM(cost),0) AS cost, COUNT(*) AS calls
        FROM usage_ledger WHERE ts >= ? GROUP BY 1,2 ORDER BY day, cost DESC`),
      sinceIso);
  }

  /**
   * M10 审计包:一票的全记录原始行(票/派遣/时间线/账/域事件),可整体导出 JSON。
   * 事件按 subject 收口:ticket:<id>、其全部 assignment、来源 trigger。
   */
  auditBundle(ticketId: string): {
    exported_ts: string;
    ticket: TicketRow | undefined;
    assignments: AssignmentRow[];
    timeline: { stage: Stage; ts: string; note: string | null }[];
    ledger: Record<string, unknown>[];
    events: { ts: string; type: string; subject: string; data: string | null }[];
  } {
    const ticket = this.getTicket(ticketId);
    const assignments = typedAll<AssignmentRow>(
      this.db.prepare("SELECT * FROM assignment WHERE ticket_id=? ORDER BY created_ts"), ticketId);
    const timeline = typedAll<{ stage: Stage; ts: string; note: string | null }>(
      this.db.prepare("SELECT stage,ts,note FROM stage_history WHERE ticket_id=? ORDER BY ts,id"), ticketId);
    const ledger = typedAll<Record<string, unknown>>(
      this.db.prepare("SELECT * FROM usage_ledger WHERE ticket=? ORDER BY id"), ticketId);
    const subjects = [`ticket:${ticketId}`, ...assignments.map((a) => `assignment:${a.id}`)];
    if (ticket?.origin_trigger) subjects.push(`trigger:${ticket.origin_trigger}`);
    const events = typedAll<{ ts: string; type: string; subject: string; data: string | null }>(
      this.db.prepare(`SELECT ts,type,subject,data FROM domain_events WHERE subject IN (${subjects.map(() => "?").join(",")}) ORDER BY id`),
      ...subjects);
    return { exported_ts: now(), ticket, assignments, timeline, ledger, events };
  }
}
