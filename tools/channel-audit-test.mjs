// issue#89 验收:审计 delivered 时点归正 + 单次派遣恰好送达一次。
//   ① 回推失败期:审计包零 report.delivered、ticket.report_ts 未写、im_notify 未确认——只有
//      report.deliver_attempt / report.deliver_failed 留痕(含错误);重试成功后 report.delivered
//      恰好一次且晚于失败留痕(渠道确认成功才记送达);message:sent 兼容订阅者失败期零假信号、
//      成功后恰好一次。
//   ② 渠道收卡恰好一次(重试不双投):失败→重试→成功只送达一张卡;同派遣重复回写不排第二个
//      投递效果(once_key);崩溃恢复重放(效果回 pending)不投第二张卡、不记第二条 delivered;
//      上轨道后才失败的重试=同一张 (target,sessionKey) live 卡的更新帧(upsert,#86 语义),
//      不产生第二张卡。
//   ③ worker-report / turn 错误态既有语义零回归(#86):worker-report 事件体带 ticketId/body/
//      sessionKey 归属、turn 错误成为 Report 数据、错误态卡 error 形 {kind,message} 显式非空。
// 用法: node tools/channel-audit-test.mjs
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine, Subscriptions } from "../packages/core/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (pred, ms = 3000) => {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await sleep(25);
  return pred();
};

const box = mkdtempSync(join(tmpdir(), "chan-audit-"));
const engine = new Engine(join(box, "e1"));

// 渠道 mock:故障可控;live 帧按 (target,sessionKey) 归属(#128 单形态 send(OutputDoc|string):同键=同一 live 文档整份替换)。
const wire = []; // 上轨道帧
const liveCards = new Map(); // `${target}|${sessionKey}` → 帧(#128:同 sessionKey 整份替换)
let failMode = "pre-wire"; // pre-wire=抛错且帧不上轨道;wire-then-throw=帧上轨道后抛错;ok=正常(各故障模式只让第一次抛错,第二次成功)
const deliverFrame = (target, frame) => {
  if (failMode === "pre-wire") {
    failMode = "ok";
    throw new Error("send transport fail");
  }
  wire.push({ target, ...frame });
  if (frame.sessionKey !== undefined) liveCards.set(`${target}|${frame.sessionKey}`, frame);
  if (failMode === "wire-then-throw") {
    failMode = "ok";
    throw new Error("send transport fail");
  }
};
const channels = new ChannelManager({ baseUrl: "http://127.0.0.1:1/v1", db: engine.db });
channels.register({
  name: "im",
  // #128 单形态 send(target, OutputDoc|string, opts{sessionKey}):无 caps/capabilities → 纯文本投递(无 card 中间形)。
  send: async (target, text, opts) => deliverFrame(target, { text, sessionKey: opts?.sessionKey }),
  resolveTarget: (t) => ({ kind: "dm", id: t }),
});
engine.onReport = async (t, asg) => {
  await channels.notify(t, asg ?? undefined); // 生产同款接线(daemon onReport → channels.notify)
};

// message:sent 兼容订阅者(COMPAT 别名只参与匹配):失败期不得收到假成功信号(issue#89 实际行为③)。
const hookDir = join(box, "hooks");
mkdirSync(join(hookDir, "sent-watch"), { recursive: true });
writeFileSync(join(hookDir, "sent-watch", "HOOK.md"), "---\nname: sent-watch\nevents: message:sent\n---\n# sent-watch\n");
writeFileSync(join(hookDir, "sent-watch", "handler.js"), "export default (ev) => { (globalThis.__sentLog ??= []).push({ ts: ev.context.ts, subject: ev.sessionKey }); };\n");
globalThis.__sentLog = [];
const subs = new Subscriptions({ dirs: [hookDir], config: {}, bus: engine.bus });
subs.load();

const bundleEvents = (ticketId, type) => engine.auditBundle(ticketId).events.filter((e) => !type || e.type === type);
const effRow = (ticketId) => engine.db.$client.prepare("SELECT * FROM effects WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").get(ticketId);
const imRow = (ticketId) => engine.db.$client.prepare("SELECT * FROM im_notify WHERE ticket_id=?").get(ticketId);
const bump = (ticketId) =>
  engine.db.$client.prepare("UPDATE effects SET next_ts=? WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").run(new Date().toISOString(), ticketId);
const runEffect = async (ticketId) => {
  bump(ticketId);
  engine.tick();
  ok(await settle(() => effRow(ticketId)?.status === "done"), `deliver_report 效果收口(${ticketId})`);
};

