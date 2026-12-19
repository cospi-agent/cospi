// issue#150 验收:面板「技能」tab 数据面(/panel/skills + 市场 + 安装)与单一真源链。零网络:本地 git 市场 + 本地静态索引。
//   ① 空态有解释;老技能(无 env 声明)列 env:[];带声明技能列键名+必填+secret+设/未设;
//   ② 零明文:设入值后清单响应 JSON 不含值也不含尾 4 位;skill 声明的 secret key 经 /panel/env 写后打码(hint 全掩);
//   ③ 权限:非 admin 写 403(安装/设 env 都不行,且零落盘);清单按票面 .can 过滤(scope 档位有牙,不是恒全开);市场浏览非 panel/admin 403;
//   ④ 市场:搜索/分类过滤 + installed/updatable 标记;拉取失败 → 空 entries + error 解释;
//   ⑤ 安装/更新/卸载走 skillstore 同管线:安全闸拒坏声明零残留;装成功立即可见(装后重建目录 → .can 放行);remove 删除未改文件;
//   ⑥ 与 CLI 同源:面板装的技能 `main.ts skill list` 读得到同一份 lock。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { Grants, ResourceResolver, loadResources, openEngine, setPrincipal } from "../packages/core/src/index.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import { makePanelSkills } from "../packages/cli/src/skillspanel.ts";

const cli = resolve("packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "panel-skills-test-"));
let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

// 市场夹具:本地 git 仓 + 本地静态索引(同 skill-store-test 配方)。
const market = join(sandbox, "market");
const put = (name, rel, text) => {
  mkdirSync(join(market, "skills", name, rel, ".."), { recursive: true });
  writeFileSync(join(market, "skills", name, rel), text);
};
put("env-skill", "SKILL.md", "---\nname: env-skill\ndescription: 带 env 声明\ncategory: devtools\nenv:\n  - name: SOME_API_KEY\n    required: true\n    secret: true\n    desc: \"去申请\"\n  - name: OPTIONAL_FLAG\n    required: false\n---\n# env\n");
put("no-env-skill", "SKILL.md", "---\nname: no-env-skill\ndescription: 老技能无声明\ncategory: devtools\n---\n# plain\n");
put("bad-env", "SKILL.md", "---\nname: bad-env\ndescription: 坏声明\ncategory: devtools\nenv:\n  - {name: BROKEN_ONE, required: yes}\n  - name: BAD-TWO\n    scope: shared\n---\n# bad\n");
put("admin-only", "SKILL.md", "---\nname: admin-only\ndescription: 仅 admin 档\ncategory: devtools\nscope: admin\n---\n# admin\n");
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
const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
git(market, "init", "-q");
git(market, "add", "-A");
git(market, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "skills");
git(market, "tag", "v1");
const bare = join(sandbox, "market.git");
git(sandbox, "clone", "-q", "--bare", market, bare);
const entry = (name, extra = {}) => ({ name, version: "1.0.0", path: `skills/${name}`, sha256: dirHash(join(market, "skills", name)), repo: `file://${bare}`, ref: "v1", category: "devtools", ...extra });
let indexSkills = [entry("env-skill"), entry("no-env-skill"), entry("bad-env"), entry("admin-only")];
const idxSrv = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ name: "test skills", skills: indexSkills }));
});
await new Promise((r) => idxSrv.listen(0, "127.0.0.1", r));
const idxUrl = `http://127.0.0.1:${idxSrv.address().port}/skills.json`;

// 面板真链:openEngine + 与 worker 同一把 resolver(+ public 基线让 .can 可放行)+ provider 注入。
const home = join(sandbox, "home");
mkdirSync(home, { recursive: true });
const engine = openEngine(home);
const grants = new Grants(engine.db, { defaultPolicy: "public" });
grants.syncCatalog(loadResources(home).all);
const resolver = new ResourceResolver(grants);
const provider = makePanelSkills({ resolver, grants, indexUrl: () => idxUrl });
const panel = mountPanel(engine, { skills: provider });
const ADMIN = { user: "boss", scope: "admin" };
const CHAT = { user: "guest", scope: "chat" };
const PANELP = { user: "viewer", scope: "panel" };

function mockReq(method = "GET", body, principal) {
  const req = Readable.from(body !== undefined ? [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))] : []);
  req.method = method;
  req.headers = { "content-type": "application/json" };
  if (principal) setPrincipal(req, principal);
  return req;
}
function mockRes() {
  const chunks = [];
  const res = {
    chunks,
    statusCode: 0,
    headers: {},
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = { ...this.headers, ...(headers ?? {}) };
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.resolve();
    },
  };
  res.done = new Promise((r) => (res.resolve = r));
  return res;
}
async function call(method, path, opts = {}) {
  const req = mockReq(method, opts.body, opts.principal);
  const res = mockRes();
  const handled = (opts.router ?? panel)(req, res, new URL(`http://127.0.0.1${path}`));
  if (!handled) res.resolve();
  await res.done;
  const text = Buffer.concat(res.chunks).toString("utf8");
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 留给断言看 text */
  }
  return { status: res.statusCode, text, json };
}

