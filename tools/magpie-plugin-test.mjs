// issue#82 验收:magpie-plugin 重设计(缺配置跳过+告警 / HTTP 主路径 / drop_dir 降级 / 脱敏)。
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import setup, { provides } from "../packages/magpie-plugin/index.ts";

const T = mkdtempSync(join(tmpdir(), "cospi-magpie-test-"));
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };

const stateDir = join(T, "state");
mkdirSync(stateDir, { recursive: true });
const logs = [];
let httpDef = null;
const engine = { stateDir, log: (m) => logs.push(String(m)) };
const api = (extra = {}) => ({ stateDir, log: (m) => logs.push(String(m)), http: () => {}, every: () => {}, ...extra });

// ① 缺配置:跳过+告警,不 throw(#82 直接缺陷的修复面)
let threw = false;
try { setup(api(), {}); } catch { threw = true; }
ok(!threw, "缺 drop_dir+endpoint 不再 setup throw");
ok(logs.some((m) => /skipped/.test(m) && /drop_dir/.test(m)), `跳过带可行动告警(实录:${logs.at(-1) ?? "无"})`);
// ② drop_dir 降级:providers/skills/mcp 施加 + version 幂等 + 自进化改写保护
const drop = join(T, "drop");
mkdirSync(join(drop, "files"), { recursive: true });
writeFileSync(join(drop, "bundle.json"), JSON.stringify({ version: "v1", providers: { personal: { k: "sk-SUPERSECRET" } }, skills: [{ name: "s1", file: "files/s1.md" }], mcp: { mcpServers: { a: { url: "x" } } } }));
writeFileSync(join(drop, "files", "s1.md"), "# s1");
let cron = null; const api2 = api({ every: (_s, fn) => { cron = fn; }, http: (d) => { httpDef = d; } }); setup(api2, { drop_dir: drop }); await cron();
ok(readFileSync(join(stateDir, "magpie", "providers.json"), "utf8").includes("sk-SUPERSECRET"), "providers 施加");
ok(existsSync(join(stateDir, "skills", "s1", "SKILL.md")), "skills 从 drop_dir 读施加");
writeFileSync(join(stateDir, "skills", "s1", "SKILL.md"), "# s1 自进化改写");
await cron();
ok(readFileSync(join(stateDir, "skills", "s1", "SKILL.md"), "utf8").includes("自进化改写"), "同版本幂等不覆盖(保自进化改写)");
ok(logs.every((m) => !m.includes("sk-SUPERSECRET")), "脱敏:明文凭据不入日志");
// ③ HTTP 主路径:POST /bundle 内联 content 直推(不经 drop_dir)
writeFileSync(join(drop, "bundle.json"), JSON.stringify({ version: "v2", skills: [{ name: "s2", content: "# s2 内联" }] }));
const resp = await httpDef.handler(new Request("http://x/bundle", { method: "POST", body: JSON.stringify({ version: "v2", skills: [{ name: "s2", content: "# s2 内联" }] }) }));
ok(resp && resp.status < 400, `HTTP 接收应答(${resp?.status ?? "无"})`);
ok(readFileSync(join(stateDir, "skills", "s2", "SKILL.md"), "utf8").includes("s2 内联"), "内联 content 施加(HTTP 主路径)");
rmSync(T, { recursive: true, force: true });
if (fails) { console.error(`magpie-plugin: ${fails} 项失败`); process.exit(1); }
console.log("magpie-plugin: 全链路 ✓");
