// issue#107 决策策略层验收(级联漏斗/高频封顶/冲突人裁/回放归档/空槽位降级):
//   ① 级联:规则命中→零模型调用(计量断言);未命中→判断层;低置信→agent;全不确定→waiting_human(真故障用例);
//   ② 封顶:trigger.filter 在 agent(system_two)开着的情况下也不调 agent(计量零);
//   ③ 冲突:规则说 A 规则说 B → 冲突留痕(decision_log.conflict)+ 用户决策通知(decision.conflict 域事件),不自动仲裁;
//   ④ decision_log 回放:漏斗全路径+置信可查;归档轮转后仍在归档面可查;
//   ⑤ 空槽位降级:拔掉 system_one → 级联缩短(降级条款留痕)+ doctor 显式警告(不静默);
//   ⑥ trigger.filter 真链(Triage+假 gw):模型说不准→落人工(不再无限重试);缺判断层→存疑送审(降级+成本警告留痕)。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { runDecision, decisionSlotWarnings } from "../packages/core/src/decision.ts";
import { LocalAssetStore } from "../packages/core/src/assets.ts";
import { Router } from "../packages/router/src/router.ts";
import { Triage } from "../packages/router/src/triage.ts";

const state = mkdtempSync(join(tmpdir(), "decision-"));
const engine = new Engine(state);
const input = (extra = {}) => ({ point: "dispatch.route", state: { text: "样本" }, subject: { trigger: "evt-1" }, ...extra });
const events = (type) => engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type=?").get(type).c;

// ① 级联漏斗(纯层,计量=providers 调用次数)
{
  let calls = 0;
  const rules = await runDecision(input({ point: "trigger.filter" }), {
    rules: () => [{ decision: "ignore", note: "noise/广告" }],
    systemOne: () => (calls++, { decision: "accept", confidence: 1 }),
    systemTwo: () => (calls++, { decision: "accept", confidence: 1 }),
  });
  assert.equal(calls, 0, "规则命中→零模型调用(计量断言)");
  assert.equal(rules.mode, "rule");
  assert.equal(rules.decision, "ignore", "规则=宪法:命中即终审");

  const judged = await runDecision(input(), {
    rules: () => [],
    systemOne: () => (calls++, { decision: "to:bob", confidence: 0.9 }),
    systemTwo: () => (calls++, { decision: "to:carol", confidence: 0.9 }),
  });
  assert.equal(calls, 1, "未命中→判断层(只调判断层)");
  assert.equal(judged.mode, "system_one");

  const low = await runDecision(input(), {
    rules: () => [],
    systemOne: () => ({ decision: "to:bob", confidence: 0.4 }),
    systemTwo: () => ({ decision: "to:carol", confidence: 0.9 }),
  });
  assert.equal(low.mode, "system_two", "低置信→agent");
  assert.ok(low.funnel.some((s) => s.mode === "system_one" && (s.note ?? "").includes("低置信")), "漏斗留低置信痕(可回放)");

  const dead = await runDecision(input(), { rules: () => [], systemOne: () => null, systemTwo: () => null });
  assert.equal(dead.decision, "waiting_human", "全不确定→waiting_human(真故障:什么都不确定仍落人工)");
  assert.equal(dead.escalated, true);
  console.log("① 级联漏斗: OK");
}

// ② 高频封顶:trigger.filter 不给 agent 通道
{
  let agentCalls = 0;
  const r = await runDecision(input({ point: "trigger.filter" }), {
    rules: () => [],
    systemOne: () => null,
    systemTwo: () => (agentCalls++, { decision: "x", confidence: 1 }),
  });
  assert.equal(agentCalls, 0, "封顶断言:agent 开着也不调(计量零)");
  assert.equal(r.decision, "waiting_human", "封顶后不确定→人裁");
  console.log("② 高频封顶: OK");
}

// ③ 规则冲突:不自动仲裁(人裁+留痕+通知)
{
  const input3 = input({ point: "trigger.filter", state: { text: "冲突样本" } });
  const r = await runDecision(input3, { rules: () => [{ decision: "accept", note: "r1" }, { decision: "ignore", note: "r2" }] });
  assert.equal(r.conflict, true, "冲突检出");
  assert.equal(r.decision, "waiting_human", "冲突→人裁(不自动仲裁)");
  assert.equal(r.escalated, true);
  const before = events("decision.conflict");
  engine.recordDecision(input3, r);
  const row = engine.decisionLog({ point: "trigger.filter", limit: 1 })[0];
  assert.equal(row.conflict, 1, "冲突留痕 decision_log.conflict");
  assert.ok(JSON.parse(row.funnel).length >= 2, "漏斗记双方结论(可回放)");
  assert.equal(events("decision.conflict"), before + 1, "用户收到决策通知(decision.conflict 域事件)");
  console.log("③ 冲突人裁: OK");
}

