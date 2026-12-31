// issue#124 场景路由组③(按场景记账 + 场景预算帽执法)验收:场景日帽三态(hard 429 含 scene+used+cap / soft 每场景每日一次不拦)、
// 按人只记录不拦(同场景两人都记 ledger.identity、拦截按 scene 聚合)、个人场景帽(场景名=user 名)、scene 键控 inflight、
// principals 同名兼容回退 / 场景优先、显式覆盖绕组不绕帽、本地日分日。真 gateway + 桩上游,确定性,CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { parseRoutes, sceneBudgetOf } from "../packages/core/src/routes.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails += 1;
};

const PRINCIPALS = {
  "bob-tok": { user: "bob", scope: "chat", hard_cny: 0.05, soft_cny: 0.03 },
  "alice-tok": { user: "alice", scope: "chat" },
  "wuyiwei-tok": { user: "wuyiwei", scope: "chat", hard_cny: 999, soft_cny: 1 },
};
const ROUTES = parseRoutes(JSON.stringify({
  version: 1,
  scenes: {
    ask: { members: ["cheap"], routing: "order", budget: { hard_cny: 0.05, soft_cny: 0.03 } },
    solo: { members: ["cheap"], routing: "order", budget: { hard_cny: 0.04, soft_cny: 0.01 } },
    team: { members: ["cheap"], routing: "order", budget: { hard_cny: 0.06 } },
    wuyiwei: { members: ["cheap"], routing: "order", budget: { hard_cny: 0.04 } },
    bob: { members: ["cheap"], routing: "order" },
    open: { members: ["cheap"], routing: "order" },
    gate: { members: ["cheap"], routing: "order", budget: { hard_cny: 0.10 } },
    daycap: { members: ["cheap"], routing: "order", budget: { hard_cny: 0.05 } },
  },
  override: { explicit_alias: "bypass_scene" },
}));

let slowMs = 0;
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (slowMs > 0) await new Promise((r) => setTimeout(r, slowMs));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: "u", object: "chat.completion", created: 0, model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
  }));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));

// 每次调用实测成本 = 1000 in × 0.02/1k = 0.02 元(确定性)
const baseAlias = { base: `http://127.0.0.1:${upstream.address().port}/v1`, key: "k", model: "m", class: "s", transport: "local", cost_per_1k_in: 0.02, cost_per_1k_out: 0 };
const config = {
  default_alias: "cheap",
  aliases: { cheap: { ...baseAlias }, other: { ...baseAlias } },
};

