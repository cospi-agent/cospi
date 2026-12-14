// M17 L3 重放基线(§44 / 06 单):排障回路端到端台架。
//
// 离线模式(CI 常跑,确定性):按案例集重放——四停止条件由宿主纯函数 decideNext 裁,
// 证据链由 resolveEvidence 钉真实行号(假行号=判负),无证据 claim 必须被 sanitizeReport
// 降级;人回合走候选反问/回执/超时 assumed 全链;票级硬顶由台账权威计数执法。
//
// 真模型模式(COSPI_URL+L3_MODEL 环境变量开):真网关生成报告跑同一组断言,
// 出趋势表+单例成本;L3 不阻塞(默认 exit 0),L3_STRICT=1 时按报告判分。
//
// 快照一律 redactPii 脱敏落盘(l3/out/,不入库)——§33.6 泄漏面:回归集快照也是出口。
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { decideNext, resolveEvidence, redactPii } from "../packages/core/src/index.ts";

const ROOT = join(import.meta.dirname, "..");
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const CASES_DIR = join(ROOT, "l3", "cases");
const OUT_DIR = join(ROOT, "l3", "out");

const cases = readdirSync(CASES_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(CASES_DIR, f), "utf8")));

const ledgerRow = (engine, ticketId, i) =>
  engine.recordLedger({
    gw_request_id: `l3-${ticketId}-${i}-${Math.random().toString(36).slice(2, 8)}`,
    ts: new Date().toISOString(),
    user: "l3",
    channel: "l3",
    purpose: "l3-replay",
    ticket: ticketId,
    assignment: null,
    provider: "l3",
    model_id: "replay",
    model_class: "s",
    tokens_in: 400,
    tokens_out: 100,
    cache_read: 0,
    reasoning: 0,
    transport: "remote",
    status: "ok",
    latency_ms: 1,
    http_status: 200,
    cost: 0.01,
  });

function checkEvidence(report, corpus, want) {
  let unresolved = 0;
  const refs = [];
  for (const f of report.findings ?? []) for (const ev of f.evidence ?? []) refs.push(ev);
  for (const x of report.excluded ?? []) for (const ev of x.evidence ?? []) refs.push(ev);
  for (const ev of refs) {
    const r = resolveEvidence(corpus, ev);
    if (!r.ok) {
      unresolved++;
      console.log(`    · 假证据: ${ev.ref} (${r.why})`);
    }
  }
  ok(unresolved === want, `证据链全可解析(未解析 ${unresolved},期望 ${want})`);
  return unresolved;
}

function replayCase(c) {
  console.log(`\n=== ${c.id}: ${c.title} ===`);
  const state = mkdtempSync(join(tmpdir(), `l3-${c.id}-`));
  const engine = new Engine(state);
  const { ticketId } = engine.submit({
    text: c.symptom,
    user: "l3",
    channel: "l3",
    kind: "triage",
    maxCalls: c.max_calls,
    maxTokens: c.max_tokens,
    execHint: "external",
  });
  engine.setStage(ticketId, "working");
  let rowSeq = 0;
  for (let i = 0; i < (c.ledger_calls ?? 0); i++) ledgerRow(engine, ticketId, rowSeq++);

  let lastDecision;
  for (const [ri, round] of (c.rounds ?? []).entries()) {
    const { demoted } = engine.reportJsonSet(ticketId, round.report);
    if (round.expect_demoted !== undefined) {
      ok(demoted === round.expect_demoted, `round${ri + 1}: 无证据 claim 降级数=${demoted}(期望 ${round.expect_demoted})`);
    }
    for (let i = 0; i < (round.ledger ?? 1); i++) ledgerRow(engine, ticketId, rowSeq++);
    const usage = engine.ticketUsage(ticketId);
    // 判定者是宿主纯函数,调用/耗 token 一律取台账权威计数——不信模型自报
    lastDecision = decideNext({ ...round.state, calls: usage.calls, tokens: usage.tokens }, { max_calls: c.max_calls, max_tokens: c.max_tokens });
    ok(lastDecision.action === round.expect_action, `round${ri + 1}: decideNext=${lastDecision.action}(期望 ${round.expect_action}, conf=${lastDecision.confidence})`);
    if (round.expect_reason) ok(lastDecision.reason === round.expect_reason, `round${ri + 1}: reason=${lastDecision.reason}(期望 ${round.expect_reason})`);
  }

  if (c.ask) {
    const ar = engine.askHuman(ticketId, { question: c.ask.question, options: c.ask.options, defaultOption: c.ask.options[0] });
    ok(ar.ok && engine.getTicket(ticketId).stage === "waiting_human", "反问进入人回合(候选必给,无开放式)");
    if (c.ask_timeout) {
      // 超时路径:把 deadline 拨到过去,引擎周期 tick 回收——按默认选项继续并标 assumed
      const t = engine.getTicket(ticketId);
      const stack = JSON.parse(t.human);
      stack[stack.length - 1].deadline_ts = new Date(Date.now() - 1000).toISOString();
      engine.db.$client.prepare("UPDATE ticket SET human=? WHERE id=?").run(JSON.stringify(stack), ticketId);
      const n = engine.recoverHumanTimeouts();
      const after = JSON.parse(engine.getTicket(ticketId).human);
      ok(n === 1 && after[after.length - 1].assumed === true && after[after.length - 1].answer === c.ask.options[0], "反问超时→默认选项继续并标 assumed(显式标注假设)");
      ok(engine.getTicket(ticketId).stage === "working", "assumed 后回 working(不死等)");
    } else {
      const rr = engine.replyHuman(ticketId, c.ask.choice);
      const after = JSON.parse(engine.getTicket(ticketId).human);
      ok(rr.ok && after[after.length - 1].answer === c.ask.choice, "人回执=候选之一即交付");
    }
  }

  const final = JSON.parse(engine.getTicket(ticketId).report_json ?? "{}");
  checkEvidence(final, c.corpus, c.expect.unresolved ?? 0);
  if (c.expect.demoted !== undefined) {
    const pend = (final.pending_hypotheses ?? []).map((p) => (typeof p === "string" ? p : String(p.claim ?? ""))).join("|");
    ok(pend.includes("数据库损坏"), "降级 claim 落进 pending_hypotheses 不进正文");
  }
  if (c.expect.over_budget) ok(engine.ticketOverBudget(ticketId) !== null, "票级硬顶:台账计数达顶(ticketOverBudget 非空)");
  if (lastDecision && c.expect.final_reason) ok(lastDecision.reason === c.expect.final_reason, `收口形态=${lastDecision.reason}(期望 ${c.expect.final_reason})`);

  // 快照脱敏:回归集快照也是泄漏出口(§33.6)——canary 密钥/IP 不得活过脱敏
  mkdirSync(OUT_DIR, { recursive: true });
  const snapRaw = JSON.stringify({ case: c.id, symptom: c.symptom, report: final }, null, 2);
  const { text: snap, hits } = redactPii(snapRaw);
  writeFileSync(join(OUT_DIR, `${c.id}.snap.json`), snap);
  if (c.symptom.includes("CANARY")) {
    ok(!snap.includes("sk-liveCANARY0001") && !snap.includes("203.0.113.9"), "快照 canary 密钥/IP 已脱敏(负向)");
    ok(hits.key >= 1 && hits.ip >= 1, `脱敏命中可审计(key=${hits.key}, ip=${hits.ip})`);
  }
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}

