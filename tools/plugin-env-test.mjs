// issue#101 插件 env 声明与 scope 管理验收(纯进程内,零网络):
//  ① manifest env 节解析(本地 .ts 声明随 inspect/安装登记);desc 必填,不合规=装载闸显式跳过;
//  ② scope 隔离实测:private 键按 <插件名>:<KEY> 收口,A 读不到 B 的键(fail-closed);
//     shared 显式声明才可读,未声明=拒;老插件无 env 节=无要求照常装载;
//  ③ required 缺失(含过期)→ 跳过+告警(错误含变量名与 desc,跳过≠失败);
//  ④ secret 打码:面板响应/清单零明文(全打码,残影也不给);vault.redact 同口径拔明文;
//  ⑤ 面板可看可设(/panel/env):设值/更新/删除、--expires TTL;设置入域事件 env.set(操作者+键名,不含值);
//  ⑥ 过期三态:未到期正常读 / 到期前 env.expiring 事件(去重) / 已过期读取视同缺失+跳过+告警;
//     过期与 scope 键不注入 process.env;旧全局形照读(scope=legacy+迁移提示在聚合面可见)。
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, envDeclIssues, parseEnvExpiry, envExpired, envKeyFor, parseEnvKeyName, setPrincipal } from "../packages/core/src/index.ts";
import { PluginHost, inspectPlugin, envGateReason } from "../packages/plugin/src/index.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "plugin-env-"));
const MARK = join(dir, "marks.log");
const engine = new Engine(dir);
const events = [];
engine.onEvent((e) => events.push(e));

// ---- 夹具插件:alpha(三 scope + secret)/ beta(自己的 required)/ old(无 env 节)/ bad(声明缺 desc) ----
const head = 'import { appendFileSync } from "node:fs";\nconst mark = (s) => appendFileSync(' + JSON.stringify(MARK) + ', s + "\\n");\n';
const fixture = (body) => head + 'export default function setup(api) {\n' + body + "}\n";

writeFileSync(join(dir, "alpha.ts"), fixture([
  '  try { mark("alpha:API_KEY=" + api.env.require("API_KEY")); } catch (e) { mark("alpha:API_KEY:err:" + e.message); }',
  '  try { mark("alpha:OPT=" + String(api.env.get("OPT"))); } catch (e) { mark("alpha:OPT:err:" + e.message); }',
  '  try { mark("alpha:shared=" + api.env.get("HTTP_PROXY")); } catch (e) { mark("alpha:shared:err:" + e.message); }',
  '  try { mark("alpha:cross=" + api.env.get("beta:KEY")); } catch (e) { mark("alpha:cross:err:" + e.message); }',
  '  try { mark("alpha:undeclared=" + api.env.get("SECRET_GLOBAL")); } catch (e) { mark("alpha:undeclared:err:" + e.message); }',
  '  try { mark("alpha:require-unset=" + api.env.require("SPARE")); } catch (e) { mark("alpha:require-unset:err:" + e.message); }',
  '  try { mark("alpha:require-undeclared=" + api.env.require("NOPE")); } catch (e) { mark("alpha:require-undeclared:err:" + e.message); }',
].join("\n") + "\n"));
writeFileSync(join(dir, "beta.ts"), fixture([
  '  try { mark("beta:KEY=" + api.env.require("KEY")); } catch (e) { mark("beta:KEY:err:" + e.message); }',
  '  try { mark("beta:cross=" + api.env.get("alpha:API_KEY")); } catch (e) { mark("beta:cross:err:" + e.message); }',
  '  try { mark("beta:shared-undeclared=" + api.env.get("HTTP_PROXY")); } catch (e) { mark("beta:shared-undeclared:err:" + e.message); }',
  '  try { mark("beta:foreign-name=" + api.env.get("OPT")); } catch (e) { mark("beta:foreign-name:err:" + e.message); }',
].join("\n") + "\n"));
writeFileSync(join(dir, "old.ts"), fixture('  mark("load:old");\n'));
writeFileSync(join(dir, "bad.ts"), fixture('  mark("load:bad");\n'));
// 本地 .ts 声明形(install/inspect 解析面):env 块随安装登记
writeFileSync(join(dir, "decl.ts"), `export const manifest = {
  env: [
    { name: "SLS_AK", scope: "private", required: true, secret: true, desc: "SLS 密钥" },
    { name: "HTTP_PROXY", scope: "shared", desc: "通用代理" },
  ],
};
export default function setup() {}
`);

