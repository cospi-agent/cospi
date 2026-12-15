// issue#25 引擎侧事务收口:域事件行随事务入 outbox,总线投递只在 COMMIT 后发生;
// 事务末端强制失败=回滚的事件连同缓冲一并丢,订阅方绝不看到被回滚的状态(订阅回调形不变)。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";

const state = mkdtempSync(join(tmpdir(), "cospi-outbox-"));
const engine = new Engine(state);
const seen = [];
engine.onEvent((e) => seen.push({ type: e.type, subject: e.data.subject, ts: e.data.ts }));
// 回调形 {ts,type,subject,data} 不变(invariant)
let shapeOk = false;
engine.onEvent((e) => {
  shapeOk = typeof e.ts === "string" && typeof e.type === "string" && typeof e.subject === "string" && typeof e.data === "object" && e.data !== null;
});

// ① 事务收口(execReport 全链)COMMIT 后事件达总线;事件行照旧入审计表
{
  const ext = engine.submit({ text: "外部任务A", user: "alice", execHint: "external", caps: ["model.local"] });
  const claim = engine.execClaim("runner", ext.ticketId, ["model.local"]);
  assert.ok(claim.ok);
  seen.length = 0;
  const r = engine.execReport(claim.leaseId, true, { result: "done", usage: { tokens_in: 1, tokens_out: 1, cost: 0.01 } });
  assert.ok(r.ok);
  const types = seen.map((e) => e.type);
  assert.ok(types.includes("stage.changed") && types.includes("exec.reported"), `COMMIT 后事件已达总线:${types}`);
  assert.ok(shapeOk, "订阅回调形 {ts,type,subject,data} 不变");
  assert.equal(engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type='exec.reported'").get().c, 1, "域事件行照旧入审计表");
}

// ② 事务末端强制失败:回滚事件不漏给订阅方(缓冲同丢),库内无半态
{
  const ext = engine.submit({ text: "外部任务B", user: "alice", execHint: "external", caps: ["model.local"] });
  const claim = engine.execClaim("runner2", ext.ticketId, ["model.local"]);
  assert.ok(claim.ok);
  seen.length = 0;
  const origLedger = engine.recordLedger.bind(engine);
  engine.recordLedger = () => {
    throw new Error("forced failure at transaction end");
  };
  assert.throws(() => engine.execReport(claim.leaseId, true, { result: "x", usage: { tokens_in: 1, cost: 0.01 } }), /forced failure/);
  engine.recordLedger = origLedger;
  assert.deepEqual(seen, [], `被回滚的事件不得上总线:${JSON.stringify(seen)}`);
  const lease = engine.db.$client.prepare("SELECT status FROM exec_leases WHERE id=?").get(claim.leaseId);
  assert.equal(lease.status, "active", "事务回滚=租约仍在(无半态)");
  assert.equal(engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE subject=?").get(`ticket:${ext.ticketId}`).c > 0, true, "票面自身事件照旧(仅回滚段丢失)");
  assert.equal(engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type='exec.reported' AND subject=?").get(`ticket:${ext.ticketId}`).c, 0, "回滚段不落事件行");
}

// ③ 非事务 emit 即时上总线(行为不变)
{
  seen.length = 0;
  engine.emit("test.plain", "subject:x", {});
  assert.deepEqual(seen.map((e) => e.type), ["test.plain"], "非事务即时投递");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("outbox-test: OK");
