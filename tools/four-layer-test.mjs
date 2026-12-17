// issue#76 验收(DESIGN §13 四层职责分层):
//   ① 零 git 进程跑通四件事(非 Git provider:内存/本地目录)——版本追溯(任一版本 manifest + 内容可回看)、
//      部署回滚(re-activate 旧版,自动+显式)、同步对账(received ≠ deployed 分账)、会话恢复
//      (检查点续跑不重发副作用,exec 执行代次防双写);
//   ② 本地零迁移:现有资产仓以 Git provider(git cat-file 按摘要取)跑通同一契约(fetch→verify→materialize);
//   ③ 契约回填:自校验归档(captureWorktree/readArchive 形)→ 版本条目清单(repofs/evolve 产出对接)。
// 用法: node tools/four-layer-test.mjs
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Deployer,
  MemVersionStore,
  SqliteDeployStore,
  SqliteSessionStore,
  SecretVault,
  SyncStore,
  Engine,
  PURE_HOST,
  archiveToManifest,
  contentDigest,
  verifyContent,
} from "../packages/core/src/index.ts";
import { DirVersionStore, GitObjectProvider, materialize } from "../packages/core/src/localstores.ts";
import { openDb } from "../packages/core/src/sqlite-node.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const box = mkdtempSync(join(tmpdir(), "four-layer-"));
const db = openDb(":memory:");

// ---------- ① 版本追溯(内存 provider,零磁盘零 git) ----------
const mem = new MemVersionStore();
const d1 = mem.putBlob("hello v1");
const d2 = mem.putBlob("world v1");
ok(d1 === contentDigest("hello v1"), "内容寻址:同内容恒同 digest");
ok(mem.putBlob("hello v1") === d1, "重复写入幂等(同 digest 恒同内容)");
const m1 = mem.putManifest({
  author: "alice",
  reason: "初版",
  entries: [
    { path: "a.txt", digest: d1, size: 8 },
    { path: "b.txt", digest: d2, size: 8 },
  ],
  ts: new Date().toISOString(),
});
const m2 = mem.putManifest({
  parent: m1,
  author: "bob",
  reason: "改 a",
  entries: [
    { path: "a.txt", digest: mem.putBlob("hello v2"), size: 8 },
    { path: "b.txt", digest: d2, size: 8 },
  ],
  diff: "--- a.txt\n+++ a.txt",
  ts: new Date().toISOString(),
});
const back = mem.getManifest(m1);
ok(back && back.author === "alice" && back.entries.length === 2, "任一版本 manifest 可回看(父链:修改者/原因/条目清单)");
ok(new TextDecoder().decode(mem.getBlob(back.entries[0].digest)) === "hello v1", "条目内容按摘要回看(版本追溯)");
ok(mem.getManifest(m2)?.parent === m1 && mem.latest() === m2, "父版本链 + head 前进(HEAD sha 降级为来源元数据,digest 才是版本)");

// 本地目录 provider 同契约
const dirStore = new DirVersionStore(join(box, "versions"));
const dm1 = dirStore.putManifest({ author: "carol", reason: "落盘版", entries: [{ path: "x", digest: dirStore.putBlob("px"), size: 2 }], ts: new Date().toISOString() });
ok(dirStore.getManifest(dm1)?.author === "carol" && dirStore.latest() === dm1, "本地目录 provider 同契约(落盘可回看)");
ok(new TextDecoder().decode(dirStore.getBlob(contentDigest("px"))) === "px", "目录 blob 按摘要回看");

// ---------- ③ 契约回填:自校验归档 → 版本对象(repofs/evolve 产出对接,真 helper archiveToManifest) ----------
const archived = [
  { path: "src/a.ts", size: 8, sha256: contentDigest("hello v1"), data: Buffer.from("hello v1") },
  { path: "src/b.ts", size: 8, sha256: contentDigest("world v1"), data: Buffer.from("world v1") },
];
const archDigest = archiveToManifest(mem, { diff: "+a +b", files: archived }, { author: "carol", reason: "评审合入" });
const archManifest = mem.getManifest(archDigest);
ok(archManifest.entries.length === 2 && archManifest.entries[0].digest === contentDigest("hello v1"), "归档条目(sha256/size)直入版本清单(blobs 同步入库)");
ok(verifyContent(archManifest.entries[0].digest, mem.getBlob(archManifest.entries[0].digest)), "归档内容可回看(fetch→verify 同口径,基线→产出→评审合入可入版)");

// ---------- ② 部署回滚(Deployer:validate → prepare → activate;回滚=re-activate 旧版) ----------
let live = "v1";
const activated = [];
const hooks = {
  validate: (input) => (input.components["@cospi/core"] ? null : "组件不齐"),
  prepare: () => null,
  activate: async (input) => {
    if (input.assets === "v2") return "激活失败";
    live = input.assets;
    activated.push(input.assets);
    return null;
  },
};
const dep = new Deployer(new SqliteDeployStore(db), hooks);
const rec1 = await dep.deploy({ assets: "v1", components: { "@cospi/core": "1.0.0" }, config: "c1" });
ok(rec1.status === "activated" && live === "v1", "deploy v1:validate→prepare→activate 成为 active");
await assert.rejects(
  () => dep.deploy({ assets: "v2", components: { "@cospi/core": "1.0.1" }, config: "c2" }),
  /activate/,
  "v2 激活失败=抛错(调用方仍按失败收口)",
);
ok(live === "v1" && activated.at(-1) === "v1", "自动回滚=re-activate 上一版(状态回到 v1)");
const store = new SqliteDeployStore(db);
const hist = store.history();
ok(hist[0].status === "failed" && /已 re-activate 上一版/.test(hist[0].error ?? ""), "失败激活留痕(prev 引用 + 回滚说明)");
ok(hist.some((h) => h.id === rec1.id && h.status === "activated"), "激活记录=资产版本 × 组件版本 × 部署配置");
await dep.deploy({ assets: "v3", components: { "@cospi/core": "1.0.2" }, config: "c3" });
ok(live === "v3", "v3 生效");
await dep.rollback();
ok(live === "v1", "显式回滚=re-activate 指定旧版(不撤销已发副作用,语义明示)");
await assert.rejects(() => dep.deploy({ assets: "v4", components: {}, config: "c4" }), /validate/, "validate 拒因即 fail-closed");

