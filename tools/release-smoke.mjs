// issue#55 发布候选端到端验收:基于 npm pack 产物(非源码 checkout)跑真实用户链路。
// 可重复执行;除本地假网关/假市场静态服务外不依赖外网——@cospi/* 全走本地 tarball,外部依赖走 npm 缓存(--prefer-offline)。
// 用法: node tools/release-smoke.mjs [--keep]
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const smoke = mkdtempSync(join(tmpdir(), "cospi-release-smoke-"));
const keep = process.argv.includes("--keep");
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
// stdin=ignore:子进程读 stdin 必须拿 EOF——管道口挂着不给数据会把 chat 之类挂到超时(空输出)。
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", timeout: 240_000, stdio: ["ignore", "pipe", "pipe"], ...opts });
const tail = (s, n = 220) => String(s ?? "").trim().replace(/\s+/g, " ").slice(-n);

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const p = srv.address().port;
  await new Promise((r) => srv.close(r));
  return p;
}

/** 异步跑 CLI:同进程静态服务(daemon 市场拉取目标)必须能在子进程执行期间应答——spawnSync 会堵死事件循环。 */
  const run = (cmd, args, opts = {}) =>
  new Promise((res) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    const t = setTimeout(() => p.kill("SIGKILL"), opts.timeout ?? 240_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      res({ status: code, stdout: out, stderr: "" });
    });
  });

async function poll(what, probe, ms = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await probe()) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.log(`  (轮询超时:${what})`);
  return false;
}

// 本地假网关:OpenAI 兼容上游(chat/completions 支持 json 与 SSE),确定性回话,不出网。
async function startFakeUpstream() {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url.endsWith("/chat/completions")) {
        let prompt = "";
        try {
          prompt = String(JSON.parse(body).messages?.at(-1)?.content ?? "");
        } catch {}
        const text = `release-smoke-ok:${prompt.slice(0, 60)}`;
        const id = `smoke-${Date.now()}`;
        if (body.includes('"stream":true') || body.includes('"stream": true')) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const delta = { id, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text } }] };
          res.write(`data: ${JSON.stringify(delta)}\n\n`);
          res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => server.close() };
}

