// 分发完整性纪律守卫(issue#287)。
//
// 仓库里并存三种纪律:技能面缺 sha256 即拒(fail-closed)、插件面全新安装警告放行 / 自动升级硬拒、
// 多源回落静默。第三种才是真缺口 —— 内网源读失败会悄悄打到别的源去,输出上看不出区别,
// 用户以为「我用的是公司源」,实际取到的是官方源。本守卫钉两条:
//   ① 多源回落**必须留痕**:被跳过的源 + 真正取到的源都要出现在 warnings 里(CLI 与面板都渲染 warnings)
//   ② 无 sha256 的警告文案不许越界(不许暗示「可放心升级」),且「全新安装放行 / 同名再装拒」这条不对称要成立
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installPlugin, listMarketplaceAll, upgradePlugin } from "../packages/plugin/src/manager.ts";

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) pass++;
  else {
    fail++;
    console.error("FAIL  " + msg);
  }
};

const box = mkdtempSync(join(tmpdir(), "dist-integrity-"));
const stateDir = join(box, "state");
mkdirSync(stateDir, { recursive: true });

// 一个「活源」:marketplace.json + 插件文件都从这里取。
const PLUGIN_SRC = `export default { name: "demo", manifest_version: 2, permissions: [], async setup() {} };\n`;
const server = createServer((req, res) => {
  if (req.url === "/marketplace.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "lab", plugins: [{ name: "demo", version: "1.0.0", permissions: [], file: "./demo.ts" }] }));
    return;
  }
  if (req.url === "/demo.ts") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(PLUGIN_SRC);
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const liveUrl = `http://127.0.0.1:${server.address().port}/marketplace.json`;

// 配置默认源 = intranet,而 intranet 端口没人听 ⇒ 拉取必失败 ⇒ 允许回落到 lab。
writeFileSync(join(stateDir, "sources.json"), JSON.stringify({ default: "intranet", sources: [{ name: "intranet", url: "http://127.0.0.1:1/marketplace.json" }, { name: "lab", url: liveUrl }] }));

{
  const all = await listMarketplaceAll({ stateDir, limits: { timeoutMs: 3000 } });
  const dead = all.sources.find((s) => s.name === "intranet");
  const live = all.sources.find((s) => s.name === "lab");
  ok(dead && dead.ok === false && !!dead.error, `① 读失败的源要标 ok:false 并带原因(静默回落的前提是「看得见」):${JSON.stringify(dead)}`);
  ok(live && live.ok === true && all.plugins.some((p) => p.name === "demo" && p.source === "lab"), "① 单源故障不拖垮其余:活源仍出目录,且条目标出真正的 source");
}

{
  const rs = await installPlugin({ stateDir, spec: "demo", limits: { timeoutMs: 3000 } });
  ok(rs.length > 0, `① 默认源读失败时仍应能从次级源取到(单源故障不拖垮其余):${JSON.stringify(rs.map((r) => r.warnings))}`);
  const note = rs.flatMap((r) => r.warnings).find((w) => w.includes("市场源降级"));
  ok(!!note, `① 回落必须留痕:warnings 里要出现「市场源降级」(否则 CLI/面板上看不出这次没走配置源)`);
  ok(!!note && note.includes("intranet") && note.includes("lab") && note.includes("没有"), `① 留痕要点名「失败的源」与「实际取到的源」两者:${note}`);
  const warn = rs.flatMap((r) => r.warnings).find((w) => w.includes("未做完整性校验"));
  ok(!!warn && !/可放心|放心升级|安全/.test(warn), `② 无 sha256 的警告不许暗示「可放心升级」:${warn}`);
  ok(!!warn && warn.includes("同名再装"), `② 警告要说清「同名再装会拒」,否则用户以为升级也放行:${warn}`);
}

{
  // ③ 同名再装 = 自动升级路径:来源完整性不可验 ⇒ 硬拒,不许静默换掉正在跑的文件。
  let threw = "";
  try {
    await installPlugin({ stateDir, spec: "demo", limits: { timeoutMs: 3000 } });
  } catch (e) {
    threw = String(e.message ?? e);
  }
  ok(threw.includes("拒绝自动升级"), `③ 同名再装遇无 sha256 条目必须硬拒(首装放行 ≠ 升级放行):${threw || "没抛错"}`);

  const up = await upgradePlugin({ stateDir, name: "demo", limits: { timeoutMs: 3000 } }).catch((e) => ({ err: String(e.message ?? e) }));
  const warn = up?.warnings?.find((w) => w.includes("未做完整性校验"));
  ok(!up?.err, `③ 手动 upgrade 走「警告放行」(与自动升级的硬拒相对,这条不对称是刻意的):${up?.err ?? ""}`);
  ok(!warn || warn.includes("自动升级路径一律拒绝"), `③ 手动升级的警告要标出「自动升级一律拒」,否则两条纪律在输出上糊成一条:${warn}`);
}

server.close();
rmSync(box, { recursive: true, force: true });
console.log(fail === 0 ? `distribution-integrity-test: OK(${pass} passed)` : `distribution-integrity-test: ${fail} FAIL(${pass} passed)`);
if (fail) process.exit(1);
