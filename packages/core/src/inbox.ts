// issue#106 Inbox =「等人」队列(human-pending 投影面,不是 Report 角色——仅通知不进):
// 链上任何环节卡在人→往 Inbox 冒(Ticket waiting_human / 审批请求 / 凭据阻塞 / Trigger 等人裁决)——
// **查询投影不建表**(同 kanban 之于 Ticket);覆盖层只有已读/延后/归档/静音(inbox_state/inbox_mute)。
// 统一四行格式(卡点/Agent 已尝试/推荐动作/唯一输入)+分类优先级(决策类永不折叠);排序 needs-you 第一。
// 通知卫生三件套(Herdr):once-only(effects.once_key)/活跃抑制/burst 折叠成一行 N 条。
// 搜索三层:①投影过滤(活跃集合天然小)②归档轮转(历史进 #76 资产归档面,默认搜"活跃+近期窗口")③全文=可选能力位(挂起)。
import { and, eq, isNotNull, lte } from "drizzle-orm";
import type { Db } from "./db.ts";
import * as schema from "./schema.ts";
import type { AssetStore } from "./assets.ts";

/** 四行统一格式(卡点 / Agent 已尝试 / 推荐动作 / 需要你提供的唯一输入)。 */
export interface InboxLines {
  blocker: string;
  tried: string;
  suggested: string;
  need: string;
}

export interface InboxItem {
  /** 稳定 id:`<kind>:<源 id>`(生命周期覆盖态的键)。 */
  id: string;
  kind: "ticket" | "approval" | "credential" | "trigger";
  /** decision=决策类(审批/裁决,通知永不折叠);action=动作类(burst 可折叠)。 */
  priority: "decision" | "action";
  /** 谁/哪张票(per-agent 静音按 subject 前缀)。 */
  subject: string;
  /** 深链直达现场。 */
  deep_link: string;
  lines: InboxLines;
  created_ts: string;
}

const nowIso = (): string => new Date().toISOString();

/**
 * Inbox 投影面:list() 四源汇聚(查询投影,零 item 表);生命周期=覆盖层读改;
 * 通知卫生=addEffect once_key(once-only)+ 未读抑制 + burst 折叠(决策类不折)。
 */
export class Inbox {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** 覆盖态读取(缺席=未读/未延后/未归档)。 */
  private overlay(id: string): { read_ts: string | null; snooze_until: string | null; archived_ts: string | null } {
    return this.db.select().from(schema.inboxState).where(eq(schema.inboxState.key, id)).get()
      ?? { read_ts: null, snooze_until: null, archived_ts: null };
  }

  private muted(subject: string): boolean {
    const rows = this.db.select().from(schema.inboxMute).all();
    const now = nowIso();
    return rows.some((m) => m.until_ts > now && subject.startsWith(m.scope));
  }

