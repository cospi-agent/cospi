// issue#74 验收:
//   ① 无盘启动 Engine:内存/替代 SQLite 驱动 + PURE_HOST → submit → execPoll → execClaim → execReport
//      → usage_ledger 闭环,全程零文件产物(替代驱动=记账代理,证明 SqliteDriver 缝真被走);
//   ② modelgw 可 fetch(new Request(...)) 直驱:鉴权(401/403)、转发(假上游)、计量回调(recordLedger)
//      与 /admin/health 版本身份、/v1/models 脱敏——不启 node:http 端口。
// 用法: node tools/portable-core-test.mjs
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const box = mkdtempSync(join(tmpdir(), "cospi-portable-test-"));
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

// ---------- ① 无盘 Engine 闭环(内存驱动 + 记账代理驱动双验) ----------
const core = await import("../packages/core/src/index.ts");
const { Engine, PURE_HOST, openDb, migrate } = core;

// node:sqlite 内存驱动只是「执行引擎」;外面套一层记账代理=替代驱动(SqliteDriver 缝真的被使用)。
const { DatabaseSync } = await import("node:sqlite");
const raw = new DatabaseSync(":memory:");
let execCalls = 0;
const countingDriver = {
  exec: (sql) => {
    execCalls++;
    return raw.exec(sql);
  },
  prepare: (sql) => {
    const stmt = raw.prepare(sql);
    return {
      run: (...p) => stmt.run(...p),
      get: (...p) => stmt.get(...p),
      all: (...p) => stmt.all(...p),
      setReturnArrays: (t) => stmt.setReturnArrays(t),
    };
  },
  close: () => raw.close(),
};
const db = openDb(countingDriver);
migrate(db);
ok(execCalls > 0, `建表走替代驱动的 exec(计数 ${execCalls})`);

const stateDir = join(box, "never-created"); // 故意不存在:全程不许落盘
const engine = new Engine(stateDir, { db, host: PURE_HOST });
ok(!existsSync(stateDir), "PURE_HOST 构造零磁盘(stateDir 未被创建)");
ok(engine.getTicket("nope") === undefined, "查询面可用");

const sub = engine.submit({ text: "无盘闭环测试", user: "portable", execHint: "external", caps: ["run"] });
ok(typeof sub.ticketId === "string" && sub.ticketId.length > 0, `submit 建单 ${sub.ticketId}`);
const polled = engine.execPoll(["run"], 5, "w1");
ok(polled.some((t) => t.ticket_id === sub.ticketId), `execPoll 见单(${polled.length})`);
const claim = engine.execClaim("w1", sub.ticketId, ["run"]);
ok(claim.ok === true, `execClaim 领单(${claim.ok ? claim.leaseId : JSON.stringify(claim)})`);
const rep = engine.execReport(claim.ok ? claim.leaseId : "", true, { result: "done", usage: { tokens_in: 11, tokens_out: 7, cost: 0.5 } });
ok(rep.ok === true, `execReport 交卷(${JSON.stringify(rep)})`);
const ledger = engine.db.select().from(core.schema.usageLedger).all();
ok(ledger.length === 1 && ledger[0].tokens_in === 11 && ledger[0].cost === 0.5, `usage_ledger 闭环(${JSON.stringify(ledger[0] ?? null)})`);
ok(!existsSync(stateDir), "闭环跑完依旧零文件产物(无盘成立)");
const stamp = engine.getTicket(sub.ticketId);
ok(stamp.asset_sha === "(pure)" && stamp.asset_dirty === 0, `纯域票面资产记 (pure)(${stamp.asset_sha})`);
ok(execCalls >= 12, `全程走注入驱动(建表 6 + 业务闭环 ${execCalls - 6})`);

// ---------- ② modelgw fetch(new Request) 直驱:鉴权 / 转发 / 计量 ----------
const modelgw = await import("../packages/modelgw/src/index.ts");
const { createGwFetch, makeAuthGate } = modelgw;

const upstreamHits = [];
const upstream = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => {
    body += c;
  });
  req.on("end", () => {
    upstreamHits.push({ url: req.url, auth: req.headers.authorization ?? null });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl-mock",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "mock",
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const upBase = `http://127.0.0.1:${upstream.address().port}/v1`;

const ledgerRows = [];
const config = {
  port: 0,
  default_alias: "mock",
  aliases: { mock: { base: upBase, key: "upstream-secret", model: "mock", class: "s", transport: "direct" } },
};
const gwFetch = createGwFetch({
  config,
  reload: () => config,
  recordLedger: (rec) => ledgerRows.push(rec),
  auth: makeAuthGate(() => ["sekret"], () => ({ ptoken: { user: "panel-user", scope: "panel" } })),
  version: "9.9.9-test",
});

// /admin/health 免鉴权 + 版本身份
const health = await gwFetch(new Request("http://gw.local/admin/health"));
const healthBody = await health.json();
ok(health.status === 200 && healthBody.ok === true && healthBody.version === "9.9.9-test", `fetch 直驱 health 版本身份(${JSON.stringify(healthBody)})`);

// 鉴权:裸请求 401;panel 票面进 chat 面 403;admin 票放行
const bare = await gwFetch(new Request("http://gw.local/v1/chat/completions", { method: "POST", body: "{}" }));
ok(bare.status === 401, `裸 chat 请求 401(${bare.status})`);
const panel = await gwFetch(new Request("http://gw.local/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer ptoken" }, body: "{}" }));
ok(panel.status === 403, `panel 票面进 chat 面 403(${panel.status})`);

// /v1/models:票面可达且不泄 key/base
const models = await gwFetch(new Request("http://gw.local/v1/models", { headers: { authorization: "Bearer sekret" } }));
const modelsBody = await models.json();
ok(models.status === 200 && modelsBody.data?.[0]?.id === "mock", "/v1/models 可达");
ok(!JSON.stringify(modelsBody).includes("upstream-secret") && !JSON.stringify(modelsBody).includes(upBase), "/v1/models 不泄上游 key/base");

// 转发 + 计量回调:chat → 假上游 → recordLedger 记账
const chatRes = await gwFetch(new Request("http://gw.local/v1/chat/completions", {
  method: "POST",
  headers: { authorization: "Bearer sekret", "x-mastrap-attribution": JSON.stringify({ user: "alice", purpose: "probe" }) },
  body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "ping" }] }),
}));
const chatBody = await chatRes.json();
ok(chatRes.status === 200 && chatBody.choices?.[0]?.message?.content === "pong", `chat 转发成功(${chatRes.status})`);
ok(upstreamHits.length === 1 && upstreamHits[0].auth === "Bearer upstream-secret", `上游收到转发且带上游凭据(${JSON.stringify(upstreamHits[0] ?? null)})`);
ok(ledgerRows.length === 1 && ledgerRows[0].status === "ok" && ledgerRows[0].identity === "alice" && ledgerRows[0].tokens_in === 3, `计量回调入账(${JSON.stringify(ledgerRows[0] ?? null)})`);

// 未知路由=未接管(返回 null,交给装配侧自己的面;先过票面闸,裸请求在闸上就被拒)
ok((await gwFetch(new Request("http://gw.local/v1/unknown", { headers: { authorization: "Bearer sekret" } }))) === null, "未知路由返回 null(不吞管理面)");

upstream.close();
rmSync(box, { recursive: true, force: true });
console.log(fails ? `portable-core-test: ${fails} 项失败` : "portable-core-test: 无盘闭环 + fetch 直驱 ✓");
if (fails) process.exitCode = 1;
