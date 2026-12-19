// issue#15 验收:资源授权(catalog / grant / 组 / 懒建)、lower–upper 工作区视图、双向检测(未分配 / 悬空)。
import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { loadResources } from "../packages/core/src/catalog.ts";
import { Grants, ResourceResolver } from "../packages/core/src/grants.ts";
import { WorkView } from "../packages/core/src/workview.ts";
import { WorkspaceStore } from "../packages/core/src/workspace.ts";
import { Engine, ensureRuntime, PathGuard } from "../packages/core/src/index.ts";
import { buildState } from "../packages/webview/src/state.ts";
import { skillView, skillsInventory } from "../packages/cli/src/skills.ts";
import { PRE_COMMIT_HOOK } from "../packages/cli/src/scaffold.ts";

const root = mkdtempSync(join(tmpdir(), "cospi-grant-"));
const home = join(root, "state");
mkdirSync(join(home, "skills"), { recursive: true });
for (const name of ["deploy", "review", "notes", "extra"]) {
  writeFileSync(join(home, "skills", `${name}.md`), `# ${name}\n${name} 技能正文`);
}
const guard = new PathGuard({ home });
ensureRuntime(guard);
const db = openDb(join(home, "cospi.db"));
const grants = new Grants(db);
grants.syncCatalog(loadResources(home).all);

// ① catalog 登记:稳定 id(`<type>:<扫描 id>`)+ version(内容 hash)
const deploy = grants.resource("skill:deploy");
assert.ok(deploy, "catalog id = <type>:<扫描 id>,如 skill:deploy");
assert.equal(typeof deploy.version, "string");
assert.ok(deploy.version.length > 0, "version = 源文件内容 hash");
assert.ok(grants.resource("skill:review") && grants.resource("skill:notes") && grants.resource("skill:extra"));
console.log("① catalog 登记(稳定 id + version)✓");

// ② 删资源 → dangling 列出 + allows 拒绝(不静默);重新登记即恢复
grants.grant("person:alice", "skill:deploy", "use");
assert.equal(grants.allows("alice", "skill:deploy", "use"), true);
grants.removeResource("skill:deploy");
assert.ok(grants.dangling().some((x) => x.subject === "person:alice" && x.resource_id === "skill:deploy" && x.level === "use"), "删资源后 grant 列入 dangling");
assert.equal(grants.allows("alice", "skill:deploy", "use"), false, "悬空资源拒绝调用(use)");
assert.equal(grants.allows("alice", "skill:deploy", "read"), false, "悬空资源拒绝调用(read)");
grants.upsertResource({ id: "skill:deploy", type: "skill", path: "skills/deploy.md" });
assert.equal(grants.allows("alice", "skill:deploy", "use"), true, "重新登记后 grant 即刻有效(grant 键在 id)");
assert.equal(grants.dangling().length, 0);
console.log("② 删资源 → dangling 列出 + allows 拒绝 ✓");

// ③ 组授权即时生效:进组得权限、离组失权限,授权条目不动
grants.grant("group:@eng", "skill:review", "use");
assert.equal(grants.allows("alice", "skill:review", "use"), false, "未入组无权");
grants.addMember("alice", "@eng");
assert.equal(grants.allows("alice", "skill:review", "use"), true, "入组即时生效");
assert.deepEqual(grants.members("@eng"), ["alice"]);
assert.equal(grants.allows("bob", "skill:review", "use"), false, "非成员无权");
grants.removeMember("alice", "eng"); // 组名归一:@eng ≡ eng
assert.equal(grants.allows("alice", "skill:review", "use"), false, "离组即时失效");
const reviewGrants = grants.grants().filter((g) => g.resource_id === "skill:review");
assert.equal(reviewGrants.length, 1, "授权条目不动");
assert.equal(reviewGrants[0].subject, "group:@eng");
assert.equal(reviewGrants[0].level, "use");
grants.addMember("alice", "@eng");
console.log("③ 组授权即时生效(入组/离组,授权条目不动)✓");

