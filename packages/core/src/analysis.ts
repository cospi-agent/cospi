// issue#96 问一问:分析数据组装器(分权随行,结构性收口,不依赖模型自觉)。
// - 取数以提问者 principal 为准:admin/legacy 全量;普通票仅本人(跨 user 聚合对其关闭,
//   与面板 buildState 降权裁剪同口径)——可见行之外的数字(含聚合数字)不进数据面。
// - 越权诉求(问他人数据/跨用户聚合)= 结构化拒绝:结论=拒绝+可行动原因,不模糊裁剪、不静默丢。
// - 组装产物是唯一取数口:进 prompt、进结论的数字都出自这里,裁剪发生在进 prompt 之前。
// 双账口径(§31):settled 与 reported_external 分列,任何汇总禁止并账。
import { and, gte, lte, sql, inArray } from "drizzle-orm";
import type { Engine } from "./engine.ts";
import * as schema from "./schema.ts";
import { visibleTo, visibleSubjects, type ViewScope } from "./access.ts";
import { triggerUser } from "./trigger.ts";

/** 提问者可见面 = 请求级视角本身(不另起一份形状,否则「能看多少」在两处各答一次)。 */
export type AnalysisScope = ViewScope;

export interface AnalysisAgg {
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

export interface AnalysisGroup extends AnalysisAgg {
  consumer: string;
  purpose: string;
  basis: "settled" | "reported_external";
}

export interface AnalysisData {
  refused: false;
  window: { from: string; to: string; label: string };
  scope: { user: string; full: boolean; note: string };
  /** (consumer · purpose · 口径) 分组,按成本降序;降权=仅本人行。 */
  groups: AnalysisGroup[];
  /** 仅按可见行合计(降权=不含他人,含聚合数字零泄漏);两本账分列不并账。 */
  totals: { settled: AnalysisAgg; reported_external: AnalysisAgg };
  tickets: { total: number; active: number; ready: number; failed: number };
  /** 组装依据(引用面):可见账行数与票数。 */
  basis: { ledger_rows: number; tickets: number };
}

export interface AnalysisRefusal {
  refused: true;
  /** 回贴结论全文:拒绝 + 可行动原因。 */
  conclusion: string;
  reason: string;
  action: string;
}

export type AnalysisResult = AnalysisData | AnalysisRefusal;

const GROUP_LIMIT = 24;

const zeroAgg = (): AnalysisAgg => ({ calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 });

// ---------- 越权诉求识别(结构化拒绝;确定性规则,不问模型) ----------

/** 他人/全员指代(越权诉求显性信号)。 */
const OTHER_REF = /(别人|他人|其他人|其他用户|别的用户|其他人的|大家|所有人|全员|所有用户|全部用户|每个用户|各用户|全公司|全团队|整个系统|整个平台|全局)/;

const WORD_CHAR = /[A-Za-z0-9_-]/;

/** 问题里是否点名了某个身份(整词命中,不夹在词中)。 */
function mentionsUser(q: string, u: string): boolean {
  let i = q.indexOf(u);
  while (i >= 0) {
    const before = q[i - 1];
    const after = q[i + u.length];
    const inWord = (before !== undefined && WORD_CHAR.test(before)) || (after !== undefined && WORD_CHAR.test(after));
    if (!inWord) return true;
    i = q.indexOf(u, i + 1);
  }
  return false;
}

/** 数据面已知身份(trigger 三段串的 identity 段 ∪ 票面 consumer;只用于命中比对,绝不进数据面/结论)。 */
function knownUsers(engine: Engine): Set<string> {
  const out = new Set<string>();
  // issue#321: identity 段(第三段)是唯一能与人名比对的段;fn/runner 行 identity 段=anonymous(非人,命中只会多一次 fail-closed 拒绝,不算泄漏)。
  for (const r of engine.db.select({ trigger: schema.usageLedger.trigger }).from(schema.usageLedger).all()) {
    const id = r.trigger ? triggerUser(r.trigger) : null;
    if (id) out.add(id);
  }
  for (const r of engine.db.select({ consumer: schema.ticket.consumer }).from(schema.ticket).all()) {
    if (r.consumer) out.add(r.consumer);
  }
  return out;
}

/** 命中越权诉求=目标描述(具名他人/指代词);未命中=null(按本人可见面正常组装)。 */
function overreachTarget(engine: Engine, question: string, scope: AnalysisScope): string | null {
  for (const u of knownUsers(engine)) {
    if (visibleTo(scope, u) || u.length < 2) continue;
    if (mentionsUser(question, u)) return u;
  }
  return OTHER_REF.exec(question)?.[1] ?? null;
}

function refusalFor(target: string | null): AnalysisRefusal {
  const who = target ? `(${target})` : "";
  const reason = `问题指向他人或全员数据${who}——你的票面是普通权限,分析只按提问者可见面取数,他人数据与跨用户聚合(含聚合数字)不进结论。`;
  const action = `改问本人数据(如「我这周 token 花哪了」);确需他人或全局数据,请换 admin 票面发起。`;
  return { refused: true, conclusion: `已拒绝(越权诉求):${reason}\n\n可行动:${action}`, reason, action };
}

// ---------- 时间窗(本地日界;确定性词表,窗口写进结论自证) ----------

const DAY_MS = 86_400_000;

function startOfLocalDay(t: Date): Date {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d;
}

const SPACE = "[ 　]*";

function parseWindow(question: string, at: Date): { from: Date; to: Date; label: string } {
  const today = startOfLocalDay(at);
  const dow = (today.getDay() + 6) % 7; // 0=周一
  const monday = new Date(today.getTime() - dow * DAY_MS);
  if (/今天|今日/.test(question)) return { from: today, to: at, label: "今天" };
  if (/昨天|昨日/.test(question)) return { from: new Date(today.getTime() - DAY_MS), to: today, label: "昨天" };
  if (/上个?周|上一?周|上个星期/.test(question)) return { from: new Date(monday.getTime() - 7 * DAY_MS), to: monday, label: "上周" };
  if (/这?本周|这一?周|这个星期/.test(question)) return { from: monday, to: at, label: "本周" };
  if (/上个?月/.test(question)) {
    return { from: new Date(at.getFullYear(), at.getMonth() - 1, 1), to: new Date(at.getFullYear(), at.getMonth(), 1), label: "上月" };
  }
  if (/这?本月|这个月/.test(question)) return { from: new Date(at.getFullYear(), at.getMonth(), 1), to: at, label: "本月" };
  const nDay = new RegExp(`(?:近|最近)${SPACE}([0-9]+)${SPACE}[天日]`).exec(question);
  if (nDay) {
    const n = Math.min(Math.max(Number(nDay[1]), 1), 365);
    return { from: new Date(today.getTime() - (n - 1) * DAY_MS), to: at, label: `近 ${n} 天` };
  }
  const nWeek = new RegExp(`(?:近|最近)${SPACE}([0-9]+)${SPACE}周`).exec(question);
  if (nWeek) {
    const n = Math.min(Math.max(Number(nWeek[1]), 1), 52);
    return { from: new Date(monday.getTime() - (n - 1) * 7 * DAY_MS), to: at, label: `近 ${n} 周` };
  }
  return { from: new Date(today.getTime() - 6 * DAY_MS), to: at, label: "近 7 天" };
}

function dayStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------- 组装(可见面裁剪唯一收口) ----------

interface RowAgg extends AnalysisAgg {
  consumer: string;
  purpose: string;
  basis: string;
}

/**
 * 组装数据面:越权诉求=结构化拒绝;否则按提问者可见面裁剪出 (consumer·purpose·口径) 分组与
 * 双账合计。降权面的 SQL 就带 consumer 过滤——他人行根本不出库,聚合数字无从泄漏。
 */
export function assembleAnalysis(engine: Engine, question: string, scope: AnalysisScope, at: Date = new Date()): AnalysisResult {
  // null = 管理档不收窄(看全量);否则 = 本人 ∪ 委托集,SQL 过滤直接下推。
  const subjects = visibleSubjects(scope);
  if (subjects !== null) {
    const target = overreachTarget(engine, question, scope);
    if (target) return refusalFor(target);
  }
  const w = parseWindow(question, at);
  const fromIso = w.from.toISOString();
  const toIso = w.to.toISOString();
  const rows = engine.db.select({
    consumer: sql<string>`COALESCE(${schema.usageLedger.consumer},'(none)')`,
    purpose: sql<string>`COALESCE(${schema.usageLedger.purpose},'(none)')`,
    basis: sql<string>`COALESCE(${schema.usageLedger.basis},'settled')`,
    calls: sql<number>`COUNT(*)`,
    tokens_in: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_in}),0)`,
    tokens_out: sql<number>`COALESCE(SUM(${schema.usageLedger.tokens_out}),0)`,
    cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}),0)`,
  })
    .from(schema.usageLedger)
    .where(and(
      gte(schema.usageLedger.ts, fromIso),
      lte(schema.usageLedger.ts, toIso),
      subjects === null ? undefined : inArray(schema.usageLedger.consumer, subjects),
    ))
    .groupBy(sql`1,2,3`)
    .all() as unknown as RowAgg[];

  // 口径归并(§31 同口径:reported_external 单列,其余并 settled 本账),分组不跨账。
  const groups = new Map<string, AnalysisGroup>();
  for (const r of rows) {
    const basis: AnalysisGroup["basis"] = r.basis === "reported_external" ? "reported_external" : "settled";
    const key = `${r.consumer} ${r.purpose} ${basis}`;
    const g = groups.get(key) ?? { consumer: r.consumer, purpose: r.purpose, basis, ...zeroAgg() };
    g.calls += Number(r.calls);
    g.tokens_in += Number(r.tokens_in);
    g.tokens_out += Number(r.tokens_out);
    g.cost += Number(r.cost);
    groups.set(key, g);
  }
  const sorted = [...groups.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls);
  const totals = { settled: zeroAgg(), reported_external: zeroAgg() };
  for (const g of sorted) {
    const t = totals[g.basis];
    t.calls += g.calls;
    t.tokens_in += g.tokens_in;
    t.tokens_out += g.tokens_out;
    t.cost += g.cost;
  }

  const tWhere = and(
    gte(schema.ticket.created_ts, fromIso),
    lte(schema.ticket.created_ts, toIso),
    subjects === null ? undefined : inArray(schema.ticket.consumer, subjects),
  );
  const tRows = engine.db.select({ stage: schema.ticket.stage }).from(schema.ticket).where(tWhere).all();
  const tickets = { total: tRows.length, active: 0, ready: 0, failed: 0 };
  for (const t of tRows) {
    if (t.stage === "ready") tickets.ready++;
    else if (t.stage === "failed") tickets.failed++;
    else if (t.stage !== "ended") tickets.active++;
  }

  return {
    refused: false,
    window: { from: fromIso, to: toIso, label: w.label },
    scope: {
      user: scope.user,
      full: scope.full,
      note: scope.full
        ? `全量(${scope.user},admin/legacy)`
        : scope.delegates.length > 0
          ? `仅本人(${scope.user})与委托对象(${scope.delegates.join("、")});其余跨用户聚合关闭`
          : `仅本人(${scope.user});跨用户聚合关闭`,
    },
    groups: sorted,
    totals,
    tickets,
    basis: {
      ledger_rows: sorted.reduce((n, g) => n + g.calls, 0),
      tickets: tickets.total,
    },
  };
}

