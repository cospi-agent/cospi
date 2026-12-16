// issue#30 验收:fileVersion 内容 hash(touch 不改版 / 同大小改正文必改版 / unreadable 显式标记)、
// assetVersion SHA(packed-refs、linked worktree、git 缺失手读 .git)、dirty 三态闸(unknown 挡高风险档)、
// writeCas expected-SHA(冲突不落盘、并发写者同 expectedSha 恰一胜、崩溃残留锁回收)。
import assert from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileVersion, loadResources } from "../packages/core/src/catalog.ts";
import { assetVersion, checkDirtyGate, ticketAssetStamp, writeAtomic, writeCas, CasConflictError, DirtyGateError } from "../packages/core/src/paths.ts";

const sandbox = mkdtempSync(join(tmpdir(), "cospi-version-"));
const workspaceRoot = resolve(".");
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

// ① fileVersion = 内容 hash:touch 不改版;同大小改正文必改版;读不出 → "unreadable" 显式标记
{
  const assets = join(sandbox, "assets");
  mkdirSync(join(assets, "skills"), { recursive: true });
  const skill = join(assets, "skills", "a.md");
  writeFileSync(skill, "# alpha\nAAAA\n");
  const v1 = loadResources(assets).skills[0].version;
  assert.equal(v1, fileVersion(skill), "catalog version = fileVersion(内容 hash)");
  const st = statSync(skill);
  utimesSync(skill, new Date(st.atimeMs + 3_600_000), new Date(st.mtimeMs + 3_600_000)); // 只改 mtime
  assert.equal(loadResources(assets).skills[0].version, v1, "touch 不改版(T07)");
  writeFileSync(skill, "# alpha\nBBBB\n"); // 同大小改正文
  const v2 = fileVersion(skill);
  assert.notEqual(v2, v1, "同大小改正文必改版");
  assert.equal(v2.length, 12, "短 hex 形态保持");
  assert.equal(fileVersion(join(sandbox, "missing.md")), "unreadable", "缺失文件 → unreadable 显式标记");
  if (process.getuid?.() !== 0) {
    chmodSync(skill, 0o000);
    assert.equal(fileVersion(skill), "unreadable", "不可读文件 → unreadable(不是 mtime hash)");
    chmodSync(skill, 0o644);
  }
  console.log("① fileVersion 内容 hash(touch 不改版 / 同大小改正文必改版 / unreadable)✓");
}

const repo = join(sandbox, "repo");
mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "main", repo]);
git(repo, "config", "user.email", "t@t");
git(repo, "config", "user.name", "t");
writeFileSync(join(repo, "f.txt"), "v1\n");
git(repo, "add", "-A");
git(repo, "commit", "-q", "-m", "base");
execFileSync("git", ["-C", repo, "pack-refs", "--all", "--prune"]); // loose refs 清光,只留 packed-refs
const head = git(repo, "rev-parse", "HEAD").trim().slice(0, 12);

// ② assetVersion SHA:packed-refs、linked worktree(gitdir:/commondir 间接)、git 缺失手读 .git
{
  const vRepo = assetVersion(repo);
  assert.equal(vRepo.sha, head, "packed-refs 下 SHA 正确");
  assert.deepEqual([vRepo.state, vRepo.dirty], ["clean", false], "干净树可验证 clean");
  const wt = join(sandbox, "wt");
  git(repo, "worktree", "add", "-q", "-b", "topic", wt); // .git 是文件(gitdir: 间接)
  const headWt = git(wt, "rev-parse", "HEAD").trim().slice(0, 12);
  const vWt = assetVersion(wt);
  assert.equal(vWt.sha, headWt, "linked worktree SHA 正确");
  assert.equal(vWt.state, "clean");
  writeFileSync(join(wt, "f.txt"), "v2\n");
  assert.equal(assetVersion(wt).state, "dirty", "worktree 改动可核验为 dirty");
  // git 缺失:手读 .git 仍得 SHA,但状态必须 unknown(不可核验,绝不当干净)
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  const vNoGitRepo = assetVersion(repo);
  const vNoGitWt = assetVersion(wt);
  process.env.PATH = savedPath;
  assert.equal(vNoGitRepo.sha, head, "git 缺失时手读 packed-refs 仍得 SHA");
  assert.equal(vNoGitWt.sha, headWt, "git 缺失时手读 gitdir:/commondir 间接仍得 SHA");
  assert.equal(vNoGitRepo.state, "unknown", "git 缺失 → unknown");
  console.log("② assetVersion SHA(packed-refs / linked worktree / git 缺失手读)✓");
}

