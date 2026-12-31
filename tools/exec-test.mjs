// M11 拉取面验收:external 派单 / caps 双 fail-closed / claim 唯一 / 租约心跳-过期-回收-attempt 弃单 /
// 迟到 report 拒绝留痕 / 两本账 basis 分列 / ExecRegistry 名册(waiting_exec/unavailable/busy/disabled)。
// 纯 engine 级,CI 常跑。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (cond, name) => { console.log(`${cond ? "ok  " : "FAIL"} ${name}`); if (!cond) fails++; };

const state = mkdtempSync(join(tmpdir(), "exec-"));
const engine = new Engine(state);

// 1) external 提交:无预建 assignment、无 launch_worker effect
const a = engine.submit({ text: "外跑:整理 CSV 并出图", trigger: "@local/cli/bob", execHint: "external", caps: ["model.remote", "net"] });
ok(a.assignmentId === "", "external submit 不预建 assignment");
ok(engine.getTicket(a.ticketId).stage === "queued", "external 停在 queued 等领取");
const pendingLaunch = engine.db.$client.prepare("SELECT COUNT(*) n FROM effects WHERE payload LIKE ?").get(`%"${a.ticketId}"%`);
ok(pendingLaunch.n === 0, "external 不排 launch_worker");

// 2) poll 双 fail-closed:执行体能力不足/未声明 → 拿不到
ok(engine.execPoll([]).length === 0, "执行体未声明 caps=领不到任何");
ok(!engine.execPoll(["model.remote"]).some((t) => t.ticket_id === a.ticketId), "caps 不足不含该票");
const seen = engine.execPoll(["model.remote", "net", "exec"]);
ok(seen.some((t) => t.ticket_id === a.ticketId && t.caps.includes("net")), "caps 齐 → 可领");
ok(!seen.some((t) => t.ticket_id === a.ticketId && t.caps.includes("exec")), "票面 caps 只回声明集");

// 2b) 默认最小集:无声明任务只能被含 model.local 的执行体领
const b = engine.submit({ text: "外跑:默认能力任务", trigger: "@local/cli/bob", execHint: "external" });
ok(!engine.execPoll(["net"]).some((t) => t.ticket_id === b.ticketId), "未声明任务不给无 model.local 执行体");
ok(engine.execPoll(["model.local"]).some((t) => t.ticket_id === b.ticketId), "未声明任务=最小集可领");

// 2c) 非 external 票永不入 poll
const c = engine.submit({ text: "本机任务不进拉取面", trigger: "@local/cli/bob" });
ok(!engine.execPoll(["model.local", "model.remote", "net", "exec", "fs.read", "fs.write", "git"]).some((t) => t.ticket_id === c.ticketId), "legacy 票不进 poll");

// 3) claim 唯一 + 状态/能力闸
const cl1 = engine.execClaim("runner-x", a.ticketId, ["model.remote", "net"]);
ok(cl1.ok === true && cl1.leaseId.startsWith("lse_"), "claim 成功发租约");
const cl2 = engine.execClaim("runner-y", a.ticketId, ["model.remote", "net"]);
ok(cl2.ok === false && cl2.conflict === "taken", "二次 claim=conflict(taken)");
ok(engine.execClaim("runner-y", c.ticketId, ["model.local"]).conflict === "no_ticket", "非 external 票不可领");
ok(engine.getTicket(a.ticketId).stage === "working", "claim 后 working");
const asg = engine.db.$client.prepare("SELECT * FROM assignment WHERE ticket_id=?").all(a.ticketId);
ok(asg.length === 1 && asg[0].status === "running" && asg[0].cwd === "external:runner-x", "租约即派遣(external 记账)");

