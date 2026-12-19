// issue#50 验收:Starter Kit 与项目模板系统。五段:
//  ① plain/personal/team 内置模板均生成合法标准树且通过 cospi audit;
//  ② team 生成 oauth.json(ODIC 占位)、otlp.json(遥测占位)、收紧的 config/grants.json、github-mr 配置与 .env.example;
//  ③ --channels 与 piExtensions 写入正确,worker/interactive 分流(TUI 扩展绝不误入 headless pi-extensions.json);
//  ④ 本地目录与本地 Git 裸仓模板(含 #ref 与子目录)成功叠加,不残留模板 .git;
//  ⑤ 安全负向:.env / sk- 明文 / ../escape / 覆盖 .githooks/pre-commit 全部 fail-closed 拒绝,不留脏文件。
//  ⑥ 权限一致性(issue#53):模板 marketPlugins/渠道权限 ⊇ marketplace.json 真实声明;
//  ⑦ subdir 越界(issue#53):`..`/绝对路径 subdir 被拒,不逃出克隆目录;
//  ⑧ registry 超时(issue#53):索引拉取带超时,给清晰错误不挂死。
//  ⑨ 官方模板仓短名解析(issue#57):本地静态索引 + 本地裸仓(#ref+子目录)离线端到端。
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Grants, openDb } from "../packages/core/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const cli = resolve("packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "cospi-template-test-"));

const create = (dir, args = []) =>
  spawnSync(process.execPath, [cli, "create", dir, "--no-install", ...args], { encoding: "utf8", env: { ...process.env, COSPI_HOME: "" } });
const audit = (dir) => spawnSync(process.execPath, [cli, "audit"], { encoding: "utf8", env: { ...process.env, COSPI_HOME: dir } });
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// ---- ① 三套内置模板:标准树 + cospi audit ----
const trees = {};
for (const kit of ["plain", "personal", "team"]) {
  const dir = join(sandbox, `kit-${kit}`);
  const r = create(dir, ["--template", kit]);
  ok(r.status === 0, `${kit} 模板 create 成功(${(r.stderr || r.stdout || "").trim().slice(0, 80)})`);
  const m = existsSync(join(dir, "cospi.json")) ? readJson(join(dir, "cospi.json")) : null;
  ok(!!m && Array.isArray(m.topLevel) && m.topLevel.includes("skills"), `${kit} 生成合法标准树(manifest + 顶层白名单)`);
  for (const d of ["hooks", "skills", "workflows", "config", "workspaces", "plugins"]) ok(existsSync(join(dir, d)), `${kit} 标准树含 ${d}/`);
  const a = audit(dir);
  ok(a.status === 0, `${kit} 产物通过 cospi audit(${(a.stdout || "").trim().split("\n").pop()})`);
  trees[kit] = dir;
}

