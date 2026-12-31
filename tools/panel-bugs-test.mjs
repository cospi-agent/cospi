// issue#91–#95 面板 bug 回归(自含、确定性、ok() 计分;真链:adminRouter 命令面 + mountPanel 驱动;不跑全仓套,不动 ci.yml)。
// ① #91 审批面:卡壳面分类对(applied/rejected 不是卡壳,approved/applying/failed 才是)+ 拒绝后条目状态刷新
//    (重复批准幂等 200、反向拒绝 409 冲突、拒绝后随重拉出列)。
// ② #92 票详情:切票重拉新票报告(ready 有报告票);切票即清旧值不残留上一票;A/B 逆序返回丢弃迟到响应;
//    抽屉打开中刷新随票重拉(执行中→就绪 同步出报告)。
// ③ #93 统计:总量/进行中/今日完成/失败按全表口径,不随列表 LIMIT 100 缩水;跨用户不计入本人统计。
// ④ #94 报告:无证据结论已降级 → 渲染为待验证(不再 confirmed);原文单列;普通票维持原文;解析失败=未结构化。
// ⑤ #95 预算趋势:本地日界分日,7 天=7 格,今日=本地日累计(=dayCost);本地 00:30 归本地当日,不落前一 UTC 日。
// 运行:node tools/panel-bugs-test.mjs
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine, setPrincipal, schema, eq, WorkspaceStore, PathGuard, ensureRuntime } from "../packages/core/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import { createDetailLoader } from "../packages/webview/ui/src/api.ts";

// #95 的日界断言依赖 Asia/Shanghai(UTC+8 无夏令时):本地 00:30 = 前一 UTC 日 16:30。
process.env.TZ = "Asia/Shanghai";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const ADMIN = { user: "root", scope: "admin" };
// daemon.secret 受信面(legacy 共享票):curate 以他人 person 提审的真实通道(cospi curate → daemonWrite)。
const LEGACY = { user: "root", scope: "admin", legacy: true };
const ALICE = { user: "alice", scope: "chat" };
const BOB = { user: "bob", scope: "chat" };

// ---------- 远端调用骨架(mock req/res;POST 带体;principal 经 setPrincipal 注入) ----------
function mockReq(method = "GET", body) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  req.destroy = () => {};
  queueMicrotask(() => {
    if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}
function mockRes() {
  const chunks = [];
  const res = {
    chunks,
    statusCode: 0,
    headers: {},
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers ?? {};
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.resolve();
    },
  };
  res.done = new Promise((r) => (res.resolve = r));
  return res;
}
async function panelCall(panel, path, principal) {
  const req = mockReq();
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  panel(req, res, new URL(path, "http://panel.local"));
  await res.done;
  const raw = Buffer.concat(res.chunks);
  return { status: res.statusCode, text: raw.toString("utf8"), json: () => JSON.parse(raw.toString("utf8")) };
}
async function adminCall(engine, method, path, body, principal, workspace) {
  const req = mockReq(method, body);
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  await adminRouter(engine, undefined, req, res, new URL(path, "http://admin.local"), workspace, undefined);
  await res.done;
  const raw = Buffer.concat(res.chunks);
  return { status: res.statusCode, text: raw.toString("utf8"), json: () => JSON.parse(raw.toString("utf8")) };
}

const sandboxes = [];
function sandbox(tag) {
  const root = mkdtempSync(join(tmpdir(), `cospi-bug-${tag}-`));
  sandboxes.push(root);
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}
function closeEngine(engine) {
  engine.db.$client.close();
}

