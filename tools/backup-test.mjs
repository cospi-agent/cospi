// issue#42 验收:备份包的密钥面与运行树收口。四件事要钉住——
// ① .env 全家桶不进包,且 restore 报告点名要重新供给(不是"这里少一个文件"而是"引用解不开");
// ② 无 runtime/repos 的工程(create 出来的新工程常态)不许崩;
// ③ runtime 持久面(克隆仓/wiki)确实进包——整棵被排除等于备份残缺;
// ④ restore 先验哈希,篡改过=拒落位(fail-closed)。
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackup, restoreBackup, archiveContains } from "../packages/cli/src/backup.ts";
import { PathGuard, ensureRuntime } from "../packages/core/src/paths.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const SECRET = "sk-abcdefghijklmnopqrstuvwxyz012345";
const base = mkdtempSync(join(tmpdir(), "cospi-backup-test-"));

/** 造一个 create 形态的工程树:home 配置面 + runtime 三区。 */
function mkWorkspace(name, { repos = true } = {}) {
  const home = join(base, name);
  const guard = new PathGuard({ home });
  ensureRuntime(guard);
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "knowledge-source.json"), '{"sources":[]}\n');
  writeFileSync(join(home, "gw.json"), '{"default_alias":"m","aliases":{"m":{"key":"sk-aaaaaaaaaaaaaaaaaaaaaa"}}}\n');
  writeFileSync(join(home, ".env"), `OPENAI_API_KEY=${SECRET}\n`);
  writeFileSync(join(home, ".env.example"), "OPENAI_API_KEY=\n");
  writeFileSync(join(home, ".npmrc"), "//npm.example.com:_authToken=%s\n");
  if (repos) {
    mkdirSync(join(home, "runtime", "repos", "r1"), { recursive: true });
    writeFileSync(join(home, "runtime", "repos", "r1", "README.md"), "未推送的托管仓内容\n");
  }
  writeFileSync(join(home, "runtime", "wiki", "index.json"), "{}\n");
  writeFileSync(join(home, "runtime", "tmp", "scratch.txt"), "一次性残件\n");
  return { home, guard };
}

