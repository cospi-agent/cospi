// issue#121 插件升级机制验收(自含、确定性、用完即清;magpie bundle 语义):
//   ① 词表钉死:version=变更标识(比较键) / manifest_version=格式版本(装载闸)——字段严格分工断言;
//   ② 三态:同版本 no-op(零动作零重载零留痕)/ 低→升级(用户配置 permissions+enabled 不被覆盖)/ 高→降级拒(--force+人批才过);
//   ③ 回滚真故障用例:坏包(sha256 不匹配=零残留)/ 装载失败=自动回滚旧版照常跑(旧文件完好可载);
//   ④ 热重载单例:成功升级恰好 1 次 reload;no-op 0 次(不双投递);
//   ⑤ outdated:造旧版→列出→upgrade→清零;doctor 过期行同步;
//   ⑥ 版本留痕:plugin.upgraded 域事件 from→to 可查。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { installPlugin, upgradePlugin, upgradeAction, outdatedPlugins, setMarketUrl, listPlugins } from "../packages/plugin/src/manager.ts";

// ---- 升级动作词表(①) ----
assert.equal(upgradeAction("1.2.3", "1.2.3"), "no-op", "同版本=变更标识等值 no-op");
assert.equal(upgradeAction("abc123", "abc123"), "no-op", "hash 形变更标识等值=no-op");
assert.equal(upgradeAction("1.2.3", "1.10.0"), "upgrade", "semver 有序:低→升级");
assert.equal(upgradeAction("2.0.0", "1.9.9"), "downgrade", "semver 有序:高→降级");
assert.equal(upgradeAction("abc123", "def456"), "upgrade", "不可排序变更标识:不等即变更升级");
assert.equal(upgradeAction(undefined, "1.0.0"), "upgrade", "无版本→有版本=升级");

