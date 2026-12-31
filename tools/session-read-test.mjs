// 会话读面守卫(issue#284)。
//
// 执行会话(assignment 粒度)此前**读不出来**:面板没有会话视图、没有 p50/p95,也没有从检查点续跑的入口。
// 本守卫钉三条(都是"改坏了会立刻红"的性质,不是源码文本):
//   ① 分位数口径 = 最近秩(向上取整),且**只回真实观测过的耗时**——插值会吐出没被任何一次调用超过的数;
//      样本 < 2 ⇒ null(一个样本的 p50/p95 是同一个数,给出来等于把"没数据"伪装成"有数据")。
//   ② 写→读闭环:logTool 写 tool_history ⇒ sessionView / HTTP 读面读得到(真源只有一份,不另立工具台账)。
//   ③ 跨人不可见:他人名下的 assignment 与**根本不存在的** assignment 给**同形 404** ⇒ 不给枚举他人 assignment 的口子。
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, nearestRankPercentile } from "../packages/core/src/engine.ts";
import { buildManifest } from "../packages/cli/src/manifest.ts";

const ROOT = join(import.meta.dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) pass++;
  else {
    fail++;
    console.error("FAIL  " + msg);
  }
};

// ---- ① 分位数口径 ----
{
  ok(nearestRankPercentile([], 0.95) === null, "① 空样本 ⇒ null(不给 0,也不给假数)");
  ok(nearestRankPercentile([42], 0.5) === null && nearestRankPercentile([42], 0.95) === null, "① 单样本 ⇒ null(p50 与 p95 退化成同一个数 = 没信息量)");
  const s = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
  ok(nearestRankPercentile(s, 0.5) === 60 && nearestRankPercentile(s, 0.95) === 120, `① 最近秩口径:p50=第6项 60、p95=第12项 120(实得 ${nearestRankPercentile(s, 0.5)}/${nearestRankPercentile(s, 0.95)})`);
  ok(s.includes(nearestRankPercentile(s, 0.95)), "① 返回的必须是**真实观测过**的耗时(插值出来的数不可回溯到任何一次调用)");
  ok(nearestRankPercentile([5, 5], 0.95) === 5, "① 两个相同样本仍给数(n=2 是合法下界)");
}

// ---- ② 写→读闭环(Engine 直连) ----
const state = mkdtempSync(join(tmpdir(), "session-read-"));
{
  const engine = new Engine(state);
  const t = engine.submit({ text: "会话读面夹具", trigger: "@local/cli/alice", consumer: "alice" });
  for (const [i, d] of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120].entries()) engine.logTool(t.assignmentId, i + 1, `tool${i + 1}`, true, d);
  const v = engine.sessionView(t.assignmentId);
  ok(v.tools.length === 12, `② logTool 写的 12 条工具调用要能从会话读面读回(实得 ${v.tools.length})`);
  ok(v.ticketId === t.ticketId && v.status !== null, "② 读面要带归属(ticketId/status),否则面板拿到的是一堆无主数字");
  ok(v.p50Ms === 60 && v.p95Ms === 120 && v.latencySamples === 12, `② p50/p95 与样本数对得上(实得 p50=${v.p50Ms} p95=${v.p95Ms} n=${v.latencySamples})`);

  // 空会话与单工具会话都不许给"看起来有数"的数。
  const empty = engine.submit({ text: "无工具调用", trigger: "@local/cli/alice", consumer: "alice" });
  ok(engine.sessionView(empty.assignmentId).p50Ms === null, "② 没有工具调用 ⇒ p50 为 null,不是 0");
  engine.logTool(empty.assignmentId, 1, "read", true, 7);
  ok(engine.sessionView(empty.assignmentId).p50Ms === null, "② 只有一个耗时样本 ⇒ 仍为 null(单样本的 p50/p95 是同一个数)");

  // 未知耗时(= null)不进分位样本:它表示"耗时未知",不是"耗时 0"。
  const mixed = engine.submit({ text: "混合耗时", trigger: "@local/cli/alice", consumer: "alice" });
  for (const [i, d] of [null, null, 100, 200].entries()) engine.logTool(mixed.assignmentId, i + 1, `t${i}`, true, d);
  ok(engine.sessionView(mixed.assignmentId).latencySamples === 2, "② durationMs=null 的调用不计入分位样本(未知 ≠ 0,拉平 p50 就是假数)");

  // ③ 直连层的跨人收窄:读面本身只按 assignment 取数,收窄在 HTTP 闸(下一段验)。
  ok(engine.sessionView("asg-not-exist").tools.length === 0, "② 查无 assignment ⇒ 空读面(不抛错,但也不给别人的数)");
  engine.db.$client.close();
}