// ---------- ④ 同步对账:received ≠ deployed ----------
const sync = new SyncStore(db, new SecretVault(), "node-a");
const imported = sync.importRecords([
  { origin_node: "node-b", entity_type: "ticket", entity_id: "t1", seq: 1, payload: { title: "x" } },
  { origin_node: "node-b", entity_type: "ticket", entity_id: "t2", seq: 2, payload: { title: "y" } },
  { origin_node: "node-b", entity_type: "event", entity_id: "e1", seq: 3, payload: { type: "stage.changed" } },
]);
ok(imported.imported === 3, `幂等导入三条(${imported.imported})`);
ok(sync.receivedNotDeployed().length === 3, "已收到未部署=3(received ≠ deployed 分账)");
sync.markDeployed({ origin_node: "node-b", entity_type: "ticket", entity_id: "t1", seq: 1 }, 2);
ok(sync.receivedNotDeployed().length === 2, "标记已部署后对账面递减(收到仍不算生效)");
ok(sync.importRecords([{ origin_node: "node-b", entity_type: "ticket", entity_id: "t1", seq: 1, payload: {} }]).duplicates === 1, "重复导入幂等(不重收)");

// ---------- ⑤ 会话恢复:五件套 + 检查点续跑 + 执行代次防双写 ----------
const sess = new SqliteSessionStore(db);
const gen1 = sess.open("asg1", { assets: m1, model: "worker", tools: ["fs.read", "run"] });
sess.append("asg1", gen1, { kind: "message", payload: { role: "user", text: "开工" } });
sess.append("asg1", gen1, { kind: "tool", payload: { tool: "run", ok: true } });
sess.checkpoint("asg1", gen1, { assets: m1, model: "worker", tools: ["fs.read", "run"] });
const cp = sess.restore("asg1");
ok(cp && cp.assets === m1 && cp.generation === gen1 && Array.isArray(cp.tools), "恢复检查点=五件套(资产版本/模型引用/工具权限快照/消息工具记录/检查点)");
ok(sess.events("asg1").length === 2, "查看历史可回看(查看/续跑/分叉三分)");
const gen2 = sess.open("asg1", { assets: m2, model: "worker", tools: [] }); // 续跑/分叉=新代次
ok(gen2 > gen1, `续跑=新执行代次(${gen1} → ${gen2})`);
assert.throws(() => sess.append("asg1", gen1, { kind: "message", payload: {} }), /执行代次过期/, "旧代次迟到写入拒(会话防双写)");
sess.append("asg1", gen2, { kind: "message", payload: { role: "assistant", text: "续跑" } });

// 检查点续跑不重发副作用:Effects once_key 幂等(恢复后重放同一逻辑效果只生效一次)
const engine = new Engine(join(box, "no-disk"), { db, host: PURE_HOST });
const first = engine.addEffect("test:deploy", { from: "resume" }, "resume-once-1");
const again = engine.addEffect("test:deploy", { from: "resume" }, "resume-once-1");
ok(first.deduped === false && again.deduped === true, `检查点续跑不重发副作用(once_key 幂等:${first.effectId}/${again.effectId})`);
const effRows = db.$client.prepare("SELECT COUNT(*) n FROM effects WHERE once_key='resume-once-1'").get();
ok(Number(effRows.n) === 1, "副作用至多一行(恢复不放大)");
ok(!existsSync(join(box, "no-disk")), "全程零磁盘产物(引擎纯域)");

// ---------- ⑥ Git provider 同契约(本地零迁移:现有资产仓当内容源) ----------
const repo = join(box, "assets-repo");
mkdirSync(repo, { recursive: true });
writeFileSync(join(repo, "a.txt"), "hello v1");
execFileSync("git", ["-C", repo, "init", "-q"]);
execFileSync("git", ["-C", repo, "add", "a.txt"]);
execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed"]);
const blob = execFileSync("git", ["-C", repo, "rev-parse", "HEAD:a.txt"], { encoding: "utf8" }).trim();
const git = new GitObjectProvider(repo);
ok(git.verify(blob, git.fetch(blob)), "Git 对象库 fetch→verify 同契约(blob id 命名空间自验,cat-file 按摘要取)");
let landed = null;
ok(materialize(git, blob, (bytes) => (landed = bytes)) && Buffer.from(landed).toString() === "hello v1", "materialize 落位(fetch→verify→materialize 三步)");
ok(git.fetch("0".repeat(64)) === null, "摘要不存在=取空(不抛,不静默给错内容)");
ok(git.verify(blob, "wrong") === false, "错内容验不过(同 digest 恒同内容是硬要求)");

db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(fails ? `four-layer-test: ${fails} 项失败` : "four-layer-test: 四层契约(零 git 四件事 + Git 同契约)✓");
if (fails) process.exitCode = 1;
