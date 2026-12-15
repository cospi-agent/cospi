// 发包前置:把仓库内置资产暂存进 cospi 包的 builtin/(随 @cospi/cli 交付)——
// ① 内置插件(plugins/*.ts)→ builtin/(`cospi create` 受管落盘到标准树 plugins/);
// ② 开发基座模板(packages/cli/templates/**:AGENTS.md、skills/×3、config/mcp.json)→ builtin/templates/
//    (create 受管落盘:内容 hash 记账,升级/重复 create 不覆盖用户改写)。
// 用法:node tools/stage-builtin.mjs [目标目录](缺省 packages/cli/builtin);输出受管文件清单。
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const repoRoot = new URL("..", import.meta.url).pathname;
const pluginSrc = join(repoRoot, "plugins");
const tplSrc = join(repoRoot, "packages", "cli", "templates");
const dest = process.argv[2] ? resolve(process.argv[2]) : join(repoRoot, "packages", "cli", "builtin");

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
