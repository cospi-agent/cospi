// issue#162/#163 验收:全局实例登记表(任意落点都登记 + 读侧自愈剪枝)与 `cospi uninstall` 正门——
// ① 实例落在任意目录(非 ~/.cospi)时检测锚点也要成立(magpie 的插件 agent 只认固定锚点);
// ② 检测口径按 magpie `detected()` 同款规则算:锚点目录里至少要有一个非 leftover 条目,空机器必须 Missing;
// ③ 卸载闭环 = 实例目录 + 自启服务登记 + 登记表条目一起清(表空则连专用子目录一起删);
// ④ 安全闸:缺/坏 cospi.json 的目录拒删(exit≠0 且目录完好),非交互不给 --yes 也不删。
// 全程临时 HOME/USERPROFILE + 临时目录,非交互(stdin=ignore)确定性跑。用法:node tools/uninstall-test.mjs
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { agent } from "../packages/magpie-plugin/agent.js";
import { REGISTRY_FILE, registryDir } from "../packages/cli/src/instances.ts";

const cli = resolve("packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "cospi-uninstall-test-"));

/** 临时「家」:HOME/USERPROFILE 都指过去——登记表与自启服务登记都落在沙箱里(不碰真机 ~/.cospi 与真服务)。 */
const mkHome = (name) => {
  const p = join(sandbox, name);
  mkdirSync(p, { recursive: true });
  return p;
};
const mkDir = (p) => {
  mkdirSync(p, { recursive: true });
  return p;
};
/** 非交互(stdin=ignore)+ 清空 COSPI_HOME(不继承上一条目的落点)。 */
const run = (args, opts = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: 180_000,
    stdio: ["ignore", "pipe", "pipe"],
    cwd: opts.cwd ?? sandbox,
    env: { ...process.env, COSPI_HOME: "", HOME: opts.home ?? sandbox, USERPROFILE: opts.home ?? sandbox, ...(opts.env ?? {}) },
  });
const out = (r) => r.stdout + r.stderr;
const create = (home, target, template = "plain") => run(["create", "--template", template, "--dir", target, "--pm", "npm", "--no-install"], { home });
const registry = (home) => (existsSync(join(registryDir(home), REGISTRY_FILE)) ? JSON.parse(readFileSync(join(registryDir(home), REGISTRY_FILE), "utf8")).instances : null);

/** 锚点 = agent.js 的 dir/config(相对 home,`~` 由宿主展开成 $HOME 或 %USERPROFILE%)。 */
const LEFTOVER = new Set(["skills", ".DS_Store", "logs", "log", "debug", "diagnostics", "cache"]);
const under = (home, rel) => join(home, ...rel.slice(2).split(/[\\/]/u));
const detected = (home) => {
  if (existsSync(under(home, agent.config))) return true; // ① config 文件在 = Detected
  const anchor = under(home, agent.dir);
  return existsSync(anchor) && readdirSync(anchor).some((f) => !LEFTOVER.has(f)); // ② 锚点里至少一个非 leftover 条目
};

// ① 主案:实例落在**任意目录**(非 ~/.cospi)也要被检测到——本单要修的正是「锚点写死 ~/.cospi」。
{
  const home = mkHome("home-any");
  const ws = mkDir(join(sandbox, "ws-any"));
  const r = create(home, ws, "team");
  assert.equal(r.status, 0, `team 模板应能建在任意目录:${out(r).slice(-200)}`);
  assert.ok(existsSync(join(ws, "cospi.json")), "实例落在任意目录(不是 ~/.cospi)");
  assert.ok(!existsSync(join(home, ".cospi")), "team/plain 不再假设 ~/.cospi 存在(检测不再依赖它)");
  const entries = registry(home);
  assert.equal(entries?.length, 1, "任意落点也要登记进全局实例表(反误报:去掉登记写入必红)");
  assert.equal(entries[0].dir, ws, "登记条目指向真实实例目录");
  assert.equal(entries[0].kit, "team", "条目记 kit(档位)");
  assert.equal(detected(home), true, "检测锚点跟着登记表走:实例不在 ~/.cospi 也 Detected");
}

// ② 反误报:机器上没有 cospi 实例 → 锚点目录不存在 → 仍 Missing(不许假阳性)。
{
  const home = mkHome("home-empty");
  assert.equal(existsSync(under(home, agent.dir)), false, "没有实例就不该有登记表专用子目录");
  assert.equal(detected(home), false, "空机器 = Missing(锚点不许被别的用途占住)");
  assert.equal(registry(home), null, "没建过实例 = 没有登记表文件");
}

// ③ 读侧自愈:手动 rm -rf 掉实例(没走 CLI)→ 下次写登记表时剪掉失效条目,表里只剩活的。
{
  const home = mkHome("home-prune");
  const ws1 = mkDir(join(sandbox, "ws-prune1"));
  const ws2 = mkDir(join(sandbox, "ws-prune2"));
  assert.equal(create(home, ws1).status, 0, "先建第一个实例");
  rmSync(ws1, { recursive: true, force: true }); // 没走 cospi uninstall 的手动删除
  assert.equal(create(home, ws2).status, 0, "再建第二个实例");
  assert.deepEqual(registry(home).map((e) => e.dir), [ws2], "失效条目被剪掉:表里只剩还活着的实例(反误报:去掉自愈剪枝必红)");
  assert.ok(existsSync(under(home, agent.dir)), "还有活实例 → 锚点目录留着(只有剪空才收口)");
}

