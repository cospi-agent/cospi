#!/usr/bin/env node
// 弃用 npm 上的旧版本——部分/中断发布的孤儿版本收尾工具。
// 背景:发布循环逐包上架、npm 版本发出即烧(72h 后不可撤),中途取消/失败会留下
// 「若干包新版本 + 其余包旧版本」的破锁步状态。本脚本把指定旧版本的所有 @cospi 包
// 标记弃用,指向当前版本,消掉破锁步窗口的误导。
//
// 用法:npm 认证经 NODE_AUTH_TOKEN(见 .github/workflows/deprecate.yml)。
//   node tools/deprecate-npm-version.mjs --version 0.8.34 [--message "自定义弃用语"]
// 只弃用「npm 上确实存在该旧版本」的包;不存在的跳过(不报错)。幂等:重复跑安全。
import { execFileSync } from "node:child_process";
import { readFileSync, globSync } from "node:fs";

const args = process.argv.slice(2);
const version = args.includes("--version") ? args[args.indexOf("--version") + 1] : null;
const message = args.includes("--message") ? args[args.indexOf("--message") + 1] : null;
if (!version || !/^\d+(\.\d+)*(-[\w.]+)?$/.test(version)) {
  console.error("用法: --version <旧版本> [--message <弃用语>](经 NODE_AUTH_TOKEN 认证)");
  process.exit(2);
}

// 当前版本 = 根 package.json(弃用语指向它);旧版本即当前版本时无意义,拒。
const current = JSON.parse(readFileSync("package.json", "utf8")).version;
if (version === current) {
  console.error(`旧版本 ${version} 即当前版本,无需弃用`);
  process.exit(2);
}
const msg =
  message ??
  `已被 ${current} 取代;此版本为部分/中断发布残留,请升级到 ${current}。`;

// 收集所有已发布的 @cospi 包名(从各包 package.json 的 name 字段,不猜目录名)。
const files = globSync("packages/*/package.json");
const names = new Set();
for (const f of files) {
  const p = JSON.parse(readFileSync(f, "utf8"));
  if (p.name && p.name.startsWith("@cospi/")) names.add(p.name);
}
if (names.size === 0) {
  console.error("未发现任何 @cospi/* 包名,退出");
  process.exit(1);
}

const registry = "https://registry.npmjs.org";
const npm = (cmd, ...a) =>
  execFileSync("npm", [cmd, ...a, "--registry", registry], { encoding: "utf8" });

let deprecated = 0;
let skipped = 0;
for (const name of [...names].sort()) {
  // 该包在 npm 上是否有这个旧版本?没有就跳过(发布循环没发到它就被中断了)。
  let exists = false;
  try {
    exists = npm("view", `${name}@${version}`, "version").trim() === version;
  } catch {
    exists = false;
  }
  if (!exists) {
    console.log(`  ${name}@${version} 不在 npm,跳过`);
    skipped += 1;
    continue;
  }
  npm("deprecate", `${name}@${version}`, msg);
  console.log(`  弃用 ${name}@${version} → ${msg}`);
  deprecated += 1;
}
console.log(`完成:弃用 ${deprecated} 个 ${version},跳过 ${skipped} 个(不在 npm)`);
if (deprecated === 0) {
  console.error(`警告:npm 上没有任何包处于 ${version},无需弃用`);
  process.exit(1);
}