// ---------- ① #91 审批面 ----------
console.log("① #91 审批面:卡壳面分类对 + 拒绝后条目状态刷新(幂等/冲突语义)");
{
  const { stateDir } = sandbox("91");
  const engine = openEngine(stateDir);
  const guard = new PathGuard({ home: stateDir });
  ensureRuntime(guard);
  const store = new WorkspaceStore(engine.db, { guard });
  const workspace = () => ({ store, close: () => {} });
  const panel = mountPanel(engine, {
    // 与 daemon 装配同形(cli 的 approvals provider:pending()/stuck() 直映射)
    approvals: () => ({
      pending: store.pending().map((r) => ({ id: r.id, kind: r.kind, person_id: r.person_id, path: r.path, status: r.status, created_ts: r.created_ts })),
      stuck: store.stuck().map((r) => ({ id: r.id, kind: r.kind, person_id: r.person_id, path: r.path, status: r.status, created_ts: r.created_ts })),
    }),
  });
  const stateOf = async () => (await panelCall(panel, "/panel/state", ADMIN)).json().approvals;
  const curate = async (path) => (await adminCall(engine, "POST", "/v1/admin/workspace/curate", { person: "alice", kind: "memory", path, content: `content-for-${path}` }, LEGACY, workspace)).json().id;
  const review = (id, decision) => adminCall(engine, "POST", "/v1/admin/workspace/review", { id, decision, by: "admin" }, ADMIN, workspace);

  const p1 = await curate("/memory/bug91/applied-case");
  let s = await stateOf();
  ok(s.pending.some((r) => r.id === p1) && !s.stuck.some((r) => r.id === p1), "待审条目在待审面、不在卡壳面");

  ok((await review(p1, "approve")).status === 200, "批准 200");
  s = await stateOf();
  ok(!s.pending.some((r) => r.id === p1) && !s.stuck.some((r) => r.id === p1), "已落地(applied)条目不出现在卡壳面(分类对)");

  ok((await review(p1, "approve")).status === 200, "重复批准幂等 200");
  ok((await review(p1, "reject")).status === 409, "反向拒绝=409 冲突(决定已生效,不返回成功)");

  // 卡壳面=可重试态矩阵:approved/applying/failed 列;applied/rejected 不列
  const p2 = await curate("/memory/bug91/failed-case");
  const p3 = await curate("/memory/bug91/approved-case");
  const p4 = await curate("/memory/bug91/rejected-case");
  engine.db.update(schema.workspacePending).set({ status: "failed" }).where(eq(schema.workspacePending.id, p2)).run();
  engine.db.update(schema.workspacePending).set({ status: "approved" }).where(eq(schema.workspacePending.id, p3)).run();
  ok((await review(p4, "reject")).status === 200, "待审拒绝 200");
  s = await stateOf();
  const stuckIds = s.stuck.map((r) => r.id);
  ok(stuckIds.includes(p2) && stuckIds.includes(p3), "卡壳面只列可重试态(failed/approved)");
  ok(!stuckIds.includes(p4) && !stuckIds.includes(p1), "已拒/已落地不列卡壳面");

  // 拒绝后条目状态刷新:动作落 rejected,重拉面板即按真实状态出列
  ok(!s.pending.some((r) => r.id === p4), "拒绝后重拉:条目离开待办面(状态已刷新)");
  const row = engine.db.select().from(schema.workspacePending).where(eq(schema.workspacePending.id, p4)).get();
  ok(row.status === "rejected", "拒绝后条目状态=已拒(不是旧状态残留)");
  closeEngine(engine);
}

