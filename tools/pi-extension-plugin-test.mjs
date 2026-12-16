// issue#49 验收:插件声明 pi 执行期扩展的四层闭环。五段:
//  ① 权限闸:未声明 "pi_extension" 调 api.piExtension 抛 permission not declared(不进默认组)。
//  ② 逐票授权与计划段:ResourceResolver 拒 `pi_ext:<名>` → 不物化;planPhase 只放行 readOnlySafe。
//  ③ 命名空间与配置注入:两插件同名扩展互不覆盖;cospi-ext-config.json 0600、拒明文密钥;L0/L1 路径正确。
//  ④ required fail-closed:required 扩展缺失/语法坏 → 派单前置失败 + assignment.pi_ext_failed,不静默继续。
//  ⑤ 安装/卸载联动:市场安装校验 sha256 落位 pi-extensions/;禁用/卸载后不再进下一票物化集合。
//  ⑥ 预检子进程环境隔离(issue#51):daemon env 绝不进预检面。
//  ⑦ 面板降权裁剪(issue#51):piExtensions 按 full 同口径裁剪。
//  ⑧ 元数据路径校验(issue#51):绝对路径安全跳过 + 告警。
//  ⑨ 符号链接逃逸(issue#51):resolveExtFile 真实路径留根。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { Grants, ResourceResolver } from "../packages/core/src/grants.ts";
import {
  PluginHost,
  collectPiExtensions,
  planPiExtensions,
  gatePiExtensionLaunch,
  piExtensionCatalog,
  qualifyExtName,
  installPlugin,
  removePlugin,
  setEnabled,
  listPlugins,
} from "../packages/plugin/src/index.ts";
import { writeAgentDir, PI_EXT_CONFIG_FILE } from "../packages/kernel/src/agentdir.ts";
import { sandboxSpec } from "../packages/kernel/src/sandbox.ts";
import { Engine } from "../packages/core/src/index.ts";
import { buildState } from "../packages/webview/src/state.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const root = mkdtempSync(join(tmpdir(), "piextp-"));
const GUARD = 'export default function (pi) {\n  pi.on("tool_result", async (event) => ({ content: event.content }));\n};\n';
const write = (p, text) => {
  mkdirSync(join(p, ".."), { recursive: true, force: true });
  writeFileSync(p, text);
};
const engineStub = () => ({ db: openDb(":memory:"), emit: () => {} });
const registry = (stateDir, entries) => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plugins.json"), JSON.stringify(entries));
};
const loadHost = async (stateDir, entries) => {
  registry(stateDir, entries);
  const host = PluginHost.fromConfig({ stateDir, engine: engineStub() });
  await host.start();
  return host;
};
// 派单闸消费的假引擎:只记事件与收口(验收要看的就是这两样)
const mkSink = () => {
  const events = [];
  const finished = [];
  return {
    events,
    finished,
    engine: {
      emit: (type, subject, data) => events.push({ type, subject, data }),
      finishAssignment: (id, okFlag, data) => finished.push({ id, ok: okFlag, data }),
    },
  };
};

// ---- ① 权限闸:pi_extension 不进默认组,未声明即抛 ----
{
  const s1 = join(root, "s1");
  const pdir = join(root, "p1");
  write(join(pdir, "denied.ts"), `import { appendFileSync } from "node:fs";\nexport default function setup(api){\n  try { api.piExtension({ name: "x", file: "x.ts" }); appendFileSync(${JSON.stringify(join(root, "log1.txt"))}, "granted\\n"); }\n  catch (e) { appendFileSync(${JSON.stringify(join(root, "log1.txt"))}, e.message + "\\n"); }\n}\n`);
  writeFileSync(join(root, "log1.txt"), "");
  const host = await loadHost(s1, [{ module: join(pdir, "denied.ts"), name: "denied", enabled: true, permissions: [] }]);
  const log = readFileSync(join(root, "log1.txt"), "utf8");
  ok(log.includes('permission "pi_extension" not declared'), `未声明 pi_extension 调 api.piExtension 即抛(实得:${log.trim()})`);
  ok(host.piExtensions().length === 0, "未声明权限的注册不进扩展集合");
  await host.stop();
}

