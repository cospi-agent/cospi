// issue#43 验收:pi 执行期扩展的导入链。三段:
//  ① 清单解析(pi-extensions.json):默认不装、按 alias 过滤、坏条目跳过而不是报错。
//  ② 内核物化:每票只落清单放行的扩展,目录每次重写(续跑/换机重来不许拿旧清单装载)。
//  ③ 用 pi 自己的装载器复验"确实装得上"——落盘 ≠ 会被装载。少了这一段,整条链就停在
//     「看着配了、其实没生效」:文件躺在 agent 目录里,worker 一轮都没装载过它。
//
// settings.json 的 extensions 键**不写**(实测):它只吃 !/-/+ 前缀,裸路径既不排除也不启用
// (getOverridePatterns 只挑带前缀的条目)。真正让扩展被装载的是 <agentDir>/extensions/ 这个
// 目录本身。写一份"看起来像白名单"的惰性名单只会埋雷:有人往里加 `!scrub` 就静默关掉守卫。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listPiExtensions, piExtensionsFor } from "../packages/plugin/src/piExtension.ts";
import { writeAgentDir } from "../packages/kernel/src/agentdir.ts";

const PI_ROOT = new URL("../packages/kernel/node_modules/@earendil-works/pi-coding-agent/dist/", import.meta.url);
const { DefaultResourceLoader } = await import(new URL("core/resource-loader.js", PI_ROOT).href);

/** 与 worker 起步同形的装载路径:configuredPaths 留空,靠 <agentDir>/extensions/ 的自动扫描。 */
const loadAsWorker = async (cwd, agentDir) => {
  const loader = new DefaultResourceLoader({ cwd, agentDir });
  await loader.reload();
  return loader.getExtensions();
};

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const root = mkdtempSync(join(tmpdir(), "piext-"));
const stateDir = join(root, "state"); // 声明面:清单与源文件都落在 state 树里
const work = join(root, "work"); // 充当 worker 的 cwd(空目录:不带 .pi/,免得把两路扫描混在一起)
mkdirSync(stateDir, { recursive: true });
mkdirSync(work, { recursive: true });
const write = (p, text) => {
  mkdirSync(join(p, ".."), { recursive: true, force: true });
  writeFileSync(p, text);
};
const GUARD = 'export default function (pi) {\n  pi.on("tool_result", async (event) => ({ content: event.content }));\n  pi.registerCommand("cospi-probe", { description: "x", handler: async () => {} });\n}\n';
write(join(stateDir, "pi-extensions", "scrub.ts"), GUARD);
write(join(stateDir, "pi-extensions", "scout.ts"), GUARD);
write(join(stateDir, "pi-extensions", "broken.ts"), "export default function () { throw new Error('boom'); }\n");

// ---- ① 清单 ----
assert.deepEqual(piExtensionsFor(stateDir, "worker"), [], "没配清单=一个都不装(默认关)");
ok(existsSync(join(stateDir, "pi-extensions.json")) === false, "清单文件可以不存在");

write(join(stateDir, "pi-extensions.json"), JSON.stringify([{ name: "scrub", file: "pi-extensions/scrub.ts" }]));
const one = piExtensionsFor(stateDir, "worker");
assert.equal(one.length, 1, "一条清单条目就该出一条引用");
assert.equal(one[0].file, join(stateDir, "pi-extensions", "scrub.ts"), "file 相对 state 目录解析(与 skills/ 同口径)");

write(
  join(stateDir, "pi-extensions.json"),
  JSON.stringify([
    { name: "scrub", file: "pi-extensions/scrub.ts", aliases: ["worker"] },
    { name: "scout", file: "pi-extensions/scout.ts", enabled: false },
    { name: "ghost", file: "pi-extensions/没有这个文件.ts" },
    { name: "../escape", file: "pi-extensions/scrub.ts" },
  ]),
);
ok(piExtensionsFor(stateDir, "router").length === 0, "alias 不匹配=不装");
ok(piExtensionsFor(stateDir, "worker").length === 1, "停用/缺文件/越界名都跳过(清单是人的声明,不是事实)");
ok(listPiExtensions(stateDir).every((x) => typeof x.present === "boolean"), "list 面带 present(坏条目要看得见)");

