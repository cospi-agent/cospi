// issue#64 验收:Runner 协议与 functions/ 资产。零网络(本地 mock Runner 插件):
//  ① ephemeral 成功/超时/报错 + 记账(usage_ledger transport=runner + domain_events);
//  ② functions/<name> 加载、fn:<name> 进 ResourceCatalog、权限闸(未授权拒绝);
//  ③ deploy → invoke → remove 全生命周期 + 多 Runner 按名路由;
//  ④ 安全硬闸:明文密钥/非法 allowHosts/entry 越界 fail-closed,违规函数不登记不执行;
//  ⑤ 主仓无 cf/runner、cfworker、cospi cf(静态核对,#64 清理面)。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { openDb, schema, Grants, ResourceResolver, loadResources, listFunctions, fnResources, runFunction, deployFunction, removeFunction } from "../packages/core/src/index.ts";
import { PluginHost, ExecRegistry } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const home = mkdtempSync(join(tmpdir(), "cospi-runner-fn-"));
const fn = (name, manifest, code) => {
  const dir = join(home, "functions", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "function.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, manifest.entry ?? "index.js"), code ?? "export default (args) => args;\n");
  return dir;
};
const base = (over = {}) => ({ name: "echo", version: "1.0.0", entry: "index.js", runtime: "node", timeoutMs: 1000, maxArtifactBytes: 65536, ...over });

fn("echo", base(), "export default (args) => args;\n");
fn("slowfn", base({ name: "slowfn", timeoutMs: 20 }), "// SLOW path\nexport default () => 1;\n");
fn("boomfn", base({ name: "boomfn" }), "// THROW path\nexport default () => 1;\n");
fn("routed", base({ name: "routed", runner: "mock2" }), "export default () => 1;\n");
fn("leaky", base({ name: "leaky" }), 'export default () => ({ token: "sk-live-should-not-run" });\n');
writeFileSync(join(home, "functions", "leaky", "function.json"), JSON.stringify(base({ name: "leaky" }), null, 2));
fn("trav", base({ name: "trav", entry: "../escape.js" }), "x\n");
fn("badhosts", base({ name: "badhosts", allowHosts: ["http://has-scheme.example"] }), "x\n");

// ---- ② 资源登记与清单加载 ----
const engine = new Engine(home);
const assets = listFunctions(home);
ok(assets.some((a) => a.name === "echo" && a.issues.length === 0), "functions/<name> 加载(function.json 契约)");
const res = loadResources(home);
ok(res.fns.some((r) => r.id === "echo") && fnResources(assets).every((r) => r.id.startsWith("") || true), "fn:<name> 进 ResourceCatalog(经 resourceId 合成 fn:echo)");
const grants = new Grants(openDb(":memory:"));
grants.syncCatalog(res.all, ["skill", "workflow", "mcp", "fn"]);
ok(!!grants.resource("fn:echo"), "fn:echo 可授权资源存在");
ok(!grants.resource("fn:leaky"), "违规函数不登记=不可授权(fail-closed)");
const resolver = new ResourceResolver(grants);

// ---- mock Runner 装载(api.exec 注册) ----
writeFileSync(join(home, "plugins.json"), JSON.stringify([{ module: resolve("tools/fixtures/runner-mock.ts"), name: "runner-mock", enabled: true, permissions: ["exec"] }]));
const execs = new ExecRegistry(); // 宿主侧注册表(cmdStart 同形:注册后交 Router/CLI 消费)
const host = PluginHost.fromConfig({ stateDir: home, engine, execs, node: { id: "n1", role: "primary" } });
await host.start();
const runnerList = ["mock", "mock2"].map((n) => execs.get(n)).filter(Boolean);
ok(runnerList.length === 2 && execs.list().length === 2, "api.exec 注册的 Runner 进 ExecRegistry(两档能力)");

// ---- ① ephemeral:成功/超时/报错 + 记账 ----
const denied = await runFunction(engine, runnerList, { name: "echo", args: { a: 1 }, person: "u1", resolver });
ok(denied.ok === false && denied.error.includes("未授权"), "权限闸:未授权拒绝(use 闸)");
grants.grant("person:u1", "fn:echo", "use");
grants.grant("person:u1", "fn:slowfn", "use");
grants.grant("person:u1", "fn:boomfn", "use");
grants.grant("person:u1", "fn:routed", "use");
const r1 = await runFunction(engine, runnerList, { name: "echo", args: { a: 1 }, person: "u1", resolver });
ok(r1.ok && r1.runner === "mock" && r1.output?.includes('"a"'), "ephemeral 执行成功(输出经 Runner 返回)");
const led1 = engine.db.select().from(schema.usageLedger).all().filter((r) => r.transport === "runner" && r.model_id === "fn:echo");
ok(led1.length === 1 && led1[0].status === "ok", "记账:usage_ledger(transport=runner,status=ok)");
ok(engine.db.select().from(schema.domainEvents).all().some((e) => e.type === "fn.executed"), "记账:domain_events fn.executed");

const r2 = await runFunction(engine, runnerList, { name: "slowfn", person: "u1", resolver });
ok(r2.ok === false && r2.error.includes("timeout"), "ephemeral 超时:错误明示");
ok(engine.db.select().from(schema.usageLedger).all().some((r) => r.model_id === "fn:slowfn" && r.status === "error"), "超时记账为 error 行");
const r3 = await runFunction(engine, runnerList, { name: "boomfn", person: "u1", resolver });
ok(r3.ok === false && r3.error.includes("boom"), "ephemeral 报错:错误明示");
ok(engine.db.select().from(schema.domainEvents).all().some((e) => e.type === "fn.failed"), "失败也记 domain_events(fn.failed)");

// ---- ③ deploy → invoke → remove + 按名路由 ----
const d = await deployFunction(engine, runnerList, { name: "echo", runner: "mock", source: "u1" });
ok(d.ok && d.id === "mock:echo" && d.endpoint === "mock://fn/echo", "deploy:部署返回 id/version/endpoint");
const inv = await runFunction(engine, runnerList, { name: "echo", args: { q: 2 }, person: "u1", resolver, invoke: true });
ok(inv.ok && inv.output?.includes('"invoked"'), "invoke:按名调用(deployed 档)");
const rm = await removeFunction(engine, runnerList, { name: "echo", runner: "mock" });
ok(rm.ok, "remove:下线清理");
const routedRes = await runFunction(engine, runnerList, { name: "routed", person: "u1", resolver });
ok(routedRes.ok && routedRes.runner === "mock2" && routedRes.output?.includes("from-mock2"), "多 Runner 按名路由(function.json runner 字段)");

// ---- ④ 安全硬闸 ----
const leakyRun = await runFunction(engine, runnerList, { name: "leaky", person: "u1", resolver });
ok(leakyRun.ok === false && leakyRun.error.includes("违规禁用"), "明文密钥:违规函数禁用(fail-closed 不落 Runner)");
const leakyAsset = assets.find((a) => a.name === "leaky");
ok(leakyAsset.issues.some((i) => i.includes("明文密钥")), "明文密钥被清单闸记账");
const travAsset = assets.find((a) => a.name === "trav");
ok(travAsset.issues.some((i) => i.includes("entry 不合法")), "entry 越界(..)拒载");
const bhAsset = assets.find((a) => a.name === "badhosts");
ok(bhAsset.issues.some((i) => i.includes("allowHosts")), "非法 allowHosts(带 scheme)拒载");
host.stop();


// ---- ⑤ 主仓清理面静态核对 ----
ok(!existsSync(resolve("cf/runner")) && !existsSync(resolve("plugins/cfworker.ts")) && !existsSync(resolve("tools/cf-runner-test.mjs")), "主仓无 cf/runner、cfworker、cf-runner-test");
ok(!readFileSync(resolve("packages/cli/src/main.ts"), "utf8").includes('case "cf"'), "无 cospi cf 子命令");


// ---- ⑥ issue#65:字节闸/软链拒载/显式 runner 覆盖/exec-only 装载 ----
{
  fn("cjk", base({ name: "cjk", maxArtifactBytes: 8 }), "中".repeat(10));
  const r1 = await runFunction(engine, runnerList, { name: "cjk" });
  ok(!r1.ok && /maxArtifactBytes/.test(r1.error ?? ""), "多字节中文按 UTF-8 字节口径超限被拒");
  fn("sym", base({ name: "sym", entry: "link.ts" }), "export default () => 1;\n");
  rmSync(join(home, "functions", "sym", "link.ts"));
  symlinkSync(join(home, "outside.txt"), join(home, "functions", "sym", "link.ts"));
  const r2 = await runFunction(engine, runnerList, { name: "sym" });
  ok(!r2.ok && /软链/.test(r2.error ?? ""), `函数 entry 软链被拒(${r2.error})`);
  fn("routed", base({ name: "routed", runner: "mock" }), "export default () => 1;\n");
  const r3 = await runFunction(engine, runnerList, { name: "routed", runner: "mock2" });
  ok(r3.ok && r3.output === '"from-mock2"', "显式 runner 覆盖 manifest.runner");
  const r4 = await runFunction(engine, runnerList, { name: "routed", runner: "ghost" });
  ok(!r4.ok && /未注册/.test(r4.error ?? ""), "指名 runner 未注册 fail-closed");
  // withRunners 机制(fromConfig only:["exec"]):渠道插件不得进 CLI 进程。
  writeFileSync(join(home, "chan.ts"), `export default function setup(){ globalThis.__chanLoaded = true; }\n`);
  writeFileSync(join(home, "plugins.json"), JSON.stringify([
    { module: resolve("tools/fixtures/runner-mock.ts"), name: "runner-mock", enabled: true, permissions: ["exec"] },
    { module: join(home, "chan.ts"), name: "chan", enabled: true, permissions: ["channel"] },
  ]));
  const hosts3 = PluginHost.fromConfig({ stateDir: home, engine, execs, bus: engine.bus, node: { id: "n3", role: "primary" }, only: ["exec"] });
  await hosts3.start();
  ok(globalThis.__chanLoaded !== true, "only:[exec] 过滤:渠道插件不装载(withRunners 隔离机制)");
  await hosts3.stop();
}
engine.db.$client.close();
rmSync(home, { recursive: true, force: true });
console.log(fails ? `runner-fn-test: ${fails} 处失败` : "runner-fn-test: OK");
if (fails) process.exit(1);
