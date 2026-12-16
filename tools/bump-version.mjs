#!/usr/bin/env node
// 包版本单一真源(标准数字 semver 锁步)。发布语义:npm=数字版;GitHub Release/tag=日期名。
// 用法: node tools/bump-version.mjs --bump          patch+1(自动发布用)
//       node tools/bump-version.mjs --set 0.5.0     显式指定
import { readFileSync, writeFileSync, globSync } from "node:fs";

const args = process.argv.slice(2);
const cur = JSON.parse(readFileSync("package.json", "utf8")).version;
let version;
if (args.includes("--bump")) {
  const [a, b, c] = String(cur).split(".").map((x) => Number(x) || 0);
  version = `${a}.${b}.${c + 1}`;
} else if (args.includes("--set")) {
  version = args[args.indexOf("--set") + 1];
}
if (!version || !/^\d+(\.\d+)*$/.test(version)) {
  console.error("用法: bump-version.mjs --bump | --set <数字版本>");
  process.exit(2);
}
const files = ["package.json", ...globSync("packages/*/package.json")];
let n = 0;
for (const f of files) {
  const s = readFileSync(f, "utf8");
  const t = s
    .replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`)
    .replace(/(@cospi\/[a-z-]+":\s*")\^[^"]+(")/g, `$1^${version}$2`);
  if (t !== s) {
    writeFileSync(f, t);
    n += 1;
  }
}
console.log(`包版本 -> ${version}(${n} 个 manifest 已更新)`);
