// 输出契约的产物引用位守卫(issue#282)。
//
// 产物闭环的内容面(captureWorkProducts → AssetStore)与关联面(report_artifact / artifactlink.ts)早就接了线,
// 断点只在**输出契约**:OutputDoc 没有引用位 ⇒ 产物被采集了、被登记了,但进不了「一条消息 = 一张可寻址文档」,
// 交付物在输出面是隐形的。本守卫钉住补上的那条缝,四条判据:
//   ① refs 缺省(没有产物时不该凭空长出一行)
//   ② 有 refs 时既过 schema 也进降级文本(寻址键与摘要必须留在文本里,否则"可寻址"只在结构化渠道成立)
//   ③ scope 缺省 = 不公开 ⇒ 判定仍只在 auditArtifactLinks 一处做(**不在 output 层另写一份可见性逻辑**)
//   ④ delta 帧不携带 refs 时**沿用快照**,不清空(reducer 若重建 doc 就会把引用抹掉)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { OutputDocSchema, ReportDocSchema, OutputDocToText, applyDelta } from "../packages/core/src/output.ts";
import { LocalAssetStore, putFile } from "../packages/core/src/assets.ts";
import { auditArtifactLinks } from "../packages/core/src/artifactlink.ts";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const box = mkdtempSync(join(tmpdir(), "output-ref-"));
let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) pass++;
  else {
    fail++;
    console.error("FAIL  " + msg);
  }
};

const doc = (refs) => ({ version: 1, format: "report", docId: "d1", sessionKey: "s1", blocks: [{ type: "Text", id: "b1", text: "正文" }], final: true, ...(refs ? { refs } : {}) });

// ---- ① refs 缺省 ----
{
  const d = doc();
  ok(OutputDocSchema.safeParse(d).success, "① 不带 refs 的文档仍过 schema(引用位是可选面,不是必填)");
  ok(!OutputDocToText(d).includes("产物("), "① 无产物时降级文本不该凭空长出一行「产物(...)」");
}

// ---- ② 有 refs:过 schema + 进降级文本 ----
{
  const ref = { artifactRef: "reports/d1/diff.md", target: "im:u1", sha256: sha("diff-v1"), scope: null };
  const d = doc([ref]);
  ok(OutputDocSchema.safeParse(d).success, "② OutputDocSchema 接受 refs");
  ok(ReportDocSchema.safeParse(d).success, "② 内置 format(report)同样接受 refs —— 三个内置 format 不能只改 OutputDoc");
  const text = OutputDocToText(d);
  ok(text.includes("reports/d1/diff.md") && text.includes(sha("diff-v1").slice(0, 12)), `② 降级文本保留了寻址键与摘要前缀(${JSON.stringify(text)})`);
  ok(!OutputDocToText(doc([{ artifactRef: "reports/d1/x.md", target: "", sha256: null, scope: null }])).includes("undefined"), "② 缺 sha256 时降级文本不吐 undefined(显式降级面不许出现脏文本)");
}

// ---- ③ scope 缺省 = 不公开:判定只在 auditArtifactLinks 一处 ----
{
  const store = new LocalAssetStore(join(box, "store"));
  writeFileSync(join(box, "diff.md"), "diff-v1");
  putFile(store, "reports/d1/diff.md", join(box, "diff.md"));
  writeFileSync(join(box, "note.md"), "note-v1");
  putFile(store, "reports/d1/note.md", join(box, "note.md"));

  const links = [
    { ticketId: "t1", assignmentId: "asg1", artifactRef: "reports/d1/diff.md", target: "im:u1", sha256: sha("diff-v1"), scope: null, ts: new Date().toISOString() },
    { ticketId: "t1", assignmentId: "asg1", artifactRef: "reports/d1/note.md", target: "im:u1", sha256: sha("note-v1"), scope: "scope:team", ts: new Date().toISOString() },
  ];
  // 权限面由调用方注入(artifactlink.ts 不猜 grants 形制):只放行带显式 scope 的那条。
  const audit = auditArtifactLinks(store, links, { authorize: (l) => !!l.scope });
  ok(audit.rejected.length === 1 && audit.rejected[0].artifactRef === "reports/d1/diff.md" && audit.rejected[0].reason === "scope-denied", `③ scope 缺省的那条被单判定拒掉(缺省=不公开,不是缺省=公开):${JSON.stringify(audit.rejected)}`);
  ok(audit.readable.length === 1 && audit.readable[0].artifactRef === "reports/d1/note.md", "③ 带显式 scope 且摘要相符的那条可读(单判定没有把公开面也一起关死)");
  ok(OutputDocToText(doc([{ artifactRef: "reports/d1/diff.md", target: "im:u1", sha256: sha("diff-v1"), scope: null }])).includes("[不公开]"), "③ 降级文本给不公开引用打标记 ⇒ 读者不会把它当成已公开");
}

// ---- ④ delta 帧不清空 refs ----
{
  const ref = { artifactRef: "reports/d1/diff.md", target: "im:u1", sha256: sha("diff-v1"), scope: null };
  const base = doc([ref]);
  for (const delta of [
    { op: "appendText", blockId: "b1", text: "…续写" },
    { op: "upsertBlock", block: { type: "KeyValue", id: "b2", items: [{ key: "k", value: "v" }] } },
    { op: "removeBlock", blockId: "b1" },
  ]) {
    const warns = [];
    const next = applyDelta(base, delta, (m) => warns.push(m));
    ok(JSON.stringify(next.refs) === JSON.stringify(base.refs), `④ ${delta.op} 之后 refs 必须沿用快照,不得清空(${JSON.stringify(next.refs)})`);
    ok(warns.length === 0, `④ ${delta.op} 不该触发告警:${warns.join(" / ")}`);
  }
}

rmSync(box, { recursive: true, force: true });
console.log(fail === 0 ? `output-artifact-ref-test: OK(${pass} passed)` : `output-artifact-ref-test: ${fail} FAIL(${pass} passed)`);
if (fail) process.exit(1);
