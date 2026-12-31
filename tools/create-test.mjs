// issue#13 验收:create 标准目录 / 写边界负向 / runtime 三区 GC / 按票隔离 / dirty 闸分层。
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import assert from "node:assert";
import { PathGuard, PathEscapeError, AssetStampError, assertLogicalPath, finalizeTicket, assetManifestStamp, checkAssetStamp, ensureRuntime, RESIDENT_DIRS, Grants, openDb, SENSITIVE_GLOBS, RUNTIME_ARTIFACT_GLOBS } from "../packages/core/src/index.ts";
import { readManifest, resolveStateDir, MANIFEST_NAME, TOP_LEVEL_WHITELIST } from "../packages/cli/src/manifest.ts";
import { RepoFs } from "../packages/repofs/src/index.ts";
import { applyManagedFiles } from "../packages/cli/src/scaffold.ts";

const cli = resolve("packages/cli/src/main.ts");
const sandbox = join(tmpdir(), `cospi-create-test-${Date.now()}`);
mkdirSync(sandbox, { recursive: true });
const home = join(sandbox, "workspace");

// ① create 生成目录树与 manifest;重复 create 拒绝
{
  execFileSync(process.execPath, [cli, "create"], { env: { ...process.env, COSPI_HOME: home }, stdio: "pipe" });
  for (const d of TOP_LEVEL_WHITELIST) assert.ok(existsSync(join(home, d)), `create 应生成 ${d}/`);
  assert.ok(existsSync(join(home, "workspaces", "_shared")), "workspaces/_shared 应生成");
  const m = readManifest(home);
  assert.ok(m && m.version === 1, "manifest 应在且可读");
  assert.ok(m && m.node_id, "create 产物 manifest 必含 node_id(DEC-33:trigger 第一段=node_id,必填不补生成)");
  assert.deepEqual([...m.topLevel].sort(), [...TOP_LEVEL_WHITELIST].sort(), "manifest 顶层白名单写死");
  const ig = readFileSync(join(home, ".gitignore"), "utf8");
  assert.ok(ig.includes("runtime/"), "runtime 不进 git");
  // issue#242:.gitignore 的密钥面派生自 @cospi/core 的清单 ⇒ 逐条比对整份清单,不再只点一个文件名。
  // 过去这里只查 `daemon.secret` 一个字面量,所以抄漏 principals.json/oauth.json/credentials.json 时照样绿。
  for (const g of [...SENSITIVE_GLOBS, ...RUNTIME_ARTIFACT_GLOBS]) assert.ok(ig.includes(g), `密钥/运行期产物不进 git: ${g}`);
  assert.ok(existsSync(join(home, ".git")), "assets root 应 git 化");
  for (const d of RESIDENT_DIRS) assert.ok(existsSync(join(home, "runtime", d)), `runtime 常驻区 ${d}`);
  assert.ok(existsSync(join(home, "runtime", "worktrees")) && existsSync(join(home, "runtime", "tmp")), "runtime 三区就绪");
  let rejected = false;
  try {
    execFileSync(process.execPath, [cli, "create"], { env: { ...process.env, COSPI_HOME: home }, stdio: "pipe" });
  } catch {
    rejected = true;
  }
  assert.ok(rejected, "重复 create 必须拒绝");
  console.log("① create 标准目录 + manifest + 重复拒绝 ✓");
}

// ② 写边界负向:绝对路径 / .. / symlink 逃逸 / 挂载区只读
{
  const violations = [];
  const guard = new PathGuard({ home, mounts: { vendor: join(sandbox, "vendor") }, onViolation: (v) => violations.push(v.reason) });
  assert.throws(() => assertLogicalPath("/etc/passwd"), PathEscapeError, "绝对路径必须拒");
  assert.throws(() => assertLogicalPath("a/../../b"), PathEscapeError, '".." 必须拒');
  assert.throws(() => guard.assetPath("/etc/passwd"), PathEscapeError);
  assert.throws(() => guard.assetPath("hooks/../../escape"), PathEscapeError);
  // symlink 逃逸:home/link → sandbox/outside
  mkdirSync(join(sandbox, "outside"), { recursive: true });
  const link = join(home, "link");
  if (!existsSync(link)) symlinkSync(join(sandbox, "outside"), link);
  assert.throws(() => guard.assetPath("link/evil.txt"), PathEscapeError, "symlink 逃逸必须拒");
  // 只读挂载:可读、写必拒
  mkdirSync(join(sandbox, "vendor"), { recursive: true });
  writeFileSync(join(sandbox, "vendor", "dep.txt"), "third-party");
  assert.equal(readFileSync(guard.readPath("vendor/dep.txt"), "utf8"), "third-party", "挂载可读");
  assert.throws(() => guard.assetPath("vendor/dep.txt"), PathEscapeError, "挂载区写必拒");
  assert.ok(violations.length >= 3, "越界必须记事件");
  console.log("② 写边界负向(绝对/.. /symlink/挂载写)✓");
  rmSync(link, { force: true }); // 夹具清场:留着会让 ④ 的干净树前提不成立
}

