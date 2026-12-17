// issue#100 验收:create 安家规矩——personal 默认 ~/.cospi(裸名不作落点、目标非空绝不覆盖)、
// 端口占用探测(提示换口、gw.json 写新口、绝不杀进程)、team 落位(空 cwd 直落 / 非空 ./cospi-project)、
// 分模板默认用户名(personal=系统用户名、team=admin、--user 自定义;票面 person 一致)、
// git remote flag(--remote 挂 origin / 不带=纯本地仓)、底座 soul.md+AGENTS.md(简短 + managed 重放不覆盖用户段)。
// 全程临时 HOME/临时目录,非交互(stdin=ignore)确定性跑。用法:node tools/create-home-test.mjs
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { applyManagedFiles, PERSONA_MARK_START, PERSONA_MARK_END } from "../packages/cli/src/scaffold.ts";

const cli = resolve("packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "cospi-create-home-test-"));
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// stdin=ignore:非 TTY(管道挂空),交互问答全走 flag/缺省,确定性落盘。
const run = (args, opts = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: 180_000,
    stdio: ["ignore", "pipe", "pipe"],
    cwd: opts.cwd ?? sandbox,
    env: { ...process.env, COSPI_HOME: "", ...(opts.env ?? {}) },
  });
const out = (r) => r.stdout + r.stderr;

// 与 scaffold.systemUserName 同口径(userInfo → env → local)——断言 personal 默认票面归属名。
const sysUser = (() => {
  try {
    return userInfo().username || process.env.USER || process.env.USERNAME || "local";
  } catch {
    return process.env.USER || process.env.USERNAME || "local";
  }
})();
const principalsUsers = (proj) => Object.values(JSON.parse(readFileSync(join(proj, "principals.json"), "utf8"))).map((d) => d.user);

// ① personal 默认落点 ~/.cospi:`create my-agent` 不再落 ~/my-agent(裸名=名字不作落点)
{
  const home = join(sandbox, "home-personal");
  mkdirSync(home, { recursive: true });
  const scratch = join(sandbox, "scratch");
  mkdirSync(scratch, { recursive: true });
  const r = run(["create", "my-agent", "--template", "personal", "--no-install"], { env: { HOME: home, USERPROFILE: home }, cwd: scratch });
  assert.equal(r.status, 0, `personal create 成功(${out(r).trim().slice(-160)})`);
  assert.ok(existsSync(join(home, ".cospi", "cospi.json")), "personal 默认落 ~/.cospi(工具的家)");
  assert.ok(!existsSync(join(home, "my-agent")) && !existsSync(join(scratch, "my-agent")), "create my-agent 不落 ~/my-agent,也不落 cwd/my-agent");
  assert.ok(out(r).includes("不作落点"), "裸名被点名:personal 的名字不作落点");
  console.log("① personal 默认 ~/.cospi + 裸名不作落点 ✓");
}

// ①.5 --dir 可改落点(personal 默认唯一,--dir 是唯一落点 flag)
{
  const home = join(sandbox, "home-dir");
  mkdirSync(home, { recursive: true });
  const r = run(["create", "--template", "personal", "--dir", join(sandbox, "via-dir"), "--no-install"], { env: { HOME: home, USERPROFILE: home } });
  assert.equal(r.status, 0, `--dir create 成功(${out(r).trim().slice(-160)})`);
  assert.ok(existsSync(join(sandbox, "via-dir", "cospi.json")), "--dir 改落点生效");
  console.log("①.5 --dir 改落点 ✓");
}

// ①.6 绝不覆盖:目标已存在非空 → 非交互 fail-closed,既有文件与目录零改动
{
  const home = join(sandbox, "home-occupied");
  mkdirSync(join(home, ".cospi"), { recursive: true });
  writeFileSync(join(home, ".cospi", "keep-me.txt"), "untouched");
  const r = run(["create", "--template", "personal"], { env: { HOME: home, USERPROFILE: home } });
  assert.notEqual(r.status, 0, "非空目标必须拒绝(绝不覆盖)");
  assert.equal(readFileSync(join(home, ".cospi", "keep-me.txt"), "utf8"), "untouched", "既有文件原样未动");
  assert.ok(!existsSync(join(home, ".cospi", "cospi.json")), "拒绝时零写入");
  assert.ok(out(r).includes("绝不覆盖"), "报错点名绝不覆盖与出路");
  console.log("①.6 目标非空绝不覆盖(fail-closed 零写入)✓");
}

