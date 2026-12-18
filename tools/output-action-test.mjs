// issue#131 actionRef 回调验收(不透明回调引用 = 恰好一次消费 + 时效两道闸,堵「已批按钮再点又生效」与「过期按钮仍可点」):
//   双入口——① /v1/inbound/ 式 HTTP 入站面(测试内薄转发服;单连接 20 路 Promise.all 并发);
//           ② api.onEvent 事件面(PluginHost 迷你插件订阅 reply 事件,回调体内消费 actionRef)。
//   断言:① once_key 幂等(重复铸造=复用原行;消费重放恒拒——单连接 20 路并发恰好一次生效);
//        ② 过期引用 → null + action.error 域事件(过期按钮不可再点,不抛不静默);
//        ③ 点一次后 count≥max_uses 自动失效(固定次数按钮逐次计数、用满转 consumed 后一律拒);
//        ④ 双 Engine(两个 freshEngine 独立库):跨引擎引用=查无此引用(不串账),各账独立、互不双扣。
// 用法: node tools/output-action-test.mjs(自含、确定性;从空库起跑,不依赖 usage_ledger 预置历史)
import { createServer, request, Agent } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { PluginHost } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const box = mkdtempSync(join(tmpdir(), "action-ref-"));
// ④ 双 Engine:freshEngine 模式——各自 stateDir 独立库(不共享 :memory:,不靠预置历史)
const freshEngine = (name) => new Engine(join(box, name));
const relay = freshEngine("relay"); // 消费侧(入站转发面)
const daemon = freshEngine("daemon"); // 发送侧权威

/** 某引擎某 actionRef 的 action.* 域事件(domain_events 行,data 已解析)。 */
// #154:审计事件载荷不带可反查的 `ref` 键了——按 subject(`actionRef:<ref>`)取
const eventsOf = (eng, ref) =>
  eng.db.$client
    .prepare("SELECT type, data FROM domain_events WHERE type LIKE 'action.%' AND subject = ?")
    .all(`actionRef:${ref}`)
    .map((r) => ({ type: r.type, ...JSON.parse(r.data) }));
const refRow = (eng, ref) => eng.db.$client.prepare("SELECT state, count, max_uses, used_by, cost, error FROM exec_action_ref WHERE action_ref = ?").get(ref) ?? null;
const refTotal = (eng) => eng.db.$client.prepare("SELECT COUNT(*) AS n FROM exec_action_ref").get().n;

// ───────────────────────── ① once_key 幂等:重复铸造=复用原行 ─────────────────────────
const r1 = relay.createActionRef({ actionType: "approval", onceKey: "approval:t1:approve", sessionKey: "web:tab1" });
const r1b = relay.createActionRef({ actionType: "approval", onceKey: "approval:t1:approve", sessionKey: "web:tab1" });
ok(r1b.deduped === true && r1b.actionRef === r1.actionRef, `重复 once_key 铸造复用原行(deduped=${r1b.deduped},同 ref=${r1b.actionRef === r1.actionRef})`);
ok(refTotal(relay) === 1, "重复 once_key 不重铸:exec_action_ref 全表恰 1 行(组合唯一兜底)");

// ───────────────────────── 入口一:/v1/inbound/ 式 HTTP 转发面(单连接 20 路并发) ─────────────────────────
const inbound = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const p = JSON.parse(body || "{}");
    const row = relay.consumeActionRef({ ref: p.ref, channel: p.channel ?? "web:hook", userId: p.user ?? "anon", cost: p.cost ?? 0 });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(row === null ? { consumed: false } : { consumed: true, state: row.state, count: row.count, cost: row.cost }));
  });
});
await new Promise((r) => inbound.listen(0, "127.0.0.1", r));
const port = inbound.address().port;
let conns = 0;
inbound.on("connection", () => conns++);
const agent = new Agent({ keepAlive: true, maxSockets: 1 }); // 单连接复用(20 路并发挤一条 TCP 连接)
const post = (path, payload) =>
  new Promise((res, rej) => {
    const req = request({ agent, method: "POST", host: "127.0.0.1", port, path, headers: { "content-type": "application/json", connection: "keep-alive" } }, (res2) => {
      let b = "";
      res2.on("data", (c) => (b += c));
      res2.on("end", () => res(JSON.parse(b)));
    });
    req.on("error", rej);
    req.end(JSON.stringify(payload));
  });

