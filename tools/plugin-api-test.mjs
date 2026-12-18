// issue#109 PluginApi 五词动词面验收(七域能力/越权 fail-closed/零迁移/词表单一真源):
//   ① 七域样例:每域一个最小插件样例过集成(event/trigger/ticket/executor/report/env/model);
//   ② 越权断言:tool 型调 api.model → 拒(fail-closed 报错含角色与缺域);
//   ③ 零迁移回归:老清单(permissions 旧词,无 role)不改一行加载通过,老成员照常(映射表生效);
//   ④ 词表单一真源:旧词仅存 LEGACY_PERMISSION_MAP;域词/角色/角色模板对账。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, PURE_HOST, Engine, openDb, DOMAINS, ROLES, ROLE_DOMAINS, LEGACY_PERMISSION_MAP, PERMISSIONS, effectiveDomains } from "../packages/core/src/index.ts";
import { StaticPluginLoader, PluginHost, PluginHttpRegistry, ExecRegistry, detectCoreVersion } from "../packages/plugin/src/index.ts";

const stateDir = mkdtempSync(join(tmpdir(), "plugin-api-"));
const engine = new Engine(stateDir, { db: openDb(":memory:"), host: PURE_HOST, bus: new EventBus() });

const seen = [];
const manifest = [
  { module: "m-event", name: "pe", enabled: true, permissions: ["event"] },
  { module: "m-trigger", name: "pt", enabled: true, permissions: ["trigger"] },
  { module: "m-ticket", name: "pk", enabled: true, permissions: ["ticket"] },
  { module: "m-exec", name: "px", enabled: true, permissions: ["executor"] },
  { module: "m-report", name: "pr", enabled: true, permissions: ["report"] },
  { module: "m-env", name: "penv", enabled: true, permissions: ["env"], env: [{ name: "KEY", desc: "样例键" }] },
  { module: "m-model", name: "pm", enabled: true, role: "provider" },
  { module: "m-tool", name: "ptool", enabled: true, role: "tool" },
  { module: "m-legacy", name: "plegacy", enabled: true, permissions: ["submit", "trigger", "events"] },
];
const modules = {
  "m-event": {
    default: (api) => {
      api.event.on(() => {});
      const r = api.event.publish({ kind: "x", text: "e1" });
      seen.push(`event:${String(r.triggerId).length > 0}`);
    },
  },
  "m-trigger": {
    default: (api) => {
      api.trigger.rule({ kind: "k", action: "accept" });
      seen.push("trigger:rule");
    },
  },
  "m-ticket": {
    default: (api) => {
      const r = api.ticket.submit({ text: "t1" });
      const held = api.ticket.hold(r.ticketId, "选一个?", ["A", "B"]);
      seen.push(`ticket:${held.ok && api.ticket.get(r.ticketId).stage === "waiting_human"}`);
      const back = api.ticket.receipt(r.ticketId, "A");
      seen.push(`receipt:${back.ok && api.ticket.get(r.ticketId).stage === "working"}`);
    },
  },
  "m-exec": {
    default: (api) => {
      api.executor.register({ name: "px-provider", caps: ["model.local"] });
      api.executor.processor({ id: "px-proc", family: "function", provides: ["cap.x"], invoke: async () => ({ ok: true }) });
      api.executor.scanRule({ id: "scan-x", scan: () => [{ id: "scanned", family: "agent", provides: ["cap.x"], invoke: async () => ({ ok: true }) }] });
      seen.push("exec:registered");
    },
  },
  "m-report": {
    default: (api) => {
      const r = api.report.notify({ text: "n1", link: "/panel#ticket=1" });
      seen.push(`report:${r.effectId > 0}`);
    },
  },
  "m-env": {
    default: (api) => {
      seen.push(`env:${api.env.get("KEY") === "v1"}`);
      api.env.invalidate("KEY");
      seen.push(`env-invalid:${api.env.get("KEY") === undefined}`);
    },
  },
  "m-model": {
    default: (api) => {
      api.model.provide({ alias: "judge", class: "system_one" });
      seen.push("model:provided");
    },
  },
  "m-tool": {
    default: (api) => {
      try {
        api.model.provide({ alias: "x" });
        seen.push("tool:no-throw");
      } catch (e) {
        seen.push(`tool-denied:${String(e.message).includes("tool") && String(e.message).includes("model")}`);
      }
    },
  },
  "m-legacy": {
    default: (api) => {
      const r = api.submit({ text: "legacy" });
      api.trigger({ kind: "l", text: "legacy-event" });
      api.onEvent(() => {});
      seen.push(`legacy:${String(r.ticketId).length > 0}`);
    },
  },
};

