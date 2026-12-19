// 发布管线守门(issue#70/#71):并发互斥、diff 基准 tag 形制、发布顺序单一真源且 cli 最后、
// 实发/dry-run 同源、bump 覆盖面、自触发防护。纯静态断言,零网络。
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const wf = (n) => readFileSync(`.github/workflows/${n}`, "utf8");
const pub = wf("publish.yml");
const auto = wf("auto-release.yml");
const order = readFileSync("tools/publish-order.mjs", "utf8");

// ① 并发互斥(#71-1)
ok(/concurrency:[\s\S]*group: publish/.test(pub), "publish.yml 有 concurrency(group publish)");
ok(/concurrency:[\s\S]*group: release/.test(auto), "auto-release.yml 有 concurrency(group release)");

// ② diff 基准限定 v* tag + 自触发防护 + 原子推送(#71-4/5/7)
ok(auto.includes("--match 'v[0-9]*'"), "auto-release diff 基准限定 v[0-9]* tag");
ok(auto.includes("[skip-release]") && auto.includes("!contains(github.event.head_commit.message, '[skip-release]')"), "bump 提交带 [skip-release] 且工作流判读");
ok(auto.includes('git push --atomic origin main "refs/tags/$TAG"'), "main 与 tag 原子推送(显式 ref,轻量 tag 不漏)");

// ③ 发布顺序单一真源(#70):两处循环同引用,core 首/终末 cli
const m = order.match(/PUBLISH_ORDER = (\[[^\]]*\])/);
ok(!!m, "publish-order.mjs 导出 PUBLISH_ORDER");
const seq = m ? JSON.parse(m[1]) : [];
ok(seq[0] === "core" && seq[seq.length - 1] === "cli", `拓扑序 core 首/终末 cli(${seq[0]}…${seq[seq.length - 1]})`);
const uses = (pub.match(/tools\/publish-order\.mjs/g) ?? []).length;
ok(uses >= 3, `publish.yml 三处(dry-run/实发/终检)共用单一真源(引用 ${uses} 处)`);
ok(!/for name in core repofs/.test(pub) && !/for dir in \/tmp\/cospi-publish\/\*/.test(pub), "无残留字母序/字面量循环");

// ④ 发后完整性终检 + 幂等恢复语义(#71-2/3)
ok(pub.includes("publish integrity check") && pub.includes("npm view"), "publish 有 10 包完整性终检");
ok(pub.includes("已在 npm,跳过") && pub.includes("workflow_dispatch"), "幂等跳过 + 手动重跑入口");

// ⑤ bump 覆盖面(#71-8):roundtrip 后全 manifest 一致且依赖区间为 ^<版本>
const ver0 = JSON.parse(readFileSync("package.json", "utf8")).version;
execFileSync(process.execPath, ["tools/bump-version.mjs", "--bump"], { stdio: "pipe" });
const ver = JSON.parse(readFileSync("package.json", "utf8")).version;
let allSame = true;
let ranges = true;
for (const f of ["package.json", ...execFileSync("bash", ["-c", "ls packages/*/package.json"], { encoding: "utf8" }).trim().split("\n")]) {
  const j = JSON.parse(readFileSync(f, "utf8"));
  if (j.version !== ver) allSame = false;
  for (const dep of Object.keys(j.dependencies ?? {})) if (dep.startsWith("@cospi/") && !["workspace:*", `^${ver}`].includes(j.dependencies[dep])) ranges = false;
  for (const dep of Object.keys(j.devDependencies ?? {})) if (dep.startsWith("@cospi/") && !["workspace:*", `^${ver}`].includes(j.devDependencies[dep])) ranges = false;
}
ok(allSame, `bump --bump 后全部 manifest 版本一致(${ver})`);
ok(ranges, "公开依赖区间恰为 ^<版本>");
execFileSync(process.execPath, ["tools/bump-version.mjs", "--set", ver0], { stdio: "pipe" });
ok(JSON.parse(readFileSync("package.json", "utf8")).version === ver0, `--set 复位(${ver0})`);

console.log(fails ? `release-pipeline-test: ${fails} 处失败` : "release-pipeline-test: OK");
if (fails) process.exit(1);
