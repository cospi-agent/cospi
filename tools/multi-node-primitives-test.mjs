// issue#52 验收:多机同步与主从协同底座原语。四段:
//  ① only_on 门:only_on:"primary" 的插件在 role:"satellite" 节点被显式跳过不装载;
//  ② hop 防环:api.submit 传 hop_count > 3 fail-closed 拒建单 + ticket.hop_limit_exceeded 审计事件;
//  ③ sync 权限闸:未声明 "sync" 调 api.sync.* 抛 permission "sync" not declared;
//  ④ 导出脱敏与幂等导入:exportDelta 不含 vault 已知凭据与特征密钥;importRecords 重放严格幂等。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, SyncStore, openDb, schema, eq, SecretVault } from "../packages/core/src/index.ts";
import { PluginHost } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const root = mkdtempSync(join(tmpdir(), "cospi-mn-"));
const write = (p, text) => {
  mkdirSync(join(p, ".."), { recursive: true, force: true });
  writeFileSync(p, text);
};
const LOG = join(root, "log.txt");
writeFileSync(LOG, "");
const head = `import { appendFileSync } from "node:fs";\nconst mark = (s) => appendFileSync(${JSON.stringify(LOG)}, s + "\\n");\n`;
const marks = () => readFileSync(LOG, "utf8");

// ---- ① only_on 门:卫星节点显式跳过 primary-only 插件 ----
{
  const s1 = join(root, "s1");
  const p1 = join(root, "p1");
  write(join(p1, "prim.ts"), head + `export default function setup(api){ mark("prim:setup:" + api.node.role + ":" + api.node.id); }\n`);
  write(join(p1, "any.ts"), head + `export default function setup(api){ mark("any:setup:" + api.node.role); }\n`);
  mkdirSync(s1, { recursive: true });
  writeFileSync(join(s1, "plugins.json"), JSON.stringify([
    { module: join(p1, "prim.ts"), name: "prim", enabled: true, only_on: "primary" },
    { module: join(p1, "any.ts"), name: "any", enabled: true },
  ]));
  const engine = { db: openDb(":memory:"), emit: () => {}, vault: new SecretVault() };
  const host = PluginHost.fromConfig({ stateDir: s1, engine, node: { id: "sat-01", role: "satellite" } });
  const consoleLines = [];
  const origLog = console.log;
  console.log = (...a) => void consoleLines.push(a.join(" "));
  await host.start();
  console.log = origLog;
  const log = marks();
  ok(consoleLines.some((l) => l.includes("skipped(only_on=primary,本节点 role=satellite")) && !log.includes("prim:setup"), "only_on:primary 在 satellite 节点显式跳过不装载(记日志,不进 setup)");
  ok(log.includes("any:setup:satellite"), "无 only_on 条目照常装载(api.node 带角色)");
  await host.stop();

  const s1b = join(root, "s1b");
  mkdirSync(s1b, { recursive: true });
  writeFileSync(join(s1b, "plugins.json"), JSON.stringify([{ module: join(p1, "prim.ts"), name: "prim", enabled: true, only_on: "primary" }]));
  const hostB = PluginHost.fromConfig({ stateDir: s1b, engine, node: { id: "main-01", role: "primary" } });
  await hostB.start();
  ok(marks().includes("prim:setup:primary:main-01"), "role:primary 节点正常装载 only_on:primary 插件");
  await hostB.stop();
}

// ---- ② hop 防环:hop_count > 3 fail-closed 拒建单 + 审计事件 ----
{
  const s2 = join(root, "s2");
  mkdirSync(s2, { recursive: true });
  const engine = new Engine(s2);
  let threw = "";
  try {
    engine.submit({ text: "loop", hop_count: 4, origin_node: "nodeB" });
  } catch (e) {
    threw = String(e.message);
  }
  ok(threw.includes("hop_count 4") && threw.includes("fail-closed"), `hop_count>3 拒建单(${threw.slice(0, 60)})`);
  const ev = engine.db.select().from(schema.domainEvents).where(eq(schema.domainEvents.type, "ticket.hop_limit_exceeded")).all();
  ok(ev.length === 1 && JSON.parse(ev[0].data).hop_count === 4, "落 ticket.hop_limit_exceeded 审计事件");
  ok(engine.db.select().from(schema.ticket).all().length === 0, "被拒票不建单(不留半截票)");
  const r = engine.submit({ text: "ok", hop_count: 3, origin_node: "nodeB" });
  const t = engine.db.select().from(schema.ticket).all()[0];
  ok(!!r.ticketId && t.hop_count === 3 && t.origin_node === "nodeB", "hop_count=3 边界放行且票面记 hop/来源节点");
}

