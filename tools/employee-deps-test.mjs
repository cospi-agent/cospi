#!/usr/bin/env node
// #292 员工依赖解析台架:四例(正常解析 / 版本冲突点名 / 宿主能力不足拒装 / 未知引用拒装)。
// 验收:解析结果可被 refParts 反解(三类 id 形);冲突点名不静默;三类兼容性约束各有判定;
//       登记进 resource_catalog(path 仓内相对形);未登记形态 fail-closed 拒并点名。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { resolveEmployeeDependencies, classifyRef } from "../packages/core/src/assembly.ts";
import { Grants } from "../packages/core/src/grants.ts";

let passed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok   ${msg}`); }
  else { console.error(`  FAIL ${msg}`); process.exitCode = 1; }
}

const state = mkdtempSync(join(tmpdir(), "employee-deps-"));
const engine = new Engine(state);
const grants = new Grants(engine.db);

try {
  console.log("=== ① 正常解析:能力集合 → 引用集(三类 id 形)+ refParts 反解 ===");
  const r1 = resolveEmployeeDependencies([
    { id: "skill-a", kind: "skill", ref: "skill:code-review" },
    { id: "mcp-a", kind: "mcp", ref: "mcp:github.create_issue" },
    { id: "proc-a", kind: "processor", ref: "processor:summarizer" },
  ], { hostCapabilities: ["long-connection", "local-process", "stdio"], coreVersion: "0.9.3" });
  ok(r1.ok, `正常解析 ok=${r1.ok}`);
  ok(r1.resolved.length === 3, `解析出 3 条依赖(got ${r1.resolved.length})`);
  ok(r1.errors.length === 0, `无错误`);
  ok(r1.conflicts.length === 0, `无冲突`);
  // 每条 ref 可被 classifyRef 识别(三类 id 形)
  for (const d of r1.resolved) {
    ok(classifyRef(d.ref) === d.kind, `${d.ref} classifyRef=${classifyRef(d.ref)} kind=${d.kind}`);
  }
  // resourceId = ref(三类 id 形即 resource_catalog id)
  ok(r1.resolved[0].resourceId === "skill:code-review", `resourceId=ref(skill)`);
  ok(r1.resolved[1].resourceId === "mcp:github.create_issue", `resourceId=ref(mcp)`);
  ok(r1.resolved[2].resourceId === "processor:summarizer", `resourceId=ref(processor)`);

  console.log("=== ② 版本冲突点名:同一能力两个不同版本 ⇒ 不静默取一个 ===");
  const r2 = resolveEmployeeDependencies([
    { id: "dup", kind: "skill", ref: "skill:review-v1" },
    { id: "dup", kind: "skill", ref: "skill:review-v2" },
  ]);
  ok(!r2.ok, `冲突时 ok=false`);
  ok(r2.conflicts.length === 1, `1 条冲突(got ${r2.conflicts.length})`);
  ok(r2.conflicts[0].capability === "dup", `冲突能力=dup`);
  ok(r2.conflicts[0].versions.includes("skill:review-v1") && r2.conflicts[0].versions.includes("skill:review-v2"),
    `冲突点名两个版本:${r2.conflicts[0].versions.join(",")}`);
  ok(r2.resolved.length === 0, `冲突的不进 resolved(got ${r2.resolved.length})`);

  console.log("=== ③ 宿主能力不足拒装:requires_host ⊄ hostCapabilities ⇒ 拒 + 点名 ===");
  const r3 = resolveEmployeeDependencies([
    { id: "needs-stdio", kind: "processor", ref: "processor:local-run", requiresHost: ["stdio", "long-connection"] },
  ], { hostCapabilities: ["long-connection"], coreVersion: "0.9.3" });
  ok(!r3.ok, `宿主不足 ok=false`);
  ok(r3.errors.length === 1, `1 条错误(got ${r3.errors.length})`);
  ok(r3.errors[0].includes("stdio"), `点名缺 stdio:${r3.errors[0]}`);
  ok(r3.errors[0].includes("needs-stdio"), `点名能力 needs-stdio`);

  console.log("=== ③b min_core_version 不满足 ⇒ 拒 + 点名 ===");
  const r3b = resolveEmployeeDependencies([
    { id: "new-core", kind: "skill", ref: "skill:future", minCore: "1.0.0" },
  ], { hostCapabilities: ["long-connection"], coreVersion: "0.9.3" });
  ok(!r3b.ok, `core 不足 ok=false`);
  ok(r3b.errors[0].includes("1.0.0") && r3b.errors[0].includes("0.9.3"), `点名版本:${r3b.errors[0]}`);

  console.log("=== ④ 未知引用拒装:三类 id 形之外 ⇒ fail-closed 拒 + 点名 ===");
  const r4 = resolveEmployeeDependencies([
    { id: "bad", kind: "skill", ref: "plugin:some-thing" },
    { id: "bad2", kind: "skill", ref: "random-string" },
  ]);
  ok(!r4.ok, `未知形态 ok=false`);
  ok(r4.errors.length === 2, `2 条错误(got ${r4.errors.length})`);
  ok(r4.errors[0].includes("plugin:some-thing"), `点名 plugin:some-thing:${r4.errors[0]}`);
  ok(r4.errors[1].includes("random-string"), `点名 random-string:${r4.errors[1]}`);
  ok(r4.errors[0].includes("未登记"), `错误含「未登记」`);

  console.log("=== ⑤ kind 与 ref 形制不一致 ⇒ 拒 ===");
  const r5 = resolveEmployeeDependencies([
    { id: "mismatch", kind: "skill", ref: "mcp:server.tool" },
  ]);
  ok(!r5.ok, `不一致 ok=false`);
  ok(r5.errors[0].includes("mismatch"), `点名 mismatch`);

  console.log("=== ⑥ 登记进 resource_catalog(path 仓内相对形,DEC-30) ===");
  const r6 = resolveEmployeeDependencies([
    { id: "reg-skill", kind: "skill", ref: "skill:my-skill" },
    { id: "reg-mcp", kind: "mcp", ref: "mcp:db.query" },
  ], { coreVersion: "0.9.3" });
  ok(r6.ok, `登记前解析 ok`);
  // 模拟调用方登记:用 resolved 列表走 Grants.upsertResource
  for (const d of r6.resolved) {
    grants.upsertResource({ id: d.resourceId, type: d.kind, path: `bundles/employees/test/${d.ref.replace(/:/g, "/")}`, version: "1.0.0" });
  }
  const rows = engine.db.select().from(await import("../packages/core/src/schema.ts").then(m => m.resourceCatalog)).all();
  ok(rows.length >= 2, `resource_catalog 有登记行(got ${rows.length})`);
  for (const row of rows) {
    ok(!row.path.startsWith("/") && !row.path.includes(":\\"), `path 仓内相对形(DEC-30):${row.path}`);
  }

  console.log(`\nemployee-deps-test: ${passed} passed, ${process.exitCode ? "FAILURES" : "OK"}`);
} finally {
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}
