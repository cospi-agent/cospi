// issue#79 验收:doctor node 解析真相三病态(多命中叠罗汉 / WindowsApps 幽灵 stub / 版本不足)——
// 纯判定 mock 可测,平台探针独立;诊断只读零修复(不动用户 PATH、不卸载 node)。
import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnoseNode, enginesOk, probeNodeHits } from "../packages/cli/src/nodehealth.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };

// ① engines 判定(>=23.6 大版本优先)
ok(enginesOk("v23.6.0", ">=23.6") && enginesOk("v24.22.2", ">=23.6"), "23.6+/24 满足 engines");
ok(!enginesOk("v23.5.9", ">=23.6") && !enginesOk("v22.20.0", ">=23.6"), "23.5/22 不满足(小版本与大版本都在门下)");

// ② 病态一:多命中叠罗汉(两家管理器混装)= 醒目告诫;同一管理器 shim+install = 非叠罗汉(只报顺序)
{
  const mixed = diagnoseNode({ execPath: "C:\\Program Files\\nodejs\\node.exe", version: "v23.6.0", hits: ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\x\\AppData\\Roaming\\fnm\\node.exe", "C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\node.exe"] });
  ok(mixed.issues.some((i) => /叠罗汉/.test(i) && /fnm/.test(i)), `两家混装=叠罗汉告诫(${mixed.issues.length} 条)`);
  const sameMgr = diagnoseNode({ execPath: "/home/x/.local/share/mise/installs/node/24/bin/node", version: "v24.22.2", hits: ["/home/x/.local/share/mise/installs/node/24/bin/node", "/home/x/.local/share/mise/shims/node"] });
  ok(sameMgr.issues.some((i) => /非叠罗汉/.test(i)) && !sameMgr.issues.some((i) => /混装必乱/.test(i)), "同管理器 shim+install=非叠罗汉(只报解析顺序)");
  ok(sameMgr.hits.length === 2 && sameMgr.hits[0].includes("installs"), "解析顺序照实列出(首个=赢家)");
}

// ③ 病态二:WindowsApps 幽灵 stub(弹「打开方式」窗的元凶)= 明确报警 + 修法
{
  const ghost = diagnoseNode({ execPath: "C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\node.exe", version: "v23.6.0", hits: ["C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\node.exe"] });
  ok(ghost.ghost.length === 1 && ghost.issues.some((i) => /幽灵 stub/.test(i) && /应用执行别名/.test(i)), "幽灵 stub=报警并给处置(关应用执行别名)");
  ok(ghost.issues.some((i) => /打开方式/.test(i)), "病症对照:弹「打开方式」窗即 stub");
}

// ④ 病态三:版本不足 = 点名升级路径
{
  const old = diagnoseNode({ execPath: "/usr/bin/node", version: "v22.20.0", hits: ["/usr/bin/node"] });
  ok(!old.enginesOk && old.issues.some((i) => /低于 engines/.test(i) && /mise use node|fnm install/.test(i)), "版本不足=给升级路径");
}

// ⑤ 探针只读零修复:不写任何文件、不改 PATH(本进程 env.PATH 原样)
{
  const before = process.env.PATH;
  const hits = probeNodeHits();
  ok(Array.isArray(hits) && process.env.PATH === before, "探针只读(零修复动作:PATH 原样、无文件写)");
  ok(hits.length >= 1, `探针列出本机命中 ${hits.length} 个(真实解析面)`);
}

// ⑥ 锚文件:create 产物含 .node-version(engines 大版本;fnm/mise/Volta 全认)
{
  const T = mkdtempSync(join(tmpdir(), "cospi-nodeanchor-"));
  const r = await import("node:child_process");
  const cli = join(process.cwd(), "packages", "cli", "src", "main.ts");
  r.spawnSync(process.execPath, [cli, "create", join(T, "ws"), "--pm", "npm", "--no-install", "--yes"], { encoding: "utf8", env: { ...process.env, COSPI_HOME: "" } });
  const anchor = join(T, "ws", ".node-version");
  ok(existsSync(anchor) && readFileSync(anchor, "utf8").trim() === "23", ".node-version=23(engines >=23.6 所在大版本)进 create 产物");
  const pkg = JSON.parse(readFileSync(join(T, "ws", "package.json"), "utf8"));
  ok(pkg.engines?.node === ">=23.6", `工程 engines 与锚同源(${pkg.engines?.node})`);
  rmSync(T, { recursive: true, force: true });
}

console.log(fails ? `node-resolution-test: ${fails} 项失败` : "node-resolution-test: node 解析真相/版本锚 ✓");
if (fails) process.exit(1);
