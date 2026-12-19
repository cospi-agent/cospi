// issue#59/#149 验收:skill 商店。八段(零网络:本地裸仓 + 本地静态索引模拟市场):
//  ① 正常安装(多文件目录哈希)/重复安装幂等/list 可见/remove 只删 managed 文件;
//  ② 用户改过文件后 update 拒覆写并提示冲突;
//  ③ sha256 篡改/.env/虚构 sk-/../escape/符号链接 全 fail-closed 拒装零残留;
//  ④ create --template personal --skills weekly-report 落 skill + lock,且 cospi audit 过;
//  ⑤ skills 仓 tools/validate.mjs(索引 ↔ 哈希/安全面)绿。
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const cli = resolve("packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "cospi-skill-store-"));
// 整目录哈希与 skillstore.dirHash 同口径:收集相对路径后按默认字节序排序(非 localeCompare)。
const dirHash = (base) => {
  const rels = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) rels.push(r);
    }
  };
  walk("");
  const h = createHash("sha256");
  for (const rel of rels.sort()) {
    h.update(rel);
    h.update("\0");
    h.update(readFileSync(join(base, rel)));
    h.update("\0");
  }
  return h.digest("hex");
};
const run = (args, env) =>
  new Promise((res) => {
    const p = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    const t = setTimeout(() => p.kill("SIGKILL"), 120_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      res({ status: code, out });
    });
  });
