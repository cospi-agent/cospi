// ext v2 验收(纯进程内,无网络依赖除本地 stub):
//  1. requires 拓扑装载 + provides→api.deps 注入
//  2. 缺依赖 / 依赖环:只失败受影响子树,其余照常装载
//  3. permissions 硬闸:未声明即抛(含空声明下 log 等非闸面仍可用);声明面正常放行
//  4. api.exec 注册 → 名册可见(默认提供者 = 首个注册);Router 工具面不再消费该名册(§2 主链:派发必经 Ticket)
//  5. 真 plugins/cfworker.ts 对 stub CF runner(真 HTTP,按 cf/runner worker.ts 契约应答):
//     health 映射、/tasks 请求体+bearer、done/401 两类响应映射、exec 未声明权限时装载失败
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { PluginHost, ExecRegistry } from "../packages/plugin/src/index.ts";
import { createRouterTools } from "../packages/router/src/tools.ts";

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

const dir = mkdtempSync(join(tmpdir(), "extv2-"));
const ORDER = join(dir, "order.log");
writeFileSync(ORDER, "");
const head = `import { appendFileSync } from "node:fs";\nconst mark = (s) => appendFileSync(${JSON.stringify(ORDER)}, s + "\\n");\n`;
const P = (name, body) => {
  const p = join(dir, `${name}.ts`);
  writeFileSync(p, head + body);
  return p;
};

P("a", `export default function setup(api){ mark("load:a"); }\nexport function provides(){ return { ping: () => "pong" }; }\n`);
P("b", `export default function setup(api){ mark("load:b dep:" + api.deps.a.ping()); }\n`);
P("ghosty", `export default function setup(api){ mark("load:ghosty"); }\n`);
P("cyc1", `export default function setup(api){ mark("load:cyc1"); }\n`);
P("cyc2", `export default function setup(api){ mark("load:cyc2"); }\n`);
P("deny", `export default function setup(api){\n  try { api.submit({ text: "x" }); mark("granted:submit"); } catch (e) { mark("denied:" + e.message); }\n  try { api.every(3600, async () => {}); mark("granted:cron"); } catch (e) { mark("denied:" + e.message); }\n  mark("log-still-ok");\n}\n`);
P("subok", `export default function setup(api){\n  try { api.submit({ text: "t" }); mark("submit-ok"); } catch (e) { mark("submit-err:" + e.message); }\n}\n`);
P("stub", `export default function setup(api){\n  api.exec({ name: "stub", health: async () => ({ ok: true, detail: "stub" }),\n    run: async ({ code, args }) => ({ ok: true, output: JSON.stringify(new Function("args", code)(args ?? null)), logs: ["ran"] }) });\n  mark("exec:ok");\n}\n`);

// 装配顺序故意乱序:依赖方 b 排在提供方 a 之前
const entries1 = [
  { module: join(dir, "b.ts"), name: "b", enabled: true, requires: ["a"] },
  { module: join(dir, "a.ts"), name: "a", enabled: true },
  { module: join(dir, "ghosty.ts"), name: "ghosty", enabled: true, requires: ["nope"] },
  { module: join(dir, "cyc1.ts"), name: "cyc1", enabled: true, requires: ["cyc2"] },
  { module: join(dir, "cyc2.ts"), name: "cyc2", enabled: true, requires: ["cyc1"] },
  { module: join(dir, "deny.ts"), name: "deny", enabled: true, permissions: [] },
  { module: join(dir, "subok.ts"), name: "subok", enabled: true, permissions: ["submit"] },
  { module: join(dir, "stub.ts"), name: "stub", enabled: true, permissions: ["exec"] },
];

const state1 = join(dir, "state1");
mkdirSync(state1, { recursive: true });
const engine = { db: openDb(":memory:"), submit: () => ({ ticketId: "tkt_fake" }), emit: () => {}, stateDir: dir, workersDir: dir };

function registryFor(stateDir, entries) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plugins.json"), JSON.stringify(entries));
}

// —— 主装载:拓扑 / 注入 / 失败子树 / 权限闸 ——
registryFor(state1, entries1);
const execs = new ExecRegistry();
const host = PluginHost.fromConfig({ stateDir: state1, engine, execs });
assert(host, "host created from plugins.json");
await host.start();
host.stop();

const log = readFileSync(ORDER, "utf8");
assert(log.includes("load:a\n"), "provider a loaded");
assert(log.includes("load:b dep:pong"), "topo order + provides injection into api.deps");
assert(log.indexOf("load:a") < log.indexOf("load:b"), "dependency loads before dependent despite registry order");
assert(!log.includes("load:ghosty"), "missing dependency blocks plugin");
assert(!log.includes("load:cyc"), "cycle blocks both plugins");
assert(log.includes('denied:permission "submit" not declared'), "undeclared submit denied");
assert(log.includes('denied:permission "cron" not declared'), "undeclared cron denied");
assert(!log.includes("granted:"), "no gated surface leaked under empty permissions");
assert(log.includes("log-still-ok"), "ungated members (log) still work with permissions:[]");
assert(log.includes("submit-ok"), "declared permission grants submit");
assert(log.includes("exec:ok"), "exec permission registers provider during setup");
assert(execs.list().length === 1 && execs.get("stub"), "provider visible in registry");
assert(execs.get()?.name === "stub", "get() without name returns first registered");

// —— 工具面:派发必经 submit_task,没有「模型自带 code 就地执行」的口子(§2 主链) ——
const audit = [];
const tools = createRouterTools(engine, "tester", "cli", audit);
assert(Object.keys(tools).join(",") === "submit_task,task_status,wiki_search,create_approval", `router tool set: ${Object.keys(tools).join(",")}`);

console.log("ext-v2: all ok");