const declsAlpha = [
  { name: "API_KEY", scope: "private", required: true, secret: true, desc: "Alpha 密钥" },
  { name: "HTTP_PROXY", scope: "shared", required: false, desc: "通用代理" },
  { name: "OPT", required: false, desc: "可选变量" },
  { name: "SPARE", required: false, desc: "备用变量" },
];
const declsBeta = [{ name: "KEY", required: true, desc: "Beta 自己的键" }];

function registry(entries) {
  writeFileSync(join(dir, "plugins.json"), JSON.stringify(entries));
}
const entriesBase = () => [
  { module: join(dir, "alpha.ts"), name: "alpha", enabled: true, permissions: [], env: declsAlpha },
  { module: join(dir, "beta.ts"), name: "beta", enabled: true, permissions: [], env: declsBeta },
  { module: join(dir, "old.ts"), name: "old", enabled: true, permissions: [] },
];
const marks = () => {
  try {
    return readFileSync(MARK, "utf8");
  } catch {
    return "";
  }
};
const resetMarks = () => writeFileSync(MARK, "");

// ---- 纯函数面:键形/声明合规/过期解析 ----
{
  assert.equal(envKeyFor("sls-shipper", "SLS_AK"), "sls-shipper:SLS_AK", "private 键收口 <插件名>:<KEY>");
  assert.deepEqual(parseEnvKeyName("sls-shipper:SLS_AK"), { plugin: "sls-shipper", name: "SLS_AK" }, "scope 形解析");
  assert.deepEqual(parseEnvKeyName("@acme/x:KEY"), { plugin: "@acme/x", name: "KEY" }, "带 scope 的插件名解析");
  assert.deepEqual(parseEnvKeyName("LEGACY_KEY"), { plugin: null, name: "LEGACY_KEY" }, "旧全局形解析");
  assert.equal(parseEnvKeyName("bad key!"), null, "非法键形拒收");
  assert.deepEqual(envDeclIssues(declsAlpha), [], "desc 齐全=合规");
  const issues = envDeclIssues([{ name: "X", desc: "" }]);
  assert.ok(issues.some((i) => i.includes("缺 desc")), "desc 缺失=声明即文档不合规");
  assert.ok(envDeclIssues([{ name: "1BAD", desc: "d" }]).length > 0, "非法变量名不合规");
  const iso = parseEnvExpiry("2h");
  assert.ok(Math.abs(Date.parse(iso) - (Date.now() + 2 * 3600_000)) < 5000, "TTL 2h 解析");
  assert.ok(envExpired(parseEnvExpiry("2020-01-01T00:00:00Z")), "过去时刻=已过期");
  assert.throws(() => parseEnvExpiry("tomorrow"), /TTL/, "无法解析=可行动报错");
  console.log("ok  键形/声明合规/过期解析");
}

// ---- ① required 缺失 → 跳过+告警(含变量名与 desc);老插件无 env 节照常装载 ----
{
  registry(entriesBase());
  resetMarks();
  const host = PluginHost.fromConfig({ stateDir: dir, engine });
  assert.ok(host, "host created");
  await host.start();
  const skipped = host.skippedPlugins();
  const a = skipped.find((s) => s.name === "alpha");
  const b = skipped.find((s) => s.name === "beta");
  assert.ok(a && a.reason.includes("alpha:API_KEY") && a.reason.includes("Alpha 密钥"), `alpha 跳过原因含变量名与 desc: ${a?.reason}`);
  assert.ok(a.reason.includes("cospi env set alpha:API_KEY"), `原因可行动(写明 set 用法): ${a.reason}`);
  assert.ok(b && b.reason.includes("beta:KEY") && b.reason.includes("Beta 自己的键"), `beta 跳过原因: ${b?.reason}`);
  assert.ok(marks().includes("load:old"), "老插件无 env 节=无要求,照常装载");
  assert.ok(!marks().includes("alpha:"), "alpha 未跑 setup(跳过≠失败)");
  host.stop();
  console.log("ok  required 缺失=跳过+告警(含变量名+desc+set 指引)");
}

