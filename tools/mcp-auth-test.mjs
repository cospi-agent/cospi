// issue#119 切片 C 验收:MCP 一票通行 + skills over MCP。
//   ① 一票通行:同一张自助票(packages/cli/src/tokens.ts issueToken 造)打 REST(/v1/chat、/v1/usage、/v1/auth/check)
//      与 MCP 工具双通道均生效;具名票身份贯穿两通道(自报 user 作废,票面 user 强制);他票两通道同 404(不可见与不存在同形);
//   ② scope 准入矩阵(DESIGN §4.2 登记表):worker 调 submit_task/skill_run 被拒(错误文案含所需 scope),
//      worker task_status 仅本人票;worker 可调输出契约只读查询 format_list/format_get(#134,四档全开);chat 可派单且归属=票面 user;
//   ③ skill_list 可见性:admin 票见全部、chat 票不见 admin-only skill(未授权 skill 不可见);
//   ④ skill_run 链:daily-brief → { ticket_id }(票面 person/user=token 用户,简报=SKILL.md 指示文档)→
//      finishAssignment 模拟 worker → task_status/票面 report 含场景产物(调用→出结果);
//   ⑤ 审计与 TTL:domain_events 落 mcp.tool_called / mcp.tool_denied(带 tool/scope/user);过期/撤销/无票两通道同 401。
// 启动形制同 tools/mcp-smoke-test.mjs(stdio JSON-RPC 子进程)与 tools/openapi-test.mjs(真 Engine + createGwServer)。
// 自含、确定性,CI 常跑。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, schema, inArray } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { issueToken, readPrincipals, revokeToken, writePrincipals } from "../packages/cli/src/tokens.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};
const fail = (msg) => {
  console.error("FAIL:", msg);
  process.exit(1);
};
setTimeout(() => fail("TIMEOUT"), 120000);

// ---- 装配:真 Engine + 真鉴权闸(票表=stateDir/principals.json,与 REST 同源)+ adminRouter + chat 路由桩 ----
const stateDir = mkdtempSync(join(tmpdir(), "cospi-mcp-auth-"));
const engine = new Engine(stateDir);
const iso = () => new Date().toISOString();

// 场景 skill(测试自带假 skill 文档,不依赖外部仓):daily-brief 全档可见;admin-report 仅 admin 票。
const skillsDir = join(stateDir, "skills");
mkdirSync(join(skillsDir, "daily-brief"), { recursive: true });
mkdirSync(join(skillsDir, "admin-report"), { recursive: true });
writeFileSync(
  join(skillsDir, "daily-brief", "SKILL.md"),
  [
    "---",
    "name: daily-brief",
    "description: 每日简报场景:汇总昨日工单与用量,产出三段式日报",
    "category: automation",
    "---",
    "",
    "# 每日简报场景指示 DAILY-BRIEF-MARKER",
    "1. 汇总昨日 ticket 与用量台账;2. 产出「进展/风险/待办」三段;3. 报告正文以「场景产物:」开头。",
    "",
  ].join("\n"),
);
writeFileSync(
  join(skillsDir, "admin-report", "SKILL.md"),
  [
    "---",
    "name: admin-report",
    "description: 管理面月报场景(仅 admin 票可见/可跑)",
    "category: productivity",
    "scope: admin",
    "---",
    "",
    "# 管理面月报 ADMIN-REPORT-MARKER",
    "",
  ].join("\n"),
);

// 同一张自助票(issueToken 造):chat 档 alice(主线)/ admin 档 root / worker 档 w1。
const chatTok = issueToken(stateDir, { user: "alice", scope: "chat" }).token;
const adminTok = issueToken(stateDir, { user: "root", scope: "admin" }).token;
const workerTok = issueToken(stateDir, { user: "w1", scope: "worker" }).token;
// TTL 三态:过期票(手动回拨 expires_ts)/ 撤销票(revokeToken)/ 无票。
const expiredTok = issueToken(stateDir, { user: "gone", scope: "chat" }).token;
{
  const table = readPrincipals(stateDir);
  table[expiredTok].expires_ts = new Date(Date.now() - 1000).toISOString();
  writePrincipals(stateDir, table);
}
const revokedTok = issueToken(stateDir, { user: "rev", scope: "chat" }).token;
revokeToken(stateDir, revokedTok);

