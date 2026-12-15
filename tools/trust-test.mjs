// P0-1/P0-3/P0-5 信任面验收:
//   P0-1 运行根发现:create 建在哪根在哪(子目录同根 / COSPI_HOME 绝对覆写 / 兼容 .cospi);create 种子放行基线。
//   P0-3 归因出身:具名票面强制(自报作废)/ legacy 自报照旧+留痕 / claim executor 票面优先 /
//        租约所有权(report/heartbeat 403+留痕)/ claimBind 本人限定。
//   P0-5 worker 票面:admin 面拒(即使在场)、任务面放;计划段工具物理封(pi defaultTools 只读收窄 +
//        tool_history 越权兜底拒记)。全程隔离(临时目录),CI 常跑。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Grants, openDb } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { READONLY_TOOLS, writeAgentDir } from "../packages/kernel/src/agentdir.ts";
import { resolveStateDir } from "../packages/cli/src/manifest.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

const CLI = join(import.meta.dirname, "..", "packages", "cli", "src", "main.ts");
const root = mkdtempSync(join(tmpdir(), "cospi-trust-"));
const noHome = (base = process.env) => {
  const env = { ...base };
  delete env.COSPI_HOME; // 根发现测试不许被环境覆写带偏
  return env;
};

// ---- P0-1:运行根发现 ----
{
  // ① create 建在哪,根就在哪(位置参数);子目录解析同一棵树——`cd <dir> && cospi start` 绝不错位
  const ws = join(root, "ws");
  execFileSync(process.execPath, [CLI, "create", ws], { env: noHome(), stdio: "pipe" });
  assert.ok(existsSync(join(ws, "cospi.json")) && existsSync(join(ws, "package.json")), "create 把 manifest/工程建在目标根");
  assert.equal(resolveStateDir(ws, {}), ws, "根解析=cospi.json 所在目录");
  assert.equal(resolveStateDir(join(ws, "workspaces", "deep", "nested"), {}), ws, "子目录内解析到同一棵树(不再落进 .cospi)");
  assert.equal(resolveStateDir(ws, { COSPI_HOME: join(root, "override") }), join(root, "override"), "COSPI_HOME 绝对覆写");
  // ② 无位置参数=create 就地建(cwd 即仓库根)
  const bare = join(root, "bare");
  mkdirSync(bare, { recursive: true });
  execFileSync(process.execPath, [CLI, "create"], { cwd: bare, env: noHome(), stdio: "pipe" });
  assert.ok(existsSync(join(bare, "cospi.json")), "bare create 建在 cwd(不再 .cospi)");
  assert.equal(resolveStateDir(bare, {}), bare, "bare 根=cwd");
  // ③ 兼容回退:没有 cospi.json 的存量树仍按 .cospi 解析
  const legacy = join(root, "legacy");
  mkdirSync(legacy, { recursive: true });
  assert.equal(resolveStateDir(legacy, {}), join(legacy, ".cospi"), "存量 .cospi 布局回退不变");
  // ④ create 种子放行基线(P0-4):`*`→`*` use 一行,通配盖全部资源与匿名;恒不悬空
  const seedDb = openDb(join(ws, "cospi.db"));
  const seedGrants = new Grants(seedDb);
  assert.ok(seedGrants.grants().some((g) => g.subject === "*" && g.resource_id === "*" && g.level === "use"), "create 种子默认放行基线");
  seedGrants.upsertResource({ id: "skill:x", type: "skill", path: "skills/x.md" });
  assert.equal(seedGrants.allows(null, "skill:x", "use"), true, "基线盖匿名+全部资源(新仓库开箱可用)");
  assert.deepEqual(seedGrants.dangling(), [], "通配行恒不悬空");
  seedDb.$client.close();
  console.log("P0-1 根发现 + 种子基线 ✓");
}

