// 产物采集 + 关联 + 过期(线 A 第 1 环 + 第 4 环)。纯 JS(与 tools/*-test.mjs 同形制)。
// 判据:只写关联不写内容 ⇒ 不算闭环;采集与关联都跑通才算接线。
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { LocalAssetStore } from "../packages/core/src/assets.ts";
import { openDb } from "../packages/core/src/index.ts";
import { listWorkProducts, recordWorkProducts, fileHashMatches, assetRef, readWorkProducts, sweepAndPurge } from "../packages/core/src/assets/capture.ts";
import { listArtifactLinks, auditArtifactLinks } from "../packages/core/src/artifactlink.ts";

let pass = 0;
const ok = (cond, m) => {
  if (!cond) throw new Error(`FAIL: ${m}`);
  pass += 1;
};

const dir = mkdtempSync(join(tmpdir(), "cap-"));
const storeDir = mkdtempSync(join(tmpdir(), "store-"));
const store = new LocalAssetStore(storeDir);
const db = openDb(join(dir, "t.sqlite"));
const sha = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const NOW = "2026-12-23T00:00:00.000Z";

// ① 采集形状:内容进 AssetStore,引用只带摘要
writeFileSync(join(dir, "diff.txt"), "diff-body");
mkdirSync(join(dir, "nested"), { recursive: true });
writeFileSync(join(dir, "nested", "chart.txt"), "x".repeat(10));
writeFileSync(join(dir, "big.bin"), Buffer.alloc(400 * 1024, 7));
writeFileSync(join(dir, "link.env"), "SECRET=1");
try {
  execSync(`ln -s link.env "${join(dir, "link.lnk")}"`, { stdio: "ignore" });
} catch {
  /* 符号链不是核心判据(平台差异) */
}
const captured = listWorkProducts(store, {
  cwd: dir,
  prefix: "workers/T1/session/sess-A",
  ticketId: "T1",
  files: ["diff.txt", "nested/chart.txt", "big.bin", "../../etc/hosts", "/etc/hosts", "link.lnk"],
});
const got = store.get("workers/T1/session/sess-A/diff.txt");
ok(got !== null && got.meta.archived === false && Buffer.compare(got.data, Buffer.from("diff-body")) === 0, "①diff.txt 落 AssetStore 活跃层且字节相同");
ok(captured.some((c) => c.skipped === "over-file-cap"), "①超限文件标 over-file-cap(单文件上限在本模块执法)");
ok(captured.every((c) => !c.skipped || c.digest === ""), "①被跳过的引用不带摘要(坏引用带原因 ⇒ 能指回工作区)");
const written = captured.filter((c) => !c.skipped);
ok(written.length === 2, `②只采 2 个真文件(越界/绝对/符号链不进引用面),实得 ${written.length}`);
ok(written.every((c) => fileHashMatches(store, c.ref, c.digest)), "②引用摘要取自字节(不是文件名):回读重算逐条相符");
ok(assetRef(written[0]).startsWith("asset:workers/T1/session/sess-A/") && assetRef(written[0]).endsWith(sha("diff-body").slice(7)), "②引用 = asset:<key>@sha256:<64hex>");

// ③ 关联:N target = N 行 + 重放 dedup
const first = recordWorkProducts(db, { ticketId: "T1", assignmentId: "a1", targets: ["feishu:pm", "email:cto"], products: written, ts: NOW });
const replay = recordWorkProducts(db, { ticketId: "T1", assignmentId: "a1", targets: ["feishu:pm", "email:cto"], products: written, ts: NOW });
ok(first.inserted === 4 && first.deduped === 0, `③2 产物 × 2 目标 = 4 行,实得 ${first.inserted}`);
ok(replay.inserted === 0 && replay.deduped === 4, "③重放不重铸(主键 派遣+引用+目标 去重)");
ok(listArtifactLinks(db, { assignmentId: "a1" }).length === 4, "③按派遣查回 4 行");
ok(recordWorkProducts(db, { ticketId: "T2", assignmentId: "a2", products: [{ ref: "workspaces/worker-e/note.md", digest: sha("note"), size: 4 }], ts: NOW }).inserted === 1, "③缺省 target 仍落一行(空 target ≠ 丢行)");

// ④ 跨执行体/跨派遣隔离:换派遣 ⇒ 换引用面,不串档
ok(listArtifactLinks(db, { assignmentId: "a2" }).length === 1 && listArtifactLinks(db, { assignmentId: "a3" }).length === 0, "④跨派遣查不到(4 处隔离之一)");

// ⑤ 读三态:缺摘要/对不上 ⇒ 判废 ⇒ 拒读(不是 404/200)
const strict1 = auditArtifactLinks(store, listArtifactLinks(db, { ticketId: "T1" }), { strict: true });
ok(strict1.issues.length === 0 && strict1.readable.length === 4, "⑤健康引用在 strict 下全放行(采集写侧没写坏)");
const broken = [
  { assignmentId: "a1", artifactRef: "workers/T1/session/sess-A/missing.txt", target: "feishu:pm", ticketId: "T1", kind: "file", sha256: null, scope: null, ts: NOW },
  { assignmentId: "a1", artifactRef: "workers/T1/session/sess-A/diff.txt", target: "feishu:pm", ticketId: "T1", kind: "file", sha256: "0".repeat(64), scope: null, ts: NOW },
];
const bad = auditArtifactLinks(store, broken, { strict: true });
ok(bad.issues.length === 2 && bad.issues.every((a) => a.reason === "missing" || a.reason === "hash-mismatch"), "⑤缺文件与摘要不符 ⇒ 判废并点名(403 形,不是 404/200)");
ok(bad.readable.length === 0, "⑤坏引用不进可读集");

// ⑥ 权限面:私有产物缺省不可读,授权后才可读;撤销授权 ⇒ 立刻 403
const priv = [{ assignmentId: "a1", artifactRef: "workers/T1/session/sess-A/diff.txt", target: "feishu:pm", ticketId: "T1", kind: "file", sha256: sha("diff-body").slice(7), scope: "scope:pm", ts: NOW }];
const deny = auditArtifactLinks(store, priv, { strict: true, authorize: () => false });
const allow = auditArtifactLinks(store, priv, { strict: true, authorize: () => true });
const revoked = auditArtifactLinks(store, priv, { strict: true, authorize: () => false });
ok(deny.issues.length === 1 && deny.issues[0].reason === "scope-denied", "⑥未授权 ⇒ 拒(不是降级放行)");
ok(allow.issues.length === 0 && allow.readable.length === 1, "⑥授权 ⇒ 可读(授权前后同一条路径)");
ok(revoked.issues.length === 1, "⑥撤销授权 ⇒ 立刻回拒");
const viaModule = readWorkProducts(store, db, { ticketId: "T1", authorize: () => false });
ok(viaModule.issues.length === 4 && viaModule.readable.length === 0, "⑥模块入口与直调同口径(4 行全拒)");

// ⑦ 关联行与内容同生命周期:过期 ⇒ 关联行删(不再回显死引用)
const aged = sweepAndPurge(store, db, { ticketIds: ["T1"], beforeTs: "2027-01-01T00:00:00.000Z" });
ok(aged.purged === 4, `⑦关联行随过期删掉 4 行,实得 ${aged.purged}`);
ok(listArtifactLinks(db, { ticketId: "T1" }).length === 0, "⑦删后查不到(不再回显已死引用)");

console.log(`asset-capture: 全通(${pass} 断言)`);
rmSync(dir, { recursive: true, force: true });
rmSync(storeDir, { recursive: true, force: true });
