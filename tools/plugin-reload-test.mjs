// issue#68 插件开发期热重载:reload 单插件(拆旧→新 setup 成功才替换/失败回滚)、
// 编译错/抛错回滚、requires 级联、旧 timer/监听不重复。零网络。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { Engine, EventBus, SecretVault, openDb } from "../packages/core/src/index.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const root = mkdtempSync(join(tmpdir(), "preload-"));
const state = join(root, "state");
mkdirSync(join(state, "plugins"), { recursive: true });
const mark = join(root, "marks.txt");
writeFileSync(mark, "");
const engine = new Engine(state);
const head = 'import { appendFileSync } from "node:fs";\nconst mark = (s) => appendFileSync(' + JSON.stringify(mark) + ', s + "\\n");\n';
const v1 = head + `
export default function setup(api) {
  api.onEvent(() => mark("evt"));
  api.every(3600, async () => mark("tick"));
  api.http({ method: "GET", path: "v", handler: async (req, res) => { res.end("v1"); return true; } });
}
`;
writeFileSync(join(state, "plugins", "rp.ts"), v1);
writeFileSync(join(state, "plugins", "dep.ts"), head + 'export default function setup(api){ mark("dep-setup"); }\n');
writeFileSync(join(state, "plugins.json"), JSON.stringify([{ module: "plugins/rp.ts", name: "rp", enabled: true, permissions: ["events", "cron", "http"] }, { module: "plugins/dep.ts", name: "dep", enabled: true, permissions: [], requires: ["rp"] }]));
const host = PluginHost.fromConfig({ stateDir: state, engine, bus: engine.bus, http: new PluginHttpRegistry(), node: { id: "n", role: "primary" } });
await host.start();
const http = host.http;
const srv = createServer((req, res) => { void http.handle(req, res, new URL(req.url, "http://127.0.0.1")); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const get = async () => (await fetch(`${base}/v1/plugin/rp/v`)).text();
const marks = () => readFileSync(mark, "utf8").split("\n").filter(Boolean);

// ① reload 新行为生效;旧监听不重复(emit 一次只加一行)
ok((await get()) === "v1", "v1 初始行为");
writeFileSync(join(state, "plugins", "rp.ts"), head + `
export default function setup(api) {
  api.onEvent(() => mark("evt"));
  api.every(3600, async () => mark("tick"));
  api.http({ method: "GET", path: "v", handler: async (req, res) => { res.end("v2"); return true; } });
}
`);
ok(await host.reload("rp"), "reload 成功");
ok((await get()) === "v2", "新行为生效(http v2)");
const before = marks().filter((m) => m === "evt").length;
engine.emit("test.ping", "s", {});
await new Promise((r) => setTimeout(r, 60));
ok(marks().filter((m) => m === "evt").length - before === 1, "旧监听已摘:emit 一次只记一行(无重复注册)");
ok(marks().filter((m) => m === "dep-setup").length >= 2, "requires 级联:依赖者 dep 一并重载");

// ② 语法错 → 回滚旧实例继续工作
writeFileSync(join(state, "plugins", "rp.ts"), "export default function setup(api { 语法错");
ok((await host.reload("rp")) === false, "语法错 reload 报失败");
ok((await get()) === "v2", "语法错后旧实例继续工作");

// ③ setup 首次抛错 → 旧实例被恢复
writeFileSync(join(state, "plugins", "rp.ts"), head + 'export default function setup(api){ throw new Error("setup boom"); }\n');
ok((await host.reload("rp")) === false, "setup 抛错 reload 报失败");
ok((await get()) === "v2", "setup 抛错后旧实例已恢复(回滚)");

srv.close();
await host.stop();
rmSync(root, { recursive: true, force: true });
console.log(fails ? `plugin-reload-test: ${fails} 处失败` : "plugin-reload-test: OK");
if (fails) process.exit(1);