// ---- ② team:OIDC/遥测占位 + 收紧授权 + github-mr 配置 + .env.example ----
{
  const dir = trees.team;
  const oauth = readFileSync(join(dir, "oauth.json"), "utf8");
  ok(oauth.includes("issuer") && oauth.includes("env:OIDC_CLIENT_SECRET"), "team oauth.json:OIDC 占位(issuer + env: 占位)");
  const otlp = readFileSync(join(dir, "otlp.json"), "utf8");
  ok(otlp.includes("env:OTLP_ENDPOINT"), "team otlp.json:遥测占位(endpoint 经 env: 引用)");
  const grants = readJson(join(dir, "config", "grants.json"));
  const wildcard = grants.grants.some((g) => g.subject === "*" && g.resource_id === "*");
  ok(!wildcard && grants.groups?.length >= 1 && grants.grants.some((g) => g.subject.startsWith("group:")), "team grants.json 收紧(无 *→* 全放行,按组隔离)");
  // issue#157 验收:personal/plain 默认 deny + owner 白名单(无通配);team 组白名单(无通配);
  // 4 类资源(skill/mcp/workflow/pi_ext)对匿名/非成员默认拒、显式 grant 后 use、撤销即收紧。
  for (const kit of ["plain", "personal"]) {
    const g = readJson(join(trees[kit], "config", "grants.json"));
    ok(!g.grants.some((x) => x.subject === "*"), `${kit} grants.json 无 * 通配(默认 deny,#157)`);
    ok(g.grants.length === 1 && g.grants[0].subject.startsWith("person:") && g.grants[0].resource_id === "*" && g.grants[0].level === "use", `${kit} grants.json=owner 白名单一行`);
  }
  {
    const db = openDb(join(trees.personal, "cospi.db"));
    const g = new Grants(db);
    for (const [id, type, p] of [["skill:s1", "skill", "skills/s.md"], ["mcp:m1", "mcp", "config/mcp.json"], ["workflow:w1", "workflow", "workflows/w/WORKFLOW.md"], ["pi_ext:p1", "pi_ext", "x.ts"]]) {
      g.upsertResource({ id, type, path: p });
      ok(!g.allows(null, id, "use") && !g.allows("stranger", id, "use"), `personal 默认拒(匿名/非 owner) ${id}`);
      g.grant("person:stranger", id, "use");
      ok(g.allows("stranger", id, "use"), `显式 grant 后 use ${id}`);
      g.revoke("person:stranger", id);
      ok(!g.allows("stranger", id, "use"), `撤销即收紧 ${id}`);
    }
    db.$client.close();
  }
  {
    // issue#157 验收 fixture×2:team 同样 4 类资源 deny/grant/revoke(组白名单:成员可用,匿名/非成员默认拒)
    const db = openDb(join(trees.team, "cospi.db"));
    const g = new Grants(db);
    for (const [id, type, p] of [["skill:s1", "skill", "skills/s.md"], ["mcp:m1", "mcp", "config/mcp.json"], ["workflow:w1", "workflow", "workflows/w/WORKFLOW.md"], ["pi_ext:p1", "pi_ext", "x.ts"]]) {
      g.upsertResource({ id, type, path: p });
      ok(!g.allows(null, id, "use") && !g.allows("mallory", id, "use"), `team 默认拒(匿名/非成员) ${id}`);
      ok(g.allows("alice", id, "use"), `team 组成员(dev)可用 ${id}`);
      g.grant("person:mallory", id, "use");
      ok(g.allows("mallory", id, "use"), `team 显式 grant 后 use ${id}`);
      g.revoke("person:mallory", id);
      ok(!g.allows("mallory", id, "use"), `team 撤销即收紧 ${id}`);
    }
    db.$client.close();
  }
  const plugins = readJson(join(dir, "plugins.json"));
  const gmr = plugins.find((p) => p.name === "git-mr");
  ok(!!gmr && gmr.module === "@cospi/git-mr" && gmr.config?.token === "env:GITHUB_TOKEN", "team git-mr 配置(市场声明条目 + env: 令牌;#63 迁出后仍预置配置)");
  ok(readFileSync(join(dir, ".env.example"), "utf8").includes("OIDC_CLIENT_SECRET"), "team .env.example 含 OIDC_CLIENT_SECRET");
  ok(readFileSync(join(dir, "principals.json"), "utf8").includes("hard_cny"), "team principals.json:日预算硬软顶票面");
  ok(existsSync(join(dir, "config", "repos.json")) && readJson(join(dir, "config", "repos.json")).repos["example-repo"], "team config/repos.json:托管仓示例");
  const gs = plugins.find((p) => p.name === "github-sync");
  ok(!!gs?.config?.bot_login, "team github-sync 配置含 bot_login 占位(装载不再撞 bot_login required)");
  ok((plugins.find((p) => p.name === "knowledge-sync")?.config?.sources ?? []).length > 0, "team knowledge-sync 配置含 sources 占位(装载不再撞 sources required)");
}

