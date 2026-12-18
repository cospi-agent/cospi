// issue#104 状态机显式化与外部引用验收(自含、确定性、用完即清):
//   ① from→to 显式留痕:建票首行 from=null,每步 from=上一步 stage(全链可还原);
//   ② 转移断言:终态→waiting_human 未走 reopened 被拒 + 留痕 stage.transition_rejected(票面不动);
//   ③ reopened 实测:终态票 reopen → reopened 过场原子落回 queued,stage_history 还原「之前/之后」全链;非终态拒绝复活;
//   ④ Blocked 三态:置阻塞(带 reason,不跳阶段)→ 投影面角标数据源 + 「只看卡住」筛选命中 → 解卡原地回原阶段(stage 未变);
//   ⑤ external_ref/source 落票可查(列值断言;source 缺省按渠道推断);
//   ⑥ 允许转移表=配置层(资产版本层):改映射表即改执法、坏文件 fail-closed 不回退、缺失=出厂默认;
//   ⑦ 随包模板(config/stages.json)与出厂默认同文(单一真源防漂移)。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, DEFAULT_STAGE_TRANSITIONS } from "../packages/core/src/engine.ts";
import { buildState } from "../packages/webview/src/state.ts";
import { filterBoardTickets } from "../packages/webview/ui/src/api.ts";

const state = mkdtempSync(join(tmpdir(), "cospi-stagemap-"));
const engine = new Engine(state);

const stageRows = (id) =>
  engine.db.$client.prepare("SELECT stage, from_stage FROM stage_history WHERE ticket_id=? ORDER BY id").all(id);
const rejected = () =>
  engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type='stage.transition_rejected'").get().c;

/** 建票并驱动到 ready(提交→认领→交付)。 */
const toReady = (text) => {
  const r = engine.submit({ text, alias: "w1" });
  engine.markAssignmentStarted(r.assignmentId, "", null, null);
  engine.finishAssignment(r.assignmentId, true, { result: "ok" });
  return r.ticketId;
};

// ① from→to 显式留痕
{
  const id = toReady("转移留痕");
  const rows = stageRows(id);
  assert.deepEqual(rows.map((r) => r.stage), ["open", "queued", "working", "ready"]);
  assert.equal(rows[0].from_stage, null, "建票首行无 from");
  for (let i = 1; i < rows.length; i++) {
    assert.equal(rows[i].from_stage, rows[i - 1].stage, `第 ${i} 步 from=上一步 stage`);
  }
  console.log("① from→to 显式留痕: OK");
}

// ② 非法转移拒绝并留痕
{
  const id = toReady("非法转移");
  const before = rejected();
  assert.throws(() => engine.setStage(id, "waiting_human"), /非法阶段转移/, "终态→waiting_human 未走 reopened 被拒");
  assert.equal(engine.getTicket(id).stage, "ready", "被拒后票面不动");
  assert.equal(rejected(), before + 1, "拒绝留痕 stage.transition_rejected");
  console.log("② 非法转移断言+留痕: OK");
}

// ③ reopened 终态复活全链
{
  const id = toReady("复活回溯");
  assert.deepEqual(engine.reopenTicket(id, "外部 reopen"), { ok: true });
  assert.equal(engine.getTicket(id).stage, "queued", "复活原子落回 queued(reopened 过场不停票)");
  assert.deepEqual(
    stageRows(id).map((r) => r.stage),
    ["open", "queued", "working", "ready", "reopened", "queued"],
    "stage_history 还原「之前/之后到过的状态」全链",
  );
  const running = engine.submit({ text: "在途单", alias: "w1" });
  const bad = engine.reopenTicket(running.ticketId);
  assert.equal(bad.ok, false, "非终态不可复活");
  assert.match(bad.error, /非终态/, "拒绝原因点明非终态");
  console.log("③ reopened 复活全链: OK");
}