// ─────────────── ①/② 回推失败→退避→重试成功:审计时点 + 单次派遣恰好送达一次 ───────────────
{
  const sub = engine.submit({ text: "外跑:回推审计", trigger: "@local/im/bob", replyTo: "im:u1", execHint: "external" });
  const ticketId = sub.ticketId;
  const claim = engine.execClaim("runner-x", ticketId, ["model.local"]);
  ok(claim.ok === true, "external 票正常 claim");
  ok(engine.execReport(claim.leaseId, true, { result: "干完了" }).ok === true, "external 票正常 report");
  const asgId = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=?").get(ticketId).id;

  // 首轮:渠道回推失败 → effect 退避重试
  engine.tick();
  ok(await settle(() => effRow(ticketId)?.attempts === 1 && effRow(ticketId)?.status === "pending" && !!effRow(ticketId)?.last_error), "首轮回推失败→效果退避重试(attempts=1)");
  const eff1 = effRow(ticketId);
  ok(eff1.last_error.includes("send transport fail"), `失败留痕:effects.last_error 含错误(${eff1.last_error})`);
  ok(bundleEvents(ticketId, "report.delivered").length === 0, "①失败期审计包零 report.delivered(渠道确认前无已送达证据)");
  ok(engine.getTicket(ticketId).report_ts === null, "①失败期 report_ts 未写");
  ok(imRow(ticketId) === undefined || imRow(ticketId).sent_ts === null, "①失败期 im_notify 未确认(sent_ts 空)");
  const failedRows = bundleEvents(ticketId, "report.deliver_failed");
  ok(failedRows.length === 1 && failedRows[0].data.includes("send transport fail"), `①失败留痕含错误:${failedRows[0]?.data}`);
  ok(bundleEvents(ticketId, "report.deliver_attempt").length === 1, "①首轮投递尝试留痕(attempt)");
  ok(wire.length === 0, "②失败期渠道零收卡");
  ok(globalThis.__sentLog.length === 0, "①message:sent 订阅者失败期零假信号");

  // 重试成功
  await runEffect(ticketId);
  ok(effRow(ticketId).attempts === 2, `重试 attempts=2(${effRow(ticketId).attempts})`);
  const delivered = bundleEvents(ticketId, "report.delivered");
  ok(delivered.length === 1, `①重试成功后 report.delivered 恰好一次(${delivered.length})`);
  ok(delivered.length === 1 && delivered[0].data.includes(asgId), "①delivered 归属本派遣(assignmentId 同源)");
  const allEvents = engine.auditBundle(ticketId).events;
  const di = allEvents.findIndex((e) => e.type === "report.delivered");
  const fi = allEvents.findIndex((e) => e.type === "report.deliver_failed");
  ok(di > fi && fi >= 0, `①delivered 时点在失败留痕之后(确认成功才记:failed#${fi} → delivered#${di})`);
  ok(engine.getTicket(ticketId).report_ts !== null, "①成功后 report_ts=送达时刻才写");
  const im = imRow(ticketId);
  ok(!!im && im.sent_ts !== null, "①im_notify 恰好一次确认(sent_ts)");
  ok(wire.length === 1 && liveCards.size === 1, `②渠道收盘恰好一次(帧 ${wire.length}、live 文档 ${liveCards.size})`);
  ok(liveCards.get("u1|im:u1")?.sessionKey === "im:u1" && (liveCards.get("u1|im:u1")?.text ?? "").includes("干完了"), `②帧归属与内容:${liveCards.get("u1|im:u1")?.text}`);
  ok(await settle(() => globalThis.__sentLog.length >= 1, 2000), "message:sent 订阅者成功后收到信号");
  await sleep(50);
  ok(globalThis.__sentLog.length === 1 && globalThis.__sentLog[0].subject === `ticket:${ticketId}`, `①message:sent 成功后恰好一次(${globalThis.__sentLog.length})`);

  // ② 崩溃恢复重放(效果回 pending):不投第二张卡、不记第二条 delivered(幂等收口)
  const sentTs = im.sent_ts;
  engine.db.$client.prepare("UPDATE effects SET status='pending', next_ts=?, last_error=NULL WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").run(new Date().toISOString(), ticketId);
  engine.tick();
  ok(await settle(() => effRow(ticketId)?.status === "done"), "重放收口");
  await sleep(50);
  ok(wire.length === 1 && liveCards.size === 1, "②重放不双投(渠道收盘仍恰好一次)");
  ok(bundleEvents(ticketId, "report.delivered").length === 1, "②重放不记第二条 delivered");
  ok(bundleEvents(ticketId, "report.deliver_attempt").length === 2, "②重放不加 attempt 记录(已送达即收口)");
  ok(imRow(ticketId).sent_ts === sentTs, "②重放不再触碰 im_notify(确认时刻不变)");
  ok(globalThis.__sentLog.length === 1, "②message:sent 不重复");

  // ② 同派遣重复回写(pi 扩展错误口/主管双收口路径):复用原效果行,不排第二个(once_key)
  engine.finishAssignment(asgId, true, { result: "干完了" });
  const effs = engine.db.$client.prepare("SELECT * FROM effects WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").all(ticketId);
  ok(effs.length === 1, `②同派遣二次回写不排第二个投递效果(效果行 ${effs.length})`);
}