// ③ team 落位:空 cwd 直落当前目录;非空默认落 ./cospi-project/ 子目录
{
  const t1 = join(sandbox, "team-empty");
  mkdirSync(t1, { recursive: true });
  const r1 = run(["create", "--template", "team", "--no-install"], { cwd: t1 });
  assert.equal(r1.status, 0, `team 空目录 create 成功(${out(r1).trim().slice(-160)})`);
  assert.ok(existsSync(join(t1, "cospi.json")), "team 默认落当前目录(空目录直落)");

  const t2 = join(sandbox, "team-nonempty");
  mkdirSync(t2, { recursive: true });
  writeFileSync(join(t2, "notes.txt"), "keep");
  const r2 = run(["create", "--template", "team", "--no-install"], { cwd: t2 });
  assert.equal(r2.status, 0, `team 非空目录 create 成功(${out(r2).trim().slice(-160)})`);
  assert.ok(existsSync(join(t2, "cospi-project", "cospi.json")), "team 非空目录落 ./cospi-project/ 子目录");
  assert.ok(!existsSync(join(t2, "cospi.json")), "不直接落在非空的当前目录");
  assert.equal(readFileSync(join(t2, "notes.txt"), "utf8"), "keep", "既有文件原样未动");
  console.log("③ team 落位(空 cwd 直落 / 非空落 ./cospi-project)✓");
}

// ④ 默认用户名分模板:personal=系统用户名、team=admin、--user 自定义生效(票面 person 一致)
{
  const home = join(sandbox, "home-user");
  mkdirSync(home, { recursive: true });
  const r1 = run(["create", "--template", "personal", "--no-install"], { env: { HOME: home, USERPROFILE: home } });
  assert.equal(r1.status, 0, `personal 建仓(${out(r1).trim().slice(-160)})`);
  assert.ok(principalsUsers(join(home, ".cospi")).includes(sysUser), `personal 票面归属名=系统用户名(${sysUser})`);

  const t1 = join(sandbox, "team-user");
  mkdirSync(t1, { recursive: true });
  const r2 = run(["create", "--template", "team", "--no-install"], { cwd: t1 });
  assert.equal(r2.status, 0, `team 建仓(${out(r2).trim().slice(-160)})`);
  assert.ok(principalsUsers(t1).includes("admin"), "team 票面归属名=admin");

  const custom = join(sandbox, "custom-user");
  const r3 = run(["create", "--template", "personal", "--user", "custom-name", "--dir", custom, "--no-install"]);
  assert.equal(r3.status, 0, `--user 建仓(${out(r3).trim().slice(-160)})`);
  assert.ok(principalsUsers(custom).includes("custom-name"), "--user 自定义生效(票面 person 一致)");
  assert.ok(out(r3).includes("custom-name"), "输出点名票面归属");
  console.log("④ 默认用户名分模板(personal=系统用户名 / team=admin / --user 自定义)✓");
}

// ⑤ git remote:--remote 挂 origin(首推可选);不带 flag=纯本地仓照常
{
  const withRemote = join(sandbox, "remote-proj");
  const url = "https://example.com/org/repo.git";
  const r1 = run(["create", withRemote, "--template", "personal", "--no-install", "--remote", url]);
  assert.equal(r1.status, 0, `--remote 建仓(${out(r1).trim().slice(-160)})`);
  const remotes = spawnSync("git", ["remote", "-v"], { cwd: withRemote, encoding: "utf8" }).stdout;
  assert.ok(remotes.includes("origin") && remotes.includes(url), `git remote -v 可见 origin → ${url}`);
  assert.ok(out(r1).includes("首推可选"), "首推可选(给出指引,不自动推)");

  const noRemote = join(sandbox, "no-remote-proj");
  const r2 = run(["create", noRemote, "--template", "personal", "--no-install"]);
  assert.equal(r2.status, 0, `无 remote 建仓(${out(r2).trim().slice(-160)})`);
  assert.equal(spawnSync("git", ["remote"], { cwd: noRemote, encoding: "utf8" }).stdout.trim(), "", "跳过 remote=纯本地仓照常");
  assert.ok(spawnSync("git", ["rev-parse", "HEAD"], { cwd: noRemote, encoding: "utf8" }).status === 0, "本地版本层照常(初始提交在)");
  console.log("⑤ git remote(--remote 挂 origin / 跳过=纯本地仓)✓");
}