// ③ runtime 三区:按票隔离 + 跨"重启"可复用 + 终态 GC(patch 存档、tmp 即删)
{
  const guard = new PathGuard({ home });
  ensureRuntime(guard);
  const a = guard.forTicket("tktA");
  const b = guard.forTicket("tktB");
  mkdirSync(a.workspace(), { recursive: true });
  mkdirSync(a.tmp(), { recursive: true, mode: 0o700 });
  writeFileSync(join(a.workspace(), "note.txt"), "A 的工作");
  writeFileSync(join(a.tmp(), "scratch.bin"), "tmp");
  // 票 A 写票 B 的分区必须被拒(跨票引用只能靠 .. 或裸 ticketId,均被边界挡下)
  assert.throws(() => a.workspace("../tktB/steal.txt"), PathEscapeError, "票 A 不得写票 B");
  assert.throws(() => guard.forTicket("tktA").tmp("../tktB/x"), PathEscapeError, "tmp 跨票同拒");
  assert.ok(a.workspace().includes(join("worktrees", "tktA")), "票只落在自己分区");
  // 跨"重启"可复用:新 guard 实例仍见同一分区
  const guard2 = new PathGuard({ home });
  assert.ok(existsSync(guard2.workspacePath("tktA")), "worktree 跨重启可复用");
  // tktA worktree 造 git + 未提交改动(回收前 patch 必须能取回)
  execFileSync("git", ["init", "-q"], { cwd: a.workspace() });
  writeFileSync(join(a.workspace(), "file.txt"), "v1\n");
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: a.workspace() });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"], { cwd: a.workspace() });
  writeFileSync(join(a.workspace(), "file.txt"), "v2-未提交\n");
  const archive = new Map();
  const r = finalizeTicket(guard, "tktA", {
    diffPatch: (dir) => execFileSync("git", ["-C", dir, "diff"], { encoding: "utf8" }),
    exportPatch: (patch, id) => archive.set(`gc/${id}.patch`, patch),
  });
  assert.ok(r.patchExported, "未提交改动必须导出 patch");
  assert.ok((archive.get("gc/tktA.patch") ?? "").includes("v2-未提交"), "patch 能从 archive 取回");
  assert.ok(!existsSync(guard.workspacePath("tktA")), "worktree 终态回收");
  assert.ok(r.tmpDeleted && !existsSync(guard.tmpPath("tktA")), "tmp 终态即删");
  console.log("③ 按票隔离 + 跨重启 + GC(patch 存档/tmp 即删)✓");
}

// ③ repofs 真 worktree 走 GC(#16):未提交改动导出 patch + worktree 回收 + 重入重建
{
  const guard = new PathGuard({ home });
  const seed = join(sandbox, "gc-seed");
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  execFileSync("git", ["-C", seed, "config", "user.name", "t"]);
  execFileSync("git", ["-C", seed, "config", "user.email", "t@t"]);
  writeFileSync(join(seed, "file.txt"), "v1\n");
  execFileSync("git", ["-C", seed, "add", "-A"]);
  execFileSync("git", ["-C", seed, "commit", "-q", "-m", "base"]);
  const rfs = new RepoFs(guard);
  rfs.add("gcrepo", seed);
  const wt = rfs.worktree("gcrepo", "tktGc");
  assert.equal(wt, guard.workspacePath("tktGc"), "repofs worktree 落 guard.workspacePath(平铺)");
  writeFileSync(join(wt, "file.txt"), "v2-repofs-未提交\n"); // 未提交改动:GC 回收前必须能导出
  const archive2 = new Map();
  const r2 = finalizeTicket(guard, "tktGc", {
    diffPatch: (dir) => execFileSync("git", ["-C", dir, "diff"], { encoding: "utf8" }),
    exportPatch: (patch, id) => archive2.set(`gc/${id}.patch`, patch),
  });
  assert.ok(r2.patchExported && (archive2.get("gc/tktGc.patch") ?? "").includes("v2-repofs-未提交"), "repofs worktree 未提交改动必须导出 patch");
  assert.ok(r2.worktreeRemoved && !existsSync(guard.workspacePath("tktGc")), "repofs worktree 终态回收");
  assert.ok(!existsSync(join(home, "repos")) && !existsSync(join(home, "worktrees")) && !existsSync(join(home, "repos.json")), "repofs 落点不进资产根");
  const again = rfs.worktree("gcrepo", "tktGc"); // GC 后重入:陈旧注册清掉重建,分支续用
  assert.equal(again, guard.workspacePath("tktGc"), "GC 后重入重建 worktree");
  assert.equal(readFileSync(join(again, "file.txt"), "utf8"), "v1\n", "重建 worktree 回到分支内容(未提交改动已随 patch 走)");
  console.log("③ repofs worktree GC(patch 导出/回收/重入重建)✓");
}