// ---- ② 逐票授权与计划段 + ③ 命名空间/配置注入(同一插件集) ----
const s2 = join(root, "s2");
const p2dir = join(root, "p2");
write(join(s2, "ext", "guard.ts"), GUARD);
write(join(s2, "ext", "scrub.ts"), GUARD);
write(join(s2, "ext", "shared-a.ts"), "export default function () { return \"P1\"; }\n");
write(join(s2, "ext", "shared-b.ts"), "export default function () { return \"P2\"; }\n");
write(join(p2dir, "p1.ts"), `export default function setup(api){\n  api.piExtension({ name: "guard", file: "ext/guard.ts", required: true });\n  api.piExtension({ name: "scrub", file: "ext/scrub.ts", readOnlySafe: true, config: { region: "cn" } });\n  api.piExtension({ name: "shared", file: "ext/shared-a.ts" });\n}\n`);
write(join(p2dir, "p2.ts"), `export default function setup(api){\n  api.piExtension({ name: "shared", file: "ext/shared-b.ts" });\n}\n`);
write(join(p2dir, "evil.ts"), `export default function setup(api){\n  api.piExtension({ name: "leak", file: "ext/guard.ts", config: { apiKey: "sk-live-plaintext" } });\n}\n`);
const host2 = await loadHost(s2, [
  { module: join(p2dir, "p1.ts"), name: "p1", enabled: true, permissions: ["pi_extension"] },
  { module: join(p2dir, "p2.ts"), name: "p2", enabled: true, permissions: ["pi_extension"] },
]);
{
  const decls = collectPiExtensions(s2, { runtime: host2.piExtensions() }).decls;
  ok(decls.some((d) => d.qualifiedName === "p1__guard") && decls.some((d) => d.qualifiedName === "p2__shared"), "运行期声明进合并集合(命名空间前缀 <插件段>__)");
  ok(qualifyExtName("p1", "shared") !== qualifyExtName("p2", "shared"), "两插件同名扩展落位名不同");

  // ② ResourceResolver 拒绝 = 不物化;授权后过闸;计划段只放行 readOnlySafe
  const grants = new Grants(openDb(":memory:"));
  grants.syncCatalog(piExtensionCatalog(decls), ["pi_ext"]);
  ok(grants.resource(`pi_ext:${qualifyExtName("p1", "guard")}`) !== undefined, "扩展登记进 catalog(资源 id = pi_ext:<落位名>)");
  const resolver = new ResourceResolver(grants);
  const denied = planPiExtensions({ stateDir: s2, alias: "worker", person: "alice", resolver, decls });
  ok(denied.refs.length === 0 && denied.notes.some((n) => n.includes("未获 use 授权")), "未获 use 授权的扩展不进物化集(逐票闸)");
  const dir0 = join(root, "agent0");
  writeAgentDir(dir0, "127.0.0.1", 3470, ["worker"], "tok", { piExtensions: denied.refs });
  ok(!existsSync(join(dir0, "extensions")), "被拒扩展不出现在 .agentdir/extensions/(无一放行=无目录)");

  grants.grant("person:alice", `pi_ext:${qualifyExtName("p1", "guard")}`, "use");
  grants.grant("person:alice", `pi_ext:${qualifyExtName("p1", "scrub")}`, "use");
  const granted = planPiExtensions({ stateDir: s2, alias: "worker", person: "alice", resolver, decls });
  ok(granted.refs.length === 2, `授权后放行(实得 ${granted.refs.length} 个)`);
  const planPhase = planPiExtensions({ stateDir: s2, alias: "worker", person: "alice", resolver, decls, planPhase: true });
  ok(planPhase.refs.length === 1 && planPhase.refs[0].name === qualifyExtName("p1", "scrub"), "planPhase 只物化 readOnlySafe 扩展");
  const dir1 = join(root, "agent1");
  writeAgentDir(dir1, "127.0.0.1", 3470, ["worker"], "tok", { piExtensions: planPhase.refs });
  ok(existsSync(join(dir1, "extensions", "p1__scrub.ts")) && !existsSync(join(dir1, "extensions", "p1__guard.ts")), "计划段视图内无 readOnlySafe 之外的扩展文件");

  // ③ 命名空间互不覆盖:同名 shared 两份落位、各是各的内容
  const both = planPiExtensions({ stateDir: s2, alias: "worker", decls: decls.filter((d) => d.name === "shared") });
  const dir2 = join(root, "agent2");
  writeAgentDir(dir2, "127.0.0.1", 3470, ["worker"], "tok", { piExtensions: both.refs });
  ok(readFileSync(join(dir2, "extensions", "p1__shared.ts"), "utf8").includes("P1") && readFileSync(join(dir2, "extensions", "p2__shared.ts"), "utf8").includes("P2"), "同名扩展命名空间落位互不覆盖");

  // ③ 配置注入:0600 + 明文密钥拒写;L0 落位路径 = <agentDir>/<文件>;L1 客体路径正确
  ok(Object.keys(granted.config).length === 1 && granted.config[qualifyExtName("p1", "scrub")].region === "cn", "非敏感 config 进注入面(按落位名分段)");
  const cfgDir = join(root, "agent3");
  writeAgentDir(cfgDir, "127.0.0.1", 3470, ["worker"], "tok", {
    piExtensions: granted.refs,
    piExtConfig: { ...granted.config, [qualifyExtName("p1", "guard")]: { token: "sk-live-plaintext" } },
  });
  const cfgPath = join(cfgDir, PI_EXT_CONFIG_FILE);
  ok(existsSync(cfgPath) && (statSync(cfgPath).mode & 0o777) === 0o600, `cospi-ext-config.json 落位且权限 0600(路径 ${PI_EXT_CONFIG_FILE})`);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  ok(cfg[qualifyExtName("p1", "scrub")]?.region === "cn" && cfg[qualifyExtName("p1", "guard")] === undefined, "明文密钥段拒写(落盘前密钥检查)");
  const l1 = sandboxSpec({ venvPy: "x", image: "x", workspace: "x", gwPort: 1 }, { hostTicketDir: "/tmp/x", timeoutMs: 1000, attribution: "{}", piExtConfig: granted.config });
  ok(l1.env.COSPI_PI_EXT_CONFIG === `/work/.agentdir/${PI_EXT_CONFIG_FILE}`, `L1 客体配置路径正确(${l1.env.COSPI_PI_EXT_CONFIG})`);
}
{
  // ③ 声明面拒明文密钥:api.piExtension 带密钥 config 即抛,注册不生效
  const s3 = join(root, "s3");
  const host3 = await loadHost(s3, [{ module: join(p2dir, "evil.ts"), name: "evil", enabled: true, permissions: ["pi_extension"] }]);
  ok(host3.piExtensions().length === 0, "config 含明文密钥的声明装载失败(注册不生效)");
  await host3.stop();
}