// 4) heartbeat 续期 → report 收口 + 自报账 basis
const hb = engine.execHeartbeat(cl1.leaseId);
ok(hb.ok === true, "heartbeat 续期");
const rep = engine.execReport(cl1.leaseId, true, { result: "图已出", usage: { tokens_in: 900, tokens_out: 120, cost: 0.42 } });
ok(rep.ok === true, "report 收口");
ok(engine.getTicket(a.ticketId).stage === "ready", "report 后 ready");
const led = engine.db.$client.prepare("SELECT * FROM usage_ledger WHERE ticket=?").all(a.ticketId);
ok(led.length === 1 && led[0].basis === "reported_external" && led[0].cost === 0.42, "自报账 basis=reported_external");
ok(led[0].identity === "bob" && led[0].transport === "external", "自报账归因照票面身份段");
const show = engine.ticketShow(a.ticketId);
ok(show.by_basis.length === 1 && show.by_basis[0].basis === "reported_external", "ticketShow by_basis 分列");
const rep2 = engine.execReport(cl1.leaseId, true, { result: "重复回写" });
ok(rep2.ok === false && rep2.rejected === "late", "重复回写(consumed)被拒");

// 5) 过期回收:attempt 递增、迟到回写留痕、三次弃单
const b2 = engine.submit({ text: "外跑:会过期的活", trigger: "@local/cli/bob", execHint: "external", caps: ["model.local"] });
const cl3 = engine.execClaim("runner-z", b2.ticketId, ["model.local"], 40); // 40ms TTL 观察回收
await sleep(80);
ok(engine.recoverExecLeases() === 1, "recover 回收 1 条");
ok(engine.getTicket(b2.ticketId).exec_attempts === 1 && engine.getTicket(b2.ticketId).stage === "queued", "回收后 attempt=1 回 queued");
ok(engine.execHeartbeat(cl3.leaseId).ok === false, "失效租约 heartbeat=gone");
const late = engine.execReport(cl3.leaseId, true, { result: "迟到的结果" });
ok(late.ok === false && late.rejected === "late", "过期租约迟到 report 被拒");
const lateEv = engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.late_report' AND subject=?").get(`ticket:${b2.ticketId}`);
ok(lateEv.n >= 1, "迟到回写留痕 exec.late_report");
ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM assignment WHERE ticket_id=? AND status='failed' AND error='lease expired'").all(b2.ticketId).length === 1, "过期派遣记失败");
// 第二、第三次:attempt 到 MAX_ATTEMPTS 弃单
let claims = 0;
for (let i = 0; i < 4; i++) {
  const r = engine.execClaim("runner-z", b2.ticketId, ["model.local"], 30);
  if (r.ok) { claims++; await sleep(60); engine.recoverExecLeases(); }
  if (engine.getTicket(b2.ticketId).stage === "failed") break;
}
ok(engine.getTicket(b2.ticketId).stage === "failed" && engine.getTicket(b2.ticketId).exec_attempts === 3, "attempt 到顶弃单(3)");
const abEv = engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.abandoned' AND subject=?").get(`ticket:${b2.ticketId}`);
ok(abEv.n === 1, "弃单事件恰好一条");
ok(claims === 2, "共 3 次尝试=首 claim+2 重领");

// 6) settled 默认不变(存量零变化):手插无 basis 记录读回 settled
engine.recordLedger({ gw_request_id: "g1", ts: new Date().toISOString(), trigger: "@local/cli/bob", identity: "bob", consumer: null, purpose: "worker", ticket: c.ticketId, assignment: null, provider: "p", model_id: "m", model_class: "s", tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "local", status: "ok", latency_ms: 1, http_status: 200, cost: 0.01 });
const def = engine.db.$client.prepare("SELECT basis FROM usage_ledger WHERE gw_request_id='g1'").get();
ok(def.basis === "settled", "缺省 basis=settled");
const mixed = engine.ticketShow(c.ticketId);
ok(mixed.by_basis.length === 1 && mixed.by_basis[0].basis === "settled", "settled 票分列不受外票影响");

