// hooks(事件订阅)系统验收:folder 发现、HOOK.md 事件订阅(精确+family)、OpenClaw 事件形、双名桥、异常吞录、热重载、禁用项。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Subscriptions } from "../packages/core/src/index.ts";

const stateDir = mkdtempSync(join(tmpdir(), "cospi-hooks-"));
const hooksDir = join(stateDir, "hooks");

const md = (name, events) => `---\nname: ${name}\ndescription: "test hook"\nmetadata: { "openclaw": { "events": ${JSON.stringify(events)} } }\n---\n# ${name}\n`;
const handler = `export default (ev) => { (globalThis.__hookLog ??= []).push(ev); };\n`;
const boomHandler = `export default () => { throw new Error("boom"); };\n`;
const addHookIn = (dir, name, events, body = handler) => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "HOOK.md"), md(name, events));
  writeFileSync(join(dir, name, "handler.js"), body);
};
const addHook = (name, events, body = handler) => addHookIn(hooksDir, name, events, body);
const settle = async (pred, ms = 3000) => {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
  return pred();
};

addHook("echo-hook", ["message", "command:new", "cospi"]);
addHook("boom-hook", ["message"], boomHandler);

globalThis.__hookLog = [];
const runner = new Subscriptions({ dirs: [hooksDir], config: {} });

// ① folder 发现:两个 hook 目录
assert.equal(runner.load(), 2, "启动扫描发现 2 个 hook");
assert.deepEqual(runner.list().map((h) => h.name).sort(), ["boom-hook", "echo-hook"]);

// ② 事件形(OpenClaw InternalHookEvent 兼容)+ family 订阅;boom 异常吞录不中断
await runner.dispatch({ type: "message", action: "received", source: "channel", sessionKey: "web:tab1", context: { from: "u1" }, timestamp: new Date(), messages: [] });
assert.equal(globalThis.__hookLog.length, 1, "family=message 命中 echo(boom 异常吞录)");
const ev = globalThis.__hookLog[0];
assert.equal(ev.type, "message");
assert.equal(ev.action, "received");
assert.equal(ev.source, "channel");
assert.equal(ev.sessionKey, "web:tab1");
assert.equal(ev.context.from, "u1");
assert.ok(Array.isArray(ev.messages) && ev.messages.length === 0, "messages 初始空数组");
assert.ok(ev.timestamp instanceof Date, "timestamp 为 Date");

