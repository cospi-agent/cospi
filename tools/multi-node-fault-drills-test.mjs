#!/usr/bin/env node
// issue#299 多节点故障演练自动化台架（杀进程 / 断网 / 主节点切换）：
// 把「机制存在」变成「机制被演练过」，每个演练输出可读事故报告（发生了什么 / 留了哪些痕 / 怎么收口）。
//
// 三场演练与口径边界：
//   演练 1（杀进程）：
//     1A) HTTP 拉取面：真 daemon + 真外部执行体子进程 claim 后遭 SIGKILL → watchdog 回收租约、票回 queued 不丢；
//         过期租约打 POST /v1/exec/heartbeat 明确返 **HTTP 410**（gone=true，通知执行体弃做）；
//         迟到 POST /v1/exec/report 返 HTTP 409 + 落 exec.late_report；新执行体重启接管后恰好完成一次（不重复执行）。
//     1B) 会话层防双写：本地 Engine + SqliteSessionStore — 重启瞬间 sessionHot（60s mtime 冷却）阻止误重派；
//         冷却后 recoverLocalAssignments 幂等重派；新代次 open 后旧代次写入由 **SqliteSessionStore.assertGeneration 抛错**
//         （执行代次过期）拦截，绝不与 HTTP 拉取面 410 混写。
//   演练 2（网络中断）：
//     双节点 SyncStore + 真实本地 HTTP 同步服务端 — 写入后断流（ACK 丢失）+ 服务端完全不可达（ECONNREFUSED）→
//     断网期间已收未部署（received ≠ deployed）与部分 markDeployed 分账保持一致；网络恢复后带重叠游标重放严格幂等
//     （duplicates=首批条数、零双写、不覆盖本地状态机、不串改 sync_deploy 分账），并收敛至 deployed=received。
//   演练 3（主节点切换）：
//     node-a(primary) 故障降级为 satellite、node-b(satellite) 升主为 primary → only_on:"primary" 门无脑裂切换；
//     切换过渡期旧路由回弹由 origin_node 自源回声校验立即丢弃（0 票），跨节点转发保持 origin_node 不改写、
//     hop_count 逐跳递增，超 COSPI_MAX_HOPS（缺省 3）在引擎建单口 fail-closed 拒建单 + 落 ticket.hop_limit_exceeded。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, SqliteSessionStore, SyncStore, eq, schema } from "../packages/core/src/index.ts";
import { PluginHost } from "../packages/plugin/src/index.ts";

const ROOT = join(import.meta.dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const ok = (cond, name) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
  if (!cond) fails++;
};

async function freePort() {
  const srv = createNetServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

/** 格式化单场演练的可读事故报告（统一三段：发生了什么 / 留了哪些痕 / 怎么收口）。 */
function formatIncidentReport(report) {
  return [
    `## 事故演练报告 [${report.id}] ${report.title}`,
    `### 1. 发生了什么`,
    ...report.whatHappened.map((line) => `- ${line}`),
    `### 2. 留了哪些痕`,
    ...report.traces.map((line) => `- ${line}`),
    `### 3. 怎么收口`,
    ...report.closure.map((line) => `- ${line}`),
  ].join("\n");
}

function assertIncidentReport(report, requiredTokens) {
  const text = formatIncidentReport(report);
  const hasSections =
    text.includes("### 1. 发生了什么") &&
    text.includes("### 2. 留了哪些痕") &&
    text.includes("### 3. 怎么收口") &&
    report.whatHappened.length > 0 &&
    report.traces.length > 0 &&
    report.closure.length > 0;
  ok(hasSections, `[${report.id}] 事故报告三段齐全（发生了什么 / 留了哪些痕 / 怎么收口）`);
  for (const token of requiredTokens) {
    ok(text.includes(token), `[${report.id}] 事故报告含关键取证要素: ${token}`);
  }
  console.log("\n" + text + "\n");
  return text;
}

const workRoot = mkdtempSync(join(tmpdir(), "cospi-fault-drills-"));
const cleanupCallbacks = [];
const reports = [];

async function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  for (let i = 0; i < 40 && child.exitCode === null && child.signalCode === null; i++) await sleep(100);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
}