// ---------- ② #92 票详情 ----------
console.log("② #92 票详情:切票重拉新票报告 + stale 防护(清旧值/迟到响应作废/刷新随票重拉)");
{
  const { stateDir } = sandbox("92");
  const engine = openEngine(stateDir);
  const panel = mountPanel(engine);
  const load = (ticket) => panelCall(panel, `/panel/state?ticket=${encodeURIComponent(ticket)}`, ADMIN).then((r) => r.json());
  const makeLoader = (deferTickets = []) => {
    const gates = new Map(deferTickets.map((t) => [t, Promise.withResolvers()]));
    const emitted = [];
    const inflight = [];
    const loader = createDetailLoader(
      (ticket) => {
        const gate = gates.get(ticket);
        const p = gate ? gate.promise.then(() => load(ticket)) : load(ticket);
        inflight.push(p);
        return p;
      },
      (s) => emitted.push(s),
    );
    return { loader, emitted, inflight, gates };
  };

  const mkReady = (text, report) => {
    const { ticketId } = engine.submit({ text, trigger: "@local/test/alice", consumer: "alice" });
    engine.setStage(ticketId, "working"); // issue#104:转移表执法,夹具走合法路径(queued→working→ready)
    engine.setStage(ticketId, "ready");
    engine.db.update(schema.ticket).set({ report }).where(eq(schema.ticket.id, ticketId)).run();
    return ticketId;
  };
  const tA = mkReady("票A", "REPORT-A-NEW");
  const tB = mkReady("票B", "REPORT-B-NEW");

  // 打开 A → 切 B:切票即清旧值、按票重拉
  {
    const { loader, emitted, inflight } = makeLoader();
    loader.select(tA);
    ok(emitted.at(-1) === null, "打开详情先出加载态");
    await inflight.at(-1);
    ok(emitted.at(-1)?.detail?.ticket?.id === tA && emitted.at(-1).detail.ticket.report === "REPORT-A-NEW", "A 详情拉到 ready 报告");
    loader.select(tB);
    ok(emitted.at(-1) === null, "切票即清旧值,不残留上一张票内容");
    await inflight.at(-1);
    const last = emitted.at(-1);
    ok(last?.detail?.ticket?.id === tB && last.detail.ticket.report === "REPORT-B-NEW", "切票重拉新票报告");
  }

  // A/B 逆序返回:迟到的 A 不得覆盖 B
  {
    const { loader, emitted, inflight, gates } = makeLoader([tA]);
    loader.select(tA); // 慢
    loader.select(tB); // 快
    await inflight[1];
    ok(emitted.at(-1)?.detail?.ticket?.id === tB, "快票 B 先到即上板");
    gates.get(tA).resolve();
    await inflight[0];
    ok(emitted.at(-1)?.detail?.ticket?.id === tB, "A/B 逆序返回:迟到的 A 响应作废,不覆盖 B");
  }

  // 抽屉打开中 执行中→就绪:整板刷新带当前票重拉,详情同步出新报告
  {
    const { ticketId: tC } = engine.submit({ text: "票C", trigger: "@local/test/alice", consumer: "alice" });
    engine.setStage(tC, "working");
    const { loader, emitted, inflight } = makeLoader();
    loader.select(tC);
    await inflight.at(-1);
    ok(emitted.at(-1)?.detail?.ticket?.report == null, "打开时详情无报告(执行中)");
    engine.setStage(tC, "ready");
    engine.db.update(schema.ticket).set({ report: "REPORT-C-NEW" }).where(eq(schema.ticket.id, tC)).run();
    loader.refreshed(await load(tC)); // 刷新快照(带当前选中票 detail)
    ok(emitted.at(-1)?.detail?.ticket?.report === "REPORT-C-NEW", "打开中刷新随票重拉,详情同步出新报告");
  }
  closeEngine(engine);
}

