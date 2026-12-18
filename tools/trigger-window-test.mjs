// issue#108 Trigger 实时/批量双轨验收(攒批归纳/回溯关联/套娃限深/真故障不吞单):
//   ① 双轨:群聊连发 10 条(无@)→ 一个窗口归纳成一次处理(计量断言:window 调用 1 次而非 10);混入 1 条 @ → 实时出列单独处理;
//   ② 归并回溯:窗口归纳产物关联全部源消息(产物含源 id;源行 verdict 含产物 id,双向可回溯);
//   ③ 套娃限深:聚合产物(kind=window)不再触发无限聚合(深度上限=1);
//   ④ 真故障:窗口内混入"需人处理"消息(规则 action=human)→ 不被归纳吞掉,正确流人工(waiting_human)。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { Router } from "../packages/router/src/router.ts";
import { Triage } from "../packages/router/src/triage.ts";

const state = mkdtempSync(join(tmpdir(), "window-"));
const engine = new Engine(state);
const script = [];
const captured = [];
const textResp = (content) => ({
  id: "c",
  object: "chat.completion",
  created: 0,
  model: "e",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const gw = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const body = JSON.parse(b);
    captured.push({ body, purpose: JSON.parse(req.headers["x-mastrap-attribution"] ?? "{}").purpose, router: Array.isArray(body.tools) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(script.shift() ?? textResp("已处理")));
  });
});
await new Promise((r) => gw.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${gw.address().port}/v1`;
const router = new Router({ engine, db: engine.db, gwBaseUrl: base, alias: "e" });
const triage = new Triage(engine, router, { gwBaseUrl: base, filterAlias: "tiny", windowSeconds: 60 });

const windowCalls = () => captured.filter((c) => c.purpose === "window").length;
const expireWindows = () => engine.db.$client.prepare("UPDATE trigger_queue SET next_ts='2000-01-01T00:00:00.000Z' WHERE status='windowing'").run();

// ① 双轨:10 条无@攒一窗(一次归纳);1 条 @ 实时出列
{
  const ids = [];
  for (let i = 0; i < 10; i++) {
    ids.push(engine.addTrigger({ source: "channel", kind: "msg", text: `群里闲聊第 ${i} 条,无重点` }).triggerId);
  }
  await triage.tick(); // 攒窗轮(pendingTriggers 每轮 8 条):零调用
  await triage.tick();
  assert.equal(captured.length, 0, "批量轨攒窗:入窗零模型调用");
  assert.equal(engine.listTriggers(30).filter((t) => t.status === "windowing").length, 10, "10 条全部入窗");

  expireWindows(); // 窗口到期(测试侧确定性回拨 next_ts)
  script.push(textResp("群里在闲聊,无待办。"), textResp("YES"), textResp("已派单"));
  await triage.tick(); // 归并轮:一次压缩归纳 → 聚合产物进漏斗
  assert.equal(windowCalls(), 1, `计量断言:10 条=1 次归纳(window 调用 ${windowCalls()} 次而非 10)`);
  const agg = engine.listTriggers(30).find((t) => t.kind === "window");
  assert.ok(agg && agg.status === "routed", `聚合产物出列处理:${agg?.status}`);

  // ① 后半:@ 点名实时必达
  captured.length = 0;
  script.push(textResp("YES"), textResp("已处理"));
  engine.addTrigger({ source: "channel", kind: "msg", text: "@bob 帮我看下这个" });
  await triage.tick();
  const at = engine.listTriggers(30).find((t) => t.text.includes("@bob"));
  assert.equal(at.status, "routed", "@ 点名实时出列(不入窗)");
  assert.equal(windowCalls(), 0, "@ 那条不进批量轨");
  console.log("① 双轨分流: OK");
}

// ② 归并回溯:产物↔源双向关联
{
  const agg = engine.listTriggers(30).find((t) => t.kind === "window");
  const sources = engine.db.$client.prepare("SELECT id, verdict FROM trigger_queue WHERE verdict_by='windowed'").all();
  assert.equal(sources.length, 10, "10 条源消息全数标记归并");
  for (const s of sources) assert.ok(s.verdict.includes(agg.id), `源行 verdict 指向产物(${s.verdict})`);
  for (const s of sources) assert.ok(agg.text.includes(s.id), "产物文本含全部源 id(可回溯)");
  console.log("② 归并回溯: OK");
}

// ③ 套娃限深:聚合产物不再入窗(kind=window 恒实时,深度上限=1)
{
  const agg = engine.listTriggers(30).find((t) => t.kind === "window");
  assert.notEqual(agg.status, "windowing", "产物不落批量轨");
  captured.length = 0;
  script.push(textResp("YES"), textResp("已处理"));
  engine.addTrigger({ source: "channel", kind: "window", text: "[窗口归纳·2 条] 聚合产物再入队(套娃样本)" });
  await triage.tick();
  const nested = engine.listTriggers(30).find((t) => t.text.includes("套娃样本"));
  assert.equal(nested.status, "routed", "产物再入队仍实时处理(不再聚合)");
  assert.equal(windowCalls(), 0, "套娃限深:产物零归纳调用(不无限套娃)");
  assert.equal(engine.listTriggers(30).filter((t) => t.kind === "window" && t.status === "windowing").length, 0, "无产物滞留批量轨");
  console.log("③ 套娃限深: OK");
}

// ④ 真故障:窗口内混入"需人处理"→ 不被归纳吞掉,流人工
{
  const triageH = new Triage(engine, router, { gwBaseUrl: base, filterAlias: "tiny", windowSeconds: 60, rules: [{ kind: "need-human", action: "human" }] });
  const human = engine.addTrigger({ source: "channel", kind: "need-human", text: "这条需要你审批发布" }).triggerId;
  const others = [];
  for (let i = 0; i < 3; i++) others.push(engine.addTrigger({ source: "channel", kind: "msg", text: `无关闲聊 ${i}` }).triggerId);
  captured.length = 0;
  await triageH.tick();
  const humanRow = engine.db.$client.prepare("SELECT status, verdict FROM trigger_queue WHERE id=?").get(human);
  assert.equal(humanRow.status, "waiting_human", "需人处理实时出列(不被归纳吞掉)");
  assert.ok(humanRow.verdict.includes("人工"), `verdict 点明转人工:${humanRow.verdict}`);
  assert.equal(engine.listTriggers(30).filter((t) => t.status === "windowing" && others.includes(t.id)).length, 3, "其余 3 条照常攒窗");
  assert.equal(windowCalls(), 0, "需人处理消息零归纳调用");
  expireWindows();
  script.push(textResp("闲聊汇总。"), textResp("NO"));
  await triageH.tick(); // 窗口到期:3 条一次归纳(人单不掺入)
  assert.equal(windowCalls(), 1, "剩余 3 条=1 次归纳");
  const agg = engine.listTriggers(30).find((t) => t.kind === "window" && t.text.includes("闲聊汇总"));
  assert.ok(agg && !agg.text.includes(human), "产物不含需人处理消息(未被吞)");
  console.log("④ 真故障不吞单: OK");
}

gw.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("trigger-window-test: OK");
