#!/usr/bin/env node
// 概念审计(issue #14 概念宪法):packages/core/src 的文件名 + 内容必须零禁用词。
// 禁用词 = 具体来源/产品名与旧词汇——core 不许出现(用户面词汇留在 cli/tools/docs/plugins)。
// 命中逐条 `file:line: matched text`,有任何命中退出 1;全干净打印 `concept-audit: clean (N files scanned)` 退出 0。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const BANNED = ["feishu", "qqbot", "telegram", "deepwiki", "openclaw", "webapp", "hooks"];
const ROOT = fileURLToPath(new URL("../packages/core/src", import.meta.url));

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

const files = walk(ROOT).sort();
const hits = [];
for (const file of files) {
  const rel = relative(ROOT, file).split(sep).join("/");
  for (const token of BANNED) {
    if (rel.toLowerCase().includes(token)) hits.push(`${rel}:1: [file name] ${token}`);
  }
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    for (const token of BANNED) {
      if (lower.includes(token)) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
    }
  }
}

if (hits.length > 0) {
  for (const h of hits) console.log(h);
  console.error(`concept-audit: ${hits.length} hit(s), ${files.length} files scanned`);
  process.exit(1);
}
console.log(`concept-audit: clean (${files.length} files scanned)`);
