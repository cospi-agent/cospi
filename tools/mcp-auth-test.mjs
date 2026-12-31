// issue#119 切片 C 验收(issue#151 单面化:原 stdio 门面退场,MCP 通道 = daemon HTTP /v1/mcp):
//   ① 一票通行:同一张自助票(packages/cli/src/tokens.ts issueToken 造)打 REST(/v1/chat、/v1/usage、/v1/auth/check)
//      与 MCP 工具面(/v1/mcp JSON-RPC)双通道均生效;具名票身份贯穿两通道(自报 user 作废,票面 user 强制);他票两通道同 404(不可见与不存在同形);
//   ② scope 准入矩阵(DESIGN §4.2 登记表):worker 档在 HTTP 面整面 403(§82 白名单不含 /v1/mcp);
//      chat 可派单且归属=票面 user;chat 调 admin 专属工具 403(档位矩阵与 tools/list 收窄同源);
//   ③ skill_list 可见性:admin 票见全部(含 admin-only),chat 票不见 admin-only skill(scope 档位闸 且 grants 闸 #146/#147);
//   ④ skill_run 链:daily-brief → { ticket_id }(票面 trigger 身份段/consumer=token 用户,简报=SKILL.md 指示文档)→
//      finishAssignment 模拟 worker → ticket_query/票面 report 含场景产物(调用→出结果);
//   ⑤ 审计与 TTL:domain_events 落 mcp.tool_called / mcp.tool_denied(带 tool/scope/user);过期/撤销/无票两通道同 401。
// 自含、确定性,CI 常跑。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Grants, schema, inArray, triggerUser } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { issueToken, readPrincipals, revokeToken, writePrincipals } from "../packages/cli/src/tokens.ts";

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
// issue#146/#147:HTTP 技能面 = scope 档位闸 且 grants 闸(skill:<id> read/use,资源 id=skills/ 下相对路径去扩展名)。
{
  const gx = new Grants(engine.db);
  gx.grant("person:root", "skill:daily-brief/SKILL", "use");
  gx.grant("person:root", "skill:admin-report/SKILL", "use");
  gx.grant("person:alice", "skill:daily-brief/SKILL", "use");
}

// 同一张自助票(issueToken 造):chat 档 alice(主线)/ admin 档 root / worker 档 w1。
const chatTok = issueToken(stateDir, { user: "alice", scope: "chat" }).tokens[0];
const adminTok = issueToken(stateDir, { user: "root", scope: "admin" }).tokens[0];
const workerTok = issueToken(stateDir, { user: "w1", scope: "worker" }).tokens[0];
// TTL 三态:过期票(手动回拨 expires_ts)/ 撤销票(revokeToken)/ 无票。
const expiredTok = issueToken(stateDir, { user: "gone", scope: "chat" }).tokens[0];
{
  const table = readPrincipals(stateDir);
  table[expiredTok].expires_ts = new Date(Date.now() - 1000).toISOString();
  writePrincipals(stateDir, table);
}
const revokedTok = issueToken(stateDir, { user: "rev", scope: "chat" }).tokens[0];
revokeToken(stateDir, revokedTok, { match: "key" });

// 台账行(alice/bob 各一行:验证仅本人行过滤)。
const bobTicket = engine.submit({ text: "bob 的任务", trigger: "@local/mcp/bob", consumer: "bob", alias: "worker" });
const publicTicket = engine.submit({ text: "公开公告任务", trigger: "@local/mcp/alice", consumer: "alice", alias: "worker", public: true });
const w1Ticket = engine.submit({ text: "w1 的任务", trigger: "@local/mcp/w1", consumer: "w1", alias: "worker" });
const led = (id, user, t, cost) => ({
  gw_request_id: id, ts: iso(), trigger: `@local/mcp/${user}`, identity: user, consumer: user, purpose: "worker",
  ticket: t.ticketId, assignment: t.assignmentId, provider: "p", model_id: "m-small", model_class: "s",
  tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "gateway",
  status: "ok", latency_ms: 5, http_status: 200, cost,
});
engine.recordLedger(led("gw-alice", "alice", publicTicket, 0.1));
engine.recordLedger(led("gw-bob", "bob", bobTicket, 0.2));

