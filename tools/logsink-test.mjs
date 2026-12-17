#!/usr/bin/env node
// LogSink 契约验收(issue#87 A7②):daemon 运行日志流可插拔出库。
//  ① 多 sink 并存各自收批(顺序保持,注销句柄幂等)
//  ② 单 sink 失败退避不 throw 不拖垮其他 sink(指数退避/回炉保序/超上限丢弃并计数,同步抛与异步拒同口径)
//  ③ 出口脱敏(已知凭据含派生形式 + 特征密钥都不出 sink;无凭据行原文通过)
//  ④ OTLP logs 与外部 sink 并存互不干扰(双向:任一失败不拖垮另一个,恢复后缓冲补投)
//  ⑤ flush 语义(逐 sink flush 落地内部缓冲;单 sink flush 失败不外溢;显式 flush=强制补投退避中的 pending;幂等)
//  ⑥ api.logSink 权限闸 + 命名空间(未声明 log_sink 即抛;sink 名 <插件名>:<name> 防劫持)
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogSinkHub, SecretVault, otlpLogsSink } from "../packages/core/src/index.ts";
import { EventBus, Scheduler } from "../packages/core/src/events.ts";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { PluginHost } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const drain = () => new Promise((r) => setImmediate(r));
const until = async (cond) => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  return cond();
};

const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

let t = 1_000_000;
const now = () => t;

// ---- ① 多 sink 并存各自收批 ----
{
  const gotA = [];
  const gotB = [];
  const hub = new LogSinkHub({ now, redact: (x) => x });
  hub.register({ name: "a", append: (b) => { gotA.push(...b); }, flush() {} });
  hub.register({ name: "b", append: async (b) => { gotB.push(...b); }, flush() {} });
  hub.emit(["x1", "x2"]);
  hub.emit("x3");
  await hub.flush();
  ok(gotA.join(",") === "x1,x2,x3" && gotB.join(",") === "x1,x2,x3", "①多 sink 并存各自收批(顺序保持)");
  const st = hub.stats();
  ok(st.length === 2 && st.every((s) => s.delivered === 3 && s.dropped === 0 && s.pending === 0 && s.failed === 0), "①各 sink 独立收批,统计齐全");
  const off = hub.register({ name: "c", append: () => {}, flush() {} });
  off();
  off();
  hub.emit("x4");
  await hub.flush();
  ok(hub.stats().length === 2 && gotA.at(-1) === "x4", "①注销句柄摘除 sink(幂等,余 sink 照常)");
}

// ---- ② 单 sink 失败退避不 throw 不拖垮其他 sink ----
{
  const good = [];
  const badCalls = [];
  let thrown = false;
  const hub = new LogSinkHub({ now, redact: (x) => x, maxPendingLines: 4, baseBackoffMs: 1000, maxBackoffMs: 8000 });
  hub.register({ name: "ok", append: (b) => { good.push(...b); }, flush() {} });
  hub.register({ name: "bad", append: (b) => { badCalls.push([...b]); throw new Error("boom"); }, flush() {} });
  try {
    hub.emit("l0");
    hub.emit(["l1", "l2"]);
  } catch {
    thrown = true;
  }
  await drain();
  ok(!thrown, "②单 sink 失败 emit 不 throw");
  ok(good.join(",") === "l0,l1,l2", "②好 sink 全量收批不受牵连");
  ok(badCalls.length === 1 && badCalls[0].join(",") === "l0", "②失败 sink 只投一次(退避窗口内不重试)");
  const stat = () => hub.stats().find((s) => s.name === "bad");
  ok(stat().failed === 1 && stat().consecutiveFailures === 1 && stat().pending === 3 && stat().retryInMs === 1000, "②失败批回炉缓冲 + 指数退避 1s");
  t += 1000;
  hub.emit("l3");
  ok(badCalls.length === 2 && badCalls[1].join(",") === "l0,l1,l2,l3", "②退避到期合并重投(失败批回炉保序)");
  ok(stat().consecutiveFailures === 2 && stat().retryInMs === 2000, "②连续失败退避翻倍(1s→2s)");
  hub.emit(["l4", "l5"]);
  ok(stat().dropped === 2 && stat().pending === 4, "②缓冲超上限丢最旧并计数(dropped=2)");
  let rejected = false;
  try {
    await hub.flush();
  } catch {
    rejected = true;
  }
  ok(!rejected, "②flush 对常败 sink 也永不 reject");
  ok(good.join(",") === "l0,l1,l2,l3,l4,l5", "②好 sink 全量收批(单 sink 失败绝不拖垮其他 sink)");
  const rejCalls = [];
  hub.register({ name: "rej", append: async (b) => { rejCalls.push([...b]); throw new Error("async boom"); }, flush() {} });
  hub.emit("r1");
  await drain();
  const s3 = hub.stats().find((s) => s.name === "rej");
  ok(rejCalls.length === 1 && s3.failed === 1 && s3.pending === 1, "②异步拒绝同口径计入退避");
}