// ③ dirty 闸三态:normal 打标跑;irreversible/selfdev 只收可验证 clean;unknown 拒(T06 回归)
{
  const cleanVer = { sha: "abc", dirty: false, state: "clean" };
  const dirtyVer = { sha: "abc", dirty: true, state: "dirty" };
  const unknownVer = { sha: "(no-git)", dirty: false, state: "unknown" };
  assert.deepEqual(checkDirtyGate(cleanVer, "irreversible"), { runnable: true, flagged: false }, "可验证 clean 各档放行");
  assert.deepEqual(checkDirtyGate(dirtyVer, "normal"), { runnable: true, flagged: true }, "dirty 普通票打标跑");
  assert.throws(() => checkDirtyGate(dirtyVer, "irreversible"), DirtyGateError, "dirty 不可逆档拒(既有不变量)");
  assert.throws(() => checkDirtyGate(dirtyVer, "selfdev"), DirtyGateError);
  assert.deepEqual(checkDirtyGate(unknownVer, "normal"), { runnable: true, flagged: true }, "unknown 普通票打标跑");
  assert.throws(() => checkDirtyGate(unknownVer, "irreversible"), DirtyGateError, "unknown 不可逆档拒(只接受可验证 clean)");
  assert.throws(() => checkDirtyGate(unknownVer, "selfdev"), DirtyGateError);
  assert.deepEqual(checkDirtyGate({ sha: "x", dirty: false }, "irreversible"), { runnable: true, flagged: false }, "旧形态(无 state)对象按 dirty 兼容");
  const plain = join(sandbox, "plain");
  mkdirSync(plain);
  const vPlain = assetVersion(plain);
  assert.equal(vPlain.state, "unknown", "无 git 目录 → unknown");
  assert.throws(() => checkDirtyGate(vPlain, "irreversible"), DirtyGateError, "T06:无 git 时不可逆档仍获准 → 必须拒");
  assert.deepEqual(ticketAssetStamp(unknownVer), { assetSha: "(no-git)", assetDirty: false, assetState: "unknown" }, "票面带三态");
  console.log("③ dirty 闸三态(normal 打标跑 / 高风险只收 clean / unknown 拒)✓");
}

