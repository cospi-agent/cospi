// issue#236 投递账验收(只读 UI 面):/panel/audit 三类行(report_artifact/im_notify/effects)→ 面板投递账装配(buildDeliverRows)。
// fixture 直插三类行(不依赖真模型出口)。断言:① 空库→空数组不抛 ② 满库 200 且非空 ③ 跨 user 票 403/404 且体不含票内容 ④ 600 行→只返 500(clamp)。
// 主体口径与 access.ts viewScopeOf 同形:管理档(admin)=全量读;非管理档=只读本人票 ⇒ 200 探针带票主/管理档 principal,403 探针带他人 chat 票面。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { setPrincipal } from "../packages/core/src/index.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import { buildDeliverRows } from "../packages/webview/ui/src/api.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const state = mkdtempSync(join(tmpdir(), "deliver-"));
const engine = new Engine(state);
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

// 三类行直插(不依赖真模型出口)。im_notify 渠道侧懒建(新 Engine 可能没有)⇒ 先建表,与渠道适配器裸 DDL 同形。
engine.db.$client.exec("CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, sent_ts TEXT, claim_ts TEXT, PRIMARY KEY(ticket_id, assignment_id))");
const link = (ticketId, asg, ref, target) =>
  engine.db.$client
    .prepare("INSERT INTO report_artifact(assignment_id, artifact_ref, target, ticket_id, kind, sha256, scope, ts) VALUES (?,?,?,?,?,?,?,?)")
    .run(asg, ref, target, ticketId, "file", "0".repeat(64), null, iso());
const notify = (ticketId, asg, sent) =>
  engine.db.$client.prepare("INSERT INTO im_notify(ticket_id, assignment_id, sent_ts, claim_ts) VALUES (?,?,?,?)").run(ticketId, asg, sent, iso());
const effect = (kind, payload, status, attempts, onceKey) =>
  engine.db.$client
    .prepare("INSERT INTO effects(kind, payload, status, attempts, next_ts, last_error, once_key, priority) VALUES (?,?,?,?,?,?,?,0)")
    .run(kind, JSON.stringify(payload), status, attempts, iso(), null, onceKey);

// t1 = alice 满库票(已投×2 目标/未投/在途重投);t2 = alice 空库票;t3 = bob 票(跨 user 探针,带产物行与回执)
const { ticketId: t1, assignmentId: asg1 } = engine.submit({ text: "投递账探针 A", trigger: "@local/test/alice", consumer: "alice" });
const { ticketId: t2 } = engine.submit({ text: "投递账探针 B", trigger: "@local/test/alice", consumer: "alice" });
const { ticketId: t3, assignmentId: asg3 } = engine.submit({ text: "跨 user 探针 TOP-SECRET-TEXT", trigger: "@local/test/bob", consumer: "bob" });

// t1 投递账:a.md → 两目标(asg1 效果 done ×1,im 回执已发)+ b.md 票级关联(无效果无回执)+ c.md(占位在途,重试 ×2)
link(t1, asg1, "report/a.md", "im:feishu:chat1");
link(t1, asg1, "report/a.md", "im:slack:chan2");
link(t1, "", "notes/b.md", "");
link(t1, "asg-ghost", "notes/c.md", "im:feishu:chat1");
notify(t1, asg1, iso());
notify(t1, "asg-ghost", null);
effect("deliver_report", { ticketId: t1, assignmentId: asg1 }, "done", 1, `deliver:${t1}:${asg1}`);
effect("deliver_report", { ticketId: t1, assignmentId: "asg-ghost" }, "pending", 2, `deliver:${t1}:asg-ghost`);
// t3(他人票)也有产物行与回执:403 若泄漏,响应体会带上这些内容
link(t3, asg3, "secret/x.md", "im:feishu:chat9");
effect("deliver_report", { ticketId: t3, assignmentId: asg3 }, "done", 1, `deliver:${t3}:${asg3}`);

// 1) 空库形状:装配函数空入参不抛;空库票 → 三类行空数组
{
  ok(JSON.stringify(buildDeliverRows({})) === "[]", "空 bundle → 空数组(纯函数不抛)");
  const b = engine.auditBundle(t2);
  ok(b.artifact_links.length === 0 && b.im_notify.length === 0, "空库票:产物关联与 im 回执都空");
  ok(buildDeliverRows(b).length === 0, "空库票:投递账装配 = 空数组(不空屏不抛)");
}

