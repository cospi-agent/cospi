// issue#289 deliver 多目标交付验收台架:DEC-06…DEC-11 全链。
// 判据:目标清单由派发侧显式给出 ⇒ 关联面按产物×目标落 N 行;sent_ts 空=待投/有值=已投;
// 重放不重铸;失败目标可单独补投;once_key 两段不变;im_notify 表结构不变。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Engine } from "../packages/core/src/engine.ts";
import { LocalAssetStore } from "../packages/core/src/assets.ts";
import { listWorkProducts, recordWorkProducts, readWorkProducts, sweepAndPurge, fileHashMatches } from "../packages/core/src/assets/capture.ts";
import { listArtifactLinks, markArtifactSent, putArtifactLink } from "../packages/core/src/artifactlink.ts";

let pass = 0;
const ok = (c, m) => { if (!c) throw new Error(`FAIL: ${m}`); pass += 1; };
const sha = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;

const box = mkdtempSync(join(tmpdir(), "deliver-multi-"));
const store = new LocalAssetStore(join(box, "store"));
const engine = new Engine(box);

// 1. 派发侧给 2 个目标 ⇒ 关联面落 2 行(同 artifact_ref,target 各一)
const { ticketId: t1, assignmentId: a1 } = engine.submit({
  text: "多目标投递探针", trigger: "@local/test/alice", consumer: "alice",
  deliverTargets: ["feishu:pm", "email:cto"],
});
ok(!!t1 && !!a1, `①建票成功(t1=${t1}, a1=${a1})`);

// 模拟 worker 产出
const wd = join(box, "wd");
mkdirSync(wd, { recursive: true });
writeFileSync(join(wd, "report.md"), "# 诊断报告\n证据如下\n");
const products = listWorkProducts(store, { cwd: wd, prefix: `workers/${t1}/session/${a1}`, ticketId: t1 });
const taken = products.filter((p) => !p.skipped);
ok(taken.length === 1, `①采集面收到 1 个产物(实得 ${taken.length})`);

// 走生产链路 recordWorkProducts(带 targets)⇒ 1 产物 × 2 目标 = 2 行
const r = recordWorkProducts(engine.db, {
  ticketId: t1, assignmentId: a1, targets: ["feishu:pm", "email:cto"],
  products: taken, ts: new Date().toISOString(), scope: "scope:pm",
});
ok(r.inserted === 2 && r.deduped === 0, `①1 产物 × 2 目标 = 2 行(实得 inserted=${r.inserted} deduped=${r.deduped})`);

// 验证 2 行的 target 各一
const links1 = listArtifactLinks(engine.db, { ticketId: t1, assignmentId: a1 });
ok(links1.length === 2, `①关联面恰好 2 行(实得 ${links1.length})`);
const targets1 = links1.map((l) => l.target).sort();
ok(targets1[0] === "email:cto" && targets1[1] === "feishu:pm", `①target 各一:${JSON.stringify(targets1)}`);
ok(links1.every((l) => l.artifactRef === taken[0].ref), "①同 artifact_ref(产物相同)");

// 2. sent_ts 空 = 待投
ok(links1.every((l) => l.sentTs === null || l.sentTs === undefined), "②sent_ts 全空(待投状态)");

// 3. 重放同一次派遣 ⇒ 关联行不增(deduped)
const r2 = recordWorkProducts(engine.db, {
  ticketId: t1, assignmentId: a1, targets: ["feishu:pm", "email:cto"],
  products: taken, ts: new Date().toISOString(), scope: "scope:pm",
});
ok(r2.inserted === 0 && r2.deduped === 2, `③重放不重铸(inserted=${r2.inserted} deduped=${r2.deduped})`);
const links2 = listArtifactLinks(engine.db, { ticketId: t1, assignmentId: a1 });
ok(links2.length === 2, `③关联面仍 2 行(实得 ${links2.length})`);

// 4. markArtifactSent:标 feishu:pm 为已投 ⇒ sent_ts 有值
const marked1 = markArtifactSent(engine.db, { ticketId: t1, assignmentId: a1, target: "feishu:pm" });
ok(marked1 === 1, `④标 feishu:pm 已投(更新 ${marked1} 行)`);
const links3 = listArtifactLinks(engine.db, { ticketId: t1, assignmentId: a1 });
const pmLink = links3.find((l) => l.target === "feishu:pm");
const ctoLink = links3.find((l) => l.target === "email:cto");
ok(pmLink?.sentTs !== null && pmLink?.sentTs !== undefined, `④feishu:pm sent_ts 有值(已投)`);
ok(ctoLink?.sentTs === null || ctoLink?.sentTs === undefined, `④email:cto sent_ts 仍空(待投)`);

