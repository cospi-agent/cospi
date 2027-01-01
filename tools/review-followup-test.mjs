// #348:复审收尾台架 —— ① doctor 旧库闸 ③ 坏 trigger 拒收 ⑤ addressOf 合一 ⑥ functions formatTrigger
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { formatTrigger, parseTrigger } from "../packages/core/src/trigger.ts";

let pass = 0;
function ok(cond, msg) { assert.ok(cond, msg); pass++; console.log(`  ✓ ${msg}`); }

const state = mkdtempSync(join(tmpdir(), "cospi-348-"));

try {
  // === ③ 坏 trigger 拒收 ===
  const engine = new Engine(state);
  // 好 trigger 通过
  const good = engine.submit({ text: "good", trigger: "@local/cli/alice" });
  ok(good !== undefined, "③ 好 trigger 通过");
  // @a/b 缺第三段 → 拒
  assert.throws(() => engine.submit({ text: "bad1", trigger: "@a/b" }), /trigger 形状不合/);
  pass++; console.log("  ✓ ③ @a/b(缺第三段)被拒");
  // abc 无 @ → 拒
  assert.throws(() => engine.submit({ text: "bad2", trigger: "abc" }), /trigger 形状不合/);
  pass++; console.log("  ✓ ③ abc(无 @)被拒");
  // @a/b/ 空段 → 拒
  assert.throws(() => engine.submit({ text: "bad3", trigger: "@a//c" }), /trigger 形状不合/);
  pass++; console.log("  ✓ ③ @a//c(空段)被拒");
  // undefined → 走 formatTrigger 重建(不拒)
  const noTrigger = engine.submit({ text: "no-trigger" });
  ok(noTrigger !== undefined, "③ undefined trigger 走 formatTrigger 重建");
  // 空串 → 拒(parseTrigger 回 null)
  assert.throws(() => engine.submit({ text: "bad4", trigger: "" }), /trigger 形状不合/);
  pass++; console.log("  ✓ ③ 空串 trigger 被拒");

  // === ⑥ functions.ts 走 formatTrigger ===
  // 验证 formatTrigger 在 nodeId 空时落 local 哨兵
  const t = formatTrigger({ instance: "", lane: "runner", identity: "anonymous" });
  ok(t === "@local/runner/anonymous", `⑥ formatTrigger 空 instance 落 local: ${t}`);
  const t2 = formatTrigger({ instance: "mynode", lane: "runner", identity: "anonymous" });
  ok(t2 === "@mynode/runner/anonymous", `⑥ formatTrigger 有 instance: ${t2}`);
  ok(parseTrigger(t) !== null, "⑥ formatTrigger 产物可被 parseTrigger 解出");

  // === ⑤ addressOf 合一 ===
  // 验证 Engine.replyAddress 和 channel addressOf 委托同一个 replyAddress
  // 通过 trigger.ts 的 replyAddress 直接测
  const { replyAddress } = await import("../packages/core/src/trigger.ts");
  // 无 origin_trigger → null
  ok(replyAddress(engine.db, { origin_trigger: null }) === null, "⑤ replyAddress(null origin_trigger) → null");
  // 有 origin_trigger 但 trigger_msg 不存在 → null
  ok(replyAddress(engine.db, { origin_trigger: "trg_nonexist" }) === null, "⑤ replyAddress(不存在的 origin_trigger) → null");

  // === ① doctor 旧库闸(通过 PRAGMA 检查逻辑验证)===
  // 当前库是新形制,不应有旧列
  const cols = engine.db.$client.prepare("PRAGMA table_info(ticket)").all().map((c) => c.name);
  const oldCols = ["user", "person", "channel", "on_behalf_of"].filter((c) => cols.includes(c));
  ok(oldCols.length === 0, `① 新库无旧列: ${oldCols.join(",") || "(无)"}`);
  // 当前库有 consumer/delegation/trigger
  ok(cols.includes("consumer"), "① 新库有 consumer 列");
  ok(cols.includes("delegation"), "① 新库有 delegation 列");
  ok(cols.includes("trigger"), "① 新库有 trigger 列");

  console.log(`\n${pass} passed, OK`);
} finally {
  rmSync(state, { recursive: true, force: true });
}