// 2) HTTP 导出面:x-test-principal=<user>:<scope> 注入主体(与 audit-test 同形;admin 档 = 全量读)
const panel = mountPanel(engine);
const srv = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const tp = req.headers["x-test-principal"];
  if (typeof tp === "string" && tp.includes(":")) {
    const [user, scope] = tp.split(":");
    setPrincipal(req, { user, scope });
  }
  if (!panel(req, res, url)) {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
{
  const r0 = await fetch(`${base}/panel/audit?ticket=${t2}`, { headers: { "x-test-principal": "alice:chat" } });
  ok(r0.status === 200, `空库票(票主读)200(got ${r0.status})`);
  const j0 = await r0.json();
  ok(j0.artifact_links.length === 0 && j0.im_notify.length === 0, "json 体:空数组不缺位");
  ok(buildDeliverRows(j0).length === 0, "空库票:面板装配空数组");
  const rA = await fetch(`${base}/panel/audit?ticket=${t2}`, { headers: { "x-test-principal": "root:admin" } });
  ok(rA.status === 200, `空库票(管理档读)200(got ${rA.status})`);
}

// 3) 满库:200 且非空;装配后「已投/未投/重复投递」一眼可辨
{
  const r1 = await fetch(`${base}/panel/audit?ticket=${t1}`, { headers: { "x-test-principal": "alice:chat" } });
  ok(r1.status === 200, `满库(票主读)200(got ${r1.status})`);
  const j1 = await r1.json();
  ok(j1.artifact_links.length === 4 && j1.im_notify.length === 2 && j1.effects.length === 3,
    `满库:三类行非空(4/2/3,launch_worker 也在 effects 里,got ${j1.artifact_links.length}/${j1.im_notify.length}/${j1.effects.length})`);
  const rows = buildDeliverRows(j1);
  ok(rows.length === 4, `投递账:一行一投递记录(4 行,got ${rows.length})`);
  const a = rows.filter((r) => r.artifact === "report/a.md");
  ok(a.length === 2 && a.every((r) => r.state === "delivered" && r.notify === "sent"), "a.md → 两目标 = 已投(多目标投送可辨)");
  const b = rows.find((r) => r.artifact === "notes/b.md");
  ok(b.state === "none" && b.notify === "none", "b.md → 未投(无投递效果且无回执)");
  const c = rows.find((r) => r.artifact === "notes/c.md");
  ok(c.state === "inflight" && c.attempts === 2 && c.notify === "claim", "c.md → 在途 ×2(重复投递/重试可辨)");
  const jl = await (await fetch(`${base}/panel/audit?ticket=${t1}&format=jsonl`, { headers: { "x-test-principal": "alice:chat" } })).text();
  const kinds = new Set(jl.trimEnd().split("\n").map((l) => JSON.parse(l).kind));
  ok(["artifact_link", "im_notify", "effect"].every((k) => kinds.has(k)), `jsonl 同带四类(kind: ${[...kinds].join("/")})`);
}

// 4) 跨 user 形状:chat 降权主体(mallory 读 bob 票)——403/404 且响应体不含工单内容
{
  const h = { "x-test-principal": "mallory:chat" };
  const f1 = await fetch(`${base}/panel/audit?ticket=${t3}`, { headers: h });
  const f1Body = await f1.text();
  ok(f1.status === 403 && !f1Body.includes("TOP-SECRET-TEXT") && !f1Body.includes("secret/x.md"), `跨 user 票 = 403 且体不含票内容(got ${f1.status})`);
  const fAnon = await fetch(`${base}/panel/audit?ticket=${t3}`);
  const fAnonBody = await fAnon.text();
  ok(fAnon.status === 403 && !fAnonBody.includes("TOP-SECRET-TEXT"), `匿名读他人票 = 403(viewScopeOf 收口,got ${fAnon.status})`);
  const f2 = await fetch(`${base}/panel/audit?ticket=tkt-none`, { headers: h });
  const f2Body = await f2.text();
  ok(f2.status === 404 && !f2Body.includes("TOP-SECRET-TEXT"), `查无此票 = 404(got ${f2.status})`);
}

// 5) 份数上限 clamp:600 行 → 只返 500(面板 5 秒轮询 + 429 限流 ⇒ 全表扫读面带份数上限)
{
  const { ticketId: t4 } = engine.submit({ text: "clamp 探针", trigger: "@local/test/alice", consumer: "alice" });
  for (let i = 0; i < 600; i++) {
    link(t4, `asg-f${i}`, `f/${i}.md`, "im:x:y");
    notify(t4, `asg-f${i}`, iso());
    effect("deliver_report", { ticketId: t4, assignmentId: `asg-f${i}` }, "done", 1, `deliver:${t4}:asg-f${i}`);
  }
  const j4 = await (await fetch(`${base}/panel/audit?ticket=${t4}`, { headers: { "x-test-principal": "alice:chat" } })).json();
  ok(j4.artifact_links.length === 500 && j4.im_notify.length === 500 && j4.effects.length === 500,
    `clamp:600 行 → 只返 500(${j4.artifact_links.length}/${j4.im_notify.length}/${j4.effects.length})`);
  ok(buildDeliverRows(j4).length === 500, "投递账装配同样 clamp 在 500");
}

srv.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("deliver: all ok");
