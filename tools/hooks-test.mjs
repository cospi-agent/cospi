// hooks 系统验收:folder 发现、HOOK.md 事件订阅(精确+family)、OpenClaw 事件形、双名桥、异常吞录、热重载、禁用项。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HooksRunner } from "../packages/core/src/index.ts";

const stateDir = mkdtempSync(join(tmpdir(), "cospi-hooks-"));
const hooksDir = join(stateDir, "hooks");

const md = (name, events) => `---\nname: ${name}\ndescription: "test hook"\nmetadata: { "openclaw": { "events": ${JSON.stringify(events)} } }\n---\n# ${name}\n`;
const handler = `export default (ev) => { (globalThis.__hookLog ??= []).push(ev); };\n`;
const boomHandler = `export default () => { throw new Error("boom"); };\n`;
const addHook = (name, events, body = handler) => {
  mkdirSync(join(hooksDir, name), { recursive: true });
  writeFileSync(join(hooksDir, name, "HOOK.md"), md(name, events));
  writeFileSync(join(hooksDir, name, "handler.js"), body);
};

addHook("echo-hook", ["message", "command:new", "cospi"]);
addHook("boom-hook", ["message"], boomHandler);

globalThis.__hookLog = [];
const runner = new HooksRunner({ dirs: [hooksDir], config: {} });

// ① folder 发现:两个 hook 目录
assert.equal(runner.load(), 2, "启动扫描发现 2 个 hook");
assert.deepEqual(runner.list().map((h) => h.name).sort(), ["boom-hook", "echo-hook"]);

// ② 事件形(OpenClaw InternalHookEvent 兼容)+ family 订阅;boom 异常吞录不中断
await runner.dispatch({ type: "message", action: "received", sessionKey: "web:tab1", context: { from: "u1" }, timestamp: new Date(), messages: [] });
assert.equal(globalThis.__hookLog.length, 1, "family=message 命中 echo(boom 异常吞录)");
const ev = globalThis.__hookLog[0];
assert.equal(ev.type, "message");
assert.equal(ev.action, "received");
assert.equal(ev.sessionKey, "web:tab1");
assert.equal(ev.context.from, "u1");
assert.ok(Array.isArray(ev.messages) && ev.messages.length === 0, "messages 初始空数组");
assert.ok(ev.timestamp instanceof Date, "timestamp 为 Date");

// ③ 精确订阅:command:new 命中;无关事件不命中
await runner.dispatch({ type: "command", action: "new", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
assert.equal(globalThis.__hookLog.length, 2, "command:new 命中");
await runner.dispatch({ type: "command", action: "stop", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
assert.equal(globalThis.__hookLog.length, 2, "未订阅事件不命中");

// ④ 双名桥:域事件恒发原生名 + 兼容名(ticket.created → command:new)
globalThis.__hookLog = [];
await runner.handleDomainEvent({ ts: new Date().toISOString(), type: "ticket.created", subject: "ticket:tkt_x", data: { user: "alice" } });
const names = globalThis.__hookLog.map((e) => `${e.type}:${e.action}`);
assert.ok(names.includes("cospi:ticket.created"), `原生名恒发:${names}`);
assert.ok(names.includes("command:new"), `兼容名映射:${names}`);

// ⑤ 热重载:watch 后新增 hook 目录 → 防抖重扫拾取
runner.watch();
addHook("late-hook", ["cospi"]);
await new Promise((r) => setTimeout(r, 900));
assert.equal(runner.list().length, 3, "实时扫描拾取新 hook");
runner.stop();

// ⑥ 禁用项:entries.enabled=false 不装载
const runner2 = new HooksRunner({ dirs: [hooksDir], config: { entries: { "echo-hook": { enabled: false } } } });
assert.equal(runner2.load(), 2, "禁用项被跳过(echo 不装,bom/late 装)");

// ⑦ cron 调度:@every 1s hook 被调度器点名(cron 由 workflow/hooks 承载)
addHook("tick-hook", ["cron"]);
writeFileSync(join(hooksDir, "tick-hook", "HOOK.md"), '---\nname: tick-hook\ndescription: "cron tick"\nschedule: "@every 1s"\nmetadata: { "openclaw": { "events": ["cron"] } }\n---\n# tick\n');
globalThis.__hookLog = [];
const runner3 = new HooksRunner({ dirs: [hooksDir], config: {} });
runner3.load();
runner3.startScheduler();
await new Promise((r) => setTimeout(r, 6500));
runner3.stop();
const ticks = globalThis.__hookLog.filter((e) => e.type === "cron" && e.action === "tick-hook");
assert.ok(ticks.length >= 1, `cron 调度应触发(实际 ${ticks.length})`);
assert.equal(ticks[0].sessionKey, "cron:tick-hook", "cron 事件形");

rmSync(stateDir, { recursive: true, force: true });
console.log("hooks-test: OK");
