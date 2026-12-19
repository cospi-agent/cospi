// issue#72 验收:cospi upgrade 六步流水线(多包锁步 / --dry-run 计划预览 / 停服快照 / 受管文件重放 /
// 试跑验活 / 失败自动回滚,命令失败仍非零退出)+ issue#73 锁版(精确版本 / overrides / lockfile 四层一致,
// doctor 对单包漂移与 lockfile 缺失/改动报错)。
// 用发布态 tarball(npm pack 产物)与本地 @cospi scope 假 registry 模拟 0.4.0 → 0.4.1 → 0.4.2(坏版)升级:
// @cospi/* 全走本地 registry(不出真实 registry),第三方依赖走 npm 缓存 + 官方 registry。
// 用法: node tools/upgrade-test.mjs [--keep]
import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const box = mkdtempSync(join(tmpdir(), "cospi-upgrade-test-"));
const keep = process.argv.includes("--keep");
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
// stdin=ignore:子进程读 stdin 必须拿 EOF(管道口挂着不给数据会把交互确认挂到超时)。
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", timeout: 900_000, stdio: ["ignore", "pipe", "pipe"], ...opts });
const tail = (s, n = 260) => String(s ?? "").trim().replace(/\s+/g, " ").slice(-n);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const jsonOut = (stdout) => JSON.parse(String(stdout).trim().split("\n").at(-1) ?? "{}");

// ---------- ① 发布产物:webview 静态面 + build-packages 暂存 → 三个版本集(旧/新/坏)各打一套 npm pack tarball ----------
if (!existsSync(join(repo, "packages", "webview", "web"))) {
  const wv = sh("pnpm", ["--filter", "@cospi/webview", "build"], { cwd: repo, timeout: 900_000 });
  ok(wv.status === 0, `webview 静态面构建(${tail(wv.stderr)})`);
}
const build = sh("node", ["tools/build-packages.mjs"], { cwd: repo, timeout: 900_000 });
ok(build.status === 0, `build-packages 暂存产物(${tail(build.stderr)})`);
// issue#133:magpie-plugin 暂存面必须无 main/exports(否则被当 OpenCode 插件调用)且 agent 入口纯 JS。
const magpieStage = "/tmp/cospi-publish/cospi-magpie-plugin";
const magpieManifest = JSON.parse(readFileSync(join(magpieStage, "package.json"), "utf8"));
ok(
  !("exports" in magpieManifest) && !("main" in magpieManifest) && magpieManifest.magpie?.agent === "./dist/agent.js",
  "magpie-plugin 暂存清单无 exports/main 且 magpie.agent=./dist/agent.js",
);
const magpieCheck = sh(process.execPath, ["--check", join(magpieStage, "dist", "agent.js")]);
ok(magpieCheck.status === 0, `magpie-plugin 暂存 dist/agent.js 纯 JS 语法(${tail(magpieCheck.stderr)})`);

const OLD = "0.4.0";
const NEW = "0.4.1";
const BAD = "0.4.2"; // 坏版:健康探针版本身份撒谎 + builtin 插件内容漂移(专打验活与受管回滚)

const MIGRATION = [
  '// issue#72 测试迁移钩子(随包 migrations/):按序跑、幂等、回滚不重跑——只落一个标记行。',
  'import { appendFileSync } from "node:fs";',
  "export default function run({ home, from, to }) {",
  '  appendFileSync(home + "/migration-marker.txt", `${from ?? "none"}=>${to}\\n`);',
  "}",
  "",
].join("\n");

/** 每个版本集:改写版本 + @cospi/* 依赖区间 → 同版本(mutation 注入迁移/坏版夹具)。 */
function stageSet(version, mutate) {
  const dest = join(box, `stage-${version}`);
  cpSync("/tmp/cospi-publish", dest, { recursive: true });
  for (const dir of readdirSync(dest)) {
    const mp = join(dest, dir, "package.json");
    const m = JSON.parse(readFileSync(mp, "utf8"));
    m.version = version;
    for (const sec of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const k of Object.keys(m[sec] ?? {})) if (k.startsWith("@cospi/")) m[sec][k] = version;
    }
    mutate?.(dest, dir, m);
    writeFileSync(mp, JSON.stringify(m, null, 2) + "\n");
  }
  return dest;
}