// 7) ExecRegistry 名册:无人覆盖→waiting_exec;能覆盖→queued;poll 解锁;disabled/busy 闸
writeFileSync(join(state, "executors.json"), JSON.stringify([
  { id: "cloud-1", caps: ["net", "model.remote"], max_parallel: 1 },
  { id: "box", caps: ["model.local"] },
  { id: "off", caps: ["fs.read"], enabled: false },
]));
const d = engine.submit({ text: "外跑:名册无人能做", trigger: "@local/cli/bob", execHint: "external", caps: ["db"] });
ok(engine.getTicket(d.ticketId).stage === "waiting_exec", "名册无覆盖→waiting_exec(不静默排队)");
ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.unavailable' AND subject=?").get(`ticket:${d.ticketId}`).n === 1, "exec.unavailable 事件");
const e1 = engine.submit({ text: "外跑:名册有人做", trigger: "@local/cli/bob", execHint: "external", caps: ["net"] });
ok(engine.getTicket(e1.ticketId).stage === "queued", "名册有覆盖→queued");
ok(engine.execPoll(["db", "exec"], 5, "adhoc").some((t) => t.ticket_id === d.ticketId), "能力够的 poll 可解锁 waiting_exec");
ok(engine.getTicket(d.ticketId).stage === "queued", "解锁后回 queued");
ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.resumed' AND subject=?").get(`ticket:${d.ticketId}`).n === 1, "exec.resumed 事件");
const clc = engine.execClaim("cloud-1", e1.ticketId, ["net"]);
ok(clc.ok === true, "cloud-1 领 net 票");
const e2 = engine.submit({ text: "外跑:超并发", trigger: "@local/cli/bob", execHint: "external", caps: ["net"] });
ok(engine.execClaim("cloud-1", e2.ticketId, ["net"]).conflict === "busy", "max_parallel=1 满→busy");
const g = engine.submit({ text: "外跑:停机执行体专属", trigger: "@local/cli/bob", execHint: "external", caps: ["fs.read"] });
ok(engine.getTicket(g.ticketId).stage === "waiting_exec", "disabled 执行体不算覆盖");
ok(engine.execClaim("off", g.ticketId, ["fs.read"]).conflict === "disabled", "disabled 执行体 claim 被拒");
ok(engine.db.$client.prepare("SELECT last_seen FROM exec_health WHERE executor='adhoc'").get() !== undefined, "poll 带 executor 记健康");

// 8) 名册硬闸(02 单):stale 健康降级 / owner 归属
writeFileSync(join(state, "executors.json"), JSON.stringify({
  stale_after_s: 60,
  executors: [
    { id: "ghost", caps: ["model.local"] },
    { id: "alice-box", owner: "alice", caps: ["model.local"] },
  ],
}));
engine.db.$client.prepare("INSERT INTO exec_health(executor,last_seen) VALUES(?,?) ON CONFLICT(executor) DO UPDATE SET last_seen=excluded.last_seen")
  .run("ghost", "2020-01-01T00:00:00.000Z");
const h1 = engine.submit({ text: "外跑:ghost 过期无人覆盖", trigger: "@local/cli/bob", execHint: "external" });
ok(engine.getTicket(h1.ticketId).stage === "waiting_exec", "stale(last_seen 超窗)不算覆盖→waiting_exec");
ok(engine.execClaim("ghost", h1.ticketId, ["model.local"]).conflict === "stale", "stale 执行体 claim 被拒");
const h2 = engine.submit({ text: "外跑:alice 专属机别人勿碰", trigger: "@local/cli/bob", execHint: "external" });
ok(engine.execClaim("alice-box", h2.ticketId, ["model.local"]).conflict === "forbidden", "owner≠票身份段→forbidden");
ok(!engine.execPoll(["model.local"], 5, "alice-box").some((t) => t.ticket_id === h2.ticketId), "别人的票不进 owner 执行体 poll(也不解锁)");
const h3 = engine.submit({ text: "外跑:alice 自己的活", trigger: "@local/im/alice", execHint: "external" });
ok(engine.getTicket(h3.ticketId).stage === "queued", "owner 匹配计入覆盖判定");
ok(engine.execClaim("alice-box", h3.ticketId, ["model.local"]).ok === true, "owner 匹配(alice)→可领");