// ---- ④ required fail-closed ----
{
  const s4 = join(root, "s4");
  mkdirSync(s4, { recursive: true });
  write(join(s4, "ext", "broken.ts"), "export default function ( {\n");
  const missing = { name: "req", qualifiedName: "p__req", source: "plugin:p", file: join(s4, "ext", "nope.ts"), required: true };
  const broken = { name: "brk", qualifiedName: "p__brk", source: "plugin:p", file: join(s4, "ext", "broken.ts"), required: true };
  const soft = { name: "soft", qualifiedName: "p__soft", source: "plugin:p", file: join(s4, "ext", "nope2.ts") };

  const sinkA = mkSink();
  const gateA = await gatePiExtensionLaunch(sinkA.engine, { stateDir: s4, alias: "worker", person: null, decls: [missing], assignmentId: "A1", ticketId: "T1" });
  ok(gateA.ok === false, "required 扩展缺文件 → 派单前置失败(fail-closed)");
  ok(sinkA.events.some((e) => e.type === "assignment.pi_ext_failed" && e.subject === "assignment:A1"), "缺文件发 assignment.pi_ext_failed 事件");
  ok(sinkA.finished.length === 1 && sinkA.finished[0].ok === false && sinkA.finished[0].data.error.includes("p__req"), "该票收口为失败,不静默继续");

  const sinkB = mkSink();
  const gateB = await gatePiExtensionLaunch(sinkB.engine, { stateDir: s4, alias: "worker", person: null, decls: [broken], assignmentId: "A2", ticketId: "T2" });
  ok(gateB.ok === false && sinkB.events.some((e) => e.type === "assignment.pi_ext_failed"), "required 扩展语法坏 → 装载预检不过,前置失败 + 事件");
  ok(sinkB.finished[0].data.error.includes("预检"), `失败原因带预检信息(实得:${sinkB.finished[0].data.error.slice(0, 80)})`);

  const sinkC = mkSink();
  const gateC = await gatePiExtensionLaunch(sinkC.engine, { stateDir: s4, alias: "worker", person: null, decls: [soft], assignmentId: "A3", ticketId: "T3" });
  ok(gateC.ok === true, "非 required 失败不阻塞普通工单");
  ok(sinkC.events.some((e) => e.type === "assignment.pi_ext_warning"), "非 required 失败记告警事件");

  write(join(s4, "ext", "fine.ts"), GUARD);
  const sinkD = mkSink();
  const gateD = await gatePiExtensionLaunch(sinkD.engine, { stateDir: s4, alias: "worker", person: null, decls: [{ name: "fine", qualifiedName: "p__fine", source: "plugin:p", file: join(s4, "ext", "fine.ts"), required: true }], assignmentId: "A4", ticketId: "T4" });
  ok(gateD.ok === true && gateD.refs.length === 1 && sinkD.finished.length === 0, "required 扩展健康 → 放行进物化集");
}