const state = mkdtempSync(join(tmpdir(), "scene-budget-"));
const engine = new Engine(state);
const srv = createGwServer({
  config,
  reload: () => config,
  recordLedger: (rec) => {
    engine.recordLedger(rec);
    if (rec.scene) {
      const b = sceneBudgetOf(ROUTES, rec.scene, PRINCIPALS);
      if (typeof b.soft_cny === "number") engine.maybeSoftSceneBudget(rec.scene, b.soft_cny);
    }
  },
  sceneDayCost: (s) => engine.sceneDayCost(s),
  sceneBudgetOf: (s) => sceneBudgetOf(ROUTES, s, PRINCIPALS),
  auth: makeAuthGate(() => ["root-tok"], () => PRINCIPALS),
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

const call = (tok, { user, scene, model = "cheap", content = "hi" }) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${tok}`,
      "x-mastrap-attribution": JSON.stringify({ user, purpose: "test", ...(scene ? { scene } : {}) }),
    },
    body: JSON.stringify({ model, messages: [{ role: "user", content }] }),
  });
const softCount = (scene) =>
  engine.db.$client.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE type='budget.soft' AND subject=?").get(`scene:${scene}`).n;
const sqlCount = (sql, ...p) => engine.db.$client.prepare(sql).get(...p).n;

// ---- ① 场景日帽三态:未到 → 放行 / soft 一次/日/场景不拦 / 超 → 429(含 scene+used+cap) ----
{
  ok((await call("alice-tok", { user: "alice", scene: "ask" })).status === 200, "① ask 第 1 笔(0.00→0.02<soft 0.03)放行");
  ok(Math.abs(engine.sceneDayCost("ask") - 0.02) < 1e-9, `① sceneDayCost(ask)=0.02(实测 ${engine.sceneDayCost("ask")})`);
  ok(softCount("ask") === 0, "① 未到 soft 线不发 budget.soft");
  ok((await call("alice-tok", { user: "alice", scene: "ask" })).status === 200, "① ask 第 2 笔(越 soft 0.03)放行且不拦");
  ok(softCount("ask") === 1, `① 越 soft → budget.soft 恰一条(实测 ${softCount("ask")})`);
  ok((await call("alice-tok", { user: "alice", scene: "ask" })).status === 200, "① ask 第 3 笔(0.04<hard 0.05 预检)放行(允许最后一笔越顶)");
  ok(Math.abs(engine.sceneDayCost("ask") - 0.06) < 1e-9, `① 越顶后 0.06(实测 ${engine.sceneDayCost("ask")})`);
  const r = await call("alice-tok", { user: "alice", scene: "ask" });
  const body = JSON.stringify(await r.json());
  ok(r.status === 429, `① 超硬帽 → 429(实测 ${r.status})`);
  ok(/场景日预算耗尽:ask/.test(body) && /已用 0\.0600/.test(body) && /≥ 0\.05/.test(body), `① 429 含 scene+used+cap(${body.replace(/\\"/g, '"').slice(0, 120)})`);
  ok(sqlCount("SELECT COUNT(*) AS n FROM usage_ledger WHERE scene='ask'") === 3, "① 被拒调用不进 ledger(零模型流量)");
  ok(softCount("ask") === 1, `① budget.soft 不重复(实测 ${softCount("ask")})`);
}
// ---- ② soft 按场景独立(另一场景首笔即越 soft → 自己一条,不串账) ----
{
  ok((await call("alice-tok", { user: "alice", scene: "solo" })).status === 200, "② solo 第 1 笔放行");
  ok(softCount("solo") === 1 && softCount("ask") === 1, `② soft 按场景键控:scene:solo 1 条 / scene:ask 仍 1 条`);
  const ev = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='budget.soft' AND subject='scene:solo'").get();
  const d = JSON.parse(ev.data);
  ok(d.scene === "solo" && d.soft === 0.01, `② budget.soft data 带场景与软线(${ev.data})`);
}
// ---- ③ 按人只记录不拦:同场景两人触发都记 ledger.identity;拦截按 scene 聚合(不按人) ----
{
  ok((await call("alice-tok", { user: "alice", scene: "team" })).status === 200, "③ team: alice 第 1 笔放行");
  ok((await call("bob-tok", { user: "bob", scene: "team" })).status === 200, "③ team: bob 第 1 笔放行(同场景聚合 0.02→0.04)");
  ok((await call("bob-tok", { user: "bob", scene: "team" })).status === 200, "③ team: bob 第 2 笔放行(0.04→0.06)");
  const users = engine.db.$client.prepare("SELECT DISTINCT identity FROM usage_ledger WHERE scene='team' ORDER BY identity").all().map((r) => r.identity);
  ok(users.join(",") === "alice,bob", `③ 两人都记在 ledger.identity(${users.join(",")})`);
  const r = await call("alice-tok", { user: "alice", scene: "team" });
  const body = JSON.stringify(await r.json());
  ok(r.status === 429 && /场景日预算耗尽:team/.test(body), `③ alice 自己只用 0.02<0.06 仍被拒:拦截按 scene 聚合不按 user(${r.status})`);
}
// ---- ④ 个人场景帽(场景名=user 名带 budget)+ 场景配了 budget → 场景优先于 principals ----
{
  // wuyiwei 场景 hard 0.04,principals 里 wuyiwei hard 999：场景优先,第 3 笔即 429
  ok((await call("wuyiwei-tok", { user: "wuyiwei", scene: "wuyiwei" })).status === 200, "④ 个人场景 wuyiwei 第 1 笔放行");
  ok((await call("wuyiwei-tok", { user: "wuyiwei", scene: "wuyiwei" })).status === 200, "④ 个人场景 wuyiwei 第 2 笔(0.04 达帽前预检)放行");
  const r = await call("wuyiwei-tok", { user: "wuyiwei", scene: "wuyiwei" });
  const body = JSON.stringify(await r.json());
  ok(r.status === 429 && /场景日预算耗尽:wuyiwei 已用 0\.0400 ≥ 0\.04/.test(body), `④ 场景帽优先于 principals(999)(${r.status} ${body.slice(0, 100)})`);
}
// ---- ⑤ 兼容回退:场景无 budget + 同名 principal 有 hard_cny/soft_cny → 生效 ----
{
  ok((await call("bob-tok", { user: "bob", scene: "bob" })).status === 200, "⑤ 兼容回退 bob 第 1 笔放行");
  ok((await call("bob-tok", { user: "bob", scene: "bob" })).status === 200, "⑤ 兼容回退 bob 第 2 笔放行(越 principals.soft 0.03)");
  ok(softCount("bob") === 1, `⑤ 兼容回退 soft → budget.soft 一条(实测 ${softCount("bob")})`);
  ok((await call("bob-tok", { user: "bob", scene: "bob" })).status === 200, "⑤ 兼容回退 bob 第 3 笔放行(0.04<0.05 预检,越顶一笔)");
  const r = await call("bob-tok", { user: "bob", scene: "bob" });
  const body = JSON.stringify(await r.json());
  ok(r.status === 429 && /场景日预算耗尽:bob 已用 0\.0600 ≥ 0\.05/.test(body), `⑤ 兼容回退 hard_cny 生效(${r.status})`);
  // 无预算场景:只记账不设帽;无 scene:不设帽
  for (let i = 0; i < 4; i++) await call("bob-tok", { user: "bob", scene: "open" });
  ok(engine.sceneDayCost("open") === 0.08, `⑤ open 场景无限额:4 笔 0.08 照放(${engine.sceneDayCost("open")})`);
  const bare = await call("bob-tok", { user: "bob" });
  ok(bare.status === 200, `⑤ 无 scene 请求不设帽(bob 已在 bob 场景 0.06>0.05 仍放行):${bare.status}`);
}
// ---- ⑥ 显式覆盖绕组不绕帽:body.model=other(≠default) 且归属 ask(已耗尽)→ 照样 429 ----
{
  const r = await call("alice-tok", { user: "alice", scene: "ask", model: "other" });
  const body = JSON.stringify(await r.json());
  ok(r.status === 429 && /场景日预算耗尽:ask/.test(body), `⑥ 显式 alias 覆盖仍吃解析场景帽(${r.status})`);
}
// ---- ⑦ 并发闸(scene 键控 inflight;零在途允许最后一笔越顶;完成后零残留) ----
{
  // 预置今日已用 0.06(hard 0.10);长 prompt 让 est ≈ 0.1 → 首笔靠「零在途允许越顶」放行,在途第二笔被并发闸拒
  engine.db.$client.prepare("INSERT INTO usage_ledger (gw_request_id, ts, identity, scene, cost, basis) VALUES (?,?,?,?,?,?)")
    .run("seed-gate", new Date().toISOString(), "alice", "gate", 0.06, "settled");
  const long = "x".repeat(5000);
  slowMs = 400;
  const p1 = call("alice-tok", { user: "alice", scene: "gate", content: long });
  await new Promise((r) => setTimeout(r, 100));
  const r2 = await call("alice-tok", { user: "alice", scene: "gate", content: long });
  const b2 = JSON.stringify(await r2.json());
  const r1 = await p1;
  slowMs = 0;
  ok(r1.status === 200, `⑦ 在途首笔靠「零在途最后一笔越顶」放行(${r1.status})`);
  ok(r2.status === 429 && /并发预算闸/.test(b2) && /场景 gate/.test(b2), `⑦ 第二条并发被 scene 键控并发闸拒(${r2.status} ${b2.slice(0, 110)})`);
  ok(Math.abs(engine.sceneDayCost("gate") - 0.08) < 1e-9, `⑦ 首笔落账 0.06+0.02=0.08(实测 ${engine.sceneDayCost("gate")})`);
  // 零残留:再次发一笔(同长 prompt,est≈0.1):只有 inflight 已清 0 才会命中「零在途越顶」放行
  const r3 = await call("alice-tok", { user: "alice", scene: "gate", content: long });
  ok(r3.status === 200, `⑦ finally 清 inflight(完成后再发可再吃「零在途越顶」,got ${r3.status})`);
}
// ---- ⑧ 本地日分日(跨零点)+ 两本账不混算 ----
{
  const yst = new Date(Date.now() - 24 * 3600_000).toISOString();
  engine.db.$client.prepare("INSERT INTO usage_ledger (gw_request_id, ts, identity, scene, cost, basis) VALUES (?,?,?,?,?,?)")
    .run("seed-yday", yst, "alice", "daycap", 1.0, "settled");
  engine.db.$client.prepare("INSERT INTO usage_ledger (gw_request_id, ts, identity, scene, cost, basis) VALUES (?,?,?,?,?,?)")
    .run("seed-ext", new Date().toISOString(), "alice", "daycap", 1.0, "reported_external");
  ok(engine.sceneDayCost("daycap") === 0, `⑧ 昨日 1.0 元 + 今日 reported_external 1.0 元都不计入今日 settled 场景花费(实测 ${engine.sceneDayCost("daycap")})`);
  const r = await call("alice-tok", { user: "alice", scene: "daycap" });
  ok(r.status === 200, `⑧ 昨日耗尽不落今日:今日首笔放行(${r.status})`);
  ok(Math.abs(engine.sceneDayCost("daycap") - 0.02) < 1e-9, `⑧ 今日 sceneDayCost=0.02(实测 ${engine.sceneDayCost("daycap")})`);
}

srv.close();
upstream.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log(fails === 0 ? "scene-budget: 全部通过" : `scene-budget: ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