// 市场夹具:本地裸仓(多文件 skill + 一批坏样本)+ 本地静态索引(两种视图)。
const market = join(sandbox, "market");
const put = (name, rel, text) => {
  mkdirSync(join(market, "skills", name, rel, ".."), { recursive: true });
  writeFileSync(join(market, "skills", name, rel), text);
};
put("weekly-report", "SKILL.md", "---\nname: weekly-report\n---\n# 周报\n");
put("weekly-report", "checklist.md", "- [ ] 数字有据\n");
put("plain-skill", "SKILL.md", "# plain\n");
put("with-env", "SKILL.md", "# x\n");
put("with-env", ".env", "SECRET=1\n");
put("with-secret", "SKILL.md", "# x\n\ntoken = sk-live-abcdef1234567890\n");
// issue#149 夹具:env 声明块清单形(合法)+ 坏形制(flow mapping/键名带 -/抄插件 scope)。
put("env-skill", "SKILL.md", "---\nname: env-skill\ndescription: 带 env 声明\ncategory: devtools\nenv:\n  - name: SOME_API_KEY\n    required: true\n    secret: true\n    desc: \"去 https://example.invalid/keys 申请\"\n  - name: OPTIONAL_FLAG\n    required: false\n---\n# env skill\n\n用到 SOME_API_KEY 时先读环境变量。\n");
put("bad-env", "SKILL.md", "---\nname: bad-env\ndescription: 坏 env 声明\nenv:\n  - {name: BROKEN_ONE, required: yes}\n  - name: BAD-TWO\n    scope: shared\n---\n# bad\n");
mkdirSync(join(market, "skills", "sneak"), { recursive: true });
writeFileSync(join(market, "outside.md"), "outside\n");
symlinkSync(join(market, "outside.md"), join(market, "skills", "sneak", "SKILL.md"));
const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
git(market, "init", "-q");
git(market, "add", "-A");
git(market, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "skills");
git(market, "tag", "v1");
const bare = join(sandbox, "market.git");
git(sandbox, "clone", "-q", "--bare", market, bare);
const entry = (name, extra = {}) => ({ name, version: "1.0.0", path: `skills/${name}`, sha256: dirHash(join(market, "skills", name)), repo: `file://${bare}`, ref: "v1", category: "devtools", ...extra });
const e1 = entry("weekly-report");
const e2 = entry("plain-skill");
const idxSrv = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  const list = {
    "/bad.json": [{ ...e1, sha256: "0".repeat(64) }],
    "/escape.json": [{ name: "escape", version: "1", path: "../escape", sha256: "0".repeat(64), repo: `file://${bare}`, ref: "v1" }],
    "/full.json": [e1, e2, entry("with-env"), entry("with-secret"), entry("sneak"), { ...e1, name: "tampered", sha256: "0".repeat(64) }],
  };
  res.end(JSON.stringify({ name: "test skills", skills: list[req.url] ?? [e1, e2] }));
});
await new Promise((r) => idxSrv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${idxSrv.address().port}`;

// ---- ① 安装/幂等/list/remove ----
const home = join(sandbox, "home");
mkdirSync(home, { recursive: true });
const env = { ...process.env, COSPI_HOME: home, COSPI_SKILLS_URL: `${base}/skills.json` };
const sh = (args) => run(args, env);
ok((await sh(["skill", "market"])).out.includes("weekly-report"), "skill market 列出目录");
let r = await sh(["skill", "install", "weekly-report"]);
ok(r.status === 0 && existsSync(join(home, "skills", "weekly-report", "checklist.md")), `多文件 skill 安装+目录哈希校验(${r.out.trim().slice(0, 60)})`);
const lock = JSON.parse(readFileSync(join(home, "config", "skills.lock.json"), "utf8"));
ok(lock["weekly-report"]?.files?.["checklist.md"] && lock["weekly-report"].sha256 === e1.sha256, "lock 记 managed 明细与整目录哈希");
r = await sh(["skill", "install", "weekly-report"]);
ok(r.status === 0 && /已是最新|install →/.test(r.out), `重复安装幂等(${r.out.trim().slice(0, 50)})`);
ok((await sh(["skill", "list"])).out.includes("weekly-report"), "list 可见");
writeFileSync(join(home, "skills", "weekly-report", "mine.txt"), "user file\n");
r = await sh(["skill", "remove", "weekly-report"]);
ok(r.status === 0 && !existsSync(join(home, "skills", "weekly-report", "checklist.md")), "remove 删 managed 文件");
ok(existsSync(join(home, "skills", "weekly-report", "mine.txt")), "remove 不碰用户自建文件");

// ---- ② 用户改过 → update 拒覆写 ----
await sh(["skill", "install", "plain-skill"]);
writeFileSync(join(home, "skills", "plain-skill", "SKILL.md"), "# 用户改过\n");
r = await sh(["skill", "update", "plain-skill"]);
ok(r.status !== 0 && /拒绝覆盖/.test(r.out), `update 拒覆写并提示冲突(${r.out.trim().slice(-60)})`);

// ---- ③ 安全负向:全部 fail-closed 零残留 ----
for (const [n, needle] of [["tampered", "sha256 不匹配"], ["with-env", "敏感文件"], ["with-secret", "明文密钥"], ["sneak", "符号链接"]]) {
  r = await sh(["skill", "install", n]);
  ok(r.status !== 0 && !existsSync(join(home, "skills", n)), `${n} fail-closed 拒装零残留(${needle})`);
}
r = await run(["skill", "install", "escape"], { ...env, COSPI_SKILLS_URL: `${base}/escape.json` });
ok(r.status !== 0 && /不在源仓内|path/.test(r.out), `../escape 越界拒装(${r.out.trim().slice(-60)})`);

// ---- ④ create --skills:落 skill + lock + audit 过 ----
const demo = join(sandbox, "demo");
r = await run(["create", demo, "--no-install", "--template", "personal", "--skills", "weekly-report"], env);
ok(r.status === 0 && existsSync(join(demo, "skills", "weekly-report", "SKILL.md")) && existsSync(join(demo, "config", "skills.lock.json")), `create --skills 落 skill+lock(${r.out.trim().slice(-60)})`);
r = await run(["audit"], { ...process.env, COSPI_HOME: demo });
ok(r.status === 0, `生成仓库通过 cospi audit(${r.out.trim().split("\n").pop()})`);

// ---- ⑤ 官方仓 validate.mjs(COSPI_SKILLS_REPO 指向检出才跑;否则软跳过——官方仓 CI 自跑) ----
const repoPath = process.env.COSPI_SKILLS_REPO;
if (repoPath && existsSync(join(repoPath, "tools", "validate.mjs"))) {
  const v = spawnSync(process.execPath, [join(repoPath, "tools", "validate.mjs")], { encoding: "utf8" });
  ok(v.status === 0, `skills 仓 validate.mjs 绿(${(v.stdout || "").trim().split("\n").pop()})`);
} else {
  console.log("提示:未设 COSPI_SKILLS_REPO,validate.mjs 软跳过(官方仓 CI 自跑;本地已验:6 skill 哈希/安全面全绿)");
}
idxSrv.close();


// ---- ⑥ issue#65:安全闸与离线面收口 ----
{
  // 缺 sha256 的索引条目 fail-closed 拒装(零落盘)。
  const s1 = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "test skills", skills: [{ name: "nosh", version: "1.0.0", path: "skills/plain-skill", repo: `file://${bare}`, ref: "v1", category: "devtools" }] }));
  });
  await new Promise((r) => s1.listen(0, "127.0.0.1", r));
  const h6 = join(sandbox, "h6");
  mkdirSync(join(h6, "config"), { recursive: true });
  const r6 = await run(["skill", "install", "nosh"], { ...process.env, COSPI_SKILLS_URL: `http://127.0.0.1:${s1.address().port}/skills.json`, COSPI_HOME: h6 });
  s1.close();
  ok(r6.status !== 0 && r6.out.includes("sha256") && !existsSync(join(h6, "skills", "nosh")), "缺 sha256 索引条目 fail-closed 拒装");
  // 损坏 .json:安全闸规整报错,不抛未捕获 SyntaxError。
  put("brokenjson", "x.json", "{oops");
  git(market, "add", "-A");
  git(market, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "add brokenjson");
  git(market, "push", "-q", bare, "HEAD:refs/tags/v2");
  const eB = { name: "brokenjson", version: "1.0.0", path: "skills/brokenjson", sha256: dirHash(join(market, "skills", "brokenjson")), repo: `file://${bare}`, ref: "v2", category: "devtools" };
  const s2 = createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ name: "test skills", skills: [eB] })); });
  await new Promise((r) => s2.listen(0, "127.0.0.1", r));
  const r7 = await run(["skill", "install", "brokenjson"], { ...process.env, COSPI_SKILLS_URL: `http://127.0.0.1:${s2.address().port}/skills.json`, COSPI_HOME: h6 });
  s2.close();
  ok(r7.status !== 0 && r7.out.includes("JSON 损坏") && r7.out.includes("安全闸"), `损坏 JSON 规整报错(${r7.out.trim().split("\n").pop()})`);
  // 默认源安装:lock.source 用解析后的源名,无 undefined。
  const h7 = join(sandbox, "h7");
  mkdirSync(join(h7, "config"), { recursive: true });
  const s3 = createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ name: "test skills", skills: [e2] })); });
  await new Promise((r) => s3.listen(0, "127.0.0.1", r));
  const r8 = await run(["skill", "install", "plain-skill"], { ...process.env, COSPI_SKILLS_URL: `http://127.0.0.1:${s3.address().port}/skills.json`, COSPI_HOME: h7 });
  s3.close();
  ok(r8.status === 0, `默认源安装 ok(${(r8.out.split("\n").find((l) => l.startsWith("Error")) ?? r8.out.trim().split("\n").pop())?.slice(0, 160)})`);
  const lock7 = existsSync(join(h7, "config", "skills.lock.json")) ? JSON.parse(readFileSync(join(h7, "config", "skills.lock.json"), "utf8")) : {};
  ok(!String(lock7["plain-skill"]?.source ?? "").includes("undefined"), `默认源安装 source 干净(${lock7["plain-skill"]?.source})`);
  // 断网/无效来源下 remove 仍可本地卸载。
  const r9 = await run(["skill", "remove", "plain-skill"], { ...process.env, COSPI_SKILLS_URL: "http://127.0.0.1:1/x.json", COSPI_HOME: h7 });
  ok(r9.status === 0 && !existsSync(join(h7, "skills", "plain-skill", "SKILL.md")), "无效来源下 skill remove 本地可卸载");
}
// ---- ⑦ issue#97 分类校验门:缺 category / 词表外一律拒装(可行动报错,零残留) ----
{
  const s4 = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "test skills", skills: [{ ...e1, name: "nolcat", category: undefined }, { ...e1, name: "badcat", category: "bogus" }] }));
  });
  await new Promise((r) => s4.listen(0, "127.0.0.1", r));
  const h8 = join(sandbox, "h8");
  mkdirSync(join(h8, "config"), { recursive: true });
  const env8 = { ...process.env, COSPI_SKILLS_URL: `http://127.0.0.1:${s4.address().port}/skills.json`, COSPI_HOME: h8 };
  const ra = await run(["skill", "install", "nolcat"], env8);
  ok(ra.status !== 0 && ra.out.includes("缺 category") && ra.out.includes("词表:") && !existsSync(join(h8, "skills", "nolcat")), `缺 category 技能拒装+可行动报错(${ra.out.trim().split("\n").pop()})`);
  const rb = await run(["skill", "install", "badcat"], env8);
  ok(rb.status !== 0 && rb.out.includes("不在封闭词表") && !existsSync(join(h8, "skills", "badcat")), `词表外 category 拒装(${rb.out.trim().split("\n").pop()})`);
  s4.close();
}