function packSet(stageDir, version) {
  const out = join(box, `pack-${version}`);
  mkdirSync(out, { recursive: true });
  const items = [];
  for (const dir of readdirSync(stageDir)) {
    const m = JSON.parse(readFileSync(join(stageDir, dir, "package.json"), "utf8"));
    const r = sh("npm", ["pack", "--silent", "--pack-destination", out], { cwd: join(stageDir, dir) });
    const tgz = (r.stdout || "").trim().split("\n").pop();
    assert.ok(r.status === 0 && tgz?.endsWith(".tgz"), `npm pack ${m.name}@${version}(${tail(r.stderr)})`);
    items.push({ name: m.name, version, manifest: m, path: join(out, tgz) });
  }
  return items;
}

// 旧集(0.4.0)原样;新集(0.4.1)注入迁移钩子;坏集(0.4.2)再叠 health 身份撒谎 + builtin 内容漂移。
const injectMigration = (dest, dir, m) => {
  if (dir !== "cospi-cli") return;
  mkdirSync(join(dest, dir, "migrations"), { recursive: true });
  writeFileSync(join(dest, dir, "migrations", "0001-upgrade-test.mjs"), MIGRATION);
  m.files = [...new Set([...(m.files ?? []), "migrations"])];
};
const stageOld = stageSet(OLD, null);
const stageNew = stageSet(NEW, injectMigration);
const stageBad = stageSet(BAD, (dest, dir, m) => {
  injectMigration(dest, dir, m);
  if (dir === "cospi-modelgw") {
    // 坏版:health 回报假版本 → 升级试跑的「版本身份探针」必须拦下并自动回滚。
    // health 路由在 fetch 装配面(app.ts,#74):找含 version 回报点的那份 dist 产物打补丁。
    const candidates = ["app.js", "server.js"].map((f) => join(dest, dir, "dist", f)).filter(existsSync);
    const p = candidates.find((f) => readFileSync(f, "utf8").includes("version: deps.version"));
    assert.ok(p, "夹具前提:编译产物含 version 回报点(编译形制变了要同步改夹具)");
    writeFileSync(p, readFileSync(p, "utf8").replace("version: deps.version", 'version: "9.9.9-broken"'));
  }
  if (dir === "cospi-cli") {
    appendFileSync(join(dest, dir, "builtin", "webapp.ts"), "// 坏版内置内容(升级试跑失败后必须被回滚)\n");
  }
});
const entries = [...packSet(stageOld, OLD), ...packSet(stageNew, NEW), ...packSet(stageBad, BAD)];
ok(entries.length === 30, `三个版本集各 10 包 npm pack 产物(${entries.length})`);

// ---------- ② 本地 @cospi scope registry(独立进程!)----------
// 测试本体大量用 spawnSync 跑 CLI/npm:registry 若与测试同进程,事件循环被堵死、一个请求都应答不了,
// npm 只会 FETCH_ERROR 无限重试(release-smoke 同款教训)——所以 registry 活在自己的进程里。
const registryProc = spawn(process.execPath, [join(repo, "tools", "fixtures", "upgrade-registry.mjs"), box, NEW], { stdio: ["ignore", "pipe", "pipe"] });
const registryUrl = await new Promise((res, rej) => {
  const timer = setTimeout(() => rej(new Error("本地 registry 30s 未就绪")), 30_000);
  registryProc.stdout.on("data", (c) => {
    const m = String(c).match(/PORT (\d+)/);
    if (m) {
      clearTimeout(timer);
      res(`http://127.0.0.1:${m[1]}/`);
    }
  });
  registryProc.on("exit", (code) => rej(new Error(`本地 registry 提前退出:${code}`)));
});

// ---------- ③ 工程:cospi create → 精确旧版本 + .npmrc scope registry → 装 0.4.0 ----------
const home = join(box, "ws");
const cliSrc = join(repo, "packages", "cli", "src", "main.ts");
const env = { ...process.env, COSPI_HOME: "" };
const create = sh(process.execPath, [cliSrc, "create", home, "--pm", "npm", "--no-install"], { cwd: repo, env });
ok(create.status === 0 && existsSync(join(home, "cospi.json")), `cospi create 工程(${tail(create.stderr)})`);