// ① 空态有解释
{
  console.log("① 空态");
  const r = await call("GET", "/panel/skills", { principal: ADMIN });
  ok(r.status === 200 && Array.isArray(r.json?.installed) && r.json.installed.length === 0 && typeof r.json.hint === "string" && r.json.hint.length > 0, "空态:installed=[] 且 hint 有解释");
}

// ② 安装(no-env / env 声明 / admin-only)与清单形状
{
  console.log("② 安装与清单形状");
  let r = await call("POST", "/panel/skills", { body: { op: "install", name: "no-env-skill" }, principal: ADMIN });
  ok(r.status === 200 && r.json?.ok === true && Array.isArray(r.json.installed) && r.json.installed.length > 0, "admin 装 no-env-skill 成功");
  const lock = JSON.parse(readFileSync(join(home, "config", "skills.lock.json"), "utf8"));
  ok(lock["no-env-skill"] !== undefined, "lock 写入 no-env-skill");

  r = await call("POST", "/panel/skills", { body: { op: "install", name: "env-skill" }, principal: ADMIN });
  ok(r.status === 200 && r.json?.ok === true, "admin 装 env-skill 成功");
  r = await call("POST", "/panel/skills", { body: { op: "install", name: "admin-only" }, principal: ADMIN });
  ok(r.status === 200 && r.json?.ok === true, "admin 装 admin-only 成功");

  r = await call("GET", "/panel/skills", { principal: ADMIN });
  const noEnv = r.json?.installed?.find((s) => s.name === "no-env-skill");
  ok(noEnv !== undefined && Array.isArray(noEnv.env) && noEnv.env.length === 0, "老技能(无 env 声明)env:[]");
  const envRow = r.json?.installed?.find((s) => s.name === "env-skill");
  const k1 = envRow?.env?.find((e) => e.key === "SOME_API_KEY");
  const k2 = envRow?.env?.find((e) => e.key === "OPTIONAL_FLAG");
  ok(k1 !== undefined && k1.required === true && k1.secret === true && k1.set === false, "env 声明:必填+secret 键未设");
  ok(k2 !== undefined && k2.required === false && k2.secret === false && k2.set === false, "env 声明:选填键未设");
  ok(r.json?.installed?.some((s) => s.name === "admin-only"), "admin 票面可见 scope:admin 技能");
}

// ③ 设值(经 /panel/env,admin 门)+ 零明文
{
  console.log("③ 设值 + 零明文");
  // 夹具用不可能撞真值的合成品:`••••` 掩码后取的是末 4 位,断言要连这个也不许出现。
  const MASK_PROBE = "zztest-fixture-9f3a2b4c8d7e6f5a";
  const TAIL = MASK_PROBE.slice(-4);
  let r = await call("POST", "/panel/env", { body: { key: "SOME_API_KEY", value: MASK_PROBE }, principal: ADMIN });
  ok(r.status === 200 && r.json?.ok === true, "admin 经 /panel/env 设 SOME_API_KEY 成功");
  ok(!r.text.includes(MASK_PROBE) && !r.text.includes(TAIL), "写响应零明文(连尾 4 位也不给)");
  r = await call("GET", "/panel/skills", { principal: ADMIN });
  const e = r.json?.installed?.find((s) => s.name === "env-skill")?.env?.find((x) => x.key === "SOME_API_KEY");
  ok(e?.set === true, "设后清单里 set 变 true");
  ok(!r.text.includes(MASK_PROBE) && !r.text.includes(TAIL) && !r.text.includes("••••"), "清单响应 JSON 零明文/零残影");
  r = await call("GET", "/panel/env", { principal: ADMIN });
  ok(r.status === 200 && !r.text.includes(MASK_PROBE) && !r.text.includes(TAIL), "env 聚合面也不回显 secret(hint 全掩)");
}

