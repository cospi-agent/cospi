// Executor 接入契约守卫(issue#302)。
//
// 为什么要有这条链:契约文档的价值在「引用的每个路径都实存、幂等分账口径与代码一致」。
// 契约一旦漂(引用了不存在的路径、或 sync_record/sync_deploy 分账口径与 sync.ts 实现脱节),
// 接外部 Executor / 企业系统的人就会照着一个对不上的契约动手。这里把契约钉在代码真源上:
//  ① 契约里引用的**仓内路径**(packages/ docs/ tools/)逐个解析,不存在 = 判红(假引用)。
//  ② **模板资产**与**仓根 config/** 分别写清:模板 sync-map.json 实存;仓根 config/ 只有
//     grants.json 与 repos.json(运行时 state 文件不在仓根,契约已分别标注)。
//  ③ **幂等分账**:sync_record(received)与 sync_deploy(deployed)两侧不串账——已收到未部署
//     可对账、标记已部署后对账面递减、重复导入幂等(口径与 packages/core/src/sync.ts 一致)。
//  ④ **红线**:packages/core/src 无厂商专属后端模块(文件名即厂商名);TicketSource 里的
//     github/tapd 是**来源标识符**不是后端实现(契约 §2.2 已写明),故只禁后端模块、不禁来源词。
import assert from "node:assert";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { SecretVault } from "../packages/core/src/secrets.ts";
import { SyncStore } from "../packages/core/src/sync.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const contractPath = join(repoRoot, "docs", "executor-contract.md");
assert.ok(existsSync(contractPath), "契约文档必须存在:docs/executor-contract.md");
const contract = readFileSync(contractPath, "utf8");

// ① 契约里引用的仓内路径逐个解析(反引号内、以 packages/ docs/ tools/ 开头的 token)。
const pathRefs = new Set();
for (const m of contract.matchAll(/`([a-z0-9_./-]+)`/gi)) {
  const tok = m[1];
  if (/^(packages|docs|tools)\//.test(tok) && !tok.endsWith("/") && !tok.includes("…")) pathRefs.add(tok);
}
assert.ok(pathRefs.size >= 8, `契约应引用足量仓内路径(实得 ${pathRefs.size})`);
for (const p of [...pathRefs].sort()) {
  assert.ok(existsSync(join(repoRoot, p)), `契约引用的路径必须实存:${p}(假引用 = 判红)`);
}

// ② 模板资产与仓根 config/ 分别写清。
assert.ok(existsSync(join(repoRoot, "packages/cli/templates/config/sync-map.json")), "模板资产 sync-map.json 必须实存");
const repoConfig = readdirSync(join(repoRoot, "config")).sort();
assert.deepEqual(repoConfig, ["grants.json", "repos.json"], "仓根 config/ 只有 grants.json 与 repos.json(运行时 state 不在此)");
// 运行时 state 示例必须存在(契约把 config/*.json 标为运行时,示例形制在 docs/)。
for (const ex of ["executors", "gw", "routes", "principals"]) {
  assert.ok(existsSync(join(repoRoot, "docs", `${ex}.example.json`)), `运行时 state 示例必须实存:docs/${ex}.example.json`);
}

// ③ 幂等分账:received(sync_record)≠ deployed(sync_deploy),两侧不串账。
const db = openDb(":memory:");
const sync = new SyncStore(db, new SecretVault(), "node-a");
const imported = sync.importRecords([
  { origin_node: "node-b", entity_type: "ticket", entity_id: "t1", seq: 1, payload: {} },
  { origin_node: "node-b", entity_type: "ticket", entity_id: "t2", seq: 1, payload: {} },
  { origin_node: "node-b", entity_type: "message", entity_id: "m1", seq: 1, payload: {} },
]);
assert.equal(imported.imported, 3, "首次导入 3 条远端事实");
assert.equal(sync.receivedNotDeployed().length, 3, "已收到未部署=3(received ≠ deployed 分账)");
sync.markDeployed({ origin_node: "node-b", entity_type: "ticket", entity_id: "t1", seq: 1 }, 2);
assert.equal(sync.receivedNotDeployed().length, 2, "标记已部署后对账面递减(收到仍不算生效)");
const redeploy = sync.importRecords([{ origin_node: "node-b", entity_type: "ticket", entity_id: "t1", seq: 1, payload: {} }]);
assert.equal(redeploy.duplicates, 1, "重复导入幂等(不重收)");
assert.equal(sync.receivedNotDeployed().length, 2, "重复导入不改对账面");
db?.$client?.close?.();

// ④ 红线:packages/core/src 无厂商专属后端模块(文件名即厂商名)。来源词在 TicketSource 枚举里
//    是标识符不是后端,故只查「有没有一个叫厂商名的后端模块文件」,不查字符串。
const VENDOR = ["jira", "tapd", "wecom", "gitlab", "feishu", "dingtalk"];
const coreSrc = join(repoRoot, "packages/core/src");
const vendorModules = readdirSync(coreSrc, { recursive: true })
  .map(String)
  .filter((f) => VENDOR.some((v) => f.toLowerCase().includes(v)));
assert.deepEqual(vendorModules, [], `packages/core/src 不得有厂商专属后端模块(实得 ${vendorModules.join(",")})`);

console.log("executor-contract-test: OK");