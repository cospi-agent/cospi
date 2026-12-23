#!/usr/bin/env node
// 单写者 + 真源优先守卫(授权面)。两条判据都是双向的,单向会把另一种故障测成绿:
//  ① 锁:锁空 = 正常执行;锁被**活着的** pid 持有 = 拒写(只测"拿不到锁会报错"会把"永远拒写"也测成绿);
//  ② 读:daemon 名册项在但服务不可达时,读取必须回退离线直写,并且**以真源为准**——
//     只读 SQLite 派生索引 = 可能比 config/grants.json 旧 ⇒ 会把"真源已收回的授权"读成"还在",
//     面板/CLI 于是显示"已收回"而运行时仍放行(#204 那条静默面)。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const REPO = new URL("..", import.meta.url).pathname;
const CLI = join(REPO, "packages/cli/src/main.ts");

// 资源面必须先有资源:悬空 grant 一律拒(CLI 与 daemon 同口径),所以演示资源随家目录一起造。
const TRUTH = JSON.stringify({
  version: 1,
  grants: [{ subject: "person:alice", resource_id: "skill:demo", level: "use", note: null }],
});

let failed = 0;

/** 造一个隔离的 state 目录:config/grants.json 有内容 = withGrants 必走 importGrantsText(写库)。 */
function newHome(lockHolder) {
  const home = mkdtempSync(join(tmpdir(), "cospi-grantlock-"));
  mkdirSync(join(home, "config"), { recursive: true });
  mkdirSync(join(home, "skills"), { recursive: true });
  writeFileSync(join(home, "skills", "demo.md"), "# demo\n\n演示资源:让 skill:demo 进 resource_catalog(悬空 grant 一律拒,所以要先有资源)。\n");
  writeFileSync(join(home, "config", "grants.json"), TRUTH);
  if (lockHolder !== undefined) writeFileSync(join(home, "write.lock"), String(lockHolder));
  return home;
}

/** 直跑 CLI(不经 shell):--dir 把 stateDir 钉在临时家里(避开 $HOME/.cospi)。 */
function run(home, args) {
  return spawnSync(process.execPath, [CLI, ...args, "--dir", home], { encoding: "utf8", env: { ...process.env, COSPI_HOME: home } });
}

// —— 1) 锁空:授权面正常执行(对照面,证明「拒写」不是无条件恒真)——————————
{
  const home = newHome();
  const r = run(home, ["grant", "list"]);
  if (r.status !== 0 || !r.stdout.includes("skill:demo")) {
    console.error(`FAIL 锁空时应正常列出授权: status=${r.status} out=${r.stdout.trim().slice(0, 120)} err=${r.stderr.trim().slice(0, 120)}`);
    failed++;
  }
  rmSync(home, { recursive: true, force: true });
}

// —— 2) 锁被活着的 pid 持有(= daemon 在跑):必须拒写并回非零 ————————————
{
  const home = newHome(process.pid); // 本进程 pid 必活 → 与 daemon 持锁同形态
  const r = run(home, ["grant", "list"]);
  const refused = r.stderr.includes("拒并发写同一库");
  if (r.status === 0 || !refused) {
    console.error(`FAIL 活着的写者持锁时必须拒写: status=${r.status} refused=${refused} err=${r.stderr.trim().slice(0, 160)}`);
    failed++;
  }
  rmSync(home, { recursive: true, force: true });
}

// —— 3) 陈旧锁(持有者已死):必须接管,不许把「没人写」当成「有别的写者」 ————
{
  const home = newHome(2 ** 22 - 1); // 越界 pid = 必不存在
  const r = run(home, ["grant", "list"]);
  if (r.status !== 0 || !r.stdout.includes("skill:demo")) {
    console.error(`FAIL 陈旧锁应被接管(不该拒写): status=${r.status} out=${r.stdout.trim().slice(0, 120)}`);
    failed++;
  }
  rmSync(home, { recursive: true, force: true });
}

// —— 4) daemon 名册项活着 + 服务不可达:回退离线直写(不挂死、不静默跳过)——————
{
  const home = mkdtempSync(join(tmpdir(), "cospi-grantdrift-"));
  mkdirSync(join(home, "config"), { recursive: true });
  mkdirSync(join(home, "skills"), { recursive: true });
  writeFileSync(join(home, "skills", "demo.md"), "# demo\n\n演示资源:让 skill:demo 进 resource_catalog(悬空 grant 一律拒,所以要先有资源)。\n");
  writeFileSync(join(home, "config", "grants.json"), TRUTH);
  writeFileSync(join(home, "daemon.pid"), String(process.pid)); // 名册项 = 活着的 pid,但那一端没有服务在听

  // 4a) 不可达 ⇒ 回退离线直写:必须写进去(不是"拒",也不是"跳过"),且回显成功形态
  const seed = run(home, ["grant", "add", "person:alice", "skill:demo", "--level", "use"]);
  if (seed.status !== 0 || !seed.stdout.includes("grant + person:alice")) {
    console.error(`FAIL 不可达时应回退离线直写(不得拒、不得静默跳过): status=${seed.status} out=${seed.stdout.trim().slice(0, 120)} err=${seed.stderr.trim().slice(0, 160)}`);
    failed++;
  }

  // 4b) 把真源改成"只留 skill:demo",派生索引里仍留着 mcp:ghost ⇒ 读必须以真源为准
  writeFileSync(join(home, "config", "grants.json"), JSON.stringify({ version: 1, grants: [{ subject: "person:bob", resource_id: "wiki:notes", level: "read", note: null }] }));
  const r = run(home, ["grant", "list"]);
  if (r.stdout.includes("skill:demo")) {
    console.error(`FAIL 真源已收回 skill:demo,列出的却仍是它(= 把真源↔派生索引的分叉读成"正常"): out=${r.stdout.trim().slice(0, 160)}`);
    failed++;
  }
  if (!r.stdout.includes("wiki:notes")) {
    console.error(`FAIL 真源里的 wiki:notes 授权必须列得出来(否则等于读取不看真源): out=${r.stdout.trim().slice(0, 160)}`);
    failed++;
  }
  rmSync(home, { recursive: true, force: true });
}

if (failed) {
  console.error(`grant-lock-test: ${failed} 处不符`);
  process.exit(1);
}
console.log("grant-lock-test: clean (4/4:空锁放行 · 活锁拒写 · 死锁接管 · 不可达回退+真源优先)");