// ④ 权限:非 admin 写 403;读面按票面 .can 过滤(scope 档位有牙)
{
  console.log("④ 权限与过滤");
  let r = await call("GET", "/panel/skills", { principal: CHAT });
  ok(r.status === 200 && Array.isArray(r.json?.installed) && r.json.installed.every((s) => s.name !== "admin-only"), "chat 票面看不到 scope:admin 技能");
  ok(r.json?.installed?.some((s) => s.name === "env-skill"), "chat 票面可见公开技能(can 放行)");
  r = await call("POST", "/panel/skills", { body: { op: "install", name: "bad-env" }, principal: CHAT });
  ok(r.status === 403, "chat 票面 POST /panel/skills → 403");
  r = await call("POST", "/panel/skills", { body: { op: "install", name: "bad-env" }, principal: PANELP });
  ok(r.status === 403, "panel 只读票面 POST /panel/skills → 403");
  ok(!existsSync(join(home, "skills", "bad-env")), "403 时零落盘");
  r = await call("POST", "/panel/env", { body: { key: "X_KEY", value: "v" }, principal: CHAT });
  ok(r.status === 403, "chat 票面 POST /panel/env → 403(设值仅 admin)");
}

// ⑤ 市场:搜索/分类/installed/updatable + 拉取失败解释
{
  console.log("⑤ 市场");
  let r = await call("GET", "/panel/skills/market", { principal: ADMIN });
  ok(r.status === 200 && Array.isArray(r.json?.entries) && r.json.entries.length === 4, "市场 4 条");
  const mEnv = r.json?.entries?.find((e) => e.name === "env-skill");
  ok(mEnv?.installed === true && mEnv.updatable === false, "已装技能 installed=true/updatable=false");
  ok(r.json?.entries?.find((e) => e.name === "bad-env")?.installed === false, "未装技能 installed=false");
  r = await call("GET", "/panel/skills/market?search=no-env", { principal: ADMIN });
  ok(r.status === 200 && r.json?.entries?.length === 1 && r.json.entries[0].name === "no-env-skill", "搜索过滤");
  r = await call("GET", "/panel/skills/market?category=knowledge", { principal: ADMIN });
  ok(r.status === 200 && r.json?.entries?.length === 0, "分类过滤");
  r = await call("GET", "/panel/skills/market", { principal: CHAT });
  ok(r.status === 403, "非 panel/admin 浏览市场 → 403");
  indexSkills = indexSkills.map((e) => (e.name === "env-skill" ? { ...e, sha256: "f".repeat(64) } : e));
  r = await call("GET", "/panel/skills/market", { principal: ADMIN });
  const up = r.json?.entries?.find((e) => e.name === "env-skill");
  ok(up?.installed === false && up?.updatable === true, "索引 sha 变了 → updatable=true");
}

// ⑥ 安全闸:坏 env 声明拒装零残留
{
  console.log("⑥ 安全闸");
  const r = await call("POST", "/panel/skills", { body: { op: "install", name: "bad-env" }, principal: ADMIN });
  ok(r.status === 422 && r.json?.ok === false && String(r.json?.error ?? "").includes("安全闸"), "坏 env 声明被安全闸拒装(422)");
  ok(!existsSync(join(home, "skills", "bad-env")), "拒装零残留");
}

// ⑦ remove:删除未改文件;清单即时更新
{
  console.log("⑦ remove");
  let r = await call("POST", "/panel/skills", { body: { op: "remove", name: "no-env-skill" }, principal: ADMIN });
  ok(r.status === 200 && r.json?.ok === true && Array.isArray(r.json.removed) && r.json.removed.length > 0, "remove 删除成功");
  r = await call("GET", "/panel/skills", { principal: ADMIN });
  ok(!r.json?.installed?.some((s) => s.name === "no-env-skill"), "remove 后清单不再出现");
}