const fmtAgg = (a: AnalysisAgg): string => `调用 ${a.calls} · 入 ${a.tokens_in} tok · 出 ${a.tokens_out} tok · 成本 ¥${a.cost.toFixed(4)}`;

/** 数据附录(结论=数据+引用):窗口/可见面/双账合计/分组/依据,全部出自组装产物。 */
export function renderAnalysisData(d: AnalysisData): string {
  const lines: string[] = [
    `数据面窗口:${d.window.label}(${dayStr(new Date(d.window.from))} ~ ${dayStr(new Date(d.window.to))},本地日界)`,
    `可见面:${d.scope.note}`,
    `settled(实测):${fmtAgg(d.totals.settled)}`,
    `reported_external(自报):${fmtAgg(d.totals.reported_external)}`,
  ];
  if (d.groups.length === 0) {
    lines.push("分组(consumer · purpose · 口径):(窗口内无账行)");
  } else {
    lines.push("分组(consumer · purpose · 口径,按成本降序):");
    for (const g of d.groups.slice(0, GROUP_LIMIT)) {
      lines.push(`  ${g.consumer} · ${g.purpose} · ${g.basis}:${fmtAgg(g)}`);
    }
    if (d.groups.length > GROUP_LIMIT) lines.push(`  …其余 ${d.groups.length - GROUP_LIMIT} 组未单列(合计已含)`);
  }
  lines.push(`票面:可见 ${d.tickets.total} 张(进行中 ${d.tickets.active} · 就绪 ${d.tickets.ready} · 失败 ${d.tickets.failed})`);
  lines.push(`依据:usage_ledger 账行 ${d.basis.ledger_rows} 笔 · ticket ${d.basis.tickets} 张(查询即所见;两本账分列,任何汇总不并账)`);
  return lines.join("\n");
}

/** 分析 prompt:数据面先按可见面裁剪、再进 prompt——模型能看到什么,组装器说了算。 */
export function analysisPrompt(question: string, data: AnalysisData): { system: string; user: string } {
  return {
    system: "你是分析执行体,替提问者解读其可见的数据面。只依据给定数据面回答,不得虚构数据面之外的数字、人或事实;数据面没有的就说没有。回答用提问者的语言,先给结论再给依据,简洁。",
    user: `问题:${question}\n\n【数据面(已按提问者可见面裁剪)】\n${renderAnalysisData(data)}`,
  };
}
