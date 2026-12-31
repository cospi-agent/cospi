// issue#106 Inbox「等人队列」验收(四源投影/仅通知不进/通知卫生/生命周期/归档轮转/渠道审批/TTL):
//   ① 投影实测:四类"等人"(Ticket waiting_human/审批/凭据阻塞/Trigger 等人裁决)各造一例→Inbox 汇聚;解卡/答完→退出投影;
//   ② 仅通知不进断言(发一条纯通知→Inbox 零增长);
//   ③ 卡片一键回执:答"唯一输入"→回灌 Ticket(动作留痕 human.answered);
//   ④ 通知卫生:once-only(稳定 once_key)/活跃抑制(已读不再推)/burst 折叠成一行 N 条(决策类永不折叠);
//   ⑤ snooze/归档/静音各实测;深链直达现场;
//   ⑥ 归档轮转后搜索范围(默认窗口外查不到,走归档查询);
//   ⑦ 渠道审批:回灌票面留痕含渠道名;双渠道双批只生效一次(幂等);
//   ⑧ TTL 三态:期内批=生效/过期拒=默认策略/过期降级默认动作/过期升级=通知到达;迟到审批被拒。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/local.ts";
import { Inbox } from "../packages/core/src/inbox.ts";
import { LocalAssetStore } from "../packages/core/src/assets.ts";

const state = mkdtempSync(join(tmpdir(), "inbox-"));
const engine = openEngine(state);
const inbox = new Inbox(engine.db);

const events = (type) => engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type=?").get(type).c;
const effects = (onceKey) => engine.db.$client.prepare("SELECT COUNT(*) c FROM effects WHERE once_key=?").get(onceKey).c;
const expire = (ticketId) => {
  const row = engine.db.$client.prepare("SELECT human FROM ticket WHERE id=?").get(ticketId);
  const stack = JSON.parse(row.human);
  stack.at(-1).deadline_ts = "2000-01-01T00:00:00.000Z";
  engine.db.$client.prepare("UPDATE ticket SET human=? WHERE id=?").run(JSON.stringify(stack), ticketId);
};
const aidOf = (ticketId) => engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=? ORDER BY created_ts").get(ticketId).id;

// —— 造四类"等人" ——
const t1 = engine.submit({ text: "等人票", trigger: "@local/test/alice", consumer: "alice" });
engine.askHuman(t1.ticketId, { question: "用哪个方案?", options: ["A 方案", "B 方案"] });
const t2 = engine.submit({ text: "破坏性动作", trigger: "@local/test/alice", consumer: "alice", destructive: "irreversible", alias: "w1" });
engine.markAssignmentStarted(aidOf(t2.ticketId), "", null, null);
engine.finishAssignment(aidOf(t2.ticketId), true, { result: "PLAN v1: 备份 → 变更" }); // dryrun plan → awaiting 人批
const trg = engine.addTrigger({ source: "manual", kind: "x", text: "需裁决事件" }).triggerId;
engine.triageTrigger(trg, "waiting_human", "全不确定,人裁", "human");
const gaps = [{ key: "pk:KEY", desc: "密钥", plugin: "pk" }];

// ① 四源汇聚 + 解卡/答完退出
{
  const items = inbox.list({ gaps });
  const kinds = new Set(items.map((i) => i.kind));
  assert.ok(kinds.has("ticket") && kinds.has("approval") && kinds.has("trigger") && kinds.has("credential"), `四类汇聚:${[...kinds].join(",")}`);
  for (const i of items) assert.ok(i.deep_link.startsWith("/panel"), `深链直达现场:${i.id} → ${i.deep_link}`);
  for (const i of items) {
    assert.ok(i.lines.blocker && i.lines.tried && i.lines.suggested && i.lines.need, `四行统一格式齐:${i.id}`);
  }
  assert.ok(items.some((i) => i.id === `approval:${t2.ticketId}`), "审批类=dryrun 人批");
  // 解卡(ticket 答完退出)
  assert.ok(engine.replyHuman(t1.ticketId, "A 方案").ok, "答唯一输入");
  assert.ok(!inbox.list({ gaps }).some((i) => i.id === `ticket:${t1.ticketId}`), "答完→退出投影");
  // 审批判(批完退出)
  assert.ok(engine.replyHuman(t2.ticketId, "批准执行").ok);
  assert.ok(!inbox.list({ gaps }).some((i) => i.id === `approval:${t2.ticketId}`), "批完→退出投影");
  // trigger 类(裁决完退出)
  engine.triageTrigger(trg, "routed", "已处置", "human");
  assert.ok(!inbox.list({ gaps }).some((i) => i.id === `trigger:${trg}`), "裁决完→退出投影");
  // credential 类(缺口补上即退)
  assert.ok(!inbox.list({ gaps: [] }).some((i) => i.kind === "credential"), "缺口补上→退出投影");
  console.log("① 四源汇聚/退出: OK");
}