// ③ 单次按钮(缺省 max_uses=1):单连接 20 路并发重放 → 恰好一次生效
const r2 = relay.createActionRef({ actionType: "approval", onceKey: "approval:t2:approve", sessionKey: "web:tab1" });
const flood = await Promise.all(Array.from({ length: 20 }, () => post(`/v1/inbound/${r2.actionRef}`, { ref: r2.actionRef, channel: "web:tab1", user: "alice" })));
const wins = flood.filter((f) => f.consumed).length;
ok(flood.length === 20 && wins === 1, `单连接 20 路并发:恰好一次生效(${wins}/20)`);
ok(conns === 1, `20 路并发复用单连接(TCP 连接数=${conns})`);
const r2Row = relay.getActionRef(r2.actionRef);
ok(r2Row.state === "consumed" && r2Row.count === 1 && r2Row.used_by === "web:tab1:alice", `点一次后自动失效(state=${r2Row.state},count=${r2Row.count}/1,used_by=${r2Row.used_by})`);
const r2Ev = eventsOf(relay, r2.actionRef);
ok(r2Ev.filter((e) => e.type === "action.confirm").length === 1 && r2Ev.filter((e) => e.type === "action.error").length === 19, `重放非静默:1×action.confirm + 19×action.error(每次拒都留痕)`);

// ③ 多次窗口 max_uses=3:逐次计数、用满自动失效,之后一律拒
const r3 = relay.createActionRef({ actionType: "exec", onceKey: "exec:t3:cmd1", maxUses: 3 });
const chain = [
  relay.consumeActionRef({ ref: r3.actionRef, channel: "cli", userId: "bob" }),
  relay.consumeActionRef({ ref: r3.actionRef, channel: "cli", userId: "bob" }),
  relay.consumeActionRef({ ref: r3.actionRef, channel: "cli", userId: "bob" }),
  relay.consumeActionRef({ ref: r3.actionRef, channel: "cli", userId: "bob" }),
];
ok(chain[0]?.state === "open" && chain[0]?.count === 1 && chain[1]?.count === 2 && chain[2]?.state === "consumed" && chain[2]?.count === 3, "max_uses=3:逐次计数 1→2→3,用满转 consumed");
ok(chain[3] === null, "count≥max_uses 后再消费 → null(自动失效)");
ok(eventsOf(relay, r3.actionRef).filter((e) => e.type === "action.error").length === 1, "用满后的拒同样留 action.error(非静默)");

// ───────────────────────── ② 过期 → null + action.error 域事件 ─────────────────────────
const r4 = relay.createActionRef({ actionType: "approval", onceKey: "approval:t4:reject", ttlMs: 1 });
await sleep(10);
const expiredHit = relay.consumeActionRef({ ref: r4.actionRef, channel: "cli", userId: "bot" });
ok(expiredHit === null, "已过期引用 → null(过期按钮不可再点)");
const r4Err = eventsOf(relay, r4.actionRef).filter((e) => e.type === "action.error");
ok(r4Err.length === 1 && r4Err[0].kind === "expired", `过期 → action.error 域事件(kind=${r4Err[0]?.kind})`);
ok(relay.getActionRef(r4.actionRef).state === "open", "过期拒不改写原状态(过期收口归巡检)");

// ───────────────────────── ④ 双 Engine 隔离:跨引擎查无此引用,各账独立 ─────────────────────────
const rD = daemon.createActionRef({ actionType: "approval", onceKey: "approval:td:approve", maxUses: 2 });
const cross1 = relay.consumeActionRef({ ref: rD.actionRef, channel: "web:hook", userId: "x" });
ok(cross1 === null, "跨引擎引用(daemon 铸、relay 消)→ null(不串账)");
ok(daemon.getActionRef(rD.actionRef).count === 0 && daemon.getActionRef(rD.actionRef).state === "open", "跨引擎被拒不扣 daemon 侧计数(互不双扣)");
const crossEv = eventsOf(relay, rD.actionRef);
ok(crossEv.length === 1 && crossEv[0].type === "action.error" && crossEv[0].kind === "unknown_ref", "跨引擎被拒在 relay 侧留 action.error(unknown_ref,非静默)");
const self1 = daemon.consumeActionRef({ ref: rD.actionRef, channel: "daemon", userId: "admin" });
const self2 = daemon.consumeActionRef({ ref: rD.actionRef, channel: "daemon", userId: "admin" });
const self3 = daemon.consumeActionRef({ ref: rD.actionRef, channel: "daemon", userId: "admin" });
ok(self1?.count === 1 && self2?.state === "consumed" && self2?.count === 2 && self3 === null, "各账独立可用:daemon 自己的引用照常消费 2/2 后拒");