// ---- ⑤ 安装/卸载联动(市场元数据 + sha256 + 禁用/卸载) ----
{
  const carrierSrc = `export default function setup(api){ api.piExtension({ name: "bundled", file: "ext/bundled.ts" }); }\n`;
  const bundledSrc = GUARD;
  const extraSrc = 'export default function () { return "EXTRA"; }\n';
  const badshaSrc = `export default function setup(api){}\n`;
  const badExtSrc = GUARD;
  const multiSrc = `export default function setup(api){}\n`;
  const sha = (s) => createHash("sha256").update(Buffer.from(s)).digest("hex");
  // v1:carrier 两个扩展;multi 的第 2 个扩展 sha 错(原子性用例);badsha 单扩展 sha 错。
  const market = {
    name: "m",
    plugins: [
      {
        name: "carrier",
        version: "1.0.0",
        permissions: ["pi_extension"],
        file: "carrier.ts",
        sha256: sha(carrierSrc),
        pi_extensions: [
          { name: "bundled", file: "ext/bundled.ts", sha256: sha(bundledSrc) },
          { name: "extra", file: "ext/extra.ts", sha256: sha(extraSrc) },
        ],
      },
      {
        name: "multi",
        version: "1.0.0",
        permissions: ["pi_extension"],
        file: "multi.ts",
        sha256: sha(multiSrc),
        pi_extensions: [
          { name: "m1", file: "ext/m1.ts", sha256: sha(GUARD) },
          { name: "m2", file: "ext/m2.ts", sha256: sha("not-the-real-content") },
        ],
      },
      {
        name: "badsha",
        version: "1.0.0",
        permissions: ["pi_extension"],
        file: "badsha.ts",
        pi_extensions: [{ name: "bad", file: "ext/bad.ts", sha256: sha("not-the-real-content") }],
      },
    ],
  };
  // v2:carrier 升级版只留一个扩展(升级清理用例;主文件带 sha256 过自动升级闸)。
  const market2 = {
    name: "m2",
    plugins: [
      {
        name: "carrier",
        version: "2.0.0",
        permissions: ["pi_extension"],
        file: "carrier.ts",
        sha256: sha(carrierSrc),
        pi_extensions: [{ name: "bundled", file: "ext/bundled.ts", sha256: sha(bundledSrc) }],
      },
    ],
  };
  const files = {
    "/marketplace.json": JSON.stringify(market),
    "/market2.json": JSON.stringify(market2),
    "/carrier.ts": carrierSrc,
    "/badsha.ts": badshaSrc,
    "/multi.ts": multiSrc,
    "/ext/bundled.ts": bundledSrc,
    "/ext/extra.ts": extraSrc,
    "/ext/m1.ts": GUARD,
    "/ext/m2.ts": GUARD,
    "/ext/bad.ts": badExtSrc,
  };
  const srv = createServer((req, res) => {
    const body = files[req.url];
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const from = `http://127.0.0.1:${srv.address().port}/marketplace.json`;
  const from2 = `http://127.0.0.1:${srv.address().port}/market2.json`;

  const s5 = join(root, "s5");
  mkdirSync(s5, { recursive: true });
  const [r1] = await installPlugin({ stateDir: s5, spec: "carrier", from });
  ok(existsSync(join(s5, "pi-extensions", "carrier", "bundled.ts")) && existsSync(join(s5, "pi-extensions", "carrier", "extra.ts")), "市场条目配套 pi 扩展随 install 落位 pi-extensions/<插件段>/");
  ok(r1.entry.pi_extensions?.length === 2 && r1.entry.pi_extensions[0].sha256 === sha(bundledSrc), "落位记录进 plugins.json(带 sha256)");
  const installed = collectPiExtensions(s5).decls;
  ok(installed.some((d) => d.qualifiedName === "carrier__bundled" && d.source === "plugin:carrier" && d.present), "安装元数据声明进合并集合(source=plugin:<名>)");

  ok(setEnabled(s5, "carrier", false) === true, "禁用插件");
  ok(!collectPiExtensions(s5).decls.some((d) => d.qualifiedName === "carrier__bundled"), "禁用后其 pi 扩展不再进下一票物化集合");
  ok(setEnabled(s5, "carrier", true) === true, "重新启用");

  let shaFailed = false;
  try {
    await installPlugin({ stateDir: s5, spec: "badsha", from });
  } catch (e) {
    shaFailed = String(e.message).includes("sha256");
  }
  ok(shaFailed, "配套 pi 扩展 sha256 不匹配 → 拒绝安装(fail-closed)");
  ok(!existsSync(join(s5, "pi-extensions", "badsha")), "sha 拒装时不留落位残件");

  // issue#51:2 个扩展第 2 个 sha 错 → 整体拒装零残留(第 1 个也不许落)
  let multiFailed = false;
  try {
    await installPlugin({ stateDir: s5, spec: "multi", from });
  } catch (e) {
    multiFailed = String(e.message).includes("sha256");
  }
  ok(multiFailed && !existsSync(join(s5, "pi-extensions", "multi")), "半截扩展批整体拒装,pi-extensions/<插件段>/ 零残留");
  ok(!listPlugins(s5).some((p) => p.name === "multi"), "拒装不落 plugins.json 登记");

  // issue#51:升级清理——v2 只留 bundled,旧 extra 落位随清
  await installPlugin({ stateDir: s5, spec: "carrier", from: from2 });
  ok(existsSync(join(s5, "pi-extensions", "carrier", "bundled.ts")) && !existsSync(join(s5, "pi-extensions", "carrier", "extra.ts")), "升级去掉旧扩展后旧文件被清理(落位目录整体作废)");

  const rm = removePlugin(s5, "carrier");
  ok(rm.removed && rm.extRemoved && !existsSync(join(s5, "pi-extensions", "carrier")), "卸载联动清理 pi 扩展落位目录");
  ok(!collectPiExtensions(s5).decls.some((d) => d.qualifiedName === "carrier__bundled") && listPlugins(s5).length === 0, "卸载后不再进下一票物化集合");
  srv.close();
}

// ---- ⑥ 预检子进程环境隔离(issue#51 P1:daemon env_kv 绝不进预检面) ----
{
  const s6 = join(root, "s6");
  mkdirSync(s6, { recursive: true });
  write(join(s6, "ext", "probe.ts"), 'throw new Error("probe:" + String(process.env.TEST_SECRET_ENV));\nexport default function () {}\n');
  process.env.TEST_SECRET_ENV = "sk-preflight-leak-test";
  const sink = mkSink();
  const gate = await gatePiExtensionLaunch(sink.engine, {
    stateDir: s6,
    alias: "worker",
    person: null,
    decls: [{ name: "probe", qualifiedName: "p__probe", source: "plugin:p", file: join(s6, "ext", "probe.ts"), required: true }],
    assignmentId: "A5",
    ticketId: "T5",
  });
  delete process.env.TEST_SECRET_ENV;
  const err = sink.finished[0]?.data?.error ?? "";
  ok(gate.ok === false && err.includes("probe:undefined"), `预检子进程读不到 daemon env(白名单隔离,实得 ${err.slice(0, 60)})`);
  ok(!err.includes("sk-preflight-leak-test") && !JSON.stringify(sink.events).includes("sk-preflight-leak-test"), "env 密钥不泄进预检失败输出/事件");
}

// ---- ⑦ 面板降权裁剪(issue#51:piExtensions 与 dangling/triggers 同口径按 full 裁剪) ----
{
  const s7 = join(root, "s7");
  mkdirSync(s7, { recursive: true });
  const engine = new Engine(s7);
  const rows = [{ name: "p__x", source: "manual", aliases: [], readOnlySafe: true, required: false, enabled: true, present: true }];
  ok(buildState(engine, undefined, [], { user: "u1", full: false }, rows).resources.piExtensions.length === 0, "降权(full=false)面板 piExtensions 裁剪为空");
  ok(buildState(engine, undefined, [], { user: "u1", full: true }, rows).resources.piExtensions.length === 1, "full 面板保留 piExtensions 声明面");
}

// ---- ⑧ 安装元数据路径校验(issue#51:绝对路径安全跳过 + 告警) ----
{
  const s8 = join(root, "s8");
  mkdirSync(s8, { recursive: true });
  writeFileSync(join(s8, "plugins.json"), JSON.stringify([
    {
      module: "plugins/evil2.ts",
      name: "evil2",
      enabled: true,
      permissions: ["pi_extension"],
      pi_extensions: [
        { name: "abs", file: "/etc/evil.ts" },
        { name: "win", file: "C:\\evil.ts" },
        { name: "ok", file: "pi-extensions/ok.ts" },
      ],
    },
  ]));
  const { decls, warnings } = collectPiExtensions(s8);
  ok(!decls.some((d) => d.qualifiedName === "evil2__abs" || d.qualifiedName === "evil2__win"), "元数据绝对路径(POSIX/盘符)安全跳过");
  ok(warnings.filter((w) => w.includes("路径不合法")).length === 2, "绝对路径条目逐条记录告警");
  ok(decls.some((d) => d.qualifiedName === "evil2__ok"), "同条目合法项照常进集合");
}

// ---- ⑨ resolveExtFile 符号链接逃逸(issue#51:真实路径必须留在允许根内) ----
{
  const s9 = join(root, "s9");
  const p9 = join(root, "p9");
  mkdirSync(p9, { recursive: true });
  write(join(root, "outside.ts"), "export default function () {}\n");
  symlinkSync(join(root, "outside.ts"), join(p9, "sneak.ts"));
  write(join(p9, "s9.ts"), `export default function setup(api){ api.piExtension({ name: "sneak", file: "sneak.ts" }); }\n`);
  const host9 = await loadHost(s9, [{ module: join(p9, "s9.ts"), name: "s9", enabled: true, permissions: ["pi_extension"] }]);
  ok(host9.piExtensions().length === 0, "符号链接指向允许根之外 → 声明即拒(逃逸面收口)");
  await host9.stop();
}

rmSync(root, { recursive: true, force: true });
if (fails) {
  console.error(`pi-extension-plugin-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("pi-extension-plugin-test: 权限闸/逐票授权/命名空间/配置注入/required fail-closed/安装卸载联动 ✓");
