// issue#105 外部单据双向绑定与同步即规则验收(mock webhook 全链):
//   ① GitHub 全链:开 PR(webhook 建票 source=github+external_ref)→进行中(外部动换列)→@review(reviewOf 派发)→合并→票终态+外部 close 反推;
//   ② 双向断言:外部改状态→看板换列;看板改状态→外部收到推回(sync.push 效果,一次变更一行);
//   ③ reopened 实测(与 #104 联动):外部 reopened → 终态复活全链(stage_history 可还原);
//   ④ 合并走 effect:破坏性票未 Plan 批拒(纪律不破);批后入 sync.merge 效果;
//   ⑤ 规则可配:改 config/sync-map.json 即改行为(不改代码);坏文件 fail-closed;模板=出厂默认同文(资产版本可钉)。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/local.ts";
import { DEFAULT_SYNC_MAP } from "../packages/core/src/engine.ts";

const state = mkdtempSync(join(tmpdir(), "ext-sync-"));
const engine = openEngine(state);
const pushes = () => engine.db.$client.prepare("SELECT payload, once_key FROM effects WHERE kind='sync.push'").all();
const stageChain = (id) => engine.db.$client.prepare("SELECT stage, from_stage FROM stage_history WHERE ticket_id=? ORDER BY id").all(id).map((r) => r.stage);

// ① GitHub 全链(mock webhook:开 PR→建票;PR/MR=票,source=github:pr#N)
{
  const pr = engine.submit({ text: "PR: 修复登录", user: "alice", channel: "cli", source: "github", externalRef: "github:pr#1" });
  assert.equal(engine.getTicket(pr.ticketId).external_ref, "github:pr#1", "PR/MR=票(external_ref 落票)");
  assert.equal(engine.getTicket(pr.ticketId).source, "github", "source=github(来源枚举)");
  // 进行中:外部动→换列
  const r1 = engine.applyExternalChange(pr.ticketId, "github", "in_progress");
  assert.ok(r1.ok && r1.stage === "working", `外部改状态→看板换列:${r1.error ?? ""}`);
  // @review(review 派发决策位,异构互审)
  const rv = engine.submit({ text: "review PR#1", user: "alice", channel: "cli", alias: "reviewer-x", reviewOf: pr.ticketId });
  assert.ok(rv.ticketId && engine.getTicket(rv.ticketId).review_of === pr.ticketId, "review 派发(换执行体,review_of 在位)");
  // 合并(readonly 票:直接走 effect=外部副作用)
  const m = engine.queueMerge(pr.ticketId, { ref: "github:pr#1", action: "merge" });
  assert.ok(m.ok && m.effectId > 0, `合并走 effect:${m.error ?? ""}`);
  // merge 成功→票终态(merged→ended 映射)+外部 close 反推(ended→closed)
  const r2 = engine.applyExternalChange(pr.ticketId, "github", "merged");
  assert.ok(r2.ok && r2.stage === "ended", "合并→票终态");
  assert.equal(engine.syncMap().github.to_status.ended, "closed", "映射:ended→closed(外部 close 反推口径)");
  const push = pushes();
  assert.ok(push.some((p) => p.payload.includes('"stage":"ended"') && p.payload.includes("github:pr#1")), "票终态→sync.push(推回外部 close)");
  console.log("① GitHub 全链: OK");
}

// ② 双向:外部动→换列(① 已验)+ 看板动→推回(一次变更恰一行)
{
  const before = pushes().length;
  const t = engine.submit({ text: "绑定票", user: "alice", channel: "cli", source: "github", externalRef: "github:pr#2" });
  engine.setStage(t.ticketId, "working", "看板改状态");
  const after = pushes().filter((p) => p.payload.includes("github:pr#2"));
  assert.ok(after.length >= 2, `看板改状态→外部收到推回(submit 入队+working 各一行):${after.length}`);
  const keys = new Set(after.map((p) => p.once_key));
  assert.equal(keys.size, after.length, "一次变更一行(once_key 去重,同历史行不双推)");
  assert.ok(pushes().length > before, "推回效果入队(插件消费面)");
  console.log("② 双向绑定: OK");
}