// ② 端口占用(真故障用例):先占 3470 再 create → 提示换口、gw.json 写新口、新口真通、占用进程绝不被杀
{
  // 占住 3470(若本机已被占,同样走「被占」路径,断言不变)
  const held = createServer((sock) => sock.end("held"));
  let heldByUs = false;
  try {
    await new Promise((res, rej) => {
      held.once("error", rej);
      held.listen(3470, "127.0.0.1", () => res());
    });
    heldByUs = true;
  } catch {
    /* 3470 本就被占:照样是「被占换口」用例 */
  }
  const proj = join(sandbox, "port-proj");
  const r = run(["create", proj, "--template", "personal", "--no-install"]);
  assert.equal(r.status, 0, `被占端口 create 成功(${out(r).trim().slice(-160)})`);
  const gw = JSON.parse(readFileSync(join(proj, "gw.json"), "utf8"));
  assert.ok(Number.isInteger(gw.port) && gw.port !== 3470, `gw.json 写的是换过的新口(${gw.port})`);
  assert.ok(out(r).includes("3470") && out(r).includes("被占用"), "提示点名被占端口");
  assert.ok(out(r).includes("绝不擅自杀进程"), "绝不擅自杀进程(只提示探测到的进程)");
  assert.ok(/非 cospi 进程|疑似 cospi 进程|占用者未知/.test(out(r)), "给出探测到的进程提示(非 cospi 点名,不擅自动手)");
  // 新口真通:绑 gw.port 起服务并连通
  const echo = createServer((sock) => sock.end("ok"));
  await new Promise((res, rej) => {
    echo.once("error", rej);
    echo.listen(gw.port, "127.0.0.1", res);
  });
  const talk = (port) =>
    new Promise((res) => {
      const c = connect(port, "127.0.0.1", () => c.write("ping"));
      c.on("data", (d) => {
        const s = d.toString();
        c.destroy();
        res(s);
      });
      c.on("error", () => res(""));
    });
  assert.equal(await talk(gw.port), "ok", "换到的新口起服务真通");
  echo.close();
  // 占用进程绝不被杀:create 跑完后原占用者还活着
  assert.ok((await talk(3470)).length > 0, "端口占用者原样活着(绝不擅自杀进程)");
  if (heldByUs) held.close();

  // --port 显式空闲口:原样写进 gw.json
  const probe = createServer();
  const freePort = await new Promise((res) => probe.listen(0, "127.0.0.1", () => res(probe.address().port)));
  probe.close();
  const proj2 = join(sandbox, "port-explicit");
  const r2 = run(["create", proj2, "--template", "personal", "--no-install", "--port", String(freePort)]);
  assert.equal(r2.status, 0, `--port 建仓(${out(r2).trim().slice(-160)})`);
  assert.equal(JSON.parse(readFileSync(join(proj2, "gw.json"), "utf8")).port, freePort, "--port 显式端口写进 gw.json");
  console.log("② 端口占用探测(提示换口 / gw.json 新口 / 新口真通 / 绝不杀进程 / --port)✓");
}