// ---- ② scope 隔离 + secret 声明:设值后装载 ----
{
  const rSecret = engine.envSet("alpha:API_KEY", "sk-alpha-secret-123456", { operator: "tester", secret: true });
  assert.ok(!rSecret.hint.includes("3456") && rSecret.hint.includes("secret"), `secret 设置回执全打码: ${rSecret.hint}`);
  const rPlain = engine.envSet("beta:KEY", "beta-value-9876", { operator: "tester" });
  assert.ok(rPlain.hint.includes("9876"), "非 secret 残影语义不变(尾4)");
  engine.envSet("HTTP_PROXY", "http://proxy.local:8080", { operator: "tester" });
  engine.envSet("SECRET_GLOBAL", "sk-global-plain-abcdef", { operator: "tester" });
  engine.envSet("alpha:OPT", "opt-value-42", { operator: "tester", expires: parseEnvExpiry("30d") });

  resetMarks();
  const host = PluginHost.fromConfig({ stateDir: dir, engine });
  await host.start();
  assert.equal(host.skippedPlugins().length, 0, "供给齐全=零跳过");
  const log = marks();
  assert.ok(log.includes("alpha:API_KEY=sk-alpha-secret-123456"), "自己 private scope 可读(require)");
  assert.ok(log.includes("alpha:shared=http://proxy.local:8080"), "shared 声明后可读");
  assert.ok(log.includes("alpha:cross:err:") && log.match(/alpha:cross:err:.*(读拒|fail-closed)/), "A 读 B:KEY → 拒(fail-closed)");
  assert.ok(log.includes("alpha:undeclared:err:") && log.match(/alpha:undeclared:err:.*未在 manifest/), "未声明的全局键=拒");
  assert.ok(log.includes("alpha:require-unset:err:") && log.match(/alpha:require-unset:err:.*(缺失|已过期)/), "require 已声明未设=可行动报错(含 desc)");
  assert.ok(log.includes("alpha:require-undeclared:err:") && log.match(/alpha:require-undeclared:err:.*未在 manifest/), "require 未声明=fail-closed");
  assert.ok(log.includes("beta:KEY=beta-value-9876"), "beta 读自己 scope");
  assert.ok(log.includes("beta:cross:err:"), "beta 读 alpha:API_KEY → 拒(跨插件读不到)");
  assert.ok(log.includes("beta:shared-undeclared:err:"), "shared 未声明 → 拒");
  assert.ok(log.includes("beta:foreign-name:err:"), "他插件私有名(裸名也落在自己 namespace)=不泄值");
  host.stop();
  console.log("ok  scope 隔离实测(private 收口/shared 声明才给/跨插件 fail-closed)");
}

// ---- ③ env.set 域事件(操作者+键名,不含值) ----
{
  const sets = events.filter((e) => e.type === "env.set");
  assert.ok(sets.length >= 5, `env.set 事件已发(${sets.length})`);
  const one = sets.find((e) => e.subject === "env:alpha:API_KEY");
  assert.ok(one, "env.set subject=env:<键名>");
  assert.equal(one.data.operator, "tester", "事件含操作者");
  assert.equal(one.data.key, "alpha:API_KEY", "事件含键名");
  assert.ok(!JSON.stringify(one.data).includes("sk-alpha-secret-123456"), "事件零值(不含明文)");
  console.log("ok  env.set 事件有键名无值");
}

