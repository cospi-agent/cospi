#!/usr/bin/env node
// event-runtime 验收(issue #24 调度 occurrence 语义 / #25 总线异步隔离 / #27 插件运行时):
//  ① Scheduler:overlap=skip 不重入、persist 在 run 落定后(节奏按声明时刻)、occurrence 流水 fired→done
//  ② overlap=queue 排队补跑;run 抛错 → 流水记 failed(失败也 persist,节奏不断)
//  ③ kill 在点火与落定之间:journal 恒只见 "fired"(fired-but-not-done,可恢复)
//  ④ HOOK.md schedule 同走持久面(store.nextTs/persist/journal,经统一 Scheduler)
//  ⑤ api.every 稳定 job id(插件顺序置换不换身份,不再用 host.seq)
//  ⑥ EventBus 异步订阅拒绝隔离(计数+stats,无 unhandledRejection,好订阅者不受牵连)
//  ⑦ Subscriptions 派发:迟到的 handler rejection 不逃逸;一条事件恰投一次
//  ⑧ 插件依赖失败传播(子树整体不装载)+ start({timeoutMs}) 装载预算
//  ⑨ scoped 安装互不撞(@a/foo vs @b/foo)、卸载精确、升级留底可回滚、无 sha256 拒自动升级
// ⑩ 下载超时/包体超限(fail-closed,不落文件)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventBus, Scheduler } from "../packages/core/src/events.ts";
import { Subscriptions } from "../packages/core/src/subscription.ts";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { PluginHost } from "../packages/plugin/src/index.ts";
import { installPlugin, listPlugins, removePlugin } from "../packages/plugin/src/manager.ts";

const TOOLS = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmps = [];
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `cospi-evt-${tag}-`));
  tmps.push(d);
  return d;
};
const sha = (s) => createHash("sha256").update(s).digest("hex");
const pastIso = (ms) => new Date(Date.now() - ms).toISOString();

// ① overlap=skip + 落定后 persist + occurrence 流水
{
  const journal = [];
  const persists = [];
  let runs = 0;
  let release;
  const sched = new Scheduler();
  const t0 = Date.now();
  sched.add({
    name: "slow",
    everyMs: 60,
    nextTs: pastIso(1),
    journal: { onOccurrence: (id, state) => journal.push({ id, state }) },
    persist: (iso, id) => persists.push({ iso, id, t: Date.now() }),
    run: () => {
      runs++;
      return new Promise((r) => {
        release = r;
      });
    },
  });
  sched.tick(); // 槽点已过 → 点火
  assert.equal(runs, 1, "到点点火一次");
  assert.deepEqual(journal.map((j) => j.state), ["fired"], "点火先记 fired(落定前)");
  assert.ok(journal[0].id.startsWith("slow#"), `occurrence id = name#槽点: ${journal[0].id}`);
  assert.equal(persists.length, 0, "persist 不抢跑:run 未落定不回写");
  sched.tick(); // 网格已推进,未到下一点
  assert.equal(runs, 1);
  await sleep(70); // 下一槽点到,run 仍在飞
  sched.tick();
  assert.equal(runs, 1, "overlap=skip:慢 run 不重入");
  assert.equal(journal.length, 1, "被丢弃的槽位不产生 occurrence");
  const settleAt = Date.now();
  release();
  await sleep(15);
  assert.deepEqual(journal.map((j) => j.state), ["fired", "done"], "run 落定记 done");
  assert.equal(journal[1].id, journal[0].id, "同一 occurrence 对账(不重复计次)");
  assert.equal(persists.length, 1, "persist 在 run 落定后才回写");
  assert.equal(persists[0].id, journal[0].id, "persist 带 occurrence id");
  const nextMs = Date.parse(persists[0].iso);
  assert.ok(nextMs > t0 && nextMs <= settleAt, `nextIso 按声明节奏的槽点算(非完成时刻): ${persists[0].iso}`);
  await sleep(70);
  sched.tick();
  assert.equal(runs, 2, "落定后恢复正常触发");
  sched.stop();
  console.log("① occurrence 语义(skip 重叠/persist 落定后/流水)✓");
}