// ─────────────── ②b 上轨道后才失败:重试=同一张 live 卡更新帧(upsert),不产生第二张卡 ───────────────
{
  failMode = "wire-then-throw";
  const sub = engine.submit({ text: "外跑:轨道后失败", trigger: "@local/im/bob", replyTo: "im:u2", execHint: "external" });
  const ticketId = sub.ticketId;
  const claim = engine.execClaim("runner-x", ticketId, ["model.local"]);
  ok(claim.ok === true, "②b external 票正常 claim");
  engine.execReport(claim.leaseId, true, { result: "第二份报告" });
  engine.tick();
  ok(await settle(() => effRow(ticketId)?.attempts === 1 && effRow(ticketId)?.status === "pending"), "②b 首轮投递失败退避");
  ok(bundleEvents(ticketId, "report.delivered").length === 0, "②b 帧已上轨道但未确认=不算送达");
  await runEffect(ticketId);
  const u2frames = wire.filter((w) => w.target === "u2");
  ok(u2frames.length === 2, `②b 失败后重投保留(宁重勿丢,帧 ${u2frames.length})`);
  const u2cards = [...liveCards.keys()].filter((k) => k.startsWith("u2|"));
  ok(u2cards.length === 1 && (liveCards.get("u2|im:u2")?.text ?? "").includes("第二份报告"),
    `②b 重试不产生第二份文档(同 (target,sessionKey) live 文档 upsert,整份替换语义,${u2cards.length} 份)`);
  ok(bundleEvents(ticketId, "report.delivered").length === 1, `②b 重试成功 delivered 恰好一次(${bundleEvents(ticketId, "report.delivered").length})`);
  ok(!!imRow(ticketId) && imRow(ticketId).sent_ts !== null, "②b im_notify 恰好一次确认");
}

// ─────────────── ③ worker-report / turn 错误态既有语义零回归(#86) ───────────────
{
  failMode = "ok";
  const wrEvents = [];
  const off = engine.onEvent((e) => {
    if (e.type === "worker-report") wrEvents.push(e);
  });
  const sub = engine.submit({ text: "失败 turn", trigger: "@local/im/alice", replyTo: "im:u3" });
  engine.finishAssignment(sub.assignmentId, false, { error: "XML syntax error on line 101: unexpected EOF", errorKind: "StreamProviderError" });
  await runEffect(sub.ticketId);
  const frame = wire.find((w) => w.target === "u3");
  const frameText = frame?.text ?? "";
  ok(frameText.includes("执行出错(StreamProviderError): XML syntax error on line 101: unexpected EOF"), `③turn 报错回流渠道错误态显式(#128 单形态无卡):${frameText.slice(0, 120)}`);
  ok(frameText.includes("StreamProviderError") && frameText.includes("XML syntax error"), "③错误正文带 {kind,message}(显式 error 形)");
  ok(frameText.trim().length > 0, "③错误正文显式非空(不空卡不静默)");
  ok(frame?.sessionKey === "im:u3", `③帧 sessionKey 归属同源 replyTo:${frame?.sessionKey}`);
  const wr = wrEvents.at(-1);
  ok(wr?.data.ticketId === sub.ticketId && wr.data.sessionKey === "im:u3" && wr.data.ok === false && wr.data.error?.kind === "StreamProviderError",
    `③worker-report 事件体带 ticketId/body/sessionKey 归属:${JSON.stringify(wr?.data)}`);
  ok(wr.data.body.includes("XML syntax error"), "③worker-report body=失败正文");
  const rj = JSON.parse(engine.getTicket(sub.ticketId).report_json ?? "{}");
  ok(rj.error?.kind === "StreamProviderError" && rj.error?.message.includes("XML syntax"), `③turn 错误成为 Report 数据一部分:${JSON.stringify(rj.error)}`);
  ok(bundleEvents(sub.ticketId, "report.delivered").length === 1, "③错误态交付同样 delivered 恰好一次(错误也是结果)");
  off();
}

subs.stop();
engine.stopLoop();
console.log(fails ? `channel-audit-test: ${fails} 项失败` : "channel-audit-test: issue#89 审计时点+恰好一次送达 ✓");
if (fails) process.exitCode = 1;
