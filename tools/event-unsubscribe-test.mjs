// issue#62 验收:事件订阅退订面。零网络(内存 Engine + 迷你插件):
//  ① api.onEvent 返回退订函数,手动调用后不再回调,重复调用不报错;
//  ② PluginHost.stop() 后旧监听者不再被 engine.emit 触发(不留跨重载残影);
//  ③ engine.onEvent 同形(返回退订、幂等);
//  ④ onEffect 注册的 kind 在 stop() 后可重新注册(不撞"effect handler 重复注册")。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { openDb, SecretVault, schema, eq } from "../packages/core/src/index.ts";
import { PluginHost } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const root = mkdtempSync(join(tmpdir(), "cospi-unsub-"));
const pdir = join(root, "plug");
mkdirSync(pdir, { recursive: true });
const mark = join(root, "mark.txt");
const head = `import { appendFileSync } from "node:fs";\nconst mark = (s) => appendFileSync(${JSON.stringify(mark)}, s + "\\n");\n`;
writeFileSync(mark, "");

// 迷你插件:两个 onEvent(A 可手动退订/B 留给 stop() 收口)+ onEffect 占位。
writeFileSync(join(pdir, "p1.ts"), head + `
export default function setup(api) {
  const unsub = api.onEvent(() => mark("A"));
  api.onEvent(() => mark("B"));
  api.onEffect("ping", () => mark("effect:ping"));
  globalThis.__unsub1 = unsub;
}
`);
const engine = new Engine(join(root, "state"));
// fromConfig 的装载清单来自 <stateDir>/plugins.json(单一入口);onEffect 走 engine.on/on/off,直接给真 Engine。
writeFileSync(join(root, "state", "plugins.json"), JSON.stringify([{ module: join(pdir, "p1.ts"), name: "p1", enabled: true, permissions: ["events", "effect"] }]));
const mkHost = () => PluginHost.fromConfig({ stateDir: join(root, "state"), engine, bus: engine.bus, node: { id: "n1", role: "primary" } });
const marks = (ch) => readFileSync(mark, "utf8").split("\n").filter((m) => m === ch).length;
const wait = () => new Promise((r) => setTimeout(r, 40));

const host = mkHost();
await host.start();
engine.emit("stage.changed", "ticket:t1", {});
await wait();
ok(marks("A") === 1 && marks("B") === 1, "api.onEvent 订阅生效(emit 各触发一次)");

// ① 手动退订幂等
const unsub = globalThis.__unsub1;
unsub();
unsub();
engine.emit("stage.changed", "ticket:t2", {});
await wait();
ok(marks("A") === 1 && marks("B") === 2, "手动退订后不再回调,重复退订不报错");

// ② PluginHost.stop() 统一清理(B 未手动退订,应被 stop 收口)
await host.stop();
engine.emit("stage.changed", "ticket:t3", {});
await wait();
ok(marks("B") === 2, "PluginHost.stop() 后旧监听者不再被 engine.emit 触发");

// ③ engine.onEvent 同形(返回幂等退订)
let n = 0;
const u = engine.onEvent(() => n++);
engine.emit("probe.tick", "s1", {});
await wait();
u();
u();
engine.emit("probe.tick", "s2", {});
await wait();
ok(n === 1, "engine.onEvent 返回退订函数,幂等");

// ④ 重载不撞「effect handler 重复注册」(stop() 已注销 kind)
let dup = "";
try {
  const host2 = mkHost();
  await host2.start(); // p1 重新注册 effect:ping —— 若 stop() 未注销必抛
  engine.emit("stage.changed", "ticket:t4", {});
  await wait();
  ok(marks("A") === 2 && marks("B") === 3, "重载后新监听者生效(旧回调零残影)");
  await host2.stop();
} catch (e) {
  dup = String(e.message);
}
ok(dup === "", `onEffect kind 经 stop() 注销,同 kind 重注册不炸(${dup})`);

rmSync(root, { recursive: true, force: true });
console.log(fails ? `event-unsubscribe-test: ${fails} 处失败` : "event-unsubscribe-test: OK");
if (fails) process.exit(1);