// ---- ③ --channels 与 piExtensions worker/interactive 分流 ----
{
  const dir = join(sandbox, "kit-sel");
  const r = create(dir, ["--template", "personal", "--channels", "telegram,qqbot", "--pi-ext", "cc-extensions,auto-compact"]);
  ok(r.status === 0, `选择面 create 成功(${(r.stderr || "").trim().slice(0, 80)})`);
  const plugins = readJson(join(dir, "plugins.json"));
  const tg = plugins.find((p) => p.name === "telegram");
  const qq = plugins.find((p) => p.name === "qqbot");
  ok(!!tg && tg.source?.kind === "marketplace" && tg.enabled === false, "--channels 写入渠道条目(无内置 .ts 的按市场条目预登记待装)");
  ok(!!qq && qq.enabled === false && qq.source?.kind === "marketplace" && qq.permissions.includes("channel"), "--channels 渠道已迁 marketplace → 预置待装声明(qqbot,#63)");
  const exts = readJson(join(dir, "pi-extensions.json"));
  ok(exts.some((e) => e.name === "auto-compact" && e.enabled === true && e.file === "pi-extensions/auto-compact.ts"), "worker 模式扩展写进 pi-extensions.json(随 Supervisor 注入 worker)");
  ok(!exts.some((e) => e.name === "cc-extensions"), "interactive(TUI)扩展绝不写进 headless pi-extensions.json");
  const pkg = readJson(join(dir, "package.json"));
  const rec = pkg.cospiRecommendations?.piExtensions ?? [];
  ok(rec.some((x) => x.name === "cc-extensions") && !rec.some((x) => x.name === "auto-compact"), "interactive 扩展只记 package.json 推荐项");

  const dir2 = join(sandbox, "kit-def");
  const r2 = create(dir2, ["--template", "personal"]);
  ok(r2.status === 0 && !existsSync(join(dir2, "pi-extensions.json")), "缺省勾选:worker 面无默认=不落 pi-extensions.json(默认零装载)");
  ok((readJson(join(dir2, "package.json")).cospiRecommendations?.piExtensions ?? []).some((x) => x.name === "cc-extensions"), "缺省勾选:interactive 推荐(cc-extensions default)预置");
}

// ---- ④ 本地目录 + 本地 Git 裸仓(#ref + 子目录),不残留模板 .git ----
{
  const tpl = join(sandbox, "local-kit");
  mkdirSync(join(tpl, "skills"), { recursive: true });
  mkdirSync(join(tpl, "config"), { recursive: true });
  writeFileSync(join(tpl, "template.json"), JSON.stringify({
    version: 1,
    name: "local-kit",
    description: "本地模板",
    configTemplates: ["config/kit.json"],
    overlay: ["skills", "config"],
  }));
  writeFileSync(join(tpl, "skills", "kit-skill.md"), "# kit skill\n");
  writeFileSync(join(tpl, "config", "kit.json"), JSON.stringify({ version: 1, note: "kit" }));
  writeFileSync(join(tpl, ".env.example"), "KIT_TOKEN=\n");

  const dir = join(sandbox, "kit-local");
  const r = create(dir, ["--template", tpl]);
  ok(r.status === 0 && readFileSync(join(dir, "skills", "kit-skill.md"), "utf8") === "# kit skill\n", "本地目录模板叠加成功");
  ok(readFileSync(join(dir, ".env.example"), "utf8").includes("KIT_TOKEN="), "模板 .env.example 落盘");

  // 本地 Git 裸仓:kit/ 子目录 + #v1 tag
  const work = join(sandbox, "tplwork");
  mkdirSync(join(work, "kit", "skills"), { recursive: true });
  writeFileSync(join(work, "kit", "template.json"), JSON.stringify({ version: 1, name: "git-kit", overlay: ["skills"] }));
  writeFileSync(join(work, "kit", "skills", "git-skill.md"), "# git skill\n");
  const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  git(work, "init", "-q");
  git(work, "add", "-A");
  git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "kit");
  git(work, "tag", "v1");
  const bare = join(sandbox, "tpl.git");
  git(sandbox, "clone", "-q", "--bare", work, bare);

  const dir2 = join(sandbox, "kit-git");
  const r2 = create(dir2, ["--template", `${bare}/kit#v1`]);
  ok(r2.status === 0 && readFileSync(join(dir2, "skills", "git-skill.md"), "utf8") === "# git skill\n", `本地 Git 裸仓模板(#ref + 子目录)叠加成功(${(r2.stderr || "").trim().slice(0, 80)})`);

  // 不残留模板 .git(根 .git 是 create 自己建的仓;子树里不许再有)
  const nested = [];
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name === ".git") {
        nested.push(join(d, ent.name));
        continue;
      }
      walk(join(d, ent.name));
    }
  };
  walk(join(dir2, "skills"));
  walk(join(dir2, "config"));
  ok(nested.length === 0 && existsSync(join(dir2, ".git")), "模板 .git 剥离(create 自建仓不受影响)");
}

