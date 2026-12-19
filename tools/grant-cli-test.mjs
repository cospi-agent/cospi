// issue#146 分享入口验收:`cospi grant [list]|add|remove` 与 `cospi skill share|unshare`——
//   ① 写的是同一份 grants 真源(config/grants.json 写穿);裸名归一 person:<名>、`@dev`→group:@dev;
//   ② skill share 按已装技能名解析 grant 键 `skill:<id>(id=skills/ 下相对路径去 .md)`,未装=拒(exit≠0);
//   ③ grant add 对未登记资源拒(不发悬空 grant);remove/unshare 不存在的授权=拒(exit≠0);
//   ④ 输出面/真源一致:add → list 见 → remove → list 不见。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve("packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "grant-cli-test-"));
const home = join(sandbox, "home");
mkdirSync(join(home, "skills", "demo"), { recursive: true });
writeFileSync(join(home, "cospi.json"), JSON.stringify({ version: 1, createdAt: "2026-01-01T00:00:00.000Z", topLevel: [], runtime: "runtime" }));
writeFileSync(join(home, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: 演示技能\ncategory: devtools\n---\n# demo\n");

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};
const run = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, COSPI_HOME: home }, encoding: "utf8", timeout: 120_000 });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};
const truth = () => {
  const p = join(home, "config", "grants.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { grants: [] };
};

// ① skill share:按技能名解析 `skill:demo/SKILL`,写穿 grants.json
{
  const r = run("skill", "share", "demo", "--to", "alice");
  ok(r.status === 0 && r.out.includes("person:alice") && r.out.includes("skill:demo/SKILL"), `skill share → person:alice @ skill:demo/SKILL(${r.out.trim().slice(0, 120)})`);
  const t = truth();
  ok((t.grants ?? []).some((g) => g.subject === "person:alice" && g.resource_id === "skill:demo/SKILL" && g.level === "use"), "真源 config/grants.json 写入 person:alice → skill:demo/SKILL [use]");
}

// ② grant list 可见;@dev → group:@dev;--level read 生效
{
  let r = run("grant", "list");
  ok(r.status === 0 && r.out.includes("person:alice") && r.out.includes("skill:demo/SKILL"), "grant list 见刚分享的授权");
  r = run("skill", "share", "demo", "--to", "@dev", "--level", "read");
  ok(r.status === 0 && r.out.includes("group:@dev") && r.out.includes("[read]"), "@dev 归一 group:@dev + --level read");
  r = run("grant", "add", "bob", "skill:demo/SKILL", "--level", "read");
  ok(r.status === 0 && truth().grants.some((g) => g.subject === "person:bob" && g.level === "read"), "grant add 裸名归一 person:bob [read]");
}

// ③ 负例:未装技能 / 未登记资源 / 撤销不存在的授权 → exit≠0 且不写坏真源
{
  const before = truth().grants.length;
  let r = run("skill", "share", "no-such-skill", "--to", "alice");
  ok(r.status !== 0 && truth().grants.length === before, "未装技能 share 拒(exit≠0,真源不变)");
  r = run("grant", "add", "alice", "skill:ghost/NOPE");
  ok(r.status !== 0 && truth().grants.length === before, "未登记资源 grant add 拒(不发悬空 grant)");
  r = run("grant", "remove", "alice", "skill:ghost/NOPE");
  ok(r.status !== 0, "remove 不存在的 grant 拒(exit≠0)");
  r = run("skill", "unshare", "demo", "--to", "nobody");
  ok(r.status !== 0, "unshare 不存在的授权拒(exit≠0)");
}

// ④ 撤销后 list 不见、真源同步
{
  let r = run("skill", "unshare", "demo", "--to", "alice");
  ok(r.status === 0 && !truth().grants.some((g) => g.subject === "person:alice"), "skill unshare 删掉 person:alice 授权且真源同步");
  r = run("grant", "remove", "bob", "skill:demo/SKILL");
  ok(r.status === 0 && !truth().grants.some((g) => g.subject === "person:bob"), "grant remove 删掉 person:bob 授权");
  r = run("grant", "list");
  ok(r.status === 0 && r.out.includes("group:@dev") && !r.out.includes("person:alice") && !r.out.includes("person:bob"), "list 只余 group:@dev(撤销即时反映)");
}

rmSync(sandbox, { recursive: true, force: true });
if (failures > 0) {
  console.error(`grant-cli-test: FAIL(${failures} 项)`);
  process.exit(1);
}
console.log("grant-cli-test: OK");
