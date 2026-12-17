// issue#34 验收:工程目录运行期零变更守卫 + 被忽略文件面板管理。
//   ① 巡检发 asset.drift 且清单/摘要正确(含 diff 摘要截断限长);
//   ② patch 归档 → 还原 clean → 归档可取回(git apply 实证可恢复);
//   ③ 归档失败不清理(fail-closed);
//   ④ 本地态只提示不还原(不归档、不提议);
//   ⑤ 敏感文件预览/下载负向被拒(daemon.secret/*.secret/principals.json/oauth.json/私钥/cospi.db);
//   ⑥ 清理只删安全类(cache/、已终态 tmp/、过期日志、孤立无主),业务文件不动。
//   ⑦(附加)drift 端点 scan/patch 导出/propose 转 MR 调 onPropose 六字段票面。全程临时仓,CI 常跑。
//   ⑧(issue#38 缺省 prompt 不动工作树;auto 才还原)+ ⑨(issue#36 读口鉴权:chat 票面 403 / .. 与 symlink 逃逸拒)
//   + ⑩(issue#38 漂移转 MR 闭环:真 Engine + 真托管仓副本 → 进化票 + create_mr 效果入队)。
//   + ⑪(issue#46 补丁/事件摘要含明文凭据 = 整段抑制 + 拒绝给全文;干净补丁不受影响)。
//   + ⑫(issue#88 漂移巡检严格吃 .gitignore:node_modules/构建产物/嵌套 .gitignore/.git/info/exclude 命中的变更
//     不进清单与 asset.drift 事件;ignored-files 管理面照旧列被忽略文件,零回归)。
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, createDriftGuard, enumerateIgnored, resolveRuntime, setPrincipal } from "../packages/core/src/index.ts";
import { PathGuard } from "../packages/core/src/paths.ts";
import { RepoFs } from "../packages/repofs/src/index.ts";
import { createDriftPropose } from "../packages/cli/src/drift-mr.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

let failures = 0;
const ok = (cond, name) => {
  try {
    assert.ok(cond, name);
    console.log(`  ✓ ${name}`);
  } catch {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const sandbox = mkdtempSync(join(tmpdir(), "cospi-drift-test-"));
const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// 临时工程目录(git 仓 + 与 scaffold 同款 .gitignore)
function makeRepo(dir) {
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), ["runtime/", "node_modules/", "workers/", "assets/", "*.secret", "daemon.pid", "daemon.secret", "cospi.db", "cospi.db-*", "sessions/", "logs/"].join("\n") + "\n");
  writeFileSync(join(dir, "config", "app.json"), "ONE-ORIGINAL\n");
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", "init"]);
}

const stubEngine = (dir) => {
  const events = [];
  return { stateDir: dir, events, emit: (type, subject, data) => void events.push({ type, subject, data }) };
};

// ---- adminRouter 直呼(最小 req/res 形制,真鉴权票面经 setPrincipal 注入) ----
function mockReq(method, body) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  req.destroy = () => {};
  if (body !== undefined) {
    queueMicrotask(() => {
      req.emit("data", Buffer.from(JSON.stringify(body)));
      req.emit("end");
    });
  } else {
    queueMicrotask(() => req.emit("end"));
  }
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

async function call(engine, guard, method, path, body, principal) {
  const req = mockReq(method, body);
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  await adminRouter(engine, undefined, req, res, new URL(path, "http://t"), undefined, guard);
  await res.done;
  const raw = Buffer.concat(res.chunks);
  return {
    status: res.statusCode,
    headers: res.headers,
    raw,
    json: () => JSON.parse(raw.toString("utf8")),
  };
}

const ADMIN = { user: "root", scope: "admin" };

// ---- ① 巡检发 asset.drift 且清单/摘要正确 ----
{
  const dir = join(sandbox, "p1");
  makeRepo(dir);
  const engine = stubEngine(dir);
  writeFileSync(join(dir, "config", "app.json"), "DRIFT-MARKER-ONE\n"); // 跟踪区脏
  writeFileSync(join(dir, "notes.md"), "ADD-MARKER\n"); // 未被忽略的新增
  mkdirSync(join(dir, "runtime", "cache"), { recursive: true });
  writeFileSync(join(dir, "runtime", "cache", "junk"), "IGNORED-MARKER"); // 被忽略,不算漂移

  const guard = createDriftGuard(engine, { onPropose: () => ({ ok: false, reason: "未接线" }), mode: "local", intervalMs: 0 });
  const r = guard.scan();
  ok(r.drift === true, "①检出漂移(git 跟踪区变脏 + 未被忽略新增)");
  const ev = engine.events.find((e) => e.type === "asset.drift" && e.data.phase === "detected");
  ok(!!ev, "①发 asset.drift 域事件");
  const paths = ev.data.files.map((f) => f.path).sort();
  ok(paths.includes("config/app.json") && paths.includes("notes.md"), "①清单含跟踪区脏 + 未被忽略新增");
  ok(!paths.some((p) => p.includes("junk")), "①被忽略文件不入清单");
  ok(ev.data.files.find((f) => f.path === "notes.md").status === "??" && ev.data.files.find((f) => f.path === "config/app.json").status.includes("M"), "①变更状态字母正确(??=新增)");
  ok(ev.data.diff.includes("+DRIFT-MARKER-ONE") && ev.data.diff.includes("+ADD-MARKER") && !ev.data.diff.includes("IGNORED-MARKER"), "①diff 摘要含变更内容、不含被忽略件");
  ok(ev.data.truncated === false, "①未超限长不截断");

  // 截断限长:maxDiffChars 显式收紧 → 摘要截断 + truncated 标记
  const engine2 = stubEngine(dir);
  const guard2 = createDriftGuard(engine2, { onPropose: () => ({ ok: false, reason: "未接线" }), mode: "local", intervalMs: 0, maxDiffChars: 32 });
  const r2 = guard2.scan();
  ok(r2.snapshot.truncated === true && r2.snapshot.diff.length < 120 && r2.snapshot.diff.includes("截断"), "①diff 摘要截断限长(truncated 标记)");
  console.log("① asset.drift 巡检清单/摘要 ✓");
}