// ---- P0-3/P0-5:HTTP 面(真 adminRouter + 真鉴权闸) ----
const state = mkdtempSync(join(tmpdir(), "cospi-trust-st-"));
const engine = new Engine(state);
const PRINCIPALS = {
  "alice-tok": { user: "alice", scope: "chat" },
  "mallory-tok": { user: "mallory", scope: "chat" },
};
const principals = () => ({
  ...PRINCIPALS,
  ...Object.fromEntries(engine.workerTokens().map((t) => [t.token, { user: t.user, scope: "worker" }])),
});
const stubRouter = { chat: async (ctx, message) => ({ reply: "ok", ...ctx, message }) };
const cfg = { port: 0, default_alias: "worker", aliases: {} };
const srv = createGwServer({
  config: cfg,
  reload: () => cfg,
  recordLedger: () => {},
  auth: makeAuthGate("root-tok", principals),
  admin: (req, res, url) => adminRouter(engine, stubRouter, req, res, url),
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const call = async (tok, method, path, body) => {
  const r = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const countEvent = (type) => engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type=?").get(type).n;

// P0-3 ①:具名票面强制归因——/v1/chat 自报 user/person 全作废
{
  const r = await call("alice-tok", "POST", "/v1/chat", { message: "hi", user: "mallory", person: "bob", identity: { provider: "im", external_id: "x" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.user, "alice", "chat user=票面(自报 mallory 作废)");
  assert.equal("person" in r.data, false, "具名票不采信 person 声明/身份块(防冒充)");
}
// P0-3 ②:legacy 共享票=受信渠道面——自报与 person 声明照旧(存量零变化)
{
  const r = await call("root-tok", "POST", "/v1/chat", { message: "hi", user: "bob", person: "petra" });
  assert.equal(r.data.user, "bob", "legacy 自报 user 归因照旧(CLI/渠道/门面)");
  assert.equal(r.data.person, "petra", "legacy person 声明照收");
}
// P0-3 ③:submit 同法——具名票强制 user、拒 person 冒充;legacy 自报+person 照收(门面契约)
{
  const bad = await call("alice-tok", "POST", "/v1/admin/submit", { text: "冒充票", user: "mallory", person: "bob" });
  assert.equal(bad.status, 201);
  const t1 = engine.getTicket(bad.data.ticketId);
  assert.equal(t1.user, "alice", "submit user=票面");
  assert.equal(t1.person, null, "person 冒充(bob)不采信");
  const self = await call("alice-tok", "POST", "/v1/admin/submit", { text: "本人票", person: "alice" });
  assert.equal(engine.getTicket(self.data.ticketId).person, "alice", "具名票可声明本人 person");
  const legacy = await call("root-tok", "POST", "/v1/admin/submit", { text: "门面票", user: "bob", person: "petra" });
  const t2 = engine.getTicket(legacy.data.ticketId);
  assert.equal(t2.user, "bob", "legacy 自报 user");
  assert.equal(t2.person, "petra", "legacy:resolvePerson ?? body person 契约");
}
// P0-3 ④:claim executor 票面优先;legacy 自报照旧但留痕 self_reported
{
  const ext1 = engine.submit({ text: "外部任务A", user: "bob", execHint: "external", caps: ["model.local"] });
  // issue#18:具名票 body executor 与票面不符=伪造 → 403 零副作用(执行体身份绑定 token,不再静默覆盖);
  const forged = await call("alice-tok", "POST", "/v1/exec/claim", { executor: "fake-runner", ticket_id: ext1.ticketId, caps: ["model.local"] });
  assert.equal(forged.status, 403, "伪造 executor=403(执行体身份绑定 token)");
  assert.equal(engine.db.$client.prepare("SELECT COUNT(*) c FROM exec_leases WHERE ticket_id=?").get(ext1.ticketId).c, 0, "伪造 claim 零副作用(无租约行)");
  const cl = await call("alice-tok", "POST", "/v1/exec/claim", { ticket_id: ext1.ticketId, caps: ["model.local"] });
  assert.equal(cl.status, 200);
  const lease = engine.db.$client.prepare("SELECT * FROM exec_leases WHERE ticket_id=?").get(ext1.ticketId);
  assert.equal(lease.executor, "alice", "claim executor=票面 user");
  assert.equal(typeof cl.data.token, "string", "claim 随租约发 worker 票面");
  assert.equal(cl.data.token.length, 64, "票面=32 字节 hex");
  const ev1 = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='exec.claimed' AND subject=?").get(`ticket:${ext1.ticketId}`);
  assert.equal(String(ev1.data).includes("self_reported"), false, "票面来源不标自报");

  const ext2 = engine.submit({ text: "外部任务B", user: "bob", execHint: "external", caps: ["model.local"] });
  const cl2 = await call("root-tok", "POST", "/v1/exec/claim", { executor: "runner-x", ticket_id: ext2.ticketId, caps: ["model.local"] });
  assert.equal(cl2.status, 200);
  const lease2 = engine.db.$client.prepare("SELECT * FROM exec_leases WHERE ticket_id=?").get(ext2.ticketId);
  assert.equal(lease2.executor, "runner-x", "legacy 自报 executor 照旧(存量零变化)");
  const ev2 = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='exec.claimed' AND subject=?").get(`ticket:${ext2.ticketId}`);
  assert.ok(String(ev2.data).includes("self_reported"), "legacy 自报留痕 self_reported");

  // P0-3 ⑤:租约所有权——回写/心跳只许该租约的 executor(已验证);不符 403+留痕,不静默
  const bad1 = await call("mallory-tok", "POST", "/v1/exec/report", { lease_id: lease.id, ok: true, result: "偷写" });
  assert.equal(bad1.status, 403, "他人回写 403");
  assert.equal(countEvent("exec.report_forbidden"), 1, "所有权拒绝留痕 exec.report_forbidden");
  assert.equal(engine.execReport(lease.id, true, {}, { caller: "mallory" }).rejected, "forbidden", "engine 级同拒");
  const bad2 = await call("mallory-tok", "POST", "/v1/exec/heartbeat", { lease_id: lease.id });
  assert.equal(bad2.status, 403, "他人心跳 403");
  assert.ok(countEvent("exec.lease_forbidden") >= 1, "心跳越权留痕 exec.lease_forbidden");
  const good = await call("alice-tok", "POST", "/v1/exec/report", { lease_id: lease.id, ok: true, result: "done" });
  assert.equal(good.status, 200, "本租约 executor 回写放行");

  // P0-3 ⑥:claimBind 所有权——具名票只许绑本人;不符 403+留痕
  const code = engine.claimIssue("im", "ext-1").code;
  assert.equal(engine.claimBind(code, "bob", { caller: "alice" }).forbidden, true, "绑别人=拒");
  assert.equal(countEvent("identity.bind_forbidden"), 1, "绑码越权留痕 identity.bind_forbidden");
  assert.equal(engine.claimBind(code, "alice", { caller: "alice" }).ok, true, "本人绑码放行");
}

// P0-5 ⑦:worker 票面——claim 随发的租约票只到任务面;admin 面拒(即使票面在场)
{
  const lease2 = engine.db.$client.prepare("SELECT * FROM exec_leases WHERE status='active'").get();
  const tokens = engine.workerTokens();
  const leaseTok = tokens.find((t) => t.user === "runner-x");
  assert.ok(leaseTok, "claim 铸了 runner-x 的租约票面");
  const wkSub = await call(leaseTok.token, "POST", "/v1/admin/submit", { text: "worker 不许派单" });
  assert.equal(wkSub.status, 403, "worker 票面打 admin 面=403");
  const wkEnv = await call(leaseTok.token, "POST", "/v1/admin/env", { key: "X", value: "1" });
  assert.equal(wkEnv.status, 403, "worker 票面打配置写口=403");
  assert.equal((await call(leaseTok.token, "GET", "/v1/models")).status, 200, "任务面(模型端点)放行");
  assert.equal((await call(leaseTok.token, "GET", "/v1/exec/poll?caps=model.local")).status, 200, "任务面(poll)放行");
  const wkOwn = await call(leaseTok.token, "POST", "/v1/exec/report", { lease_id: lease2.id, ok: true, result: "x" });
  assert.equal(wkOwn.status, 200, "租约票(user=runner-x)回写本租约放行");
  assert.equal((await call(leaseTok.token, "GET", "/v1/models")).status, 401, "租约收口即废其票面");
  const wrong = await call("alice-tok", "POST", "/v1/exec/report", { lease_id: "lse_ghost", ok: true });
  assert.equal(wrong.status, 409, "未知租约仍走迟到拒绝");
}

// P0-5 ⑧:计划段物理封——内核 agent 配置只读收窄 + 共享技能目录只落 grant 允许文件
{
  const skillsSrc = join(root, "skills-src");
  mkdirSync(join(skillsSrc, "sub"), { recursive: true });
  writeFileSync(join(skillsSrc, "a.md"), "# alpha\nalpha 技能");
  writeFileSync(join(skillsSrc, "b.md"), "# beta\nbeta 技能");
  const planDir = join(root, "agentdir-plan");
  writeAgentDir(planDir, "127.0.0.1", 3470, ["worker"], "tok", { skillsDir: skillsSrc, skillsAllow: ["a.md", "sub/../../evil.md", "sub/missing.md"], readOnlyTools: true });
  const settings = JSON.parse(readFileSync(join(planDir, "settings.json"), "utf8"));
  assert.deepEqual(settings.defaultTools, READONLY_TOOLS, "计划段 defaultTools 只读(write/edit/bash 物理不给)");
  assert.deepEqual(settings.skills, [join(planDir, "skills")], "settings.skills 指过滤视图");
  assert.ok(existsSync(join(planDir, "skills", "a.md")), "grant 允许的技能注入");
  assert.equal(existsSync(join(planDir, "skills", "b.md")), false, "未放行技能不落(共享目录不全量可见)");
  assert.equal(existsSync(join(planDir, "skills", "sub")), false, "越界/缺失路径不落");
  // 普通票:行为不变(无 defaultTools;全量=逐文件物化视图,issue#19 不指全局目录)
  const normalDir = join(root, "agentdir-normal");
  writeAgentDir(normalDir, "127.0.0.1", 3470, ["worker"], "tok", { skillsDir: skillsSrc });
  const s2 = JSON.parse(readFileSync(join(normalDir, "settings.json"), "utf8"));
  assert.equal("defaultTools" in s2, false, "普通票工具面不变");
  assert.deepEqual(s2.skills, [join(normalDir, "skills")], "全量=逐文件物化视图(settings.skills 指每票视图)");
  assert.ok(readFileSync(join(normalDir, "skills", "b.md"), "utf8").includes("beta"), "全量视图含全部技能(行为不变)");
}

// P0-5 ⑨:engine 兜底——计划段票的写/执行类工具拒记成功 + 留痕;只读工具与普通票不受限
{
  const t1 = engine.submit({ text: "普通票", user: "bob" });
  engine.logTool(t1.assignmentId, 1, "write", true, 3);
  assert.equal(engine.toolHistory(t1.assignmentId).at(-1).ok, true, "普通票 write 正常记成功(行为不变)");
  const t2 = engine.submit({ text: "不可逆票", user: "bob" });
  engine.db.$client.prepare("UPDATE ticket SET dryrun='plan' WHERE id=?").run(t2.ticketId);
  engine.logTool(t2.assignmentId, 1, "write", true, 3);
  assert.equal(engine.toolHistory(t2.assignmentId).at(-1).ok, false, "计划段 write 拒记成功");
  engine.logTool(t2.assignmentId, 2, "bash", true, 3);
  assert.equal(engine.toolHistory(t2.assignmentId).at(-1).ok, false, "计划段 bash 同拒");
  engine.logTool(t2.assignmentId, 3, "read", true, 3);
  assert.equal(engine.toolHistory(t2.assignmentId).at(-1).ok, true, "只读工具不受限");
  assert.ok(countEvent("tool.plan_blocked") >= 2, "计划段越权留痕 tool.plan_blocked");
}

srv.close();
engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
rmSync(root, { recursive: true, force: true });
console.log("trust-test: OK");
