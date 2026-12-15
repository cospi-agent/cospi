// 发包前置:把仓库内置资产暂存进 cospi 包的 builtin/(随 @cospi/cli 交付)——
// ① 内置插件(plugins/*.ts)→ builtin/(`cospi create` 受管落盘到标准树 plugins/);
// ② 开发基座模板(packages/cli/templates/**:AGENTS.md、skills/×3、config/mcp.json)→ builtin/templates/
//    (create 受管落盘:内容 hash 记账,升级/重复 create 不覆盖用户改写)。
// 用法:node tools/stage-builtin.mjs [目标目录](缺省 packages/cli/builtin);输出受管文件清单。
//      node tools/stage-builtin.mjs --check —— 只校验不落盘:plugins/*.ts 与 builtin/*.ts 字节一致性,
//      任一不同步(改一处漏同步/多文件/少文件)退出非 0(CI 守卫,防发布包与源码漂移)。
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const checkOnly = process.argv.includes("--check");

const repoRoot = new URL("..", import.meta.url).pathname;
const pluginSrc = join(repoRoot, "plugins");
const tplSrc = join(repoRoot, "packages", "cli", "templates");
const destArg = process.argv.find((a, i) => i >= 2 && a !== "--check");
const dest = destArg ? resolve(destArg) : join(repoRoot, "packages", "cli", "builtin");

if (checkOnly) {
  // 一致性守卫(字节级):plugins/ 是唯一真源,builtin/ 是发包快照——漂移即红。
  const src = readdirSync(pluginSrc).filter((f) => f.endsWith(".ts")).sort();
  const built = readdirSync(dest).filter((f) => f.endsWith(".ts")).sort();
  const problems = [];
  for (const f of src) {
    if (!built.includes(f)) problems.push(`缺文件: builtin/${f}(plugins/ 有,builtin/ 没有——漏跑 stage-builtin)`);
    else if (!readFileSync(join(pluginSrc, f)).equals(readFileSync(join(dest, f)))) problems.push(`内容漂移: ${f}(plugins/ 与 builtin/ 字节不一致)`);
  }
  for (const f of built) {
    if (!src.includes(f)) problems.push(`多文件: builtin/${f}(plugins/ 已无此文件,发包快照过期)`);
  }
  if (problems.length) {
    for (const p of problems) console.error(`stage-builtin --check: ${p}`);
    console.error(`stage-builtin --check: ${problems.length} 处漂移(真源 plugins/ → 快照 builtin/,重跑 node tools/stage-builtin.mjs 落盘)`);
    process.exit(1);
  }
  console.log(`stage-builtin --check: clean(${src.length} 个内置插件字节一致)`);
  process.exit(0);
}

/** 递归复制,同时收集受管文件清单。 */
function copyTree(src, into, out) {
  mkdirSync(into, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(into, e.name);
    if (e.isDirectory()) copyTree(s, d, out);
    else {
      copyFileSync(s, d);
      out.push(d);
    }
  }
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

const plugins = readdirSync(pluginSrc).filter((f) => f.endsWith(".ts"));
for (const f of plugins) copyFileSync(join(pluginSrc, f), join(dest, f));

const managed = plugins.map((f) => join(dest, f));
copyTree(tplSrc, join(dest, "templates"), managed);

console.log(`stage-builtin: ${plugins.length} 个内置插件 + ${managed.length - plugins.length} 个基座模板 → ${relative(repoRoot, dest)}/`);
console.log("受管文件清单:");
for (const p of [...managed].sort()) console.log(`  ${relative(repoRoot, p)}`);