// ---- ⑤ 安全负向:全部 fail-closed,不留脏文件 ----
const mkTpl = (name, contract, files, link) => {
  const dir = join(sandbox, `bad-${name}`);
  mkdirSync(join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, "skills"), { recursive: true });
  writeFileSync(join(dir, "template.json"), JSON.stringify(contract));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  if (link) symlinkSync(link.to, join(dir, link.rel));
  return dir;
};
const expectReject = (name, tpl, needle) => {
  const dir = join(sandbox, `neg-${name}`);
  const r = create(dir, ["--template", tpl]);
  ok(r.status !== 0, `${name} 模板 fail-closed 拒绝`);
  // 零脏文件:拒绝发生在任何写盘之前——目标目录要么不存在,要么是空的。
  ok(!existsSync(join(dir, "cospi.json")) && (!existsSync(dir) || readdirSync(dir).length === 0), `${name} 拒绝后零脏文件`);
  if (needle) ok(((r.stderr || "") + (r.stdout || "")).includes(needle), `${name} 拒因可读(${needle})`);
};

expectReject("sensitive", mkTpl("sensitive", { version: 1, name: "bad", overlay: ["config"] }, { "config/.env": "SECRET=1\n" }), "敏感文件");
expectReject("plaintext", mkTpl("plaintext", { version: 1, name: "bad", overlay: ["config"] }, { "config/token.json": '{"token": "sk-live-abcdef123456"}\n' }), "明文密钥");
expectReject("dotdot", mkTpl("dotdot", { version: 1, name: "bad", overlay: ["../escape"] }, {}), "overlay 目录不合法");
expectReject("symlink", mkTpl("symlink", { version: 1, name: "bad", overlay: ["skills"] }, {}, { rel: "skills/evil.md", to: join(sandbox, "outside.md") }), "符号链接");
expectReject("hook", mkTpl("hook", { version: 1, name: "bad", overlay: ["skills"] }, { ".githooks/pre-commit": "#!/bin/sh\nexit 0\n" }), "githooks/pre-commit");

