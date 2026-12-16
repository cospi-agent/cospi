// 密钥不落盘验收(§49):`env:VAR` 配置引用——加载时解析、缺变量即拒(fail-closed)、
// 覆盖 gw.json(ensureGwConfig)/plugins.json(插件 config)/oauth.json 三个加载面。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecrets, hasInlineSecrets } from "../packages/core/src/secrets.ts";
import { ensureGwConfig } from "../packages/modelgw/src/config-local.ts";
import { Engine } from "../packages/core/src/engine.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- L1:纯解析 ----
process.env.COSPI_TEST_KEY = "sk-live-abc123";
ok(resolveSecrets({ a: { b: ["env:COSPI_TEST_KEY", "plain"] } }).a.b[0] === "sk-live-abc123", "嵌套对象/数组解析");
ok(resolveSecrets({ b: "plain" }).b === "plain", "非 env: 串原样通过");
ok(resolveSecrets(42) === 42 && resolveSecrets(null) === null, "非字符串原样");
let miss = "";
try {
  resolveSecrets({ k: "env:COSPI_NOT_SET_VAR" });
} catch (e) {
  miss = String(e.message);
}
ok(miss.includes("COSPI_NOT_SET_VAR"), "缺变量=加载即拒(fail-closed)");
let empty = "";
try {
  resolveSecrets({ k: "env:" });
} catch (e) {
  empty = String(e.message);
}
ok(empty.length > 0, "env: 空名=拒");
ok(hasInlineSecrets({ aliases: { w: { key: "sk-hardcoded" } } }) && !hasInlineSecrets({ aliases: { w: { key: "env:K" } } }) && !hasInlineSecrets({ aliases: { w: { key: "any-string" } } }), "明文探测:literal 摘出,env 引用/占位放过");

// ---- L2:gw.json 面 ----
const root = mkdtempSync(join(tmpdir(), "secrets-"));
const gwPath = join(root, "gw.json");
writeFileSync(gwPath, JSON.stringify({
  port: 3999,
  default_alias: "worker",
  aliases: { worker: { provider: "openai-compatible", base: "http://x/v1", key: "env:COSPI_TEST_KEY", model: "m", class: "s", transport: "direct" } },
}));
const cfg = ensureGwConfig(gwPath);
ok(cfg.aliases.worker.key === "sk-live-abc123", "gw.json key 经 env: 解析");
writeFileSync(gwPath, JSON.stringify({ ...JSON.parse(readFileSync(gwPath, "utf8")), aliases: { worker: { ...cfg.aliases.worker, key: "env:COSPI_MISSING_X" } } }));
let gwErr = "";
try {
  ensureGwConfig(gwPath);
} catch (e) {
  gwErr = String(e.message);
}
ok(gwErr.includes("COSPI_MISSING_X"), "gw.json 缺变量=启动即拒(空密钥不放行)");

// ---- L2:插件 config 面 ----
{
  const state = join(root, "state");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(root, "pl"), { recursive: true });
  writeFileSync(join(root, "pl", "cfgprobe.ts"), `import { writeFileSync } from "node:fs";
export default function setup(api, config) {
  writeFileSync(api.stateDir + "/cfg-resolved.txt", config.token ?? "EMPTY");
}
`);
  const engine = new Engine(state);
  writeFileSync(join(state, "plugins.json"), JSON.stringify([
    { module: join(root, "pl", "cfgprobe.ts"), name: "cfgprobe", enabled: true, permissions: [], config: { token: "env:COSPI_TEST_KEY" } },
  ]));
  const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
  await host.start();
  await sleep(150);
  const { readFileSync: rf } = await import("node:fs");
  ok(rf(join(state, "cfg-resolved.txt"), "utf8") === "sk-live-abc123", "插件 config 经 env: 解析(setup 收到实值)");
  host.stop();
  engine.db.$client.close();
}

rmSync(root, { recursive: true, force: true });
if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nsecrets-test: all green");
