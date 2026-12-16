#!/usr/bin/env node
// 版本号单一真源更新(日期制 YYYY.MM.DD[.N];issue:发布策略)。
// 用法: node tools/bump-version.mjs --date        自动取今天(同日多次=+.N)
//       node tools/bump-version.mjs --set 2026.12.17   显式指定
import { readFileSync, writeFileSync } from "node:fs";
import { globSync } from "node:fs";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const today = new Date().toISOString().slice(0, 10).replaceAll("-", ".");
let version;
if (args.includes("--date")) {
  version = today;
  let n = 1;
  while (execFileSync("git", ["tag", "-l", `v${version}`], { encoding: "utf8" }).trim()) {
    n += 1;
    version = `${today}.${n}`;
  }
} else if (args.includes("--set")) {
  version = args[args.indexOf("--set") + 1];
}
if (!version || !/^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(version) && !/^\d+(\.\d+)*$/.test(version)) {
  console.error("用法: bump-version.mjs --date | --set YYYY.MM.DD[.N]");
  process.exit(2);
}
const files = ["package.json", ...globSync("packages/*/package.json")];
let n = 0;
for (const f of files) {
  let s = readFileSync(f, "utf8");
  const t = s
    .replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`)
    .replace(/(@cospi\/[a-z-]+":\s*")\^[^"]+(")/g, `$1^${version}$2`);
  if (t !== s) {
    writeFileSync(f, t);
    n += 1;
  }
}
console.log(`版本 -> ${version}(${n} 个 manifest 已更新)`);