  /** 原始四源投影(不过滤覆盖层;轮转判"源是否还在"用)。仅通知**不进**(通知走 Report 发布面)。 */
  rawItems(opts: { gaps?: { key: string; desc: string; plugin: string }[] } = {}): InboxItem[] {
    const items: InboxItem[] = [];
    // ① Ticket waiting_human(人回合:卡点=反问,唯一输入=候选之一)
    for (const t of this.db.select().from(schema.ticket).where(eq(schema.ticket.stage, "waiting_human")).all()) {
      let stack: { question?: string; options?: string[] | null }[] = [];
      try {
        stack = JSON.parse(t.human ?? "[]");
      } catch { /* 坏栈=按空处理 */ }
      const top = stack.at(-1) ?? {};
      items.push({
        id: `ticket:${t.id}`,
        kind: "ticket",
        priority: "decision",
        subject: t.consumer ?? "",
        deep_link: `/panel?ticket=${t.id}`,
        lines: {
          blocker: String(top.question ?? "等人回执").slice(0, 120),
          tried: `已跑 ${t.exec_attempts} 次尝试;阶段 ${t.stage}`,
          suggested: Array.isArray(top.options) && top.options.length ? `选:${top.options.slice(0, 3).join(" / ")}` : "给出结论或指示",
          need: "你的一个答复",
        },
        created_ts: t.updated_ts,
      });
    }
    // ② 审批请求(dryrun 人批 + curate 提审;决策类)
    for (const t of this.db.select().from(schema.ticket).where(eq(schema.ticket.dryrun, "awaiting")).all()) {
      items.push({
        id: `approval:${t.id}`,
        kind: "approval",
        priority: "decision",
        subject: t.consumer ?? "",
        deep_link: `/panel?ticket=${t.id}`,
        lines: {
          blocker: "破坏性动作等人批(dry-run 清单已出)",
          tried: `清单哈希已钉:${t.plan_hash ? "是" : "否"}`,
          suggested: "批准执行 / 拒绝",
          need: "批准或拒绝(一句话)",
        },
        created_ts: t.updated_ts,
      });
    }
    for (const p of this.db.select().from(schema.workspacePending).where(eq(schema.workspacePending.status, "pending")).all()) {
      items.push({
        id: `approval:curate:${p.id}`,
        kind: "approval",
        priority: "decision",
        subject: p.person_id,
        deep_link: `/panel?tab=approvals`,
        lines: {
          blocker: `curate 提审:${p.kind} ${p.path}`,
          tried: "已生成补丁待审",
          suggested: "批准落地 / 拒绝",
          need: "批准或拒绝",
        },
        created_ts: p.created_ts,
      });
    }
    // ③ 凭据阻塞(启用插件 required env 缺失/过期;动作类)——缺口判定在装配层,经 gaps 注入。
    items.push(...this.credentialItems(opts.gaps ?? []));
    // ④ Trigger 等人裁决(#107/#108 落的 waiting_human;决策类)
    for (const t of this.db.select().from(schema.triggerQueue).where(eq(schema.triggerQueue.status, "waiting_human")).all()) {
      items.push({
        id: `trigger:${t.id}`,
        kind: "trigger",
        priority: "decision",
        subject: t.source,
        deep_link: `/panel?tab=triggers`,
        lines: {
          blocker: String(t.verdict ?? "等人裁决").slice(0, 120),
          tried: `来源 ${t.source}/${t.kind}`,
          suggested: "给出处置(采纳/忽略/转工单)",
          need: "你的裁决",
        },
        created_ts: t.ts,
      });
    }
    return items;
  }

  /** 投影:四源(四类"等人")× 覆盖层过滤。includeSnoozed=false 默认过滤延后期;archived 恒过滤(归档面查)。 */
  list(opts: { includeSnoozed?: boolean; includeRead?: boolean; gaps?: { key: string; desc: string; plugin: string }[] } = {}): InboxItem[] {
    const now = nowIso();
    return this
      .rawItems(opts)
      .filter((i) => {
        const o = this.overlay(i.id);
        if (o.archived_ts) return false;
        if (o.snooze_until && o.snooze_until > now && !opts.includeSnoozed) return false;
        if (o.read_ts && !opts.includeRead) return false;
        return !this.muted(i.subject);
      })
      .sort((a, b) => (a.priority === b.priority ? a.created_ts.localeCompare(b.created_ts) : a.priority === "decision" ? -1 : 1));
  }

  /** 凭据阻塞投影(装配层供给缺口清单;#101 §7)。 */
  credentialItems(gaps: { key: string; desc: string; plugin: string }[]): InboxItem[] {
    return gaps.map((g) => ({
      id: `credential:${g.key}`,
      kind: "credential" as const,
      priority: "action" as const,
      subject: g.plugin,
      deep_link: `/panel?tab=env`,
      lines: {
        blocker: `凭据阻塞:${g.key} 缺失或过期(装载将跳过 ${g.plugin})`,
        tried: "读取视同缺失(过期同口径)",
        suggested: `cospi env set ${g.key} <值>`,
        need: "一个凭据值",
      },
      created_ts: nowIso(),
    }));
  }

