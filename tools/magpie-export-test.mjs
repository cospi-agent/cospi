// issue#82/#20 验收:magpie 侧资源导出入口(@cospi/magpie-plugin 的 exports["./server"],单包双入口)——
// 采集四类资源、直推 cospi 接收面、drop_dir 降级、内容摘要幂等、跳过≠失败(不崩 host、指引可行动)。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import plugin, { _internal } from "../packages/magpie-plugin/magpie.ts";

const { collectBundle, pushBundle } = _internal;

const T = mkdtempSync(join(tmpdir(), "cospi-magpie-export-"));
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };

const home = join(T, "magpie-home");
mkdirSync(join(home, "skills", "s1"), { recursive: true });
mkdirSync(join(home, "agents", "a1"), { recursive: true });
writeFileSync(join(home, "config.yaml"), "provider:\n  p1:\n    name: P1\n    api: https://p1\nmcpServers:\n  m1:\n    url: https://m1\n");
writeFileSync(join(home, "skills", "s1", "SKILL.md"), "# skill one");
writeFileSync(join(home, "agents", "a1", "AGENTS.md"), "# agent one");

const b = collectBundle(home);
ok(b.providers?.p1?.name === "P1", "providers 采集(config.yaml)");
ok((b.skills ?? []).some((s) => s.name === "s1" && s.content?.includes("skill one")), "skills 采集(SKILL.md 内联)");
ok((b.skills ?? []).some((s) => s.name === "agent/a1"), "agents 映射 agent/<名> 入 bundle");
ok(b.mcp?.mcpServers?.m1?.url === "https://m1", "mcp 采集(mcpServers)");
const b2 = collectBundle(home);
ok(b2.version === b.version, "内容摘要幂等(同内容同 version)");

const got = [];
const srv = createServer((req, res) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => { got.push({ url: req.url, body: JSON.parse(d), auth: req.headers.authorization }); res.writeHead(200); res.end('{"ok":true}'); }); });
await new Promise((r) => srv.listen(0, r));
const base = `http://127.0.0.1:${srv.address().port}`;
ok((await pushBundle(b, { cospi_url: base, token: "tk_x" })) === `pushed ${b.version}`, "直推接收面");
ok(got[0].url === "/v1/plugin/magpie-plugin/bundle" && got[0].auth === "Bearer tk_x" && got[0].body.providers.p1, "推送形正确(挂载路径/票面/含 providers)");
srv.close();

const drop = join(T, "inbox");
ok((await pushBundle(b, { drop_dir: drop })).startsWith("dropped "), "drop_dir 降级(离线/跨机)");
ok(existsSync(join(drop, "bundle.json")) && readFileSync(join(drop, "bundle.json"), "utf8").includes("files/"), "降级形:bundle.json+引用文件");
const logs = [];
const saved = console.error; console.error = (m) => logs.push(String(m));
const hooks = await plugin({}, { magpie_home: home, drop_dir: drop });
console.error = saved;
ok(hooks && typeof hooks === "object", "OpenCode v1 工厂返回 hooks");
ok(logs.some((m) => /dropped|pushed/.test(m)), `装载即自动投递(实录:${logs.at(-1) ?? "无"})`);
const logs2 = []; console.error = (m) => logs2.push(String(m));
await plugin({}, { magpie_home: home });
console.error = saved;
ok(logs2.some((m) => /skipped/.test(m) && /cospi_url|drop_dir/.test(m)), "缺目标=跳过+告警(不崩 host,指引可行动)");
rmSync(T, { recursive: true, force: true });
if (fails) { console.error(`magpie-export: ${fails} 项失败`); process.exit(1); }
console.log("magpie-export: 全链路 ✓");
