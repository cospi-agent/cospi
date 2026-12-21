// issue#176 主链解析与 4 道闸的机判断言(零网络、零模型、纯本地夹具)。
// 跑法:node tools/marketresolve-test.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chainGates, chainSourcesOf, compareStateFace, mainRepoRoot, readChainFile, resolveModuleRefs, stateFace } from "../packages/cli/src/marketresolve.ts";

let fail = 0;
function check(cond, label) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    return;
  }
  console.log(`  ✗ ${label}`);
  fail++;
}

const fix = mkdtempSync(join(tmpdir(), "mkt-resolve-"));
const fix2 = mkdtempSync(join(tmpdir(), "mkt-src-"));

// ── 1. 主仓直读链查找键:缺省 ../cospi(相对 cwd),COSPI_ROOT = COSPI_REPO 别名 ──
console.log("主仓直读链查找键");
check(mainRepoRoot(fix, {}) === resolve(fix, "../cospi"), "未配键 ⇒ 缺省 ../cospi(相对 cwd,不是相对主仓根)");
check(mainRepoRoot(fix, { COSPI_REPO: "~/cospi" }) === join(homedir(), "cospi"), "COSPI_REPO 指 ~/ 时展开主目录");
check(mainRepoRoot(fix, { COSPI_ROOT: "~/mkt" }) === join(homedir(), "mkt"), "COSPI_ROOT 与 COSPI_REPO 同键(别名),两者都展开 ~/");
check(mainRepoRoot(fix, { COSPI_REPO: "relative/repo", COSPI_ROOT: "~/abs" }) === resolve(fix, "relative/repo"), "两键同时存在 ⇒ 取 COSPI_REPO(不按字母序取别名)");

// ── 2. 主链直读链三形态 + COSPI_NO_NPM ──
console.log("主链直读链三形态");
const srcFix = mkdtempSync(join(tmpdir(), "mkt-src-"));
mkdirSync(join(srcFix, "plugins"), { recursive: true });
writeFileSync(join(srcFix, "plugins", "custom-channel-bridge.ts"), "export default {};\n");
const fileSpec = process.platform === "win32" ? `file:///${srcFix.replace(/\\/g, "/")}` : `file://${srcFix}`;
const fileSources = chainSourcesOf(fix, { COSPI_MARKETPLACE_URL: fileSpec, COSPI_NO_NPM: "1" });
check(fileSources.length === 2 && fileSources[0].root === null, "主仓直读链 + 主链不参与 ⇒ 两条链分别点名(不打包成一条)");
check(fileSources.some((s) => s.skip?.includes("file: 形态")), "file:/file:// ⇒ 只当市场条目用,不参与升级链解析");
const relSources = chainSourcesOf(fix, { COSPI_MARKETPLACE_URL: join(fix, "nope-src") });
check(relSources.length === 2 && relSources[1].kind === "npm" && relSources[1].root === null, "主链相对 cwd 解析(不在主仓内的 file: 不参与,也不外取)");
check(chainSourcesOf(fix, {}).length === 1 && chainSourcesOf(fix, {}).every((s) => s.root === null), "两个键都没配 ⇒ 空清单 + 显式跳过(非静默、非拒写)");
const gitSources = chainSourcesOf(fix, { COSPI_MARKETPLACE_URL: "git+https://github.com/cospi-agent/marketplace.git" });
check(gitSources.length === 2 && gitSources[1].kind === "git" && gitSources[1].skip !== undefined, "git:/git+https: ⇒ 主仓主链 resolver 形态(本轮不 clone),显式点名");
const npmSkip = chainSourcesOf(fix, { COSPI_MARKETPLACE_URL: "@cospi/marketplace", COSPI_NO_NPM: "1" });
check(npmSkip[1]?.skip?.includes("COSPI_NO_NPM=1") === true, "COSPI_NO_NPM=1 ⇒ 跳 npm 链并点名(与 npm 主链键成对)");
check(chainSourcesOf(fix, {}).length === 1 && chainSourcesOf(fix, {}).every((s) => s.root === null), "两个键都没配 ⇒ 空清单 + 显式跳过(非静默、非拒写)");