// ④ 回放 + 归档轮转(归档面仍可查)
{
  const input4 = input({ point: "dispatch.route", state: { text: "回放样本" } });
  const r = await runDecision(input4, { rules: () => [], systemOne: () => ({ decision: "to:bob", confidence: 0.72 }) });
  engine.recordDecision(input4, r);
  const rows = engine.decisionLog({ point: "dispatch.route", limit: 10 });
  assert.ok(rows.length >= 1, "decision_log 可查");
  assert.equal(rows[0].confidence, 0.72, "置信可查");
  assert.ok(JSON.parse(rows[0].funnel)[0].mode === "rule", "漏斗全路径可回放(首步=规则未命中)");
  const store = new LocalAssetStore(join(state, "assets"));
  const n = engine.archiveDecisionLog(store, new Date(Date.now() + 60_000).toISOString());
  assert.ok(n >= 2, `归档轮转 ${n} 行`);
  assert.equal(engine.decisionLog({ limit: 100 }).length, 0, "库内只留活跃窗口");
  const archived = engine.readDecisionArchive(store);
  assert.equal(archived.length, n, "归档轮转后仍在归档面可查");
  assert.ok(archived.some((a) => a.conflict === 1), "冲突行随档保留(审计可溯)");
  console.log("④ 回放+归档: OK");
}

// ⑤ 空槽位降级:级联缩短 + doctor 显式警告
{
  const input5 = input({ point: "trigger.filter", state: { text: "缺判断层" } });
  const r = await runDecision(input5, { rules: () => [] });
  assert.equal(r.degraded, true, "显式降级留痕");
  assert.equal(r.decision, "accept", "降级条款:存疑送审(默认条款)");
  assert.ok(r.funnel.some((s) => (s.degraded ?? "").includes("缺判断层")), "降级注记=成本警告文案");
  engine.recordDecision(input5, r);
  assert.equal(events("decision.degraded") >= 1, true, "降级发域事件(不静默)");
  const w = decisionSlotWarnings({ system_one: false });
  assert.equal(w.length, 1, "doctor 警告文案在位");
  assert.ok(w[0].includes("system_one") && w[0].includes("成本警告"), `警告点明槽位与成本:${w[0]}`);
  assert.equal(decisionSlotWarnings({ system_one: true }).length, 0, "槽位齐不警告");
  console.log("⑤ 空槽位降级: OK");
}

// ⑥ trigger.filter 真链(Triage+假 gw):说不准→人裁;缺判断层→送审(降级)
{
  const script = [];
  const captured = [];
  const gw = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      captured.push(JSON.parse(b));
      const resp = script.shift() ?? {
        id: "c",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "已派单诊断" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(resp));
    });
  });
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${gw.address().port}/v1`;
  const router = new Router({ engine, db: engine.db, gwBaseUrl: base, alias: "e" });

  // ⑥a 模型说不准(garbage)=真故障 → 落人工(不再无限重试)(本套考漏斗,全实时;双轨分流归 trigger-window-test)
  const triageA = new Triage(engine, router, { gwBaseUrl: base, filterAlias: "tiny", realtimeMatch: "." });
  script.push({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "说不好,两边都有道理" }, finish_reason: "stop" }], usage: {} });
  engine.addTrigger({ source: "webhook", kind: "x", text: "一条说不准的事件" });
  await triageA.tick();
  const rowA = engine.listTriggers(5)[0];
  assert.equal(rowA.status, "waiting_human", "真故障用例:说不准→人裁(不无限重试)");
  assert.ok(rowA.verdict.includes("人裁"), `verdict 点明人裁:${rowA.verdict}`);
  assert.ok(engine.decisionLog({ subject: `trigger:${rowA.id}`, limit: 1 })[0]?.mode === "human", "decision_log 留漏斗(终审=human)");

  // ⑥b 缺判断层 → 存疑送审(降级条款+成本警告留痕)
  const triageB = new Triage(engine, router, { gwBaseUrl: base, realtimeMatch: "." });
  engine.addTrigger({ source: "webhook", kind: "y", text: "无判断层时的事件" });
  await triageB.tick();
  const rowB = engine.listTriggers(5).find((r) => r.kind === "y");
  assert.equal(rowB.status, "routed", "缺判断层:存疑送审(默认条款)");
  assert.equal(rowB.verdict_by, "review", "verdict_by=review(沿用既有词表)");
  const logB = engine.decisionLog({ subject: `trigger:${rowB.id}`, limit: 1 })[0];
  assert.ok(JSON.parse(logB.funnel).some((s) => (s.degraded ?? "").length > 0), "降级在漏斗留痕");

  // ⑥c 规则冲突 → 人裁 + 通知
  const triageC = new Triage(engine, router, { gwBaseUrl: base, realtimeMatch: ".", rules: [{ kind: "z", action: "accept" }, { kind: "z", action: "ignore" }] });
  engine.addTrigger({ source: "webhook", kind: "z", text: "两条规则打架" });
  await triageC.tick();
  const rowC = engine.listTriggers(5).find((r) => r.kind === "z");
  assert.equal(rowC.status, "waiting_human", "规则冲突→人裁(不自动仲裁)");
  assert.ok(rowC.verdict.includes("冲突"), `verdict 点明冲突:${rowC.verdict}`);
  assert.ok(engine.decisionLog({ subject: `trigger:${rowC.id}`, limit: 1 })[0]?.conflict === 1, "冲突留痕");

  gw.close();
  console.log("⑥ trigger.filter 真链: OK");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("decision-test: OK");