// 9) human 执行体(02 单):提交即 waiting_human;自由回执=交付收口;超时不代答→failed
const t1 = engine.submit({ text: "人执行:重启 prod 网关", trigger: "@local/cli/wuyiwei", execHint: "human" });
ok(engine.getTicket(t1.ticketId).stage === "waiting_human", "human 票提交即 waiting_human");
ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM assignment WHERE ticket_id=?").get(t1.ticketId).n === 0, "human 票不建派遣不启 worker");
ok(!engine.replyHuman(t1.ticketId, "   ").ok, "空自由回执被拒");
{
  const rp = engine.replyHuman(t1.ticketId, "已重启,主切备");
  ok(rp.ok === true, "自由回执受理");
  const after = engine.getTicket(t1.ticketId);
  ok(after.stage === "ended" && after.report === "已重启,主切备", "回执=交付→ended 且 report 落账");
  ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='human.answered' AND subject=?").get(`ticket:${t1.ticketId}`).n === 1, "human.answered 留痕");
  ok(!engine.replyHuman(t1.ticketId, "再答一次").ok, "票已收口,再回执被拒");
}
const t2 = engine.submit({ text: "人执行:超时无人认领的换钥匙", trigger: "@local/cli/wuyiwei", execHint: "human" });
const hs = JSON.parse(engine.getTicket(t2.ticketId).human);
hs[0].deadline_ts = "2020-01-01T00:00:00.000Z";
engine.db.$client.prepare("UPDATE ticket SET human=? WHERE id=?").run(JSON.stringify(hs), t2.ticketId);
ok(engine.recoverHumanTimeouts() >= 1, "human 票超时被回收");
ok(engine.getTicket(t2.ticketId).stage === "failed", "human 票超时不代答→failed 升级");

// ---- §10 recoverOnBoot 不碰 external:崩溃恢复归租约回收(recoverExecLeases),本地重放绝不掺和 ----
{
  writeFileSync(join(state, "executors.json"), JSON.stringify([{ id: "worker-x", caps: ["net"] }])); // 中危#10:名册非空后只认在册执行体
  const ext = engine.submit({ text: "外跑:租约恢复语义", trigger: "@local/cli/bob", execHint: "external", caps: ["net"] });
  ok(engine.execClaim("not-registered", ext.ticketId, ["net"]).conflict === "disabled", "名册非空+不在册→disabled(fail-closed,中危#10)");
  const cl = engine.execClaim("worker-x", ext.ticketId, ["net"]);
  ok(cl.ok, "external claim 建租约+派遣");
  const extAsg = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=?").get(ext.ticketId).id;
  // 模拟旧库孤儿:external 派遣曾被排过 launch_worker(修复前的恢复路径留下的)
  engine.db.$client.prepare("INSERT INTO effects(kind,payload,status,next_ts) VALUES('launch_worker',?,'pending',datetime('now'))")
    .run(JSON.stringify({ assignmentId: extAsg, ticketId: ext.ticketId }));
  // 对照组:本地 running 派遣(崩溃时 worker 正在跑)——应照常重放
  const loc = engine.submit({ text: "本地:崩溃恢复对照", trigger: "@local/cli/bob" });
  const locAsg = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=?").get(loc.ticketId).id;
  engine.markAssignmentStarted(locAsg, "/tmp/x", "/tmp/x/s", 12345);
  const preLocal = engine.db.$client.prepare("SELECT COUNT(*) n FROM assignment a JOIN ticket t ON t.id=a.ticket_id WHERE a.status IN ('running','pending') AND (t.exec_hint IS NULL OR t.exec_hint NOT IN ('external','human'))").get().n;
  const n = engine.recoverOnBoot();
  ok(n === preLocal, `recoverOnBoot 只收非 external 派遣(误收 external 会 +1),回收数=${n} 期望=${preLocal}`);
  const extRow = engine.db.$client.prepare("SELECT status,error FROM assignment WHERE id=?").get(extAsg);
  ok(extRow.status === "running" && !String(extRow.error ?? "").includes("recovered"), "external 派遣不被重置(租约归 recoverExecLeases)");
  ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM effects WHERE kind='launch_worker' AND status IN ('pending','running') AND payload LIKE ?").get(`%"${extAsg}"%`).n === 0, "external 派遣无 launch_worker(孤儿即作废,防双重执行)");
  ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM effects WHERE kind='launch_worker' AND status='pending' AND payload LIKE ?").get(`%"${locAsg}"%`).n === 1, "本地 running 派遣照常恰好重放一次");
  ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='assignment.recovered' AND subject=?").get(`assignment:${extAsg}`).n === 0, "external 不发 assignment.recovered 留痕");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
if (fails) { console.log(`\n${fails} FAILURES`); process.exit(1); }
console.log("\nexec-test: all green");