// ---- ⑥ 权限一致性(issue#53/#54):内置插件离线期望表(不依赖外网);marketplace 在线交叉核对软跳过 ----
{
  // 内置插件最小必需权限=plugins/*.ts 实际调用面(every→cron,knowledge.*→knowledge,onEvent→events,http/effect/submit 同名)。
  // issue#63 主仓插件面收缩后,内置只剩 console/webapp(cfworker 不进 kits);其余已在 marketplace(由在线软交叉核对覆盖)。
  const BUILTIN_REQUIRED = {
    console: ["channel"],
    webapp: ["channel", "http"],
  };
  const bad = [];
  for (const kit of ["personal", "team"]) {
    const c = readJson(join("packages/cli/templates/kits", kit, "template.json"));
    for (const p of c.plugins ?? []) {
      const need = BUILTIN_REQUIRED[p.name];
      if (!need) {
        bad.push(`${kit}/${p.name}:内置期望表缺项(新内置插件要先入表)`);
        continue;
      }
      const have = new Set(p.permissions ?? []);
      const miss = need.filter((x) => !have.has(x));
      if (miss.length) bad.push(`${kit}/${p.name}:缺 ${miss.join(",")}`);
    }
  }
  ok(bad.length === 0, `内置插件权限 ⊇ 源码必需(离线)${bad.length ? ":" + bad.join(";") : ""}`);

  // 外网 marketplace 交叉核对(增强面):拉不到=软跳过只提示,在线波动不弄红 CI。
  // COSPI_MARKETPLACE_URL 可覆写(离线演练:指到不可达地址即走软跳过分支)。
  const marketUrl = process.env.COSPI_MARKETPLACE_URL ?? "https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json";
  let mkt = null;
  try {
    const res = await fetch(marketUrl, { signal: AbortSignal.timeout(10000) });
    if (res.ok) mkt = (await res.json()).plugins ?? [];
  } catch {
    mkt = null;
  }
  if (!mkt) {
    console.log("提示:marketplace.json 拉取失败/超时,在线权限交叉核对软跳过(内置离线断言已覆盖)");
  } else {
    const byName = new Map(mkt.map((p) => [p.name, p.permissions ?? []]));
    const drift = [];
    for (const kit of ["personal", "team"]) {
      const c = readJson(join("packages/cli/templates/kits", kit, "template.json"));
      for (const p of c.marketPlugins ?? []) {
        const want = byName.get(p.name);
        if (!want) {
          drift.push(`${kit}/${p.name}:marketplace 无此条目`);
          continue;
        }
        const have = new Set(p.permissions ?? []);
        const miss = want.filter((x) => !have.has(x));
        if (miss.length) drift.push(`${kit}/${p.name}:缺 ${miss.join(",")}`);
      }
      for (const ch of c.channelChoices ?? []) {
        const name = typeof ch === "string" ? ch : ch.name;
        const want = byName.get(name);
        if (!want) continue; // 内置渠道(qqbot/feishu)不在 marketplace,按插件源码声明
        const have = new Set(typeof ch === "string" ? ["channel"] : ch.permissions ?? ["channel"]);
        const miss = want.filter((x) => !have.has(x));
        if (miss.length) drift.push(`${kit}/渠道${name}:缺 ${miss.join(",")}`);
      }
    }
    ok(drift.length === 0, `模板权限 ⊇ marketplace 声明(在线核对)${drift.length ? ":" + drift.join(";") : ""}`);
    ok(byName.has("node-sync") && byName.has("agent-mesh-hub") && byName.has("agent-mesh-node"), "多机插件(node-sync/agent-mesh)已在 marketplace 落地");
  }
}

// ---- ⑦ subdir 越界:不逃出克隆目录(issue#53) ----
{
  for (const [name, spec, needle] of [
    ["dotdot", "github:cospi-agent/templates/../../etc", "subdir 不合法"],
    ["abs", "https://host.example/x.git//etc/passwd", "subdir 不合法"],
    ["win", "github:o/r/..\\..\\x", "subdir 不合法"],
  ]) {
    const r = create(join(sandbox, `sub-${name}`), ["--template", spec]);
    ok(r.status !== 0 && ((r.stderr || "") + (r.stdout || "")).includes(needle), `subdir 越界被拒(${spec})`);
    ok(!existsSync(join(sandbox, `sub-${name}`, "cospi.json")), "越界拒绝零脏文件");
  }
}

