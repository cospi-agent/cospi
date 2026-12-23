// 员工交付验收台架(issue#200 A1/A2):带执行面的产物闭环链。
// 执行面 = execInline(进程内执行体,同 finishAssignment 报告语义);4 形态 = 私有/共享池 × 授权/未授权。
// 判据:私有产物未授权 ⇒ 拒(不是降级放行);跨执行体 ⇒ 查不到(4 处隔离之一);重放不重铸;过期不回显。
// issue#202:尾部 worker 形制用例(25 断言 = 10 旧 + 15 新)驱动采集收口链——collectWorkProducts 与 supervisor.launch 三处收口(含 error/catch 路径)同一入口 ⇒ 生产链,不是测试自装配。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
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

// ═══ issue#202: worker 形制用例 — 外部 worker(派单)采集收口链。
// collect 闸 = engine.collectWorkProducts(kernel supervisor.launch 三处收口调同一入口 ⇒ 生产链, 不是测试自装配)。
// 夹具 = 真工作区形制: wt = worktree(有 .git ⇒ 采集取改动集), wdB = worker 工作区(无 .git ⇒ 顶层枚举)。
const box2 = mkdtempSync(join(tmpdir(), "emp2-"));
const store2 = new LocalAssetStore(join(box2, "store"));
const engine2 = new Engine(box2, { assets: store2 });
const wt = join(box2, "wt");
mkdirSync(join(wt, "src"), { recursive: true });
mkdirSync(join(wt, "session"), { recursive: true });
execFileSync("git", ["init", "-q", "."], { cwd: wt });
writeFileSync(join(wt, "src", "io.ts"), "export const x = 1;\n");
writeFileSync(join(wt, "notes.md"), "# 差异报告\nsrc/io.ts:1 是根因\n");
writeFileSync(join(wt, "big.bin"), Buffer.alloc(400 * 1024, 9)); // 单文件 > 256KB ⇒ 坏引用必须点名
writeFileSync(join(wt, "session", "s.jsonl"), `CANARY-${sha("x")}\n`); // 会话转写 ⇒ 永不进引用面(采集判据排除 session/)

const w1 = engine2.submit({ text: "w1: worker 私有产物(scope:pm, deliver 双投)", user: "pm", channel: "feishu:pm" });
const prefixW1 = `workers/${w1.ticketId}/session/${w1.assignmentId}`;
const cW1 = engine2.collectWorkProducts(w1.assignmentId, { cwd: wt, prefix: prefixW1, scope: "scope:pm", targets: ["feishu:pm", "email:cto"] });
const takenW1 = cW1.taken.filter((p) => !p.skipped);
const badW1 = cW1.taken.filter((p) => p.skipped);
ok(takenW1.length === 2, `① worktree 改动集全采(io.ts + notes.md;实得 ${JSON.stringify(takenW1.map((p) => p.ref))})`);
ok(badW1.length === 1 && badW1[0].skipped === "over-file-cap", `① 坏引用必须点名(超限文件报坏而非静默丢,实得 ${JSON.stringify(badW1.map((b) => [b.ref, b.skipped]))})`);
ok(!cW1.taken.some((p) => p.ref.endsWith("s.jsonl")) && store2.get(`${prefixW1}/session/s.jsonl`) === null, "① session 转写不进引用面(内容面+关联面都排除 session/)");
ok(takenW1.every((p) => fileHashMatches(store2, p.ref, p.digest)), "① 引用摘要取自字节(回读重算相符 ⇒ 采集走了内容面而非拿名字凑数)");
const cW1b = engine2.collectWorkProducts(w1.assignmentId, { cwd: wt, prefix: prefixW1, scope: "scope:pm", targets: ["feishu:pm", "email:cto"] });
ok(cW1b.inserted === 0 && cW1b.deduped === 4, `① 重放不重铸(同一收口二次采集 ⇒ 主键去重, 实得 inserted=${cW1b.inserted} deduped=${cW1b.deduped})`);

