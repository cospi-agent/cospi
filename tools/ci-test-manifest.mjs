// issue#28:CI 测试清单守卫——tools/*-test.mjs 必须能在 .github/workflows/ci.yml 里被执行到,
// ci.yml 引用的测试文件也必须真实存在。漏登/悬空引用都让检查红,防"测试写了但 CI 没跑"。
// 登记判定用「run: 执行命令形状」(node tools/<f>):只在注释或 step 名里出现链名 = 不算登记(防文本包含式假绿)。
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const toolsDir = join(root, "tools");
const ciPath = join(root, ".github", "workflows", "ci.yml");

const tests = readdirSync(toolsDir)
  .filter((f) => f.endsWith("-test.mjs"))
  .sort();
const ci = readFileSync(ciPath, "utf8");

const missing = tests.filter((f) => !ci.includes(`node tools/${f}`));
const referenced = [...ci.matchAll(/tools\/([a-z0-9-]+-test\.mjs)/g)].map((m) => m[1]);
const dangling = [...new Set(referenced)].filter((f) => !existsSync(join(toolsDir, f)));

let failed = false;
if (missing.length) {
  console.error(`ci-test-manifest: 未登 CI 的测试(漏跑):${missing.join(", ")}`);
  failed = true;
}
if (dangling.length) {
  console.error(`ci-test-manifest: CI 引用但不存在的测试:${dangling.join(", ")}`);
  failed = true;
}
if (failed) process.exit(1);
console.log(`ci-test-manifest: clean(${tests.length} 个测试全数登记)`);