// ③ 精确订阅:command:new 命中;无关事件不命中
await runner.dispatch({ type: "command", action: "new", source: "channel", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
assert.equal(globalThis.__hookLog.length, 2, "command:new 命中");
await runner.dispatch({ type: "command", action: "stop", source: "channel", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
assert.equal(globalThis.__hookLog.length, 2, "未订阅事件不命中");

// ④ 双名桥:域事件恒发原生名(cospi:ticket.created);兼容别名只参与匹配(command:new 订阅者命中 ticket.created);
//    双名同订不双投;近似映射不搬运(session:patch ⇸ ticket.created 不命中)。
{
  const bridgeDir = join(stateDir, "bridge");
  const bridgeLog = (hook) =>
    `export default (ev) => { (globalThis.__hookLog ??= []).push({ hook: "${hook}", name: ev.type + ":" + ev.action, sessionKey: ev.sessionKey, user: ev.context.user }); };\n`;
  addHookIn(bridgeDir, "native-hook", ["cospi"], bridgeLog("native-hook"));
  addHookIn(bridgeDir, "alias-hook", ["command:new"], bridgeLog("alias-hook"));
  addHookIn(bridgeDir, "dual-hook", ["cospi", "command:new"], bridgeLog("dual-hook"));
  addHookIn(bridgeDir, "patch-hook", ["session:patch"], bridgeLog("patch-hook"));
  globalThis.__hookLog = [];
  const engineB = new Engine(join(stateDir, "engine-bridge"));
  const bridge = new Subscriptions({ dirs: [bridgeDir], config: {}, bus: engineB.bus });
  assert.equal(bridge.load(), 4);
  engineB.emit("ticket.created", "ticket:tkt_x", { user: "alice" });
  assert.ok(await settle(() => globalThis.__hookLog.length >= 3), "域事件到达桥侧订阅者");
  await new Promise((r) => setTimeout(r, 200));
  const hits = (h) => globalThis.__hookLog.filter((x) => x.hook === h);
  assert.equal(hits("native-hook").length, 1, "原生名订阅恰一次");
  assert.equal(hits("alias-hook").length, 1, "兼容名映射:command:new 订阅者命中 ticket.created");
  assert.equal(hits("dual-hook").length, 1, "双名同订不双投(别名只作匹配)");
  assert.equal(hits("patch-hook").length, 0, "近似映射已删(session:patch ⇸ ticket.created 不命中)");
  for (const h of ["native-hook", "alias-hook", "dual-hook"]) {
    assert.equal(hits(h)[0].name, "cospi:ticket.created", `${h} 收到的恒是原生名:${hits(h)[0].name}`);
    assert.equal(hits(h)[0].sessionKey, "ticket:tkt_x");
    assert.equal(hits(h)[0].user, "alice", "域事件 data 进 context");
  }
  bridge.stop();
  engineB.db.$client.close();
  console.log("④ 双名桥(原生名恒发/兼容名只匹配/不双投)✓");
}

// ⑤ 热重载:watch 后新增 hook 目录 → 防抖重扫拾取
runner.watch();
addHook("late-hook", ["cospi"]);
await new Promise((r) => setTimeout(r, 900));
assert.equal(runner.list().length, 3, "实时扫描拾取新 hook");
runner.stop();

// ⑥ 禁用项:entries.enabled=false 不装载
const runner2 = new Subscriptions({ dirs: [hooksDir], config: { entries: { "echo-hook": { enabled: false } } } });
assert.equal(runner2.load(), 2, "禁用项被跳过(echo 不装,bom/late 装)");

// ⑦ cron 调度:@every 1s hook 被调度器点名(cron 由 workflow/hooks 承载)
addHook("tick-hook", ["cron"]);
writeFileSync(join(hooksDir, "tick-hook", "HOOK.md"), '---\nname: tick-hook\ndescription: "cron tick"\nschedule: "@every 1s"\npermissions: cron\nmetadata: { "openclaw": { "events": ["cron"] } }\n---\n# tick\n');
globalThis.__hookLog = [];
const runner3 = new Subscriptions({ dirs: [hooksDir], config: {} });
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
  const runnerPerm = new Subscriptions({ dirs: [hooksDir], config: {}, engine: stubEngine });
  runnerPerm.load();
  assert.ok(!runnerPerm.list().some((h) => h.name === "evil-hook"), "未知能力装载失败");
  assert.ok(!runnerPerm.list().some((h) => h.name === "sched-nocron"), "schedule 无 cron 装载失败");
  await runnerPerm.dispatch({ type: "cospi", action: "ticket.created", source: "domain", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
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
  const runnerSlow = new Subscriptions({ dirs: [hooksDir], config: { timeoutMs: 50 }, engine: stubEngine });
  runnerSlow.load();
  const t0 = Date.now();
  await runnerSlow.dispatch({ type: "cospi", action: "ticket.created", source: "domain", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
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
  const runnerConc = new Subscriptions({ dirs: [hooksDir], config: { timeoutMs: 1000 }, engine: stubEngine });
  runnerConc.load();
  const pending = runnerConc.dispatch({ type: "cospi", action: "ticket.created", source: "domain", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(globalThis.__hookLog.includes("fast-done"), "慢 hook 不拖快 hook(120ms 内快的已完成)");
  await pending;
  console.log("⑩ 并发派发(慢不拖快)✓");
}

// ⑪ doctor 悬空订阅 + COMPAT 近似项已删(exec.reported ⇸ session:patch)
{
  addHook("typo-hook", ["tikcet.created", "cospi"]);
  addHook("patch2-hook", ["session:patch"]);
  const engineD = new Engine(join(stateDir, "engine-doc"));
  const runnerDoc = new Subscriptions({ dirs: [hooksDir], config: {}, bus: engineD.bus });
  runnerDoc.load();
  const dangling = runnerDoc.doctor();
  assert.ok(dangling.some((d) => d.name === "typo-hook" && d.event === "tikcet.created"), "悬空订阅被点名");
  assert.ok(!dangling.some((d) => d.event === "cospi"), "family 订阅不误报");
  globalThis.__hookLog = [];
  engineD.emit("exec.reported", "asg_1", {});
  assert.ok(await settle(() => globalThis.__hookLog.some((e) => e && e.type === "cospi" && e.action === "exec.reported")), "域事件到达");
  await new Promise((r) => setTimeout(r, 150));
  const names = globalThis.__hookLog.map((e) => `${e.type}:${e.action}`);
  assert.ok(names.includes("cospi:exec.reported"), `原生名恒发:${names}`);
  assert.ok(!names.includes("session:patch"), "近似映射已删(exec.reported ⇸ session:patch)");
  assert.ok(!globalThis.__hookLog.some((e) => e.type === "session"), "session:patch 订阅者不命中 exec.reported");
  runnerDoc.stop();
  engineD.db.$client.close();
  console.log("⑪ doctor 悬空订阅 + COMPAT 只留真等价 ✓");
}
rmSync(stateDir, { recursive: true, force: true });
console.log("hooks-test: OK");
