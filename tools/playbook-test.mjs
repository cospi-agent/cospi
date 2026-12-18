// issue#77 实测剧本(L2 真链:真实 Engine + cospi.db + 审计路由;定位验真的证据源)。
// 三类任务(普通/破坏性/自进化)× 四件事(有单据/有账/有闸/可回放)逐条实证,产出 jq/grep 可复核的实测记录。
// 有单据 = 票 + stage 流水 + auditBundle(jsonl)全记录;有账 = usage_ledger 两本账;
// 有闸 = 破坏性四档(dry-run plan → 人批 → plan_hash 绑定)+ Effects once_key 不重发 + 硬预算 429;
// 可回放 = 一票整条执行史 jq/grep 可复核。
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/local.ts";
import { issueToken, readPrincipals } from "../packages/cli/src/tokens.ts";
import { makeAuthGate } from "../packages/modelgw/src/auth.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import { createGwFetch } from "../packages/modelgw/src/app.ts";

const T = mkdtempSync(join(tmpdir(), "cospi-playbook-"));
const EVIDENCE = [];
let fails = 0;
const ok = (c, m) => {
  EVIDENCE.push(`${c ? "✓" : "✗"} ${m}`);
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const engine = openEngine(T);
const admin = issueToken(T, { user: "boss", scope: "admin" });
const u1 = issueToken(T, { user: "u1", scope: "chat", hard_cny: 5 });

// ---------- 普通票:有单据 / 有账 / 可回放 ----------
const t1 = engine.submit({ text: "普通任务:整理周报", user: "u1", caps: ["run"], execHint: "external" });
const lease1 = engine.execClaim("w1", t1.ticketId, ["run"]);
ok(!!lease1 && lease1.ok !== false, `普通票派遣(assignment=${t1.assignmentId.slice(0, 10)})`);
engine.execReport(lease1.leaseId, true, { result: "周报已整理", usage: { tokens_in: 120, tokens_out: 30, cost: 0.02 } });
{
  const t = engine.getTicket(t1.ticketId);
  ok(t?.stage === "ready", `普通票交付(stage=${t?.stage}=报告就绪;外部收口 closeTicket 只收 open/queued,内部执行中不许外部改写)`);
  const panel = mountPanel(engine);
  const req = new Request(`http://gw.local/panel/audit?ticket=${t1.ticketId}&format=jsonl`, { headers: { authorization: `Bearer ${admin.token}` } });
  await makeAuthGate(undefined, () => readPrincipals(T), undefined).check(req, new URL(req.url));
  const out = { body: "" };
  panel(req, { writeHead: () => {}, end: (b) => (out.body = String(b ?? "")) }, new URL(req.url));
  const lines = out.body.trim().split("\n").map((l) => JSON.parse(l));
  const kinds = new Set(lines.map((l) => l.kind));
  ok(kinds.has("ticket") && kinds.has("assignment") && kinds.has("stage") && kinds.has("ledger"), `有单据:审计包一行一记录(${[...kinds].join("/")})`);
  ok(lines.filter((l) => l.kind === "stage").length >= 3, `可回放:stage 流水 ${lines.filter((l) => l.kind === "stage").length} 段留痕(open→queued→working→ready)`);
  const ledger = engine.db.$client.prepare("SELECT * FROM usage_ledger WHERE ticket = ?").all(t1.ticketId);
  ok(ledger.length >= 1 && ledger[0].cost === 0.02, `有账:usage_ledger 落账 ${ledger.length} 行(cost=${ledger[0]?.cost},两本账分列 settled/reported_external)`);
  writeFileSync(join(T, "audit-t1.jsonl"), out.body);
  const replay = spawnSync("grep", ["-c", '"kind":"stage"', join(T, "audit-t1.jsonl")], { encoding: "utf8" });
  ok(Number(replay.stdout.trim()) >= 3, `可回放:jq/grep 直接复核(grep -c '"kind":"stage"' = ${replay.stdout.trim()})`);
}

// ---------- 破坏性票:有闸(dry-run → 人批 → plan_hash 绑定)+ once_key + 硬预算 ----------
const t2 = engine.submit({ text: "破坏性任务:清理缓存目录", user: "u1", destructive: "irreversible", caps: ["run"], execHint: "external" });
{
  const t = engine.getTicket(t2.ticketId);
  ok(t?.dryrun === "plan", "有闸:irreversible 即入 dry-run plan 档(不可逆票先计划)");
  const lease2 = engine.execClaim("w1", t2.ticketId, ["run"]);
  engine.execReport(lease2.leaseId, true, { result: "计划:rm -rf cache/(只删缓存)", usage: { tokens_in: 10, tokens_out: 4 } });
  const after = engine.getTicket(t2.ticketId);
  ok(after?.dryrun === "awaiting" && after?.stage === "waiting_human", `有闸:计划交付后等人批(dryrun=${after?.dryrun},stage=${after?.stage})`);
  const approved = engine.replyHuman(t2.ticketId, "批准执行");
  ok(approved.ok !== false, "有闸:人批「批准执行」=建执行派遣重跑(M18 不可逆档)");
  const done2 = engine.getTicket(t2.ticketId);
  ok(done2?.dryrun === "approved" && typeof done2?.plan_hash === "string" && done2.plan_hash.length > 0, `有闸:批准绑定 plan_hash(=${String(done2?.plan_hash).slice(0, 12)}…;清单变了旧批准失效)`);
}
{
  const a = engine.addEffect("notify", { to: "u1" }, "once-key-1");
  const b = engine.addEffect("notify", { to: "u1" }, "once-key-1");
  ok(a.deduped === false && b.deduped === true, "有闸:Effects once_key 不重发(同 once 去重)");
}
{
  // 硬预算 429:chat 面的场景帽硬闸(issue#124 起预算按场景执法,走 modelgw fetch 面)
  const gwCfg = { default_alias: "m", aliases: { m: { base: "", key: "", model: "m", class: "m", transport: "local" } } };
  const fetch1 = createGwFetch({ config: gwCfg, reload: () => gwCfg, recordLedger: () => {}, sceneBudgetOf: () => ({ hard_cny: 0 }), sceneDayCost: () => 100, auth: makeAuthGate(undefined, () => readPrincipals(T), undefined) });
  const r = await fetch1(new Request("http://gw.local/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${u1.token}`, "content-type": "application/json", "x-mastrap-attribution": JSON.stringify({ user: "u1", purpose: "test", scene: "u1" }) }, body: JSON.stringify({ model: "m", messages: [{ role: "user", text: "hi" }] }) }));
  ok(r?.status === 429, `有闸:场景硬预算 429(超场景 hard_cny 即拒,不静默放行;status=${r?.status})`);
}

// ---------- 自进化票:四道硬闸 + 版本层回填(托管仓真链) ----------
{
  const { RepoFs } = await import("../packages/repofs/src/index.ts");
  const { proposeEvolution } = await import("../packages/core/src/evolve.ts");
  const { PathGuard, archiveToManifest } = await import("../packages/core/src/paths.ts");
  const { contentDigest, MemVersionStore } = await import("../packages/core/src/stores.ts");
  const origin = join(T, "origin");
  mkdirSync(origin, { recursive: true });
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "p@p"], ["config", "user.name", "p"]]) spawnSync("git", ["-C", origin, ...c]);
  writeFileSync(join(origin, "app.txt"), "line-a\n");
  spawnSync("git", ["-C", origin, "add", "-A"]);
  spawnSync("git", ["-C", origin, "commit", "-q", "-m", "seed"]);
  const rfs = new RepoFs(new PathGuard({ home: T }));
  rfs.add("demo", origin); // 托管仓注册表 + runtime/repos/demo 克隆
  const vs = new MemVersionStore();
  const base = archiveToManifest(vs, { files: [{ path: "app.txt", size: 7, sha256: contentDigest("line-a\n"), data: Buffer.from("line-a\n") }] }, { author: "system", reason: "基线" });
  const t3 = engine.submit({ text: "自进化任务:补一行", user: "u1", destructive: "selfdev", caps: ["run"], execHint: "external", repo: "demo" });
  const r = proposeEvolution(engine, {
    ticket: t3.ticketId,
    title: "补一行",
    patch: "--- a/app.txt\n+++ b/app.txt\n@@ -1 +1,2 @@\n line-a\n+line-b\n",
    summary: "+1 行",
    risk: "低",
    rollback: "git checkout",
    versions: vs,
    baseline: base,
  });
  ok(r.ok === true, `自进化:四道硬闸放行(PathGuard/自写门/敏感面/旧补丁${r.ok ? "" : `:${r.reason}`})`);
  ok(r.ok && !!r.assets && vs.getManifest(r.assets)?.parent === base, "自进化:产出进版本层(父=基线,内容可回看)");
  const mr = engine.db.$client.prepare("SELECT payload FROM effects WHERE kind='create_mr'").all().pop();
  ok(!!mr && JSON.parse(mr.payload).assets === r.assets, "自进化:MR 消费面带 assets digest(评审合入可 fetch→verify→materialize)");
}

rmSync(T, { recursive: true, force: true });
console.log("\n===== issue#77 实测记录 =====");
for (const line of EVIDENCE) console.log(line);
if (fails) {
  console.error(`playbook-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("playbook-test: 三类任务 × 四件事全链实证 ✓");
