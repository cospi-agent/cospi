// issue#20 执行授权=绑定计划哈希:批准只认批准时刻的清单;清单变更→旧批准失效(execute 时收口、
// 不可复用,留痕 plan.approval_voided);哈希一致才把获批计划本体交执行体。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";

const state = mkdtempSync(join(tmpdir(), "cospi-planhash-"));
// 不可逆档 dirty 闸要可核验 clean(#30 三态):fixture 资产树 git 化,库文件不进版本
execFileSync("git", ["init", "-q"], { cwd: state });
writeFileSync(join(state, ".gitignore"), "cospi.db\ncospi.db-*\ndaemon.pid\ndaemon.secret\nruntime/\nworkers/\nassets/\n");
execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: state });
execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"], { cwd: state });
const engine = new Engine(state);

const dryFlow = (plan) => {
  const r = engine.submit({ text: "迁移生产库表结构", destructive: "irreversible", alias: "claude" });
  const aid = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=? ORDER BY created_ts").get(r.ticketId).id;
  engine.finishAssignment(aid, true, { result: plan });
  return r.ticketId;
};

// ① 批准绑定计划哈希(批准时刻的清单)
const t = dryFlow("PLAN v1: 备份 → 变更 → 校验 → 回滚");
assert.ok(engine.replyHuman(t, "批准执行").ok);
const row = engine.getTicket(t);
assert.equal(row.dryrun, "approved");
assert.equal(row.plan_hash, Engine.planHash("PLAN v1: 备份 → 变更 → 校验 → 回滚"), "批准绑定批准时刻的计划哈希");
const ok = engine.planRunAuthorized(t);
assert.ok(ok.ok && ok.plan.startsWith("PLAN v1"), "哈希一致=放行,获批计划本体交执行体");

// ② 清单变更 → 旧批准失效,不可复用
engine.db.$client.prepare("UPDATE ticket SET report=? WHERE id=?").run("PLAN v2: 全量重写", t);
const bad = engine.planRunAuthorized(t);
assert.equal(bad.ok, false, "清单变更后 execute 拒");
assert.ok(bad.reason.includes("变更"), `拒因点明计划变更:${bad.reason}`);
engine.voidPlanApproval(t, bad.reason);
const after = engine.getTicket(t);
assert.equal(after.dryrun, "awaiting", "旧批准收回(回到人批,不可复用)");
assert.ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type='plan.approval_voided'").get().c >= 1, "失效留痕 plan.approval_voided");

// ③ 重新人批 → 绑定新哈希,再放行
assert.ok(engine.replyHuman(t, "批准执行").ok);
assert.equal(engine.getTicket(t).plan_hash, Engine.planHash("PLAN v2: 全量重写"), "重批绑定新清单哈希");
assert.ok(engine.planRunAuthorized(t).ok, "新批准按新清单放行");

// ④ 未批准不许执行;拒绝/失效后同拒
const t2 = dryFlow("PLAN x");
assert.equal(engine.planRunAuthorized(t2).ok, false, "awaiting 状态不许执行");
assert.ok(engine.replyHuman(t2, "拒绝").ok);
assert.equal(engine.planRunAuthorized(t2).ok, false, "rejected 不许执行");

// ⑤ 派遣侧收口(launch_worker 消费路径):变更后派遣作废不 launch
{
  const t3 = dryFlow("PLAN y");
  assert.ok(engine.replyHuman(t3, "批准执行").ok);
  engine.db.$client.prepare("UPDATE ticket SET report=? WHERE id=?").run("PLAN y-changed", t3);
  const auth = engine.planRunAuthorized(t3);
  assert.equal(auth.ok, false, "execute 时校验=旧批准作废");
  engine.voidPlanApproval(t3, auth.reason);
  assert.equal(engine.getTicket(t3).dryrun, "awaiting");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("plan-hash-test: OK");
