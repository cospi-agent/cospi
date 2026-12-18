// issue#125 场景路由组④(降级链 + #101 健康联动 + 全链尽 fail-closed)验收:
// 首选健康→直用(零多余跳)/ 首选失效→下一跳(断言跳数+每跳留账)/ 全链尽→错误卡(不静默)/
// alias 健康失效(env 标 invalid)→ 直接跳过 / 场景帽 429 不跳链 / 链尾兜底(缺省 worker、自声明链尾生效)/
// 失败跳零成本不重复扣费。真 gateway + 三个桩上游,确定性,CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { parseRoutes, sceneBudgetOf } from "../packages/core/src/routes.ts";
import { createGwFetch } from "../packages/modelgw/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails += 1;
};

const mkUpstream = (status, body) =>
  createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
const GOOD = {
  id: "u", object: "chat.completion", created: 0, model: "good-model",
  choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
};
const good = mkUpstream(200, GOOD);
const bad = mkUpstream(500, { error: { message: "upstream boom" } });
const auth = mkUpstream(401, { error: { message: "invalid api key" } });
await Promise.all([good, bad, auth].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));

const aliasCfg = (srv, model) => ({
  base: `http://127.0.0.1:${srv.address().port}/v1`, key: "k", model,
  class: "s", transport: "local", cost_per_1k_in: 0.02, cost_per_1k_out: 0,
});
const config = {
  default_alias: "worker",
  aliases: {
    a_bad: aliasCfg(bad, "bad-model"),
    a_auth: aliasCfg(auth, "auth-model"),
    a_good: aliasCfg(good, "good-model"),
    worker: aliasCfg(good, "good-model"),
  },
};
const ROUTES = parseRoutes(JSON.stringify({
  version: 1,
  scenes: {
    chain: { members: ["a_bad", "a_good"], routing: "order" },
    allbad: { members: ["a_bad", "a_auth"], routing: "order" },
    cap0: { members: ["a_bad", "a_good"], routing: "order", budget: { hard_cny: 0 } },
  },
}));

const state = mkdtempSync(join(tmpdir(), "scene-chain-"));
const engine = new Engine(state);
const invalid = new Set();
const deps = {
  config,
  reload: () => config,
  recordLedger: (rec) => engine.recordLedger(rec),
  sceneBudgetOf: (s) => sceneBudgetOf(ROUTES, s),
  sceneDayCost: (s) => engine.sceneDayCost(s),
  aliasInvalid: (k) => invalid.has(k),
};
const gw = createGwFetch(deps);

