// 顶层目录/文件白名单一致性守卫(issue#286)。
//
// 为什么要有这条链:新增一个**顶层资产目录**必须同时改 4 处,漏一处是**静默**漏洞——
//   · 漏 `VERSIONED_DIRS` ⇒ 该目录不进版本层 ⇒ `assetManifestStamp()` 的 walk() 扫不到 ⇒ 回滚面留洞。
//     这一处最危险:目录照样被 create 生成、照样能放文件、`canPath()` 照样能归位,
//     只是不参与版本契约,直到要回滚旧版才暴露。
//   · 漏 `TOP_LEVEL_WHITELIST` ⇒ `cospi create` 不生成该目录 ⇒ 版本层去 walk 一个**根本不存在**的目录
//     ⇒ walk() 的 `catch { return; }` 把它当"空面"咽掉 ⇒ 每个新工程该面恒空,同样一声不吭。
//
// 判据取「集合关系」不取「写死的数」(AGENTS §6:派生数不进正文 ⇒ 名单每次从真源解析)。
// 两个维度**分开判**:目录名(TOP_LEVEL_WHITELIST / EXTRA_OVERLAY_DIRS / VERSIONED_DIRS / scaffold 兼容目录)
// 与文件名(ROOT_TEMPLATE_FILES / TEMPLATE_PROTECTED / VERSIONED_FILES)不同维度,混着写会出恒真断言。
// 解析式失效 = 红:名单改名了却扫出空集合,那条"一致性"就是假的。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

function read(rel) {
  if (!existsSync(join(ROOT, rel))) {
    console.error(`toplevel-guard: 真源缺失 —— ${rel} 读不到(名单搬家了要同步改本守卫,别让它扫空面)`);
    process.exit(1);
  }
  return readFileSync(join(ROOT, rel), "utf8");
}

