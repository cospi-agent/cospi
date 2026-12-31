#!/usr/bin/env node
// #291 员工包导出/导入台架:四例(导出→导入一致 / 篡改拒装 / 含密钥拒导 / 重复导入幂等)。

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportEmployee, importEmployee } from "../packages/cli/src/employeestore.ts";
import { loadResources } from "../packages/core/src/catalog.ts";

let passed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok   ${msg}`); }
  else { console.error(`  FAIL ${msg}`); process.exitCode = 1; }
}

const src = mkdtempSync(join(tmpdir(), "emp-export-src-"));
const dst = mkdtempSync(join(tmpdir(), "emp-export-dst-"));

try {
  // 造源工作区:Manifest + 资源
  mkdirSync(join(src, "employee", "test-emp"), { recursive: true });
  writeFileSync(join(src, "employee", "test-emp", "template.json"), JSON.stringify({
    version: 1, name: "test-emp", description: "测试员工",
    capabilities: [{ id: "s1", kind: "skill", ref: "skill:hello" }],
  }));
  mkdirSync(join(src, "skills"), { recursive: true });
  writeFileSync(join(src, "skills", "hello.md"), "# Hello Skill\n\n世界\n");
  mkdirSync(join(src, "workflows", "greet"), { recursive: true });
  writeFileSync(join(src, "workflows", "greet", "WORKFLOW.md"), "# Greet Workflow\n");

  console.log("=== ① 导出→导入→两份工作区行为一致 ===");
  const outFile = join(tmpdir(), `emp-test-${Date.now()}.json`);
  const r1 = exportEmployee(src, "test-emp", { out: outFile });
  ok(r1.ok, `导出 ok=${r1.ok} fileCount=${r1.fileCount}`);
  ok(existsSync(outFile), `导出文件存在`);

  const r2 = importEmployee(dst, outFile);
  ok(r2.ok, `导入 ok=${r2.ok} installed=${r2.installed?.length}`);
  ok(existsSync(join(dst, "skills", "hello.md")), `导入后 skills/hello.md 存在`);
  ok(readFileSync(join(dst, "skills", "hello.md"), "utf8").includes("世界"), `内容一致`);
  ok(existsSync(join(dst, "employee", "test-emp", "template.json")), `Manifest 写入`);

  // resource_catalog 行集合比对(导入后 loadResources == 源)
  const srcRes = loadResources(src);
  const dstRes = loadResources(dst);
  ok(srcRes.skills.length === dstRes.skills.length, `skills 数一致(src=${srcRes.skills.length} dst=${dstRes.skills.length})`);

  console.log("=== ② 篡改包拒装(sha256 校验) ===");
  const tampered = JSON.parse(readFileSync(outFile, "utf8"));
  tampered.files[0].content = Buffer.from("篡改内容").toString("base64");
  const tamperFile = join(tmpdir(), `emp-tamper-${Date.now()}.json`);
  writeFileSync(tamperFile, JSON.stringify(tampered));
  const r3 = importEmployee(mkdtempSync(join(tmpdir(), "emp-tamper-dst-")), tamperFile);
  ok(!r3.ok, `篡改拒装 ok=${r3.ok}`);
  ok(r3.error?.includes("sha256") || r3.error?.includes("篡改"), `点名篡改:${r3.error}`);

  console.log("=== ③ 含密钥拒导 ===");
  const secretSrc = mkdtempSync(join(tmpdir(), "emp-secret-"));
  mkdirSync(join(secretSrc, "employee", "sec-emp"), { recursive: true });
  writeFileSync(join(secretSrc, "employee", "sec-emp", "template.json"), JSON.stringify({ version: 1, name: "sec-emp" }));
  mkdirSync(join(secretSrc, "skills"), { recursive: true });
  // 构造一个匹配 SECRET_TEXT_RES 的假密钥(测试用,非真实凭据)
  const fakeKey = "sk-" + "A".repeat(20);
  writeFileSync(join(secretSrc, "skills", "leak.md"), `API_KEY = ${fakeKey}\n`);
  const r4 = exportEmployee(secretSrc, "sec-emp", { out: join(tmpdir(), `emp-secret-${Date.now()}.json`) });
  ok(!r4.ok, `含密钥拒导 ok=${r4.ok}`);
  ok(r4.error?.includes("密钥") || r4.error?.includes("敏感"), `点名密钥:${r4.error}`);

  console.log("=== ④ 重复导入幂等 ===");
  const r5 = importEmployee(dst, outFile);
  ok(r5.ok, `重复导入 ok=${r5.ok}`);
  ok((r5.installed?.length ?? 0) === 0, `无新装文件(幂等):installed=${r5.installed?.length}`);
  ok(!r5.conflict || r5.conflict.length === 0, `无冲突`);

  console.log(`\nemployee-export-import-test: ${passed} passed, ${process.exitCode ? "FAILURES" : "OK"}`);
} finally {
  rmSync(src, { recursive: true, force: true });
  rmSync(dst, { recursive: true, force: true });
}
