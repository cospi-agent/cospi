#!/usr/bin/env node
// issue#21(b) 授权审计=纯读:manifest(config/grants.json / config/repos.json / cospi.json)与 git 暂存区资源
// 清单交叉核对——不建库、不写 catalog、不跑 syncCatalog(同步归 daemon boot)。缺必要清单=报错(fail-closed),
// 绝不静默 clean;暂存删除的资源被授权引用即拦提交。可直接作 git pre-commit 主体(与 cospi audit 同体)。
import { auditGrants } from "../packages/cli/src/audit.ts";
import { resolveStateDir } from "../packages/cli/src/manifest.ts";

const home = resolveStateDir();
const r = auditGrants(home);
for (const p of r.problems) console.log(p);
if (r.problems.length > 0) {
  console.error(`grant-audit: ${r.problems.length} problem(s)`);
  process.exit(1);
}
console.log(`grant-audit: clean (${r.resources} resources, ${r.grants} grants)`);
