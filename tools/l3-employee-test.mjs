// 员工交付验收台架(issue#200 A1/A2):带执行面的产物闭环链。
// 执行面 = execInline(进程内执行体,同 finishAssignment 报告语义);4 形态 = 私有/共享池 × 授权/未授权。
// 判据:私有产物未授权 ⇒ 拒(不是降级放行);跨执行体 ⇒ 查不到(4 处隔离之一);重放不重铸;过期不回显。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Engine } from "../packages/core/src/engine.ts";
import { LocalAssetStore } from "../packages/core/src/assets.ts";
import { listWorkProducts, recordWorkProducts, readWorkProducts, sweepAndPurge, fileHashMatches } from "../packages/core/src/assets/capture.ts";

const sha = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
let pass = 0;
const ok = (c, m) => {
  if (!c) throw new Error(`FAIL: ${m}`);
  pass += 1;
};

const box = mkdtempSync(join(tmpdir(), "emp-"));
const store = new LocalAssetStore(join(box, "store"));

// 两条派遣(= 两个数字人执行体):ASG-A 的产物私有(scope:pm,不给 ASG-B 读),ASG-B 的产物共享池可读。
let A, B;
const engine = new Engine(box);
A = await engine.execInline({ text: "员工 A:写诊断产物(私有,目标 deliver 双投)", user: "pm", channel: "feishu:pm" }, async (ctx) => {
  const wd = join(box, "wd", "A");
  mkdirSync(join(wd, "src"), { recursive: true });
  writeFileSync(join(wd, "report.md"), "# 诊断\n证据 src/io.ts:42\n");
  writeFileSync(join(wd, "src", "io.ts"), "export const x = 1;\n");
  writeFileSync(join(wd, "big.bin"), Buffer.alloc(400 * 1024, 9));
  const products = listWorkProducts(store, { cwd: wd, prefix: "workers/A/session/sess-A", ticketId: ctx.ticketId });
  const taken = products.filter((p) => !p.skipped);
  const bad = products.filter((p) => p.skipped);
  if (bad.length !== 1 || bad[0].skipped !== "over-file-cap") throw new Error(`FAIL: 坏引用必须带原因,实得 ${JSON.stringify(bad)}`);
  if (taken.length !== 1 || taken[0].ref !== "workers/A/session/sess-A/report.md") throw new Error(`FAIL: 采集面只收顶层改动,实得 ${JSON.stringify(taken.map((p) => p.ref))}`);
  const r = recordWorkProducts(engine.db, { ticketId: ctx.ticketId, assignmentId: ctx.assignmentId, targets: ["feishu:pm", "email:cto"], products: taken, ts: new Date().toISOString(), scope: "scope:pm" });
  const r2 = recordWorkProducts(engine.db, { ticketId: ctx.ticketId, assignmentId: ctx.assignmentId, targets: ["feishu:pm", "email:cto"], products: taken, ts: new Date().toISOString(), scope: "scope:pm" });
  ok(r.inserted === 2 && r.deduped === 0, `①1 产物 × 2 deliver 目标 = 2 行(实得 ${r.inserted})`);
  ok(r2.inserted === 0 && r2.deduped === 2, "①重放不重铸(主键 派遣+引用+目标 去重)");
  ok(taken.every((p) => fileHashMatches(store, p.ref, p.digest)), "①引用摘要取自字节(回读重算相符 ⇒ 不是拿文件名凑数)");
  return { ok: true, result: "done", tokensIn: 400, tokensOut: 100, cost: 0.1 };
});
B = await engine.execInline({ text: "员工 B:独立执行体,不得看见 A 的引用", user: "qa", channel: "feishu:qa" }, async (ctx) => {
  const wd = join(box, "wd", "B");
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, "note.md"), "B 自己的产物");
  const products = listWorkProducts(store, { cwd: wd, prefix: "workers/B/session/sess-B", ticketId: ctx.ticketId });
  recordWorkProducts(engine.db, { ticketId: ctx.ticketId, assignmentId: ctx.assignmentId, products: products.filter((p) => !p.skipped), ts: new Date().toISOString() });
  return { ok: true, result: "done" };
});

const linksA = engine.db.$client.prepare("SELECT * FROM report_artifact WHERE assignment_id = ?").all(A.assignmentId);
const linksB = engine.db.$client.prepare("SELECT * FROM report_artifact WHERE assignment_id = ?").all(B.assignmentId);
ok(linksA.length === 2 && linksB.length === 1, `②按派遣查回 A=2 B=1(跨执行体各查各的,实得 ${linksA.length}/${linksB.length})`);
ok(linksA.every((l) => l.scope === "scope:pm") && linksB.every((l) => l.scope === null), "③私有产物的 scope 不被共享池引用继承(缺省不公开 ⇒ 默认 deny 才有依据)");

// 4 形态:私有+未授权(③ 拒)/ 私有+授权(① 放行)/ 撤销授权(立刻回拒)
const read1 = readWorkProducts(store, engine.db, { ticketId: A.ticketId, authorize: () => false });
const read2 = readWorkProducts(store, engine.db, { ticketId: A.ticketId, authorize: (l) => l.scope === "scope:pm" });
const read3 = readWorkProducts(store, engine.db, { ticketId: A.ticketId, authorize: () => false });
ok(read1.rejected.length === 2 && read1.rejected.every((i) => i.reason === "scope-denied"), "④未授权 ⇒ 4 条引用全拒(scope-denied,不是 200 降级放行,也不是 404)");
ok(read2.readable.length === 2 && read2.issues.length === 0, "④授权后同一批引用全可读(同一入口,权限只是入参)");
ok(read3.rejected.length === 2, "④撤销授权 ⇒ 立刻回拒(撤销后仍 200 = 永久授权的反面)");

// 过期:内容与关联行一起过期 ⇒ 引用不再回显(403 形要有依据 ⇒ 必须查得到"已死")
const aged = sweepAndPurge(store, engine.db, { ticketIds: [A.ticketId], beforeTs: "2027-01-01T00:00:00.000Z" });
ok(aged.purged === 2 && engine.db.$client.prepare("SELECT COUNT(*) c FROM report_artifact WHERE assignment_id = ?").get(A.assignmentId).c === 0, `⑤过期 ⇒ 关联行同批删(实得 ${aged.purged})`);
const read4 = readWorkProducts(store, engine.db, { ticketId: A.ticketId, authorize: () => true });
ok(read4.readable.length === 0 && read4.issues.length === 0, "⑤删后引用面为空(不再回显已死引用 ⇒ 30/90 天后不是 404/200 而是" + '"引用不存在"形)');

rmSync(box, { recursive: true, force: true });
console.log(`l3-employee-test: 全通(${pass} 断言)`);