// ② overlap=queue 补跑 + 失败状态
{
  const journal = [];
  const persists = [];
  let runs = 0;
  let release;
  const sched = new Scheduler();
  sched.add({
    name: "queued",
    everyMs: 60,
    overlap: "queue",
    nextTs: pastIso(1),
    journal: { onOccurrence: (id, state) => journal.push({ id, state }) },
    persist: (iso, id) => persists.push({ iso, id }),
    run: () => {
      runs++;
      return new Promise((r) => {
        release = r;
      });
    },
  });
  sched.tick();
  await sleep(70);
  sched.tick(); // 到点但 run 在飞 → 排队
  assert.equal(runs, 1, "queue:在飞不并发,先排队");
  release();
  await sleep(15);
  assert.equal(runs, 2, "queue:落定后串行补跑排队槽");
  release();
  await sleep(15);
  assert.equal(journal.filter((j) => j.state === "fired").length, 2, "排队槽也走 occurrence 流水");
  assert.equal(persists.length, 2, "每个 occurrence 各自 persist");
  assert.notEqual(persists[0].id, persists[1].id, "排队 occurrence 槽点不同");
  sched.stop();

  const j2 = [];
  const p2 = [];
  const sched2 = new Scheduler();
  sched2.add({
    name: "boom",
    everyMs: 60,
    nextTs: pastIso(1),
    journal: { onOccurrence: (_id, state) => j2.push(state) },
    persist: (iso, id) => p2.push({ iso, id }),
    run: () => {
      throw new Error("任务故障");
    },
  });
  sched2.tick();
  await sleep(15);
  assert.deepEqual(j2, ["fired", "failed"], "run 抛错 → occurrence 记 failed(不吞成 done)");
  assert.equal(p2.length, 1, "失败也 persist(节奏不断)");
  sched2.stop();
  console.log("② queue 补跑 + failed 状态 ✓");
}