// ---- 桩市场(本地 HTTP,可换版本/内容/sha) ----
const market = { version: "1.0.0", content: "export const name = 'demo'; export const mark = 'A';\n", sha: true };
const pluginFile = () => market.content;
const index = () => JSON.stringify({
  plugins: [{
    name: "demo",
    version: market.version,
    description: "演示插件",
    permissions: ["market.perm"],
    manifest_version: 2,
    file: "/demo.ts",
    ...(market.sha ? { sha256: createHash("sha256").update(pluginFile()).digest("hex") } : {}),
  }],
});
const upstream = createServer((req, res) => {
  if (req.url === "/marketplace.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(index());
    return;
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end(pluginFile());
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const marketUrlStr = `http://127.0.0.1:${upstream.address().port}/marketplace.json`;

const state = mkdtempSync(join(tmpdir(), "cospi-plugin-up-"));
const engine = new Engine(state); // 建库(doctor 需要)+ 域事件落点
setMarketUrl(state, marketUrlStr);
const cli = resolve("packages/cli/src/main.ts");
const run = (args) =>
  new Promise((res) => {
    const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, COSPI_HOME: state }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    const t = setTimeout(() => p.kill("SIGKILL"), 60_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      res({ status: code, out });
    });
  });
const entryOf = () => listPlugins(state).find((e) => e.name === "demo");
const fileText = () => readFileSync(join(state, "plugins", "demo.ts"), "utf8");
const reloads = { n: 0 };
const hook = () => {
  reloads.n++;
  return true;
};
const eventRows = () =>
  engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='plugin.upgraded' ORDER BY id").all();

// ---- 安装 v1.0.0(① 词表钉死:version 与 manifest_version 分列) ----
await installPlugin({ stateDir: state, spec: "demo", from: marketUrlStr });
{
  const e = entryOf();
  assert.equal(e?.source?.version, "1.0.0", "version=变更标识落 source.version");
  assert.equal(e?.manifest_version, 2, "manifest_version=格式版本独立字段(不许混)");
}
// 用户配置面(授予+启停)——升级不得覆盖
writeFileSync(join(state, "plugins.json"), JSON.stringify(
  listPlugins(state).map((e) => (e.name === "demo" ? { ...e, permissions: ["custom.perm"], enabled: false } : e)), null, 2));

// ---- ② 三态:同版本 no-op ----
{
  const before = fileText();
  const r = await upgradePlugin({ stateDir: state, name: "demo", from: marketUrlStr, reload: hook, onUpgraded: () => { throw new Error("no-op 不留痕"); } });
  assert.equal(r.action, "no-op", "同版本 no-op");
  assert.equal(fileText(), before, "no-op 零覆盖(文件未动)");
  assert.equal(reloads.n, 0, "no-op 零重载(不双投递)");
}

// ---- ② 低→升级(用户配置保留)+ ⑥ 留痕 + ④ 单例 ----
market.version = "1.1.0";
market.content = "export const name = 'demo'; export const mark = 'B';\n";
{
  const r = await upgradePlugin({
    stateDir: state, name: "demo", from: marketUrlStr, reload: hook,
    onUpgraded: (i) => engine.emit("plugin.upgraded", `plugin:${i.name}`, { from: i.from, to: i.to }),
  });
  assert.equal(r.action, "upgraded", "低→升级");
  assert.equal(r.from, "1.0.0");
  assert.equal(r.to, "1.1.0");
  assert.match(fileText(), /mark = 'B'/, "新版本落位");
  const e = entryOf();
  assert.deepEqual(e?.permissions, ["custom.perm"], "用户授予不被覆盖(managed.json 纪律)");
  assert.equal(e?.enabled, false, "用户启停不被覆盖");
  assert.equal(reloads.n, 1, "热重载单例:恰好 1 次(不双投递)");
  const ev = eventRows();
  assert.equal(ev.length, 1, "plugin.upgraded 留痕");
  assert.deepEqual(JSON.parse(ev[0].data), { from: "1.0.0", to: "1.1.0" }, "from→to 可查");
}

// ---- ② 高→降级拒(--force+人批才过) ----
market.version = "0.9.0";
market.content = "export const name = 'demo'; export const mark = 'OLD';\n";
{
  await assert.rejects(() => upgradePlugin({ stateDir: state, name: "demo", from: marketUrlStr, reload: hook }), /降级拒/, "高→降级拒(fail-closed)");
  assert.match(fileText(), /mark = 'B'/, "拒后文件未动");
  const r = await upgradePlugin({ stateDir: state, name: "demo", from: marketUrlStr, allowDowngrade: true, reload: hook });
  assert.equal(r.action, "downgraded", "--force+人批后降级放行");
  assert.match(fileText(), /mark = 'OLD'/, "降级落位");
}

// ---- ③ 回滚真故障用例:装载失败=自动回滚旧版照常跑 ----
market.version = "2.0.0";
market.content = "this is not valid typescript(((\n";
{
  const before = fileText();
  await assert.rejects(
    () => upgradePlugin({ stateDir: state, name: "demo", from: marketUrlStr, reload: () => false }),
    /已自动回滚旧版/,
    "装载失败→自动回滚",
  );
  assert.equal(fileText(), before, "旧版文件完好");
  assert.equal(entryOf()?.source?.version, "0.9.0", "登记面回滚");
  // 旧版照常跑:恢复后的文件可装载(动态 import 即载入断言)
  const mod = await import(join(state, "plugins", "demo.ts"));
  assert.equal(mod.mark, "OLD", "旧版照常跑(可载入且功能在)");
}
// ③ 坏包:sha256 不匹配=拒装零残留
market.version = "2.1.0";
market.content = "export const mark = 'EVIL';\n";
const savedSha = index();
{
  const before = fileText();
  // 桩市场出错误 sha(把索引里的 sha256 换成假值)
  const badIndex = JSON.stringify({ plugins: [{ ...JSON.parse(savedSha).plugins[0], sha256: "0".repeat(64) }] });
  const badUpstream = createServer((req, res) => {
    if (req.url === "/marketplace.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(badIndex);
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(pluginFile());
  });
  await new Promise((r) => badUpstream.listen(0, "127.0.0.1", r));
  const badUrl = `http://127.0.0.1:${badUpstream.address().port}/marketplace.json`;
  await assert.rejects(() => upgradePlugin({ stateDir: state, name: "demo", from: badUrl, reload: hook }), /sha256 不匹配/, "坏包拒装");
  assert.equal(fileText(), before, "拒装零残留(文件未动)");
  badUpstream.close();
}

// ---- ⑤ outdated:造旧版→列出→upgrade→清零;doctor 过期行同步 ----
{
  market.version = "3.0.0";
  market.content = "export const name = 'demo'; export const mark = 'C';\n";
  const { rows } = await outdatedPlugins({ stateDir: state, from: marketUrlStr });
  assert.equal(rows.length, 1, "旧版列入可升级清单");
  assert.deepEqual({ name: rows[0].name, current: rows[0].current, latest: rows[0].latest, action: rows[0].action },
    { name: "demo", current: "0.9.0", latest: "3.0.0", action: "upgrade" }, "清单列 名/当前/最新/动作");
  assert.equal(rows[0].summary, "演示插件", "变更摘要取市场描述");
  const d1 = await run(["doctor"]);
  assert.ok(d1.out.includes("过期插件") && d1.out.includes("1 个(demo"), `doctor 过期行同步(升级前):${d1.out.split("\n").find((l) => l.includes("过期插件"))}`);
  await upgradePlugin({ stateDir: state, name: "demo", from: marketUrlStr, reload: hook });
  const { rows: clear } = await outdatedPlugins({ stateDir: state, from: marketUrlStr });
  assert.equal(clear.length, 0, "upgrade 后 outdated 清零");
  const d2 = await run(["doctor"]);
  assert.ok(d2.out.includes("过期插件") && d2.out.includes("✓ 无"), "doctor 过期行清零");
  const o = await run(["plugin", "outdated"]);
  assert.ok(o.out.includes("全部最新"), "CLI plugin outdated 全绿口径");
}

rmSync(state, { recursive: true, force: true });
upstream.close();
engine.db.$client.close();
console.log("plugin-upgrade: all ok");
