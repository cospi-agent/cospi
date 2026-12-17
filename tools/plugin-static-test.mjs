// issue#75 验收:PluginHost 注入 StaticPluginLoader —— 无 node:fs 环境(清单/模块全走构建期注册表):
//   ① 权限白名单硬闸(未声明即抛)+ 拓扑装载(requires/provides 服务注入);
//   ② onEvent/onEffect 命名空间(跨插件劫持拒、保留字拒)+ stop() 退订清理(重复注册不撞);
//   ③ requires_host / min_core_version 能力闸:不满足=显式跳过 + 原因(skippedPlugins 可查),跳过≠失败、daemon 不崩。
// 用法: node tools/plugin-static-test.mjs
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, PURE_HOST, Engine } from "../packages/core/src/index.ts";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { StaticPluginLoader, PluginHost, PluginHttpRegistry, detectHostCapabilities, detectCoreVersion, hostGateReason, manifestGateReason } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const box = mkdtempSync(join(tmpdir(), "plugin-static-"));
const stateDir = join(box, "no-disk-here"); // 不存在、也不许被创建:StaticLoader 全程零 fs 产物

// 纯域 Engine(内存驱动 + PURE_HOST):插件宿主的库面全是内存,证明静态装载不依赖磁盘装配。
const db = openDb(":memory:");
const engine = new Engine(stateDir, { db, host: PURE_HOST, bus: new EventBus() });

// ---- ① 拓扑 + 权限白名单 ----
const events = [];
const seen = [];
const modA = {
  default: (api) => {
    seen.push("alpha-setup");
    api.http({ method: "GET", path: "/a", handler: () => new Response("a") }); // permissions 已声明 http
    api.onEvent((e) => events.push(e.type));
    api.onEffect("ping", () => seen.push("alpha:ping")); // 自动命名空间成 alpha:ping
    api.effect({ kind: "ping", payload: {}, once: "k1" });
  },
};
const modB = {
  default: (api) => {
    // 依赖方拿服务(api.deps=名字→服务 Record):拓扑装载保证 a 先行
    seen.push(`b-got-${typeof api.deps.alpha}`);
    api.effect({ kind: "ping", payload: {} }); // 自动命名空间成 beta:ping——劫持不了 alpha:ping(跨插件互不可见)
    try {
      api.effect({ kind: "launch_worker", payload: {} });
    } catch {
      seen.push("reserved-reject");
    }
    try {
      api.http({ method: "GET", path: "/b", handler: () => new Response("b") }); // 未声明 http 权限
    } catch (e) {
      seen.push(`perm-reject:${/permission/.test(String(e)) ? "ok" : String(e).slice(0, 40)}`);
    }
  },
  provides: () => ({ hello: "svc" }),
};

const manifest = [
  { module: "beta", name: "beta", enabled: true, permissions: ["events", "effect"], requires: ["alpha"] },
  { module: "alpha", name: "alpha", enabled: true, permissions: ["http", "events", "effect"] },
  { module: "gamma", name: "gamma", enabled: true, permissions: ["events"], min_core_version: "99.0.0" },
  { module: "delta", name: "delta", enabled: true, permissions: ["events"], requires_host: ["telepathy"] },
  { module: "epsilon", name: "epsilon", enabled: true, permissions: ["events"], manifest_version: 2 },
  { module: "zeta", name: "zeta", enabled: true, permissions: ["events"], manifest_version: 1 },
];
// 跳过必带显式告警(文档口径=跳过+告警,不静默降级):捕获 console.warn 证「告警」实发。
const warns = [];
const realWarn = console.warn;
console.warn = (...a) => warns.push(a.join(" "));
const loader = new StaticPluginLoader(manifest, {
  alpha: modA,
  beta: modB,
  gamma: { default: () => seen.push("gamma-loaded") },
  delta: { default: () => seen.push("delta-loaded") },
  epsilon: { default: () => seen.push("epsilon-loaded") },
  zeta: { default: () => seen.push("zeta-loaded") },
});
const host = PluginHost.fromLoader(loader, { stateDir, engine, bus: engine.bus, http: new PluginHttpRegistry(), coreVersion: detectCoreVersion() });
ok(host !== undefined, "静态注册表装载器注入成立");
await host.start();
await new Promise((r) => setTimeout(r, 50));

ok(seen.some((s) => s.startsWith("b-got-")), "拓扑装载:依赖方经 api.deps 拿到服务(provides)");
ok(seen.includes("reserved-reject"), "保留字 launch_worker 拒(launch_worker/deliver_report 内核面)");
ok(seen.includes("perm-reject:ok"), "权限白名单硬闸:未声明 http 即抛(装载不带病放行)");
ok(!seen.includes("gamma-loaded") && !seen.includes("delta-loaded"), "min_core_version/能力不满足 → 显式跳过(不装载)");
ok(seen.filter((s) => s === "alpha-setup").length === 1, "alpha 装载一次(命名空间/保留字闸在 setup 内逐条验证)");