// ④ 未认领 person 的 grant 与身份无关;view()/allows() 零文件系统写入,首写才建工作区(懒建)
grants.grant("person:bob", "skill:notes", "use");
assert.equal(grants.allows("bob", "skill:notes", "use"), true, "未认领即有效(grant 键在 person id,认领只是映射)");
assert.equal(Number(db.$client.prepare("SELECT COUNT(*) AS n FROM identity").get().n), 0, "identity 表为空也生效");
const ws = new WorkspaceStore(db, { guard });
const view = new WorkView(grants, ws);
assert.equal(existsSync(join(home, "workspaces")), false, "工作区未建");
view.view("bob");
grants.allows("bob", "skill:notes", "read");
view.view("bob");
assert.equal(existsSync(join(home, "workspaces")), false, "view()/allows() 零文件系统写入");
ws.putMemory("bob", "/memory/x", "bob 的首条记忆");
assert.equal(ws.getMemory("bob", "/memory/x").content, "bob 的首条记忆", "首写即建(数据面)");
ws.putKnowledge("bob", "notes/x.md", "knowledge");
assert.ok(existsSync(join(home, "workspaces", "bob", "notes", "x.md")), "首次 knowledge 写才建目录");
console.log("④ 未认领 person grant 即时有效;工作区懒建(首写才建)✓");

// ⑤ 资源增删不需要批量改个人授权:新增只带自己的 grant,存量原样
const before5 = grants.grants().map((g) => `${g.subject}→${g.resource_id}:${g.level}`).sort();
grants.upsertResource({ id: "skill:brandnew", type: "skill", path: "skills/brandnew.md" });
grants.grant("person:x", "skill:brandnew", "read");
assert.deepEqual(grants.grants().filter((g) => g.resource_id !== "skill:brandnew").map((g) => `${g.subject}→${g.resource_id}:${g.level}`).sort(), before5, "增资源不动存量授权");
grants.revoke("person:x", "skill:brandnew");
grants.removeResource("skill:brandnew");
assert.deepEqual(grants.grants().map((g) => `${g.subject}→${g.resource_id}:${g.level}`).sort(), before5, "删资源不动存量授权");
console.log("⑤ 资源增删不需要批量改个人授权 ✓");

// ⑥ 未分配计数:零 grant 行 = 未分配;组 / `*` 覆盖即已分配
assert.ok(grants.unassigned().some((r) => r.id === "skill:extra"), "无任何 grant 覆盖 = 未分配");
assert.equal(grants.covered("skill:extra"), false);
grants.grant("group:@eng", "skill:extra", "read");
assert.ok(!grants.unassigned().some((r) => r.id === "skill:extra"), "组覆盖即已分配");
assert.equal(grants.covered("skill:extra"), true);
grants.revoke("group:@eng", "skill:extra");
grants.grant("*", "skill:extra", "use");
assert.ok(!grants.unassigned().some((r) => r.id === "skill:extra"), "`*` 覆盖即已分配");
grants.revoke("*", "skill:extra");
assert.ok(grants.unassigned().some((r) => r.id === "skill:extra"), "撤销后回到未分配");
console.log("⑥ 未分配计数(组 / `*` 覆盖即已分配)✓");

// ⑦ 视图:lower 只显示 grant 允许的;upper 同名遮蔽;写只落上层
grants.grant("person:carol", "skill:review", "read");
const v0 = view.view("carol");
assert.deepEqual(v0.lower.map((e) => e.id), ["skill:review"], "lower 只含 grant 允许的资源");
assert.equal(v0.lower[0].level, "read");
assert.equal(v0.lower[0].overridden, false, "无同名上层 → 不遮蔽");
ws.putKnowledge("carol", "skills/review.md", "carol 的本地覆盖版");
const v1 = view.view("carol");
assert.equal(v1.lower[0].overridden, true, "upper 同名 knowledge 文件遮蔽 lower(资源路径归一)");
assert.ok(v1.upper.files.some((f) => f.path === "skills/review.md"), "upper 含本人文件");
ws.putKnowledge("bob", "resources/skill:notes.md", "id 派生路径覆盖");
assert.equal(view.view("bob").lower.find((e) => e.id === "skill:notes").overridden, true, "id 派生路径 resources/<id>.md 同样遮蔽");
assert.deepEqual(view.view("bob").lower.map((e) => e.id), ["skill:notes"], "bob 的 lower 只含自己的 grant");
const grantsBefore7 = JSON.stringify(grants.grants());
const catalogBefore7 = JSON.stringify(grants.resources());
ws.putMemory("carol", "/memory/x", "只落上层");
ws.putKnowledge("carol", "notes/x.md", "只落上层");
assert.equal(JSON.stringify(grants.grants()), grantsBefore7, "写不落 lower(grant 不动)");
assert.equal(JSON.stringify(grants.resources()), catalogBefore7, "写不落 lower(catalog 不动)");
assert.equal(ws.getMemory("carol", "/memory/x").content, "只落上层", "memory 落上层");
assert.ok(existsSync(join(home, "workspaces", "carol", "notes", "x.md")), "knowledge 落上层");
assert.ok(view.view("carol").upper.memory.some((m) => m.path === "/memory/x"), "upper 视图带 memory");
console.log("⑦ 视图(lower 过滤 / upper 遮蔽 / 写只落上层)✓");

