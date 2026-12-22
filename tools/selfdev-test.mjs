// M19 自我进化验收(§47 / 设计单 08):验证与回滚能力——L1 重放对照纯逻辑、L2 候选走 trigger
// 全链、L3 批统计、专项=隔离分支→回归→人工合并→单条 revert 可回滚→不可自改清单硬拦。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { replayCompare, replayStats, candidateDue, checkPatchPaths, decaySkills, capSkills } from "../packages/core/src/selfdev.ts";
import { chainNames, unresolvedChains, whitelistComplete } from "../packages/core/src/evolveperm.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

// ---- L1:重放对照纯逻辑("更好"的判定式) ----
ok(replayCompare({ completed: false, cost: 100 }, { completed: true, cost: 100 }).reason === "completed-fixed", "旧失败新完成→better");
ok(replayCompare({ completed: true, cost: 100 }, { completed: false, cost: 10 }).better === false, "完成回退一票否决(误判防线核心)");
ok(replayCompare({ completed: true, cost: 100, quality: 0.5 }, { completed: true, cost: 110, quality: 0.8 }).reason === "quality-up", "质量升(成本≤1.5×)→better");
ok(replayCompare({ completed: true, cost: 100 }, { completed: true, cost: 90 }).reason === "cost-down", "质量持平成本降≥5%→better");
ok(replayCompare({ completed: true, cost: 100, quality: 0.9 }, { completed: true, cost: 200, quality: 1.0 }).better === false, "成本暴涨(>1.5×)一票否决");
ok(replayCompare({ completed: false, cost: 100 }, { completed: false, cost: 50 }).reason === "no-signal", "双双失败再便宜也不算更好");
ok(replayCompare({ completed: true, cost: 100, quality: 0.8 }, { completed: true, cost: 100, quality: 0.6 }).reason === "quality-down", "质量降→否");
const stats = replayStats([
  { better: true, truthBetter: true },
  { better: true, truthBetter: false },
  { better: false, truthBetter: true },
]);
ok(stats.betterRate === 0.667 && stats.misjudgeRate === 0.5, "批统计:better 率+误判率");
ok(candidateDue(3, 3) && !candidateDue(4, 3) && !candidateDue(0, 3) && !candidateDue(3, 0), "候选时机=同类第 n 次(不打扰)");

// ---- L1:不可自改清单硬拦(五类+遗漏项精确边界) ----
const denied = [
  "packages/core/src/engine.ts",
  "packages/core/src/db.ts",
  "packages/core/src/selfdev.ts",
  "packages/core/src/principal.ts",
  "packages/core/src/grants.ts",
  "packages/core/src/perms.ts",
  "packages/core/src/schema.ts",
  "packages/core/src/paths.ts",
  "packages/core/src/subscription.ts",
  "packages/core/src/events.ts",
  "packages/core/src/catalog.ts",
  "packages/core/src/workview.ts",
  "packages/core/src/evolve.ts",
  "packages/core/src/drift.ts",
  "packages/core/src/runtime.ts",
  "packages/core/src/secrets.ts",
  "packages/modelgw/src/auth.ts",
  "packages/modelgw/src/oauth.ts",
  "packages/cli/src/routes.ts",
  "packages/cli/src/audit.ts",
  "packages/cli/src/lock.ts",
  "plugins/archive.ts",
  ".github/workflows/ci.yml",
  "tools/selfdev-test.mjs",
];
for (const p of denied) ok(checkPatchPaths([p]).ok === false, `硬拦 ${p}`);
ok(checkPatchPaths(["./packages/core/src/grants.ts", "packages/core/../core/src/perms.ts"]).ok === false, "路径规范化不能绕过(issue#29)");
ok(checkPatchPaths(["plugins/foo.ts", "docs/DESIGN.md", "packages/core/src/wiki.ts", "tools/knowledge-test.mjs"]).ok === true, "普通路径放行(plugins/docs/tools)");
const mix = checkPatchPaths(["plugins/foo.ts", "packages/core/src/db.ts", "README.md"]);
ok(!mix.ok && mix.violations.join() === "packages/core/src/db.ts", "混合 patch 只列违规路径(精确不扩大)");

// ---- L1:膨胀治理 ----
const dec = decaySkills([{ name: "fresh", lastHitTs: 900 }, { name: "stale", lastHitTs: 0 }], 1000, 500);
ok(dec.find((s) => s.name === "fresh").archived === false && dec.find((s) => s.name === "stale").archived === true, "命中衰减:长期不命中归档");
const cap = capSkills([{ name: "a", hits: 5 }, { name: "b", hits: 9 }, { name: "c", hits: 1 }], 2);
ok(cap.kept.join() === "b,a" && cap.archived.join() === "c", "库规模上限:留高命中");