// ---- ② patch 归档 → 还原 clean → 归档可取回 ----
{
  const dir = join(sandbox, "p2");
  makeRepo(dir);
  const engine = stubEngine(dir);
  writeFileSync(join(dir, "config", "app.json"), "NINE-MARKER\n");
  writeFileSync(join(dir, "new-note.md"), "RECOVER-MARKER\n");
  let proposed = 0;
  const guard = createDriftGuard(engine, {
    onPropose: () => {
      proposed++;
      return { ok: true, branch: "x" };
    },
    mode: "auto", // 自动清理模式:归档校验成功 → 还原 clean + 通知
    intervalMs: 0,
    archiveDir: join(dir, "runtime", "archive"),
  });
  const r = guard.scan();
  ok(r.archived === true && r.restored === true, "②归档校验成功后还原 clean");
  ok(git(dir, ["status", "--porcelain"]).trim() === "", "②工程目录回到 clean");
  const noticeEv = engine.events.find((e) => e.type === "asset.drift" && e.data.phase === "cleaned");
  ok(!!noticeEv && String(noticeEv.data.notice).includes("已清理,分支/补丁保留"), "②通知「已清理,分支/补丁保留」");
  ok(proposed === 0 && r.proposal === null, "②auto 无人值守不调 onPropose");
  ok(guard.archiveList().length === 1, "②归档入档(archive 可取回)");
  const ticket = guard.archiveList()[0];
  const patch = guard.archiveGet(ticket); // 取回 + 自校验(坏档抛 ArchiveError)
  ok(patch.includes("+NINE-MARKER") && patch.includes("+RECOVER-MARKER"), "②取回补丁含全部漂移内容");
  ok(ticket.startsWith("drift-") && noticeEv.data.ticket === ticket, "②归档工单号与事件对得上");
  // 可恢复实证:clean 树上 git apply 补丁 → 漂移逐字重现
  const patchFile = join(sandbox, "p2.patch");
  writeFileSync(patchFile, patch);
  execFileSync("git", ["-C", dir, "apply", patchFile], { stdio: "pipe" });
  ok(readFileSync(join(dir, "new-note.md"), "utf8").includes("RECOVER-MARKER") && readFileSync(join(dir, "config", "app.json"), "utf8").includes("NINE-MARKER"), "②git apply 补丁漂移逐字重现(真可恢复)");
  console.log("② patch 归档 → 还原 clean → 归档可取回 ✓");
}

// ---- ③ 归档失败不清理(fail-closed) ----
{
  const dir = join(sandbox, "p3");
  makeRepo(dir);
  const engine = stubEngine(dir);
  writeFileSync(join(dir, "config", "app.json"), "SEVEN-MARKER\n");
  writeFileSync(join(dir, "keep-me.md"), "MUST-STAY\n");
  const badArchive = {
    put() {
      throw new Error("归档盘满");
    },
    get: () => undefined,
    list: () => [],
    drop: () => false,
  };
  const guard = createDriftGuard(engine, { onPropose: () => ({ ok: true, branch: "x" }), mode: "auto", intervalMs: 0, archive: badArchive });
  const r = guard.scan();
  ok(r.action === "kept" && r.archived === false && r.restored === false, "③归档失败 fail-closed:不清理");
  const st = git(dir, ["status", "--porcelain"]);
  ok(st.includes("keep-me.md") && st.includes("config/app.json"), "③漂移原样保留(新增与修改都没动)");
  ok(readFileSync(join(dir, "keep-me.md"), "utf8").includes("MUST-STAY"), "③新增文件内容原样");
  const keptEv = engine.events.find((e) => e.type === "asset.drift" && e.data.phase === "kept");
  ok(!!keptEv && String(keptEv.data.notice).includes("fail-closed"), "③fail-closed 事件留痕");
  console.log("③ 归档失败不清理(fail-closed) ✓");
}

