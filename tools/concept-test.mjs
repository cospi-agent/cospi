#!/usr/bin/env node
// issue #14 概念链验收(独立可跑:node tools/concept-test.mjs;hermetic:tmpdir,收尾关库):
// ① 审计通过 ② cron 单路径(一只 Scheduler 承接 HOOK.md schedule + 直挂 Schedule,火走同一 runner,
// 各恰一行 trigger_queue) ③ 单一事件总线(engine.emit 一条事件只投一次) ④ 单一资源加载器(一次扫描三组齐,两次同果)。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "../packages/core/src/engine.ts";
import { Scheduler } from "../packages/core/src/events.ts";
import { Subscriptions } from "../packages/core/src/subscription.ts";
import { loadResources } from "../packages/core/src/catalog.ts";

const TOOLS = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (pred, ms = 3000) => {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await sleep(25);
  return pred();
};
const engines = [];
const tmps = [];
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `cospi-concept-${tag}-`));
  tmps.push(d);
  return d;
};

try {
  // ① 审计通过:packages/core 文件名+内容零禁用词
  {
    const r = spawnSync(process.execPath, [join(TOOLS, "concept-audit.mjs")], { encoding: "utf8" });
    assert.equal(r.status, 0, `concept-audit 应 exit 0:\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout.trim(), /^concept-audit: clean \(\d+ files scanned\)$/, "审计输出契约");
    console.log("① concept audit ✓");
  }

  // ② cron 单路径:HOOK.md 的 `schedule:` 与直挂 Schedule(api.every 替身)同挂一只 Scheduler。
  //    daemon-style onFire:火 = inert 队列记录 + 上总线(总线把火送回订阅派发 → handler 跑)。
  //    Scheduler.add 同名覆盖 = 把登记的 run 收口到同一 onFire(合并点在 Scheduler,不在声明处)。
  {
    const dir = tmp("cron");
    const hooksDir = join(dir, "hooks");
    mkdirSync(join(hooksDir, "tick-hook"), { recursive: true });
    writeFileSync(
      join(hooksDir, "tick-hook", "HOOK.md"),
      '---\nname: tick-hook\ndescription: "cron tick"\nevents: cron\nschedule: "@every 1s"\npermissions: cron\n---\n# tick\n',
    );
    writeFileSync(
      join(hooksDir, "tick-hook", "handler.js"),
      'export default (ev) => { (globalThis.__cronLog ??= []).push({ type: ev.type, action: ev.action, sessionKey: ev.sessionKey, ts: Date.now() }); };\n',
    );
    globalThis.__cronLog = [];
    const engine = new Engine(join(dir, "state"));
    engines.push(engine);
    const bus = engine.bus;
    const scheduler = new Scheduler();
    const fireTimes = new Map();
    const onFire = (name) => {
      fireTimes.set(name, [...(fireTimes.get(name) ?? []), Date.now()]);
      engine.recordEvent({ source: "cron", kind: name, text: `cron:${name}`, key: `cron:${name}` });
      bus.emit({ type: "cron", action: name, source: "cron", sessionKey: `cron:${name}`, context: {}, timestamp: new Date(), messages: [] });
    };
    const subs = new Subscriptions({ dirs: [hooksDir], config: {}, engine, bus, scheduler });
    assert.equal(subs.load(), 1, "fixture 只装 tick-hook");
    subs.startScheduler(); // HOOK.md 的 schedule 声明登记到这只 Scheduler 并起表(合并点)
    scheduler.add({ name: "tick-hook", everyMs: 1000, run: () => onFire("tick-hook") });
    scheduler.add({ name: "api-tick", everyMs: 1000, run: () => onFire("api-tick") });
    await sleep(11_500); // 5s tick × 2 轮:重复 tick 下去重必须仍是一键一行
    subs.stop();
    scheduler.stop();

    const ticks = (globalThis.__cronLog ?? []).filter((e) => e.type === "cron" && e.action === "tick-hook");
    assert.ok(ticks.length >= 1, `HOOK.md schedule 经同一 runner 触发 handler(实际 ${ticks.length})`);
    assert.equal(ticks[0].sessionKey, "cron:tick-hook", "cron 事件形不变");
    assert.equal(ticks[0].type, "cron");
    assert.ok((fireTimes.get("api-tick") ?? []).length >= 1, "直挂 Schedule(api.every 替身)同一 runner 触发");
    // 同一 tick 循环点火:两声明的火落在一个 5s 窗内
    const gap = Math.abs(ticks[0].ts - fireTimes.get("api-tick")[0]);
    assert.ok(gap < 5000, `两声明同一 tick 循环点火(差 ${gap}ms)`);
    // 重复 tick 确实发生过(否则下面的去重断言无效)
    assert.ok((fireTimes.get("tick-hook") ?? []).length >= 2 && (fireTimes.get("api-tick") ?? []).length >= 2, "两轮 tick 都点过火");
    // trigger_queue:source='cron',一键一行;多轮 tick 不重复
    const rows = engine.db.$client
      .prepare("SELECT key, COUNT(*) n FROM trigger_queue WHERE source='cron' GROUP BY key ORDER BY key")
      .all();
    assert.deepEqual(rows.map((r) => r.key), ["cron:api-tick", "cron:tick-hook"], `两声明各落一行 trigger_queue: ${JSON.stringify(rows)}`);
    assert.ok(rows.every((r) => r.n === 1), `重复 tick 不重复入队(key 去重): ${JSON.stringify(rows)}`);
    console.log("② cron 单路径(一调度器/两声明同一 runner/一键一行)✓");
  }

  // ③ 单一事件总线:engine.emit 一条事件,hook 订阅与裸 bus 订阅各恰一次(不双投);形如 SysEvent(source=domain)
  {
    const dir = tmp("bus");
    const hooksDir = join(dir, "hooks");
    mkdirSync(join(hooksDir, "bus-hook"), { recursive: true });
    writeFileSync(join(hooksDir, "bus-hook", "HOOK.md"), '---\nname: bus-hook\ndescription: "bus"\nevents: cospi\n---\n# bus\n');
    writeFileSync(join(hooksDir, "bus-hook", "handler.js"), 'export default (ev) => { (globalThis.__busLog ??= []).push(ev); };\n');
    globalThis.__busLog = [];
    const engine = new Engine(join(dir, "state"));
    engines.push(engine);
    const subs = new Subscriptions({ dirs: [hooksDir], config: {}, bus: engine.bus });
    assert.equal(subs.load(), 1);
    const collector = [];
    const off = engine.bus.subscribe((e) => collector.push(e));
    engine.emit("x.test", "s1", {});
    assert.ok(await settle(() => globalThis.__busLog.length >= 1 && collector.length >= 1), "engine.emit 到达两订阅者");
    await sleep(250);
    assert.equal(globalThis.__busLog.length, 1, "hook 订阅者恰一次(不双投)");
    assert.equal(collector.length, 1, "裸 bus 订阅者恰一次");
    const ev = globalThis.__busLog[0];
    assert.equal(ev.type, "cospi", "SysEvent 形:type=cospi");
    assert.equal(ev.action, "x.test");
    assert.equal(ev.source, "domain", "SysEvent 形:source=domain");
    assert.equal(ev.sessionKey, "s1");
    assert.equal(ev.context.subject, "s1", "context 带 subject");
    assert.ok(ev.timestamp instanceof Date && Array.isArray(ev.messages), "SysEvent 形:timestamp/messages");
    assert.deepEqual(
      { type: collector[0].type, action: collector[0].action, source: collector[0].source, sessionKey: collector[0].sessionKey },
      { type: "cospi", action: "x.test", source: "domain", sessionKey: "s1" },
      "裸订阅收到同一条同形事件",
    );
    off();
    engine.emit("x.test", "s2", {});
    await sleep(200);
    assert.equal(collector.length, 1, "unsubscribe 生效");
    subs.stop();
    console.log("③ 单一事件总线(一事件各恰投一次)✓");
  }

  // ④ 单一资源加载器:skills/workflows/mcp 一次扫描三组齐;两次调用同结果(确定性,不重复扫盘)
  {
    const dir = tmp("assets");
    const root = join(dir, "assets");
    mkdirSync(join(root, "skills"), { recursive: true });
    mkdirSync(join(root, "workflows", "w1"), { recursive: true });
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "skills", "a.md"), '---\nname: alpha\ndescription: "skill a"\n---\n# Alpha\n');
    writeFileSync(join(root, "workflows", "w1", "WORKFLOW.md"), "# w1\n流程正文\n");
    writeFileSync(join(root, "config", "mcp.json"), JSON.stringify({ mcpServers: { "srv-x": { command: "node", args: ["x.js"] } } }));
    const r1 = loadResources(root);
    assert.deepEqual([r1.skills.length, r1.workflows.length, r1.mcp.length, r1.all.length], [1, 1, 1, 3], "三组齐,合计 3");
    assert.deepEqual(
      r1.all.map((r) => `${r.type}:${r.id}`).sort(),
      ["mcp:srv-x", "skill:a", "workflow:w1"],
      "id 归一(skill=相对路径/workflow=目录名/mcp=键名)",
    );
    assert.ok(r1.skills[0].path.endsWith("a.md") && r1.mcp[0].path.endsWith("mcp.json"), "Resource 带 path");
    const r2 = loadResources(root);
    assert.deepEqual(r2, r1, "两次调用同结果(单次扫描,确定)");
    console.log("④ 单一资源加载器(一次扫描三组齐)✓");
  }

  console.log("concept-test: OK");
} finally {
  for (const e of engines) {
    try {
      e.db.$client.close();
    } catch {
      /* 已关 */
    }
  }
  for (const t of tmps) rmSync(t, { recursive: true, force: true });
}