async function main() {
  const upstream = await startFakeUpstream();

  // ---- ① 发布产物构建:webview 构建 + build-packages(暂存 dist+清单改写)+ stage-builtin 字节一致 ----
  // (与 publish.yml 同序:webview 的 web/ 是面板静态面,不构建 = /panel 503)
  const wv = sh("pnpm", ["--filter", "@cospi/webview", "build"], { cwd: repo, timeout: 600_000 });
  ok(wv.status === 0, `webview 构建(面板静态面,${tail(wv.stderr)})`);
  const build = sh("node", ["tools/build-packages.mjs"], { cwd: repo });
  ok(build.status === 0, `build-packages 暂存产物(${tail(build.stderr)})`);
  const parity = sh("node", ["tools/stage-builtin.mjs", "--check"], { cwd: repo });
  ok(parity.status === 0, `stage-builtin 字节一致(${tail(parity.stdout)})`);
  const staged = "/tmp/cospi-publish";
  ok(existsSync(join(staged, "cospi-cli", "dist")) && existsSync(join(staged, "cospi-cli", "builtin")) && existsSync(join(staged, "cospi-cli", "templates")), "@cospi/cli 暂存含 dist/ builtin/ templates/");

  // ---- ② 干净安装:npm pack → 沙箱装产物(dist 路径,非源码) ----
  const packDir = join(smoke, "pack");
  mkdirSync(packDir, { recursive: true });
  const tarballs = [];
  for (const d of readdirSync(staged)) {
    const r = sh("npm", ["pack", "--silent", "--pack-destination", packDir], { cwd: join(staged, d) });
    const tgz = (r.stdout || "").trim().split("\n").pop();
    if (r.status === 0 && tgz?.endsWith(".tgz")) tarballs.push(join(packDir, tgz));
  }
  ok(tarballs.length === readdirSync(staged).length, `npm pack 全部产物(${tarballs.length} 个 tgz)`);
  const packList = sh("tar", ["-tzf", tarballs.find((t) => t.includes("cospi-cli-"))]).stdout ?? "";
  ok(/^package\/dist\//m.test(packList) && /^package\/builtin\//m.test(packList) && /^package\/templates\//m.test(packList), "cli 产物含顶层 dist/builtin/templates(非 src、非 builtin/templates 冒充)");
  ok(!packList.includes("/src/"), "cli 产物不含 src/(0.2.0 直发 TS 源教训的回归位)");

  const box = join(smoke, "box");
  mkdirSync(box, { recursive: true });
  // 依赖漂移实验钉:AI SDK 家族钉到 pnpm-lock 测过的版本(新 minor 解析疑似让 Router reply 变空,见 release 记录)。
  const aiPin = { ai: "7.1.1", "@mastra/core": "1.87.0", "@ai-sdk/openai-compatible": "3.0.100" };
  writeFileSync(join(box, "package.json"), JSON.stringify({ name: "smoke-box", private: true, type: "module", overrides: aiPin }));
  const install = sh("npm", ["install", "--prefer-offline", "--no-audit", "--no-fund", ...tarballs], { cwd: box, timeout: 600_000 });
  ok(install.status === 0, `沙箱安装 tarball 产物(${tail(install.stderr)})`);
  const cospiBin = join(box, "node_modules", ".bin", "cospi");
  ok(existsSync(cospiBin), "cospi 可执行来自安装产物");

  // ---- ③ plain 链路:create → install → service → doctor → submit → ready → usage ----
  const plain = join(smoke, "demo-plain");
  const createPlain = sh(cospiBin, ["create", plain, "--pm", "npm", "--no-install"], { cwd: box });
  ok(createPlain.status === 0 && existsSync(join(plain, "cospi.json")), `create demo-plain(默认 plain,${tail(createPlain.stdout)})`);
  // 离线口径:demo 的 @cospi/* 依赖改指本地 tarball(npm overrides),外部依赖走缓存。
  const pkgPath = join(plain, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  // 离线口径:直接依赖改指本地 tarball(与 overrides 同值可避免 EOVERRIDE 冲突);传递 @cospi/* 走 overrides。
  const tgzFor = (name) => {
    const flat = name.replace(/^@/, "").replace(/\//g, "-");
    return tarballs.find((t) => t.includes(`/${flat}-`));
  };
  const direct = ["@cospi/core", "@cospi/cli", "@cospi/mcp"];
  for (const n of direct) {
    const t = tgzFor(n);
    if (pkg.dependencies?.[n]) pkg.dependencies[n] = `file:${t}`;
    if (pkg.devDependencies?.[n]) pkg.devDependencies[n] = `file:${t}`;
  }
  const ov = { ...aiPin };
  for (const d of readdirSync(staged)) {
    const name = JSON.parse(readFileSync(join(staged, d, "package.json"), "utf8")).name;
    const t = tgzFor(name);
    if (t && !direct.includes(name)) ov[name] = `file:${t}`;
  }
  pkg.overrides = ov;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  // 假网关:daemon 内 modelgw 按 gw.json alias 转本地假上游(不出网);router alias 与 worker 同上游(chat 硬门面要它)。
  // 端口取随机空闲口(固定口会被上一轮遗留 daemon 占住→本体串扰,教训见 release-smoke 首跑)。
  const gwPort = await freePort();
  const alias = { provider: "openai-compatible", base: `http://127.0.0.1:${upstream.port}/v1`, key: "any-string", model: "smoke-model", class: "l", transport: "gateway", label: "release-smoke" };
  writeFileSync(join(plain, "gw.json"), JSON.stringify({ port: gwPort, default_alias: "worker", aliases: { worker: { ...alias }, router: { ...alias, label: "release-smoke-router" } } }, null, 2) + "\n");
  // 包名插件夹具(issue#69):走 npm 声明装进 node_modules(真实用法经 `npm i <pkg>`,声明面齐,
  // #73 依赖树不误报 extraneous;裸写 node_modules 会被 doctor 判树漂移——那是对的,不作夹具)。
  const fixturePkg = join(smoke, "fixtures", "pkg-p");
  mkdirSync(fixturePkg, { recursive: true });
  writeFileSync(join(fixturePkg, "package.json"), JSON.stringify({ name: "pkg-p", version: "1.0.0", main: "index.js", type: "module" }));
  writeFileSync(join(fixturePkg, "index.js"), "export default function() {}\n");
  // tarball 形安装(`npm i ./pkg.tgz` 同款;目录型 file: 依赖的 lockfile 解析另有缺口,见 issue#103)。
  const pk = sh("npm", ["pack", "--silent", "--pack-destination", join(smoke, "fixtures")], { cwd: fixturePkg });
  const pkgpTgz = join(smoke, "fixtures", (pk.stdout || "").trim().split("\n").pop() ?? "");
  ok(pkgpTgz.endsWith(".tgz"), `pkg-p 夹具 pack(${pkgpTgz})`);
  pkg.dependencies = { ...pkg.dependencies, "pkg-p": `file:${pkgpTgz}` };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  const inst = sh("npm", ["install", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: plain, timeout: 600_000 });
  ok(inst.status === 0, `demo-plain npm install(overrides 指本地 tarball,${tail(inst.stderr)})`);

  // issue#69 发布态装载面:本地 .ts 插件 + 包名(node_modules)插件,在装机产物上真装载。
  writeFileSync(join(plain, "plugins", "local-p.ts"), "export default function() {}\n");
  ok(existsSync(join(plain, "node_modules", "pkg-p", "package.json")), "pkg-p 夹具经 npm 声明装入 node_modules");
  const pp = existsSync(join(plain, "plugins.json")) ? JSON.parse(readFileSync(join(plain, "plugins.json"), "utf8")) : [];
  pp.push({ module: "plugins/local-p.ts", name: "local-p", enabled: true, permissions: [] }, { module: "pkg-p", name: "pkg-p", enabled: true, permissions: [] });
  writeFileSync(join(plain, "plugins.json"), JSON.stringify(pp, null, 2));
  const svcEnv = { ...process.env, COSPI_TOKEN: "release-smoke-token" };
  const start = sh(cospiBin, ["service", "start"], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(start.status === 0, `cospi service start(${tail(start.stdout + start.stderr)})`);
  const gwUp = await poll("daemon gw", () => fetch(`http://127.0.0.1:${gwPort}/panel`).then((r) => r.status === 200).catch(() => false));
  ok(gwUp, "daemon 网关端口就绪");
  let dlog = "";
  for (let i = 0; i < 20 && !(dlog.includes("ext local-p: loaded") && dlog.includes("ext pkg-p: loaded")); i++) {
    await new Promise((r) => setTimeout(r, 500));
    dlog = readFileSync(join(plain, "daemon.log"), "utf8");
  }
  ok(dlog.includes("ext local-p: loaded") && dlog.includes("ext pkg-p: loaded"), `发布态:本地 .ts 与包名插件均装载(不依赖仓库源码)${dlog.includes("ext local-p: loaded") ? "" : `;日志尾: ${dlog.slice(-160)}`}`);
  const doctor = sh(cospiBin, ["doctor"], { cwd: plain, env: svcEnv });
  ok(doctor.status === 0 && doctor.stdout.includes("gw.json"), `cospi doctor(${tail(doctor.stdout, 300)})`);
  const sub = sh(cospiBin, ["submit", "release-smoke: 写一句话说明文档"], { cwd: plain, env: svcEnv });
  ok(sub.status === 0, `cospi submit(${tail(sub.stdout + sub.stderr)})`);
  const ready = await poll("ticket ready", () => {
    const ls = sh(cospiBin, ["ls"], { cwd: plain, env: svcEnv });
    return /\bready\b/.test(ls.stdout ?? "");
  }, 240_000);
  ok(ready, "工单到 ready(假网关驱动 worker 全链路)");
  const usage = sh(cospiBin, ["usage"], { cwd: plain, env: svcEnv });
  ok(/(router|worker|gw)/.test(usage.stdout ?? ""), `cospi usage 出台账行(${tail(usage.stdout, 200)})`);

  // ---- ⑤ Router 真实对话:cospi chat 一轮(假网关) ----
  // 必须异步跑:chat 走 daemon→网关→同进程假上游,spawnSync 会堵死事件循环让上游哑掉(Router 回空 reply)。
  const chat = await run(cospiBin, ["chat", "release-smoke 请用一句话回答:1+1=?"], { cwd: plain, env: svcEnv, timeout: 180_000 });
  ok(chat.status === 0 && /release-smoke-ok/.test(chat.stdout ?? ""), `cospi chat 一轮(${tail(chat.stdout)})`);
  const chat2 = await run(cospiBin, ["chat", "我的工单现在什么状态?"], { cwd: plain, env: svcEnv, timeout: 180_000 });
  ok(chat2.status === 0, `cospi chat 查询状态一轮(${tail(chat2.stdout)})`);
  // ---- ③ 面板:登录面 + SSE/任务/用量 ----
  const auth = { authorization: "Bearer release-smoke-token" };
  let panel = null;
  let panelErr = "";
  for (let i = 0; i < 10 && !(panel && panel.status === 200); i++) {
    panel = await fetch(`http://127.0.0.1:${gwPort}/panel`, { headers: auth }).catch((e) => {
      panelErr = String(e).slice(0, 80);
      return null;
    });
    if (!panel || panel.status !== 200) await new Promise((r) => setTimeout(r, 1000));
  }
  ok(!!panel && panel.status === 200 && (panel.headers.get("content-type") ?? "").includes("html"), `GET /panel 200(${panel?.status ?? panelErr})`);
  const sse = await fetch(`http://127.0.0.1:${gwPort}/panel/events`, { headers: { ...auth, accept: "text/event-stream" } }).catch(() => null);
  ok(!!sse && sse.status === 200, `SSE /panel/events(${sse?.status})`);
  const apiTickets = await fetch(`http://127.0.0.1:${gwPort}/v1/admin/tickets`, { headers: auth }).catch(() => null);
  ok(!!apiTickets && apiTickets.status === 200, `任务列表 API /v1/admin/tickets(${apiTickets?.status})`);
  const apiUsage = await fetch(`http://127.0.0.1:${gwPort}/v1/usage`, { headers: auth }).catch(() => null);
  ok(!!apiUsage && apiUsage.status === 200, `用量 API(${apiUsage?.status})`);

  // ---- ⑥ 插件市场(本地静态市场,不依赖外网):source add → market → inspect → install(sha256) → list → disable/remove ----
  const plugSrc = `export default function setup(api) { api.log("release-smoke plugin"); }\n`;
  const plugSha = (await import("node:crypto")).createHash("sha256").update(Buffer.from(plugSrc)).digest("hex");
  const mktSrv = createServer((req, res) => {
    if (req.url.endsWith(".ts")) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(plugSrc);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "smoke-market", plugins: [{ name: "self-review", version: "1.0.0", permissions: ["cron"], file: "self-review.ts", sha256: plugSha }] }));
  });
  await new Promise((r) => mktSrv.listen(0, "127.0.0.1", r));
  const mktUrl = `http://127.0.0.1:${mktSrv.address().port}/marketplace.json`;
  const srcAdd = await run(cospiBin, ["plugin", "source", "add", "smoke", mktUrl], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(srcAdd.status === 0, `plugin source add(${tail(srcAdd.stdout)})`);
  const mktList = await run(cospiBin, ["plugin", "market", "--all"], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(mktList.status === 0 && /self-review/.test(mktList.stdout ?? ""), `plugin market(--all 列出 self-review)`);
  const insp = await run(cospiBin, ["plugin", "inspect", "self-review", "--from", "smoke"], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(insp.status === 0, `plugin inspect(${tail(insp.stdout)})`);
  const pin = await run(cospiBin, ["plugin", "install", "self-review", "--from", "smoke"], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(pin.status === 0 && existsSync(join(plain, "plugins", "self-review.ts")), `plugin install(sha256 校验落位,${tail(pin.stdout)})`);
  const plist = await run(cospiBin, ["plugin", "list"], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(/self-review/.test(plist.stdout ?? ""), "plugin list 含 self-review");
  const pdis = await run(cospiBin, ["plugin", "disable", "self-review"], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(pdis.status === 0, `plugin disable(${tail(pdis.stdout)})`);
  const prm = await run(cospiBin, ["plugin", "remove", "self-review"], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(prm.status === 0 && !existsSync(join(plain, "plugins", "self-review.ts")), `plugin remove(文件清理,${tail(prm.stdout)})`);
  mktSrv.close();

  // ---- ⑧ MCP 门面:按生成工程 config/mcp.json 起 stdio,入口须是 dist(非 src) ----
  const mcpCfg = JSON.parse(readFileSync(join(plain, "config", "mcp.json"), "utf8"));
  const mcpArgs = mcpCfg.mcpServers.cospi.args;
  ok(mcpArgs.some((a) => a.includes("@cospi/mcp/dist")) && !mcpArgs.some((a) => a.includes("src/")), "mcp.json 指向 dist 产物(非 src)");
  const mcp = spawn(process.execPath, mcpArgs, { cwd: plain, env: { ...process.env, ...mcpCfg.mcpServers.cospi.env } });
  const mcpOut = [];
  mcp.stdout.on("data", (c) => mcpOut.push(c.toString()));
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "release-smoke", version: "0" } } })}\n`);
  const mcpOk = await poll("mcp initialize", () => mcpOut.join("").includes('"jsonrpc"'), 30_000);
  ok(mcpOk && mcpOut.join("").includes("cospi"), `MCP stdio 门面 initialize(${tail(mcpOut.join(""), 160)})`);
  mcp.kill();

  // ---- ④ Starter Kits:personal/team 产物核对 + team doctor/audit 不崩 ----
  const createKit = (dir, args) => sh(cospiBin, ["create", dir, "--pm", "npm", "--no-install", ...args], { cwd: box, timeout: 120_000 });
  const personal = join(smoke, "demo-personal");
  const cp1 = createKit(personal, ["--template", "personal", "--channels", "webapp"]);
  const pPlugins = existsSync(join(personal, "plugins.json")) ? JSON.parse(readFileSync(join(personal, "plugins.json"), "utf8")) : [];
  ok(cp1.status === 0 && pPlugins.some((p) => p.name === "webapp") && existsSync(join(personal, ".env.example")) && !existsSync(join(personal, "pi-extensions.json")), "personal:plugins.json/.env.example 形制正确(默认零装载)");
  const team = join(smoke, "demo-team");
  const ct = createKit(team, ["--template", "team"]);
  const tPlugins = JSON.parse(readFileSync(join(team, "plugins.json"), "utf8"));
  const gmr = tPlugins.find((p) => p.name === "github-sync");
  ok(ct.status === 0 && gmr?.config?.bot_login, "team:github-sync 占位配置齐(不炸 bot_login)");
  const teamEnv = { ...process.env, GITHUB_TOKEN: "smoke", OIDC_CLIENT_SECRET: "smoke", COSPI_TOKEN: "release-smoke-token" };
  // team demo 是 --no-install 产物:未安装态 doctor 按 #73 fail-closed 报「未安装+可行动」而非 0 退出——
  // 断言「不崩 + 给可行动指引 + fail-closed 语义」,不把未安装工程的 0 退出当成功(那是 #73 之前的旧行为)。
  const teamDoctor = sh(cospiBin, ["doctor"], { cwd: team, env: teamEnv });
  ok(
    teamDoctor.status === 1 && teamDoctor.stdout.includes("未安装") && teamDoctor.stdout.includes("就绪判据") && !teamDoctor.stdout.includes("at Object."),
    `team cospi doctor 未安装态 fail-closed 不崩(报未安装+可行动,${tail(teamDoctor.stdout, 160)})`,
  );
  const teamAudit = sh(cospiBin, ["audit"], { cwd: team, env: teamEnv });
  ok(teamAudit.status === 0, `team cospi audit(${tail(teamAudit.stdout, 160)})`);

  // ---- ⑦ 备份/还原:先停 daemon(backup 拒绝带 daemon 整包),backup → 新目录 restore → 关键文件比对 ----
  sh(cospiBin, ["stop"], { cwd: plain, env: svcEnv, timeout: 60_000 });
  const bak = join(smoke, "smoke-backup.tar.gz");
  const backup = sh(cospiBin, ["backup", bak], { cwd: plain, env: svcEnv, timeout: 120_000 });
  ok(backup.status === 0 && existsSync(bak), `cospi backup(${tail(backup.stdout + backup.stderr)})`);
  const restored = join(smoke, "restored");
  mkdirSync(restored, { recursive: true });
  const restore = sh(cospiBin, ["restore", bak, "--force"], { cwd: restored, env: { ...process.env, COSPI_HOME: restored }, timeout: 120_000 });
  ok(restore.status === 0, `cospi restore 到新目录(${tail(restore.stdout + restore.stderr)})`);
  const cmp = (rel) => {
    try {
      return readFileSync(join(plain, rel), "utf8") === readFileSync(join(restored, rel), "utf8");
    } catch {
      return false;
    }
  };
  // 凭据面被刻意擦除(backup 无明文凭据):cospi.json/grants.json 逐字节一致;gw.json 结构一致但 key 被换成 env: 占位。
  const gwOrig = JSON.parse(readFileSync(join(plain, "gw.json"), "utf8"));
  const gwBack = existsSync(join(restored, "gw.json")) ? JSON.parse(readFileSync(join(restored, "gw.json"), "utf8")) : {};
  const gwShapeOk = gwBack.port === gwOrig.port && JSON.stringify(Object.keys(gwBack.aliases ?? {}).sort()) === JSON.stringify(Object.keys(gwOrig.aliases ?? {}).sort())
    && Object.values(gwBack.aliases ?? {}).every((a) => String(a.key ?? "").startsWith("env:"));
  ok(cmp("cospi.json") && cmp("config/grants.json") && gwShapeOk, "还原后结构一致,凭据面已擦除(gw key → env: 占位)");

  upstream.close();
// __END__
}

main().catch((e) => {
  console.error("release-smoke 意外崩溃:", e);
  process.exitCode = 1;
}).finally(() => {
  if (!keep) rmSync(smoke, { recursive: true, force: true });
  else console.log(`(夹具保留:${smoke})`);
  console.log(fails ? `release-smoke: ${fails} 项失败` : "release-smoke: 全链路 ✓");
  if (fails) process.exitCode = 1;
});