// ④ Blocked 三态(不混 stage;角标+筛选;解卡原地复活)
{
  const r = engine.submit({ text: "阻塞态", alias: "w1" });
  const id = r.ticketId;
  const stageBefore = engine.getTicket(id).stage;
  const histBefore = stageRows(id).length;
  assert.ok(engine.blockTicket(id, "等凭据下发"), "置阻塞(带 reason)");
  assert.equal(engine.getTicket(id).stage, stageBefore, "置阻塞不跳阶段");
  assert.equal(stageRows(id).length, histBefore, "置阻塞不写 stage_history(不混 stage)");
  const tickets = buildState(engine).tickets;
  const view = tickets.find((t) => t.id === id);
  assert.equal(view?.blocked_reason, "等凭据下发", "看板角标数据源(blocked_reason)落投影面");
  assert.ok(filterBoardTickets(tickets, true).some((t) => t.id === id), "「只看卡住」筛选命中");
  assert.ok(!filterBoardTickets(tickets, false).some((t) => t.blocked_reason !== null && t.id !== id), "全量视图不误伤其余票");
  const app = readFileSync(new URL("../packages/webview/ui/src/App.tsx", import.meta.url), "utf8");
  assert.ok(app.includes('<Term id="blocked"'), "看板票卡「卡住」角标挂载");
  assert.ok(app.includes("filterBoardTickets(state.tickets, blockedOnly)"), "「只看卡住」筛选接线");
  assert.ok(engine.unblockTicket(id), "解卡");
  assert.equal(engine.getTicket(id).stage, stageBefore, "解卡原地回原阶段(stage 未变)");
  assert.equal(engine.getTicket(id).blocked_reason, null, "解卡清 blocked_reason");
  assert.ok(!filterBoardTickets(buildState(engine).tickets, true).some((t) => t.id === id), "解卡后筛选不再命中");
  assert.equal(engine.blockTicket(id, "   "), false, "空 reason 拒(fail-closed)");
  console.log("④ Blocked 三态: OK");
}

// ⑤ external_ref / source 落票可查
{
  const a = engine.submit({ text: "外部单据", externalRef: "github:pr#12", source: "github", alias: "w1" });
  const row = engine.getTicket(a.ticketId);
  assert.equal(row.external_ref, "github:pr#12", "external_ref 落票");
  assert.equal(row.source, "github", "source 落票");
  const b = engine.submit({ text: "渠道单", channel: "im-x", alias: "w1" });
  assert.equal(engine.getTicket(b.ticketId).source, "channel", "缺省按渠道推断:channel");
  const c = engine.submit({ text: "手单", alias: "w1" });
  assert.equal(engine.getTicket(c.ticketId).source, "manual", "缺省 manual");
  console.log("⑤ external_ref/source: OK");
}

// ⑥ 允许转移表=配置层(改映射表不改代码;坏文件 fail-closed;缺失=出厂默认)
{
  mkdirSync(join(state, "config"), { recursive: true });
  writeFileSync(
    join(state, "config", "stages.json"),
    JSON.stringify({ transitions: { ...DEFAULT_STAGE_TRANSITIONS, queued: ["waiting_exec"] } }),
  );
  const r = engine.submit({ text: "自定义表", alias: "w1" });
  assert.throws(() => engine.setStage(r.ticketId, "working"), /非法阶段转移/, "改映射表即改执法(queued→working 已收掉)");
  assert.doesNotThrow(() => engine.setStage(r.ticketId, "waiting_exec"), "表内转移照常放行");
  writeFileSync(join(state, "config", "stages.json"), "{ broken");
  assert.throws(() => engine.stageTransitions(), /config\/stages\.json 非法/, "坏配置 fail-closed,不静默回退");
  rmSync(join(state, "config", "stages.json"));
  assert.deepEqual(engine.stageTransitions(), DEFAULT_STAGE_TRANSITIONS, "缺失=出厂默认");
  console.log("⑥ 配置层执法: OK");
}

// ⑦ 随包模板与出厂默认同文(单一真源防漂移)
{
  const tpl = JSON.parse(readFileSync(new URL("../packages/cli/templates/config/stages.json", import.meta.url), "utf8"));
  assert.deepEqual(tpl.transitions, DEFAULT_STAGE_TRANSITIONS, "模板 config/stages.json = 出厂默认,同文");
  console.log("⑦ 模板=出厂默认同文: OK");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("stage-machine-test: OK");