// 台账行(alice/bob 各一行:验证仅本人行过滤)。
const bobTicket = engine.submit({ text: "bob 的任务", user: "bob", person: "bob", channel: "mcp", alias: "worker" });
const publicTicket = engine.submit({ text: "公开公告任务", user: "alice", person: "alice", channel: "mcp", alias: "worker", public: true });
const w1Ticket = engine.submit({ text: "w1 的任务", user: "w1", person: "w1", channel: "mcp", alias: "worker" });
const led = (id, user, t, cost) => ({
  gw_request_id: id, ts: iso(), user, channel: "mcp", purpose: "worker",
  ticket: t.ticketId, assignment: t.assignmentId, provider: "p", model_id: "m-small", model_class: "s",
  tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "gateway",
  status: "ok", latency_ms: 5, http_status: 200, cost,
});
engine.recordLedger(led("gw-alice", "alice", publicTicket, 0.1));
engine.recordLedger(led("gw-bob", "bob", bobTicket, 0.2));

// chat 路由桩:记录到达路由的归属(验证具名票 user 强制、自报作废)。
const seenChat = [];
const routerStub = {
  chat: async (ctx, message) => {
    seenChat.push({ ...ctx, message });
    return { reply: `echo:${message}`, user: ctx.user, person: ctx.person };
  },
};
const web = createGwServer({
  config: { aliases: {} },
  reload: () => ({ aliases: {} }),
  recordLedger: () => {},
  auth: makeAuthGate(undefined, () => readPrincipals(stateDir)),
  admin: (req, res, url) => adminRouter(engine, routerStub, req, res, url),
});
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${web.address().port}`;

// ---- MCP stdio 子进程(一票一进程:COSPI_TOKEN=票面,门面 stateDir=同一 stateDir)----
const children = [];
async function startMcp(token) {
  const child = spawn(process.execPath, [join(root, "packages/mcp/src/main.ts")], {
    env: { ...process.env, COSPI_URL: base + "/v1", COSPI_HOME: stateDir, COSPI_TOKEN: token ?? "", COSPI_MCP_USER: "mcp", COSPI_MCP_PERSON: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  const pending = new Map();
  let buf = "";
  let seq = 0;
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (method, params, notify = false) => {
    const id = ++seq;
    const payload = { jsonrpc: "2.0", method, params };
    if (notify) delete payload.id;
    else payload.id = id;
    child.stdin.write(JSON.stringify(payload) + "\n");
    if (notify) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("rpc timeout " + method)), 8000);
      pending.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-auth-test", version: "0" } });
  await rpc("notifications/initialized", {}, true);
  return {
    call: async (name, args) => {
      const res = await rpc("tools/call", { name, arguments: args ?? {} });
      return { isError: res.result?.isError === true, text: (res.result?.content ?? []).map((c) => c.text).join(""), raw: res };
    },
    close: () => {
      child.stdin.end();
      child.kill();
    },
  };
}

const rest = (pathname, token, init) =>
  fetch(base + pathname, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init?.body ? { "content-type": "application/json" } : {}),
    },
  });

try {
  // ---- ① 一票通行:同一张 chat 票,REST 与 MCP 双通道均生效;身份贯穿两通道 ----
  const chat = await startMcp(chatTok);
  {
    const r = await rest("/v1/chat", chatTok, { method: "POST", body: JSON.stringify({ message: "hi", user: "mallory" }) });
    const body = await r.json();
    ok(r.status === 200 && body.reply === "echo:hi", `①REST POST /v1/chat 同一张 chat 票生效(got ${r.status})`);
    ok(seenChat.length === 1 && seenChat[0].user === "alice" && seenChat[0].message === "hi", "①REST 侧具名票身份贯穿:自报 user 作废,归属=票面 user");
  }
  {
    const r = await rest("/v1/usage", chatTok);
    const rows = (await r.json()).rows ?? [];
    ok(r.status === 200 && rows.length > 0 && rows.every((x) => x.user === "alice"), "①REST GET /v1/usage 同一张 chat 票生效(仅本人行)");
    const c = await rest("/v1/auth/check", chatTok);
    const chk = await c.json();
    ok(chk.ok === true && chk.user === "alice", "①REST /v1/auth/check 同一张票已验证(user=alice)");
  }
  {
    const u = await chat.call("usage_query", {});
    const rows = JSON.parse(u.text).rows ?? [];
    ok(!u.isError && rows.length > 0 && rows.every((x) => x.user === "alice"), "①MCP usage_query 同一张 chat 票生效(仅本人台账行): " + u.text.slice(0, 100));
    const st = await chat.call("task_status", {});
    const tickets = JSON.parse(st.text).tickets ?? [];
    ok(
      !st.isError && tickets.some((t) => t.id === publicTicket.ticketId) && tickets.every((t) => t.user === "alice" || t.visibility === "public"),
      "①MCP task_status 同一张 chat 票生效(本人票+public)",
    );
  }
  {
    // 他票=不可见与不存在同形:REST 与 MCP 同 404(双通道同效)。
    const r = await rest(`/v1/admin/ticket?id=${bobTicket.ticketId}`, chatTok);
    ok(r.status === 404, `①REST 他票 404(got ${r.status})`);
    const st = await chat.call("task_status", { ticket_id: bobTicket.ticketId });
    ok(st.isError && st.text.startsWith("404"), "①MCP 他票 404 同形: " + st.text.slice(0, 80));
    // admin 票面读写全量:REST 与 MCP 同效。
    const admin = await startMcp(adminTok);
    const ar = await rest(`/v1/admin/ticket?id=${bobTicket.ticketId}`, adminTok);
    ok(ar.status === 200, `①admin REST 查他票全量(got ${ar.status})`);
    const ast = await admin.call("task_status", { ticket_id: bobTicket.ticketId });
    ok(!ast.isError && ast.text.includes(bobTicket.ticketId), "①admin MCP task_status 全量(REST 同口径)");

    // ---- ③ skill_list 可见性:admin 见全部,chat 不见 admin-only ----
    const asl = await admin.call("skill_list", {});
    const adminSkills = JSON.parse(asl.text).skills ?? [];
    ok(
      !asl.isError && adminSkills.some((s) => s.name === "admin-report") && adminSkills.some((s) => s.name === "daily-brief"),
      "③skill_list admin 票见全部(含 admin-only)",
    );
    const csl = await chat.call("skill_list", {});
    const chatSkills = JSON.parse(csl.text).skills ?? [];
    ok(!csl.isError && chatSkills.some((s) => s.name === "daily-brief") && chatSkills.every((s) => s.name !== "admin-report"), "③skill_list chat 票不见 admin-only skill(未授权不可见)");
    const daily = chatSkills.find((s) => s.name === "daily-brief");
    ok(!!daily && typeof daily.description === "string" && daily.description.includes("每日简报") && daily.category === "automation" && daily.scope === null, "③skill_list 条目带名称/描述/分类(scope 缺省=全档)");
    // 不可见与不存在同形:chat 跑 admin-only skill=404。
    const deniedRun = await chat.call("skill_run", { skill: "admin-report" });
    ok(deniedRun.isError && deniedRun.text.startsWith("404"), "③chat 跑 admin-only skill=404(不可见与不存在同形): " + deniedRun.text.slice(0, 80));
    admin.close();
  }

  // ---- ② scope 准入矩阵:worker 越权被拒(错误文案含所需 scope);chat 派单归属=票面 user ----
  {
    const w = await startMcp(workerTok);
    const d1 = await w.call("submit_task", { text: "越权派单" });
    ok(d1.isError && d1.text.startsWith("403") && d1.text.includes("requires scope: admin|panel|chat"), "②worker 调 submit_task 被拒(文案含所需 scope): " + d1.text.slice(0, 120));
    const d2 = await w.call("skill_run", { skill: "daily-brief" });
    ok(d2.isError && d2.text.startsWith("403") && d2.text.includes("requires scope: admin|panel|chat"), "②worker 调 skill_run 被拒(文案含所需 scope): " + d2.text.slice(0, 120));
    // worker task_status=MCP 门过但 daemon 转发被 rank 闸拦(/v1/* 白名单只到 exec 面)——两通道同一闸,拒因同形。
    const st = await w.call("task_status", {});
    ok(st.isError && st.text.includes("403"), "②worker task_status 被拒(两通道同一套闸,worker 仅 exec 面+模型端点): " + st.text.slice(0, 80));
    // worker 白名单面自证:/v1/exec/* 与模型端点可用(403 之外通道本身通)。
    const execList = await rest("/v1/exec/health", workerTok);
    ok(execList.status !== 403, `②worker 打 exec 面白名单不被 scope 闸拦(got ${execList.status})`);
    // issue#134:输出契约只读查询(门面侧计算,不走 daemon 转发)四档全开——worker 产出前要查契约,可调(本 stateDir 无 config/output.json=出厂全表)。
    const fl = await w.call("format_list", {});
    ok(!fl.isError && JSON.parse(fl.text).formats.length === 3 && !fl.text.includes("$schema"), "②worker 可调 format_list(只读输出契约查询,四档准入): " + fl.text.slice(0, 100));
    const fg = await w.call("format_get", { id: "report" });
    ok(!fg.isError && fg.text.includes("$schema") && fg.text.includes("文本块(Text)"), "②worker 可调 format_get(完整 JSON Schema): " + fg.text.slice(0, 80));
    w.close();
    // chat 可派单(矩阵 admin/panel/chat):归属=票面 user,自报 user 作废(on-behalf-of 不换人)。
    const s = await chat.call("submit_task", { text: "chat 派单", user: "mallory" });
    const out = JSON.parse(s.text);
    ok(!s.isError && !!out.ticketId, "②chat 调 submit_task 放行");
    const t = engine.getTicket(out.ticketId);
    ok(!!t && t.user === "alice" && t.person === "alice", "②MCP 侧具名票身份贯穿:票面 person/user=token 用户");
  }

  // ---- ④ skill_run 链:调用 → ticket_id → 派发完成 → report 含场景产物 ----
  {
    const run = await chat.call("skill_run", { skill: "daily-brief" });
    const payload = JSON.parse(run.text);
    const ticketId = payload.ticket_id;
    ok(!run.isError && typeof ticketId === "string" && ticketId.startsWith("tkt_"), "④skill_run 回 { ticket_id }: " + run.text.slice(0, 100));
    const t = ticketId ? engine.getTicket(ticketId) : undefined;
    ok(!!t && t.user === "alice" && t.person === "alice", "④skill_run 调用者身份贯穿:票面 person/user=token 用户");
    ok(!!t && t.brief.includes("DAILY-BRIEF-MARKER"), "④任务简报=skill 场景指示文档全文");
    if (t && ticketId) {
      // 直接 finishAssignment 模拟 worker 收口(报告=场景产物)。
      const show = engine.ticketShow(ticketId);
      engine.finishAssignment(show.assignments[0].id, true, { result: "场景产物: 日报已生成(进展/风险/待办三段)" });
      const done = engine.getTicket(ticketId);
      ok(done.stage === "ready" && done.report.includes("场景产物"), `④票派发完成(got stage=${done.stage})`);
      // 调用→出结果:结果经 task_status/票面 report 可取。
      const st = await chat.call("task_status", { ticket_id: ticketId });
      ok(!st.isError && st.text.includes("场景产物"), "④task_status 取回 report 含场景产物(调用→出结果)");
      const r = await rest(`/v1/admin/ticket?id=${ticketId}`, chatTok);
      const show2 = await r.json();
      ok(r.status === 200 && show2.ticket?.report?.includes("场景产物"), "④票面 report 亦经 REST 可取(双通道)");
    }
  }

  // ---- ⑤ TTL 三态:过期/撤销/无票两通道同 401(先打后审:被拒事件随之落库) ----
  for (const [label, token, want] of [
    ["过期票", expiredTok, "expired"],
    ["撤销票", revokedTok, "401"],
    ["无票", "", "401"],
  ]) {
    const m = await startMcp(token);
    const r = await m.call("usage_query", {});
    ok(r.isError && r.text.startsWith("401") && r.text.includes(want), `⑤${label} MCP 侧 401(含 ${want}): ` + r.text.slice(0, 80));
    const http = await rest("/v1/usage", token || undefined);
    ok(http.status === 401, `⑤${label} REST 侧 401(同票双通道同拒,got ${http.status})`);
    m.close();
  }

  // ---- ⑤ 审计:domain_events 落 mcp.tool_called / mcp.tool_denied(带 tool/scope/user) ----
  {
    const events = engine.db
      .select()
      .from(schema.domainEvents)
      .where(inArray(schema.domainEvents.type, ["mcp.tool_called", "mcp.tool_denied"]))
      .all()
      .map((e) => ({ type: e.type, subject: e.subject, data: JSON.parse(e.data ?? "{}") }));
    const called = (tool, user) => events.find((e) => e.type === "mcp.tool_called" && e.data.tool === tool && e.data.user === user);
    const denied = (tool, user) => events.find((e) => e.type === "mcp.tool_denied" && e.data.tool === tool && e.data.user === user);
    ok(!!called("skill_run", "alice"), "⑤审计 mcp.tool_called(skill_run/user=alice)");
    ok(!!called("submit_task", "alice") && events.every((e) => typeof e.data.scope === "string" || e.data.scope === null), "⑤审计带 tool/scope/user");
    const wd = denied("submit_task", "w1");
    ok(!!wd && wd.data.scope === "worker" && String(wd.data.reason).includes("admin|panel|chat"), "⑤审计 mcp.tool_denied(submit_task/scope=worker,含所需 scope)");
    ok(events.some((e) => e.type === "mcp.tool_denied" && e.subject === null), "⑤审计覆盖无票被拒(mcp.tool_denied)");
    ok(events.some((e) => e.type === "mcp.tool_denied" && String(e.data.reason).includes("expired")), "⑤审计覆盖过期票被拒");
    ok(events.some((e) => e.type === "mcp.tool_denied" && String(e.data.reason).includes("bad token")), "⑤审计覆盖撤销票被拒");
  }

  chat.close();
  console.log(`mcp-auth-test: ${failures === 0 ? "all green" : failures + " failure(s)"}`);
} finally {
  for (const c of children) c.kill();
  web.close();
  engine.db.$client.close();
  rmSync(stateDir, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
