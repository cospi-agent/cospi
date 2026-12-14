// repofs 集成验收(git-only 全链):临时 origin(bare)→ repo add → 两工单 worktree 各自提交
// → integrate stack(内容合并)→ --push 落 origin;冲突场景:同文件同行两侧修改 → 如实停在冲突条、
// 栈停在最后成功点;worktree 重入复用(崩溃续跑语义)。全程临时目录,CI 可跑(纯 git,不需 but)。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathGuard } from "../packages/core/src/index.ts";

const { RepoFs, ticketBranch } = await import(new URL("../packages/repofs/src/index.ts", import.meta.url).href);

function sh(dir, cmd, args) {
  return execFileSync(cmd, args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

const T = mkdtempSync(join(tmpdir(), "repofs-test-"));
try {
  // —— 种子 origin ——
  sh(T, "git", ["init", "-q", "--bare", "-b", "main", "o.git"]);
  const origin = join(T, "o.git");
  const seed = join(T, "seed");
  sh(T, "git", ["clone", "-q", origin, "seed"]);
  sh(seed, "git", ["-c", "user.name=s", "-c", "user.email=s@s", "checkout", "-q", "-b", "main"]);
  writeFileSync(join(seed, "a.txt"), "line-a\n");
  sh(seed, "git", ["add", "-A"]);
  sh(seed, "git", ["-c", "user.name=s", "-c", "user.email=s@s", "commit", "-qm", "init"]);
  sh(seed, "git", ["push", "-q", "origin", "main"]);

  const state = join(T, "state");
  const guard = new PathGuard({ home: state });
  const rfs = new RepoFs(guard);

  // —— add + worktree A/B ——
  const m = rfs.add("demo", origin);
  assert(m.default_branch === "main", "默认分支不是 main");
  const wtA = rfs.worktree("demo", "tkt_A");

  // 落点断言(#16 runtime 契约):clone → runtime/repos/,meta → runtime/repos.json,worktree 平铺 = guard.workspacePath;资产根不带旧三件
  assert(existsSync(join(state, "runtime", "repos", "demo", ".git")), "clone 应落 runtime/repos/<name>");
  assert(existsSync(join(state, "runtime", "repos.json")), "meta 应落 runtime/repos.json");
  assert(wtA === guard.workspacePath("tkt_A"), "worktree 应 = guard.workspacePath(ticket)(平铺)");
  assert(!existsSync(join(state, "repos")) && !existsSync(join(state, "worktrees")) && !existsSync(join(state, "repos.json")), "资产根不得出现 repos//worktrees//repos.json");
  writeFileSync(join(wtA, "featA.txt"), "A\n");
  assert(rfs.commitAll("tkt_A", "cospi: tkt_A") !== null, "A 无提交(应脏→提交)");
  assert(rfs.commitAll("tkt_A", "dup") === null, "重复提交应为 null");

  // 重入复用(续跑):同 ticket 第二次返回同路径且不报错
  const wtA2 = rfs.worktree("demo", "tkt_A");
  assert(wtA2 === wtA, "worktree 重入未复用");

  const wtB = rfs.worktree("demo", "tkt_B");
  writeFileSync(join(wtB, "featB.txt"), "B\n");
  rfs.commitAll("tkt_B", "cospi: tkt_B");

  const brs = rfs.branches("demo").map((b) => b.branch).sort();
  assert(JSON.stringify(brs) === JSON.stringify(["cospi/tkt_A", "cospi/tkt_B"]), "branches: " + brs);

  // session/.agentdir 不进 git(exclude 生效)
  writeFileSync(join(wtA, "session-probe.txt"), "x");
  mkdirSync(join(wtA, "session"), { recursive: true });
  writeFileSync(join(wtA, "session/s.jsonl"), "{}");
  writeFileSync(join(wtA, ".agentdir"), "x");
  rfs.commitAll("tkt_A", "probes");
  const tracked = sh(join(state, "runtime", "repos", "demo"), "git", ["ls-tree", "--name-only", "-r", ticketBranch("tkt_A")]);
  assert(!tracked.includes("session/"), "session/ 泄漏进分支");
  rmSync(join(wtA, "session"), { recursive: true, force: true });

  // —— stack 集成 + push ——
  const ws = join(state, "runtime", "repos", "demo");
  const res = rfs.integrate("demo", ["tkt_A", "tkt_B"], { push: true });
  assert(res.ok && res.merged.length === 2, "integrate: " + JSON.stringify(res));
  const remote = sh(T, "git", ["ls-remote", "--heads", origin]);
  assert(remote.includes("refs/heads/cospi/stack-demo"), "origin 无 stack 分支: " + remote);
  const stackTree = sh(ws, "git", ["ls-tree", "--name-only", "-r", "cospi/stack-demo"]);
  assert(stackTree.includes("featA.txt") && stackTree.includes("featB.txt"), "stack 内容缺文件: " + stackTree);
  assert(sh(ws, "git", ["rev-parse", "--abbrev-ref", "HEAD"]) === "main", "集成后未回主干");

  // —— 冲突场景:同文件同行不同内容 ——
  const wtC = rfs.worktree("demo", "tkt_C");
  writeFileSync(join(wtC, "a.txt"), "C-side\n");
  rfs.commitAll("tkt_C", "cospi: tkt_C");
  const wtD = rfs.worktree("demo", "tkt_D");
  writeFileSync(join(wtD, "a.txt"), "D-side\n");
  rfs.commitAll("tkt_D", "cospi: tkt_D");
  const bad = rfs.integrate("demo", ["tkt_C", "tkt_D"]);
  assert(!bad.ok && bad.conflict === "tkt_D", "冲突未如实报告: " + JSON.stringify(bad));
  assert(bad.merged.length === 1 && bad.merged[0] === "tkt_C", "栈未停在最后成功点: " + bad.merged);
  assert(sh(ws, "git", ["show", "cospi/stack-demo:a.txt"]).trim() === "C-side", "栈内容不对");

  // 未注册仓库→明确报错
  let threw = "";
  try {
    rfs.integrate("ghost", ["tkt_A"]);
  } catch (e) {
    threw = String(e.message ?? e);
  }
  assert(threw.includes("未注册"), "未注册仓库应报错: " + threw);

  console.log("REPOFS-OK(origin 回环:worktree/收口/重入/stack/push/冲突停留)");
} finally {
  rmSync(T, { recursive: true, force: true });
}