// ---- ⑧ registry 超时:清晰错误不挂死(issue#53) ----
{
  const srv = createServer(() => {
    /* 收下不回:模拟挂死的索引服务 */
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [cli, "create", join(sandbox, "neg-reg"), "--no-install", "--template", "some-registry-kit"], {
    encoding: "utf8",
    env: { ...process.env, COSPI_HOME: "", COSPI_TEMPLATES_URL: `http://127.0.0.1:${port}/templates.json`, COSPI_TEMPLATES_TIMEOUT_MS: "500" },
  });
  srv.close();
  const out = (r.stderr || "") + (r.stdout || "");
  ok(r.status !== 0 && out.includes("拉取失败") && out.includes("超时"), `registry 索引超时给清晰错误(${out.trim().split("\n").pop()})`);
  ok(Date.now() - t0 < 8000, "超时快速返回不挂死(500ms 闸)");
}

// ---- ⑨ 官方模板仓短名解析:索引 → 裸仓克隆 → 叠加,全程离线(issue#57) ----
{
  const work = join(sandbox, "regwork");
  mkdirSync(join(work, "kit", "skills"), { recursive: true });
  writeFileSync(join(work, "kit", "template.json"), JSON.stringify({ version: 1, name: "ops-lite", overlay: ["skills"] }));
  writeFileSync(join(work, "kit", "skills", "ops-skill.md"), "# ops-lite\n");
  const git2 = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  git2(work, "init", "-q");
  git2(work, "add", "-A");
  git2(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "kit");
  git2(work, "tag", "v1");
  const bare = join(sandbox, "reg.git");
  git2(sandbox, "clone", "-q", "--bare", work, bare);
  const idxSrv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ templates: { "ops-lite": { repo: `file://${bare}`, ref: "v1", subdir: "kit" } } }));
  });
  await new Promise((r) => idxSrv.listen(0, "127.0.0.1", r));
  const dir = join(sandbox, "kit-registry");
  // 必须异步 spawn:同进程的静态索引服务要能在 CLI 拉取时应答(spawnSync 会阻塞事件循环)。
  const run = (args, env) =>
    new Promise((res) => {
      const p = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      p.stderr.on("data", (c) => (out += c));
      p.on("exit", (code) => res({ status: code, out }));
    });
  const r = await run([cli, "create", dir, "--no-install", "--template", "ops-lite"], {
    ...process.env, COSPI_HOME: "", COSPI_TEMPLATES_URL: `http://127.0.0.1:${idxSrv.address().port}/templates.json`, COSPI_TEMPLATES_TIMEOUT_MS: "5000",
  });
  idxSrv.close();
  ok(r.status === 0 && readFileSync(join(dir, "skills", "ops-skill.md"), "utf8") === "# ops-lite\n", `官方短名 → 索引 → 裸仓(#v1/kit)拉取叠加(${r.out.trim().slice(0, 80)})`);
  const a = await run([cli, "audit"], { ...process.env, COSPI_HOME: dir });
  ok(a.status === 0, `短名生成产物通过 cospi audit(${a.out.trim().split("\n").pop()})`);
}

// ---- ⑩ skillChoices 名称合法且 ⊆ 已发布 skills.json(issue#66;离线软跳过) ----
{
  const bad = [];
  const names = [];
  for (const kit of ["personal", "team"]) {
    const c = readJson(join("packages/cli/templates/kits", kit, "template.json"));
    for (const sk of c.skillChoices ?? []) {
      names.push(sk.name);
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(sk.name)) bad.push(`${kit}/${sk.name}`);
    }
  }
  ok(bad.length === 0, `skillChoices 扁平名合法${bad.length ? ":" + bad.join(",") : ""}`);
  let pub = null;
  try {
    const res = await fetch("https://raw.githubusercontent.com/cospi-agent/skills/main/skills.json", { signal: AbortSignal.timeout(8000) });
    if (res.ok) pub = new Set(((await res.json()).skills ?? []).map((x) => x.name));
  } catch {
    pub = null;
  }
  if (pub) {
    const unknown = names.filter((n) => !pub.has(n));
    ok(unknown.length === 0, `skillChoices ⊆ 已发布 skills.json${unknown.length ? ":未发布=" + unknown.join(",") : ""}`);
  } else {
    console.log("提示:skills.json 拉取失败,发布一致性软跳过");
  }
}

rmSync(sandbox, { recursive: true, force: true });
if (fails) {
  console.error(`template-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("template-test: 内置三套/团队骨架/选择面分流/git 叠加/安全负向 ✓");
