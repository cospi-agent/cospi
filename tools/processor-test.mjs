// issue#110 处理器三族与 agent 发现验收(同契约/发现链/能力过滤/失联绕行):
//   ① 三族样例过派发全链:function 直接执行 / workflow(Mastra 形 mock) / agent(ACP mock);注册落 resource_catalog(type=processor,零新表);
//   ② Mastra 兼容风险:compat 不过 → 装载期警告 + 照常尝试(不静默不硬拦,用户拍板);
//   ③ 发现链(magpie 模式):插件声明扫描规则 → CLI 扫描执行 → 登记表登记;core 零扫描动作(调用点唯一=扫描器 run,触发面=CLI);
//   ④ 能力声明过滤:provides 不匹配 → 派发不选中(fail-closed 不硬派;#107 dispatch.route 同判据);
//   ⑤ 失联:exec_health last_seen 超窗 → 派发绕行(失联不接活)。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/local.ts";
import { ProcessorRegistry, ProcessorScanner, capsCover, processorCatalogCount } from "../packages/core/src/processor.ts";

const state = mkdtempSync(join(tmpdir(), "processor-"));
const engine = openEngine(state);
const registry = new ProcessorRegistry(engine.db);
const calls = [];

// ① 三族样例过派发全链
{
  registry.register({
    id: "fn-sum",
    family: "function",
    provides: ["cap.fn"],
    invoke: async (input) => {
      calls.push(`fn:${input.text}`);
      return { ok: true, output: "fn-output" };
    },
  });
  registry.register({
    id: "wf-daily",
    family: "workflow",
    provides: ["cap.wf"],
    compat: () => ({ ok: true, detail: "Mastra 形 mock 在位" }),
    invoke: async (input) => {
      calls.push(`wf:${input.text}`);
      return { ok: true, output: "wf-output" }; // Mastra 形 {execute} 的 mock 落点
    },
  });
  registry.register({
    id: "agent-acp",
    family: "agent",
    provides: ["cap.agent"],
    // issue#117/#118:agent 族必带 Agent Card(endpoint+auth;ACP=仅本机回环,stdio 形)。
    card: { name: "ACP mock", endpoint: "stdio:mock-acp", auth: "none", flavor: "acp" },
    invoke: async (input) => {
      calls.push(`agent:${input.text}`);
      return { ok: true, output: "acp-output" }; // ACP mock agent 落点
    },
  });
  for (const [need, tag] of [["cap.fn", "fn"], ["cap.wf", "wf"], ["cap.agent", "agent"]]) {
    const r = await registry.dispatch([need], { text: tag });
    assert.equal(r.ok, true, `${tag} 族派发全链成功:${r.error ?? ""}`);
    assert.equal(r.processor, { fn: "fn-sum", wf: "wf-daily", agent: "agent-acp" }[tag]);
    assert.equal(r.output, `${tag === "agent" ? "acp" : tag}-output`);
    assert.ok(r.compatWarn === undefined, `${tag} 族兼容通过无警告`);
  }
  assert.equal(calls.length, 3, "三族各执行一次(全链:选面→执行→活性回写)");
  assert.equal(processorCatalogCount(engine.db), 3, "注册落 resource_catalog(type=processor,零新表)");
  assert.deepEqual(registry.list().map((p) => p.id).sort(), ["agent-acp", "fn-sum", "wf-daily"], "登记面可查");
  console.log("① 三族派发全链: OK");
}

// ② Mastra 兼容风险:警告 + 照常尝试
{
  registry.register({
    id: "wf-risky",
    family: "workflow",
    provides: ["cap.risky"],
    compat: () => ({ ok: false, detail: "Mastra 版本不兼容(模拟)" }),
    invoke: async () => {
      calls.push("wf-risky:ran");
      return { ok: true, output: "still-ran" };
    },
  });
  const r = await registry.dispatch(["cap.risky"], { text: "x" });
  assert.equal(r.ok, true, "兼容探测不过仍照常尝试(不硬拦)");
  assert.ok((r.compatWarn ?? "").includes("警告") && (r.compatWarn ?? "").includes("不硬拦"), `装载期警告留痕:${r.compatWarn}`);
  assert.ok(calls.includes("wf-risky:ran"), "invoke 确实执行了(照常尝试)");
  console.log("② Mastra 兼容警告: OK");
}