// ── 3. 链清单读取 + 链判 4 道闸(A1/A2 双向牙)──
console.log("链判 4 道闸");
const chainDir = srcFix;
mkdirSync(join(chainDir, "v0.8.0"), { recursive: true });
const chainFile = join(chainDir, "v0.8.0", "chain.json");
writeFileSync(join(chainDir, "007-x.mjs"), "export default {};\n");

check(readChainFile(srcFix, "0.9.9") === null, "没有 v<to>/chain.json ⇒ null(空清单不是错误)");
writeFileSync(chainFile, JSON.stringify([{ id: "c-plain", from: "0.7.1", to: "0.8.0" }]));
const chain1 = readChainFile(srcFix, "0.8.0");
check(chain1 !== null && chainGates(chain1.chain, "0.7.1", "0.8.0", srcFix).length === 0, "A1 反例:未标 break ⇒ 默认兼容直过(防误报=全拒)");

writeFileSync(chainFile, JSON.stringify([{ id: "c-nomig", to: "0.8.0", break: true }]));
const chain2 = readChainFile(srcFix, "0.8.0");
const gates1 = chainGates(chain2.chain, "0.7.1", "0.8.0", srcFix);
check(gates1.length === 1 && gates1[0].includes("c-nomig") && gates1[0].includes("标 break 未带配套迁移"), `A2① 标 break 未带配套迁移 ⇒ 拒 + 点名:${gates1.join(";")}`);

writeFileSync(chainFile, JSON.stringify([{ id: "c-missing", to: "0.8.0", break: true, migration: "007-ghost.mjs" }]));
const chain3 = readChainFile(srcFix, "0.8.0");
const gates2 = chainGates(chain3.chain, "0.7.1", "0.8.0", srcFix);
check(gates2.length === 1 && gates2[0].includes("007-ghost.mjs 缺"), `A2② 配套迁移缺 ⇒ 拒 + 点名(做不了迁移):${gates2.join(";")}`);

writeFileSync(chainFile, JSON.stringify([{ id: "c-ok", to: "0.8.0", break: true, migration: "007-x.mjs" }]));
const chain4 = readChainFile(srcFix, "0.8.0");
check(chainGates(chain4.chain, "0.7.1", "0.8.0", srcFix).length === 0, "A2 反例:真破坏 + 带迁移 ⇒ 放行(禁一刀切全拒)");
check(chainGates(chain4.chain, "0.7.1", "0.8.0", srcFix, ["007-x.mjs"]).length === 0, "已记号的迁移 ⇒ 不重放(applied 生效)");

writeFileSync(chainFile, JSON.stringify([{ id: "c-rollback", to: "0.8.0", break: true, migration: "007-x.mjs", rollback: "none" }]));
const chain5 = readChainFile(srcFix, "0.8.0");
const gates3 = chainGates(chain5.chain, "0.7.1", "0.8.0", srcFix);
check(gates3.length === 1 && gates3[0].includes('rollback:"none"'), `无回滚方案 ⇒ 拒 + 点名(静默吞老用户数据):${gates3.join(";")}`);

writeFileSync(chainFile, JSON.stringify([{ id: "c-seed", from: "*→*", to: "0.8.0", break: true }]));
const chain6 = readChainFile(srcFix, "0.8.0");
check(chainGates(chain6.chain, "0.7.1", "0.8.0", srcFix).length === 1, "旧 `*→*` 通配种子 ⇒ 也点名(issue#157:事实全开不许静默放过)");
check(chainGates([{ id: "c-nobreak", from: "0.7.1", to: "0.8.0" }], "0.7.1", "0.8.0", srcFix).length === 0, "from 段精确但没标 break ⇒ 不参与(空/未标不是错误)");
check(chainGates(chain6.chain, null, "0.8.0", srcFix).length === 0, "from 段未知(新装/未登记)⇒ 空链不参与");

