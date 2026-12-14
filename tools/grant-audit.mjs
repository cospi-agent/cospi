#!/usr/bin/env node
// issue#15 双向检测(悬空引用方向):grant / 个人声明指向已不在 catalog 的 resource_id 即报错拦提交。
// catalog = 资产树扫描结果登记(懒同步:upsert 在扫的、移除已消失的;授权行不动);
// state 解析同 CLI(COSPI_HOME ?? .cospi,db <state>/cospi.db)。
// 命中逐条打印并退出 1;干净打印 `grant-audit: clean` 退出 0。可直接作 git pre-commit 主体。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { openDb } from "../packages/core/src/db.ts";
import { loadResources } from "../packages/core/src/catalog.ts";
import { Grants } from "../packages/core/src/grants.ts";

const state = resolve(process.env.COSPI_HOME ?? ".cospi");
const problems = [];

if (existsSync(state)) {
  const db = openDb(join(state, "cospi.db")); // 迁移由 openDb 承担;扫描登记要写库
  const grants = new Grants(db);
  grants.syncCatalog(loadResources(state).all);

  // ① 悬空 grant:resource_id 已不在 catalog(删资源 → 引用完整性,拒绝调用,不静默)
  for (const g of grants.dangling()) {
    problems.push(`dangling grant: ${g.subject} → ${g.resource_id} (${g.level})`);
  }

  // ② 个人声明:workspaces/<person>/resources.json = [{ "resource_id": "skill:x", "note": "..." }]
  const wsRoot = join(state, "workspaces");
  if (existsSync(wsRoot)) {
    for (const e of readdirSync(wsRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const file = join(wsRoot, e.name, "resources.json");
      if (!existsSync(file)) continue;
      const rel = `workspaces/${e.name}/resources.json`;
      let entries;
      try {
        entries = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        problems.push(`bad declaration: ${rel}(JSON 解析失败)`);
        continue;
      }
      if (!Array.isArray(entries)) {
        problems.push(`bad declaration: ${rel}(应为数组)`);
        continue;
      }
      for (const ent of entries) {
        const id = ent !== null && typeof ent === "object" ? ent.resource_id : undefined;
        if (typeof id !== "string" || id === "") {
          problems.push(`bad declaration: ${rel}(缺 resource_id)`);
          continue;
        }
        if (!grants.resource(id)) problems.push(`dangling declaration: ${rel} → ${id}`);
      }
    }
  }
  db.$client.close();
}

if (problems.length > 0) {
  for (const p of problems) console.log(p);
  console.error(`grant-audit: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log("grant-audit: clean");