// ② 仅通知不进
{
  const before = inbox.list({ gaps }).length;
  engine.addEffect("notify", { text: "纯通知一条", link: "/panel" }, "inbox:test-notify");
  assert.equal(inbox.list({ gaps }).length, before, "纯通知不进 Inbox(零增长)");
  console.log("② 仅通知不进: OK");
}

// ③ 卡片一键回执(动作留痕)
{
  assert.equal(events("human.answered") >= 1, true, "回执动作留痕(human.answered)");
  const t = engine.getTicket(t1.ticketId);
  assert.ok((t.human ?? "").includes("A 方案"), "答'唯一输入'回灌 Ticket(human 栈留答案)");
  console.log("③ 一键回执: OK");
}

// ④ 通知卫生(once-only/活跃抑制/burst 折叠;决策类不折)
{
  // 造一决策 + 两动作
  const t3 = engine.submit({ text: "又一张等人票", trigger: "@local/test/bob", consumer: "bob" });
  engine.askHuman(t3.ticketId, { question: "决策卡?", options: ["是", "否"] });
  const g2 = [{ key: "p1:K", desc: "d", plugin: "p1" }, { key: "p2:K", desc: "d", plugin: "p2" }];
  const items = inbox.list({ gaps: g2 });
  const n = inbox.notifications(items);
  const decisions = n.filter((x) => x.text.startsWith("[ticket]"));
  const bursts = n.filter((x) => x.text.startsWith("[inbox]"));
  assert.equal(decisions.length, 1, "决策类逐条推(永不折叠)");
  assert.equal(bursts.length, 1, "burst 折叠成一行 N 条");
  assert.equal(bursts[0].folded, 2, "折叠行计数=动作条数");
  assert.ok(n.every((x) => x.key.startsWith("inbox:")), "once_key 稳定(once-only:同等待至多一行)");
  const keys = new Set(n.map((x) => x.key));
  assert.equal(keys.size, n.length, "通知键不重复");
  // 活跃抑制:已读不再推
  inbox.markRead(`ticket:${t3.ticketId}`);
  assert.ok(!inbox.notifications(inbox.list({ gaps: g2 })).some((x) => x.key === `inbox:ticket:${t3.ticketId}`), "已读=活跃抑制不再推");
  console.log("④ 通知卫生: OK");
}

// ⑤ snooze/归档/静音 + 深链
{
  const t4 = engine.submit({ text: "延后票", trigger: "@local/test/carol", consumer: "carol" });
  engine.askHuman(t4.ticketId, { question: "稍后答?", options: ["好"] });
  const id = `ticket:${t4.ticketId}`;
  inbox.snooze(id, new Date(Date.now() + 3_600_000).toISOString());
  assert.ok(!inbox.list({ gaps }).some((i) => i.id === id), "snooze 期内不在活跃面");
  assert.ok(inbox.list({ gaps, includeSnoozed: true }).some((i) => i.id === id), "includeSnoozed 可见(延后非删除)");
  inbox.markRead(id);
  inbox.archive(id);
  assert.ok(!inbox.list({ gaps, includeSnoozed: true, includeRead: true }).some((i) => i.id === id), "归档退出活跃面");
  const t5 = engine.submit({ text: "静音票", trigger: "@local/test/dave", consumer: "dave" });
  engine.askHuman(t5.ticketId, { question: "dave 的问题", options: ["答"] });
  inbox.mute("dave", new Date(Date.now() + 3_600_000).toISOString());
  assert.ok(!inbox.list({ gaps }).some((i) => i.subject === "dave"), "per-agent 静音生效");
  inbox.unmute("dave");
  assert.ok(inbox.list({ gaps }).some((i) => i.subject === "dave"), "解音恢复");
  console.log("⑤ 生命周期: OK");
}

// ⑥ 归档轮转(默认窗口外查不到,走归档查询)
{
  const t6a = engine.submit({ text: "归档票", user: "erin", channel: "test" });
  engine.askHuman(t6a.ticketId, { question: "归档前的问题", options: ["好"] });
  inbox.markRead(`ticket:${t6a.ticketId}`);
  inbox.archive(`ticket:${t6a.ticketId}`);
  const store = new LocalAssetStore(join(state, "assets"));
  const rotated = inbox.archiveRotation(store, new Date(Date.now() + 60_000).toISOString());
  assert.ok(rotated >= 2, `归档轮转 ${rotated} 条(含 ⑤ 的归档项)`);
  const archived = inbox.readArchive(store);
  assert.ok(archived.some((a) => a.key === `ticket:${t6a.ticketId}`), "归档面可查(轮转后仍在)");
  assert.ok(!inbox.list({ gaps, includeSnoozed: true, includeRead: true }).some((i) => i.id === `ticket:${t6a.ticketId}`), "默认搜索窗口外查不到(走归档查询)");
  console.log("⑥ 归档轮转: OK");
}