// ③ kill 在点火与落定之间:journal 恒只见 "fired"(可恢复)
{
  const dir = tmp("kill");
  const log = join(dir, "journal.jsonl");
  writeFileSync(log, "");
  const evUrl = pathToFileURL(join(TOOLS, "../packages/core/src/events.ts")).href;
  const script = join(dir, "child.mjs");
  writeFileSync(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      `import { Scheduler } from ${JSON.stringify(evUrl)};`,
      "const log = process.env.OCC_LOG;",
      "const sched = new Scheduler();",
      "sched.add({",
      '  name: "kill",',
      "  everyMs: 1,",
      "  nextTs: new Date(Date.now() - 5000).toISOString(),",
      '  journal: { onOccurrence: (id, state) => appendFileSync(log, JSON.stringify({ ev: "occ", id, state }) + "\\n") },',
      '  persist: (iso, id) => appendFileSync(log, JSON.stringify({ ev: "persist", iso, id }) + "\\n"),',
      "  run: () => new Promise(() => {}), // 永不落定:模拟 run 中途被 kill",
      "});",
      "sched.tick();",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  const child = spawn(process.execPath, [script], { env: { ...process.env, OCC_LOG: log }, stdio: ["ignore", "inherit", "inherit"] });
  const t0 = Date.now();
  while (!readFileSync(log, "utf8").includes('"fired"') && Date.now() - t0 < 5000) await sleep(20);
  assert.ok(readFileSync(log, "utf8").includes('"fired"'), "点火先落 'fired'(kill 前已有记录)");
  child.kill("SIGKILL");
  await new Promise((r) => child.on("exit", r));
  const lines = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const occ = lines.filter((l) => l.ev === "occ");
  assert.deepEqual(occ.map((l) => l.state), ["fired"], "kill 在点火与落定之间:流水恒只见 fired");
  assert.ok(!lines.some((l) => l.ev === "persist"), "未落定不 persist");
  const open = occ.filter((l) => l.state === "fired" && !occ.some((x) => x.id === l.id && x.state !== "fired"));
  assert.equal(open.length, 1, "fired-but-not-done 可恢复(流水即恢复依据)");
  console.log("③ kill-recovery(fired-but-not-done)✓");
}

// ④ HOOK.md schedule 同走持久面:store.nextTs 重启武装 + persist/journal
{
  const dir = tmp("store");
  const hooksDir = join(dir, "hooks");
  mkdirSync(join(hooksDir, "sched-hook"), { recursive: true });
  writeFileSync(
    join(hooksDir, "sched-hook", "HOOK.md"),
    '---\nname: sched-hook\ndescription: "store"\nevents: cron\nschedule: "@every 5s"\npermissions: cron\n---\n# s\n',
  );
  writeFileSync(join(hooksDir, "sched-hook", "handler.js"), 'export default (ev) => { (globalThis.__storeLog ??= []).push(ev.action); };\n');
  globalThis.__storeLog = [];
  const occ = [];
  const persisted = [];
  const store = {
    nextTs: (name) => (name === "sched-hook" ? pastIso(3000) : undefined),
    persist: (name, iso, id) => persisted.push({ name, iso, id }),
    onOccurrence: (id, state) => occ.push({ id, state }),
  };
  const scheduler = new Scheduler();
  const subs = new Subscriptions({ dirs: [hooksDir], config: {}, scheduler, store });
  assert.equal(subs.load(), 1);
  subs.startScheduler();
  scheduler.tick(); // store.nextTs 已过 → 按持久槽补触发一次
  await sleep(120);
  assert.ok(globalThis.__storeLog.includes("sched-hook"), "HOOK.md schedule 经统一调度器触发 handler");
  assert.deepEqual(occ.map((o) => o.state), ["fired", "done"], "HOOK.md schedule 同走 occurrence 流水");
  assert.equal(persisted.length, 1, "run 落定后 persist 回写");
  assert.equal(persisted[0].name, "sched-hook", "persist 带 schedule 名(稳定 id=hook 名)");
  assert.equal(persisted[0].id, occ[0].id, "persist 带同一 occurrence id");
  subs.stop();
  scheduler.stop();
  console.log("④ HOOK.md schedule 持久面(nextTs/persist/journal)✓");
}

// ⑤ api.every 稳定 job id:插件顺序置换不换身份
{
  class SpyScheduler extends Scheduler {
    constructor() {
      super();
      this.names = [];
    }
    add(s) {
      this.names.push(s.name);
      super.add(s);
    }
  }
  const dir = tmp("jobs");
  writeFileSync(join(dir, "p1.ts"), 'export default function setup(api) { api.every(5, async () => {}); api.every(5, async () => {}); }\n');
  writeFileSync(join(dir, "p2.ts"), 'export default function setup(api) { api.every(7, async () => {}); }\n');
  const entriesOf = (order) => order.map((n) => ({ module: join(dir, `${n}.ts`), name: n, enabled: true, permissions: ["cron"] }));
  const namesFor = async (order, tag) => {
    const state = join(dir, `state-${tag}`);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "plugins.json"), JSON.stringify(entriesOf(order)));
    const engine = { db: openDb(":memory:"), submit: () => ({ ticketId: "t" }), emit: () => {}, stateDir: state, workersDir: state };
    const sched = new SpyScheduler();
    const host = PluginHost.fromConfig({ stateDir: state, engine, bus: new EventBus(), scheduler: sched });
    await host.start();
    host.stop();
    engine.db.$client.close();
    return sched.names;
  };
  const n1 = await namesFor(["p1", "p2"], "a");
  const n2 = await namesFor(["p2", "p1"], "b");
  assert.deepEqual([...n1].sort(), ["p1#every-5-0", "p1#every-5-1", "p2#every-7-0"], `稳定 job id(每插件声明序号): ${n1}`);
  assert.deepEqual([...n1].sort(), [...n2].sort(), "插件顺序置换不换 job 身份");
  assert.ok(n1.every((n) => /#every-\d+-\d+$/.test(n)), "job id 不再用 host.seq(name#seq)形态");
  console.log("⑤ api.every 稳定 job id(顺序置换不变)✓");
}

// ⑥ EventBus 异步订阅失败隔离
{
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const bus = new EventBus();
  let good = 0;
  bus.subscribe(() => {
    throw new Error("sync-boom");
  });
  bus.subscribe(async () => {
    throw new Error("async-boom");
  });
  bus.subscribe(async () => {
    await sleep(20);
    throw new Error("late-boom");
  });
  bus.subscribe(() => {
    good++;
  });
  const ev = { type: "cospi", action: "x.test", source: "domain", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] };
  await bus.emit(ev);
  await bus.emit(ev);
  await sleep(120);
  assert.equal(unhandled.length, 0, `异步/迟到 rejection 不得逃逸(实收 ${unhandled.length})`);
  assert.equal(good, 2, "单订阅者失败隔离:好订阅者每条照常恰投一次");
  const st = bus.stats();
  assert.equal(st.failures, 6, `失败计数(2 条 × 3 个坏订阅者): ${st.failures}`);
  assert.match(String(st.lastError), /boom/, `stats 留最近错误: ${st.lastError}`);
  process.off("unhandledRejection", onUnhandled);
  console.log("⑥ EventBus 异步隔离(无 unhandledRejection)✓");
}