// ③ reopened 实测(与 #104 联动:终态复活全链)
{
  const t = engine.submit({ text: "复活票", user: "alice", channel: "cli", source: "github", externalRef: "github:pr#3" });
  engine.applyExternalChange(t.ticketId, "github", "merged"); // → ended(终态)
  const r = engine.applyExternalChange(t.ticketId, "github", "reopened");
  assert.ok(r.ok, `外部 reopened→终态复活:${r.error ?? ""}`);
  assert.equal(engine.getTicket(t.ticketId).stage, "queued", "复活落回 queued(reopened 过场不停票)");
  const chain = stageChain(t.ticketId);
  assert.ok(chain.includes("reopened") && chain.indexOf("reopened") > chain.indexOf("ended"), "stage_history 全链可还原(之前/之后到过的状态)");
  console.log("③ reopened 联动: OK");
}

// ④ 合并走 effect:破坏性票未 Plan 批拒;批后入队
{
  const t = engine.submit({ text: "不可逆合并", user: "alice", channel: "cli", destructive: "irreversible", alias: "w1", source: "github", externalRef: "github:pr#4" });
  const denied = engine.queueMerge(t.ticketId, { ref: "github:pr#4" });
  assert.equal(denied.ok, false, "破坏性票未 Plan 批拒(纪律不破)");
  assert.ok(denied.error.includes("Plan 批"), `拒因点明:${denied.error}`);
  // dry-run 清单 → 人批 → 再合并
  const aid = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=? ORDER BY created_ts").get(t.ticketId).id;
  engine.markAssignmentStarted(aid, "", null, null);
  engine.finishAssignment(aid, true, { result: "PLAN: 备份 → 合并 → 验证" });
  assert.ok(engine.replyHuman(t.ticketId, "批准执行").ok, "Plan 批");
  const ok = engine.queueMerge(t.ticketId, { ref: "github:pr#4" });
  assert.ok(ok.ok && ok.effectId > 0, "批后合并入 sync.merge effect");
  const again = engine.queueMerge(t.ticketId, { ref: "github:pr#4" });
  assert.ok(again.ok && again.effectId === ok.effectId, "重放合并=复用原行(once 去重,不双发)");
  assert.equal(engine.db.$client.prepare("SELECT COUNT(*) c FROM effects WHERE once_key=?").get(`sync:merge:${t.ticketId}`).c, 1, "合并效果恰一行(once 去重)");
  console.log("④ 合并纪律: OK");
}

// ⑤ 规则可配(改映射不改代码)+ 坏文件 fail-closed + 模板同文
{
  mkdirSync(join(state, "config"), { recursive: true });
  writeFileSync(join(state, "config", "sync-map.json"), JSON.stringify({
    sources: {
      github: {
        to_stage: { closed: "working", reopened: "reopened" },
        to_status: { working: "in_progress", ended: "closed", reopened: "reopened" },
      },
    },
  }));
  const t = engine.submit({ text: "映射样本", user: "alice", channel: "cli", source: "github", externalRef: "github:pr#5" });
  const r = engine.applyExternalChange(t.ticketId, "github", "closed");
  assert.ok(r.ok && r.stage === "working", "改映射表即改行为(不改代码):closed→working");
  writeFileSync(join(state, "config", "sync-map.json"), "{ broken");
  assert.throws(() => engine.syncMap(), /config\/sync-map\.json 非法/, "坏映射表 fail-closed(不回退)");
  rmSync(join(state, "config", "sync-map.json"));
  assert.deepEqual(engine.syncMap(), DEFAULT_SYNC_MAP, "缺失=出厂默认");
  const tpl = JSON.parse(readFileSync(new URL("../packages/cli/templates/config/sync-map.json", import.meta.url), "utf8"));
  assert.deepEqual(tpl.sources, DEFAULT_SYNC_MAP, "模板=出厂默认同文(资产版本可钉)");
  // 同步游标(复用 sync_cursor)
  engine.setExternalSyncCursor("github", "42");
  assert.equal(engine.externalSyncCursor("github"), "42", "同步游标复用 sync_cursor");
  console.log("⑤ 映射可配: OK");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("external-sync-test: OK");