const pkgPath = join(home, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
pkg.dependencies["@cospi/core"] = OLD;
pkg.devDependencies["@cospi/cli"] = OLD;
pkg.devDependencies["@cospi/magpie-plugin"] = OLD; // 可选包同锁步(issue#72 验收点)
pkg.overrides = Object.fromEntries(
  ["core", "cli", "magpie-plugin", "channel", "plugin", "modelgw", "repofs", "kernel", "router", "webview"].map((p) => [`@cospi/${p}`, OLD]),
);
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
// issue#157:"旧仓"含旧默认 `*→*` 通配 grants.json → 升级计划/结果须显式告警(不静默),且不自动改写用户授权。
writeFileSync(
  join(home, "config", "grants.json"),
  JSON.stringify({ version: 1, grants: [{ subject: "*", resource_id: "*", level: "use", note: "旧默认放行基线" }], groups: [] }, null, 2) + "\n",
);
// .npmrc:@cospi scope 指本地 registry(其余第三方照走官方源);save-exact + 关审计噪声。
writeFileSync(join(home, ".npmrc"), `save-exact=true\n@cospi:registry=${registryUrl}\naudit=false\nfund=false\nprogress=false\nprefer-offline=true\nfetch-retries=2\nfetch-retry-maxtimeout=10000\nfetch-timeout=120000\n`);
// gw.json:独立端口(与本机既有 daemon 不撞口)。
const gwPath = join(home, "gw.json");
const gw = JSON.parse(readFileSync(gwPath, "utf8"));
gw.port = 34731;
writeFileSync(gwPath, JSON.stringify(gw, null, 2) + "\n");

const install = sh("npm", ["install", "--no-audit", "--no-fund"], { cwd: home, env, timeout: 900_000 });
ok(install.status === 0, `npm install 旧集 ${OLD}(${tail(install.stderr)})`);
ok(JSON.parse(readFileSync(join(home, "node_modules", "@cospi", "core", "package.json"), "utf8")).version === OLD, `实装 @cospi/core ${OLD}`);

// ---------- ④ 受管文件旧态模拟:旧版内置插件(带基线=升级应换新)+ 用户改写 AGENTS.md(升级应保留) ----------
const oldWebapp = '// 旧版内置插件(模拟 0.4.0 随包内容)\nexport default function setup(api) { api.log("old"); }\n';
writeFileSync(join(home, "plugins", "webapp.ts"), oldWebapp);
const managedPath = join(home, "config", "managed.json");
const managed = JSON.parse(readFileSync(managedPath, "utf8"));
managed.files["plugins/webapp.ts"] = sha256(oldWebapp);
writeFileSync(managedPath, JSON.stringify(managed, null, 2) + "\n");
const userAgents = "# 我的开发契约(用户稿)\n\n升级不得覆盖此文件。\n";
writeFileSync(join(home, "AGENTS.md"), userAgents);

const cliBin = join(home, "node_modules", "@cospi", "cli", "dist", "main.js");
ok(existsSync(cliBin), "发布态 CLI 入口在 dist/(非 src)");

// ---------- ⑤ daemon 在跑 → --dry-run 只给计划:零写入、不启停 daemon ----------
const svc = sh(process.execPath, [cliBin, "service", "start"], { cwd: home, env, timeout: 120_000 });
ok(svc.status === 0, `旧版 daemon 启动(${tail(svc.stdout + svc.stderr)})`);
const health = () => fetch(`http://127.0.0.1:${gw.port}/admin/health`).then((r) => r.json()).catch(() => null);
let up = null;
for (let i = 0; i < 60 && !(up && up.ok); i++) {
  up = await health();
  await new Promise((r) => setTimeout(r, 500));
}
ok(up?.ok === true, `旧版 daemon health 就绪(${JSON.stringify(up)})`);
const pidBefore = readFileSync(join(home, "daemon.pid"), "utf8").trim();
const snapFiles = () => JSON.stringify({
  pkg: readFileSync(pkgPath, "utf8"),
  webapp: readFileSync(join(home, "plugins", "webapp.ts"), "utf8"),
  agents: readFileSync(join(home, "AGENTS.md"), "utf8"),
  managed: readFileSync(managedPath, "utf8"),
});
// lockfile 由 npm 规范化写出:回滚按字节复原后重装会重写它,故只比解析出来的版本面(语义等价)。
const lockVersions = () => {
  const l = JSON.parse(readFileSync(join(home, "package-lock.json"), "utf8"));
  return JSON.stringify(["core", "cli", "magpie-plugin"].map((p) => l.packages[`node_modules/@cospi/${p}`]?.version ?? null));
};
const before = snapFiles();
const beforeLock = lockVersions();

const dry = sh(process.execPath, [cliBin, "upgrade", "--dry-run", "--json"], { cwd: home, env, timeout: 300_000 });
const dryReport = jsonOut(dry.stdout);
ok(dry.status === 0 && dryReport.ok === true && dryReport.dryRun === true, `--dry-run 计划预览(${tail(dry.stdout + dry.stderr)})`);
ok(dryReport.to === NEW && dryReport.from === OLD, `计划版本 diff ${dryReport.from} → ${dryReport.to}`);
ok(dryReport.packages.length === 3 && dryReport.packages.every((p) => p.to === NEW), "计划覆盖全部 @cospi/*(含可选 magpie-plugin),锁步同版");
ok(dryReport.warnings?.some((w) => String(w).includes("grants.json") && String(w).includes("*→*")), `旧仓通配 grants.json 在计划里显式告警(不静默,issue#157): ${JSON.stringify(dryReport.warnings ?? [])}`);
ok(dryReport.managed.update.includes("plugins/webapp.ts") && dryReport.managed.kept.includes("AGENTS.md"), "计划点名:内置插件将换新 / 用户稿保留");
ok(snapFiles() === before && lockVersions() === beforeLock, "--dry-run 零写入(package.json/lockfile/受管文件不变)");
ok(readFileSync(join(home, "daemon.pid"), "utf8").trim() === pidBefore, "--dry-run 不启停 daemon(pid 未变)");
ok(!existsSync(join(home, "runtime", "upgrade-backups")), "--dry-run 不落升级快照");

// ---------- ⑥ 真升级 0.4.0 → 0.4.1:停服快照 → 锁步安装 → 受管重放 → 试跑验活 ----------
const upRun = sh(process.execPath, [cliBin, "upgrade", "--json", "--yes"], { cwd: home, env, timeout: 900_000 });
const rep = jsonOut(upRun.stdout);
ok(upRun.status === 0 && rep.ok === true, `升级 ${OLD} → ${NEW} 成功(${tail(upRun.stdout + upRun.stderr)})`);
ok(rep.warnings?.some((w) => String(w).includes("grants.json") && String(w).includes("*→*")), `升级结果显式告警旧仓通配 grants.json(issue#157): ${JSON.stringify(rep.warnings ?? [])}`);
ok(JSON.parse(readFileSync(join(home, "config", "grants.json"), "utf8")).grants.some((g) => g.subject === "*"), "升级不自动改写用户授权真源(仍为旧通配;提示用户 cospi grant 收紧)");
// 已收紧的 grants.json(无 `*→*` 通配)重放/预览后原样保留,且不再报通配告警
{
  const tightened = JSON.stringify({ version: 1, grants: [{ subject: "person:owner", resource_id: "*", level: "use" }], groups: [] }, null, 2) + "\n";
  writeFileSync(join(home, "config", "grants.json"), tightened);
  const dry2 = sh(process.execPath, [cliBin, "upgrade", "--dry-run", "--json"], { cwd: home, env, timeout: 300_000 });
  const rep2 = jsonOut(dry2.stdout);
  ok(dry2.status === 0 && rep2.ok === true, "已收紧 grants.json 的升级预览成功");
  ok(!(rep2.warnings ?? []).some((w) => String(w).includes("grants.json")), `已收紧 grants.json 不再报警告: ${JSON.stringify(rep2.warnings ?? [])}`);
  ok(readFileSync(join(home, "config", "grants.json"), "utf8") === tightened, "已收紧 grants.json 预览后原样保留(不静默改写)");
}
ok(rep.daemon.wasRunning === true && rep.daemon.restarted === true, "升级前 daemon 在跑:先停服后快照,完成后拉起新版");
const backups = readdirSync(join(home, "runtime", "upgrade-backups"));
ok(backups.some((f) => f.startsWith(`pre-${OLD}`)), `升级前快照落盘(${backups.join(", ")})——daemon 持 write.lock,能落盘即已停服`);

// 四层一致(issue#73):package.json 精确版本 / overrides / lockfile / node_modules
const pkg2 = JSON.parse(readFileSync(pkgPath, "utf8"));
const lock = JSON.parse(readFileSync(join(home, "package-lock.json"), "utf8"));
for (const n of ["@cospi/core", "@cospi/cli", "@cospi/magpie-plugin"]) {
  const spec = pkg2.dependencies[n] ?? pkg2.devDependencies[n];
  ok(spec === NEW, `${n} 声明 = ${NEW} 精确版本(实际 ${spec})`);
  ok(pkg2.overrides[n] === NEW, `${n} overrides = ${NEW}`);
  ok(lock.packages[`node_modules/${n}`]?.version === NEW, `${n} lockfile = ${NEW}`);
  ok(JSON.parse(readFileSync(join(home, "node_modules", ...n.split("/"), "package.json"), "utf8")).version === NEW, `${n} 实装 = ${NEW}`);
}
ok(!JSON.stringify(pkg2.dependencies).includes("^") && !JSON.stringify(pkg2.devDependencies).includes("^"), "升级后声明无范围符(issue#73)");
for (const p of ["channel", "plugin", "modelgw", "repofs", "kernel", "router", "webview"]) {
  const n = `@cospi/${p}`;
  ok(pkg2.overrides[n] === NEW && lock.packages[`node_modules/${n}`]?.version === NEW, `${n} 传递依赖锁死 ${NEW}(overrides+lockfile)`);
}

// 受管文件重放:旧版内置插件换新版;用户改写 AGENTS.md 原样保留并入 kept 报告
const newWebapp = readFileSync(join(home, "plugins", "webapp.ts"), "utf8");
ok(newWebapp !== oldWebapp && !newWebapp.includes("坏版内置内容"), "未改动的内置插件自动换新(builtin 新版)");
ok(rep.managed.update.includes("plugins/webapp.ts"), `重放报告 written 含 plugins/webapp.ts(${rep.managed.update.join(",")})`);
ok(readFileSync(join(home, "AGENTS.md"), "utf8") === userAgents, "用户改写的 AGENTS.md 原样保留");
ok(rep.managed.kept.includes("AGENTS.md"), "重放报告 kept 含 AGENTS.md");

// 迁移钩子:跑过一次 + 记账 + lastVersion
const marker = readFileSync(join(home, "migration-marker.txt"), "utf8").trim().split("\n");
ok(marker.length === 1 && marker[0].endsWith(`=>${NEW}`), `迁移钩子按序跑且只跑一次(${marker.join(" | ")})`);
const upRec = JSON.parse(readFileSync(join(home, "config", "upgrade.json"), "utf8"));
ok(upRec.migrations.includes("0001-upgrade-test.mjs") && upRec.lastVersion === NEW, `迁移记账 + lastVersion=${upRec.lastVersion}`);

// 试跑探针:版本身份 + deps + doctor + health(零模型)
ok(rep.probes.every((p) => p.ok), `试跑探针全过(${rep.probes.map((p) => `${p.name}:${p.ok ? "ok" : "✗"}`).join(" ")})`);
const health2 = await health();
ok(health2?.version === NEW, `新 daemon 版本身份 = ${NEW}(health 回报 ${health2?.version})`);
const doctor = () => sh(process.execPath, [cliBin, "doctor"], { cwd: home, env, timeout: 300_000 });
ok(doctor().status === 0, `升级后 doctor 无 error(${tail(doctor().stdout + doctor().stderr)})`);

// issue#76:升级流水线即 Deploy 层首个实现——激活留痕进 deploy_history(assets/components/config 三面)
const depDb = new DatabaseSync(join(home, "cospi.db"), { readOnly: true });
const depRows = () => depDb.prepare("SELECT * FROM deploy_history ORDER BY rowid DESC").all();
ok(depRows()[0].status === "activated" && JSON.parse(depRows()[0].components)["@cospi/core"] === NEW, `Deploy 留痕=activated,组件面锁步(${depRows()[0].status})`);

// upgrade status:锁步一致(只读体检面)
const st = jsonOut(sh(process.execPath, [cliBin, "upgrade", "status", "--json"], { cwd: home, env, timeout: 300_000 }).stdout);
ok(st.lockstep === true, `upgrade status 锁步一致(${st.lockstep})`);
ok(st.packages.every((p) => p.installed === NEW && p.spec === NEW), "status 报告声明/实装全为精确同版");

// ---------- ⑦ 坏版 0.4.2:试跑验活失败 → 自动回滚,命令仍非零 ----------
const beforeBad = snapFiles();
const beforeBadLock = lockVersions();
const badRun = sh(process.execPath, [cliBin, "upgrade", BAD, "--json", "--yes"], { cwd: home, env, timeout: 900_000 });
const repBad = jsonOut(badRun.stdout);
ok(badRun.status !== 0, `坏版升级退出码非 0(不掩盖失败,实际 ${badRun.status})`);
ok(repBad.rolledBack === true, `试跑失败自动回滚(${repBad.error})`);
ok(repBad.probes.some((p) => !p.ok), `失败点在试跑探针(${repBad.probes.map((p) => `${p.name}:${p.ok ? "ok" : "✗"}`).join(" ")})`);
ok(snapFiles() === beforeBad && lockVersions() === beforeBadLock, "回滚后 package.json/受管文件/基线账逐字节复原,lockfile 版本面复原");
for (const n of ["@cospi/core", "@cospi/cli", "@cospi/magpie-plugin"]) {
  ok(JSON.parse(readFileSync(join(home, "node_modules", ...n.split("/"), "package.json"), "utf8")).version === NEW, `回滚后 ${n} 实装 = ${NEW}`);
}
ok(readFileSync(join(home, "migration-marker.txt"), "utf8").trim().split("\n").length === 1, "回滚后迁移不重跑(标记仍单行)");
const health3 = await health();
ok(health3?.version === NEW, `旧版 daemon 恢复且身份 = ${NEW}(${health3?.version})`);
ok(repBad.rollbackProbes.every((p) => p.ok), `回滚后验活全过(${repBad.rollbackProbes.map((p) => `${p.name}:${p.ok ? "ok" : "✗"}`).join(" ")})`);
const backups2 = readdirSync(join(home, "runtime", "upgrade-backups"));
ok(backups2.some((f) => f.startsWith(`pre-${NEW}`)), `坏版升级前快照同样落盘(${backups2.join(", ")})`);
ok(depRows().some((r) => r.status === "failed" && /已 re-activate/.test(String(r.error ?? "")), "失败激活留痕写清回滚结果"));
ok(depRows().some((r) => r.status === "activated" && r.prev), "回滚=re-activate 上一版留痕(不撤销已发副作用)");
depDb.close();

// ---------- ⑧ issue#73:doctor 对单包漂移 / lockfile 改动 / lockfile 缺失报错 ----------
// (a) 只升单包:声明与实装错位 → 锁步不一致
pkg2.dependencies["@cospi/core"] = BAD;
pkg2.overrides["@cospi/core"] = BAD;
writeFileSync(pkgPath, JSON.stringify(pkg2, null, 2) + "\n");
const driftInstall = sh("npm", ["install", "--no-audit", "--no-fund"], { cwd: home, env, timeout: 900_000 });
ok(driftInstall.status === 0, `单包漂移装入 @cospi/core@${BAD}(${tail(driftInstall.stderr)})`);
const d1 = doctor();
ok(d1.status !== 0 && /锁步|声明不齐/.test(d1.stdout + d1.stderr), `单包漂移后 doctor 报错(${tail(d1.stdout + d1.stderr, 200)})`);
const d1Status = jsonOut(sh(process.execPath, [cliBin, "upgrade", "status", "--json"], { cwd: home, env, timeout: 300_000 }).stdout);
ok(d1Status.lockstep === false, "upgrade status 同步报锁步不齐");

// (b) lockfile 被改动 → doctor 报错(不静默重算)
const lockPath = join(home, "package-lock.json");
const lockBytes = readFileSync(lockPath);
const tampered = JSON.parse(lockBytes.toString("utf8"));
tampered.packages["node_modules/@cospi/core"].version = "9.9.9";
writeFileSync(lockPath, JSON.stringify(tampered, null, 2) + "\n");
const d2 = doctor();
ok(d2.status !== 0 && /lockfile/.test(d2.stdout + d2.stderr), `lockfile 被改动后 doctor 报错(${tail(d2.stdout + d2.stderr, 200)})`);

// (c) lockfile 缺失 → doctor 报错
rmSync(lockPath);
const d3 = doctor();
ok(d3.status !== 0 && /lockfile/.test(d3.stdout + d3.stderr), `lockfile 缺失后 doctor 报错(${tail(d3.stdout + d3.stderr, 200)})`);

// ---------- 收尾 ----------
sh(process.execPath, [cliBin, "stop"], { cwd: home, env, timeout: 60_000 });
registryProc.kill();

console.log(fails ? `upgrade-test: ${fails} 项失败` : "upgrade-test: 全链路 ✓");
if (fails) process.exitCode = 1;
if (!keep) rmSync(box, { recursive: true, force: true });
else console.log(`(夹具保留:${box})`);