const call = async (body, attr) => {
  const headers = { "content-type": "application/json", ...(attr ? { "x-mastrap-attribution": JSON.stringify(attr) } : {}) };
  const res = await gw(new Request("http://gw.local/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};
const ledgerCount = () => engine.db.$client.prepare("SELECT COUNT(*) AS n FROM usage_ledger").get().n;
const rowsSince = (n) => engine.db.$client.prepare("SELECT model_id, status, cost FROM usage_ledger ORDER BY id").all().slice(n);

// ---- ① 首选健康 → 直用(零多余跳) ----
{
  const n = ledgerCount();
  const r = await call({ model: "a_good", messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "chain", chain: ["a_good", "a_bad"] });
  const rows = rowsSince(n);
  ok(r.status === 200, `① 首选健康直达 200(got ${r.status})`);
  ok(rows.length === 1 && rows[0].status === "ok" && rows[0].model_id === "good-model", `① 零多余跳:只 1 条账且 status=ok(got ${JSON.stringify(rows)})`);
}
// ---- ② 首选失效(上游 500)→ 下一跳成功:断言跳数 + 每跳留账(status 区分 / 失败跳零成本) ----
{
  const n = ledgerCount();
  const r = await call({ model: "a_bad", messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "chain", chain: ["a_bad", "a_good"] });
  const rows = rowsSince(n);
  ok(r.status === 200 && r.json?.choices?.[0]?.message?.content === "pong", `② 首选失效→下一跳成功 200(got ${r.status})`);
  ok(rows.length === 2, `② 跳数=2 且每跳都留账(got ${rows.length}: ${JSON.stringify(rows)})`);
  ok(rows[0].model_id === "bad-model" && rows[0].status !== "ok" && rows[0].cost === 0, `② 失败跳账:status≠ok 且 cost=0(${JSON.stringify(rows[0])})`);
  ok(rows[1].model_id === "good-model" && rows[1].status === "ok" && Math.abs(rows[1].cost - 0.02) < 1e-9, `② 成功跳账:status=ok cost=0.02(${JSON.stringify(rows[1])})`);
  ok(rows.filter((x) => x.status === "ok").length === 1 && Math.abs(rows.reduce((a, x) => a + x.cost, 0) - 0.02) < 1e-9, "② 不重复扣费:只一笔成功成本、失败跳零成本");
  // 模型写进账的 scene 仍是解析场景
  const sceneRow = engine.db.$client.prepare("SELECT scene FROM usage_ledger ORDER BY id DESC LIMIT 1").get();
  ok(sceneRow.scene === "chain", `② 每跳账都记 scene(got ${sceneRow.scene})`);
}
// ---- ③ 全链尽 → fail-closed 错误卡(不静默降级到未声明路径) ----
{
  const n = ledgerCount();
  const r = await call({ model: "a_bad", messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "allbad", chain: ["a_bad", "a_auth"] });
  const rows = rowsSince(n);
  const msg = String(r.json?.error?.message ?? "");
  ok(r.status === 503, `③ 全链尽 503(不静默放行,got ${r.status})`);
  ok(/全链尽/.test(msg) && /a_bad:\d{3}/.test(msg) && /a_auth:401/.test(msg), `③ 错误卡含逐跳原因(${msg.slice(0, 90)})`);
  ok(rows.length === 2 && rows.every((x) => x.status !== "ok" && x.cost === 0), `③ 全链尽每跳留失败账(got ${JSON.stringify(rows)})`);
}
// ---- ④ #101 健康联动:alias 被标失效(env invalid)→ 直接跳过,不再被选 ----
{
  invalid.add("a_bad");
  const n = ledgerCount();
  const r = await call({ model: "a_bad", messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "chain", chain: ["a_bad", "a_good"] });
  const rows = rowsSince(n);
  ok(r.status === 200 && rows.length === 1 && rows[0].model_id === "good-model", `④ 标坏的 alias 被跳过:直接走下一跳,坏 alias 零调用零账(got ${JSON.stringify(rows)})`);
  invalid.add("a_good");
  const before = ledgerCount();
  const r2 = await call({ model: "a_bad", messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "chain", chain: ["a_bad", "a_good"] });
  ok(r2.status === 503 && /无可用候选/.test(String(r2.json?.error?.message ?? "")), `④ 候选全标坏 → fail-closed 503(got ${r2.status})`);
  ok(ledgerCount() === before, "④ 全标坏时零模型流量(无账)");
  invalid.clear();
}
// ---- ⑤ 场景帽 429 是硬闸:不跳次优候选(先于跳链,且不产生任何跳账) ----
{
  const n = ledgerCount();
  const r = await call({ model: "a_bad", messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "cap0", chain: ["a_bad", "a_good"] });
  ok(r.status === 429 && /场景日预算耗尽:cap0/.test(String(r.json?.error?.message ?? "")), `⑤ 场景帽 429(got ${r.status})`);
  ok(ledgerCount() === n, "⑤ 帽触发不跳链:连首选都不发(零跳账)");
}
// ---- ⑥ 链尾兜底:缺省 worker(default_alias)/ 自声明链尾生效 ----
{
  const n = ledgerCount();
  const r = await call({ messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "none" });
  const rows = rowsSince(n);
  ok(r.status === 200 && rows.length === 1 && rows[0].model_id === "good-model", `⑥ 无链回归:落 default_alias(worker,got ${r.status})`);
  const n2 = ledgerCount();
  const r2 = await call({ model: "a_auth", messages: [{ role: "user", content: "hi" }] }, { user: "u1", scene: "chain", chain: ["a_auth", "worker"] });
  const rows2 = rowsSince(n2);
  ok(r2.status === 200 && rows2.length === 2 && rows2[1].status === "ok", `⑥ 自声明链尾生效:auth 失效→ worker 兜底(got ${r2.status} ${JSON.stringify(rows2)})`);
}

for (const s of [good, bad, auth]) s.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log(fails === 0 ? "scene-chain: 全部通过" : `scene-chain: ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