// ⑦ 渠道审批:留痕含渠道名;双渠道双批只生效一次
{
  const t6 = engine.submit({ text: "渠道审批票", user: "alice", channel: "test", destructive: "irreversible", alias: "w1" });
  engine.markAssignmentStarted(aidOf(t6.ticketId), "", null, null);
  engine.finishAssignment(aidOf(t6.ticketId), true, { result: "PLAN v2" });
  const before = events("approval.decided");
  const first = engine.replyHuman(t6.ticketId, "批准执行", { via: "telegram" });
  assert.ok(first.ok, `渠道按钮回灌票面:${first.error ?? ""}`);
  const ev = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='approval.decided' ORDER BY id DESC LIMIT 1").get();
  assert.ok(String(ev.data).includes("telegram"), `审批留痕含渠道名:${ev.data}`);
  assert.equal(engine.getTicket(t6.ticketId).dryrun, "approved", "批准生效");
  const second = engine.replyHuman(t6.ticketId, "拒绝", { via: "panel" });
  assert.equal(second.ok, false, "双渠道双批只生效一次(第二发=无待答人回合)");
  assert.equal(engine.getTicket(t6.ticketId).dryrun, "approved", "第二发不改结论(幂等)");
  assert.equal(events("approval.decided"), before + 1, "只一条审批决策事件");
  console.log("⑦ 渠道审批幂等: OK");
}

// ⑧ TTL 三态 + 迟到拒
{
  // 过期拒(默认策略=fail-closed 拒绝)
  const a = engine.submit({ text: "TTL-拒", user: "alice", channel: "test", destructive: "irreversible", alias: "w1" });
  engine.markAssignmentStarted(aidOf(a.ticketId), "", null, null);
  engine.finishAssignment(aidOf(a.ticketId), true, { result: "PLAN a" });
  expire(a.ticketId);
  engine.recoverHumanTimeouts();
  assert.equal(engine.getTicket(a.ticketId).dryrun, "rejected", "过期拒=默认策略(fail-closed)执行");
  assert.equal(engine.replyHuman(a.ticketId, "批准执行", { via: "panel" }).ok, false, "迟到审批被拒");
  // 过期降级默认动作
  const b = engine.submit({ text: "TTL-降级", user: "alice", channel: "test", destructive: "irreversible", alias: "w1" });
  engine.markAssignmentStarted(aidOf(b.ticketId), "", null, null);
  engine.finishAssignment(aidOf(b.ticketId), true, { result: "PLAN b" });
  engine.db.$client.prepare("UPDATE ticket SET dryrun='awaiting' WHERE id=?").run(b.ticketId); // 幂等铺底
  const stack = JSON.parse(engine.db.$client.prepare("SELECT human FROM ticket WHERE id=?").get(b.ticketId).human);
  stack.at(-1).policy = "default";
  engine.db.$client.prepare("UPDATE ticket SET human=? WHERE id=?").run(JSON.stringify(stack), b.ticketId);
  expire(b.ticketId);
  engine.recoverHumanTimeouts();
  assert.equal(engine.getTicket(b.ticketId).dryrun, "approved", "过期降级为默认动作(默认=批准执行)");
  // 过期升级(通知到达,不收口续窗再催)
  const c = engine.submit({ text: "TTL-升级", user: "alice", channel: "test", destructive: "irreversible", alias: "w1" });
  engine.markAssignmentStarted(aidOf(c.ticketId), "", null, null);
  engine.finishAssignment(aidOf(c.ticketId), true, { result: "PLAN c" });
  const cstack = JSON.parse(engine.db.$client.prepare("SELECT human FROM ticket WHERE id=?").get(c.ticketId).human);
  cstack.at(-1).policy = "escalate";
  engine.db.$client.prepare("UPDATE ticket SET human=? WHERE id=?").run(JSON.stringify(cstack), c.ticketId);
  expire(c.ticketId);
  engine.recoverHumanTimeouts();
  assert.equal(effects(`inbox:escalate:${c.ticketId}:0`), 1, "过期升级=通知到达(once-only)");
  assert.equal(engine.getTicket(c.ticketId).stage, "waiting_human", "升级不收口(等人裁)");
  assert.ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type='human.escalated'").get().c >= 1, "升级入域事件");
  engine.recoverHumanTimeouts();
  assert.equal(effects(`inbox:escalate:${c.ticketId}:0`), 1, "续窗前同等待只推一次(通知卫生)");
  console.log("⑧ TTL 三态+迟到拒: OK");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("inbox-test: OK");