// chat 路由桩:记录到达路由的归属(验证具名票 user 强制、自报作废)。
// 落票整改后 /v1/chat 默认走 execInline→router.runTurn(薄壳 chat 委托同形),桩必须两方法齐备。
const seenChat = [];
const routerStub = {
  chat: async (ctx, message) => {
    seenChat.push({ ...ctx, message });
    return { reply: `echo:${message}`, user: ctx.user, person: ctx.person };
  },
  runTurn: async (ctx, message, _signal, ids) => {
    seenChat.push({ ...ctx, message });
    return { reply: `echo:${message}`, user: ctx.user, person: ctx.person, ...(ids ? { ticketId: ids.ticketId, assignmentId: ids.assignmentId } : {}) };
  },
};
const web = createGwServer({
  config: { aliases: {} },
  reload: () => ({ aliases: {} }),
  recordLedger: () => {},
  auth: makeAuthGate(() => [], () => readPrincipals(stateDir)),
  admin: (req, res, url) => adminRouter(engine, routerStub, req, res, url),
});
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${web.address().port}`;

// ---- MCP 通道:单面 HTTP /v1/mcp(每请求 Bearer 面票;无进程/无 session,直接 tools/call)----
let rpcSeq = 0;
async function mcpRpc(token, method, params) {
  const r = await fetch(base + "/v1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcSeq, method, params }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function mcpCall(token, name, args) {
  const { status, body } = await mcpRpc(token, "tools/call", { name, arguments: args ?? {} });
  return { status, isError: body?.result?.isError === true, text: (body?.result?.content ?? []).map((c) => c.text).join(""), raw: body };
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
  // ---- ① 一票通行:同一张 chat 票,REST 与 MCP(/v1/mcp)双通道均生效;身份贯穿两通道 ----
  {
    const r = await rest("/v1/chat", chatTok, { method: "POST", body: JSON.stringify({ message: "hi", user: "mallory" }) });
    const body = await r.json();
    ok(r.status === 200 && body.reply === "echo:hi", `①REST POST /v1/chat 同一张 chat 票生效(got ${r.status})`);
    ok(seenChat.length === 1 && seenChat[0].user === "alice" && seenChat[0].message === "hi", "①REST 侧具名票身份贯穿:自报 user 作废,归属=票面 user");
  }
  {
    const r = await rest("/v1/usage", chatTok);
    const rows = (await r.json()).rows ?? [];
    ok(r.status === 200 && rows.length > 0 && rows.every((x) => x.identity === "alice"), "①REST GET /v1/usage 同一张 chat 票生效(仅本人行)");
    const c = await rest("/v1/auth/check", chatTok);
    const chk = await c.json();
    ok(chk.ok === true && chk.user === "alice", "①REST /v1/auth/check 同一张票已验证(user=alice)");
  }
  {
    const u = await mcpCall(chatTok, "usage_query", {});
    const rows = JSON.parse(u.text).rows ?? [];
    ok(!u.isError && rows.length > 0 && rows.every((x) => x.identity === "alice"), "①MCP usage_query 同一张 chat 票生效(仅本人台账行): " + u.text.slice(0, 100));
    const st = await mcpCall(chatTok, "ticket_query", {});
    const tickets = JSON.parse(st.text).tickets ?? [];
    ok(
      !st.isError && tickets.some((t) => t.id === publicTicket.ticketId) && tickets.every((t) => t.consumer === "alice" || t.visibility === "public"),
      "①MCP ticket_query 同一张 chat 票生效(本人票+public)",
    );
  }
  {
    // 他票=不可见与不存在同形:REST 与 MCP 同 404(双通道同效)。
    const r = await rest(`/v1/admin/ticket?id=${bobTicket.ticketId}`, chatTok);
    ok(r.status === 404, `①REST 他票 404(got ${r.status})`);
    const st = await mcpCall(chatTok, "ticket_query", { ticket_id: bobTicket.ticketId });
    ok(st.isError && st.text.startsWith("404"), "①MCP 他票 404 同形: " + st.text.slice(0, 80));
    const sw = await mcpCall(chatTok, "ticket_query", { ticket_id: w1Ticket.ticketId });
    ok(sw.isError && sw.text === st.text, "①MCP worker 票对 chat 票同 404 同形(不可见=不存在)");
    // admin 票面读写全量:REST 与 MCP 同效。
    const ar = await rest(`/v1/admin/ticket?id=${bobTicket.ticketId}`, adminTok);
    ok(ar.status === 200, `①admin REST 查他票全量(got ${ar.status})`);
    const ast = await mcpCall(adminTok, "ticket_query", { ticket_id: bobTicket.ticketId });
    ok(!ast.isError && ast.text.includes(bobTicket.ticketId), "①admin MCP ticket_query 全量(REST 同口径)");

    // ---- ③ skill_list 可见性:admin 见全部,chat 不见 admin-only ----
    const asl = await mcpCall(adminTok, "skill_list", {});
    const adminSkills = JSON.parse(asl.text).skills ?? [];
    ok(
      !asl.isError && adminSkills.some((s) => s.name === "admin-report") && adminSkills.some((s) => s.name === "daily-brief"),
      "③skill_list admin 票见全部(含 admin-only)",
    );
    const csl = await mcpCall(chatTok, "skill_list", {});
    const chatSkills = JSON.parse(csl.text).skills ?? [];
    ok(!csl.isError && chatSkills.some((s) => s.name === "daily-brief") && chatSkills.every((s) => s.name !== "admin-report"), "③skill_list chat 票不见 admin-only skill(未授权不可见)");
    const daily = chatSkills.find((s) => s.name === "daily-brief");
    ok(!!daily && typeof daily.description === "string" && daily.description.includes("每日简报") && daily.category === "automation" && daily.scope === null, "③skill_list 条目带名称/描述/分类(scope 缺省=全档)");
    // 不可见与不存在同形:chat 跑 admin-only skill=404。
    const deniedRun = await mcpCall(chatTok, "skill_run", { skill: "admin-report" });
    ok(deniedRun.isError && deniedRun.text.startsWith("404"), "③chat 跑 admin-only skill=404(不可见与不存在同形): " + deniedRun.text.slice(0, 80));
  }

  // ---- ② scope 准入矩阵:worker 档 HTTP 面整面 403(§82 白名单不含 /v1/mcp);chat 派单归属=票面 user ----
  {
    const d1 = await mcpCall(workerTok, "submit_task", { text: "越权派单" });
    ok(d1.status === 403 && String(d1.raw?.error ?? "").includes("cannot access"), "②worker 调 submit_task 被拒(整面 403@鉴权闸): " + JSON.stringify(d1.raw).slice(0, 120));
    const d2 = await mcpCall(workerTok, "skill_run", { skill: "daily-brief" });
    ok(d2.status === 403, "②worker 调 skill_run 被拒(整面 403@鉴权闸)");
    const d3 = await mcpCall(workerTok, "format_list", {});
    ok(d3.status === 403, "②worker 调 format_list 亦被拒(HTTP 单面 worker 整面不可达,#159)");
    // worker 白名单面自证:/v1/exec/* 与模型端点可用(403 之外通道本身通)。
    const execList = await rest("/v1/exec/health", workerTok);
    ok(execList.status !== 403, `②worker 打 exec 面白名单不被 scope 闸拦(got ${execList.status})`);
    // chat 可派单(矩阵 admin/panel/chat):归属=票面 user,自报 user 作废(on-behalf-of 不换人)。
    const s = await mcpCall(chatTok, "submit_task", { text: "chat 派单", user: "mallory" });
    const out = JSON.parse(s.text);
    ok(!s.isError && typeof out.ticket_id === "string", "②chat 调 submit_task 放行");
    const t = engine.getTicket(out.ticket_id);
    ok(!!t && triggerUser(t.trigger) === "alice" && t.consumer === "alice", "②MCP 侧具名票身份贯穿:票面 trigger 身份段/consumer=token 用户");
    // chat 档调 admin 专属工具 → 工具闸 403(与 tools/list 收窄同源)。
    const rq = await mcpCall(chatTok, "registry_query", {});
    ok(rq.isError && rq.text.startsWith("403"), "②chat 调 registry_query=403(档位矩阵同源): " + rq.text.slice(0, 80));
  }

  // ---- ④ skill_run 链:调用 → ticket_id → 派发完成 → report 含场景产物 ----
  {
    const run = await mcpCall(chatTok, "skill_run", { skill: "daily-brief" });
    const payload = JSON.parse(run.text);
    const ticketId = payload.ticket_id;
    ok(!run.isError && typeof ticketId === "string" && ticketId.startsWith("tkt_"), "④skill_run 回 { ticket_id }: " + run.text.slice(0, 100));
    const t = ticketId ? engine.getTicket(ticketId) : undefined;
    ok(!!t && triggerUser(t.trigger) === "alice" && t.consumer === "alice", "④skill_run 调用者身份贯穿:票面 trigger 身份段/consumer=token 用户");
    ok(!!t && t.brief.includes("DAILY-BRIEF-MARKER"), "④任务简报=skill 场景指示文档全文");
    if (t && ticketId) {
      // 直接 finishAssignment 模拟 worker 收口(报告=场景产物)。
      const show = engine.ticketShow(ticketId);
      engine.finishAssignment(show.assignments[0].id, true, { result: "场景产物: 日报已生成(进展/风险/待办三段)" });
      const done = engine.getTicket(ticketId);
      ok(done.stage === "ready" && done.report.includes("场景产物"), `④票派发完成(got stage=${done.stage})`);
      // 调用→出结果:结果经 ticket_query/票面 report 可取。
      const st = await mcpCall(chatTok, "ticket_query", { ticket_id: ticketId });
      ok(!st.isError && st.text.includes("场景产物"), "④ticket_query 取回 report 含场景产物(调用→出结果)");
      const r = await rest(`/v1/admin/ticket?id=${ticketId}`, chatTok);
      const show2 = await r.json();
      ok(r.status === 200 && show2.ticket?.report?.includes("场景产物"), "④票面 report 亦经 REST 可取(双通道)");
    }
  }

  // ---- ⑤ TTL 三态:过期/撤销/无票两通道同 401 ----
  for (const [label, token] of [
    ["过期票", expiredTok],
    ["撤销票", revokedTok],
    ["无票", ""],
  ]) {
    const r = await mcpCall(token, "usage_query", {});
    ok(r.status === 401, `⑤${label} MCP 侧 401(同票双通道同拒): got ${r.status}`);
    const http = await rest("/v1/usage", token || undefined);
    ok(http.status === 401, `⑤${label} REST 侧 401(同票双通道同拒,got ${http.status})`);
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
    const cd = denied("registry_query", "alice");
    ok(!!cd && cd.data.scope === "chat" && String(cd.data.reason).includes("admin"), "⑤审计 mcp.tool_denied(registry_query/scope=chat,含所需档位): " + JSON.stringify(cd?.data ?? {}).slice(0, 120));
    // 注:HTTP 面未登录/过期/撤销在鉴权闸即 401(路由之外,无领域事件)——上条 ⑤ 已断言双通道同 401。
  }

  console.log(`mcp-auth-test: ${failures === 0 ? "all green" : failures + " failure(s)"}`);
} finally {
  web.close();
  engine.db.$client.close();
  rmSync(stateDir, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