// ---- ③ 活体:真 daemon 上跨人 404 与「查无」同形 ----
{
  const gw = JSON.parse(readFileSync(join(ROOT, "docs", "gw.example.json"), "utf8"));
  const home = mkdtempSync(join(tmpdir(), "session-read-live-"));
  writeFileSync(join(home, "cospi.json"), JSON.stringify(buildManifest("runtime"), null, 2) + "\n");
  gw.port = await new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
  writeFileSync(join(home, "gw.json"), JSON.stringify(gw));
  writeFileSync(join(home, "principals.json"), JSON.stringify({ "alice-tok": { user: "alice", scope: "chat" }, "bob-tok": { user: "bob", scope: "chat" } }));

  const boot = new Engine(home);
  const tAlice = boot.submit({ text: "alice 的活", trigger: "@local/cli/alice", consumer: "alice" });
  const tBob = boot.submit({ text: "bob 的活", trigger: "@local/cli/bob", consumer: "bob" });
  for (const [i, d] of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120].entries()) boot.logTool(tAlice.assignmentId, i + 1, `tool${i + 1}`, true, d);
  boot.db.$client.close();

  const proc = spawn(process.execPath, ["packages/cli/src/main.ts", "start"], { cwd: ROOT, env: { ...process.env, COSPI_HOME: home, COSPI_TOKEN: "root-tok" }, stdio: "ignore" });
  const BASE = `http://127.0.0.1:${gw.port}`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await sleep(500);
    up = await fetch(`${BASE}/admin/health`).then((r) => r.ok).catch(() => false);
  }
  if (!up) {
    console.error("FAIL  活体段:daemon 未起,整段跳过");
    proc.kill();
    fail++;
  } else {
    const get = async (p, t) => {
      const r = await fetch(BASE + p, { headers: t ? { authorization: `Bearer ${t}` } : {} });
      return { s: r.status, b: await r.json().catch(() => null) };
    };
    const mine = await get(`/v1/sessions/${tAlice.assignmentId}`, "alice-tok");
    ok(mine.s === 200 && mine.b.p50Ms === 60 && mine.b.p95Ms === 120, `② 本人票的会话读面 200 且 p50/p95 与直连层同口径(实得 ${mine.s} ${JSON.stringify(mine.b)})`);

    const own = await get(`/v1/sessions/${tBob.assignmentId}`, "bob-tok");
    const other = await get(`/v1/sessions/${tAlice.assignmentId}`, "bob-tok");
    const ghost = await get(`/v1/sessions/asg-not-exist`, "bob-tok");
    const anon = await get(`/v1/sessions/${tAlice.assignmentId}`, null);
    ok(own.s === 200, `③ 正向对照:bob 读自己名下的会话仍 200(收窄不是"一律拒",那样这条守卫等于没测,实得 ${own.s})`);
    ok(other.s === 404, `③ bob 读 alice 的会话 ⇒ 404(不是 403:不给"存在但没权限"的枚举面,实得 ${other.s})`);
    ok(ghost.s === 404 && JSON.stringify(ghost.b) === JSON.stringify(other.b), `③ 他人名下与查无**同形 404** ⇒ 响应体分不出"存在"与"不存在":${JSON.stringify(other.b)} vs ${JSON.stringify(ghost.b)}`);
    ok(anon.s === 401, `③ 无票面请求在鉴权层就挡掉(401,压根到不了归属闸)⇒ 收窄没有留"匿名可读"的口子,实得 ${anon.s})`);

    const admin = await get(`/v1/sessions/${tAlice.assignmentId}`, "root-tok");
    ok(admin.s === 200, `③ 管理档(legacy 共享票)仍看全量,收窄没有把管理员面关死(实得 ${admin.s})`);
    proc.kill();
  }
  rmSync(home, { recursive: true, force: true });
}

rmSync(state, { recursive: true, force: true });
console.log(fail === 0 ? `session-read-test: OK(${pass} passed)` : `session-read-test: ${fail} FAIL(${pass} passed)`);
if (fail) process.exit(1);