// ---- ④ 本地态只提示不还原 ----
{
  const dir = join(sandbox, "p4");
  makeRepo(dir);
  const engine = stubEngine(dir);
  let proposed = 0;
  const guard = createDriftGuard(engine, {
    onPropose: () => {
      proposed++;
      return { ok: true, branch: "b" };
    },
    mode: "local",
    intervalMs: 0,
    archiveDir: join(dir, "runtime", "archive"),
  });
  writeFileSync(join(dir, "wip.md"), "WIP-MARKER\n");
  const r = guard.scan();
  ok(r.drift === true && r.action === "kept" && r.restored === false, "④本地态只提示");
  ok(git(dir, ["status", "--porcelain"]).includes("wip.md"), "④不还原,改动原样在工作区");
  ok(proposed === 0, "④不调 onPropose");
  ok(guard.archiveList().length === 0, "④不入档");
  ok(engine.events.some((e) => e.type === "asset.drift" && e.data.phase === "detected"), "④提示事件照发");
  console.log("④ 本地态只提示不还原 ✓");
}

// ---- ⑤ 敏感文件预览/下载负向被拒 ----
{
  const home = join(sandbox, "p5");
  makeRepo(home);
  writeFileSync(join(home, "daemon.secret"), "TOPSECRET-DAEMON");
  writeFileSync(join(home, "principals.json"), "TOPSECRET-PRINCIPALS");
  writeFileSync(join(home, "oauth.json"), "TOPSECRET-OAUTH");
  writeFileSync(join(home, "id_rsa"), "TOPSECRET-KEY");
  writeFileSync(join(home, "deploy.secret"), "TOPSECRET-DEPLOY");
  mkdirSync(join(home, "assets", "objects"), { recursive: true });
  writeFileSync(join(home, "assets", "objects", "report.txt"), "artifact-body\n");
  writeFileSync(join(home, "assets", "objects", "leak.secret"), "TOPSECRET-ASSET");
  mkdirSync(join(home, "runtime", "logs"), { recursive: true });
  writeFileSync(join(home, "runtime", "logs", "daemon.log"), "log line 1\nlog line 2\n");

  const engine = new Engine(home);
  const guard = createDriftGuard({ stateDir: home, emit: () => {} }, { onPropose: () => ({ ok: false, reason: "x" }), mode: "local", intervalMs: 0 });
  for (const p of ["daemon.secret", "principals.json", "oauth.json", "id_rsa", "deploy.secret", "cospi.db", "assets/objects/leak.secret"]) {
    const t = await call(engine, guard, "GET", `/v1/admin/ignored-files/tail?path=${encodeURIComponent(p)}`, undefined, ADMIN);
    ok(t.status === 403, `⑤敏感预览被拒:${p}`);
    const d = await call(engine, guard, "GET", `/v1/admin/ignored-files/download?path=${encodeURIComponent(p)}`, undefined, ADMIN);
    ok(d.status === 403, `⑤敏感下载被拒:${p}`);
    ok(!d.raw.includes("TOPSECRET") && !t.raw.includes("TOPSECRET"), `⑤${p} 无内容泄漏`);
  }
  // 正向对照:普通日志尾行可看、非敏感制品可下(红线之外照常)
  const tail = await call(engine, guard, "GET", "/v1/admin/ignored-files/tail?path=runtime%2Flogs%2Fdaemon.log&limit=1", undefined, ADMIN);
  ok(tail.status === 200 && tail.json().lines.includes("log line 2") && tail.json().lines.length === 1, "⑤普通日志尾行可看(每请求行数上限生效)");
  const page2 = await call(engine, guard, "GET", "/v1/admin/ignored-files/tail?path=runtime%2Flogs%2Fdaemon.log&limit=1&offset=1", undefined, ADMIN);
  ok(page2.status === 200 && page2.json().lines.includes("log line 1") && page2.json().eof === true, "⑤尾行分页(offset 翻页)");
  const dl = await call(engine, guard, "GET", "/v1/admin/ignored-files/download?path=assets%2Fobjects%2Freport.txt", undefined, ADMIN);
  ok(dl.status === 200 && dl.raw.toString().includes("artifact-body"), "⑤非敏感制品可下载");
  // 清单只给敏感件元信息(sensitive 标记),内容不出现
  const list = await call(engine, guard, "GET", "/v1/admin/ignored-files", undefined, ADMIN);
  const files = list.json().files;
  const sens = files.find((f) => f.path === "daemon.secret");
  ok(!!sens && sens.sensitive === true && typeof sens.size === "number" && typeof sens.mtime === "string", "⑤清单敏感件仅元信息 + sensitive 标记");
  ok(!list.raw.toString().includes("TOPSECRET"), "⑤清单不含敏感内容");
  engine.db.$client.close();
  console.log("⑤ 敏感文件预览/下载负向被拒 ✓");
}