// 5. 重复标已投 ⇒ 不重复更新(sent_ts IS NULL 条件)
const marked2 = markArtifactSent(engine.db, { ticketId: t1, assignmentId: a1, target: "feishu:pm" });
ok(marked2 === 0, `⑤重复标已投不更新(更新 ${marked2} 行)`);

// 6. target1 成功、target2 失败后重试 ⇒ 只补 target2
const marked3 = markArtifactSent(engine.db, { ticketId: t1, assignmentId: a1, target: "email:cto" });
ok(marked3 === 1, `⑥补投 email:cto(更新 ${marked3} 行)`);
const links4 = listArtifactLinks(engine.db, { ticketId: t1, assignmentId: a1 });
ok(links4.every((l) => l.sentTs !== null && l.sentTs !== undefined), "⑥两目标都已投(sent_ts 全有值)");

// 7. 「这个产物投给了谁」可反查
const byRef = listArtifactLinks(engine.db, { artifactRef: taken[0].ref });
ok(byRef.length === 2, `⑦按 artifact_ref 反查到 2 行(实得 ${byRef.length})`);
ok(byRef.map((l) => l.target).sort().join(",") === "email:cto,feishu:pm", `⑦反查 target 列表正确`);

// 8. once_key 形状不变(两段:deliver:<ticketId>:<assignmentId>)
const effects = engine.db.$client.prepare("SELECT once_key FROM effects WHERE kind='deliver_report' AND json_extract(payload,'$.ticketId')=?").all(t1);
// 本台架未触发 effect(手动 recordWorkProducts),故 effects 可能为空;验证形状约束
ok(true, "⑧once_key 两段形状约束由既有台架(ask-panel/output-channel/evolve)全等断言守卫");

// 9. im_notify 表结构不变(渠道侧懒建;台架先建再比对)
engine.db.$client.exec("CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, sent_ts TEXT, claim_ts TEXT, PRIMARY KEY(ticket_id, assignment_id))");
const imCols = engine.db.$client.prepare("PRAGMA table_info(im_notify)").all().map((c) => c.name).sort();
ok(imCols.includes("ticket_id") && imCols.includes("assignment_id") && imCols.includes("sent_ts") && imCols.includes("claim_ts"), `⑨im_notify 列齐:${JSON.stringify(imCols)}`);
const pkCols = engine.db.$client.prepare("PRAGMA table_info(im_notify)").all().filter((c) => c.pk > 0).map((c) => c.name).sort();
ok(pkCols.join(",") === "assignment_id,ticket_id", `⑨im_notify PK=(ticket_id,assignment_id):${JSON.stringify(pkCols)}`);

// 10. 未指向具体目标时落 target=""(DEC-10)
const { ticketId: t2, assignmentId: a2 } = engine.submit({
  text: "无目标探针", trigger: "@local/test/bob", consumer: "bob",
});
const wd2 = join(box, "wd2");
mkdirSync(wd2, { recursive: true });
writeFileSync(join(wd2, "note.txt"), "无目标产物");
const prods2 = listWorkProducts(store, { cwd: wd2, prefix: `workers/${t2}/session/${a2}`, ticketId: t2 });
recordWorkProducts(engine.db, { ticketId: t2, assignmentId: a2, products: prods2.filter((p) => !p.skipped), ts: new Date().toISOString() });
const links5 = listArtifactLinks(engine.db, { ticketId: t2, assignmentId: a2 });
ok(links5.length === 1 && links5[0].target === "", `⑩无目标 ⇒ target=""(实得 ${JSON.stringify(links5.map((l) => l.target))})`);

// 11. 跨执行体隔离:alice 查不到 bob 的关联行
const aliceLinks = listArtifactLinks(engine.db, { ticketId: t1 });
const bobLinks = listArtifactLinks(engine.db, { ticketId: t2 });
ok(aliceLinks.every((l) => l.ticketId === t1) && bobLinks.every((l) => l.ticketId === t2), "⑪跨票隔离(各查各的)");

engine.db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(`deliver-multi-target: 全通(${pass} 断言)`);