// ④ writeCas:expected-SHA 校验、冲突绝不落盘、崩溃残留锁回收
{
  const cfg = join(sandbox, "cfg.json");
  const shaV1 = writeCas(cfg, "v1", null);
  assert.equal(shaV1, createHash("sha256").update("v1").digest("hex"), "返回新内容全 sha256(可作下次 expectedSha)");
  assert.equal(readFileSync(cfg, "utf8"), "v1");
  const shaV2 = writeCas(cfg, "v2", shaV1);
  assert.notEqual(shaV2, shaV1, "内容变则 sha 变");
  assert.throws(() => writeCas(cfg, "v3", shaV1), CasConflictError, "旧 expectedSha 必须冲突");
  assert.throws(() => writeCas(cfg, "v3", null), CasConflictError, "已存在当不存在写必须冲突");
  assert.equal(readFileSync(cfg, "utf8"), "v2", "冲突写绝不落盘");
  rmSync(cfg);
  assert.throws(() => writeCas(cfg, "v3", shaV2), CasConflictError, "文件不在却期待 sha 必须冲突");
  assert.ok(!existsSync(cfg), "冲突写不创建文件");
  const legacy = join(sandbox, "legacy.json");
  writeAtomic(legacy, "legacy");
  assert.equal(readFileSync(legacy, "utf8"), "legacy", "writeAtomic 原语行为不动");
  mkdirSync(`${cfg}.lock`); // 崩溃残留锁:超龄回收后可写
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${cfg}.lock`, old, old);
  assert.equal(readFileSync((writeCas(cfg, "v3", null), cfg), "utf8"), "v3", "超龄锁当崩溃残留回收后可写");
  console.log("④ writeCas expected-SHA(冲突不落盘 / 残留锁回收)✓");
}

// ⑤ 并发单胜:两个进程同一 expectedSha,恰一个成功
{
  const RACER_BYTES = 8 * 1024 * 1024;
  const racer = join(sandbox, "racer.json");
  const pre = writeCas(racer, "base", null);
  const pathsUrl = new URL("../packages/core/src/paths.ts", import.meta.url).href;
  const writer = join(sandbox, "writer.mjs");
  writeFileSync(
    writer,
    [
      'import { existsSync } from "node:fs";',
      `import { writeCas, CasConflictError } from ${JSON.stringify(pathsUrl)};`,
      "const [path, expected, start] = process.argv.slice(2);",
      `const payload = "r".repeat(${RACER_BYTES});`,
      "while (!existsSync(start)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);",
      "try {",
      '  console.log("WIN " + writeCas(path, payload, expected === "-" ? null : expected));',
      "} catch (e) {",
      "  if (e instanceof CasConflictError) {",
      '    console.log("CONFLICT " + e.actual);',
      "    process.exitCode = 3;",
      "  } else {",
      "    console.error(String(e));",
      "    process.exitCode = 9;",
      "  }",
      "}",
    ].join("\n"),
  );
  const start = join(sandbox, "start.flag");
  const runWriter = () =>
    new Promise((res) => {
      const p = spawn(process.execPath, [writer, racer, pre, start], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => res({ code, out }));
    });
  const pending = [runWriter(), runWriter()];
  await new Promise((r) => setTimeout(r, 400)); // 两个写者都卡在屏障
  writeFileSync(start, "go");
  const results = await Promise.all(pending);
  const wins = results.filter((r) => r.out.startsWith("WIN"));
  const conflicts = results.filter((r) => r.out.startsWith("CONFLICT"));
  assert.equal(wins.length, 1, `并发同 expectedSha 只能一个成功:${JSON.stringify(results.map((r) => r.out.slice(0, 30)))}`);
  assert.equal(conflicts.length, 1, `另一个必须 CasConflictError:${JSON.stringify(results.map((r) => r.out.slice(0, 30)))}`);
  assert.ok(wins[0].out.includes(createHash("sha256").update("r".repeat(RACER_BYTES)).digest("hex")), "胜者返回新 sha");
  assert.equal(readFileSync(racer, "utf8").length, RACER_BYTES, "胜者内容落盘");
  console.log("⑤ writeCas 并发单胜(两进程同 expectedSha)✓");
}

// ⑥ issue#56 发布面:版本号单一真源——各包 package.json 版本必须一致;LICENSE 一致;v* tag 与包版本一致。
{
  const pkgDir = join(workspaceRoot, "packages");
  const pkgs = readdirSync(pkgDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const versions = new Map();
  for (const d of pkgs) {
    const p = JSON.parse(readFileSync(join(pkgDir, d.name, "package.json"), "utf8"));
    if (p.version) versions.set(p.name, p.version);
    assert.equal(p.license, "MIT", `${p.name} license 须 MIT(与 LICENSE 一致)`);
  }
  const uniq = new Set(versions.values());
  assert.equal(uniq.size, 1, `包版本必须单一真源: ${[...versions.entries()].map(([n, v]) => `${n}@${v}`).join(", ")}`);
  const version = [...uniq][0];
  const root = JSON.parse(readFileSync(join(workspaceRoot, "package.json"), "utf8"));
  assert.equal(root.private, true, "根包不发布(private)");
  const tag = process.env.GITHUB_REF_NAME ?? "";
  if (tag.startsWith("v")) {
    // 发布语义:npm=数字 semver(锁步);GitHub Release/tag=日期名 vYYYY.MM.DD[.N]。二者各自合法即可。
    const dateTag = /^v\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(tag);
    assert.ok(tag === `v${version}` || dateTag, `v* tag 须为 v<包版本> 或 v<日期>(tag=${tag},包=${version})`);
    console.log(`⑥ 发布面:tag ${tag}(包版本 ${version}) ✓`);
  } else {
    console.log(`⑥ 发布面:版本单一真源 ${version}(非 tag 运行,tag 核对留待发布流水线)✓`);
  }
}

rmSync(sandbox, { recursive: true, force: true });
console.log("version-test: OK");
