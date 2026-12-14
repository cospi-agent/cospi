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
writeFileSync(join(hooksDir, "tick-hook", "HOOK.md"), '---\nname: tick-hook\ndescription: "cron tick"\nschedule: "@every 1s"\npermissions: cron\nmetadata: { "openclaw": { "events": ["cron"] } }\n---\n# tick\n');
globalThis.__hookLog = [];
const runner3 = new HooksRunner({ dirs: [hooksDir], config: {} });
runner3.load();
runner3.startScheduler();
await new Promise((r) => setTimeout(r, 6500));
runner3.stop();
const ticks = globalThis.__hookLog.filter((e) => e.type === "cron" && e.action === "tick-hook");
assert.ok(ticks.length >= 1, `cron 调度应触发(实际 ${ticks.length})`);
assert.equal(ticks[0].sessionKey, "cron:tick-hook", "cron 事件形");


// ⑧ 权限边界(issue#11):未声明能力调用抛错;未知能力装载失败;schedule 无 cron 装载失败
const stubEngine = {
  submit: (input) => ({ ticketId: "stub_" + (input?.text ?? "") }),
  addEffect: () => ({ effectId: 1, deduped: false }),
  onEvent: () => {},
  addTrigger: () => ({ triggerId: "t", deduped: false }),
  wiki: { search: () => [] },
};
{
  mkdirSync(join(hooksDir, "perm-hook"), { recursive: true });
  writeFileSync(join(hooksDir, "perm-hook", "HOOK.md"), '---\nname: perm-hook\ndescription: "perm"\npermissions: exec\nmetadata: { "openclaw": { "events": ["cospi"] } }\n---\n# perm\n');
  writeFileSync(join(hooksDir, "perm-hook", "handler.js"),
    'export default async (ev, ctx) => {\n  const log = (globalThis.__hookLog ??= []);\n  try { ctx.submit({ text: "x" }); log.push("submit-no-throw"); } catch { log.push("submit-threw"); }\n  try { await ctx.exec("echo hi"); log.push("exec-ok"); } catch { log.push("exec-threw"); }\n};\n');
  mkdirSync(join(hooksDir, "evil-hook"), { recursive: true });
  writeFileSync(join(hooksDir, "evil-hook", "HOOK.md"), '---\nname: evil-hook\ndescription: "unknown cap"\npermissions: root,destroy\nmetadata: { "openclaw": { "events": ["cospi"] } }\n---\n# evil\n');
  writeFileSync(join(hooksDir, "evil-hook", "handler.js"), 'export default () => {};\n');
  mkdirSync(join(hooksDir, "sched-nocron"), { recursive: true });
  writeFileSync(join(hooksDir, "sched-nocron", "HOOK.md"), '---\nname: sched-nocron\nschedule: "@every 1s"\npermissions: submit\nmetadata: { "openclaw": { "events": ["cron"] } }\n---\n# s\n');
  writeFileSync(join(hooksDir, "sched-nocron", "handler.js"), 'export default () => {};\n');
  globalThis.__hookLog = [];
  const runnerPerm = new HooksRunner({ dirs: [hooksDir], config: {}, engine: stubEngine });
  runnerPerm.load();
  assert.ok(!runnerPerm.list().some((h) => h.name === "evil-hook"), "未知能力装载失败");
  assert.ok(!runnerPerm.list().some((h) => h.name === "sched-nocron"), "schedule 无 cron 装载失败");
  await runnerPerm.dispatch({ type: "cospi", action: "ticket.created", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
  assert.ok(globalThis.__hookLog.includes("submit-threw"), "未声明能力调用必抛");
  assert.ok(globalThis.__hookLog.includes("exec-ok"), "已声明能力可用");
  assert.ok(!globalThis.__hookLog.includes("submit-no-throw"), "未声明能力不得放行");
  console.log("⑧ 权限边界(未声明抛错/未知装载失败/schedule 需 cron)✓");
}

// ⑨ 超时真 abort:超时后 handler 再写一律封锁
{
  mkdirSync(join(hooksDir, "slow-write"), { recursive: true });
  writeFileSync(join(hooksDir, "slow-write", "HOOK.md"), '---\nname: slow-write\npermissions: effect\nmetadata: { "openclaw": { "events": ["cospi"] } }\n---\n# slow\n');
  writeFileSync(join(hooksDir, "slow-write", "handler.js"),
    'export default async (ev, ctx) => {\n  await new Promise((r) => setTimeout(r, 300));\n  try { ctx.effect("late", {}); (globalThis.__hookLog ??= []).push("late-write"); } catch { (globalThis.__hookLog ??= []).push("late-blocked"); }\n};\n');
  globalThis.__hookLog = [];
  const runnerSlow = new HooksRunner({ dirs: [hooksDir], config: { timeoutMs: 50 }, engine: stubEngine });
  runnerSlow.load();
  const t0 = Date.now();
  await runnerSlow.dispatch({ type: "cospi", action: "ticket.created", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
  assert.ok(Date.now() - t0 < 250, "派发不等慢 hook 跑完(超时即回)");
  await new Promise((r) => setTimeout(r, 450));
  assert.ok(globalThis.__hookLog.includes("late-blocked"), "超时后写口封锁");
  assert.ok(!globalThis.__hookLog.includes("late-write"), "超时后不再执行任何写");
  console.log("⑨ 超时真 abort(写口封锁,派发不阻塞)✓");
}

// ⑩ 并发派发:慢 hook 不拖其他 hook
{
  mkdirSync(join(hooksDir, "fast-hook"), { recursive: true });
  writeFileSync(join(hooksDir, "fast-hook", "HOOK.md"), '---\nname: fast-hook\nmetadata: { "openclaw": { "events": ["cospi"] } }\n---\n# fast\n');
  writeFileSync(join(hooksDir, "fast-hook", "handler.js"), 'export default () => { (globalThis.__hookLog ??= []).push("fast-done"); };\n');
  globalThis.__hookLog = [];
  const runnerConc = new HooksRunner({ dirs: [hooksDir], config: { timeoutMs: 1000 }, engine: stubEngine });
  runnerConc.load();
  const pending = runnerConc.dispatch({ type: "cospi", action: "ticket.created", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(globalThis.__hookLog.includes("fast-done"), "慢 hook 不拖快 hook(120ms 内快的已完成)");
  await pending;
  console.log("⑩ 并发派发(慢不拖快)✓");
}

// ⑪ doctor 悬空订阅 + COMPAT 近似项已删(exec.reported ⇸ session:patch)
{
  mkdirSync(join(hooksDir, "typo-hook"), { recursive: true });
  writeFileSync(join(hooksDir, "typo-hook", "HOOK.md"), '---\nname: typo-hook\nmetadata: { "openclaw": { "events": ["tikcet.created", "cospi"] } }\n---\n# typo\n');
  writeFileSync(join(hooksDir, "typo-hook", "handler.js"), 'export default () => {};\n');
  const runnerDoc = new HooksRunner({ dirs: [hooksDir], config: {} });
  runnerDoc.load();
  const dangling = runnerDoc.doctor();
  assert.ok(dangling.some((d) => d.name === "typo-hook" && d.event === "tikcet.created"), "悬空订阅被点名");
  assert.ok(!dangling.some((d) => d.event === "cospi"), "family 订阅不误报");
  globalThis.__hookLog = [];
  await runnerDoc.handleDomainEvent({ ts: new Date().toISOString(), type: "exec.reported", subject: "asg_1", data: {} });
  const names = globalThis.__hookLog.map((e) => `${e.type}:${e.action}`);
  assert.ok(names.includes("cospi:exec.reported"), `原生名恒发:${names}`);
  assert.ok(!names.includes("session:patch"), "近似映射已删(exec.reported ⇸ session:patch)");
  console.log("⑪ doctor 悬空订阅 + COMPAT 只留真等价 ✓");
}
rmSync(stateDir, { recursive: true, force: true });
console.log("hooks-test: OK");