// ---- L2:候选走 trigger 全链 ----
{
  const state = mkdtempSync(join(tmpdir(), "selfdev-l2-"));
  const engine = new Engine(state);
  for (let i = 1; i <= 3; i++) engine.addTrigger({ source: "watchdog", kind: "watch:stall", text: `stall #${i}`, key: `k${i}` });
  const r3 = engine.selfdevTick("watch:stall", 3);
  ok(r3.due && r3.count === 3, "同类第 3 次→候选提名");
  const ev = engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type='selfdev.candidate'").get();
  ok(ev.c === 1, "提名=域事件恰好一条(走 trigger 全链)");
  for (let i = 4; i <= 5; i++) engine.addTrigger({ source: "watchdog", kind: "watch:stall", text: `stall #${i}`, key: `k${i}` });
  ok(engine.selfdevTick("watch:stall", 3).due === false, "第 4/5 次不提名(不打扰)");
  engine.addTrigger({ source: "watchdog", kind: "watch:stall", text: "stall #6", key: "k6" });
  ok(engine.selfdevTick("watch:stall", 3).due === true, "第 6 次再次提名");
  ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM domain_events WHERE type='selfdev.candidate'").get().c === 2, "两次提名两条事件");
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}

// ---- 专项:模拟一次自我修改全链(真 git) ----
{
  const repo = mkdtempSync(join(tmpdir(), "selfdev-git-"));
  const git = (...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main"); // 显式定分支:CI runner 默认分支未必是 main
  // 基线:一个允许改的文件 + 一个不可自改的文件
  execFileSync("mkdir", ["-p", join(repo, "plugins"), join(repo, "packages/core/src")]);
  writeFileSync(join(repo, "plugins/foo.ts"), "export const foo = 1;\n");
  writeFileSync(join(repo, "packages/core/src/db.ts"), "// schema: 不可自改\n");
  git("add", "-A");
  git("commit", "-qm", "baseline");

  // ① 隔离分支上的候选:单条 commit
  git("checkout", "-qb", "cospi/selfdev/one");
  writeFileSync(join(repo, "plugins/foo.ts"), "export const foo = 2; // evolved\n");
  const guard1 = checkPatchPaths(["plugins/foo.ts"]);
  ok(guard1.ok, "候选 patch 过守卫(允许路径)");
  git("commit", "-qam", "selfdev: foo tweak");
  ok(git("rev-list", "--count", "HEAD").trim() === "2", "候选=隔离分支上单条 commit(可单独 revert)");
  // ② 回归(stand-in:守卫断言+语法检查即最小回归)后人工合并
  const regression = checkPatchPaths(["plugins/foo.ts"]).ok && readFileSync(join(repo, "plugins/foo.ts"), "utf8").includes("evolved");
  ok(regression, "合并前回归通过");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "cospi/selfdev/one", "-m", "human merge");
  ok(readFileSync(join(repo, "plugins/foo.ts"), "utf8").includes("evolved"), "人工合并落主干");
  // ③ 单条 revert 可回滚
  git("revert", "--no-edit", "HEAD^2"); // 回滚对象=候选那条 commit(merge 的第二父;合并提交不动)
  ok(readFileSync(join(repo, "plugins/foo.ts"), "utf8") === "export const foo = 1;\n", "单条 revert 精确回滚");
  // ④ 不可自改清单硬拦:db.ts 候选直接拒,不进分支
  git("checkout", "-qb", "cospi/selfdev/two");
  writeFileSync(join(repo, "packages/core/src/db.ts"), "// schema: 被偷改\n");
  const guard2 = checkPatchPaths(["packages/core/src/db.ts"]);
  ok(!guard2.ok && guard2.violations.join() === "packages/core/src/db.ts", "改不可自改清单内文件→硬拦(fail-closed)");
  ok(readFileSync(join(repo, "packages/core/src/db.ts"), "utf8").includes("被偷改") && git("rev-list", "--count", "HEAD").trim() === "4", "硬拦=不落 commit(改动留在工作区等人处置)");
  rmSync(repo, { recursive: true, force: true });
}


// ---- 链名完整性(#177 主链①② / #178 A2):0 命中链名 = 未验证,不作验收依据 ----
{
  const ROOT = [process.cwd()]; // 主仓 checkout = 解析根之一(相对 cwd,零网络);根按数组传(单串会被逐字符迭代)
  ok(chainNames("跑 tools/l3-replay.mjs 全绿").join() === "tools/l3-replay.mjs", "①带目录限定的链名可抽取");
  ok(chainNames("test:unit 0 命中").length === 0, "②裸词锚点不参与判定(写不出真仓锚点=不作依据)");
  ok(unresolvedChains("跑 tools/l3-replay-test.mjs", ROOT).join() === "tools/l3-replay-test.mjs", "③已删链名点名(l3-replay-test 实为 0 命中)");
  ok(unresolvedChains("跑 tools/l3-replay.mjs", ROOT).length === 0, "④实存链名不误拦(l3-replay.mjs 在,不该拦)");
  ok(unresolvedChains("tools/l3-replay-test.mjs", ROOT, ["tools/*"]).length === 0, "⑤合法空链名单豁免 ⇒ 只点名不拦");
  ok(whitelistComplete(null, ROOT) === false, "⑥未配白名单 = 提案制(缺省 fail-closed)");
  ok(whitelistComplete({ perm: "whitelist", chain: "0.6.14→0.7.1", snapshot: true, replay: "tools/l3-replay-test.mjs" }, ROOT) === false, "⑦回放链 0 命中 ⇒ 三件不齐 ⇒ 降级提案制");
  ok(whitelistComplete({ perm: "whitelist", chain: "0.6.14→0.7.1", snapshot: true, replay: "tools/l3-replay.mjs" }, ROOT) === true, "⑧三件齐 ⇒ 白名单(回放链可跑才算数)");
}

if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nselfdev-test: all green");