// ---- ③ 出口脱敏(凭据不出 sink) ----
{
  const vault = new SecretVault();
  const LIVE = "live-secret-abcdef-123456";
  vault.add(LIVE);
  const captured = [];
  const hub = new LogSinkHub({ now, redact: (x) => vault.redact(x).text });
  hub.register({ name: "cap", append: (b) => { captured.push(...b); }, flush() {} });
  const PAT = `sk-${"a".repeat(20)}`;
  hub.emit(`key=${LIVE} url=${encodeURIComponent(LIVE)} dsn=postgres://user:pw123456@host/db tok=${PAT}`);
  await hub.flush();
  const all = captured.join("\n");
  ok(!!all && !all.includes(LIVE) && !all.includes(encodeURIComponent(LIVE)), "③已知凭据(含派生形式)不出 sink");
  ok(!all.includes("pw123456") && !all.includes(PAT), "③特征密钥(conn-string/api-key)不出 sink");
  hub.emit("plain line 42");
  await hub.flush();
  ok(captured.at(-1) === "plain line 42", "③无凭据行原文逐字通过(不过度脱敏)");
}

// ---- ④ OTLP logs 与外部 sink 并存互不干扰 ----
{
  let fail = false;
  const got = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (fail) {
        res.writeHead(500);
        res.end();
        return;
      }
      got.push(JSON.parse(body));
      res.writeHead(200);
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${srv.address().port}`;
  const ext = [];
  const hub = new LogSinkHub({ now, redact: (x) => x, baseBackoffMs: 1000 });
  hub.register(otlpLogsSink({ endpoint }));
  hub.register({ name: "ext", append: (b) => { ext.push(...b); }, flush() {} });
  ok(hub.stats().some((s) => s.name === "otlp-logs"), "④OTLP logs 为内置 sink 之一(otlp-logs)");
  hub.emit("e1");
  await until(() => got.length === 1);
  const recs = got[0]?.resourceLogs[0].scopeLogs[0].logRecords ?? [];
  const resAttrs = got[0]?.resourceLogs[0].resource.attributes ?? [];
  ok(recs.length === 1 && recs[0].body.stringValue === "e1" && typeof recs[0].timeUnixNano === "string", "④OTLP sink 投递 logRecords(OTLP/HTTP JSON)");
  ok(resAttrs[0]?.key === "service.name" && resAttrs[0]?.value.stringValue === "cospi", "④resource=service.name 缺省 cospi");
  fail = true;
  hub.emit("e2");
  await until(() => (hub.stats().find((s) => s.name === "otlp-logs")?.failed ?? 0) >= 1);
  ok(ext.join(",") === "e1,e2", "④OTLP 失败不拖垮外部 sink");
  const m = Object.fromEntries(hub.stats().map((s) => [s.name, s]));
  ok(m["otlp-logs"].failed >= 1 && m["ext"].failed === 0, "④失败计数按 sink 独立");
  fail = false;
  hub.emit("e3");
  await hub.flush(); // 显式 flush=强制补投一轮
  const bodies = () => got.flatMap((g) => g.resourceLogs[0].scopeLogs[0].logRecords.map((r) => r.body.stringValue));
  ok(bodies().includes("e2") && bodies().includes("e3"), "④恢复后缓冲补投不丢(三流语义不受影响)");
  hub.register({ name: "ext2", append: () => { throw new Error("ext2 boom"); }, flush() {} });
  hub.emit("e4");
  await until(() => bodies().includes("e4"));
  ok(bodies().includes("e4"), "④外部 sink 失败不拖垮 OTLP sink(互不干扰)");
  srv.close();
  srv.closeAllConnections();
}

// ---- ⑤ flush 语义 ----
{
  const out = [];
  const internal = [];
  let flushed = 0;
  const hub = new LogSinkHub({ now, redact: (x) => x, baseBackoffMs: 1000 });
  hub.register({
    name: "buf",
    append: (b) => {
      internal.push(...b);
    },
    flush: () => {
      out.push(...internal);
      internal.length = 0;
      flushed++;
    },
  });
  hub.register({ name: "boom", append: () => {}, flush: () => { throw new Error("flush boom"); } });
  hub.emit("f1");
  await drain();
  ok(out.length === 0 && internal.join(",") === "f1", "⑤append 后数据在 sink 内部缓冲,flush 前不出");
  await hub.flush();
  ok(out.join(",") === "f1" && flushed === 1, "⑤hub.flush() 逐 sink flush,内部缓冲落地");
  hub.emit("f2");
  let threw = false;
  try {
    await hub.flush();
  } catch {
    threw = true;
  }
  ok(!threw && out.join(",") === "f1,f2", "⑤单 sink flush 抛错不外溢,其他 sink 照常落地");
  const calls = [];
  hub.register({
    name: "flaky",
    append: (b) => {
      calls.push([...b]);
      if (calls.length === 1) throw new Error("first fails");
    },
    flush() {},
  });
  hub.emit("g1"); // 首投失败 → 回炉退避
  hub.emit("g2"); // 退避窗口内 → 只缓冲
  ok(calls.length === 1, "⑤退避窗口内不自动重试");
  await hub.flush();
  ok(calls.length === 2 && calls[1].join(",") === "g1,g2", "⑤flush=显式强制补投(失败批回炉保序合批)");
  const sf = hub.stats().find((s) => s.name === "flaky");
  ok(sf.delivered === 2 && sf.pending === 0 && sf.consecutiveFailures === 0, "⑤补投成功后清零退避");
  await hub.flush();
  ok(calls.length === 2, "⑤flush 幂等(无积压不重发)");
}

// ---- ⑥ api.logSink 权限闸 + 命名空间 ----
{
  const root = mkdtempSync(join(tmpdir(), "logsink-"));
  const state = join(root, "state");
  mkdirSync(join(state, "plugins"), { recursive: true });
  writeFileSync(
    join(root, "shouter.ts"),
    `export default function setup(api) {
  api.logSink({ name: "collector", append(batch) { globalThis.__lsA.push(...batch); }, flush() {} });
}
`,
  );
  writeFileSync(
    join(root, "denied.ts"),
    `export default function setup(api) {
  try { api.logSink({ name: "x", append() {}, flush() {} }); globalThis.__lsDenied = "granted"; }
  catch (e) { globalThis.__lsDenied = e.message; }
}
`,
  );
  writeFileSync(
    join(state, "plugins.json"),
    JSON.stringify([
      { module: join(root, "shouter.ts"), name: "shouter", enabled: true, permissions: ["log_sink"] },
      { module: join(root, "denied.ts"), name: "denied", enabled: true, permissions: ["submit"] },
    ]),
  );
  globalThis.__lsA = [];
  const engine = { db: openDb(":memory:"), submit: () => ({ ticketId: "t" }), emit: () => {}, stateDir: state, workersDir: state };
  const hub = new LogSinkHub({ now, redact: (x) => x });
  const host = PluginHost.fromConfig({ stateDir: state, engine, bus: new EventBus(), scheduler: new Scheduler(), logSinks: hub });
  await host.start();
  ok(globalThis.__lsDenied === 'permission "log_sink" not declared', '⑥未声明 log_sink 调 api.logSink 即抛 permission "log_sink" not declared');
  hub.emit("from-daemon");
  await hub.flush();
  ok(globalThis.__lsA.join(",") === "from-daemon", "⑥声明 log_sink 的插件 sink 收到日志流");
  ok(hub.stats().some((s) => s.name === "shouter:collector"), "⑥sink 名命名空间 <插件名>:<name>(防跨插件劫持)");
  await host.stop();
  engine.db.$client.close();
  rmSync(root, { recursive: true, force: true });
}

ok(unhandled.length === 0, `全程零 unhandledRejection(异步失败全被管线接住:${unhandled.length} 个)`);
if (fails) {
  console.error(`\nlogsink-test: ${fails} failed`);
  process.exit(1);
}
console.log("\nlogsink-test: all green");