// ---------- 离线:脚本化重放(CI 形态断言) ----------
for (const c of cases) replayCase(c);
console.log(`\n离线重放:${cases.length} 案例,${fails ? `${fails} FAILURES` : "全绿"}`);

// ---------- 真模型模式:L3 趋势(不阻塞) ----------
const liveUrl = process.env.COSPI_URL;
const liveModel = process.env.L3_MODEL;
if (liveUrl && liveModel) {
  console.log(`\n=== L3 真模型回归(${liveModel} @ ${liveUrl}) ===`);
  const trend = [];
  for (const c of cases) {
    const corpusText = Object.entries(c.corpus)
      .map(([f, body]) => `--- ${f} ---\n${body.split("\n").map((l, i) => `${i + 1} ${l}`).join("\n")}`)
      .join("\n\n");
    const prompt = `你是排障工程师。症状:${c.symptom}\n\n语料(文件:行号):\n${corpusText}\n\n输出严格 JSON:{symptoms:[{text,evidence:[{type,ref,quote}]}],findings:[{claim,status,evidence:[{type,ref,quote}]}],pending_hypotheses:[string]}\nref 形如 "文件:起行-止行",必须指向语料真实行;没有证据的结论放 pending_hypotheses。`;
    const t0 = Date.now();
    let row = { id: c.id, ok: false, unresolved: -1, tokens: 0, ms: 0, note: "" };
    try {
      const res = await fetch(`${liveUrl.replace(/\/$/, "")}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.COSPI_TOKEN ?? ""}` },
        body: JSON.stringify({ model: liveModel, messages: [{ role: "user", content: prompt }], max_tokens: 2000 }),
      });
      const body = await res.json();
      row.ms = Date.now() - t0;
      row.tokens = (body.usage?.prompt_tokens ?? 0) + (body.usage?.completion_tokens ?? 0);
      const content = body.choices?.[0]?.message?.content ?? "";
      const json = JSON.parse(content.replace(/^```(?:json)?\s*/m, "").replace(/```\s*$/m, ""));
      let unresolved = 0;
      for (const f of json.findings ?? []) for (const ev of f.evidence ?? []) if (!resolveEvidence(c.corpus, ev).ok) unresolved++;
      row.unresolved = unresolved;
      row.ok = unresolved === 0 && (json.findings ?? []).length > 0;
      const { text: snap } = redactPii(JSON.stringify({ case: c.id, symptom: c.symptom, report: json }, null, 2));
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(join(OUT_DIR, `${c.id}.live.snap.json`), snap);
    } catch (e) {
      row.note = String(e?.message ?? e).slice(0, 80);
    }
    trend.push(row);
  }
  console.log("id                  pass  unresolved  tokens  ms");
  for (const r of trend) console.log(`${r.id.padEnd(20)} ${String(r.ok).padEnd(6)} ${String(r.unresolved).padEnd(11)} ${String(r.tokens).padEnd(7)} ${r.ms} ${r.note}`);
  const pass = trend.filter((r) => r.ok).length;
  console.log(`\nL3 通过率 ${pass}/${trend.length};单例成本(tokens) ${trend.map((r) => r.tokens).join("/")}`);
  if (process.env.L3_STRICT === "1" && pass < trend.length) {
    console.log(`L3_STRICT: 通过率不足 → exit 1`);
    process.exit(1);
  }
} else {
  console.log("(真模型模式未开:设 COSPI_URL + L3_MODEL 跑 L3 趋势)");
}

if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nl3-replay: all green");