// ① + ③ 全树工程:.env 明文零残留,持久面一个不少
{
  const { home } = mkWorkspace("full");
  const tgz = join(base, "full.tgz");
  const m = createBackup(home, tgz);
  const paths = m.files.map((f) => f.path);
  assert.ok(!archiveContains(tgz, SECRET), "① 备份产物仍含 .env 明文");
  assert.ok(!archiveContains(tgz, "sk-aaaaaaaaaaaaaaaaaaaaaa"), "① 备份产物仍含 gw.json 内联密钥");
  assert.ok(!paths.some((p) => /\/\.env(\..+)?$/.test(p) && !/\.env\.(example|sample|template)$/.test(p)), `① 真实 .env 仍被打进包:${paths.filter((p) => p.includes(".env")).join(", ")}`);
  assert.ok(!paths.some((p) => p.endsWith(".npmrc")), "① .npmrc 仍被打进包");
  assert.ok(!paths.some((p) => /(^|\/)(tmp|cache|worktrees|sessions|logs|workers|session)\//.test(p)), `① 一次性/缓存区不该进包:${paths.filter((p) => /(tmp|cache|worktrees|sessions|logs|workers|session)\//.test(p)).join(", ")}`);
  assert.ok(paths.includes("runtime/repos/r1/README.md"), `③ 克隆仓内容没进包(整棵 runtime 树被排除):${paths.filter((p) => p.startsWith("runtime/")).slice(0, 4).join(", ") || "(空)"}`);
  assert.ok(paths.some((p) => p.includes("wiki")), "③ wiki 索引没进包");
  assert.ok(paths.some((p) => p === "home/config/knowledge-source.json"), "③ 配置面清单没进包");

  const into = join(base, "restored");
  const r = restoreBackup(into, tgz, true);
  assert.equal(r.legacy, false, "② 新格式包被当成旧格式");
  assert.ok(r.reprovision.some((s) => s.includes(".env")), `① restore 未提示 .env 需重新供给:${r.reprovision.join(" | ")}`);
  assert.ok(existsSync(join(into, "runtime", "repos", "r1", "README.md")), "② 恢复后托管仓副本没落位");
  assert.ok(!existsSync(join(into, ".env")), "① .env 竟被恢复出来(源头就没打进去)");
  console.log("①③ 密钥面不入包 + 运行树持久面入包 ✓");
}

// ② 没有 runtime/repos 的工程(create 出的新工程常态):不许 ENOENT 崩
{
  const { home } = mkWorkspace("norepos", { repos: false });
  const tgz = join(base, "norepos.tgz");
  const m = createBackup(home, tgz);
  assert.ok(m.files.length > 0, "② 无托管仓的工程备份是空的");
  const r = restoreBackup(join(base, "restored-norepos"), tgz, true);
  assert.equal(r.legacy, false, "② 无托管仓工程 restore 走了旧格式分支");
  console.log("② 无 runtime/repos 工程:backup/restore 不崩 ✓");
}

// ④ 篡改备份成员 = 拒落位(fail-closed,不看退出码看行为)
{
  const { home } = mkWorkspace("tamper");
  const tgz = join(base, "tamper.tgz");
  createBackup(home, tgz);
  const stage = join(base, "tamper-stage");
  mkdirSync(stage, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", stage]);
  const victim = join(stage, "home", "config", "knowledge-source.json");
  writeFileSync(victim, '{"sources":[{"tampered":true}]}\n');
  const evil = join(base, "evil.tgz");
  execFileSync("tar", ["-czf", evil, "-C", stage, "manifest.json", "home", "runtime"]);
  assert.throws(() => restoreBackup(join(base, "restored-tamper"), evil, true), /校验失败/, "④ 内容被篡改的备份仍被落位");
  console.log("④ 篡改备份拒落位(fail-closed)✓");
}

// ⑤ issue#47:会话 transcript 不进包;排除区的清单外成员不许绕道塞回来
{
  const { home } = mkWorkspace("sessions");
  // 非绑仓票的会话落点(Supervisor: cwd = <stateDir>/workers/<ticket>,会话写 cwd/session)
  mkdirSync(join(home, "workers", "tkt-live", "session"), { recursive: true });
  writeFileSync(join(home, "workers", "tkt-live", "session", "s1.jsonl"), `{"content":"key=${SECRET}"}\n`);
  const tgz = join(base, "sessions.tgz");
  const m = createBackup(home, tgz);
  const paths = m.files.map((f) => f.path);
  assert.ok(!paths.some((p) => p.includes("session")), `⑤ 会话树仍进包(密钥随备份外流):${paths.filter((p) => p.includes("session")).join(", ")}`);
  assert.ok(!archiveContains(tgz, SECRET), "⑤ 会话树里的明文密钥仍可在备份中读出");

  // 清单外的排除区成员(伪造一个 workers/ 下的文件)= 拒落位
  const stage = join(base, "sessions-stage");
  mkdirSync(stage, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", stage]);
  mkdirSync(join(stage, "home", "workers", "tkt-x", "session"), { recursive: true });
  writeFileSync(join(stage, "home", "workers", "tkt-x", "session", "smuggled.jsonl"), `{"k":"${SECRET}"}\n`);
  const evil = join(base, "sessions-evil.tgz");
  execFileSync("tar", ["-czf", evil, "-C", stage, "manifest.json", "home", "runtime"]);
  assert.throws(() => restoreBackup(join(base, "restored-sessions"), evil, true), /未登记的排除区成员/, "⑤ 排除区里的清单外成员仍被解包(校验可绕)");

  // 对照:合法备份里的技能视图软链照样能恢复(排除区判定不许误伤持久面)
  const withLink = join(base, "linkws");
  mkdirSync(join(withLink, "skills"), { recursive: true });
  writeFileSync(join(withLink, "skills", "plain.txt"), "skill body\n");
  symlinkSync(join(withLink, "skills", "plain.txt"), join(withLink, "skills", "link.txt")); // 清单不收软链,但 tar 里有这个成员
  writeFileSync(join(withLink, "gw.json"), '{"default_alias":"m","aliases":{"m":{"key":"env:K"}}}\n');
  const ltgz = join(base, "link.tgz");
  createBackup(withLink, ltgz);
  const rl = restoreBackup(join(base, "restored-link"), ltgz, true);
  assert.ok(rl.files > 0, "⑤ 合法备份(含软链)被拒=误伤");
  console.log("⑤ 会话树不入包 + 排除区清单外成员拒解 ✓");
}

rmSync(base, { recursive: true, force: true });
console.log("backup-test: all green");
