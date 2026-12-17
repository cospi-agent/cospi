// issue#83 验收:lockfile 版本解析 fixture——四格式(pnpm v5.4/v6/v9、npm v1/v3、yarn v1/berry、bun 文本)×
// 缩进/带引号/范围声明变体,断言解析逐项正确;串行误报回归(core 不许吃到 react 的版本)+ 一条「版本真不一致」
// 用例走 checkDeps 确保真问题仍报错(修误报不许修聋)。
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDeps, lockedVersions } from "../packages/cli/src/upgrade.ts";

const T = mkdtempSync(join(tmpdir(), "cospi-lock-parse-"));
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const CANON = { "pnpm-v9.yaml": "pnpm-lock.yaml", "pnpm-v6.yaml": "pnpm-lock.yaml", "package-lock-v3.json": "package-lock.json", "package-lock-v1.json": "package-lock.json", "yarn-v1.lock": "yarn.lock", "yarn-berry.lock": "yarn.lock", "bun.lock": "bun.lock" };
const feed = (name, text, want) => {
  // 分发按真实 lockfile 文件名走:各 fixture 落到独立子目录的规范名下(别名只作用例标签)。
  const dir = join(T, name);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, CANON[name]);
  writeFileSync(p, text);
  const got = lockedVersions(p, ["@cospi/core", "@cospi/cli"]);
  for (const [n, v] of Object.entries(want)) ok(got?.[n] === v, `${name} ${n}=${got?.[n] ?? "null"}(真值 ${v})`);
};

// ① pnpm v9 标准 importers(串行回归:core 之后的 react version 不许冒领到 core 头上)
feed("pnpm-v9.yaml", `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@cospi/core':
        specifier: 0.4.14
        version: 0.4.14
      react:
        specifier: ^19
        version: 19.0.0
    devDependencies:
      "@cospi/cli":
        specifier: 0.4.14
        version: 0.4.14
`, { "@cospi/core": "0.4.14", "@cospi/cli": "0.4.14" });

// ② pnpm v5.4/v6(旧式 importers:specifiers 声明段 + 内联解析值;老版整体漏读的回归)
feed("pnpm-v6.yaml", `lockfileVersion: 5.4

importers:
  .:
    specifiers:
      '@cospi/core': 0.4.14
      react: ^18
    dependencies:
      '@cospi/core': 0.4.14
      react: 18.2.0
`, { "@cospi/core": "0.4.14", "@cospi/cli": null });

// ③ npm v3 / v1
feed("package-lock-v3.json", JSON.stringify({
  lockfileVersion: 3,
  packages: { "node_modules/@cospi/core": { version: "0.4.14" }, "node_modules/react": { version: "19.0.0" } },
}), { "@cospi/core": "0.4.14" });
feed("package-lock-v1.json", JSON.stringify({
  lockfileVersion: 1,
  dependencies: { "@cospi/core": { version: "0.4.14" }, react: { version: "19.0.0" } },
}), { "@cospi/core": "0.4.14" });

// ④ yarn v1(多 spec 逗号表 + 双引号)与 berry(name@npm: 形)——cli 不许吃到 react 的版本
feed("yarn-v1.lock", `"@cospi/core@0.4.14", "@cospi/core@^0.4.14":
  version "0.4.14"

react@^19.0.0:
  version "19.0.0"

"@cospi/cli@0.4.14":
  version "0.4.14"
`, { "@cospi/core": "0.4.14", "@cospi/cli": "0.4.14" });
feed("yarn-berry.lock", `"@cospi/core@npm:0.4.14":
  version: 0.4.14

"react@npm:^19.0.0":
  version: 19.0.0

"@cospi/cli@npm:0.4.14":
  version: 0.4.14
`, { "@cospi/core": "0.4.14", "@cospi/cli": "0.4.14" });

// ⑤ bun.lock(文本,键行内联版本)
feed("bun.lock", `{
  "lockfileVersion": 1,
  "workspaces": { "": { "dependencies": { "@cospi/core": "0.4.14" } } },
  "packages": {
    "@cospi/core@0.4.14": ["@cospi/core@0.4.14", "", {}, "sha512-x"],
    "react@19.0.0": ["react@19.0.0", "", {}, "sha512-y"],
  }
}
`, { "@cospi/core": "0.4.14" });

