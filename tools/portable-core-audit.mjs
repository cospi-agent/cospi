// issue#74 可搬运性守卫:纯核心面 + packages/router + modelgw 核心路由零 node:fs / node:child_process /
// node:sqlite / node:http **直接导入**(acceptance 口径=文件级导入执法)。
//
// 边界口径(为什么只查直接导入):
//   - Engine 的磁盘/Git 行为全部走 EngineHost(host.ts)注入,纯域/云端传 PURE_HOST 即零磁盘;
//   - 数据面走 SqliteDriver 注入(db.ts 驱动缝,内存/DO storage.sql 同形),node:sqlite 只在 sqlite-node.ts(本地面);
//   - engine→wiki/db 为既有组合边(wiki 懒扫、db 走驱动缝),本地装配由 openEngine(local.ts)收口;
//   - 本地面(paths/drift/evolve/subscription/wiki/functions/catalog/workspace/assets/otlp 默认落盘实现)
//     本就允许碰盘,不在本守卫名单。
// 用法: node tools/portable-core-audit.mjs
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const FORBIDDEN = ["node:fs", "node:child_process", "node:sqlite", "node:http"];

/** 纯核心面(零宿主依赖;issue#74 名单):纯域状态机/策略/纯函数/驱动缝。 */
const PURE_CORE = [
  "packages/core/src/schema.ts",
  "packages/core/src/engine.ts",
  "packages/core/src/host.ts",
  "packages/core/src/grants.ts",
  "packages/core/src/workview.ts",
  "packages/core/src/events.ts",
  "packages/core/src/triage.ts",
  "packages/core/src/l3.ts",
  "packages/core/src/selfdev.ts",
  "packages/core/src/secrets.ts",
  "packages/core/src/sync.ts",
  "packages/core/src/principal.ts",
  "packages/core/src/runtime.ts",
  "packages/core/src/perms.ts",
  "packages/core/src/db.ts",
];

/** 核心路由面:可 fetch(new Request) 直驱的装配/鉴权/转发/翻译(modelgw 薄包装 server.ts 与 config-local.ts 不在此列)。 */
const CORE_ROUTES = [
  "packages/modelgw/src/app.ts",
  "packages/modelgw/src/chat.ts",
  "packages/modelgw/src/auth.ts",
  "packages/modelgw/src/config.ts",
  "packages/modelgw/src/oauth.ts",
  "packages/modelgw/src/translate.ts",
  ...readdirSync(join(root, "packages/router/src")).filter((f) => f.endsWith(".ts")).map((f) => `packages/router/src/${f}`),
];

// 只认直接 import/require 形态:`from "node:x"`、`import "node:x"`、`require("node:x")`;
// type-only 导入同样算(契约层不该出现宿主模块名,哪怕只作类型)。
const IMPORT_RE = /(?:from|import|require)\s*\(?\s*["'](node:[a-z_/]+)["']\)?/g;

const violations = [];
for (const rel of [...PURE_CORE, ...CORE_ROUTES]) {
  const path = join(root, rel);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    violations.push(`${rel}: 文件不存在(名单要同步维护)`);
    continue;
  }
  for (const m of text.matchAll(IMPORT_RE)) {
    if (FORBIDDEN.includes(m[1])) violations.push(`${rel}: 导入 ${m[1]}`);
  }
}

if (violations.length) {
  console.error("portable-core-audit: 纯核心面/核心路由出现宿主依赖 ✗");
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`portable-core-audit: ${PURE_CORE.length} 纯核心面 + ${CORE_ROUTES.length} 核心路由零宿主导入 ✓`);
