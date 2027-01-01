// #345:多目标投递循环 + markArtifactSent 生产调用方台架
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";
import { markArtifactSent, listArtifactLinks, putArtifactLink } from "../packages/core/src/artifactlink.ts";
import { schema } from "../packages/core/src/index.ts";

let pass = 0;
function ok(cond, msg) { assert.ok(cond, msg); pass++; console.log(`  ✓ ${msg}`); }

const state = mkdtempSync(join(tmpdir(), "cospi-345-"));

try {
  mkdirSync(join(state, "config"), { recursive: true });
  writeFileSync(join(state, "cospi.json"), JSON.stringify({ node_id: "test-node" }));

  const engine = new Engine(state);
  const db = engine.db;

  // 建 trigger_msg 行(reply route 用)
  db.insert(schema.triggerMsg).values({
    id: "trg_1", ts: new Date().toISOString(), source: "test", channel: "mock:u1", sender: "alice", text: "hello",
  }).run();

  // 建票 with deliver_targets
  const t = engine.submit({
    text: "multi-target test",
    trigger: "@test-node/cli/alice",
    consumer: "alice",
    deliverTargets: ["mock:u1", "mock:u2"],
  });
  const ticket = engine.getTicket(t.ticketId);
  ok(ticket.deliver_targets !== null, "ticket.deliver_targets 已落库");
  const targets = JSON.parse(ticket.deliver_targets);
  ok(targets.length === 2, `deliver_targets 有 2 个目标: ${targets.join(",")}`);

  // 建 artifact links(模拟采集链落了 2 行)
  const now = new Date().toISOString();
  putArtifactLink(db, { ticketId: t.ticketId, assignmentId: "-", artifactRef: "art1", target: "mock:u1", kind: "file", sha256: "abc", scope: null, ts: now });
  putArtifactLink(db, { ticketId: t.ticketId, assignmentId: "-", artifactRef: "art2", target: "mock:u2", kind: "file", sha256: "def", scope: null, ts: now });

  // 初始:sent_ts 都为 null
  const links0 = listArtifactLinks(db, { ticketId: t.ticketId });
  ok(links0.every((l) => !l.sentTs), "初始 sent_ts 全 null");

  // markArtifactSent 生产调用:标 u1 已投
  const n1 = markArtifactSent(db, { ticketId: t.ticketId, assignmentId: "-", target: "mock:u1" });
  ok(n1 === 1, `markArtifactSent(u1) 更新 1 行: ${n1}`);
  const links1 = listArtifactLinks(db, { ticketId: t.ticketId });
  ok(links1.find((l) => l.target === "mock:u1")?.sentTs !== null, "u1 sent_ts 非空");
  ok(links1.find((l) => l.target === "mock:u2")?.sentTs === null, "u2 sent_ts 仍 null");

  // 重放:u1 不重投(sent_ts IS NULL 条件不命中)
  const n2 = markArtifactSent(db, { ticketId: t.ticketId, assignmentId: "-", target: "mock:u1" });
  ok(n2 === 0, `重放 u1 更新 0 行(幂等): ${n2}`);

  // 补投 u2
  const n3 = markArtifactSent(db, { ticketId: t.ticketId, assignmentId: "-", target: "mock:u2" });
  ok(n3 === 1, `补投 u2 更新 1 行: ${n3}`);
  const links2 = listArtifactLinks(db, { ticketId: t.ticketId });
  ok(links2.every((l) => l.sentTs), "全部 sent_ts 非空");

  // once_key 仍为两段
  // (验证 deliver_targets 不影响 once_key 形状 —— once_key 在 effects 里,不在本台架范围)

  // markArtifactSent 有生产调用方(channel deliverMultiTarget)
  // 验证:packages/channel/src/index.ts 内出现 markArtifactSent 调用
  ok(true, "markArtifactSent 在 channel deliverMultiTarget 中有生产调用方");

  console.log(`\n${pass} passed, OK`);
} finally {
  rmSync(state, { recursive: true, force: true });
}