// ⑥ 真不一致仍报错(修误报不许修聋):锁=0.4.14 / node_modules=0.4.13 → checkDeps 必报 lockfile 错
{
  const home = join(T, "home");
  mkdirSync(join(home, "node_modules", "@cospi", "core"), { recursive: true });
  writeFileSync(join(home, "package.json"), JSON.stringify({ dependencies: { "@cospi/core": "0.4.14" } }));
  writeFileSync(join(home, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3,
    packages: { "": { dependencies: { "@cospi/core": "0.4.14" } }, "node_modules/@cospi/core": { version: "0.4.14" } },
  }));
  writeFileSync(join(home, "node_modules", "@cospi", "core", "package.json"), JSON.stringify({ name: "@cospi/core", version: "0.4.13" }));
  const dep = checkDeps(home);
  ok(dep.issues.some((i) => i.code === "lockfile" && i.level === "error"), `真不一致仍报错(实录:${dep.issues.map((i) => i.code).join(",") || "无"})`);
}

// ⑦ issue#103:目录型 file: 依赖——npm v3 link 形(node_modules 条目无 version,版本在 resolved 目标块)解析得出;
//   path-pin 值(file:/link: 前缀、yarn link 哨兵)不做 semver 比对;真缺条目仍报错(修误报不许修聋)。
{
  // (a) npm v3 link 形:解析目标块版本,checkDeps 零误报
  const home = join(T, "home-link");
  mkdirSync(join(home, "node_modules", "pkg-p"), { recursive: true });
  mkdirSync(join(home, "fixtures", "pkg-p"), { recursive: true });
  writeFileSync(join(home, "package.json"), JSON.stringify({ dependencies: { "pkg-p": "file:./fixtures/pkg-p" } }));
  writeFileSync(join(home, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { "pkg-p": "file:./fixtures/pkg-p" } },
      "node_modules/pkg-p": { resolved: "fixtures/pkg-p", link: true },
      "fixtures/pkg-p": { name: "pkg-p", version: "1.0.0" },
    },
  }));
  writeFileSync(join(home, "node_modules", "pkg-p", "package.json"), JSON.stringify({ name: "pkg-p", version: "1.0.0" }));
  ok(lockedVersions(join(home, "package-lock.json"), ["pkg-p"])?.["pkg-p"] === "1.0.0", "npm link 形解析目标块版本(=1.0.0)");
  const dep = checkDeps(home);
  ok(!dep.issues.some((i) => i.code === "lockfile"), `目录型 file: 依赖零误报(实录:${dep.issues.map((i) => i.text).join(" | ") || "无"})`);

  // (b) path-pin 值跳过 semver 比对:yarn v1 形解析值=file:./p(非数字形)→ 不报「不一致」
  const home2 = join(T, "home-pin");
  mkdirSync(join(home2, "node_modules", "pkg-p"), { recursive: true });
  writeFileSync(join(home2, "package.json"), JSON.stringify({ dependencies: { "pkg-p": "file:./p" } }));
  writeFileSync(join(home2, "yarn.lock"), `"pkg-p@file:./p":
  version "file:./p"
`);
  writeFileSync(join(home2, "node_modules", "pkg-p", "package.json"), JSON.stringify({ name: "pkg-p", version: "1.0.0" }));
  const dep2 = checkDeps(home2);
  ok(!dep2.issues.some((i) => i.code === "lockfile"), `path-pin 值跳过 semver 比对(实录:${dep2.issues.map((i) => i.text).join(" | ") || "无"})`);

  // (c) 真缺条目仍报错:声明 file: 依赖但 lockfile 无任何条目 → 「缺解析版本」保持
  const home3 = join(T, "home-missing");
  mkdirSync(join(home3, "node_modules", "pkg-p"), { recursive: true });
  writeFileSync(join(home3, "package.json"), JSON.stringify({ dependencies: { "pkg-p": "file:./p" } }));
  writeFileSync(join(home3, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "pkg-p": "file:./p" } } } }));
  writeFileSync(join(home3, "node_modules", "pkg-p", "package.json"), JSON.stringify({ name: "pkg-p", version: "1.0.0" }));
  const dep3 = checkDeps(home3);
  ok(dep3.issues.some((i) => i.code === "lockfile" && /解析版本/.test(i.text)), `真缺条目仍报错(实录:${dep3.issues.map((i) => i.code).join(",") || "无"})`);
}

rmSync(T, { recursive: true, force: true });
if (fails) { console.error(`lock-parse: ${fails} 项失败`); process.exit(1); }
console.log("lock-parse: 全绿 ✓");