// ④ 卸载闭环:目录 + 自启服务登记 + 登记表条目一起清;最后一个实例卸载后回 Missing。
{
  const home = mkHome("home-a");
  const ws = mkDir(join(sandbox, "ws-a"));
  assert.equal(create(home, ws, "team").status, 0, "先在任意目录建实例");
  // 一台机器一份自启登记:伪造一份「装着且指向本实例」的服务文件(uninstall 要连它一起拆)。
  const unit = process.platform === "win32" ? null : process.platform === "darwin" ? join(home, "Library", "LaunchAgents", "com.cospi.daemon.plist") : join(home, ".config", "systemd", "user", "cospi.service");
  if (unit !== null) {
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, `WorkingDirectory=${ws}\nEnvironment=COSPI_HOME=${ws}\n`);
  }
  const r = run(["uninstall", ws, "--yes"], { home: home });
  assert.equal(r.status, 0, `卸载应成功:${out(r).slice(-240)}`);
  assert.equal(existsSync(ws), false, "实例目录(cospi.json/标准树/runtime 面)整棵删掉");
  assert.equal(existsSync(join(home, ".local", "share", "cospi", "qs-workspace")), false, "只动 instances 专用子目录:qs-workspace 不归它管");
  if (unit !== null) assert.equal(existsSync(unit), false, "自启服务登记随之注销(反误报:去掉这步必红)");
  assert.equal(registry(home), null, "最后一个实例卸载 → 登记表条目清空");
  assert.equal(existsSync(under(home, agent.dir)), false, "表空 → 连登记表文件与专用子目录一起删");
  assert.equal(detected(home), false, "卸载后 magpie 检测不再出现(不许留假阳性)");
}

// ⑤ 删一个还剩一个:只注销被卸载的那一条,别的实例不受牵连。
{
  const home = mkHome("home-bc");
  const wsB = mkDir(join(sandbox, "ws-b"));
  const wsC = mkDir(join(sandbox, "ws-c"));
  assert.equal(create(home, wsB).status, 0, "先建 B");
  assert.equal(create(home, wsC).status, 0, "再建 C");
  assert.equal(run(["uninstall", wsB, "--yes"], { home: home }).status, 0, "卸载 B");
  assert.ok(existsSync(join(wsC, "cospi.json")), "C 的目录不许被牵连");
  assert.deepEqual(registry(home).map((e) => e.dir), [wsC], "只注销被卸载的那一条");
  assert.equal(detected(home), true, "删一个还剩一个 → 仍 Detected");
}

// ⑥ 安全闸:没有 cospi.json 的目录 → 拒删(exit≠0,目录完好)。
{
  const home = mkHome("home-bad");
  const junk = mkDir(join(sandbox, "ws-junk"));
  writeFileSync(join(junk, "notes.md"), "别删我");
  const r = run(["uninstall", junk, "--yes"], { home: home });
  assert.notEqual(r.status, 0, "非实例目录必须拒删(非零退出)");
  assert.ok(existsSync(join(junk, "notes.md")), "拒绝时目录原样未动");
  assert.match(out(r), /不是 cospi 实例目录/);
}

// ⑦ 安全闸加严:随手放了个坏 cospi.json 的目录也不算实例(认形制,不只认文件名)。
{
  const home = mkHome("home-fake");
  const fake = mkDir(join(sandbox, "ws-fake"));
  writeFileSync(join(fake, "cospi.json"), "{}");
  const r = run(["uninstall", fake, "--yes"], { home: home });
  assert.notEqual(r.status, 0, "坏 cospi.json = 不是实例,照样拒删");
  assert.ok(existsSync(join(fake, "cospi.json")), "拒绝时目录原样未动");
}

// ⑧ 非交互:不给 --yes 就拒绝;--dry-run 只预览(给出将删清单,不动任何东西)。
{
  const home = mkHome("home-dry");
  const ws = mkDir(join(sandbox, "ws-dry"));
  assert.equal(create(home, ws).status, 0, "先建实例");
  const dry = run(["uninstall", ws, "--dry-run"], { home: home });
  assert.equal(dry.status, 0, "--dry-run 只预览:成功退出");
  assert.match(out(dry), /daemon\s+未运行/, `预览要给出 daemon 行:${out(dry).slice(-200)}`);
  assert.match(out(dry), /登记表/);
  assert.ok(existsSync(join(ws, "cospi.json")), "--dry-run 什么都没删");
  const no = run(["uninstall", ws], { home: home });
  assert.notEqual(no.status, 0, "非交互环境不给 --yes 就拒绝");
  assert.match(out(no), /--yes/);
  assert.ok(existsSync(join(ws, "cospi.json")), "拒绝时目录原样未动");
  assert.deepEqual(registry(home).map((e) => e.dir), [ws], "预览与拒绝都不动登记表");
}

// ⑨ 无参形态:在实例里直接跑 `cospi uninstall --yes`(不带路径)= 取当前实例 COSPI_HOME。
{
  const home = mkHome("home-e");
  const ws = mkDir(join(sandbox, "ws-e"));
  assert.equal(create(home, ws).status, 0, "先建 E");
  const r = run(["uninstall", "--yes"], { home: home, env: { COSPI_HOME: ws } });
  assert.equal(r.status, 0, `不带路径也能卸载当前实例:${out(r).slice(-240)}`);
  assert.equal(existsSync(ws), false, "COSPI_HOME 指向的实例被删");
  assert.equal(detected(home), false, "最后一个实例卸载 → 回 Missing");
}

rmSync(sandbox, { recursive: true, force: true });
console.log("uninstall-test: OK");