// ⑦ Subscriptions 派发:迟到 handler rejection 不逃逸;恰投一次
{
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const dir = tmp("late");
  const hooksDir = join(dir, "hooks");
  mkdirSync(join(hooksDir, "late-hook"), { recursive: true });
  writeFileSync(join(hooksDir, "late-hook", "HOOK.md"), '---\nname: late-hook\ndescription: "late"\nevents: cospi\n---\n# late\n');
  writeFileSync(
    join(hooksDir, "late-hook", "handler.js"),
    'export default (ev) => { (globalThis.__lateLog ??= []).push(ev.action); return new Promise((res, rej) => setTimeout(() => rej(new Error("late-handler")), 150)); };\n',
  );
  globalThis.__lateLog = [];
  const bus = new EventBus();
  const subs = new Subscriptions({ dirs: [hooksDir], config: { timeoutMs: 40 }, bus });
  assert.equal(subs.load(), 1);
  await bus.emit({ type: "cospi", action: "x.late", source: "domain", sessionKey: "s", context: {}, timestamp: new Date(), messages: [] });
  await sleep(300); // 超时(40ms)后 handler 的 rejection 在 150ms 才到
  assert.equal(globalThis.__lateLog.length, 1, "一条事件恰投一次(delivered once)");
  assert.equal(unhandled.length, 0, `超时后迟到的 handler rejection 不逃逸(实收 ${unhandled.length})`);
  process.off("unhandledRejection", onUnhandled);
  subs.stop();
  console.log("⑦ 派发迟到 rejection 兜底 + 恰投一次 ✓");
}

// ⑧ 依赖失败传播 + start({timeoutMs}) 装载预算
{
  const dir = tmp("dep");
  const P = (name, body) => writeFileSync(join(dir, `${name}.ts`), body);
  const mark = (f) => `import { writeFileSync } from "node:fs";\nexport default function setup(api) { writeFileSync(api.stateDir + "/${f}", "x"); }\n`;
  P("bad", "export default function setup() { throw new Error(\"setup-boom\"); }\n");
  P("mid", mark("mid.txt"));
  P("top", mark("top.txt"));
  P("okk", mark("okk.txt"));
  const mkState = (tag, entries) => {
    const s = join(dir, tag);
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, "plugins.json"), JSON.stringify(entries));
    return s;
  };
  const stubEngine = (state) => ({ db: openDb(":memory:"), submit: () => ({ ticketId: "t" }), emit: () => {}, stateDir: state, workersDir: state });

  const state = mkState("state", [
    { module: join(dir, "mid.ts"), name: "mid", enabled: true, requires: ["bad"] },
    { module: join(dir, "top.ts"), name: "top", enabled: true, requires: ["mid"] },
    { module: join(dir, "bad.ts"), name: "bad", enabled: true },
    { module: join(dir, "okk.ts"), name: "okk", enabled: true },
  ]);
  const engine = stubEngine(state);
  const host = PluginHost.fromConfig({ stateDir: state, engine, bus: new EventBus(), scheduler: new Scheduler() });
  await host.start();
  host.stop();
  engine.db.$client.close();
  assert.ok(!existsSync(join(state, "mid.txt")) && !existsSync(join(state, "top.txt")), "依赖失败:依赖子树(mid/top)整体显式失败,不带病装载");
  assert.ok(existsSync(join(state, "okk.txt")), "无关插件照常装载(子树隔离)");

  P("hang", 'import { writeFileSync } from "node:fs";\nexport default async function setup(api) { await new Promise(() => {}); writeFileSync(api.stateDir + "/hang.txt", "x"); }\n');
  P("hangdep", mark("hangdep.txt"));
  const state2 = mkState("state2", [
    { module: join(dir, "hang.ts"), name: "hang", enabled: true },
    { module: join(dir, "hangdep.ts"), name: "hangdep", enabled: true, requires: ["hang"] },
  ]);
  const engine2 = stubEngine(state2);
  const host2 = PluginHost.fromConfig({ stateDir: state2, engine: engine2, bus: new EventBus(), scheduler: new Scheduler() });
  const t0 = Date.now();
  await host2.start({ timeoutMs: 250 });
  const elapsed = Date.now() - t0;
  host2.stop();
  engine2.db.$client.close();
  assert.ok(elapsed < 2000, `装载预算按 timeoutMs 兜住(实测 ${elapsed}ms)`);
  assert.ok(!existsSync(join(state2, "hang.txt")) && !existsSync(join(state2, "hangdep.txt")), "超时=装载失败并连坐依赖方");
  console.log("⑧ 依赖失败传播 + 装载超时 ✓");
}

