// 发包前置:把仓库内置插件(extensions/*.ts)暂存进 cospi 包的 builtin/ ——
// `cospi init` 再把它们拷到 stateDir 旁 extensions/(三态解析第一支:仓库/初始化布局即用)。
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const repoRoot = new URL("..", import.meta.url).pathname;
const src = join(repoRoot, "extensions");
const dest = join(repoRoot, "packages", "cli", "builtin");

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
const files = readdirSync(src).filter((f) => f.endsWith(".ts"));
for (const f of files) copyFileSync(join(src, f), join(dest, f));
console.log(`stage-builtin: ${files.length} 个内置插件 → packages/cli/builtin/`);
