#!/usr/bin/env node
// issue#111 能力位登记批验收:词面三处一致(能力位清单文档 ↔ manifest 声明 ↔ filter.mjs) + 合成装载验收。
// 裁决真源 Discussion #102 v1.2/v1.2.1;零新机制——四类对象全按既有 requires_host/provides_host/装载期过滤表达。
//   node tools/capability-registration-test.mjs   (同级 ../templates、../marketplace 在场则一并对账;COSPI_TEMPLATES 可覆写模板仓路径)
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HOST_CAPABILITIES, hostGateReason } from "../packages/plugin/src/index.ts";

const root = resolve(import.meta.dirname, "..");
let fails = 0;
const ok = (c, m) => {
  if (c) console.log(`ok   ${m}`);
  else {
    console.error(`FAIL ${m}`);
    fails++;
  }
};

const zh = readFileSync(join(root, "docs/plugin-dev.md"), "utf8");
const en = readFileSync(join(root, "docs/en/plugin-dev.md"), "utf8");
const vocab = [...HOST_CAPABILITIES];

// ── ① 词面与口径短语零漂移(全链 grep 纪律) ─────────────────────────────────────────
for (const [label, doc] of [["zh", zh], ["en", en]]) {
  for (const w of vocab) ok(doc.includes(w), `词表 ${label}: "${w}" 在能力位清单`);
}
for (const phrase of ["由外部调度触发", "ACP 网络注册", "警告不硬拦", "可选能力位"]) {
  ok(zh.includes(phrase), `登记口径短语(zh)零漂移: ${phrase}`);
}
for (const phrase of ["externally scheduled", "ACP network registration", "never hard-blocks", "optional capability position"]) {
  ok(en.includes(phrase), `登记口径短语(en)零漂移: ${phrase}`);
}

// ── ② 上游镜像对账(模板仓 filter.mjs 词表、市场条目 requires_host;检出在场才对) ──────
const templatesRoot = process.env.COSPI_TEMPLATES ?? join(root, "..", "templates");
const filterPath = join(templatesRoot, "filter.mjs");
if (existsSync(filterPath)) {
  const filter = readFileSync(filterPath, "utf8");
  const m = /HOST_CAPABILITIES = \[([^\]]*)\]/.exec(filter);
  const words = m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
  assert.deepEqual(words, vocab, `filter.mjs HOST_CAPABILITIES 与 core 词表一致`);
  ok(true, `filter.mjs 词表与 core 一致(${words.join("/")})`);
} else {
  console.log(`skip filter.mjs 对账(模板仓未检出: ${templatesRoot})`);
}
const marketPath = join(root, "..", "marketplace", "marketplace.json");
if (existsSync(marketPath)) {
  const index = JSON.parse(readFileSync(marketPath, "utf8"));
  for (const p of index.plugins ?? []) {
    for (const h of p.requires_host ?? []) {
      ok(vocab.includes(h), `市场条目 ${p.name}: requires_host "${h}" 在封闭词表`);
    }
  }
} else {
  console.log("skip 市场声明对账(市场仓未检出)");
}

// ── ③ 合成装载验收(mock Workers 形态=provides 空;Node 形态=全量) ─────────────────────
const NODE = ["long-connection", "local-process", "stdio"];
const NONE = [];
const CORE = "99.0.0";
const periodic = { name: "insight-brief", permissions: ["cron"], requires_host: ["local-process"], min_core_version: "0.3.0" };
ok(String(hostGateReason(periodic, NONE, CORE)).includes("缺宿主能力"), "周期触发类:无宿主形态显式跳过+告警(降级『由外部调度触发』口径见清单)");
ok(hostGateReason(periodic, NODE, CORE) === null, "周期触发类:Node 形态放行(宿主 daemon 调度=Event 源)");
const discovery = { name: "agent-mesh-hub", permissions: ["exec"], requires_host: ["local-process"], min_core_version: "0.3.0" };
ok(String(hostGateReason(discovery, NONE, CORE)).includes("缺宿主能力"), "发现类:无宿主形态跳过(Workers 只认 ACP 网络注册)");
const mastra = { name: "triage-processor", permissions: ["submit"], requires_host: ["local-process"], min_core_version: "0.3.0" };
ok(hostGateReason(mastra, NODE, CORE) === null, "Mastra 处理器:满足 host 位即放行(装载期警告不硬拦,零新机制)");
ok(hostGateReason(mastra, NONE, CORE) !== null, "Mastra 处理器:host 位不满足按既有闸跳过");
const inbox = { name: "inbox", permissions: ["submit"], requires_host: [], min_core_version: "0.3.0" };
ok(hostGateReason(inbox, NONE, CORE) === null, "Inbox 全文搜索:可选能力位零闸(FTS5→LIKE 降级不硬依赖)");

if (fails) {
  console.error(`\n${fails} 项不过`);
  process.exit(1);
}
console.log("\ncapability-registration: all ok");