// ⑥ 底座 soul.md + AGENTS.md:简短(长度上限防膨胀)+ managed 重放不覆盖用户段
{
  const proj = join(sandbox, "base-proj");
  const r = run(["create", proj, "--template", "personal", "--no-install"]);
  assert.equal(r.status, 0, `建仓(${out(r).trim().slice(-160)})`);
  const soulPath = join(proj, "soul.md");
  const agentsPath = join(proj, "AGENTS.md");
  assert.ok(existsSync(soulPath) && existsSync(agentsPath), "底座文件存在(soul.md + AGENTS.md)");
  const soul = readFileSync(soulPath, "utf8");
  const agents = readFileSync(agentsPath, "utf8");
  assert.ok(Buffer.byteLength(soul) <= 2000, `soul.md 简短(≤2000B,实际 ${Buffer.byteLength(soul)}B)`);
  assert.ok(Buffer.byteLength(agents) <= 8000, `AGENTS.md 简短不膨胀(≤8000B,实际 ${Buffer.byteLength(agents)}B)`);
  assert.ok(soul.includes(PERSONA_MARK_START) && soul.includes(PERSONA_MARK_END), "个性段与公共段分开(标记对在)");
  const managed = JSON.parse(readFileSync(join(proj, "config", "managed.json"), "utf8"));
  assert.ok(managed.files["soul.md"] && managed.files["AGENTS.md"], "底座文件入 managed 基线账");

  // a) 用户改个性段 → 重放(升级重放同一入口)绝不覆盖
  const b = soul.indexOf(PERSONA_MARK_START) + PERSONA_MARK_START.length;
  const e = soul.indexOf(PERSONA_MARK_END);
  const edited = soul.slice(0, b) + "\nMY-PERSONA-KEEP\n" + soul.slice(e);
  writeFileSync(soulPath, edited);
  const ra = applyManagedFiles(proj);
  assert.equal(readFileSync(soulPath, "utf8"), edited, "个性段改写在 managed 重放后原样保留");
  assert.ok(!ra.written.includes("soul.md"), "个性段改写不触发重写");

  // b) 公共段换新(模拟升级):个性段缝回,用户段绝不覆盖
  const normalizeSoul = (text) => text.slice(0, text.indexOf(PERSONA_MARK_START) + PERSONA_MARK_START.length) + text.slice(text.indexOf(PERSONA_MARK_END));
  const template = readFileSync(resolve("packages/cli/templates/soul.md"), "utf8");
  const oldPublic = template.replace("先给结论、再说理由", "OLD-PUBLIC-SENTENCE");
  const ob = oldPublic.indexOf(PERSONA_MARK_START) + PERSONA_MARK_START.length;
  const oe = oldPublic.indexOf(PERSONA_MARK_END);
  const oldWithPersona = oldPublic.slice(0, ob) + "\nMY-PERSONA-KEEP\n" + oldPublic.slice(oe);
  writeFileSync(soulPath, oldWithPersona);
  const recPath = join(proj, "config", "managed.json");
  const rec = JSON.parse(readFileSync(recPath, "utf8"));
  rec.files["soul.md"] = sha256(normalizeSoul(oldWithPersona)); // 在案基线=旧公共段(用户没动公共段)
  writeFileSync(recPath, JSON.stringify(rec, null, 2) + "\n");
  const rb = applyManagedFiles(proj);
  assert.ok(rb.written.includes("soul.md"), "公共段换新走重放");
  const replayed = readFileSync(soulPath, "utf8");
  assert.ok(replayed.includes("先给结论、再说理由") && !replayed.includes("OLD-PUBLIC-SENTENCE"), "公共段换新成模板新版");
  assert.ok(replayed.includes("MY-PERSONA-KEEP"), "个性段缝回(升级重放不覆盖用户段)");

  // c) 整文件用户改写 → hash 保护兜底保留(同 M16 语义)
  writeFileSync(soulPath, "# 我的 soul(用户稿)\n");
  const rc = applyManagedFiles(proj);
  assert.ok(rc.kept.includes("soul.md") && readFileSync(soulPath, "utf8") === "# 我的 soul(用户稿)\n", "整文件改写保留用户稿");
  console.log("⑥ 底座 soul.md+AGENTS.md(简短 + managed 重放不覆盖用户段)✓");
}

rmSync(sandbox, { recursive: true, force: true });
console.log("create-home-test: OK");