// ---- ④ 面板可看可设(/panel/env):清单/打码/分组/设置/删除/过期校验 ----
{
  const router = mountPanel(engine);
  const server = createServer((req, res) => {
    setPrincipal(req, { user: "tester", scope: "admin", legacy: false });
    router(req, res, new URL(req.url, "http://panel.local"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 看:清单/残影/作用域/必填/过期状态;secret 全打码(抓面板响应断言零明文)
    const got = await (await fetch(base + "/panel/env")).text();
    assert.ok(!got.includes("sk-alpha-secret-123456"), "面板响应零明文(secret 值)");
    assert.ok(!got.includes("123456"), "面板响应连 secret 尾段都不给(全打码)");
    const view = JSON.parse(got);
    const sec = view.entries.find((e) => e.key === "alpha:API_KEY");
    assert.equal(sec.hint, "••••(secret)", "secret 残影=全打码(尾4/长度不给)");
    assert.equal(sec.secret, true, "secret 标记可见");
    assert.equal(sec.required, true, "必填标记可见");
    assert.equal(sec.desc, "Alpha 密钥", "声明即文档(desc 可见)");
    assert.equal(sec.expires_ts, null, "无过期=expires_ts null");
    const withExpiry = view.entries.find((e) => e.key === "alpha:OPT");
    assert.ok(withExpiry.expires_ts && withExpiry.remaining_ms > 0, "过期状态/剩余可见");
    const legacy = view.entries.find((e) => e.key === "SECRET_GLOBAL");
    assert.equal(legacy.scope, "legacy", "旧全局形照读(scope=legacy)");
    const shared = view.entries.find((e) => e.key === "HTTP_PROXY");
    assert.equal(shared.scope, "shared", "shared 归组可见");
    assert.ok(view.entries.some((e) => e.key === "alpha:API_KEY" && e.plugin === "alpha"), "private 归组可见");
    // 声明缺项在清单里(set=false)
    const unset = view.entries.find((e) => e.key === "beta:KEY");
    assert.ok(unset && unset.set && !unset.expired, "beta:KEY 已设");

    // 设:更新/轮换 + --expires TTL
    const set1 = await (await fetch(base + "/panel/env", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "alpha:OPT", value: "rotated-77778888", expires: "2h" }),
    })).text();
    assert.ok(!set1.includes("77778888"), "设置响应 secret 口径不回明文(残影尾4之外零明文)");
    assert.ok(JSON.parse(set1).ok, "面板设值成功");
    assert.ok(JSON.parse(set1).hint.includes("8888"), "非 secret 回执=残影语义不变");

    // 过期校验:已过期的 --expires 拒收(可行动报错)
    const bad = await fetch(base + "/panel/env", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "alpha:OPT", value: "x", expires: "2020-01-01" }),
    });
    assert.equal(bad.status, 400, "已过期 --expires 拒收");
    assert.match((await bad.text()), /过期/, "报错可行动");

    // 键形校验
    const badKey = await fetch(base + "/panel/env", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "bad key!", value: "x" }),
    });
    assert.equal(badKey.status, 400, "非法键形拒收");

    // 设置动作入域事件(操作者来自票面,不含值)
    const setEvents = events.filter((e) => e.type === "env.set" && e.subject === "env:alpha:OPT");
    assert.ok(setEvents.length >= 2, "更新也入事件");
    assert.equal(setEvents.at(-1).data.operator, "tester", "事件含操作者(面板票面)");
    assert.ok(!JSON.stringify(setEvents.at(-1).data).includes("rotated-77778888"), "事件不含值");

    // 删
    const del = await fetch(base + "/panel/env?key=" + encodeURIComponent("SECRET_GLOBAL"), { method: "DELETE" });
    assert.ok(del.ok, "面板删除 ok");
    const got2 = await (await fetch(base + "/panel/env")).text();
    assert.ok(!got2.includes("SECRET_GLOBAL"), "删除后清单消失");
  } finally {
    server.close();
  }
  console.log("ok  面板可看可设(打码/分组/必填/过期状态/设删/事件无值)");
}

// ---- ⑤ 过期三态:未到期正常读 / 到期前 env.expiring(去重) / 已过期视同缺失 ----
{
  // 未到期(2h TTL 刚设):正常读
  assert.equal(engine.envValue("alpha:OPT"), "rotated-77778888", "未到期=正常读");
  // 到期前 24h:env.expiring 域事件一次(可接渠道推送),重复巡检不重发
  assert.equal(engine.sweepEnvExpiry(), 1, "到期前发 env.expiring");
  const exp = events.find((e) => e.type === "env.expiring" && e.subject === "env:alpha:OPT");
  assert.ok(exp, "env.expiring 事件落库");
  assert.equal(exp.data.key, "alpha:OPT", "事件含键名");
  assert.ok(!JSON.stringify(exp.data).includes("77778888"), "事件不含值");
  assert.equal(engine.sweepEnvExpiry(), 0, "同一 (key, expires) 去重不重发");

  // 已过期:读取视同缺失 + required 缺失=跳过+告警
  engine.envSet("alpha:OPT", "opt-dead-00001111", { operator: "tester", expires: new Date(Date.now() - 60_000).toISOString() });
  engine.envSet("beta:KEY", "beta-dead-22223333", { operator: "tester", expires: new Date(Date.now() - 60_000).toISOString() });
  assert.equal(engine.envValue("alpha:OPT"), undefined, "已过期=读取视同缺失");
  assert.equal(engine.envRows().find((r) => r.key === "alpha:OPT").expired, true, "清单标注过期状态");

  resetMarks();
  const host = PluginHost.fromConfig({ stateDir: dir, engine });
  await host.start();
  const skipped = host.skippedPlugins();
  const b = skipped.find((s) => s.name === "beta");
  assert.ok(b && b.reason.includes("beta:KEY") && b.reason.includes("Beta 自己的键"), `过期 required=跳过+告警: ${b?.reason}`);
  assert.ok(!skipped.some((s) => s.name === "alpha"), "alpha 其余供给仍足=照常装载");
  assert.ok(marks().includes("alpha:OPT=undefined"), "过期键读取视同缺失(get=undefined)");
  host.stop();
  console.log("ok  过期三态(未到期/到期前事件去重/已过期视同缺失+跳过告警)");
}

