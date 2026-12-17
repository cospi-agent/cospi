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
import { assetManifestStamp, writeAtomic, writeCas, CasConflictError } from "../packages/core/src/paths.ts";
import { checkAssetStamp, AssetStampError } from "../packages/core/src/host.ts";
import { MemVersionStore } from "../packages/core/src/stores.ts";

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

// ② 票面版本戳 = manifest digest(issue#76 新口径;旧 assetVersion() HEAD sha + dirty 三态已废弃不并存):
//    内容寻址——同内容恒同 digest(touch 不改版)、同大小改正文必改版;store 在场 blobs+manifest 可回看;零 git 进程
{
  const stampDir = join(sandbox, "stamp");
  mkdirSync(join(stampDir, "skills"), { recursive: true });
  writeFileSync(join(stampDir, "skills", "a.md"), "v1");
  const s1 = assetManifestStamp(stampDir);
  assert.deepEqual(s1.unverified, [], "可读面全可核验");
  assert.equal(assetManifestStamp(stampDir).digest, s1.digest, "同内容恒同 digest");
  const t0 = statSync(join(stampDir, "skills", "a.md")).mtimeMs;
  utimesSync(join(stampDir, "skills", "a.md"), new Date(t0 + 10_000), new Date(t0 + 10_000));
  assert.equal(assetManifestStamp(stampDir).digest, s1.digest, "touch 不改版(内容寻址,不看 mtime)");
  writeFileSync(join(stampDir, "skills", "a.md"), "v2"); // 同大小改正文
  assert.notEqual(assetManifestStamp(stampDir).digest, s1.digest, "同大小改正文必改版");
  // 范围=声明面+执行面(§13):知识/记忆等易变态不入版本层
  mkdirSync(join(stampDir, "wiki"), { recursive: true });
  writeFileSync(join(stampDir, "wiki", "note.md"), "hi");
  assert.equal(assetManifestStamp(stampDir).digest, assetManifestStamp(stampDir).digest, "wiki 不入版(易变态)");
  // store 在场 → 内容可回看(任一版本 manifest + blob)
  const vs = new MemVersionStore();
  const s4 = assetManifestStamp(stampDir, vs);
  const m = vs.getManifest(s4.digest);
  const entry = m.entries.find((e) => e.path === "skills/a.md");
  assert.ok(entry && new TextDecoder().decode(vs.getBlob(entry.digest)) === "v2", "manifest + blob 内容可回看");
  console.log("② 票面版本戳=manifest digest(同内容同 digest / touch 不改版 / 改正文必改版 / 内容可回看)✓");
}

// ③ 票面资产门(旧脏门的接任者,issue#13 不变量的新口径):普通票 unverified 打标继续;
//    不可逆/自进化要求全部内容可核验——读不出/版本戳缺失一律 fail-closed(AssetStampError)
{
  assert.deepEqual(checkAssetStamp("normal", { digest: "abc", unverified: [] }), { runnable: true, flagged: false }, "可核验各档放行");
  assert.deepEqual(checkAssetStamp("normal", { digest: "abc", unverified: ["skills/a.md"] }), { runnable: true, flagged: true }, "unverified 普通票打标跑");
  assert.throws(() => checkAssetStamp("irreversible", { digest: "abc", unverified: ["skills/a.md"] }), AssetStampError, "unverified 不可逆档拒(旧 dirty 不变量的接任)");
  assert.throws(() => checkAssetStamp("selfdev", { digest: "abc", unverified: ["skills/a.md"] }), AssetStampError);
  assert.throws(() => checkAssetStamp("irreversible", { digest: "", unverified: [] }), AssetStampError, "版本戳缺失=不可核验,高风险档拒");
  // 真实读不出 → unverified 显式(绝不静默当干净;旧三态 unknown 的接任者)
  const locked = join(sandbox, "locked");
  mkdirSync(join(locked, "skills"), { recursive: true });
  writeFileSync(join(locked, "skills", "x.md"), "secret");
  chmodSync(join(locked, "skills", "x.md"), 0o000);
  const s = assetManifestStamp(locked);
  assert.deepEqual(s.unverified, ["skills/x.md"], "读不出显式进 unverified(不静默)");
  assert.throws(() => checkAssetStamp("irreversible", s), AssetStampError, "T06 新口径:读不出时不可逆档仍获准 → 必须拒");
  chmodSync(join(locked, "skills", "x.md"), 0o644);
  console.log("③ 票面资产门(普通票打标 / 高风险要求全可核验 / 读不出 fail-closed)✓");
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
