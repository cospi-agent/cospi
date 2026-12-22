// Report↔Artifact 关联面自验(issue#180):一产物 N 目标互不挤 + 重放 dedup + 缺文件/摘要不符/跨边界 ⇒ 拒 + 点名。
// 落点:不动 effects.once_key(单目标形状 + 3 条链拿它出断言),多目标落在 report_artifact(主键含 target)。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openDb } from "../packages/core/src/index.ts";
import { LocalAssetStore } from "../packages/core/src/assets.ts";
import { putArtifactLink, listArtifactLinks, auditArtifactLinks, purgeArtifactLinks } from "../packages/core/src/artifactlink.ts";

const sha = (s) => createHash("sha256").update(s).digest("hex");
let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) pass++;
  else {
    fail++;
    console.error("FAIL  " + msg);
  }
};
const box = mkdtempSync(join(tmpdir(), "artifactlink-"));
const now = new Date().toISOString();
const past = "2020-01-01T00:00:00.000Z";

{
  // ① 一产物 → 两目标:必须两行(单目标 once_key 形制下第 2 个会被幂等吞 ⇒ 这里证明关联面不吞)
  const db = openDb(join(box, "a.db"));
  const base = { ticketId: "t1", assignmentId: "asg1", artifactRef: "reports/t1/diff.md", kind: "md", ts: now };
  ok(putArtifactLink(db, { ...base, target: "im:u1" }).inserted, "①第一个 target 入列");
  ok(putArtifactLink(db, { ...base, target: "im:u2" }).inserted, "①第二个 target 独立成行(相斥就会并成一行)");
  ok(putArtifactLink(db, { ...base, target: "im:u1" }).deduped, "①同 target 重放 = dedup(与 once_key 同语义)");
  ok(listArtifactLinks(db, { artifactRef: "reports/t1/diff.md" }).length === 2, "①两 target = 两行");
  ok(purgeArtifactLinks(db, {}) === 0, "①purge 空条件不清表(防手滑)");
  ok(listArtifactLinks(db, { ticketId: "t1" }).length === 2, "①按 ticket 过滤仍两行");
}

{
  // ② 缺内容 / 摘要不符 ⇒ 点名;strict ⇒ 拒(不给 ✓)
  const db = openDb(join(box, "b.db"));
  const store = new LocalAssetStore(join(box, "assets-b"));
  store.put("reports/t2/good.txt", "GOOD", { ticket: "t2" });
  store.put("reports/t2/tamper.txt", "REAL", { ticket: "t2" });
  const links = [
    { ticketId: "t2", assignmentId: "asg2", artifactRef: "reports/t2/good.txt", target: "im:u1", sha256: sha("GOOD"), scope: null, ts: now },
    { ticketId: "t2", assignmentId: "asg2", artifactRef: "reports/t2/miss.txt", target: "im:u1", scope: null, ts: now },
    { ticketId: "t2", assignmentId: "asg2", artifactRef: "reports/t2/tamper.txt", target: "im:u2", sha256: sha("FAKE"), scope: "scope:eng", ts: now },
  ];
  for (const l of links) putArtifactLink(db, l);
  const strict = auditArtifactLinks(store, listArtifactLinks(db, { ticketId: "t2" }), { strict: true });
  ok(strict.readable.length === 1 && strict.readable[0].artifactRef === "reports/t2/good.txt", "②摘要相符的唯一可信引用可读");
  ok(strict.issues.length === 2, "②缺文件 + 摘要不符都点名(2 issues)");
  ok(strict.rejected.length === 2, "②strict 模式下两条都拒(fail-closed,不静默放行)");
  const loose = auditArtifactLinks(store, listArtifactLinks(db, { ticketId: "t2" }), { strict: false });
  ok(loose.issues.length === 2 && loose.rejected.length === 0, "②非 strict 只点名不挡(用于展示面,不用于验收依据)");
  const denied = auditArtifactLinks(store, listArtifactLinks(db, { ticketId: "t2" }), { authorize: (l) => l.scope !== "scope:eng" });
  ok(denied.issues.some((i) => i.reason === "scope-denied") && !denied.readable.some((l) => l.artifactRef === "reports/t2/tamper.txt"), "③给不出 grant 即拒读(默认 deny;scope 不符的那条绝不混进可读)");
}

{
  // ④ 到期逐出:关联行 + 内容两侧都要收口(内容沿用 AssetStore.sweep)
  const db = openDb(join(box, "c.db"));
  const store = new LocalAssetStore(join(box, "assets-c"));
  store.put("reports/t3/expired.txt", "OLD", { ticket: "t3", expiresTs: past });
  putArtifactLink(db, { ticketId: "t3", assignmentId: "asg3", artifactRef: "reports/t3/expired.txt", target: "im:u1", ts: past });
  const purged = purgeArtifactLinks(db, { beforeTs: now, ticketIds: ["t3"] });
  const swept = store.sweep();
  const gone = store.get("reports/t3/expired.txt");
  ok(purged === 1 && listArtifactLinks(db, { ticketId: "t3" }).length === 0, "④过期关联行逐出(不再回显引用)");
  ok((gone === null || gone.meta.archived === true) && swept.archived + swept.deleted >= 1, "④内容同步收口(删除或冷存,沿用 DEFAULT_SWEEP 不起第二套)");
}

rmSync(box, { recursive: true, force: true });
console.log(`\n${fail === 0 ? "artifactlink-test: OK" : "artifactlink-test: " + fail + " FAIL"} (${pass} passed)`);
if (fail > 0) process.exit(1);