// ---- ⑥ 过期键与 scope 键不注入 process.env;旧全局形照注入(env: 引用照读) ----
{
  engine.envSet("LEGACY_OK", "legacy-live-44445555", { operator: "tester" });
  engine.envSet("LEGACY_DEAD", "legacy-dead-66667777", { operator: "tester", expires: new Date(Date.now() - 60_000).toISOString() });
  delete process.env.LEGACY_OK;
  delete process.env.LEGACY_DEAD;
  const n = engine.envApply();
  assert.ok(n >= 2, `envApply 注入未过期全局键(${n})`);
  assert.equal(process.env.LEGACY_OK, "legacy-live-44445555", "旧全局形照注入(env: 引用照读)");
  assert.equal(process.env.LEGACY_DEAD, undefined, "过期键不注入(绝不带过期凭据干活)");
  assert.equal(process.env["alpha:API_KEY"], undefined, "scope 键不进公共环境(插件经 api.env 读自己 scope)");
  // 值照旧零明文出口:vault.redact 同口径拔明文(面板/日志/归档共用)
  assert.ok(!engine.vault.redact("leak sk-alpha-secret-123456 here").text.includes("sk-alpha-secret-123456"), "vault.redact 拔掉 env 明文");
  // envList 旧契约不变(只有 key/hint/updated_ts)
  for (const row of engine.envList()) assert.deepEqual(Object.keys(row).sort(), ["hint", "key", "updated_ts"], "envList 行形不变(旧消费者兼容)");
  console.log("ok  注入面(过期/scope 键不进 process.env)+ vault 脱敏 + envList 兼容");
}

// ---- ⑦ 声明面解析(本地 .ts env 块随 inspect 登记)+ 不合规声明=装载闸显式跳过 ----
{
  const m = await inspectPlugin({ spec: join(dir, "decl.ts") });
  assert.equal(m.env?.length, 2, `inspect 解析 env 声明: ${JSON.stringify(m.env)}`);
  assert.equal(m.env[0].name, "SLS_AK");
  assert.equal(m.env[0].secret, true);
  assert.equal(m.env[0].required, true);
  assert.equal(m.env[0].desc, "SLS 密钥");
  assert.equal(m.env[1].scope, "shared");

  const badReason = envGateReason({ module: "x", name: "bad", env: [{ name: "X", desc: "" }] }, () => true);
  assert.ok(badReason && badReason.includes("缺 desc"), `缺 desc 声明=拒因: ${badReason}`);
  assert.equal(envGateReason({ module: "x" }, () => false), null, "无 env 节=无要求(老插件天然兼容)");
  assert.equal(envGateReason({ module: "x", name: "p", env: [{ name: "K", desc: "d", required: true }] }, () => true), null, "required 已供给=放行");

  // 端到端:不合规声明进 plugins.json = 装载闸显式跳过(跳过≠失败),老插件照跑
  registry([...entriesBase(), { module: join(dir, "bad.ts"), name: "bad", enabled: true, permissions: [], env: [{ name: "X", desc: "" }] }]);
  resetMarks();
  const host = PluginHost.fromConfig({ stateDir: dir, engine });
  await host.start();
  const badSkip = host.skippedPlugins().find((s) => s.name === "bad");
  assert.ok(badSkip && badSkip.reason.includes("缺 desc"), `不合规声明=跳过+原因: ${badSkip?.reason}`);
  assert.ok(!marks().includes("load:bad"), "bad 未装载");
  assert.ok(marks().includes("load:old"), "其余照常装载(跳过≠失败)");
  host.stop();
  console.log("ok  本地声明解析 + 不合规声明闸(端到端)");
}

engine.db.$client.close();
console.log("plugin-env: all ok");