// ⑧ 默认策略显式:deny 下 null/未知 person 一无所有;public 只给 read 基线;悬空恒拒
assert.equal(grants.allows(null, "skill:review", "read"), false, "null person 默认拒绝");
assert.equal(grants.allows("nobody", "skill:review", "read"), false, "未知 person 无 grant 即无权");
assert.equal(grants.allows("alice", "skill:review", "read"), true, "use 满足 read");
assert.equal(grants.allows("carol", "skill:review", "use"), false, "read 不满足 use");
const open = new Grants(db, { defaultPolicy: "public" });
assert.equal(open.allows(null, "skill:review", "read"), true, "public 策略给 read 基线");
assert.equal(open.allows(null, "skill:review", "use"), false, "public 只到 read,use 仍要 grant");
assert.equal(open.allows("nobody", "skill:notes", "read"), true, "public 对已认别人同样开放 read");
assert.equal(open.allows("nobody", "skill:ghost", "read"), false, "悬空资源任何策略都拒");
console.log("⑧ 默认策略(deny 全拒 / public 只给 read;悬空恒拒)✓");

// ⑨ 双向检测工具(issue#21(b) 纯读):manifest + git 暂存清单交叉核对——缺必要清单报错、暂存删资源拦提交、
// 悬空授权/声明报错;不建库不写 catalog(同步归 daemon boot,此处显式 syncCatalog 对齐调用面)。
const audit = fileURLToPath(new URL("./grant-audit.mjs", import.meta.url));
const runAudit = () => spawnSync(process.execPath, [audit], { env: { ...process.env, COSPI_HOME: home }, encoding: "utf8" });
{
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "cospi.json"), JSON.stringify({ version: 1, createdAt: "2026-01-01T00:00:00.000Z", topLevel: [], runtime: "runtime" }));
  writeFileSync(join(home, ".gitignore"), "cospi.db\ncospi.db-*\n");
  const grantsFile = join(home, "config", "grants.json");
  const grantsJson = JSON.stringify({
    version: 1,
    grants: [
      { subject: "person:alice", resource_id: "skill:deploy", level: "use" },
      { subject: "person:alice", resource_id: "skill:notes", level: "use" },
    ],
    groups: [],
  }, null, 2);
  writeFileSync(grantsFile, grantsJson);
  writeFileSync(join(home, "config", "repos.json"), JSON.stringify({ version: 1, repos: {} }, null, 2));
  execFileSync("git", ["init", "-q"], { cwd: home });
  execFileSync("git", ["add", "-A"], { cwd: home });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"], { cwd: home });
  mkdirSync(join(home, ".githooks"), { recursive: true });
  writeFileSync(join(home, ".githooks", "pre-commit"), PRE_COMMIT_HOOK);
  mkdirSync(join(home, "workspaces", "alice"), { recursive: true });
  const declPath = join(home, "workspaces", "alice", "resources.json");
  writeFileSync(declPath, JSON.stringify([{ resource_id: "skill:notes", note: "常用" }]));
  execFileSync("git", ["add", "--", "workspaces/alice/resources.json"], { cwd: home });
  let r = runAudit();
  assert.equal(r.status, 0, `干净应退出 0:${r.stdout}${r.stderr}`);
  assert.ok(r.stdout.includes("grant-audit: clean"), "干净输出约定文案");

  // 缺必要清单=报错,绝不静默 clean(CI 缺清单不放行)
  rmSync(grantsFile);
  r = runAudit();
  assert.equal(r.status, 1, "缺授权真源清单必须报错(不静默 clean)");
  assert.ok(r.stdout.includes("缺必要清单"), `缺清单报出:${r.stdout}`);
  writeFileSync(grantsFile, grantsJson);
  execFileSync("git", ["add", "--", "config/grants.json"], { cwd: home });

  // 个人声明指向已删资源 → 1
  writeFileSync(declPath, JSON.stringify([{ resource_id: "skill:vanished", note: "已删" }]));
  execFileSync("git", ["add", "--", "workspaces/alice/resources.json"], { cwd: home });
  r = runAudit();
  assert.equal(r.status, 1, "个人声明指向已删资源应退出 1");
  assert.ok(r.stdout.includes("dangling declaration") && r.stdout.includes("skill:vanished"), `声明悬空应报出:${r.stdout}`);

  // 暂存删除资源(grant 仍指向)→ 必须被拦截(issue#21 验收:index 里没了才算删)
  writeFileSync(declPath, JSON.stringify([{ resource_id: "skill:notes", note: "常用" }]));
  execFileSync("git", ["add", "--", "workspaces/alice/resources.json"], { cwd: home });
  execFileSync("git", ["rm", "-q", "skills/deploy.md"], { cwd: home });
  r = runAudit();
  assert.equal(r.status, 1, "暂存删除资源必须被拦截");
  assert.ok(r.stdout.includes("dangling grant") && r.stdout.includes("skill:deploy"), `grant 悬空应报出:${r.stdout}`);

  // pre-commit 同体(hook → cospi audit):同一拦截经 hook 入口复现;工具未装=引导态跳过但出声(不假 clean)
  const hookBin = join(root, "hook-bin");
  mkdirSync(hookBin, { recursive: true });
  const shim = join(hookBin, "cospi");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${audit}"\n`);
  execFileSync("chmod", ["+x", shim]);
  const hookRun = spawnSync("/bin/sh", [join(home, ".githooks", "pre-commit")], { env: { ...process.env, COSPI_HOME: home, PATH: `${hookBin}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(hookRun.status, 1, "pre-commit 同体:暂存删资源被 hook 拦下");
  assert.ok(hookRun.stdout.includes("dangling grant"), `hook 报出:${hookRun.stdout}`);
  const skipRun = spawnSync("/bin/sh", [join(home, ".githooks", "pre-commit")], { env: { ...process.env, COSPI_HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  assert.equal(skipRun.status, 0, "工具未装:引导态跳过(不误伤未 pm install 的提交)");
  assert.ok(skipRun.stderr.includes("SKIPPED"), `跳过必须出声,不假 clean:${skipRun.stderr}`);

  // 调用面:资源删除后即刻拒绝(同步归 daemon boot,此处显式 syncCatalog 对齐)
  grants.syncCatalog(loadResources(home).all);
  assert.equal(grants.allows("alice", "skill:deploy", "use"), false, "删资源后即刻拒绝调用(不静默)");
  writeFileSync(join(home, "skills", "deploy.md"), "# deploy\n部署技能");
  execFileSync("git", ["add", "--", "skills/deploy.md"], { cwd: home });
  r = runAudit();
  assert.equal(r.status, 0, `恢复后回到干净:${r.stdout}${r.stderr}`);
  grants.syncCatalog(loadResources(home).all);
  assert.equal(grants.allows("alice", "skill:deploy", "use"), true, "恢复后调用解禁");
  console.log("⑨ 双向检测(纯读审计:缺清单报错 / 暂存删资源拦截 / hook 同体)✓");
}

// ⑩ 面板「资源」:/panel/state 的 resources 段(未分配计数 + 悬空),懒登记随取随算
const home2 = join(root, "panel-state");
mkdirSync(join(home2, "skills"), { recursive: true });
writeFileSync(join(home2, "skills", "only.md"), "# only\n");
writeFileSync(join(home2, "skills", "orphan.md"), "# orphan\n");
const engine = new Engine(home2);
const s1 = buildState(engine);
assert.equal(s1.resources.total, 2, "catalog 随扫描登记");
assert.deepEqual([...s1.resources.unassigned].sort(), ["skill:only", "skill:orphan"], "无 grant 全算未分配");
new Grants(engine.db).grant("person:x", "skill:only", "use");
const s2 = buildState(engine);
assert.equal(s2.resources.assigned, 1, "已分配计数");
assert.deepEqual(s2.resources.unassigned, ["skill:orphan"], "未分配列表实时更新");
rmSync(join(home2, "skills", "only.md"));
const s3 = buildState(engine);
assert.ok(s3.resources.dangling.some((d) => d.subject === "person:x" && d.resource_id === "skill:only"), "悬空 grant 上面板");
assert.deepEqual(buildState(engine, undefined, [], { user: "u", full: false }).resources.dangling, [], "降权主体不带悬空 subject(§33.6)");
console.log("⑩ 面板资源面(未分配计数 + 悬空,实时刷新)✓");

// ⑪ 资源通配 `*`(issue#15 小扩展):一行基线盖全部资源与匿名;撤销即重新收紧;通配行恒不悬空
grants.grant("*", "*", "use", "默认放行基线");
assert.equal(grants.allows(null, "skill:review", "use"), true, "通配基线盖匿名调用方");
assert.equal(grants.allows("nobody", "skill:extra", "read"), true, "通配基线盖全部资源(use 满足 read)");
assert.deepEqual(grants.unassigned(), [], "通配覆盖=无未分配");
assert.equal(grants.covered("skill:notes"), true, "覆盖判定认通配行");
assert.equal(grants.dangling().some((d) => d.resource_id === "*"), false, "通配行恒不悬空");
grants.revoke("*", "*");
assert.ok(grants.unassigned().some((r) => r.id === "skill:extra"), "撤销通配 → 未分配重新浮出");
assert.equal(grants.allows(null, "skill:review", "use"), false, "撤销后回到默认策略(deny)");
console.log("⑪ 资源通配基线(盖全部/撤销收紧/恒不悬空)✓");

// ⑫ 技能注入按票过滤(P0-4 + issue#19):prompt 清单与技能视图同一收口——执行注入=require `use`(read≠use)
{
  const home3 = join(root, "skills-filter");
  mkdirSync(join(home3, "skills"), { recursive: true });
  writeFileSync(join(home3, "skills", "alpha.md"), "# alpha\nalpha 技能正文");
  writeFileSync(join(home3, "skills", "beta.md"), "# beta\nbeta 技能正文");
  const db3 = openDb(join(home3, "cospi.db"));
  const g3 = new Grants(db3);
  g3.syncCatalog(loadResources(home3).all);
  const r3 = new ResourceResolver(g3);
  const inv0 = skillsInventory(home3, "carol", r3);
  assert.ok(!inv0.includes("alpha") && !inv0.includes("beta"), "deny 默认:无 grant → 零技能注入");
  g3.grant("person:carol", "skill:alpha", "read");
  assert.ok(!skillsInventory(home3, "carol", r3).includes("alpha"), "read≠use:只读不可执行注入(issue#19)");
  assert.ok(r3.can("carol", "skill:alpha", "read") && !r3.can("carol", "skill:alpha", "use"), "只读可读不可用");
  g3.grant("person:carol", "skill:alpha", "use");
  const inv1 = skillsInventory(home3, "carol", r3);
  assert.ok(inv1.includes("alpha") && !inv1.includes("beta"), "prompt 只注入 use 放行的技能");
  assert.deepEqual(skillView(home3, "carol", r3).allow, ["alpha.md"], "每票物化视图只落允许文件");
  assert.equal(r3.canPath("carol", "resources/skill:alpha", "use"), true, "override 派生路径归位同闸");
  assert.equal(r3.canPath("carol", "resources/skill:beta", "use"), false, "override 路径不许旁路(归位后按 id 判)");
  assert.deepEqual(skillView(home3, "mallory", r3).allow, [], "无 grant 他人零可见");
  g3.grant("*", "*", "use");
  const inv2 = skillsInventory(home3, "carol", r3);
  assert.ok(inv2.includes("alpha") && inv2.includes("beta"), "显式通配 grant(*→*) → 全量可见(能力仍在;不再作 create 默认种子,#157)");
  assert.deepEqual(skillView(home3, null, r3).allow, ["alpha.md", "beta.md"], "匿名同 `*` 基线(全量物化)");
  db3.$client.close();
  console.log("⑫ 技能注入按票过滤(use 闸/read≠use/override 归位)✓");
}

engine.db.$client.close();
db.$client.close();
rmSync(root, { recursive: true, force: true });
console.log("grant-test: OK");