// ───────────────────────── 入口二:api.onEvent 事件面(PluginHost 迷你插件,reply 回调体消费) ─────────────────────────
const pdir = join(box, "plug");
mkdirSync(pdir, { recursive: true });
// 迷你插件:订阅总线;reply 事件体只带 actionRef(不认 actionId)——回调面无状态,由动作面统一消费
writeFileSync(
  join(pdir, "p5.ts"),
  `export default function setup(api) {
  api.onEvent((e) => {
    if (e.type !== "reply") return;
    const r = globalThis.__relay.consumeActionRef({ ref: e.data.ref, channel: "web:hook", userId: "u-1" });
    globalThis.__evt.push([e.data.ref, r === null ? "refused" : r.state + "/" + r.count]);
  });
}
`,
);
writeFileSync(join(box, "relay", "plugins.json"), JSON.stringify([{ module: join(pdir, "p5.ts"), name: "p5", enabled: true, permissions: ["events"] }]));
globalThis.__relay = relay;
globalThis.__evt = [];
const host = PluginHost.fromConfig({ stateDir: join(box, "relay"), engine: relay, bus: relay.bus, node: { id: "r1", role: "primary" } });
await host.start();
const r5 = relay.createActionRef({ actionType: "reply-ack", onceKey: "reply:t5:ack", maxUses: 2 });
relay.emit("reply", "web:tab1", { ref: r5.actionRef });
relay.emit("reply", "web:tab1", { ref: rD.actionRef }); // 跨引擎引用在事件面照拒
relay.emit("reply", "web:tab1", { ref: r5.actionRef });
relay.emit("reply", "web:tab1", { ref: r5.actionRef }); // 用满后重放
await sleep(80);
const evt = globalThis.__evt;
ok(evt.length === 4, `api.onEvent 收到 4 次 reply 事件并各消费一次(实得 ${evt.length})`);
ok(evt[0]?.[1] === "open/1" && evt[2]?.[1] === "consumed/2", `事件面逐次消费:1→open/1,2→consumed/2(实得 ${JSON.stringify(evt)})`);
ok(evt[1]?.[1] === "refused" && evt[3]?.[1] === "refused", "事件面:跨引擎引用与用满重放均拒(均为 refused)");
const r5Ev = eventsOf(relay, r5.actionRef);
ok(r5Ev.filter((e) => e.type === "action.confirm").length === 2 && r5Ev.filter((e) => e.type === "action.error").length === 1, "事件面:2×action.confirm + 1×action.error(重放拒留痕)");
await host.stop();

// ───────────────────────── TTL 收口:过期/已消费可清 + 跨引擎失败终态 ─────────────────────────
// r4 过期、r2/r3/r5 已消费 → 巡检把过期 open 行收口为 failed(error=expired),超龄终态行删除
const old = "2000-01-01T00:00:00.000Z";
relay.db.$client.prepare("UPDATE exec_action_ref SET ts = ? WHERE action_ref IN (?, ?, ?)").run(old, r2.actionRef, r3.actionRef, r5.actionRef);
await sleep(1);
const swept = relay.sweepActionRefs();
ok(swept.expired === 1 && relay.getActionRef(r4.actionRef)?.state === "failed" && relay.getActionRef(r4.actionRef)?.error === "expired", `巡检:过期未消费收口 failed/error=expired(expired=${swept.expired})`);
ok(refRow(relay, r2.actionRef) === null && refRow(relay, r3.actionRef) === null && refRow(relay, r5.actionRef) === null, "巡检:超龄终态行(consumed)已删除");
ok(eventsOf(relay, r4.actionRef).some((e) => e.type === "action.expired"), "巡检过期收口发 action.expired(订阅面可接)");
ok(eventsOf(relay, r5.actionRef).filter((e) => e.type === "action.confirm").length === 2, "删除引用行不删事件证据(domain_events 留存)");
relay.db.$client.prepare("UPDATE exec_action_ref SET ts = ? WHERE action_ref = ?").run(old, r4.actionRef);
const swept2 = relay.sweepActionRefs();
ok(swept2.pruned >= 1 && relay.getActionRef(r4.actionRef) === undefined, "巡检:超龄 failed 行同样可清(引用行不无限增殖)");
// actionFail:显式作废 + 幂等 + 再消费拒
const rF = relay.createActionRef({ actionType: "approval", onceKey: "approval:tf:approve" });
ok(relay.actionFail(rF.actionRef, "降级拒绝:链路前提缺失") === true && relay.actionFail(rF.actionRef, "重复作废") === false, "actionFail:显式作废一次生效,重复调用幂等返回 false");
ok(relay.getActionRef(rF.actionRef).state === "failed" && relay.getActionRef(rF.actionRef).error === "降级拒绝:链路前提缺失", "actionFail:state=failed + error 留因");
ok(relay.consumeActionRef({ ref: rF.actionRef, channel: "cli", userId: "bob" }) === null, "作废后的引用再消费 → null");

inbound.close();
rmSyncSafe();
console.log(fails ? `output-action-test: ${fails} 处失败` : "output-action-test: OK");
if (fails) process.exit(1);

function rmSyncSafe() {
  try {
    rmSync(box, { recursive: true, force: true });
  } catch {
    /* 只读清理失败不影响断言 */
  }
}