// ⑨ scoped 安装/卸载/升级留底/无 sha 拒升级/旧 flat 兼容
{
  const dir = tmp("scoped");
  const state = join(dir, "state");
  const bodyA1 = "export default function setup() {} // a-v1\n";
  const bodyA2 = "export default function setup() {} // a-v2\n";
  const bodyB1 = "export default function setup() {} // b-v1\n";
  const bodyD1 = "export default function setup() {} // d-v1\n";
  const bodyD2 = "export default function setup() {} // d-v2\n";
  let aNow = bodyA1;
  let dNow = bodyD1;
  let marketNow = {
    name: "scoped-market",
    plugins: [
      { name: "@a/foo", version: "1.0.0", permissions: [], file: "a.ts", sha256: sha(bodyA1) },
      { name: "@b/foo", version: "1.0.0", permissions: [], file: "b.ts", sha256: sha(bodyB1) },
      { name: "@d/foo", version: "1.0.0", permissions: [], file: "d.ts" }, // 无 sha256
    ],
  };
  const srv = createServer((req, res) => {
    if (req.url === "/marketplace.json") return void res.end(JSON.stringify(marketNow));
    if (req.url === "/a.ts") return void res.end(aNow);
    if (req.url === "/b.ts") return void res.end(bodyB1);
    if (req.url === "/d.ts") return void res.end(dNow);
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const mkt = `http://127.0.0.1:${srv.address().port}/marketplace.json`;

  await installPlugin({ stateDir: state, spec: "@a/foo", from: mkt });
  await installPlugin({ stateDir: state, spec: "@b/foo", from: mkt });
  assert.ok(existsSync(join(state, "plugins", "@a", "foo.ts")) && existsSync(join(state, "plugins", "@b", "foo.ts")), "两 scope 同名插件共存(@a/foo vs @b/foo)");
  assert.ok(!existsSync(join(state, "plugins", "foo.ts")), "不再落去 scope 的 flat 文件");

  // 升级:旧版留底 plugins/.versions/(可回滚),新版原子切换
  aNow = bodyA2;
  marketNow = { ...marketNow, plugins: marketNow.plugins.map((p) => (p.name === "@a/foo" ? { ...p, version: "2.0.0", sha256: sha(bodyA2) } : p)) };
  await installPlugin({ stateDir: state, spec: "@a/foo", from: mkt });
  assert.ok(readFileSync(join(state, "plugins", "@a", "foo.ts"), "utf8").includes("a-v2"), "升级=原子切换到新版");
  const backup = join(state, "plugins", ".versions", "@a", "foo.ts.bak-1.0.0");
  assert.ok(existsSync(backup) && readFileSync(backup, "utf8").includes("a-v1"), "升级留底旧版(.versions)可回滚");

  // 损坏包(sha 不匹配)=拒绝,@b/foo 旧版原样
  marketNow = { ...marketNow, plugins: marketNow.plugins.map((p) => (p.name === "@b/foo" ? { ...p, version: "2.0.0", sha256: sha("别的内容") } : p)) };
  let badErr = "";
  try {
    await installPlugin({ stateDir: state, spec: "@b/foo", from: mkt });
  } catch (e) {
    badErr = String(e.message);
  }
  assert.ok(badErr.includes("sha256 不匹配"), `损坏包拒绝安装: ${badErr}`);
  assert.ok(readFileSync(join(state, "plugins", "@b", "foo.ts"), "utf8").includes("b-v1"), "升级失败旧版原样(可回滚/不受损)");

  // 无 sha256:全新安装放行(警告),自动升级硬拒
  const rD = await installPlugin({ stateDir: state, spec: "@d/foo", from: mkt });
  assert.ok(rD[0].warnings.some((w) => w.includes("无 sha256")), "无 sha 全新安装:放行 + 警告");
  dNow = bodyD2;
  marketNow = { ...marketNow, plugins: marketNow.plugins.map((p) => (p.name === "@d/foo" ? { ...p, version: "2.0.0" } : p)) };
  let refuse = "";
  try {
    await installPlugin({ stateDir: state, spec: "@d/foo", from: mkt });
  } catch (e) {
    refuse = String(e.message);
  }
  assert.ok(refuse.includes("拒绝自动升级"), `无 sha 不许自动升级: ${refuse}`);
  assert.ok(readFileSync(join(state, "plugins", "@d", "foo.ts"), "utf8").includes("d-v1"), "拒绝升级后旧版原样");

  // 卸载只删精确 scoped 条目,他 scope 同名不受影响
  const rm = removePlugin(state, "@a/foo");
  assert.ok(rm.removed && rm.fileRemoved && !existsSync(join(state, "plugins", "@a", "foo.ts")), "卸载按 scope 精确删除");
  assert.ok(existsSync(join(state, "plugins", "@b", "foo.ts")), "他 scope 同名插件不受影响");

  // 旧 flat 安装:兼容读路径仍解析,卸载按登记精确删
  writeFileSync(join(state, "plugins", "legacy.ts"), "export default function setup() {}\n");
  writeFileSync(
    join(state, "plugins.json"),
    JSON.stringify([...JSON.parse(readFileSync(join(state, "plugins.json"), "utf8")), { module: join(basename(state), "plugins", "legacy.ts"), name: "@l/legacy", enabled: true, permissions: [] }]),
  );
  assert.ok(listPlugins(state).find((p) => p.name === "@l/legacy").installed, "旧 flat 安装兼容读路径=已装");
  const rm2 = removePlugin(state, "@l/legacy");
  assert.ok(rm2.removed && rm2.fileRemoved && !existsSync(join(state, "plugins", "legacy.ts")), "旧 flat 卸载走兼容读路径");

  srv.close();
  srv.closeAllConnections();
  console.log("⑨ scoped 安装/卸载/回滚留底/无 sha 拒升级/旧 flat 兼容 ✓");
}

// ⑩ 下载超时/包体超限(fail-closed)
{
  const dir = tmp("limits");
  const state = join(dir, "state");
  const srv = createServer((req, res) => {
    if (req.url === "/marketplace.json") {
      return void res.end(
        JSON.stringify({
          name: "lim",
          plugins: [
            { name: "big", version: "1.0.0", permissions: [], file: "big.ts" },
            { name: "slow", version: "1.0.0", permissions: [], file: "slow.ts" },
          ],
        }),
      );
    }
    if (req.url === "/big.ts") {
      // 分块直发(无 content-length):超限必须在缓冲整包前拒绝
      res.writeHead(200, { "content-type": "text/plain" });
      const chunk = Buffer.alloc(1024, 97);
      for (let i = 0; i < 64; i++) res.write(chunk);
      return void res.end();
    }
    if (req.url === "/slow.ts") return; // 永不应答:超时兜底负责
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const mkt = `http://127.0.0.1:${srv.address().port}/marketplace.json`;

  let bigErr = "";
  try {
    await installPlugin({ stateDir: state, spec: "big", from: mkt, limits: { maxBytes: 2048 } });
  } catch (e) {
    bigErr = String(e.message);
  }
  assert.ok(bigErr.includes("包体超限"), `包体超限即拒: ${bigErr}`);

  const t0 = Date.now();
  let slowErr = "";
  try {
    await installPlugin({ stateDir: state, spec: "slow", from: mkt, limits: { timeoutMs: 250 } });
  } catch (e) {
    slowErr = String(e.message);
  }
  const elapsed = Date.now() - t0;
  assert.ok(slowErr.includes("超时"), `下载超时即拒: ${slowErr}`);
  assert.ok(elapsed < 2000, `超时按预算兜住(实测 ${elapsed}ms)`);
  assert.ok(!existsSync(join(state, "plugins", "big.ts")) && !existsSync(join(state, "plugins", "slow.ts")), "超限/超时不落文件");

  srv.close();
  srv.closeAllConnections();
  console.log("⑩ 下载超时/包体超限 ✓");
}

for (const t of tmps) rmSync(t, { recursive: true, force: true });
console.log("event-runtime-test: OK");