// ---------- ③ #93 统计 ----------
console.log("③ #93 统计:总量计数不随列表 LIMIT 100 缩水(全表口径 + 跨用户不计入本人)");
{
  const { stateDir } = sandbox("93");
  const engine = openEngine(stateDir);
  const panel = mountPanel(engine);
  const mk = (text, user, stage) => {
    const { ticketId } = engine.submit({ text, trigger: `@local/test/${user}`, consumer: user });
    if (stage !== "queued") engine.setStage(ticketId, "working"); // issue#104:转移表执法,夹具走合法路径
    engine.setStage(ticketId, stage);
    return ticketId;
  };
  const q1 = mk("最老的 external 排队", "alice", "queued"); // 被挤出列表的 queued
  const f1 = mk("被挤出列表的失败", "alice", "failed"); // 被挤出列表的 failed
  for (let i = 0; i < 100; i++) mk(`人肉完成 ${i}`, "alice", "ready");
  mk("bob 的完成", "bob", "ready");

  const admin = (await panelCall(panel, "/panel/state", ADMIN)).json();
  ok(admin.stats.tickets === 103, `总票数=全表 103(实有 ${admin.stats.tickets},不随 100 行列表缩水)`);
  ok(admin.stats.active === 1, "进行中=1(被挤出列表的旧 queued 仍计)");
  ok(admin.stats.done_today === 101, `今日完成=101(全表口径,实有 ${admin.stats.done_today})`);
  ok(admin.stats.failed === 1 && admin.stats.failed_total === 1, "失败=1(被挤出列表的 failed 仍计)");
  ok(admin.tickets.length === 100, "列表保留 100 行上限(截断面只影响列表)");
  ok(admin.tickets.every((t) => t.id !== q1 && t.id !== f1), "被挤出列表的票不在卡片列表(但计数仍在)");

  const mine = (await panelCall(panel, "/panel/state", ALICE)).json();
  ok(mine.stats.tickets === 102 && mine.stats.active === 1 && mine.stats.done_today === 100, `本人视角=本人全表(102/1/100,实有 ${mine.stats.tickets}/${mine.stats.active}/${mine.stats.done_today})`);
  const bob = (await panelCall(panel, "/panel/state", BOB)).json();
  ok(bob.stats.tickets === 1 && bob.stats.done_today === 1, "跨用户不计入本人统计");
  closeEngine(engine);
}

// ---------- ④ #94 报告 ----------
console.log("④ #94 报告:降级 verdict 渲染为待验证(不显示 confirmed),原文单列;普通票/未结构化维持");
{
  const { stateDir } = sandbox("94");
  const engine = openEngine(stateDir);
  const panel = mountPanel(engine);

  const VERDICT_RAW = JSON.stringify({
    symptoms: [{ symptom: "s1" }],
    findings: [
      { claim: "有证据的结论", status: "confirmed", evidence: [{ type: "log", ref: "x.log" }] },
      { claim: "Missing evidence", status: "confirmed", evidence: [] },
    ],
    pending_hypotheses: [],
  });
  const { ticketId: tri, assignmentId: triA } = engine.submit({ text: "排障票", trigger: "@local/test/alice", consumer: "alice", kind: "triage" });
  engine.finishAssignment(triA, true, { result: VERDICT_RAW });
  const rj = JSON.parse(engine.getTicket(tri).report_json ?? "{}");
  ok((rj.findings?.length ?? 0) === 1 && (rj.pending_hypotheses?.length ?? 0) === 1, "夹具过宿主证据降级(1 结论 + 1 待验证)");

  const st = (await panelCall(panel, `/panel/state?ticket=${tri}`, ADMIN)).json();
  const rv = st.detail.report_view;
  ok(rv.mode === "verified", "排障票报告走校验后结构化");
  ok(rv.findings.length === 1 && rv.findings[0].claim === "有证据的结论" && rv.findings[0].evidence.length === 1, "只有有证据结论进 findings");
  ok(!rv.findings.some((f) => f.claim === "Missing evidence"), "缺证据结论不再渲染为 confirmed(已降级)");
  ok(rv.pending.some((p) => p.claim === "Missing evidence" && p.missing), "缺证据结论渲染为待验证(降级 verdict)");
  ok(rv.raw === VERDICT_RAW, "原文单列保留(供独立复核)");
  const preview = st.tickets.find((t) => t.id === tri)?.report_preview ?? "";
  ok(preview.includes("待验证") && preview.includes("Missing evidence") && !preview.includes("confirmed"), "票卡预览同口径:降级项=待验证,不回显 confirmed");

  const { ticketId: plain, assignmentId: plainA } = engine.submit({ text: "普通票", trigger: "@local/test/alice", consumer: "alice" });
  engine.finishAssignment(plainA, true, { result: "普通文本报告" });
  const rvPlain = (await panelCall(panel, `/panel/state?ticket=${plain}`, ADMIN)).json().detail.report_view;
  ok(rvPlain.mode === "plain" && rvPlain.raw === "普通文本报告", "普通票维持原文");

  const { ticketId: bad, assignmentId: badA } = engine.submit({ text: "排障票-非结构化", trigger: "@local/test/alice", consumer: "alice", kind: "triage" });
  engine.finishAssignment(badA, true, { result: "not json at all" });
  const rvBad = (await panelCall(panel, `/panel/state?ticket=${bad}`, ADMIN)).json().detail.report_view;
  ok(rvBad.mode === "unstructured" && rvBad.raw === "not json at all", "排障票解析失败=未结构化 + 原文");
  closeEngine(engine);
}