engine.envSet("penv:KEY", "v1", { operator: "test" });
const loader = new StaticPluginLoader(manifest, modules);
const host = PluginHost.fromLoader(loader, { stateDir, engine, bus: engine.bus, http: new PluginHttpRegistry(), execs: new ExecRegistry(), coreVersion: detectCoreVersion() });
await host.start();

// ① 七域能力实测(每域一个最小插件样例)
assert.ok(seen.includes("event:true"), `event 域:publish/订阅过集成(${seen.join(",")})`);
assert.ok(seen.includes("trigger:rule"), "trigger 域:分流规则注册过集成");
assert.ok(seen.includes("ticket:true") && seen.includes("receipt:true"), "ticket 域:submit/hold/receipt 过集成(hold→waiting_human,回执回灌)");
assert.ok(seen.includes("exec:registered"), "executor 域:register 过集成");
assert.ok(seen.includes("report:true"), "report 域:notify 过集成(幂等出站效果)");
assert.ok(seen.includes("env:true") && seen.includes("env-invalid:true"), "env 域:get/invalidate 过集成(凭据自治)");
assert.ok(seen.includes("model:provided"), "model 域:provide 过集成(供给登记)");
console.log("① 七域能力: OK");

// ② 越权 fail-closed:tool 型调 api.model → 拒(报错含角色与缺域)
assert.ok(seen.includes("tool-denied:true"), `tool 型调 api.model 拒(fail-closed 报角色与缺域):${seen.join(",")}`);
assert.ok(!seen.includes("tool:no-throw"), "越权调用确未生效");
console.log("② 越权 fail-closed: OK");

// ③ 零迁移回归:老清单(旧词,无 role)加载通过,老成员照常
assert.ok(seen.includes("legacy:true"), `老插件零迁移(submit/trigger/onEvent 照常):${seen.join(",")}`);
console.log("③ 零迁移: OK");

// ④ 词表单一真源:旧词仅存映射表;域词/角色/模板对账
assert.deepEqual([...Object.keys(LEGACY_PERMISSION_MAP)].sort(), [...PERMISSIONS].sort(), "旧词唯一残留点=LEGACY_PERMISSION_MAP(键=老词表全集)");
for (const [word, domains] of Object.entries(LEGACY_PERMISSION_MAP)) {
  for (const d of domains) assert.ok(DOMAINS.includes(d), `映射目标是域词:${word} → ${d}`);
}
assert.equal(ROLES.length, 5, "角色词表 5 位(channel/source/executor/provider/tool)");
for (const [role, domains] of Object.entries(ROLE_DOMAINS)) {
  for (const d of domains) assert.ok(DOMAINS.includes(d), `角色模板目标是域词:${role} → ${d}`);
}
assert.ok(effectiveDomains({ role: "tool" }).has("event") && !effectiveDomains({ role: "tool" }).has("model"), "tool 角色:全家但无 model 域(验收口径)");
assert.ok(effectiveDomains({ role: "provider" }).has("model"), "provider 角色给 model 域");
assert.ok(effectiveDomains({}).has("env"), "env 声明即给(恒有)");
assert.ok(effectiveDomains({ permissions: ["submit"] }).has("ticket"), "老词经映射表得域(零迁移)");
console.log("④ 词表单一真源: OK");

// ⑤ 登记面(daemon 同源):分流规则与模型供给可取
assert.ok(host.triggerRules().some((r) => r.kind === "k" && r.action === "accept"), "api.trigger.rule 进分流规则源(daemon 并入 Triage 同判据)");
assert.ok(host.modelProviders().some((m) => m.alias === "judge" && m.plugin === "pm"), "api.model.provide 进供给登记面(provides.model)");
assert.ok(host.processors.list().some((p) => p.id === "px-proc"), "api.executor.processor 进处理器登记面(#110)");
assert.ok(host.processorScanner.ruleIds().includes("px:scan-x"), "api.executor.scanRule 进发现规则面(命名空间防劫持)");
console.log("⑤ 登记面: OK");

await host.stop();
engine.db.$client.close();
rmSync(stateDir, { recursive: true, force: true });
console.log("plugin-api-test: OK");