// ---- ⑥ 清理只删安全类,业务文件不动 ----
{
  const home = join(sandbox, "p6");
  makeRepo(home);
  const engine = new Engine(home);
  const oldTicket = engine.submit({ text: "旧工单", user: "u" }).ticketId;
  engine.setStage(oldTicket, "ended"); // 已终态
  const liveTicket = engine.submit({ text: "进行中", user: "u" }).ticketId;
  engine.setStage(liveTicket, "working"); // 未终态
  const rt = resolveRuntime(home);

  // 安全可删:cache/、已终态 tmp/、过期日志、孤立无主
  mkdirSync(join(rt.runtime, "cache"), { recursive: true });
  writeFileSync(join(rt.runtime, "cache", "junk.bin"), "junk");
  mkdirSync(join(rt.runtime, "logs"), { recursive: true });
  writeFileSync(join(rt.runtime, "logs", "old.log"), "old log\n");
  const past = new Date(Date.now() - 30 * 86_400_000);
  utimesSync(join(rt.runtime, "logs", "old.log"), past, past);
  mkdirSync(join(rt.runtime, "tmp", oldTicket), { recursive: true });
  writeFileSync(join(rt.runtime, "tmp", oldTicket, "scratch.txt"), "s");
  mkdirSync(join(rt.runtime, "worktrees", "w-orphan"), { recursive: true });
  writeFileSync(join(rt.runtime, "worktrees", "w-orphan", "left.md"), "orphan");
  // 不可删:未过期日志、活票 tmp、制品、业务文件
  writeFileSync(join(rt.runtime, "logs", "fresh.log"), "fresh\n");
  mkdirSync(join(rt.runtime, "tmp", liveTicket), { recursive: true });
  writeFileSync(join(rt.runtime, "tmp", liveTicket, "keep.txt"), "k");
  mkdirSync(join(home, "assets", "objects"), { recursive: true });
  writeFileSync(join(home, "assets", "objects", "report.txt"), "artifact");
  writeFileSync(join(home, "business.md"), "BUSINESS-MARKER\n"); // 未被忽略的业务文件

  const all = [
    "runtime/cache/junk.bin",
    "runtime/logs/old.log",
    `runtime/tmp/${oldTicket}/scratch.txt`,
    "runtime/worktrees/w-orphan/left.md",
    "runtime/logs/fresh.log",
    `runtime/tmp/${liveTicket}/keep.txt`,
    "assets/objects/report.txt",
    "business.md",
  ];
  const r = await call(engine, undefined, "POST", "/v1/admin/ignored-files/clean", { paths: all }, ADMIN);
  ok(r.status === 200, "⑥清理端点 200");
  const body = r.json();
  const deleted = body.deleted.map((d) => d.path);
  ok(
    deleted.includes("runtime/cache/junk.bin") &&
      deleted.includes("runtime/logs/old.log") &&
      deleted.includes(`runtime/tmp/${oldTicket}/scratch.txt`) &&
      deleted.includes("runtime/worktrees/w-orphan/left.md"),
    "⑥安全类被删(cache/过期日志/已终态 tmp/孤立无主)",
  );
  ok(
    !existsSync(join(rt.runtime, "cache", "junk.bin")) &&
      !existsSync(join(rt.runtime, "logs", "old.log")) &&
      !existsSync(join(rt.runtime, "tmp", oldTicket, "scratch.txt")) &&
      !existsSync(join(rt.runtime, "worktrees", "w-orphan", "left.md")),
    "⑥磁盘上确实删了安全项",
  );
  const rejected = body.rejected.map((x) => x.path);
  ok(
    rejected.includes("runtime/logs/fresh.log") &&
      rejected.includes(`runtime/tmp/${liveTicket}/keep.txt`) &&
      rejected.includes("assets/objects/report.txt") &&
      rejected.includes("business.md"),
    "⑥非安全项全拒(未过期日志/活票分区/制品/业务文件)",
  );
  ok(
    existsSync(join(rt.runtime, "logs", "fresh.log")) &&
      existsSync(join(rt.runtime, "tmp", liveTicket, "keep.txt")) &&
      existsSync(join(home, "assets", "objects", "report.txt")) &&
      readFileSync(join(home, "business.md"), "utf8").includes("BUSINESS-MARKER"),
    "⑥业务文件/未过期日志/活票分区原样不动",
  );
  engine.db.$client.close();
  console.log("⑥ 清理只删安全类,业务文件不动 ✓");
}

// ---- ⑦(附加)drift 端点:scan / patch 导出 / propose 转 MR 调 onPropose ----
{
  const home = join(sandbox, "p7");
  makeRepo(home);
  const engine = new Engine(home);
  writeFileSync(join(home, "config", "app.json"), "V3-MARKER\n");
  let proposed = null;
  const guard = createDriftGuard(
    { stateDir: home, emit: () => {} },
    {
      onPropose: (o) => {
        proposed = o;
        return { ok: true, branch: "cospi/drift/mr-1" };
      },
      mode: "local",
      intervalMs: 0,
      archiveDir: join(home, "runtime", "archive"),
    },
  );
  const scanR = await call(engine, guard, "POST", "/v1/admin/drift/scan", undefined, ADMIN);
  ok(scanR.status === 200 && scanR.json().drift === true, "⑦drift/scan 端点出巡检结果");
  const patchR = await call(engine, guard, "POST", "/v1/admin/drift/patch", undefined, ADMIN);
  ok(patchR.status === 200 && patchR.json().ok === true && patchR.json().patch.includes("+V3-MARKER"), "⑦drift/patch 端点导出可恢复补丁");
  const propR = await call(engine, guard, "POST", "/v1/admin/drift/propose", undefined, ADMIN);
  ok(propR.status === 200 && propR.json().ok === true && propR.json().branch === "cospi/drift/mr-1", "⑦drift/propose 调 onPropose 转 MR");
  ok(
    !!proposed &&
      proposed.ticket.startsWith("drift-") &&
      proposed.title.length > 0 &&
      proposed.patch.includes("+V3-MARKER") &&
      proposed.summary.length > 0 &&
      proposed.risk.length > 0 &&
      proposed.rollback.length > 0,
    "⑦onPropose 票面六字段齐(ticket/title/patch/summary/risk/rollback)",
  );
  const noDrift = join(sandbox, "p7b");
  makeRepo(noDrift);
  const guard2 = createDriftGuard({ stateDir: noDrift, emit: () => {} }, { onPropose: () => ({ ok: true, branch: "b" }), mode: "local", intervalMs: 0 });
  const r2 = guard2.exportPatch();
  ok(r2.ok === false && String(r2.reason).includes("无漂移"), "⑦clean 时 patch 导出明确 no-drift");
  engine.db.$client.close();
  console.log("⑦ drift 端点(scan/patch/propose) ✓");
}

