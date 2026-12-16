// 发布装配(node 不给 node_modules 里的 .ts 剥类型——已装包必须是 JS):
// 1) tsc 一把编全部包到 .build/(rewriteRelativeImportExtensions: ./x.ts → ./x.js,同时出 d.ts);
// 2) 每包装配到 /tmp/cospi-publish/<name>/:dist/(编译产物,拍平 src 层)+ 改写清单(exports→dist、bin→dist、workspace:*→实版本);
// 3) 发布从装配目录取(npm publish /tmp/cospi-publish/<name>)。仓库开发仍是 TS 直跑,零构建不变。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const repoRoot = new URL("..", import.meta.url).pathname;
const buildDir = join(repoRoot, ".build");
const outRoot = "/tmp/cospi-publish";

// 0) 内置插件暂存(cospi 包携带)
execFileSync(process.execPath, [join(repoRoot, "tools", "stage-builtin.mjs")], { stdio: "inherit" });

// 1) 编译
rmSync(buildDir, { recursive: true, force: true });
execFileSync(join(repoRoot, "node_modules", ".bin", "tsc"), ["-p", join(repoRoot, "tsconfig.build.json")], { cwd: repoRoot, stdio: "inherit" });

const packages = ["core", "repofs", "channel", "plugin", "modelgw", "router", "kernel", "mcp", "webview", "cli", "magpie-plugin"];
const versions = Object.fromEntries(
  packages.map((p) => [JSON.parse(readFileSync(join(repoRoot, "packages", p, "package.json"), "utf8")).name, JSON.parse(readFileSync(join(repoRoot, "packages", p, "package.json"), "utf8")).version]),
);

rmSync(outRoot, { recursive: true, force: true });
for (const pkg of packages) {
  const src = join(repoRoot, "packages", pkg);
  const manifest = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
  const compiled = join(buildDir, pkg, ...(pkg === "magpie-plugin" ? [] : ["src"]));
  const dest = join(outRoot, manifest.name.replace("@", "").replace("/", "-"));
  mkdirSync(join(dest, "dist"), { recursive: true });
  cpSync(compiled, join(dest, "dist"), { recursive: true });

  // 清单改写:exports/bin 指向 dist;workspace:* → 实版本;只留运行所需。
  manifest.exports = { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } };
  // provenance 校验要求 repository.url 与发布仓匹配(E422 教训):暂存清单统一钉正。
  manifest.repository = { type: "git", url: "git+https://github.com/cospi-agent/cospi.git" };
  manifest.bugs = { url: "https://github.com/cospi-agent/cospi/issues" };
  manifest.homepage = manifest.homepage ?? "https://cospi-agent.github.io/cospi/";
  if (manifest.bin) {
    manifest.bin = Object.fromEntries(Object.entries(manifest.bin).map(([k, v]) => [k, "./dist/" + String(v).split("/").pop().replace(/\.ts$/, ".js")]));
    for (const b of Object.values(manifest.bin)) {
      const f = join(dest, String(b));
      if (existsSync(f)) {
        const body = readFileSync(f, "utf8");
        if (!body.startsWith("#!")) writeFileSync(f, `#!/usr/bin/env node\n${body}`);
      }
    }
  }
  const fixDeps = (deps) =>
    Object.fromEntries(Object.entries(deps ?? {}).map(([k, v]) => [k, String(v).startsWith("workspace:") ? `^${versions[k] ?? "*"}` : v]));
  manifest.dependencies = fixDeps(manifest.dependencies);
  delete manifest.devDependencies;
  delete manifest.scripts;
  if (pkg === "cli") {
    // 内置插件 + README 随包(cospi init 从 builtin/ 拷贝);Starter Kit 模板随包(issue#55 验收:发包含 templates/)
    cpSync(join(src, "builtin"), join(dest, "builtin"), { recursive: true });
    if (existsSync(join(src, "templates"))) cpSync(join(src, "templates"), join(dest, "templates"), { recursive: true });
  }
  if (pkg === "webview") {
    // 静态面板(Vite 产物 web/)随包
    cpSync(join(src, "web"), join(dest, "web"), { recursive: true });
    manifest.exports = {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    };
  }
  if (pkg === "magpie-plugin") {
    manifest.exports = { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } };
    manifest.files = ["dist", "README.md", "LICENSE"];
    cpSync(join(src, "LICENSE"), join(dest, "LICENSE"));
  }
  if (existsSync(join(src, "README.md"))) cpSync(join(src, "README.md"), join(dest, "README.md"));
  if (existsSync(join(repoRoot, "LICENSE"))) cpSync(join(repoRoot, "LICENSE"), join(dest, "LICENSE"));
  // files 白名单按暂存目录实际存在取并集(在全部拷贝之后算):源清单常只写 ["src","builtin"] 之类——
  // 拷进暂存的 templates/(cli)与 web/(webview)若不进 files,npm pack 直接不带(release-smoke 实测抓到)。
  manifest.files = ["dist", ...["builtin", "templates", "web", "README.md", "LICENSE"].filter((f) => existsSync(join(dest, f)))];
  writeFileSync(join(dest, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`build-packages: ${manifest.name}@${manifest.version} → ${dest}`);
}
console.log(`build-packages: ${packages.length} 个包装配完毕 → ${outRoot}`);