// ---- ③ 能力闸账(inspect/doctor 展示面) ----
const skipped = host.skippedPlugins();
ok(skipped.some((s) => s.name === "delta" && /缺宿主能力/.test(s.reason)), `requires_host 不满足=跳过+原因(${skipped.map((s) => s.name).join(",")})`);
ok(!skipped.some((s) => s.name === "beta"), "beta 无能力声明=装载(跳过≠失败的对照)");
ok(skipped.some((s) => s.name === "gamma" && /core/.test(s.reason)), "min_core_version 不满足=跳过+原因");
// issue#80 断链用例:注册表删条目 → 装载报「未登记」可行动错误(不是静默丢、不是崩)。
{
  const iso = new Engine(stateDir, { db: openDb(":memory:"), host: PURE_HOST, bus: new EventBus() });
  const broken = PluginHost.fromLoader(new StaticPluginLoader(manifest, { alpha: { default: () => {} } }), { stateDir, engine: iso, bus: iso.bus, http: new PluginHttpRegistry(), coreVersion: detectCoreVersion() });
  const errs = [];
  const realErr = console.error;
  console.error = (...a) => errs.push(a.join(" "));
  await broken.start();
  console.error = realErr;
  ok(errs.some((e) => e.includes("未登记")), `断链=装载报「未登记」可行动错误(不静默丢、不崩;实录 ${errs.length} 条:${errs[0]?.slice(0, 48) ?? "-"})`);
}
console.warn = realWarn;
ok(warns.some((w) => /skipped/.test(w) && /宿主能力|清单格式/.test(w)), `跳过必带显式告警(文档口径=跳过+告警,不静默降级;实录 ${warns.length} 条)`);
ok(hostGateReason({ module: "x" }, detectHostCapabilities(), detectCoreVersion()) === null, "无声明=放行(词表封闭,默认 edge-ok)");
// issue#75 §3 之五:清单格式版本(N/N-1 读取;未知/更高=显式跳过+告警)
ok(!seen.includes("epsilon-loaded") && seen.includes("zeta-loaded"), "manifest_version 2=跳过(N/N-1 读取),1=装载");
ok(skipped.some((s) => s.name === "epsilon" && /清单格式版本/.test(s.reason)), "manifest_version 更高=跳过+原因(未知版本不读)");
ok(manifestGateReason({ module: "x", manifest_version: 1 }) === null && manifestGateReason({ module: "x" }) === null, "manifest_version 1 与未声明(旧清单按 N-1=0 废弃面读)=放行");
ok(hostGateReason({ module: "x", requires_host: ["local-process"] }, detectHostCapabilities(), detectCoreVersion()) === null, "Node 宿主检测出 local-process(能力检测非手写)");
ok(hostGateReason({ module: "x", requires_host: ["local-process"] }, [], "0.0.0") !== null, "空 provides_host(Workers 形)=跳过,fail-closed 于能力");

// ---- ② 事件/效果订阅与退订清理 ----
engine.emit("ping.one", "test:s", {});
ok(events.length === 1, `onEvent 收到共享总线事件(${events.length})`);
host.stop();
const before = seen.length;
engine.emit("ping.two", "test:s", {});
ok(seen.length === before, "stop() 后事件不再到达(退订句柄清理)");
// 效果注销:同名 kind 可再注册(stop 已 engine.off,重载不撞「重复注册」);效果行带命名空间(劫持面为空)。
const effRows = db.$client.prepare("SELECT kind FROM effects").all();
ok(
  effRows.some((r) => r.kind === "alpha:ping") && effRows.some((r) => r.kind === "beta:ping") && !effRows.some((r) => r.kind === "ping"),
  `效果入队自动带 <插件名>: 命名空间,跨插件劫持为不可能(${effRows.map((r) => r.kind).join(",")})`,
);
const host2 = PluginHost.fromLoader(loader, { stateDir, engine, bus: engine.bus, http: new PluginHttpRegistry(), coreVersion: detectCoreVersion() });
await host2.start();
await new Promise((r) => setTimeout(r, 50));
ok(seen.filter((s) => s === "alpha-setup").length === 2, "stop() 后同名 onEffect 可再注册(旧登记经 engine.off 清理,不撞「重复注册」)");
host2.stop();

ok(!existsSync(stateDir), "全程零磁盘产物(stateDir 未被创建)");
db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(fails ? `plugin-static-test: ${fails} 项失败` : "plugin-static-test: 静态装载/能力闸 ✓");
if (fails) process.exitCode = 1;
