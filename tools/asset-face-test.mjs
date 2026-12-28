// 资产形态 ⊆ 授权面守卫(issue#285)。
//
// 为什么要有这条链:`resource_catalog.path` 一列混了三种形状 —— 绝对路径(skills/workflows/mcp)、
// 仓内相对(`functions/<name>/function.json`,见 `fnResources`)、裸 family 名(processor 的 `def.family`)。
// 改造前 `ResourceResolver.idForPath()` 用字面量 `(skills|workflows|config)` 认前缀,于是
// `functions/` 与 `pi-extensions/` 里的资产**登记进 catalog 却在授权面归不了位** ⇒ `canPath()` 恒 false,
// 且与「未授权」同形 ⇒ 运维翻 `grants.json` 什么都没缺,真相是这条路径**根本没走到授权判定**。
//
// 判据取**行为**不取文本比对:文本比对只查"目录名在不在清单里",查不出"名字在清单里但
// 路径形状对不上"。这里逐个形态在 `canPath`/`pathDecision` 下真跑一遍。
// ① 每种已登记形态 × 三种路径形状 ⇒ 必须归位(归不了位 = 该形态脱离合规面)。
// ② 未登记形态 ⇒ `unregistered`,与 `denied` 可区分(两者处置方不同)。
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { Grants, ResourceResolver } from "../packages/core/src/grants.ts";
import { ASSET_DIRS } from "../packages/core/src/asset-dirs.ts";

const root = mkdtempSync(join(tmpdir(), "cospi-asset-face-"));
const home = join(root, "state");
mkdirSync(home, { recursive: true });

/**
 * 各形状造一条已登记资源。`id` 写**裸 id**:`syncCatalog` 会合成 `<type>:<id>` 落库
 * (`resourceId()`),`resources()`/`idForPath` 返回的都是合成后的复合 id。
 * `path` 的三种形状照 `loadResources`(绝对)/`fnResources`(仓内相对)/`processor.ts`(裸 family 名)抄。
 */
const CATALOG = [
  { id: "deploy", type: "skill", path: join(home, "skills/deploy.md") },
  { id: "w1", type: "workflow", path: join(home, "workflows/w1") },
  { id: "github", type: "mcp", path: join(home, "config/mcp.json") },
  // 仓内相对形:issue#285 之前这条在绝对形查询下恒判 false。
  { id: "f1", type: "fn", path: "functions/f1/function.json" },
  // 插件面形:裸 family 名 + pi_ext 的绝对文件路径。
  { id: "acp", type: "processor", path: "acp" },
  { id: "local/thing", type: "pi_ext", path: join(home, "pi-extensions/thing.ts") },
];

/** @returns {string} 落库后的复合资源 id。 */
const cid = (r) => `${r.type}:${r.id}`;

/** 同一条资源的三种可查询写法:绝对(带 stateDir 前缀)、仓内相对、以及相对形去掉前导 `/`。 */
function shapes(path) {
  const rel = path.startsWith(home) ? path.slice(home.length).replace(/^\/+/, "") : path;
  return [...new Set([path, rel])];
}

const db = openDb(join(home, "cospi.db"));

// ---------- ① 已登记形态必须能归位,且三形同判 ----------
// 先逐个 grant 再查:只 grant 该资源的 principal 走通 = 证明路径确实归位到了那条条目,
// 而不是靠 defaultPolicy 蒙对(defaultPolicy=public 只给 read,且 null principal 只吃 `*` 基线)。
{
  const grants = new Grants(db, { defaultPolicy: "deny" });
  grants.syncCatalog(CATALOG);
  for (const entry of CATALOG) grants.grant("person:carol", cid(entry), "use");
  const r = new ResourceResolver(grants);
  for (const entry of CATALOG) {
    for (const shape of shapes(entry.path)) {
      assert.equal(r.idForPath(shape), cid(entry), `归位失败:${shape} 应归位到 ${cid(entry)}`);
      assert.equal(r.canPath("carol", shape, "use"), true, `${shape} 走到了授权判定却仍被拒 = 归位后 id 对不上`);
      assert.equal(r.canPath("mallory", shape, "use"), false, "他人无权必须仍拒(归位不等于放行)");
    }
  }
  // 词表外的目录不参与前缀剥离,但**不得**被误判成词表内形态。
  assert.equal(ASSET_DIRS.includes("functions"), true, "functions 必须在授权词表内(它进版本层且放一等资源)");
  assert.equal(ASSET_DIRS.includes("pi-extensions"), true, "pi-extensions 必须在授权词表内(EXTRA_OVERLAY_DIRS 的落位面)");
}

// ---------- ② 未登记 ≠ 未授权 ----------
// 另起一个库:① 已经给 carol 全量 grant 过,同库跑 ② 会把「未授权」这一维测成假。
{
  mkdirSync(join(root, "state2"), { recursive: true });
  const db2 = openDb(join(root, "state2", "cospi.db"));
  const grants = new Grants(db2, { defaultPolicy: "deny" });
  grants.syncCatalog(CATALOG);
  const r = new ResourceResolver(grants);
  // 已登记但谁都没权 ⇒ denied。
  assert.deepEqual(r.pathDecision("carol", "functions/f1/function.json", "use"), {
    ok: false,
    reason: "denied",
    resourceId: "fn:f1",
  }, "deny 默认 + 无 grant = 未授权,不是未登记");
  // 词表外目录里的路径 ⇒ unregistered(翻 grants.json 查不出东西的那一类)。
  assert.deepEqual(r.pathDecision("carol", "bundles/pkg/skills/x.md", "use"), {
    ok: false,
    reason: "unregistered",
  }, "词表外形态必须报未登记,否则与未授权同形");
  // 词表内但 catalog 里没有条目 ⇒ 同样 unregistered(路径形对,资源不存在)。
  assert.equal(r.pathDecision("carol", "skills/ghost.md", "use").reason, "unregistered", "词表内但无登记条目 = 未登记");
  // 给权之后同一条件必须翻成 ok,证明 denied 只是"没权"而不是"不存在"。
  grants.grant("person:carol", "fn:f1", "use");
  assert.deepEqual(r.pathDecision("carol", "functions/f1/function.json", "use"), {
    ok: true,
    resourceId: "fn:f1",
  }, "补授权后同一路径必须放行(证明前一刀的 denied 判得准)");
}

rmSync(root, { recursive: true, force: true });
console.log("asset-face-test: OK");