  /** 已读 / 延后 / 归档(覆盖层;深链键=<kind>:<源 id>)。 */
  markRead(id: string): void {
    this.upsert(id, { read_ts: nowIso() });
  }
  snooze(id: string, untilTs: string): void {
    this.upsert(id, { snooze_until: untilTs });
  }
  archive(id: string): void {
    this.upsert(id, { archived_ts: nowIso() });
  }

  /** per-agent 静音(scope 前缀;到期自动解音)。 */
  mute(scope: string, untilTs: string): void {
    this.db.insert(schema.inboxMute).values({ scope, until_ts: untilTs })
      .onConflictDoUpdate({ target: schema.inboxMute.scope, set: { until_ts: untilTs } }).run();
  }
  unmute(scope: string): void {
    this.db.delete(schema.inboxMute).where(eq(schema.inboxMute.scope, scope)).run();
  }

  private upsert(id: string, patch: { read_ts?: string; snooze_until?: string; archived_ts?: string }): void {
    this.db.insert(schema.inboxState)
      .values({ key: id, read_ts: null, snooze_until: null, archived_ts: null, ...patch })
      .onConflictDoUpdate({ target: schema.inboxState.key, set: patch })
      .run();
  }

  /**
   * 通知卫生三件套:once-only(once_key=每等待至多一行)/ 活跃抑制(未读且已通知过=不再推)/
   * burst 折叠(动作类合成一行 N 条;**决策类永不折叠**)。返回应投递的通知描述(调用方走 effects 出队)。
   */
  notifications(items: readonly InboxItem[], opts: { burstWindowLabel?: string } = {}): { key: string; text: string; folded: number }[] {
    const out: { key: string; text: string; folded: number }[] = [];
    const actions: InboxItem[] = [];
    for (const i of items) {
      const o = this.overlay(i.id);
      if (o.read_ts) continue; // 活跃抑制:已读不再推
      if (i.priority === "decision") {
        out.push({ key: `inbox:${i.id}`, text: `[${i.kind}] ${i.lines.blocker} → ${i.lines.need}`, folded: 1 }); // 决策类永不折叠
      } else {
        actions.push(i);
      }
    }
    if (actions.length) {
      const label = opts.burstWindowLabel ?? "本轮";
      out.push({
        key: `inbox:burst:${label}:${actions.map((a) => a.id).join(",")}`, // 折叠=同一 once_key 至多一行
        text: `[inbox] ${label} ${actions.length} 条待办:${actions.map((a) => a.lines.blocker).slice(0, 3).join(";")}`,
        folded: actions.length,
      });
    }
    return out;
  }

  /** 归档轮转(#76 资产归档面):覆盖层里已归档/超窗口的快照进 JSONL,搜索默认只扫"活跃+近期窗口"。 */
  archiveRotation(store: AssetStore, beforeTs: string): number {
    const rows = this.db.select().from(schema.inboxState)
      .where(and(isNotNull(schema.inboxState.archived_ts), lte(schema.inboxState.archived_ts, beforeTs)))
      .all();
    if (!rows.length) return 0;
    const key = `archive/inbox/${beforeTs.replace(/[:.]/g, "-")}.jsonl`;
    store.put(key, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { contentType: "application/x-ndjson" });
    // 墓碑只清"源已消失"的历史行;源仍在的保留——投影靠它继续隐藏已归档项(快照≠清除隐藏)。
    const live = new Set(this.rawItems().map((i) => i.id));
    for (const r of rows) {
      if (!live.has(r.key)) this.db.delete(schema.inboxState).where(eq(schema.inboxState.key, r.key)).run();
    }
    return rows.length;
  }

  /** 归档面回查(轮转后仍可查;搜索走归档查询)。 */
  readArchive(store: AssetStore, prefix = "archive/inbox/"): { key: string; archived_ts: string | null }[] {
    const rows: { key: string; archived_ts: string | null }[] = [];
    for (const meta of store.list(prefix)) {
      const got = store.get(meta.key);
      if (!got) continue;
      for (const line of got.data.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const row: { key: string; archived_ts: string | null } = JSON.parse(line);
        rows.push(row);
      }
    }
    return rows;
  }
}