rmSync(sandbox, { recursive: true, force: true });
// ---- ⑧ issue#38:缺省 prompt 模式绝不动工作树(只有 auto 才还原) ----
{
  const dir = join(sandbox, "p8");
  makeRepo(dir);
  const engine = stubEngine(dir);
  writeFileSync(join(dir, "config", "app.json"), "HALF-WRITTEN\n"); // 开发者写到一半的改动
  writeFileSync(join(dir, "draft.ts"), "export const wip = 1;\n");
  const guard = createDriftGuard(engine, {
    onPropose: () => ({ ok: true, branch: "cospi/drift/x" }),
    mode: "prompt", // 缺省模式
    intervalMs: 0,
    archiveDir: join(dir, "runtime", "archive"),
  });
  const r = guard.scan();
  const st = git(dir, ["status", "--porcelain"]);
  ok(r.drift === true && r.action === "prompted", "⑧prompt 模式出提案(prompted)");
  ok(r.restored === false, "⑧prompt 模式 restored=false(未还原工作树)");
  ok(st.includes("config/app.json") && st.includes("draft.ts"), "⑧扫描后 git status 仍有未提交改动(未被 reset)");
  ok(existsSync(join(dir, "draft.ts")) && readFileSync(join(dir, "config", "app.json"), "utf8").includes("HALF-WRITTEN"), "⑧写到一半的文件原样在场(修改+新增都没被删)");
  ok(guard.archiveList().length === 1, "⑧补丁仍入档(保底可用)");

  // 对照:auto 模式(显式无人值守)才允许还原 clean——归档校验成功后才动手
  const dir2 = join(sandbox, "p8b");
  makeRepo(dir2);
  const engine2 = stubEngine(dir2);
  writeFileSync(join(dir2, "config", "app.json"), "AUTO-MODE\n");
  const g2 = createDriftGuard(engine2, { onPropose: () => ({ ok: true, branch: "b" }), mode: "auto", intervalMs: 0, archiveDir: join(dir2, "runtime", "archive") });
  const r2 = g2.scan();
  ok(r2.restored === true && git(dir2, ["status", "--porcelain"]).trim() === "", "⑧对照:auto 模式归档校验后才还原 clean");
  console.log("⑧ 缺省 prompt 不动工作树;auto 才还原 ✓");
}

// ---- ⑨ issue#36:读口鉴权(chat scope 403)+ 路径校验(.. / symlink 逃逸)----
{
  const home = join(sandbox, "p9");
  makeRepo(home);
  mkdirSync(join(home, "runtime", "logs"), { recursive: true });
  writeFileSync(join(home, "runtime", "logs", "daemon.log"), "secret-ish line\n");
  const engine = new Engine(home);
  const guard = createDriftGuard({ stateDir: home, emit: () => {} }, { onPropose: () => ({ ok: false, reason: "x" }), mode: "local", intervalMs: 0 });
  const CHAT = { user: "mallory", scope: "chat" }; // 普通具名票面(非 admin/legacy)
  for (const p of ["/v1/admin/ignored-files", "/v1/admin/ignored-files/tail?path=runtime%2Flogs%2Fdaemon.log", "/v1/admin/ignored-files/download?path=runtime%2Flogs%2Fdaemon.log"]) {
    const r = await call(engine, guard, "GET", p, undefined, CHAT);
    ok(r.status === 403, `⑨chat 票面被拒(零内容泄漏):${p.split("?")[0]}`);
    ok(!r.raw.toString().includes("secret-ish"), `⑨${p.split("?")[0]} 响应不含文件内容`);
  }
  // 形状不合法(.. 段)与清单外路径:连 admin 也不给读
  const escape = await call(engine, guard, "GET", "/v1/admin/ignored-files/tail?path=runtime%2F..%2F..%2Fetc%2Fpasswd", undefined, ADMIN);
  ok(escape.status === 403 || escape.status === 404, `⑨".." 逃逸被拒:${escape.status}`);
  ok(!escape.raw.toString().includes("root:"), "⑨逃逸响应不回显文件内容");
  // symlink 逃逸:清单里那条链接指向工程根之外 → 即使 admin 也拒
  const outside = join(sandbox, "outside-secret.txt");
  writeFileSync(outside, "OUTSIDE-SECRET\n");
  const linkRel = join(home, "runtime", "logs", "link.log");
  symlinkSync(outside, linkRel);
  const via = await call(engine, guard, "GET", "/v1/admin/ignored-files/tail?path=runtime%2Flogs%2Flink.log", undefined, ADMIN);
  ok(via.status === 403 || via.status === 404, `⑨symlink 出根被拒(admin):${via.status}`);
  ok(!via.raw.toString().includes("OUTSIDE-SECRET"), "⑨symlink 逃逸不回显目标内容");
  engine.db.$client.close();
  console.log("⑨ 读口鉴权 + 路径校验(chat 403 / .. 与 symlink 拒)✓");
}