// ④ 票面版本戳(manifest digest 新口径,旧 dirty 三态已废弃)+ 高风险档门
{
  const ver0 = assetManifestStamp(home);
  assert.deepEqual(ver0.unverified, [], "create 后声明面全可核验");
  assert.equal(assetManifestStamp(home).digest, ver0.digest, "同内容恒同 digest(建仓即版本)");
  writeFileSync(join(home, "skills", "new-skill.md"), "changed!");
  assert.notEqual(assetManifestStamp(home).digest, ver0.digest, "改内容必改版(不等 git commit,dirty 概念已废)");
  assert.deepEqual(checkAssetStamp("normal", { digest: ver0.digest, unverified: ["skills/x.md"] }), { runnable: true, flagged: true }, "普通票 unverified 打标继续");
  assert.throws(() => checkAssetStamp("irreversible", { digest: ver0.digest, unverified: ["skills/x.md"] }), AssetStampError, "不可逆要求全可核验(旧 dirty 不变量的接任)");
  assert.throws(() => checkAssetStamp("selfdev", { digest: ver0.digest, unverified: ["skills/x.md"] }), AssetStampError, "自进化要求全可核验");
  // issue#21(c) create 装审计 hook 并启用 hooksPath;工具未装(未 pm install)=引导态跳过但出声,不误伤提交
  assert.ok(existsSync(join(home, ".githooks", "pre-commit")), "create 装 .githooks/pre-commit");
  assert.equal(execFileSync("git", ["config", "core.hooksPath"], { cwd: home, encoding: "utf8" }).trim(), ".githooks", "create 启用 core.hooksPath(初始提交后配置,不自锁)");
  const hookSrc = readFileSync(join(home, ".githooks", "pre-commit"), "utf8");
  assert.ok(hookSrc.includes("cospi audit") && hookSrc.includes("SKIPPED"), "hook=cospi audit 主体 + 引导态跳过出声(审计跑起来后缺清单照样报错)");
  assert.ok(existsSync(join(home, "config", "grants.json")) && existsSync(join(home, "config", "repos.json")), "真源文件(config/grants.json、config/repos.json)随 create 入树");
  console.log("④ 票面版本戳 manifest digest(改内容必改版)+ 高风险档全可核验门 ✓");
}

// ⑤ P0-1/P0-4:运行根对齐 + create 种子(issue#157 方案 B:默认 deny + owner 白名单,无 `*→*` 通配)
{
  const seedDb = openDb(join(home, "cospi.db"));
  const seedGrants = new Grants(seedDb);
  assert.ok(seedGrants.grants().some((g) => g.subject.startsWith("person:") && g.resource_id === "*" && g.level === "use"), "create 种子=owner 白名单(person:<owner> → * use)");
  assert.equal(seedGrants.grants().some((g) => g.subject === "*"), false, "create 种子无 `*→*` 通配行(不再事实全开,#157)");
  assert.deepEqual(seedGrants.dangling(), [], "通配行恒不悬空");
  seedDb.$client.close();
  // 无位置参数=create 就地建(cwd 即仓库根,不再错位建进 .cospi)
  const bare = join(sandbox, "bare");
  mkdirSync(bare, { recursive: true });
  const envNoHome = { ...process.env };
  delete envNoHome.COSPI_HOME;
  execFileSync(process.execPath, [cli, "create"], { cwd: bare, env: envNoHome, stdio: "pipe" });
  assert.ok(existsSync(join(bare, "cospi.json")) && existsSync(join(bare, "package.json")), "bare create 建在 cwd");
  assert.equal(resolveStateDir(bare, {}), bare, "bare 根=cwd");
  assert.equal(resolveStateDir(join(bare, "workspaces"), {}), bare, "子目录解析同一棵树(启动绝不错位)");
  assert.equal(resolveStateDir(bare, { COSPI_HOME: home }), home, "COSPI_HOME 绝对覆写");
  console.log("⑤ 根对齐 + create 种子基线 ✓");
}