try {
  // ============================================================================
  // 演练 1：执行体进程被 SIGKILL
  //   1A) HTTP 拉取面：真子进程被 kill -9 → 租约过期回收 + HTTP 410 + 迟到 409 + 重启零丢单不重复执行
  //   1B) 会话层防双写：sessionHot 60s 冷却 + SqliteSessionStore.assertGeneration 抛错（严禁与 410 混写）
  // ============================================================================
  {
    const home = join(workRoot, "drill1-daemon");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "cospi.json"),
      JSON.stringify({ version: 1, createdAt: new Date().toISOString(), topLevel: [], runtime: "runtime" }, null, 2) + "\n",
    );
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const gw = JSON.parse(readFileSync(join(ROOT, "docs", "gw.example.json"), "utf8"));
    gw.port = port;
    writeFileSync(join(home, "gw.json"), JSON.stringify(gw, null, 2));

    const env = { ...process.env, COSPI_HOME: home };
    const daemon = spawn(process.execPath, ["packages/cli/src/main.ts", "start"], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    cleanupCallbacks.push(() => killChild(daemon));

    let daemonLog = "";
    daemon.stdout.on("data", (c) => (daemonLog += c));
    daemon.stderr.on("data", (c) => (daemonLog += c));

    let up = false;
    for (let i = 0; i < 80; i++) {
      if (daemon.exitCode !== null) break;
      try {
        if ((await fetch(`${base}/admin/health`)).ok) {
          up = true;
          break;
        }
      } catch {
        /* starting */
      }
      await sleep(200);
    }
    if (!up) throw new Error(`演练 1 daemon 未启动(exit=${daemon.exitCode}):\n${daemonLog}`);
    const secret = readFileSync(join(home, "daemon.secret"), "utf8").trim();

    async function api(method, path, body) {
      const res = await fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${secret}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : undefined };
    }

    // 提交外部执行体工单
    const submitted = await api("POST", "/v1/admin/submit", {
      text: "演练1:执行体进程遭 SIGKILL 后零丢单恢复",
      user: "drill-ops",
      channel: "extern",
      execHint: "external",
      caps: ["model.local"],
    });
    const tid = submitted.data?.ticketId;
    ok(submitted.status === 201 && typeof tid === "string" && tid.startsWith("tkt_"), `演练1: 提交外部票成功 (${tid})`);

    // 真实外部执行体子进程脚本（支持 hold=领票后挂起待 kill，complete=领票执行并回写）
    const execLogPath = join(workRoot, "drill1-exec-log.jsonl");
    writeFileSync(execLogPath, "");
    const workerScript = join(workRoot, "drill1-worker.mjs");
    writeFileSync(
      workerScript,
      `
import { appendFileSync } from "node:fs";
const [base, token, executor, mode, ttlMsStr, execLog] = process.argv.slice(2);
const ttlMs = Number(ttlMsStr);
const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
const req = async (m, p, b) => {
  const r = await fetch(base + p, { method: m, headers, body: b === undefined ? undefined : JSON.stringify(b) });
  return { status: r.status, ok: r.ok, data: await r.json() };
};
const poll = await req("GET", "/v1/exec/poll?caps=model.local&limit=5");
const task = (poll.data.tasks || [])[0];
if (!task) { console.log(JSON.stringify({ event: "idle" })); process.exit(2); }
const claim = await req("POST", "/v1/exec/claim", { executor, caps: ["model.local"], ticket_id: task.ticket_id, ttl_ms: ttlMs });
if (!claim.ok) { console.log(JSON.stringify({ event: "claim_failed", claim })); process.exit(3); }
console.log(JSON.stringify({ event: "claimed", pid: process.pid, ticketId: task.ticket_id, leaseId: claim.data.leaseId }));
if (mode === "hold") {
  // 模拟正在干活途中挂住，等待外部 SIGKILL
  setInterval(() => {}, 1000);
} else {
  const hb = await req("POST", "/v1/exec/heartbeat", { lease_id: claim.data.leaseId });
  if (!hb.ok) { console.log(JSON.stringify({ event: "hb_failed", hb })); process.exit(4); }
  appendFileSync(execLog, JSON.stringify({ executor, ticketId: task.ticket_id, leaseId: claim.data.leaseId, pid: process.pid }) + "\\n");
  const rep = await req("POST", "/v1/exec/report", {
    lease_id: claim.data.leaseId,
    ok: true,
    result: "演练1收口:重启后由 " + executor + " 恰好完成一次",
    usage: { tokens_in: 300, tokens_out: 80, cost: 0.15 },
  });
  console.log(JSON.stringify({ event: "reported", status: rep.status, ok: rep.ok, ticketId: task.ticket_id, leaseId: claim.data.leaseId }));
  process.exit(rep.ok ? 0 : 5);
}
`,
    );

    // 启动 Worker-1，待其真正 claim 成功后发送 SIGKILL
    const worker1 = spawn(process.execPath, [workerScript, base, secret, "worker-killed-1", "hold", "1200", execLogPath], {
      cwd: workRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanupCallbacks.push(() => killChild(worker1));

    const claimed1 = await new Promise((resolve, reject) => {
      let buf = "";
      let errBuf = "";
      const timer = setTimeout(() => reject(new Error(`worker1 claim 超时: ${buf} ${errBuf}`)), 10_000);
      worker1.stderr.on("data", (d) => (errBuf += d));
      worker1.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        for (const line of buf.split("\n")) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.event === "claimed") {
              clearTimeout(timer);
              resolve(msg);
              return;
            }
          } catch {
            /* wait full line */
          }
        }
      });
      worker1.on("exit", (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`worker1 提前退出 code=${code} sig=${sig}: ${buf} ${errBuf}`));
      });
    });
    ok(claimed1.ticketId === tid && claimed1.leaseId.startsWith("lse_"), `演练1: worker-1(pid=${claimed1.pid}) 成功领票 ${claimed1.leaseId}`);

    const workingState = await api("GET", `/panel/state?ticket=${encodeURIComponent(tid)}`);
    ok(workingState.data?.detail?.ticket?.stage === "working", "演练1: kill 前票面处于 working");

    // 故障注入：SIGKILL 强杀执行体进程
    const exitP = new Promise((resolve) => worker1.once("exit", (code, signal) => resolve({ code, signal })));
    process.kill(worker1.pid, "SIGKILL");
    const killedRes = await exitP;
    ok(killedRes.signal === "SIGKILL", `演练1: worker-1(pid=${claimed1.pid}) 已被 SIGKILL 强杀`);

    // 等待 daemon watchdog（recoverExecLeases）回收过期租约
    const reclaimedDetail = await (async () => {
      const until = Date.now() + 10_000;
      let last;
      while (Date.now() < until) {
        last = (await api("GET", `/panel/state?ticket=${encodeURIComponent(tid)}`)).data?.detail;
        if (last?.ticket?.stage === "queued" && last?.ticket?.exec_attempts === 1) return last;
        await sleep(150);
      }
      return last;
    })();
    ok(
      reclaimedDetail?.ticket?.stage === "queued" && reclaimedDetail?.ticket?.exec_attempts === 1,
      "演练1: 强杀后租约到期被 watchdog 回收 → 票回 queued 且 exec_attempts=1（票不丢）",
    );
    ok(
      reclaimedDetail?.assignments?.some((a) => a.status === "failed" && a.error === "lease expired"),
      "演练1: 被杀执行体派遣留痕 status=failed, error='lease expired'",
    );

    // 显式核验 HTTP 拉取面 410（心跳）与 409（迟到回写）
    const deadHeartbeat = await api("POST", "/v1/exec/heartbeat", { lease_id: claimed1.leaseId });
    ok(
      deadHeartbeat.status === 410 && deadHeartbeat.data?.ok === false && deadHeartbeat.data?.gone === true,
      "演练1 [HTTP拉取面]: 失效租约 POST /v1/exec/heartbeat 明确返 HTTP 410 (gone=true)",
    );
    const lateReport = await api("POST", "/v1/exec/report", {
      lease_id: claimed1.leaseId,
      ok: true,
      result: "僵尸旧执行体迟到结果(不得落盘)",
    });
    ok(
      lateReport.status === 409 && lateReport.data?.rejected === "late",
      "演练1 [HTTP拉取面]: 失效租约迟到 POST /v1/exec/report 返 HTTP 409 (rejected=late)",
    );

    // 重启替换执行体 Worker-2 接管并收口
    const worker2 = spawn(process.execPath, [workerScript, base, secret, "worker-recovered-2", "complete", "15000", execLogPath], {
      cwd: workRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanupCallbacks.push(() => killChild(worker2));
    let w2Out = "";
    let w2Err = "";
    worker2.stdout.on("data", (d) => (w2Out += d));
    worker2.stderr.on("data", (d) => (w2Err += d));
    const w2Exit = await new Promise((resolve) => worker2.once("exit", (code, signal) => resolve({ code, signal })));
    ok(w2Exit.code === 0, `演练1: 重启后的 worker-2 正常完成接管与回写 (code=${w2Exit.code}${w2Err ? `, err=${w2Err.trim()}` : ""})`);

    const w2Events = w2Out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const claimed2 = w2Events.find((e) => e.event === "claimed");
    ok(claimed2 && claimed2.leaseId !== claimed1.leaseId, `演练1: worker-2 拿到全新租约 ${claimed2?.leaseId}`);

    const finalDetail = await (async () => {
      const until = Date.now() + 6_000;
      let last;
      while (Date.now() < until) {
        last = (await api("GET", `/panel/state?ticket=${encodeURIComponent(tid)}`)).data?.detail;
        if (last?.ticket?.stage === "ready") return last;
        await sleep(120);
      }
      return last;
    })();
    ok(finalDetail?.ticket?.stage === "ready", "演练1: 票最终收口 ready");
    ok(
      finalDetail?.ticket?.report?.includes("worker-recovered-2") && !finalDetail?.ticket?.report?.includes("僵尸旧执行体"),
      "演练1: 票面报告为新执行体产出，未被旧租约污染",
    );

    const execLogRows = readFileSync(execLogPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    ok(execLogRows.length === 1 && execLogRows[0].executor === "worker-recovered-2", "演练1: 实际执行完成日志恰好 1 次（不重复执行）");

    // 再次对已消费租约回写也必须 409
    const dupReport = await api("POST", "/v1/exec/report", { lease_id: claimed2.leaseId, ok: true, result: "重复回写" });
    ok(dupReport.status === 409 && dupReport.data?.rejected === "late", "演练1: 已收口租约重复回写返 HTTP 409（防双报告）");

    const audit = await api("GET", `/panel/audit?ticket=${encodeURIComponent(tid)}`);
    const auditTypes = new Set((audit.data?.events ?? []).map((e) => e.type));
    ok(
      auditTypes.has("exec.claimed") &&
        auditTypes.has("exec.lease_reclaimed") &&
        auditTypes.has("exec.late_report") &&
        auditTypes.has("exec.reported"),
      "演练1: 审计事件链完整（claimed / lease_reclaimed / late_report / reported）",
    );
    const extLedgers = (audit.data?.ledger ?? []).filter((l) => l.basis === "reported_external");
    ok(extLedgers.length === 1 && extLedgers[0].cost === 0.15, "演练1: 外部自报台账恰好 1 笔（不重复记账）");

    await killChild(daemon);

    // ---- 1B) 会话层防双写：sessionHot 60s 冷却 + SqliteSessionStore.assertGeneration 抛错（严禁与 HTTP 410 混写） ----
    const localState = join(workRoot, "drill1-local-session");
    mkdirSync(localState, { recursive: true });
    const localEngine = new Engine(localState);
    cleanupCallbacks.push(() => {
      try {
        localEngine.db.$client.close();
      } catch {
        /* ignore */
      }
    });
    const sess = new SqliteSessionStore(localEngine.db);

    const loc = localEngine.submit({ text: "演练1B:本地会话重启防双写", user: "drill-ops" });
    const locAsg = loc.assignmentId;
    const locSessionDir = join(localState, "workers", loc.ticketId, "session");
    mkdirSync(locSessionDir, { recursive: true });
    const sessionFile = join(locSessionDir, "active.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ type: "turn", seq: 1 }) + "\n");
    // 模拟首轮 launch_worker 处于运行中(崩溃时 worker 正在执行、effect 尚未 done)
    localEngine.db.$client.prepare("UPDATE effects SET status='running' WHERE kind='launch_worker' AND payload LIKE ?").run(`%"${locAsg}"%`);
    localEngine.markAssignmentStarted(locAsg, join(localState, "workers", loc.ticketId), locSessionDir, null);

    // 打开会话第 1 代次
    const gen1 = sess.open(locAsg, { assets: "digest-v1", model: "worker", tools: ["fs.read"] });
    sess.append(locAsg, gen1, { kind: "message", payload: { role: "user", text: "gen1 正常写入" } });
    sess.checkpoint(locAsg, gen1, { assets: "digest-v1", model: "worker", tools: ["fs.read"] });

    // 重启瞬间会话文件仍热（mtime < 60s）→ sessionHot 冷却拦截，不把热 running 派遣转回 pending
    const recoveredHot = localEngine.recoverOnBoot();
    const recEvWhileHot = localEngine.db.$client
      .prepare("SELECT COUNT(*) n FROM domain_events WHERE type='assignment.recovered' AND subject=?")
      .get(`assignment:${locAsg}`).n;
    const asgWhileHot = localEngine.db.$client.prepare("SELECT status FROM assignment WHERE id=?").get(locAsg);
    ok(
      recoveredHot === 0 && recEvWhileHot === 0 && asgWhileHot.status === "running",
      "演练1 [会话层]: sessionHot 60s 冷却期内 recoverOnBoot 跳过热会话（assignment 维持 running、不发 recovered，防孤儿未死时双进程并发写）",
    );

    // 模拟孤儿已死、会话冷却超过 60s（mtime 回拨 120s）→ 恢复重派且幂等
    const cooledAt = new Date(Date.now() - 120_000);
    utimesSync(sessionFile, cooledAt, cooledAt);
    const recoveredCold1 = localEngine.recoverLocalAssignments();
    const recoveredCold2 = localEngine.recoverLocalAssignments();
    const pendingLaunchAfterCool = localEngine.db.$client
      .prepare("SELECT COUNT(*) n FROM effects WHERE kind='launch_worker' AND status='pending' AND payload LIKE ?")
      .get(`%"${locAsg}"%`).n;
    const asgAfterCool = localEngine.db.$client.prepare("SELECT status, error FROM assignment WHERE id=?").get(locAsg);
    const recEvCount = localEngine.db.$client
      .prepare("SELECT COUNT(*) n FROM domain_events WHERE type='assignment.recovered' AND subject=?")
      .get(`assignment:${locAsg}`).n;
    ok(
      recoveredCold1 === 1 &&
        pendingLaunchAfterCool === 1 &&
        asgAfterCool.status === "pending" &&
        String(asgAfterCool.error ?? "").includes("[recovered after restart]") &&
        recEvCount === 1,
      `演练1 [会话层]: 冷却后 recoverLocalAssignments 幂等重派 1 次（二次 tick 扫描=${recoveredCold2}, recovered 事件=${recEvCount}, launch_worker=${pendingLaunchAfterCool}）`,
    );

    // 续跑开启新代次 gen2；旧代次 gen1 迟到写入必须由 SqliteSessionStore.assertGeneration 抛错拦截（非 HTTP 410）
    const gen2 = sess.open(locAsg, { assets: "digest-v1", model: "worker", tools: ["fs.read"] });
    ok(gen2 === 2 && gen2 > gen1, `演练1 [会话层]: 续跑开启新执行代次 (${gen1} → ${gen2})`);

    let staleAppendErr = "";
    try {
      sess.append(locAsg, gen1, { kind: "message", payload: { role: "assistant", text: "旧代次僵尸写" } });
    } catch (e) {
      staleAppendErr = String(e.message);
    }
    let staleCheckpointErr = "";
    try {
      sess.checkpoint(locAsg, gen1, { assets: "digest-v1", model: "worker", tools: [] });
    } catch (e) {
      staleCheckpointErr = String(e.message);
    }
    ok(
      staleAppendErr.includes("执行代次过期") && !staleAppendErr.includes("410"),
      `演练1 [会话层]: 旧代次 append 触发 SqliteSessionStore.assertGeneration 抛错而非 HTTP 410 (${staleAppendErr})`,
    );
    ok(
      staleCheckpointErr.includes("执行代次过期") && !staleCheckpointErr.includes("410"),
      "演练1 [会话层]: 旧代次 checkpoint 同样触发 assertGeneration 抛错拒写",
    );

    sess.append(locAsg, gen2, { kind: "message", payload: { role: "assistant", text: "gen2 续跑完成" } });
    ok(sess.events(locAsg).length === 2, "演练1 [会话层]: 会话事件仅含 gen1 合法事件 + gen2 续跑事件（0 条僵尸写）");

    const eff1 = localEngine.addEffect("drill1:notify", { ticket: loc.ticketId }, "drill1-once-key");
    const eff2 = localEngine.addEffect("drill1:notify", { ticket: loc.ticketId }, "drill1-once-key");
    ok(eff1.deduped === false && eff2.deduped === true, "演练1 [会话层]: 续跑副作用 once_key 幂等去重");

    localEngine.db.$client.close();

    reports.push(
      assertIncidentReport(
        {
          id: "DRILL-1",
          title: "执行体进程被 SIGKILL（杀进程演练）",
          whatHappened: [
            `外部执行体 worker-killed-1 (pid=${claimed1.pid}) 通过 HTTP 拉取面领取票 ${tid}（租约 ${claimed1.leaseId}，TTL=1200ms）后，在干活途中遭 SIGKILL 强杀。`,
            `同步验证本地会话层：在 session .jsonl 仍处于 60s 热度窗时触发 recoverOnBoot，随后模拟冷却超 60s 恢复并开启新代次 gen1=${gen1} → gen2=${gen2}，回放旧代次 gen1 迟到写。`,
          ],
          traces: [
            `[HTTP 拉取面 — 410 拒写口径] 过期租约 ${claimed1.leaseId} 调用 POST /v1/exec/heartbeat 返回 HTTP 410 (gone=true)；迟到 POST /v1/exec/report 返回 HTTP 409 (rejected=late) 并落 domain_events(exec.late_report)。`,
            `[HTTP 拉取面 — 租约与台账] watchdog 回收落 exec.lease_reclaimed，派遣表记 failed(lease expired)，票 exec_attempts=1；审计链含 exec.claimed / exec.lease_reclaimed / exec.late_report / exec.reported，外部自报台账 usage_ledger(reported_external) 恰 1 笔。`,
            `[会话层 — assertGeneration + sessionHot 口径，严禁与 410 混写] sessionHot 在 60s 冷却期内拦截误重派（recovered=0）；冷却后落 assignment.recovered 与单条 launch_worker；旧代次 gen1 写入由 SqliteSessionStore.assertGeneration 同步抛错「${staleAppendErr}」（非 HTTP 410）。`,
          ],
          closure: [
            `重启后的外部执行体 worker-recovered-2 重新 poll/claim 获得新租约 ${claimed2.leaseId}，完成执行并回写成功，票 ${tid} 收口 ready；实际执行日志恰好 1 条，重复回写返 409。`,
            `本地会话层在 gen2 下正常续跑落事件（共 2 条，0 条旧代次污染），副作用 once_key 幂等去重（deduped=true）。`,
          ],
        },
        ["SIGKILL", "HTTP 410", "assertGeneration", "sessionHot", tid, claimed1.leaseId, claimed2.leaseId],
      ),
    );
  }

  // ============================================================================
  // 演练 2：网络中断（断网演练）
  //   真实本地 HTTP 同步通道：写入后断流(ACK 丢失) + 完全断网(ECONNREFUSED) →
  //   重连重放零双写、received ≠ deployed 分账不串、本地主状态机零覆盖、凭据零泄漏
  // ============================================================================
  {
    const dirA = join(workRoot, "drill2-node-a");
    const dirB = join(workRoot, "drill2-node-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const engineA = new Engine(dirA);
    const engineB = new Engine(dirB);
    cleanupCallbacks.push(() => {
      try { engineA.db.$client.close(); } catch { /* ignore */ }
      try { engineB.db.$client.close(); } catch { /* ignore */ }
    });

    const syncSecret = "sk-live-drill2-network-partition-secret-9999";
    engineA.vault.add(syncSecret);
    const storeA = new SyncStore(engineA.db, engineA.vault, "node-primary-a");
    const storeB = new SyncStore(engineB.db, engineB.vault, "node-sat-b");

    // 节点 A 产生 Batch 1 业务事实（工单 / 事件 / 台账 / 对话）
    const tA1 = engineA.submit({ text: `断网前工单1 含密 ${syncSecret}`, user: "alice" });
    engineA.submit({ text: "断网前工单2", user: "alice" });
    engineA.recordLedger({
      gw_request_id: "gw-drill2-1",
      ts: new Date().toISOString(),
      user: "alice",
      channel: "cli",
      purpose: "worker",
      ticket: tA1.ticketId,
      assignment: tA1.assignmentId,
      provider: "p",
      model_id: "m",
      model_class: "s",
      tokens_in: 120,
      tokens_out: 40,
      transport: "local",
      status: "ok",
      latency_ms: 12,
      http_status: 200,
      cost: 0.02,
    });
    engineA.db
      .insert(schema.routerMessage)
      .values({ session_id: "s-drill2", seq: 1, role: "user", content: `离线前对话 ${syncSecret}`, ts: new Date().toISOString() })
      .run();

    const batch1 = storeA.exportDelta();
    const n1 = batch1.records.length;
    ok(n1 >= 4, `演练2: 节点 A 导出 Batch 1 共 ${n1} 条事实摘要`);
    ok(!JSON.stringify(batch1.records).includes(syncSecret), "演练2: Batch 1 导出已脱敏（无明文凭据）");

    // 启动节点 B 的真实 HTTP 同步接收面
    let faultMode = "drop_after_write"; // 先模拟：已落盘但回包前 TCP 断流（最经典的游标未推进双写诱因）
    const syncPort = await freePort();
    const startSyncServer = (port) =>
      new Promise((resolve) => {
        const srv = createHttpServer((req, res) => {
          if (req.method !== "POST" || req.url !== "/sync/import") {
            res.writeHead(404).end();
            return;
          }
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const result = storeB.importRecords(body.records);
            if (faultMode === "drop_after_write") {
              // 故障注入 2a：落库后立刻强断 TCP，发送方收不到 200 ACK
              req.socket.destroy();
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(result));
          });
        });
        srv.listen(port, "127.0.0.1", () => resolve(srv));
      });

    let srvB = await startSyncServer(syncPort);
    cleanupCallbacks.push(() => new Promise((r) => (srvB && srvB.listening ? srvB.close(r) : r())));

    let ackedCursor = {};
    async function pushDelta(delta) {
      const res = await fetch(`http://127.0.0.1:${syncPort}/sync/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: delta.node, records: delta.records }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }

    // 故障 2a：首推写入后 TCP 断流 → 发送方失败不推进游标，但接收方 sync_record 已落 N1 条
    let dropErr = "";
    try {
      await pushDelta(batch1);
    } catch (e) {
      dropErr = String(e.message);
    }
    ok(dropErr.length > 0, `演练2: 故障2a 落库后断流触发发送方异常 (${dropErr})`);
    ok(Object.keys(ackedCursor).length === 0, "演练2: 未收到 ACK，发送方游标保持未推进");
    const recCountAfterDrop = engineB.db.select().from(schema.syncRecord).all().length;
    ok(recCountAfterDrop === n1, `演练2: 接收方 sync_record 已落 ${recCountAfterDrop} 条 (received=${n1})`);
    ok(storeB.receivedNotDeployed().length === n1, `演练2: 断流后 received(${n1}) ≠ deployed(0)，待部署=${n1}`);

    // 故障 2b：彻底断网（关闭节点 B HTTP 同步端）
    await new Promise((r) => srvB.close(r));
    let offlineErr = "";
    try {
      await pushDelta(storeA.exportDelta(ackedCursor));
    } catch (e) {
      offlineErr = String(e.message);
    }
    ok(offlineErr.length > 0, `演练2: 故障2b 彻底断网重试触发连接失败 (${offlineErr})`);

    // 断网窗口期内：节点 B 仅将收到的前 2 条标记为已部署（其余仍待部署）；节点 A 继续产生 Batch 2
    const firstTwo = storeB.receivedNotDeployed().slice(0, 2);
    for (const item of firstTwo) storeB.markDeployed(item, 1);
    ok(
      storeB.receivedNotDeployed().length === n1 - 2,
      `演练2: 断网期部分部署 2 条 → received=${n1}, deployed=2, pending=${n1 - 2}（分账清晰）`,
    );

    engineA.submit({ text: "断网期间新增工单3", user: "bob" });
    engineA.db
      .insert(schema.routerMessage)
      .values({ session_id: "s-drill2", seq: 2, role: "user", content: "断网期间新对话", ts: new Date().toISOString() })
      .run();

    // 网络恢复：重新拉起节点 B HTTP 服务，节点 A 从未确认游标（全量含 Batch1+Batch2）重放
    faultMode = "healthy";
    srvB = await startSyncServer(syncPort);
    const replayDelta = storeA.exportDelta(ackedCursor);
    const n2 = replayDelta.records.length - n1;
    ok(n2 >= 2, `演练2: 网络恢复后待重放全量=${replayDelta.records.length}（含旧 Batch1=${n1} + 新增 Batch2=${n2}）`);

    const replayRes = await pushDelta(replayDelta);
    ackedCursor = replayDelta.cursor;
    ok(
      replayRes.duplicates === n1 && replayRes.imported === n2,
      `演练2: 重叠重放严格幂等（duplicates=${replayRes.duplicates}===Batch1(${n1}), imported=${replayRes.imported}===Batch2(${n2})，零双写）`,
    );

    const totalSyncRecords = engineB.db.select().from(schema.syncRecord).all();
    const totalDeployed = engineB.db.$client.prepare("SELECT COUNT(*) n FROM sync_deploy").get().n;
    ok(totalSyncRecords.length === n1 + n2, `演练2: sync_record 总行数=${totalSyncRecords.length}（精确等于 ${n1 + n2}，无重复）`);
    ok(engineB.db.select().from(schema.ticket).all().length === 0, "演练2: 导入永不覆盖节点 B 本地 ticket 主状态机");
    ok(
      totalDeployed === 2 && storeB.receivedNotDeployed().length === n1 - 2 + n2,
      `演练2: 重放不串账 — sync_deploy 保持 2 条，receivedNotDeployed=${storeB.receivedNotDeployed().length} (期望 ${n1 - 2 + n2})`,
    );

    // 再次全量重放一遍（模拟网络抖动二次重试），确认依然零双写、分账纹丝不动
    const secondRetry = await pushDelta(replayDelta);
    ok(
      secondRetry.imported === 0 && secondRetry.duplicates === n1 + n2 && storeB.receivedNotDeployed().length === n1 - 2 + n2,
      "演练2: 二次重复重放 imported=0 / duplicates=全量，分账纹丝不动",
    );

    // 收口部署剩余未生效记录
    for (const item of storeB.receivedNotDeployed()) storeB.markDeployed(item, 2);
    const finalDeployed = engineB.db.$client.prepare("SELECT COUNT(*) n FROM sync_deploy").get().n;
    ok(
      storeB.receivedNotDeployed().length === 0 && finalDeployed === n1 + n2,
      `演练2: 剩余事实部署完成后收敛（received=${n1 + n2}, deployed=${finalDeployed}, pending=0）`,
    );
    ok(
      !JSON.stringify(totalSyncRecords).includes(syncSecret),
      "演练2: 断网重放全过程 sync_record 无明文凭据泄漏",
    );

    await new Promise((r) => srvB.close(r));
    engineA.db.$client.close();
    engineB.db.$client.close();

    reports.push(
      assertIncidentReport(
        {
          id: "DRILL-2",
          title: "网络中断与重放恢复（断网演练）",
          whatHappened: [
            `节点 node-primary-a 向 node-sat-b 推送 Batch 1（${n1} 条事实摘要）时注入两段断网故障：(a) 接收端落库后立即强断 TCP 导致 ACK 丢失（${dropErr}），发送方未推进游标；(b) 同步端彻底下线导致重试触发连接拒绝（${offlineErr}）。`,
            `断网窗口内，node-sat-b 仅将已收的 2 条标记部署（markDeployed），同时 node-primary-a 离线继续产生 Batch 2（${n2} 条）。`,
          ],
          traces: [
            `[sync_record vs sync_deploy 分账] 断流后 received=${n1} / deployed=0 / pending=${n1}；部分部署后 received=${n1} / deployed=2 / pending=${n1 - 2}。`,
            `[重放幂等证据] 网络恢复后从旧游标重放 ${n1 + n2} 条，返回 duplicates=${replayRes.duplicates}、imported=${replayRes.imported}；二次重试返回 imported=0 / duplicates=${secondRetry.duplicates}；sync_record 总行=${totalSyncRecords.length}，本地 ticket 表行=0，明文凭据 0 命中。`,
            `[分账不串证据] 重放后 sync_deploy 仍精确保持 2 条，receivedNotDeployed=${n1 - 2 + n2}，未因旧记录重放覆盖已部署状态。`,
          ],
          closure: [
            `同步通道恢复后发送方推进游标至最新高水位，接收端补齐部署剩余 ${n1 - 2 + n2} 条（generation=2），最终收敛至 received=${n1 + n2} === deployed=${finalDeployed}，receivedNotDeployed=0。`,
          ],
        },
        ["sync_record", "sync_deploy", "received", "deployed", "duplicates", `received=${n1 + n2}`],
      ),
    );
  }

  // ============================================================================
  // 演练 3：主节点切换（Primary Failover）
  //   node-a(primary) → demoted(satellite), node-b(satellite) → promoted(primary)
  //   核验 only_on:"primary" 无脑裂切换 + origin_node 回声校验 + hop_count 上限 fail-closed 硬拦
  // ============================================================================
  {
    const dirA = join(workRoot, "drill3-node-a");
    const dirB = join(workRoot, "drill3-node-b");
    const pluginsDir = join(workRoot, "drill3-plugins");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(pluginsDir, { recursive: true });

    const pluginLog = join(workRoot, "drill3-plugin-events.log");
    writeFileSync(pluginLog, "");
    const primaryOnlyMod = join(pluginsDir, "primary-cron-im.ts");
    writeFileSync(
      primaryOnlyMod,
      `import { appendFileSync } from "node:fs";
export default function setup(api) {
  appendFileSync(${JSON.stringify(pluginLog)}, "loaded:" + api.node.id + ":" + api.node.role + "\\n");
}
`,
    );

    const pluginConfig = JSON.stringify([
      { module: primaryOnlyMod, name: "primary-cron-im", enabled: true, only_on: "primary", permissions: ["submit"] },
    ]);
    writeFileSync(join(dirA, "plugins.json"), pluginConfig);
    writeFileSync(join(dirB, "plugins.json"), pluginConfig);

    const engineA = new Engine(dirA);
    const engineB = new Engine(dirB);
    cleanupCallbacks.push(() => {
      try { engineA.db.$client.close(); } catch { /* ignore */ }
      try { engineB.db.$client.close(); } catch { /* ignore */ }
    });

    // 阶段 1：切换前 — node-a=primary 装载 primary-only 插件，node-b=satellite 跳过
    const origLog = console.log;
    const capturedSkipLogs = [];
    const quietStart = async (host) => {
      console.log = (...a) => void capturedSkipLogs.push(a.join(" "));
      try {
        await host.start();
      } finally {
        console.log = origLog;
      }
    };

    const hostABefore = PluginHost.fromConfig({ stateDir: dirA, engine: engineA, node: { id: "node-a", role: "primary" } });
    const hostBBefore = PluginHost.fromConfig({ stateDir: dirB, engine: engineB, node: { id: "node-b", role: "satellite" } });
    await quietStart(hostABefore);
    await quietStart(hostBBefore);

    const beforeMarks = readFileSync(pluginLog, "utf8").trim().split("\n").filter(Boolean);
    ok(
      beforeMarks.includes("loaded:node-a:primary") && !beforeMarks.some((l) => l.startsWith("loaded:node-b:")),
      "演练3: 切换前仅主节点 node-a 装载 only_on:primary 插件，从节点 node-b 显式跳过",
    );

    // 阶段 2：主节点切换 — node-a 下线降级为 satellite，node-b 升主为 primary
    await hostABefore.stop();
    await hostBBefore.stop();
    writeFileSync(pluginLog, "");

    const hostBAfter = PluginHost.fromConfig({ stateDir: dirB, engine: engineB, node: { id: "node-b", role: "primary" } });
    const hostAAfter = PluginHost.fromConfig({ stateDir: dirA, engine: engineA, node: { id: "node-a", role: "satellite" } });
    await quietStart(hostBAfter);
    await quietStart(hostAAfter);

    const afterMarks = readFileSync(pluginLog, "utf8").trim().split("\n").filter(Boolean);
    ok(
      afterMarks.length === 1 && afterMarks[0] === "loaded:node-b:primary",
      "演练3: 主节点切换后仅新主 node-b 装载 only_on:primary 插件，降级节点 node-a 显式跳过（无双主脑裂）",
    );
    ok(
      capturedSkipLogs.some((l) => l.includes("skipped(only_on=primary,本节点 role=satellite")),
      "演练3: 降级/从节点跳过行为有显式日志留痕",
    );

    // 阶段 3a：origin_node 校验 — 切换过渡期旧主 node-a 仍把 node-b 发起的信封回弹给 node-b（防回声环）
    function receiveDelegation(targetEngine, targetNode, envelope) {
      if (!envelope.origin_node || typeof envelope.origin_node !== "string") {
        targetEngine.emit("mesh.origin_invalid", `node:${targetNode.id}`, { reason: "missing_origin_node" });
        return { accepted: false, reason: "invalid_origin_node" };
      }
      if (envelope.origin_node === targetNode.id) {
        targetEngine.emit("mesh.echo_dropped", `node:${envelope.origin_node}`, {
          target_node: targetNode.id,
          origin_node: envelope.origin_node,
          hop_count: envelope.hop_count,
          reason: "origin_node matches self",
        });
        return { accepted: false, reason: "origin_echo" };
      }
      const res = targetEngine.submit({
        text: envelope.text,
        user: "mesh-relay",
        channel: "mesh",
        origin_node: envelope.origin_node,
        hop_count: envelope.hop_count,
      });
      return { accepted: true, ticketId: res.ticketId };
    }

    const bouncedEnvelope = {
      origin_node: "node-b",
      hop_count: 1,
      text: "failover 过渡期被旧路由回弹给新主 node-b 的信封",
    };
    const echoCheck = receiveDelegation(engineB, hostBAfter.node, bouncedEnvelope);
    const echoEvents = engineB.db.select().from(schema.domainEvents).where(eq(schema.domainEvents.type, "mesh.echo_dropped")).all();
    ok(
      echoCheck.accepted === false && echoCheck.reason === "origin_echo" && echoEvents.length === 1,
      "演练3: origin_node 自源回声校验立即拒收并落 mesh.echo_dropped 审计事件",
    );
    ok(engineB.db.select().from(schema.ticket).all().length === 0, "演练3: 被 origin_node 拦截的回声信封不建票（0 残留）");

    // 阶段 3b：跨节点委派链逐跳递增 hop_count 且保持原始 origin_node 不改写；hop_count > COSPI_MAX_HOPS(3) 引擎硬拦
    const chainOrigin = "node-b";
    // Hop 1: node-b → node-a (hop=1)
    const hop1 = engineA.submit({ text: "委派链 hop=1", origin_node: chainOrigin, hop_count: 1, user: "mesh" });
    // Hop 2: node-a → node-b (模拟缺失自源拦截的异常路由，验证引擎层 hop 兜底)
    const hop2 = engineB.submit({ text: "委派链 hop=2", origin_node: chainOrigin, hop_count: 2, user: "mesh" });
    // Hop 3: 边界放行 (hop=3 <= COSPI_MAX_HOPS=3)
    const hop3 = engineA.submit({ text: "委派链 hop=3(边界)", origin_node: chainOrigin, hop_count: 3, user: "mesh" });

    const tHop1 = engineA.getTicket(hop1.ticketId);
    const tHop2 = engineB.getTicket(hop2.ticketId);
    const tHop3 = engineA.getTicket(hop3.ticketId);
    ok(
      tHop1.hop_count === 1 &&
        tHop1.origin_node === chainOrigin &&
        tHop2.hop_count === 2 &&
        tHop2.origin_node === chainOrigin &&
        tHop3.hop_count === 3 &&
        tHop3.origin_node === chainOrigin,
      "演练3: 跨节点转发 hop 逐跳递增(1→2→3)且原始 origin_node='node-b' 全链不改写",
    );

    const ticketsBeforeHop4 = engineB.db.select().from(schema.ticket).all().length;
    let hop4Err = "";
    try {
      engineB.submit({ text: "委派链 hop=4(必断环)", origin_node: chainOrigin, hop_count: 4, user: "mesh" });
    } catch (e) {
      hop4Err = String(e.message);
    }
    ok(
      hop4Err.includes("hop_count 4") && hop4Err.includes("fail-closed"),
      `演练3: hop_count=4 超 COSPI_MAX_HOPS(3) 引擎层 fail-closed 拒建单 (${hop4Err})`,
    );
    ok(
      engineB.db.select().from(schema.ticket).all().length === ticketsBeforeHop4,
      "演练3: 超限建单零残留（不建半截票）",
    );

    const hopLimitEvents = engineB.db
      .select()
      .from(schema.domainEvents)
      .where(eq(schema.domainEvents.type, "ticket.hop_limit_exceeded"))
      .all();
    const hopEvData = hopLimitEvents[0] ? JSON.parse(hopLimitEvents[0].data) : {};
    ok(
      hopLimitEvents.length === 1 &&
        hopLimitEvents[0].subject === `node:${chainOrigin}` &&
        hopEvData.hop_count === 4 &&
        hopEvData.max === 3 &&
        hopEvData.origin_node === chainOrigin,
      "演练3: 落 ticket.hop_limit_exceeded 审计事件（subject=node:node-b, hop_count=4, max=3, origin_node=node-b）",
    );

    // 阶段 3c：submitMeshHandoff 入口同走 hop 防环硬闸 + 非法负数 hop 拒建单
    let meshHopErr = "";
    try {
      engineB.submitMeshHandoff({
        node: "node-a",
        parent: hop2.ticketId,
        text: "mesh handoff 超跳数环",
        hopCount: 4,
      });
    } catch (e) {
      meshHopErr = String(e.message);
    }
    ok(meshHopErr.includes("hop_count 4") && meshHopErr.includes("fail-closed"), "演练3: submitMeshHandoff 同受 hop_count 上限硬拦");

    let badHopErr = "";
    try {
      engineB.submit({ text: "非法负跳数", origin_node: "node-a", hop_count: -1 });
    } catch (e) {
      badHopErr = String(e.message);
    }
    ok(badHopErr.includes("hop_count 非法"), "演练3: 非法 hop_count(-1) fail-closed 拒建单");

    await hostBAfter.stop();
    await hostAAfter.stop();
    engineA.db.$client.close();
    engineB.db.$client.close();

    reports.push(
      assertIncidentReport(
        {
          id: "DRILL-3",
          title: "主节点切换与防环拦截（主切演练）",
          whatHappened: [
            `原主节点 node-a(primary) 故障下线并降级为 satellite，原从节点 node-b(satellite) 升主为 primary。`,
            `切换过渡期注入两类循环风险：(a) 旧路由将 origin_node="node-b" 的信封回弹给新主 node-b；(b) 构造绕过回声过滤的 4 跳往返委派链（hop 1→2→3→4，原始 origin_node="node-b" 贯穿）及 submitMeshHandoff(hopCount=4)。`,
          ],
          traces: [
            `[only_on 角色门] 切换前仅 node-a 装载 primary-cron-im；切换后仅 node-b 装载，降级节点 node-a 显式记 skipped(only_on=primary,本节点 role=satellite)，零双主脑裂。`,
            `[origin_node 校验] 自源回弹信封在入口拦截，落 mesh.echo_dropped 审计事件（origin_node=node-b），建票数=0；正常跨跳工单保留原始 origin_node="node-b" 与逐跳 hop_count(1/2/3)。`,
            `[hop_count 硬上限] hop_count=4（含 submitMeshHandoff）在引擎建单口 fail-closed 拒建单（${hop4Err}），落 domain_events(ticket.hop_limit_exceeded, subject=node:node-b, hop_count=4, max=3)，票表零残留。`,
          ],
          closure: [
            `新主 node-b 独占 primary-only 能力面，回声环在 origin_node 层即刻截断，多跳异常路由在引擎 COSPI_MAX_HOPS=3 边界 fail-closed 硬断环，集群主切收口无风暴。`,
          ],
        },
        ["only_on", "origin_node", "hop_count", "ticket.hop_limit_exceeded", "mesh.echo_dropped", "node-b"],
      ),
    );
  }

  ok(reports.length === 3, "三场演练均产出并通过可读事故报告校验");
} catch (e) {
  console.error("FAIL: multi-node-fault-drills-test 未捕获异常:", e instanceof Error ? e.stack : e);
  fails++;
} finally {
  for (const fn of cleanupCallbacks.reverse()) {
    try {
      await fn();
    } catch {
      /* best-effort cleanup */
    }
  }
  rmSync(workRoot, { recursive: true, force: true });
}

if (fails) {
  console.error(`\nmulti-node-fault-drills-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("\nmulti-node-fault-drills-test: 三场多节点故障演练（杀进程/断网/主节点切换）+ 事故报告全绿 ✓");