// ---- ⑩ issue#38:漂移转 MR 闭环(真 Engine + 真托管仓副本 → 进化票 + create_mr 入队)----
{
  const home = join(sandbox, "p10");
  makeRepo(home);
  // 真 origin + 真托管仓副本:proposeEvolution 只认 runtime/repos/<name> 下注册过的仓
  git(sandbox, ["init", "-q", "--bare", "-b", "main", join(sandbox, "o10.git")]);
  git(sandbox, ["clone", "-q", join(sandbox, "o10.git"), join(sandbox, "seed10")]);
  git(join(sandbox, "seed10"), ["checkout", "-q", "-b", "main"]);
  writeFileSync(join(sandbox, "seed10", "app.txt"), "line-a\n");
  git(join(sandbox, "seed10"), ["add", "-A"]);
  git(join(sandbox, "seed10"), ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-qm", "seed"]);
  git(join(sandbox, "seed10"), ["push", "-q", "origin", "main"]);

  const engine = new Engine(home);
  const rt = resolveRuntime(home);
  new RepoFs(new PathGuard({ home: rt.home, runtime: rt.runtime })).add("demo", join(sandbox, "o10.git"));
  const clone = join(rt.runtime, "repos", "demo");

  // 缺省接线 = 装配线上的 createDriftPropose(与 daemon 启动时同一实现);dir 指托管仓副本=托管态漂移
  writeFileSync(join(clone, "drift-edit.txt"), "DRIFT-EDIT\n");
  const guard = createDriftGuard(engine, { onPropose: createDriftPropose(engine, rt), mode: "prompt", intervalMs: 0, dir: clone, archiveDir: join(rt.runtime, "archive") });
  const r = guard.scan();
  ok(r.drift === true && r.proposal?.ok === true, `⑩托管仓副本的漂移能转 MR:${JSON.stringify(r.proposal)}`);
  const t = engine.listTickets().find((x) => x.repo === "demo");
  ok(!!t, "⑩自动为该漂移建了进化票(绑定托管仓)");
  ok(t?.exec_hint === "external", "⑩进化票 exec_hint=external(不给本地 worker 自派自审)");
  const mr = engine.db.$client.prepare("SELECT kind, payload FROM effects WHERE kind='create_mr'").all();
  ok(mr.length === 1 && String(mr[0].payload).includes("drift-edit.txt"), "⑩create_mr 效果入队(闭环不再空转)");
  // issue#61 验收①:硬闸全过后隔离分支真推到 origin(create_mr 请求的 head 分支在远端存在)。
  const remoteHeads = execFileSync("git", ["ls-remote", join(sandbox, "o10.git"), "refs/heads/cospi/evolve/*"], { encoding: "utf8" }).trim();
  ok(remoteHeads.includes("cospi/evolve/"), `⑩隔离分支已推送 origin(${remoteHeads.split("\n")[0]?.slice(0, 60)})`);
  const pushState = JSON.parse(String(mr[0].payload)).push_state;
  ok(pushState?.pushed === true && pushState?.head_exists === true, "⑩create_mr 载荷带 push_state/head_exists 语义");

  // 资产树(非托管仓副本)的漂移:诚实拒绝,不编一个 proposeEvolution 认不出的假票号
  writeFileSync(join(home, "notes.md"), "ASSET-DRIFT\n");
  const homeGuard = createDriftGuard(engine, { onPropose: createDriftPropose(engine, rt), mode: "prompt", intervalMs: 0, dir: home, archiveDir: join(rt.runtime, "archive") });
  const rejected = homeGuard.propose();
  ok(rejected.ok === false && rejected.reason.includes("不是托管仓副本"), `⑩资产树漂移诚实拒绝:${rejected.reason}`);
  engine.db.$client.close();
  console.log("⑩ 漂移转 MR 闭环(建票 + create_mr 入队)✓");
}

// ---- ⑪(issue#46)补丁/事件摘要里的凭据面:整段抑制 + 拒绝给全文 ----
{
  const dir = join(sandbox, "p11");
  makeRepo(dir);
  // 特征层:被跟踪的配置文件被改出明文密钥(.env 系列不进 fullPatch,但内联 key 一样带得出来)
  writeFileSync(join(dir, "config", "app.json"), '{"key":"Bearer sk-aaaaaaaaaaaaaaaaaaaaaa"}\n');
  const engine = stubEngine(dir);
  let proposed = 0;
  const guard = createDriftGuard(engine, {
    onPropose: () => {
      proposed++;
      return { ok: true, branch: "x" };
    },
    mode: "auto", // 连"无人值守自动清理"也不许把带凭据的补丁归档/回推
    intervalMs: 0,
    archiveDir: join(dir, "runtime", "archive"),
  });
  const r = guard.scan();
  const ev = engine.events.find((e) => e.type === "asset.drift" && e.data.phase === "detected");
  ok(r.drift === true && r.action === "kept" && r.archived === false && r.restored === false, "⑪含凭据面=不归档/不还原/不提案(fail-closed 保留原状)");
  ok(!JSON.stringify(ev.data).includes("sk-aaaaaaaaaaaaaaaaaaaaaa"), "⑪asset.drift 事件不含明文密钥(整段抑制)");
  ok(ev.data.redacted === true && ev.data.diff.includes("已抑制") && !ev.data.diff.includes("+"), "⑪摘要只留抑制说明,不留 diff 正文");
  ok(ev.data.files.map((f) => f.path).includes("config/app.json"), "⑪变更文件清单照给(抑制不等于漏报)");
  const ex = guard.exportPatch();
  ok(ex.ok === false && ex.redacted === true && !ex.reason.includes("sk-aaaaaaaaaaaaaaaaaaaaaa"), "⑪exportPatch 拒绝给全文(原因也不回显原值)");
  ok(guard.archiveList().length === 0, "⑪带凭据的补丁不入档(归档不是漏秘钥的后门)");
  ok(proposed === 0 && guard.propose().ok === false, "⑪带凭据的补丁不转 MR");
  const stillDirty = git(dir, ["status", "--porcelain"]);
  ok(stillDirty.includes("config/app.json") && readFileSync(join(dir, "config", "app.json"), "utf8").includes("Bearer"), "⑪fail-closed 只拦出口,工作树改动原样保留");

  // 名单层:名单外的凭据形态只有已知名单认得——证明闸门真接上了 engine.vault
  const dir2 = join(sandbox, "p11b");
  makeRepo(dir2);
  writeFileSync(join(dir2, "config", "app.json"), "NOTE-Qv7xZk3mHw9Rt2Yb4Nc6Vd8F\n");
  const engine2 = new Engine(dir2);
  engine2.vault.clear();
  engine2.vault.add("Qv7xZk3mHw9Rt2Yb4Nc6Vd8F");
  const guard2 = createDriftGuard(engine2, { onPropose: () => ({ ok: true, branch: "x" }), mode: "prompt", intervalMs: 0, archiveDir: join(dir2, "runtime", "archive") });
  const scan2 = guard2.scan();
  ok(scan2.snapshot.redacted === true && !scan2.snapshot.diff.includes("Qv7xZk3mHw9Rt2Yb4Nc6Vd8F"), "⑪已知名单里的凭据同样抑制(不只按形态猜)");
  const patchR = await call(engine2, guard2, "POST", "/v1/admin/drift/patch", undefined, ADMIN);
  ok(patchR.status === 200 && patchR.json().ok === false && !patchR.raw.includes("Qv7xZk3mHw9Rt2Yb4Nc6Vd8F"), "⑪drift/patch 端点不回显名单内凭据");
  engine2.db.$client.close();

  // 对照(非目标:归档能力不许被清空):无凭据面时补丁原样可导、可 apply
  const dir3 = join(sandbox, "p11c");
  makeRepo(dir3);
  writeFileSync(join(dir3, "config", "app.json"), "CLEAN-MARKER\n");
  const engine3 = stubEngine(dir3);
  const guard3 = createDriftGuard(engine3, { onPropose: () => ({ ok: false, reason: "x" }), mode: "prompt", intervalMs: 0, archiveDir: join(dir3, "runtime", "archive") });
  const ex3 = guard3.exportPatch();
  ok(ex3.ok === true && ex3.patch.includes("+CLEAN-MARKER"), "⑪对照:干净补丁仍原样可导(闸门不伤归档)");
  console.log("⑪ 补丁/事件摘要的凭据面整段抑制 + 拒绝全文 ✓");
}

// ---- ⑫(issue#88)漂移巡检严格吃 .gitignore:被忽略变更不进清单/事件,ignored-files 面照旧 ----
{
  // ⑫a node_modules/构建产物变更(含「被跟踪但仍命中 .gitignore」的误提交形态)+ 一处真代码变更:
  //     漂移清单与 asset.drift 事件只含真变更;全量补丁照旧收(还原要逐字可恢复);ignored-files 面照旧列被忽略文件。
  const dir = join(sandbox, "p12");
  makeRepo(dir);
  mkdirSync(join(dir, "node_modules", "lib"), { recursive: true });
  mkdirSync(join(dir, "assets", "objects"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "lib", "x.js"), "OLD-NM\n");
  writeFileSync(join(dir, "assets", "objects", "out.js"), "OLD-BUILD\n");
  git(dir, ["add", "-f", "node_modules/lib/x.js", "assets/objects/out.js"]); // 误提交:被跟踪但仍命中 .gitignore
  git(dir, ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-qm", "deps committed"]);
  writeFileSync(join(dir, "config", "app.json"), "REAL-CHANGE-MARKER\n"); // 真代码变更
  writeFileSync(join(dir, "note.md"), "NEW-FILE-MARKER\n"); // 未被忽略的新增(要报)
  writeFileSync(join(dir, "node_modules", "lib", "x.js"), "NM-NOISE-MARKER\n"); // node_modules 变更(跟踪后仍命中忽略)
  writeFileSync(join(dir, "node_modules", "lib", "y.js"), "NM-NOISE-MARKER\n"); // node_modules 未跟踪新增(本就被忽略)
  writeFileSync(join(dir, "assets", "objects", "out.js"), "BUILD-NOISE-MARKER\n"); // 构建产物变更
  writeFileSync(join(dir, "assets", "objects", "gen.js"), "BUILD-NOISE-MARKER\n"); // 构建产物未跟踪新增(本就被忽略)

  const engine = stubEngine(dir);
  const guard = createDriftGuard(engine, { onPropose: () => ({ ok: false, reason: "未接线" }), mode: "local", intervalMs: 0 });
  const r = guard.scan();
  ok(r.drift === true, "⑫真变更照常检出漂移");
  const paths = r.snapshot.files.map((f) => f.path).sort();
  ok(paths.join() === "config/app.json,note.md", "⑫漂移清单只含真变更(node_modules/构建产物变更被 .gitignore 吃掉)");
  const ev = engine.events.find((e) => e.type === "asset.drift" && e.data.phase === "detected");
  ok(ev.data.files.map((f) => f.path).sort().join() === "config/app.json,note.md", "⑫asset.drift 事件清单同步干净");
  ok(!JSON.stringify(ev.data).includes("NOISE") && ev.data.diff.includes("+REAL-CHANGE-MARKER") && ev.data.diff.includes("+NEW-FILE-MARKER"), "⑫事件数据零 ignored 噪音、真变更内容照给(下游不收噪音)");
  const ex = guard.exportPatch();
  ok(ex.ok === true && ex.patch.includes("+NM-NOISE-MARKER") && ex.patch.includes("+BUILD-NOISE-MARKER"), "⑫全量补丁照旧收被忽略变更(还原逐字可恢复,清单口径不减保底面)");
  const listing = enumerateIgnored(resolveRuntime(dir), {});
  const listed = listing.files.map((f) => f.path);
  ok(listed.includes("node_modules/lib/y.js") && listed.includes("assets/objects/gen.js"), "⑫ignored-files 管理面照旧列被忽略文件(node_modules 照旧在列,职责不变,零回归)");
  console.log("⑫ node_modules/构建产物变更不进漂移清单/事件 ✓");
}
{
  // ⑫b 嵌套 .gitignore:命中子目录忽略规则的跟踪变更同样不进清单/事件
  const dir = join(sandbox, "p12b");
  makeRepo(dir);
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "sub", "gen.js"), "OLD\n");
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-qm", "gen committed"]);
  writeFileSync(join(dir, "sub", ".gitignore"), "gen.js\n"); // 嵌套 .gitignore(仅子目录生效)
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-qm", "nested ignore committed"]);
  writeFileSync(join(dir, "sub", "gen.js"), "NESTED-NOISE-MARKER\n");
  writeFileSync(join(dir, "config", "app.json"), "REAL-B-MARKER\n");

  const engine = stubEngine(dir);
  const guard = createDriftGuard(engine, { onPropose: () => ({ ok: false, reason: "未接线" }), mode: "local", intervalMs: 0 });
  const r = guard.scan();
  ok(r.snapshot.files.map((f) => f.path).join() === "config/app.json", "⑫嵌套 .gitignore 命中的变更不进清单");
  const ev = engine.events.find((e) => e.type === "asset.drift" && e.data.phase === "detected");
  ok(!JSON.stringify(ev.data).includes("NESTED-NOISE") && ev.data.diff.includes("+REAL-B-MARKER"), "⑫嵌套 .gitignore 命中的变更不进事件数据");
  console.log("⑫ 嵌套 .gitignore 实测 ✓");
}
{
  // ⑫c .git/info/exclude:排除文件命中的跟踪变更同样不进清单/事件
  const dir = join(sandbox, "p12c");
  makeRepo(dir);
  writeFileSync(join(dir, "scratch.js"), "OLD\n");
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-qm", "scratch committed"]);
  appendFileSync(join(dir, ".git", "info", "exclude"), "scratch.js\n"); // .git/info/exclude 仓内排除
  writeFileSync(join(dir, "scratch.js"), "EXCLUDE-NOISE-MARKER\n");
  writeFileSync(join(dir, "config", "app.json"), "REAL-C-MARKER\n");

  const engine = stubEngine(dir);
  const guard = createDriftGuard(engine, { onPropose: () => ({ ok: false, reason: "未接线" }), mode: "local", intervalMs: 0 });
  const r = guard.scan();
  ok(r.snapshot.files.map((f) => f.path).join() === "config/app.json", "⑫.git/info/exclude 命中的变更不进清单");
  const ev = engine.events.find((e) => e.type === "asset.drift" && e.data.phase === "detected");
  ok(!JSON.stringify(ev.data).includes("EXCLUDE-NOISE") && ev.data.diff.includes("+REAL-C-MARKER"), "⑫.git/info/exclude 命中的变更不进事件数据");
  console.log("⑫ .git/info/exclude 实测 ✓");
}

rmSync(sandbox, { recursive: true, force: true });
if (failures) {
  console.error(`drift-test: ${failures} 项失败`);
  process.exit(1);
}
console.log("drift-test: OK");