// ⑥ issue#32 内置开发基座:create 开箱自带 AGENTS.md、skills/×3、config/mcp.json(内容含关键锚点)
{
  const agents = readFileSync(join(home, "AGENTS.md"), "utf8");
  for (const a of [
    // 工程结构契约
    "顶层白名单", "runtime/", "密钥不进 git", "PathGuard",
    // 五词主链
    "Trigger", "Ticket", "Assignment", "Stage", "Effects",
    // 扩展开发规范与资源目录
    "PluginApi", "HOOK.md", "AbortSignal", "skills/", "workflows/", "config/mcp.json",
    // 安全红线
    "不可自改", "明文密钥",
    // 提交前验收清单
    "cospi doctor", "cospi hooks doctor", "grant-audit", "插件测试",
  ])
    assert.ok(agents.includes(a), `AGENTS.md 含锚点「${a}」`);
  const skillAnchors = {
    "skills/plugin-dev.md": ["PluginApi", "最小模板", "权限声明", "热测试", "卸载"],
    "skills/hook-workflow-dev.md": ["HOOK.md", "事件名表", "schedule", "写口"],
    "skills/evolve-workflow.md": ["分支", "MR", "回归结果", "回滚"],
  };
  for (const [rel, anchors] of Object.entries(skillAnchors)) {
    const text = readFileSync(join(home, rel), "utf8");
    for (const a of anchors) assert.ok(text.includes(a), `${rel} 含锚点「${a}」`);
  }
  const mcp = JSON.parse(readFileSync(join(home, "config", "mcp.json"), "utf8"));
  // issue#158(已定 A 案):`config/mcp.json` 只当平台自己的 MCP 资源清单。
  // 自指向 `cospi` 条目(stdio 形,指向已退场的 stdio 门面)=僵尸注入:worker 拿平台自己那扇面不靠 MCP,且它会绕过资源白名单。
  assert.ok(!("cospi" in (mcp.mcpServers ?? {})), "模板不得内置自指向 mcp 条目(自引用=把平台自己的面重新挂回 worker 工具集)");
  for (const [name, s] of Object.entries(mcp.mcpServers ?? {})) {
    assert.ok(typeof s?.url === "string" && s.url !== "" && s.command === undefined, `${name}: 只认 streamable-HTTP 的 url 形(stdio command/args=worker 侧起本地子进程,绕过白名单)`);
    for (const [hk, hv] of Object.entries(s.headers ?? {})) {
      assert.ok(hv === "" || hv.startsWith("env:") || hv.startsWith("${"), `${name}.${hk}: 凭据只走 env: 引用(明文票不落盘)`);
    }
  }
  // issue#151:doctor 对旧 stdio mcp.json 残影给出可行动提示(升级场景,带牙);当前 HTTP 单面模板不报残影
  {
    const mcpPath = join(home, "config", "mcp.json");
    const origMcp = readFileSync(mcpPath, "utf8");
    const docEnv = { ...process.env, COSPI_HOME: home };
    const runDoctor = () => spawnSync(process.execPath, [cli, "doctor"], { cwd: home, env: docEnv, encoding: "utf8" });
    const clean = runDoctor();
    assert.ok(!(clean.stdout + clean.stderr).includes("含已退场的 stdio 门面残影"), "HTTP 单面模板 mcp.json 不报残影");
    const retired = ["@cospi", "mcp"].join("/");
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { cospi: { command: "node", args: [`node_modules/${retired}/dist/main.js`] } } }, null, 2) + "\n",
    );
    const legacy = runDoctor();
    const legacyOut = legacy.stdout + legacy.stderr;
    assert.ok(legacyOut.includes("含已退场的 stdio 门面残影"), "doctor 对旧 stdio mcp.json 残影给出提示");
    assert.ok(legacyOut.includes("mcp.example.json"), "doctor 残影提示带可行动指引(片段 docs/mcp.example.json)");
    writeFileSync(mcpPath, origMcp);
  }
  console.log("⑥ issue#32 内置开发基座三件套 + 关键锚点 ✓");
}

