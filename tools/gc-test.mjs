// issue#23 验收:GC 归档全量(diff HEAD 含 staged/二进制 + 未跟踪含二进制/symlink)可逐字节找回;
// diff/归档失败 fail-closed 留目录;无回调不盲删;failed 票默认留续跑;重入幂等;git worktree remove 保元数据一致。
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PathGuard, finalizeTicket, ensureRuntime, readArchive } from "../packages/core/src/paths.ts";

const sandbox = mkdtempSync(join(tmpdir(), "cospi-gc-"));
const home = join(sandbox, "workspace");
const guard = new PathGuard({ home });
ensureRuntime(guard);
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
const archive = new Map();

function mkPlainRepo(id) {
  const dir = guard.workspacePath(id);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "v1\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

// ① 全量归档逐字节找回:staged / unstaged / untracked / 二进制 / symlink,linked worktree 回收保 git 元数据一致
{
  const seed = join(sandbox, "seed");
  mkdirSync(seed);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  git(seed, "config", "user.email", "t@t");
  git(seed, "config", "user.name", "t");
  writeFileSync(join(seed, "tracked.txt"), "base\n");
  writeFileSync(join(seed, "staged2.txt"), "旧\n");
  const binV1 = Buffer.from([1, 2, 3, 0, 255, 128, 7]);
  const binV2 = Buffer.from([9, 8, 0, 7, 255, 1, 2, 3, 4, 5]);
  const stagedBin = Buffer.from([0, 254, 253, 10, 20, 30, 40, 50, 60, 70, 80]);
  writeFileSync(join(seed, "bin.dat"), binV1);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  const wt = guard.workspacePath("tkt1");
  mkdirSync(dirname(wt), { recursive: true });
  git(seed, "worktree", "add", "-q", "-b", "gc/tkt1", wt);
  writeFileSync(join(wt, "tracked.txt"), "unstaged-内容\n"); // unstaged 文本
  writeFileSync(join(wt, "bin.dat"), binV2); // unstaged 二进制
  writeFileSync(join(wt, "staged.txt"), "staged-新\n"); // staged 新文本
  writeFileSync(join(wt, "staged2.txt"), "改成新\n"); // staged 改文本
  writeFileSync(join(wt, "staged-bin.bin"), stagedBin); // staged 新二进制
  git(wt, "add", "staged.txt", "staged2.txt", "staged-bin.bin");
  const noteText = "# 未跟踪笔记\n内容\n";
  writeFileSync(join(wt, "new-note.md"), noteText);
  const blob = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  writeFileSync(join(wt, "blob.bin"), blob);
  symlinkSync("tracked.txt", join(wt, "link.txt"));
  mkdirSync(guard.tmpPath("tkt1"), { recursive: true, mode: 0o700 });
  writeFileSync(join(guard.tmpPath("tkt1"), "scratch"), "tmp");

  const r1 = finalizeTicket(guard, "tkt1", { exportPatch: (patch, id) => archive.set(`gc/${id}.patch`, patch) });
  assert.deepEqual({ kept: r1.kept, removed: r1.worktreeRemoved, exported: r1.patchExported }, { kept: false, removed: true, exported: true }, "正常路径:全量归档后回收");
  assert.ok(r1.tmpDeleted && !existsSync(guard.tmpPath("tkt1")), "tmp 终态即删");
  assert.ok(!existsSync(wt) && !existsSync(join(seed, ".git", "worktrees", "tkt1")), "git worktree remove:目录与注册一致");
  assert.ok(!git(seed, "worktree", "list").includes("tkt1"), "worktree 列表无残留");
  assert.equal(git(seed, "branch", "--list", "gc/tkt1").trim(), "gc/tkt1", "工单分支保留");

  const text = archive.get("gc/tkt1.patch");
  assert.ok(text.includes("unstaged-内容") && text.includes("GIT binary patch"), "diff HEAD 含 unstaged 文本 + 二进制补丁");
  assert.ok(text.includes("staged-新") && text.includes("改成新"), "staged 改动在 diff HEAD 里(不再漏)");
  const parsed = readArchive(text);
  assert.equal(parsed.ticket, "tkt1", "归档带票号");
  const byPath = new Map(parsed.files.map((f) => [f.path, f]));
  assert.equal(byPath.size, 3, "未跟踪清单 = new-note.md + blob.bin + link.txt");
  assert.equal(byPath.get("new-note.md").data.toString("utf8"), noteText, "未跟踪文本逐字节找回");
  assert.deepEqual(byPath.get("blob.bin").data, blob, "未跟踪二进制逐字节找回");
  assert.equal(byPath.get("link.txt").link, true, "symlink 记链接形态");
  assert.equal(byPath.get("link.txt").data.toString("utf8"), "tracked.txt", "symlink 目标找回");
  assert.ok(!byPath.has("staged.txt"), "staged 文件已跟踪,在 diff 不在未跟踪清单");

  // 端到端恢复:clone → git apply --binary → 未跟踪文件放回 → 与原改动面逐字节一致
  const rec = join(sandbox, "recover");
  execFileSync("git", ["clone", "-q", seed, rec]);
  const patchFile = join(sandbox, "restore.patch");
  writeFileSync(patchFile, parsed.diff);
  git(rec, "apply", "--binary", patchFile);
  for (const f of parsed.files) {
    const dest = join(rec, ...f.path.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    if (f.link) symlinkSync(f.data.toString("utf8"), dest);
    else writeFileSync(dest, f.data);
  }
  assert.equal(readFileSync(join(rec, "tracked.txt"), "utf8"), "unstaged-内容\n", "unstaged 找回");
  assert.deepEqual(readFileSync(join(rec, "bin.dat")), binV2, "tracked 二进制改后内容找回(GIT binary patch)");
  assert.equal(readFileSync(join(rec, "staged.txt"), "utf8"), "staged-新\n", "staged 新文件找回");
  assert.equal(readFileSync(join(rec, "staged2.txt"), "utf8"), "改成新\n", "staged 修改找回");
  assert.deepEqual(readFileSync(join(rec, "staged-bin.bin")), stagedBin, "staged 二进制找回");
  assert.equal(readFileSync(join(rec, "new-note.md"), "utf8"), noteText, "untracked 文本找回");
  assert.deepEqual(readFileSync(join(rec, "blob.bin")), blob, "untracked 二进制找回");
  assert.equal(readlinkSync(join(rec, "link.txt")), "tracked.txt", "symlink 找回");
  console.log("① 全量归档逐字节找回(staged/unstaged/untracked/二进制/symlink)✓");
}

// ② diff 失败 fail-closed:留目录 + tmp 即删 + 跨"重启"重入重试成功
{
  const wt2 = mkPlainRepo("tkt2");
  writeFileSync(join(wt2, "a.txt"), "v2-未提交\n");
  mkdirSync(guard.tmpPath("tkt2"), { recursive: true, mode: 0o700 });
  writeFileSync(join(guard.tmpPath("tkt2"), "scratch"), "tmp");
  const r2 = finalizeTicket(guard, "tkt2", { diffPatch: () => { throw new Error("diff 炸了"); }, exportPatch: () => {} });
  assert.ok(r2.kept && !r2.worktreeRemoved && existsSync(wt2), "diff 失败必须 fail-closed 留目录");
  assert.equal(r2.patchExported, false, "没收到 patch 不能标已导出");
  assert.ok(r2.tmpDeleted && !existsSync(guard.tmpPath("tkt2")), "tmp 终态即删(不变量)");
  assert.ok(/保留/.test(r2.reason ?? ""), `kept 必须带原因:${r2.reason}`);
  const r2b = finalizeTicket(new PathGuard({ home }), "tkt2", { exportPatch: (p, id) => archive.set(`gc/${id}.patch`, p) });
  assert.deepEqual({ kept: r2b.kept, removed: r2b.worktreeRemoved, exported: r2b.patchExported }, { kept: false, removed: true, exported: true }, "跨重启(guard 换新)重入重试成功");
  assert.ok((archive.get("gc/tkt2.patch") ?? "").includes("v2-未提交"), "重试导出的 patch 取得回改动");
  console.log("② diff 失败 fail-closed(留目录 / tmp 即删 / 跨重启可重试)✓");
}

// ③ 归档失败 / 无回调:有改动绝不盲删;干净树快乐路径不变
{
  const wt3 = mkPlainRepo("tkt3");
  writeFileSync(join(wt3, "a.txt"), "v2-未提交\n");
  const r3 = finalizeTicket(guard, "tkt3", { exportPatch: () => { throw new Error("落库失败"); } });
  assert.ok(r3.kept && !r3.worktreeRemoved && existsSync(wt3) && !r3.patchExported, "归档落库失败必须留目录");
  const r3b = finalizeTicket(guard, "tkt3", {});
  assert.ok(r3b.kept && existsSync(wt3), "有改动但无 exportPatch 回调:不盲删");
  assert.ok(/exportPatch/.test(r3b.reason ?? ""), `原因指明缺回调:${r3b.reason}`);
  const got = new Map();
  const r3c = finalizeTicket(guard, "tkt3", { exportPatch: (p, id) => got.set(id, p) });
  assert.ok(!r3c.kept && r3c.worktreeRemoved && r3c.patchExported && got.has("tkt3"), "补上回调即回收;patchExported 只在回调确实收到 patch 时为真");
  const wt4 = mkPlainRepo("tkt4");
  const r4 = finalizeTicket(guard, "tkt4", {});
  assert.deepEqual({ kept: r4.kept, removed: r4.worktreeRemoved, exported: r4.patchExported }, { kept: false, removed: true, exported: false }, "干净 worktree 照常回收,无 patch 不标已导出");
  console.log("③ 归档失败/无回调 fail-closed;干净树快乐路径不变 ✓");
}

// ④ failed 票默认留脏续跑;ended 与 retainFailed=false 才回收;重入幂等
{
  const wt5 = mkPlainRepo("tkt5");
  writeFileSync(join(wt5, "a.txt"), "v3-失败留脏\n");
  mkdirSync(guard.tmpPath("tkt5"), { recursive: true, mode: 0o700 });
  writeFileSync(join(guard.tmpPath("tkt5"), "scratch"), "tmp");
  const r5 = finalizeTicket(guard, "tkt5", { stage: "failed", exportPatch: () => {} });
  assert.ok(r5.kept && !r5.worktreeRemoved && existsSync(wt5), "failed 票默认留脏续跑");
  assert.ok(/续跑/.test(r5.reason ?? ""), `原因说明续跑:${r5.reason}`);
  assert.ok(r5.tmpDeleted, "failed 留脏也删 tmp(终态 tmp 即删)");
  const r5again = finalizeTicket(guard, "tkt5", { stage: "failed", exportPatch: () => {} });
  assert.ok(r5again.kept && existsSync(wt5), "重入幂等:failed 票一直留着,不误删");
  const r5end = finalizeTicket(guard, "tkt5", { stage: "ended", exportPatch: (p, id) => archive.set(`gc/${id}.patch`, p) });
  assert.ok(!r5end.kept && r5end.worktreeRemoved, "ended 票照常回收");
  const wt6 = mkPlainRepo("tkt6");
  writeFileSync(join(wt6, "a.txt"), "v4-可回收\n");
  const r6 = finalizeTicket(guard, "tkt6", { stage: "failed", retainFailed: false, exportPatch: (p, id) => archive.set(`gc/${id}.patch`, p) });
  assert.ok(!r6.kept && r6.worktreeRemoved, "retainFailed=false:failed 票显式回收");
  const r6again = finalizeTicket(guard, "tkt6", { stage: "failed" });
  assert.ok(!r6again.tmpDeleted && !r6again.worktreeRemoved && !r6again.kept, "回收后重入幂等:全 false 不抛");
  console.log("④ failed 保留策略 + 重入幂等 ✓");
}

// ⑤ git 缺失 / 非 git 目录:整棵树当内容入档,绝不盲删
{
  const wt7 = mkPlainRepo("tkt7");
  writeFileSync(join(wt7, "a.txt"), "v5-全树入档\n");
  const blob = Buffer.from([7, 7, 0, 7]);
  writeFileSync(join(wt7, "untracked.bin"), blob);
  const got7 = new Map();
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  const r7 = finalizeTicket(guard, "tkt7", { exportPatch: (p, id) => got7.set(id, p) });
  process.env.PATH = savedPath;
  assert.ok(!r7.kept && r7.worktreeRemoved, "内容能全量入档就能回收");
  const m7 = new Map(readArchive(got7.get("tkt7")).files.map((f) => [f.path, f]));
  assert.equal(m7.get("a.txt").data.toString("utf8"), "v5-全树入档\n", "git 不可用时整棵树入档,内容不丢");
  assert.deepEqual(m7.get("untracked.bin").data, blob, "二进制照收");
  assert.ok(![...m7.keys()].some((p) => p.split("/").includes(".git")), ".git 不入档");
  const wt8 = guard.workspacePath("tkt8");
  mkdirSync(wt8, { recursive: true });
  writeFileSync(join(wt8, "only.txt"), "纯目录\n");
  const got8 = new Map();
  const r8 = finalizeTicket(guard, "tkt8", { exportPatch: (p, id) => got8.set(id, p) });
  assert.ok(!r8.kept && r8.worktreeRemoved && readArchive(got8.get("tkt8")).files[0].data.toString("utf8") === "纯目录\n", "非 git 目录也全量入档后回收");
  console.log("⑤ git 缺失/非 git 树:全树入档绝不盲删 ✓");
}

rmSync(sandbox, { recursive: true, force: true });
console.log("gc-test: OK");