// ---- ③ sync 权限闸 ----
{
  const s3 = join(root, "s3");
  const p3 = join(root, "p3");
  write(join(p3, "nosync.ts"), head + `export default function setup(api){\n  try { api.sync.exportDelta(); mark("granted"); }\n  catch (e) { mark("denied:" + e.message); }\n}\n`);
  write(join(p3, "yessync.ts"), head + `export default function setup(api){\n  const d = api.sync.exportDelta();\n  mark("sync:ok:" + api.sync.importRecords([{ origin_node: "remote", entity_type: "event", entity_id: "e1", seq: 1, payload: { x: 1 } }]).imported);\n}\n`);
  mkdirSync(s3, { recursive: true });
  writeFileSync(join(s3, "plugins.json"), JSON.stringify([
    { module: join(p3, "nosync.ts"), name: "nosync", enabled: true, permissions: [] },
    { module: join(p3, "yessync.ts"), name: "yessync", enabled: true, permissions: ["sync"] },
  ]));
  const engine = { db: openDb(":memory:"), emit: () => {}, vault: new SecretVault() };
  const host = PluginHost.fromConfig({ stateDir: s3, engine, node: { id: "n3", role: "primary" } });
  await host.start();
  const log = marks();
  ok(log.includes('denied:permission "sync" not declared') && !log.includes("granted"), '未声明 "sync" 调 api.sync.* 即抛 permission "sync" not declared');
  ok(log.includes("sync:ok:1"), "声明 sync 权限后 exportDelta/importRecords 可用");
  await host.stop();
}

// ---- ④ 导出脱敏与幂等导入 ----
{
  const s4 = join(root, "s4");
  mkdirSync(s4, { recursive: true });
  const engine = new Engine(s4);
  const vault = engine.vault;
  const secretValue = "sk-live-supersecret-1234567890";
  const patternSecret = "ghp_abcdefghijklmnopqrstuvwx";
  vault.add(secretValue); // 已知凭据(vault 名单)
  const t1 = engine.submit({ text: `deploy with ${secretValue} and ${patternSecret}`, user: "u" });
  engine.submit({ text: "second", user: "u" });
  engine.recordLedger({ gw_request_id: "gw1", ts: new Date().toISOString(), user: "u", channel: "cli", purpose: "worker", ticket: t1.ticketId, assignment: "asg1", provider: "p", model_id: "m", model_class: "c", tokens_in: 1, tokens_out: 2, transport: "rpc", status: "ok", latency_ms: 5, http_status: 200, cost: 0.01 });
  engine.db.insert(schema.routerMessage).values({ session_id: "sess1", seq: 1, role: "user", content: `hi ${secretValue}`, ts: new Date().toISOString() }).run();
  const store = new SyncStore(engine.db, vault, "nodeA");
  const delta = store.exportDelta();
  const dumped = JSON.stringify(delta.records);
  ok(!dumped.includes(secretValue), "exportDelta 不含 vault 已知凭据");
  ok(!dumped.includes(patternSecret), "exportDelta 不含特征密钥(github-token 形态)");
  ok(delta.records.some((r) => r.entity_type === "ticket") && delta.records.some((r) => r.entity_type === "message") && delta.records.some((r) => r.entity_type === "event") && delta.records.some((r) => r.entity_type === "ledger"), "四面(工单/消息/事件/台账)都有增量");
  ok(delta.node === "nodeA" && delta.cursor.tickets > 0, "信封带 from 与游标高水位");
  // issue#53:chat 面(router_message)随增量回归,entity_id=<session_id>:<seq>,内容同经 seal 脱敏。
  const chat = delta.records.find((r) => r.entity_type === "chat");
  ok(!!chat && chat.entity_id === "sess1:1" && !JSON.stringify(chat).includes(secretValue), "exportDelta 含 chat 记录且内容脱敏");
  ok(delta.cursor.chats === 1, "游标含 chats 高水位");

  const rec = { origin_node: "nodeB", entity_type: "ticket", entity_id: "t_remote_1", seq: 7, payload: { note: "remote fact" } };
  const first = store.importRecords([rec]);
  const second = store.importRecords([rec]);
  ok(first.imported === 1 && first.duplicates === 0, "首导计入(imported=1)");
  ok(second.imported === 0 && second.duplicates === 1, "重放同一 (origin_node,entity_id,seq) 严格幂等(duplicates=1)");
  const rows = engine.db.select().from(schema.syncRecord).all();
  ok(rows.length === 1, "sync_record 只增一行,不重写不重复");
  ok(engine.db.select().from(schema.ticket).all().length === 2, "导入永不覆盖本地主状态机(本地票数不变)");
  // issue#53:入口兜底脱敏——旧节点/外部源塞入的未脱敏 payload 不落明文(虚构 sk-... 形态)。
  const leakValue = "sk-live-import-leak-abcdef123456";
  store.importRecords([{ origin_node: "nodeC", entity_type: "chat", entity_id: "c:1", seq: 1, payload: { content: `paste ${leakValue}` } }]);
  const storedC = engine.db.select().from(schema.syncRecord).all().find((r) => r.origin_node === "nodeC");
  ok(!!storedC && !storedC.payload.includes(leakValue), "importRecords 入口兜底脱敏:虚构 sk-... 落库已脱敏");
}

rmSync(root, { recursive: true, force: true });
if (fails) {
  console.error(`multi-node-primitives-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("multi-node-primitives-test: only_on 门/hop 防环/sync 权限闸/脱敏导出与幂等导入 ✓");