// ⑦ issue#32 受管文件 hash 保护:用户改写 AGENTS.md 后重跑 create/升级落盘不覆盖(保用户稿,同 M16 语义)
{
  const draft = "# 我的开发契约(用户稿)\n\n这行不能被覆盖。\n";
  writeFileSync(join(home, "AGENTS.md"), draft);
  const r1 = applyManagedFiles(home);
  assert.ok(r1.kept.includes("AGENTS.md"), "用户改写的受管文件标记保留");
  assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), draft, "重跑落盘保用户稿");
  assert.ok(readFileSync(join(home, "skills", "plugin-dev.md"), "utf8").includes("PluginApi"), "未改写受管文件保持模板内容");
  const rec = JSON.parse(readFileSync(join(home, "config", "managed.json"), "utf8"));
  assert.ok(rec.files["AGENTS.md"], "内容 hash 记录在案(config/managed.json)");
  const r2 = applyManagedFiles(home);
  assert.ok(r2.kept.includes("AGENTS.md"), "基线不漂移:用户稿持续受保护");
  assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), draft, "二次重跑仍保用户稿");
  let rejected = false;
  try {
    execFileSync(process.execPath, [cli, "create"], { env: { ...process.env, COSPI_HOME: home }, stdio: "pipe" });
  } catch {
    rejected = true;
  }
  assert.ok(rejected, "重复 create 拒绝行为保持现状");
  assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), draft, "重跑 create 不覆盖用户稿");
  console.log("⑦ issue#32 受管文件 hash 保护(用户改写不覆盖/基线在案)✓");
}

// ⑧ issue#32 stage-builtin:暂存产物含全部模板,输出清单列出受管文件
{
  const staged = join(sandbox, "stage-builtin-out");
  const out = execFileSync(process.execPath, ["tools/stage-builtin.mjs", staged], { encoding: "utf8" });
  for (const rel of ["templates/AGENTS.md", "templates/skills/plugin-dev.md", "templates/skills/hook-workflow-dev.md", "templates/skills/evolve-workflow.md", "templates/config/mcp.json"]) {
    assert.ok(existsSync(join(staged, rel)), `stage-builtin 产物含 ${rel}`);
    assert.ok(out.includes(rel), `stage-builtin 清单列出 ${rel}`);
  }
  assert.ok(readdirSync(staged).some((f) => f.endsWith(".ts")), "stage-builtin 产物仍含内置插件");
  console.log("⑧ issue#32 stage-builtin 产物含全部模板 + 受管清单 ✓");
}

// ⑨ issue#73:create 生成工程精确锁版——依赖无范围符、overrides 钉 @cospi/* 传递闭包、.npmrc save-exact、
//    install 先于 git 初始提交(假 pm 零网络:只产出 lockfile,验证次序)。
{
  const shim = join(sandbox, "shim");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "npm"), '#!/bin/sh\ncat > package-lock.json <<\'EOF\'\n{"name":"shim-lock","lockfileVersion":3,"packages":{"":{"name":"shim-lock"}}}\nEOF\n', { mode: 0o755 });
  const lockHome = join(sandbox, "lockws");
  execFileSync(process.execPath, [cli, "create", lockHome, "--pm", "npm", "--install"], {
    env: { ...process.env, COSPI_HOME: "", PATH: `${shim}:${process.env.PATH}` },
    stdio: "pipe",
  });
  const pkg = JSON.parse(readFileSync(join(lockHome, "package.json"), "utf8"));
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const [n, v] of Object.entries(all)) assert.ok(!/^[\^~*]|latest/.test(String(v)), `生成工程依赖精确版本:${n}=${v}`);
  assert.equal(pkg.overrides["@cospi/core"], all["@cospi/core"], "overrides 与声明同值(传递 @cospi/* 锁死同版)");
  assert.ok(pkg.overrides["@cospi/cli"], "overrides 覆盖 @cospi/* 闭包");
  {
    const retiredMcp = ["@cospi", "mcp"].join("/");
    assert.ok(!(retiredMcp in pkg.overrides) && !(retiredMcp in (pkg.devDependencies ?? {})), "create 生成工程不再声明/钉住已退场的 stdio 门面包(#151)");
  }
  assert.ok(readFileSync(join(lockHome, ".npmrc"), "utf8").includes("save-exact=true"), ".npmrc 写 save-exact=true");
  assert.ok(existsSync(join(lockHome, "package-lock.json")), "install 产出 lockfile");
  const tracked = execFileSync("git", ["-C", lockHome, "ls-tree", "-r", "--name-only", "HEAD"], { encoding: "utf8" });
  assert.ok(tracked.includes("package-lock.json"), "lockfile 在 git 初始 commit 中(issue#73)");
  assert.ok(!tracked.includes(".npmrc"), ".npmrc 不入库(可能带 registry 凭据)");
  console.log("⑨ issue#73 生成工程精确锁版(无范围/overrides/save-exact/lockfile 入初始 commit)✓");
}

rmSync(sandbox, { recursive: true, force: true });
console.log("create-test: OK");