writeFileSync(chainFile, "{ not json");
check(readChainFile(srcFix, "0.8.0")?.chain.length === 0, "链清单坏文件 ⇒ 空链 + 点名,不猜内容");
writeFileSync(chainFile, JSON.stringify([{ to: "0.8.0", break: true }]));
check(readChainFile(srcFix, "0.8.0")?.chain.length === 0, "缺 id 的条目 ⇒ 整份按默认兼容直过");

// ── 4. 主链 resolver:两种形态 + 双反例 ──
console.log("主链 resolver 与双反例");
const proj = mkdtempSync(join(tmpdir(), "mkt-proj-"));
const home = join(proj, "home");
const project = join(proj, "project");
mkdirSync(join(home, ".cospi", "plugins"), { recursive: true });
mkdirSync(join(project, "node_modules"), { recursive: true });
const roots = [home, project, fix2];

check(resolveModuleRefs(["plugins/ghost.ts"], roots)[0].dir === null, "反例① 指向不存在文件的引用 ⇒ 标 unresolved(不留静默空清单)");
check(resolveModuleRefs(["@cospi/telegram", "@cospi/discord", "@cospi/self-review", "@cospi/custom-channel-bridge"], roots).every((r) => r.resolved === null), "反例② 空 node_modules ⇒ 4 条全标 unresolved(不许静默 0 可载 0 渠道)");

writeFileSync(join(home, ".cospi", "plugins", "self-review.ts"), "export default {};\n");
check(resolveModuleRefs(["plugins/self-review.ts"], roots)[0].dir !== null, "stateDir/plugins/ 自供形态可解析(主仓直读链与主链不打包)");

const pkgDir = join(project, "node_modules", "@cospi", "archive");
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@cospi/archive", version: "0.7.1" }));
check(resolveModuleRefs(["@cospi/archive"], roots)[0].resolved === "@cospi/archive@0.7.1", "单实例 ⇒ 包名形态按 name+version 解析");
check(resolveModuleRefs(["@cospi/archive"], [project])[0].resolved === "@cospi/archive@0.7.1", "同一份包在两个解析根里同名 ⇒ 单实例去重后仍解析得到");

// ── 5. 数据面比对(防静默吞老用户数据)──
console.log("数据面比对");
writeFileSync(join(home, ".cospi", "plugins.json"), "[]");
mkdirSync(join(home, ".cospi", "config", "mcp"), { recursive: true });
writeFileSync(join(home, ".cospi", "config", "mcp", "search.json"), '{"url":"file:/x"}');
const faceBefore = stateFace(home);
check(compareStateFace(faceBefore, faceBefore, []).length === 0, "同一份面自比 ⇒ 0 缺项(自证比较器不误报)");
const want = { files: { "config/mcp/search.json": "abc12345", "plugins/ghost.ts": "def45678" }, tables: ["tickets", "ghost_table"], columns: { tickets: ["id", "ghost_col"] }, grants: ["mcp:search:code", "file:/tmp/x"] };
const faceMiss = compareStateFace(faceBefore, want, ["plugins/ghost.ts"]);
check(faceMiss.some((g) => g.includes("config/mcp/search.json")) && faceMiss.some((g) => g.includes("库表 tickets")), "缺项 ⇒ 点名到文件/库表/字段/授权键(exempt 除外)");
check(!faceMiss.some((g) => g.includes("plugins/ghost.ts")), "exempt 名单里的项不参与比对(契约声明它不该存在)");

rmSync(fix, { recursive: true, force: true });
rmSync(fix2, { recursive: true, force: true });
rmSync(srcFix, { recursive: true, force: true });
rmSync(proj, { recursive: true, force: true });
console.log(fail === 0 ? "\n主链解析:全部断言通过" : `\n主链解析:${fail} 条失败`);
process.exitCode = fail === 0 ? 0 : 1;