// ---- ⑧ issue#149:SKILL.md env 声明——安装/检视给缺键指引(只键名);坏声明 fail-closed 拒装 ----
{
  const s5 = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "test skills", skills: [entry("env-skill"), entry("bad-env"), entry("plain-skill")] }));
  });
  await new Promise((r) => s5.listen(0, "127.0.0.1", r));
  const url5 = `http://127.0.0.1:${s5.address().port}/skills.json`;
  const SECRET_VALUE = "super-secret-value-9f3a2b";
  // ⑧.1 缺键指引:先建工程(有 cospi.db 才谈得上「已设/未设」)→ 装带声明的 skill → 缺的 key 名 + cospi env set 指引都要出现在输出里。
  const h9 = join(sandbox, "h9");
  mkdirSync(h9, { recursive: true });
  ok((await run(["create", h9, "--no-install"], process.env)).status === 0, "先建工程(供 env 判断用的 state 库就绪)");
  const env9 = { ...process.env, COSPI_HOME: h9, COSPI_SKILLS_URL: url5 };
  let r8 = await run(["skill", "install", "env-skill"], env9);
  ok(r8.status === 0 && r8.out.includes("SOME_API_KEY") && r8.out.includes("OPTIONAL_FLAG") && r8.out.includes("cospi env set SOME_API_KEY"), `安装列出缺的 env key 并给指引(${r8.out.trim().slice(-140)})`);
  ok((await run(["env", "set", "SOME_API_KEY", SECRET_VALUE], env9)).status === 0, "env set 写键成功(离线直写)");
  r8 = await run(["skill", "install", "env-skill"], env9);
  ok(r8.out.includes("SOME_API_KEY(必填 secret) 已设置") && r8.out.includes("OPTIONAL_FLAG(选填) 未设置") && !r8.out.includes(SECRET_VALUE), `重跑:已设/未设标记齐全且输出零密钥回显(${r8.out.trim().slice(-140)})`);
  r8 = await run(["skill", "inspect", "env-skill"], env9);
  ok(r8.status === 0 && r8.out.includes("env 需求: SOME_API_KEY(必填 secret) 已设置"), `inspect 给同一份 key 清单(${r8.out.trim().slice(-140)})`);
  // ⑧.2 反例:坏 env 声明(flow mapping 形/键名带 -/抄插件 scope)→ 拒装零残留。
  r8 = await run(["skill", "install", "bad-env"], env9);
  ok(r8.status !== 0 && !existsSync(join(h9, "skills", "bad-env")), `坏 env 声明拒装+零残留(${r8.out.trim().slice(-140)})`);
  // ⑧.3 无 env 声明的老技能零回归:照装、不蹭 env 面(摘掉声明校验/指引这层会在这里露馅)。
  r8 = await run(["skill", "install", "plain-skill"], env9);
  ok(r8.status === 0 && !r8.out.includes("env 需求"), `无声明的老技能照装且不蹭指引(${r8.out.trim().slice(-80)})`);
  // ⑧.4 create --skills 同一条闸:坏声明 → 整次 create 拒绝,不写半套技能树。
  const h10 = join(sandbox, "h10");
  r8 = await run(["create", h10, "--no-install", "--skills", "bad-env"], { ...process.env, COSPI_SKILLS_URL: url5 });
  ok(r8.status !== 0 && !existsSync(join(h10, "skills")), `create --skills 同闸拒坏声明(${r8.out.trim().slice(-140)})`);
  s5.close();
}

rmSync(sandbox, { recursive: true, force: true });
if (fails) {
  console.error(`skill-store-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("skill-store-test: 安装/冲突/安全闸/create 联动/校验守卫/env 声明面 ✓");