/** 抠一个 `const NAME = [...]` 数组字面量。抠不到 = 红(名单改名 ⇒ 空集合 ≠ 名单为空)。 */
function list(src, file, name) {
  const m = src.match(new RegExp(`(?:const|export const)\\s+${name}\\s*(?::[^=\\n]*)?=\\s*\\[([^\\]]*)\\]`));
  if (!m) {
    console.error(`toplevel-guard: ${file} 里取不到 ${name}(解析式失效 ⇒ 扫面为假,不接受"扫到 0 项 = 通过")`);
    process.exit(1);
  }
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

const manifestSrc = read("packages/cli/src/manifest.ts");
const templateSrc = read("packages/cli/src/template.ts");
const pathsSrc = read("packages/core/src/paths.ts");
const scaffoldSrc = read("packages/cli/src/scaffold.ts");

const CFG = {
  topLevel: list(manifestSrc, "manifest.ts", "TOP_LEVEL_WHITELIST"),
  overlayDirs: list(templateSrc, "template.ts", "EXTRA_OVERLAY_DIRS"),
  rootTemplateFiles: list(templateSrc, "template.ts", "ROOT_TEMPLATE_FILES"),
  templateProtected: list(templateSrc, "template.ts", "TEMPLATE_PROTECTED"),
  versionedDirs: list(pathsSrc, "paths.ts", "VERSIONED_DIRS"),
  versionedFiles: list(pathsSrc, "paths.ts", "VERSIONED_FILES"),
  // scaffold.ts 的"兼容目录"循环:create 除白名单外另外 mkdir 的顶层目录(assets / workers)。
  scaffoldCompat: (() => {
    const m = scaffoldSrc.match(/for \(const d of \[([^\]]*)\]\) \{\s*\n\s*mkdirSync\(join\(home, d\)/);
    if (!m) {
      console.error("toplevel-guard: scaffold.ts 里取不到兼容目录循环(形状变了 ⇒ 版本层覆盖面判定失真)");
      process.exit(1);
    }
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  })(),
};

// ---------- 判定(纯函数:真配置与"故意漏一处"的模拟配置走同一条式子) ----------

/** @returns {string[]} 人话问题清单;空 = 一致。 */
function check(cfg) {
  const problems = [];
  // create 会生成 / 模板可叠加进去的顶层目录 = 版本层"该覆盖到"的面。
  const scaffoldable = new Set([...cfg.topLevel, ...cfg.overlayDirs, ...cfg.scaffoldCompat]);

  // D1 版本层扫一个 create 不生成的目录 ⇒ 每个新工程该面恒空,且 walk() 把 ENOENT 当空面咽掉。
  for (const d of cfg.versionedDirs) if (!scaffoldable.has(d)) problems.push(`D1 版本层目录不在可生成面: ${d}/`);
  // D2 目录名同时在白名单与"额外可叠面" ⇒ template.ts 的 `TOP_LEVEL_WHITELIST ∪ EXTRA_OVERLAY_DIRS`
  //    判定出现两条同义路径,改一处忘另一处时"看起来仍通过"。
  for (const d of cfg.overlayDirs) if (cfg.topLevel.includes(d)) problems.push(`D2 目录既在 TOP_LEVEL_WHITELIST 又在 EXTRA_OVERLAY_DIRS: ${d}/`);

  // F1 文件名维度:同名既"模板可写"又"底座保护" ⇒ 保护声明自相矛盾。
  for (const f of cfg.templateProtected) if (cfg.rootTemplateFiles.includes(f)) problems.push(`F1 文件既受底座保护又列在模板可写面: ${f}`);
  // F2 文件名维度:版本层文件模板可写 ⇒ 模板能改版本层内容 ⇒ 票面摘要不可重放(同一模板装两次得两个 digest)。
  for (const f of cfg.versionedFiles) if (cfg.rootTemplateFiles.includes(f)) problems.push(`F2 版本层文件出现在模板可写面: ${f}`);

  return problems;
}

// ---------- ① 真配置 ----------

const problems = check(CFG);

// ---------- ② 自检:守卫必须真的会拦(否则"跑过了"不等于"会拦") ----------
// 两个维度各注入一处真实漂移,任一处没被判红 = 这条链不咬人,本守卫自己先算失败。
//  · 目录维度:模拟 issue#293 的路径 —— 给员工资产新开 `employee/`,只登记进版本层、忘了进 create 白名单。
//  · 文件维度:把 `package.json` 加进模板可写面(它已在底座保护清单里)。
const LEAK_DIR = { ...CFG, versionedDirs: [...CFG.versionedDirs, "employee"] };
const LEAK_FILE = { ...CFG, rootTemplateFiles: [...CFG.rootTemplateFiles, "package.json"] };
const MISSES = [
  ["目录维度:VERSIONED_DIRS 里塞一个 create 不生成的 `employee/`", LEAK_DIR, (v) => v.some((p) => p.startsWith("D1") && p.includes("employee"))],
  ["文件维度:把受保护的 `package.json` 放进模板可写面", LEAK_FILE, (v) => v.some((p) => p.startsWith("F1") && p.includes("package.json"))],
].filter(([desc, cfg, caught]) => !caught(check(cfg))).map(([desc]) => desc);

let failed = false;
if (problems.length) {
  console.error(`toplevel-guard: 4 处白名单不一致 ${problems.length} 处:`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  failed = true;
}
if (MISSES.length) {
  console.error("toplevel-guard: 自检失败 —— 下面两处注入漂移没有被判红(= 守卫不咬人):");
  for (const m of MISSES) console.error(`  ✗ ${m}`);
  failed = true;
}
if (failed) process.exit(1);

// ---------- ③ 当前顶层目录清单(供 docs/capabilities.generated.md 引用,不手抄) ----------

const versioned = new Set(CFG.versionedDirs);
const all = [...new Set([...CFG.topLevel, ...CFG.scaffoldCompat, ...CFG.overlayDirs])].sort();
console.log(`toplevel-guard: clean(${all.length} 个顶层目录)`);
console.log(`  顶层目录清单: ${all.map((d) => (versioned.has(d) ? `${d}(进版本层)` : `${d}(不进版本层)`)).join(" ")}`);