// ③ 发现链:插件声明扫描规则 → CLI 扫描 → 登记;core 零扫描(调用点唯一)
{
  const scanner = new ProcessorScanner();
  scanner.add({ id: "mock:scan-a", scan: () => [{ id: "found-1", family: "agent", provides: ["cap.found"], card: { endpoint: "https://found-1.local", auth: "bearer:env:FOUND_TOKEN", flavor: "mesh" }, invoke: async () => ({ ok: true }) }] });
  scanner.add({ id: "mock:scan-b", scan: async () => [{ id: "found-2", family: "function", provides: ["cap.found"], invoke: async () => ({ ok: true }) }] });
  assert.deepEqual(scanner.ruleIds(), ["mock:scan-a", "mock:scan-b"], "扫描规则登记(插件声明,magpie 模式)");
  const results = await scanner.run(); // CLI 唯一触发点
  let total = 0;
  for (const r of results) total += registry.registerAll(r.found, { plugin: r.rule });
  assert.equal(total, 2, "扫描结果全数登记");
  assert.equal(processorCatalogCount(engine.db), 6, "发现链落登记表(catalog 对账:3 族样例+兼容样例+2 发现)");
  // core 零扫描动作:processor.ts 里 scan() 调用点唯一(=Scanner.run),触发面只在 CLI(main.ts cmdProcessorScan)
  const coreSrc = readFileSync(new URL("../packages/core/src/processor.ts", import.meta.url), "utf8");
  assert.equal((coreSrc.match(/\.scan\(\)/g) ?? []).length, 1, "core 侧 scan() 调用点唯一(Scanner.run 内)");
  const cliSrc = readFileSync(new URL("../packages/cli/src/main.ts", import.meta.url), "utf8");
  assert.ok(cliSrc.includes("processorScanner.run()") && cliSrc.includes('case "processor"'), "扫描触发面=CLI(cospi processor scan)");
  assert.ok(!coreSrc.includes("readdirSync") && !coreSrc.includes("spawn"), "core 零扫描动作(不扫盘/不起子进程)");
  console.log("③ 发现链: OK");
}

// ④ 能力声明过滤(provides ∩;fail-closed 不硬派)
{
  assert.equal(registry.select(["cap.zzz"]).length, 0, "provides 不匹配=不选中");
  assert.ok(capsCover(["cap.fn", "cap.x"], ["cap.fn"]) && !capsCover(["cap.fn"], ["cap.x"]), "能力交集断言(⊆ 过滤,#107 同判据)");
  const r = await registry.dispatch(["cap.zzz"], { text: "x" });
  assert.equal(r.ok, false, "无覆盖=拒派(fail-closed 不硬派)");
  assert.ok(r.error.includes("无处理器覆盖"), `拒因点明能力缺口:${r.error}`);
  console.log("④ 能力过滤: OK");
}

// ⑤ 失联绕行:exec_health 超窗不接活
{
  registry.register({ id: "old-one", family: "agent", provides: ["cap.ha"], card: { endpoint: "https://old.local", auth: "bearer:env:HA" }, invoke: async () => ({ ok: true, output: "old" }) });
  registry.register({ id: "live-one", family: "agent", provides: ["cap.ha"], card: { endpoint: "https://live.local", auth: "bearer:env:HA" }, invoke: async () => ({ ok: true, output: "live" }) });
  engine.db.$client.prepare("UPDATE exec_health SET last_seen=? WHERE executor=?").run("2000-01-01T00:00:00.000Z", "processor:old-one");
  const picked = registry.select(["cap.ha"], { staleAfterS: 60 });
  assert.deepEqual(picked.map((p) => p.id), ["live-one"], "失联(last_seen 超窗)绕行,只选活性处理器");
  const r = await registry.dispatch(["cap.ha"], { text: "x" }, { staleAfterS: 60 });
  assert.equal(r.processor, "live-one", "派发绕行失联者");
  assert.ok(registry.list().find((p) => p.id === "old-one")?.last_seen !== null, "失联仍有活性记录(exec_health 口径,可对账)");
  console.log("⑤ 失联绕行: OK");
}

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
console.log("processor-test: OK");