// W2 = 独立 worker(worker 工作区, 无 .git ⇒ 顶层枚举;scope 缺省 = 不公开 ⇒ 默认 deny 才有依据)
const wdB = join(box2, "wdB");
mkdirSync(wdB, { recursive: true });
writeFileSync(join(wdB, "probe.txt"), "B 自己的探针产物");
const w2 = engine2.submit({ text: "w2: 独立 worker, 不得看见 W1 的引用", user: "qa", channel: "feishu:qa" });
const cW2 = engine2.collectWorkProducts(w2.assignmentId, { cwd: wdB, prefix: `workers/${w2.ticketId}/session/${w2.assignmentId}` });
const takenW2 = cW2.taken.filter((p) => !p.skipped);
const rowsW1 = engine2.db.$client.prepare("SELECT * FROM report_artifact WHERE assignment_id = ?").all(w1.assignmentId);
const rowsW2 = engine2.db.$client.prepare("SELECT * FROM report_artifact WHERE assignment_id = ?").all(w2.assignmentId);
ok(takenW2.length === 1 && rowsW2.length === 1, `② 跨执行体采集: W2 采集面只含自己的产物(实得 taken=${takenW2.length} rows=${rowsW2.length})`);
ok(rowsW1.length === 4 && rowsW1.every((l) => !rowsW2.some((k) => k.artifact_ref === l.artifact_ref)), "② 跨执行体互查不到(按派遣查引用面;W1 的 2产物×2 deliver 目标 = 4 行)");
ok(rowsW1.every((l) => l.scope === "scope:pm") && rowsW2.every((l) => l.scope === null), "③ 私有 scope 不被共享池引用继承(缺省不公开 ⇒ 默认 deny 才有依据)");

// 4 形态(worker 形制收口链): 私有+未授权 ⇒ 拒 / 私有+授权 ⇒ 放行 / 撤销 ⇒ 立刻回拒;共享(缺省不公开)× 未授权/授权
const rW1a = readWorkProducts(store2, engine2.db, { ticketId: w1.ticketId, authorize: () => false });
ok(rW1a.rejected.length === 4 && rW1a.rejected.every((i) => i.reason === "scope-denied"), "④ 私有+未授权 ⇒ 4 条引用全拒(scope-denied,不是降级放行)");
const rW1b = readWorkProducts(store2, engine2.db, { ticketId: w1.ticketId, authorize: (l) => l.scope === "scope:pm" });
ok(rW1b.readable.length === 4 && rW1b.issues.length === 0, "④ 授权后同一批引用全可读(同一单入口,权限只是入参)");
const rW1c = readWorkProducts(store2, engine2.db, { ticketId: w1.ticketId, authorize: () => false });
ok(rW1c.rejected.length === 4, "④ 撤销授权 ⇒ 立刻回拒(撤销后仍 200 = 永久授权的反面)");
const rW2a = readWorkProducts(store2, engine2.db, { ticketId: w2.ticketId, authorize: () => false });
ok(rW2a.rejected.length === 1 && rW2a.rejected.every((i) => i.reason === "scope-denied"), "④ 共享池引用未授权 ⇒ 拒(缺省不公开 = 默认 deny)");
const rW2b = readWorkProducts(store2, engine2.db, { ticketId: w2.ticketId, authorize: () => true });
ok(rW2b.readable.length === 1 && rW2b.issues.length === 0, "④ 共享池授权后可读,且跨执行体互查不到(W2 引用面只有它自己)");

// 过期: 内容与关联行同批过期 ⇒ 引用不再回显(删掉的引用不悬挂 ⇒ 不是 404/悬挂而是「引用不存在」形)
const aged2 = sweepAndPurge(store2, engine2.db, { ticketIds: [w1.ticketId, w2.ticketId], beforeTs: "2027-01-01T00:00:00.000Z" });
ok(aged2.purged === 5 && engine2.db.$client.prepare("SELECT COUNT(*) c FROM report_artifact").get().c === 0, `⑤ 过期 ⇒ 关联行同批删(实得 ${aged2.purged})`);
const rW1d = readWorkProducts(store2, engine2.db, { ticketId: w1.ticketId, authorize: () => true });
ok(rW1d.readable.length === 0 && rW1d.issues.length === 0, "⑤ 删后引用面为空(不再回显已死引用)");

engine2.db.$client.close();
rmSync(box2, { recursive: true, force: true });
console.log(`l3-employee-test: 全通(${pass} 断言)`);