// ---------- ⑤ #95 预算趋势 ----------
console.log("⑤ #95 预算趋势:本地日界分日,7 天=7 格,今日=本地日累计(=dayCost)");
{
  const { stateDir } = sandbox("95");
  const engine = openEngine(stateDir);
  const panel = mountPanel(engine);
  const localDate = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const d0 = new Date();
  const todayMs = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()).getTime();
  // 连续 7 个本地自然日,每天 00:30 记 0.25、09:30 记 1 元(均 settled;ts 为网关 UTC ISO 形)
  for (let i = 0; i < 7; i++) {
    const day = todayMs - i * 86_400_000;
    for (const [offset, cost, tag] of [[30 * 60_000, 0.25, "dawn"], [9.5 * 3_600_000, 1, "morning"]]) {
      engine.recordLedger({
        gw_request_id: `bug95-${i}-${tag}`,
        ts: new Date(day + offset).toISOString(),
        trigger: "@local/gw/alice",
        identity: "alice",
        consumer: null,
        purpose: "worker",
        ticket: null,
        assignment: null,
        provider: "p",
        model_id: "m",
        model_class: "s",
        tokens_in: 1,
        tokens_out: 1,
        cache_read: 0,
        reasoning: 0,
        transport: "local",
        status: "ok",
        latency_ms: 1,
        http_status: 200,
        cost,
        basis: "settled",
      });
    }
  }
  const st = (await panelCall(panel, "/panel/state", ADMIN)).json();
  const trend = st.budgetTrend.filter((r) => r.user === "alice");
  ok(trend.length === 7, `7 天趋势日期数=7(实有 ${trend.length},不再 8 格)`);
  ok(trend.every((r) => Math.abs(r.cost - 1.25) < 1e-9 && r.calls === 2), "每天 2 笔、1.25 元(本地 00:30 归当日)");
  ok(new Set(trend.map((r) => r.day)).size === 7 && trend.some((r) => r.day === localDate(todayMs)), "7 个日期互异且含本地今日");

  // issue 复现点:本地 00:30(= 前一 UTC 日 16:30)必须归本地当日
  const dawnMs = todayMs - 3 * 86400_000 + 30 * 60_000;
  const dawn = new Date(dawnMs);
  ok(dawn.toISOString().slice(0, 10) !== localDate(dawnMs), "夹具成立:本地 00:30 的 UTC 日≠本地日");
  ok(trend.some((r) => r.day === localDate(dawnMs) && r.calls === 2), "本地 00:30 的账归本地当日(不落前一 UTC 日)");

  const todayCell = trend.find((r) => r.day === localDate(todayMs));
  ok(!!todayCell && Math.abs(todayCell.cost - 1.25) < 1e-9 && Math.abs(todayCell.cost - engine.dayCost("alice")) < 1e-9, "今日趋势=本地日累计(=dayCost 1.25)");
  closeEngine(engine);
}

for (const root of sandboxes) rmSync(root, { recursive: true, force: true });

if (failures) {
  console.error(`panel-bugs-test: ${failures} 项失败`);
  process.exit(1);
}
console.log("panel-bugs-test: 全部通过");
