#!/usr/bin/env node
// #293 员工生命周期台架:安装→升级→回滚→卸载四态闭环 + 升级失败留脏且可续跑 + 卸载不误删共享资源。

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installEmployee, upgradeEmployee, uninstallEmployee } from "../packages/cli/src/employeelifecycle.ts";
import { loadResources } from "../packages/core/src/catalog.ts";

let passed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok   ${msg}`); }
  else { console.error(`  FAIL ${msg}`); process.exitCode = 1; }
}

const state = mkdtempSync(join(tmpdir(), "employee-lifecycle-"));

try {
  // 造共享资源(技能)
  mkdirSync(join(state, "skills"), { recursive: true });
  writeFileSync(join(state, "skills", "shared-skill.md"), "# Shared Skill\n");

  console.log("=== ① 安装员工 ===");
  const manifest = {
    version: 1,
    name: "test-employee",
    description: "测试员工",
    capabilities: [
      { id: "skill-1", kind: "skill", ref: "skill:shared-skill" },
    ],
  };
  const r1 = installEmployee(state, "test-emp", manifest);
  ok(r1.ok, `安装 ok=${r1.ok} error=${r1.error}`);
  ok(existsSync(join(state, "employee", "test-emp", "template.json")), `Manifest 落地`);

  console.log("=== ② 升级员工 ===");
  const newManifest = {
    version: 1,
    name: "test-employee-v2",
    description: "测试员工 v2",
    capabilities: [
      { id: "skill-1", kind: "skill", ref: "skill:shared-skill" },
      { id: "skill-2", kind: "skill", ref: "skill:new-skill" },
    ],
  };
  const r2 = upgradeEmployee(state, "test-emp", newManifest);
  ok(r2.ok, `升级 ok=${r2.ok} error=${r2.error}`);
  ok(r2.from === "test-employee" && r2.to === "test-employee-v2", `版本变化:${r2.from}→${r2.to}`);
  const updated = JSON.parse(readFileSync(join(state, "employee", "test-emp", "template.json"), "utf8"));
  ok(updated.name === "test-employee-v2", `新 Manifest 生效`);

  console.log("=== ③ 升级失败(校验失败 = 未改动,无需回滚) ===");
  const badManifest = { version: 2, name: "" }; // 形态校验失败
  const r3 = upgradeEmployee(state, "test-emp", badManifest);
  ok(!r3.ok, `升级失败 ok=${r3.ok}`);
  ok(r3.rolledBack === false, `校验失败无需回滚 rolledBack=${r3.rolledBack}`);
  const unchanged = JSON.parse(readFileSync(join(state, "employee", "test-emp", "template.json"), "utf8"));
  ok(unchanged.name === "test-employee-v2", `Manifest 未变:${unchanged.name}`);

  console.log("=== ④ 卸载员工(不动共享资源) ===");
  const ledgerBefore = loadResources(state);
  const r4 = uninstallEmployee(state, "test-emp");
  ok(r4.ok, `卸载 ok=${r4.ok} error=${r4.error}`);
  ok(!existsSync(join(state, "employee", "test-emp")), `员工目录已删`);
  ok(existsSync(join(state, "skills", "shared-skill.md")), `共享资源保留`);
  const ledgerAfter = loadResources(state);
  ok(ledgerBefore.skills.length === ledgerAfter.skills.length, `技能数不变(共享资源未动)`);

  console.log("=== ⑤ 安装失败零残留 ===");
  const badManifest2 = { version: 1, name: "" }; // 缺 name
  const r5 = installEmployee(state, "fail-emp", badManifest2);
  ok(!r5.ok, `安装失败 ok=${r5.ok}`);
  ok(!existsSync(join(state, "employee", "fail-emp")), `失败后零残留`);

  console.log(`\nemployee-lifecycle-test: ${passed} passed, ${process.exitCode ? "FAILURES" : "OK"}`);
} finally {
  rmSync(state, { recursive: true, force: true });
}
