// module 四形制(issue:插件装载面):本地 .ts / 本地 .js(不限 TS)/ bare 包名(node_modules)/ @cospi/* 未装明确报错。
// 本地路径双基点解析:repo 根布局(stateDir/…)优先,旧 .cospi 布局(stateDir/../…)兜底。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginHost } from "../packages/plugin/src/index.ts";
import { openDb, SecretVault } from "../packages/core/src/index.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const root = mkdtempSync(join(tmpdir(), "pmod-"));
const state = join(root, "repo");
mkdirSync(join(state, "plugins"), { recursive: true });
const engine = { db: openDb(":memory:"), emit: () => {}, vault: new SecretVault(), submit: () => ({ ticketId: "t" }) };
const hostOf = (entries, dir = state) => {
  writeFileSync(join(dir, "plugins.json"), JSON.stringify(entries));
  return PluginHost.fromConfig({ stateDir: dir, engine, node: { id: "n", role: "primary" } });
};

// ① 本地 .ts(repo 根布局:module 相对 stateDir)+ 本地 .js(不限 TS)
writeFileSync(join(state, "plugins", "a.ts"), "export default function(){ globalThis.__a = 1; }\n");
writeFileSync(join(state, "plugins", "b.js"), "export default function(){ globalThis.__b = 2; }\n");
let h = hostOf([{ module: "plugins/a.ts", name: "a", enabled: true }, { module: "plugins/b.js", name: "b", enabled: true }]);
await h?.start();
ok(globalThis.__a === 1, "本地 .ts 解析(repo 根布局,不飞出仓外)");
ok(globalThis.__b === 2, "本地 .js 不限 TS 源码");
await h?.stop();

// ② 旧 .cospi 布局兜底(stateDir/../…)
mkdirSync(join(root, "legacy", "plugins"), { recursive: true });
writeFileSync(join(root, "legacy", "plugins", "c.mjs"), "export default function(){ globalThis.__c = 3; }\n");
const legacyState = join(root, "legacy", "state");
mkdirSync(legacyState, { recursive: true });
const h2 = hostOf([{ module: "plugins/c.mjs", name: "c", enabled: true }], legacyState);
await h2?.start();
ok(globalThis.__c === 3, "旧 .cospi 布局(stateDir/../)兜底,.mjs 亦可");
await h2?.stop();

// ③ bare 包名:交给 node 解析(可解析但无 default setup = 形制错而非解析错)
const t3 = { module: "node:path", name: "p3", enabled: true };
const logs3 = [];
const orig3 = console.error; console.error = (...a) => logs3.push(a.join(" "));
h = hostOf([t3]);
await h?.start();
console.error = orig3;
ok(logs3.some((l) => l.includes("default setup export")), `bare 包名走 node 解析(报形制错而非 MODULE_NOT_FOUND):${logs3[0] ?? ""}`);
await h?.stop();

// ④ @cospi/* 未内置未安装 → 可行动报错
const logs4 = [];
const orig4 = console.error; console.error = (...a) => logs4.push(a.join(" "));
h = hostOf([{ module: "@cospi/definitely-not-here", name: "p4", enabled: true }]);
await h?.start();
console.error = orig4;
ok(logs4.some((l) => l.includes("未内置且未安装") && l.includes("plugin install")), `@cospi/* 未装给出可行动报错:${logs4[0] ?? ""}`);
await h?.stop();

rmSync(root, { recursive: true, force: true });
console.log(fails ? `plugin-module-test: ${fails} 处失败` : "plugin-module-test: OK");
if (fails) process.exit(1);