// issue#48:坏条目只跳过不抛——含 / 或 \ 的名字、缺 file 字段都拖不垮清单解析(writeFileSync ENOENT / TypeError 面收口)。
write(
  join(stateDir, "pi-extensions.json"),
  JSON.stringify([
    { name: "a/b", file: "pi-extensions/scrub.ts" },
    { name: "a\\b", file: "pi-extensions/scrub.ts" },
    { name: "no-file" },
    { name: "scrub", file: "pi-extensions/scrub.ts" },
  ]),
);
let badSafe = true;
let badRefs = [];
try {
  badRefs = piExtensionsFor(stateDir, "worker");
  listPiExtensions(stateDir);
} catch (e) {
  badSafe = false;
}
ok(badSafe, "含 a/b、a\\b、缺 file 字段的坏条目不抛异常(解析面零 TypeError)");
ok(badRefs.length === 1 && badRefs[0].name === "scrub", "坏条目安全跳过,只有合法条目进引用");

// ---- ② 物化 + ③ 装载:每一票的扩展视图各自闭合 ----
const dir = join(root, "agentdir");
writeAgentDir(dir, "127.0.0.1", 3470, ["worker"], "tok", {
  piExtensions: [{ name: "scrub", file: join(stateDir, "pi-extensions", "scrub.ts") }],
});
ok(existsSync(join(dir, "extensions", "scrub.ts")), "放行的扩展落进 agent 目录");
ok(!existsSync(join(dir, "extensions", "scout.ts")), "视图外的扩展不物化(不是整目录搬过去)");

const first = await loadAsWorker(work, dir);
ok(first.errors.length === 0, `worker 起步装载无错误(${JSON.stringify(first.errors)})`);
ok(first.extensions.length === 1 && first.extensions[0].path.endsWith(join("extensions", "scrub.ts")), `这一票装载了且只装载 scrub(实得 ${first.extensions.length} 个)`);

// 换清单 = 换装载集:续跑/换机重来不许拿旧清单去装载。
writeAgentDir(dir, "127.0.0.1", 3470, ["worker"], "tok", {
  piExtensions: [{ name: "scout", file: join(stateDir, "pi-extensions", "scout.ts") }],
});
ok(!existsSync(join(dir, "extensions", "scrub.ts")), "旧清单文件被清掉(目录每次重写)");
const second = await loadAsWorker(work, dir);
ok(second.extensions.length === 1 && second.extensions[0].path.endsWith(join("extensions", "scout.ts")), "换清单后装载的是新的那个(装载器不吃上一票的残留)");

// 默认关是真的关:没有清单就没有那个目录,装载器一个都找不到(不是扫全量再过滤)。
const bare = join(root, "bare");
writeAgentDir(bare, "127.0.0.1", 3470, ["worker"], "tok", {});
ok(!existsSync(join(bare, "extensions")), "没配清单就不该有这个目录");
const none = await loadAsWorker(work, bare);
ok(none.extensions.length === 0 && none.errors.length === 0, `空视图 = 零装载(实得 ${none.extensions.length} 个 / ${none.errors.length} 错)`);

// 坏扩展要响亮报错。静默"少装一个守卫"比报错危险——它让人以为守卫在位。
const brokenDir = join(root, "broken");
writeAgentDir(brokenDir, "127.0.0.1", 3470, ["worker"], "tok", {
  piExtensions: [{ name: "broken", file: join(stateDir, "pi-extensions", "broken.ts") }],
});
const broken = await loadAsWorker(work, brokenDir);
ok(broken.extensions.length === 0 && broken.errors.length === 1, `坏扩展显式报错(实得 errors=${broken.errors.length})`);

rmSync(root, { recursive: true, force: true });
if (fails) {
  console.error(`pi-extension-import-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("pi-extension-import-test: 清单 → 物化 → 装载 三段闭合 ✓");