// ⑧ 与 CLI 同源:面板装出的 lock 被 `cospi skill list` 读到
// ⑩ 授权面(双闸 AND 的牙齿):defaultPolicy=deny 时,没 grant 的技能对 chat 不可见;面板发权→立刻可见;撤回→立刻再不可见。
//     反例:未登记技能不发悬空 grant;`*`/`legacy:` 白名单拒;chat 写授权 403 且零落库(不能自抬)。
{
  console.log("⑩ grant 面");
  const home2 = join(sandbox, "home2");
  mkdirSync(join(home2, "skills", "env-skill"), { recursive: true });
  writeFileSync(join(home2, "skills", "env-skill", "SKILL.md"), "---\nname: env-skill\ndescription: deny 夹具\ncategory: devtools\n---\n# deny\n");
  const engine2 = openEngine(home2);
  const grants2 = new Grants(engine2.db, { defaultPolicy: "deny" });
  grants2.syncCatalog(loadResources(home2).all);
  const resolver2 = new ResourceResolver(grants2);
  const provider2 = makePanelSkills({ resolver: resolver2, grants: grants2, indexUrl: () => idxUrl });
  const panel2 = mountPanel(engine2, { skills: provider2 });
  let r = await call("GET", "/panel/skills", { principal: CHAT, router: panel2 });
  ok(r.status === 200 && r.json.installed.length === 0 && r.text.includes("当前票面看不到"), "deny 下无 grant:chat 看不见,且解释为什么看不见");
  r = await call("GET", "/panel/skills", { principal: ADMIN, router: panel2 });
  ok(r.status === 200 && r.json?.installed?.length === 0 && r.text.includes("当前票面看不到"), "deny 默认且无 grant:admin 同口径也看不见(双闸 AND,非恒全开)");
  r = await call("POST", "/panel/skills", { body: { op: "grant-add", name: "ghost-skill", subject: "guest" }, principal: ADMIN, router: panel2 });
  ok(r.status === 404 && grants2.grants().length === 0, "未登记技能不发悬空 grant(404,零落库)");
  r = await call("POST", "/panel/skills", { body: { op: "grant-add", name: "env-skill", subject: "*" }, principal: ADMIN, router: panel2 });
  ok(r.status === 400 && grants2.grants().length === 0, "「*」通配被白名单拒(撤销 default deny 的后门不在这)");
  r = await call("POST", "/panel/skills", { body: { op: "grant-add", name: "env-skill", subject: "legacy:root" }, principal: ADMIN, router: panel2 });
  ok(r.status === 400 && grants2.grants().length === 0, "「legacy:」自报链不再发权");
  r = await call("POST", "/panel/skills", { body: { op: "grant-add", name: "env-skill", subject: "evil" }, principal: CHAT, router: panel2 });
  ok(r.status === 403 && grants2.grants().length === 0, "chat 票面写授权 403 且零落库(不能自抬)");
  r = await call("POST", "/panel/skills", { body: { op: "grant-add", name: "env-skill", subject: "boss", level: "use" }, principal: ADMIN, router: panel2 });
  ok(r.status === 200 && r.json?.ok === true && grants2.grants().some((g) => g.subject === "person:boss" && g.resource_id === "skill:env-skill/SKILL" && g.level === "use"), "面板授权写进 resource_grant 真源(裸名→person:boss,键=skill:<id>)");
  r = await call("GET", "/panel/skills", { principal: ADMIN, router: panel2 });
  const rowB = r.json?.installed?.find((s) => s.name === "env-skill");
  ok(rowB !== undefined && Array.isArray(rowB.grants) && rowB.grants.some((g) => g.subject === "person:boss" && g.level === "use"), "授权覆盖进清单响应(可视化的数据源)");
  r = await call("POST", "/panel/skills", { body: { op: "grant-add", name: "env-skill", subject: "guest", level: "use" }, principal: ADMIN, router: panel2 });
  ok(r.status === 200 && r.json?.ok === true && grants2.grants().some((g) => g.subject === "person:guest"), "给 chat 个人发权(guest→use)");
  r = await call("GET", "/panel/skills", { principal: CHAT, router: panel2 });
  ok(r.json?.installed?.some((s) => s.name === "env-skill"), "grant 后 chat 立刻可见(use 满足 read,与 worker 同一把 resolver)");
  r = await call("POST", "/panel/skills", { body: { op: "grant-remove", name: "env-skill", subject: "guest" }, principal: ADMIN, router: panel2 });
  ok(r.status === 200 && r.json?.ok === true && !grants2.grants().some((g) => g.subject === "person:guest"), "撤权即删 grant");
  r = await call("GET", "/panel/skills", { principal: CHAT, router: panel2 });
  ok(r.json.installed.length === 0, "撤回后 chat 立刻不可见(收紧即时)");
}

{
  console.log("⑧ CLI 同源");
  const out = spawnSync(process.execPath, [cli, "skill", "list"], { env: { ...process.env, COSPI_HOME: home }, encoding: "utf8", timeout: 120_000 });
  ok(out.status === 0 && (out.stdout + out.stderr).includes("env-skill"), "`cospi skill list` 读到面板装的 env-skill(同源同 lock)");
}

// ⑨ 市场拉取失败:空 entries + error 有解释
{
  console.log("⑨ 市场失败");
  await new Promise((res) => {
    idxSrv.close(res);
    idxSrv.closeAllConnections?.();
  });
  const r = await call("GET", "/panel/skills/market", { principal: ADMIN });
  ok(r.status === 200 && Array.isArray(r.json?.entries) && r.json.entries.length === 0 && typeof r.json.error === "string" && r.json.error.length > 0, "拉取失败:空 entries + error 解释");
}

rmSync(sandbox, { recursive: true, force: true });
if (failures > 0) {
  console.error(`panel-skills-test: FAIL(${failures} 项)`);
  process.exit(1);
}
console.log("panel-skills-test: OK");
