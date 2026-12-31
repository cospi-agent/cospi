// MCP 工具面验收(HTTP 单面;docs/DESIGN.md §4.2 登记表 = 真源;issue#96 §3 / #151 / #152 / #159):
//   ① 登记表一致性:DESIGN §4.2「MCP 工具登记表」解析出唯一 HTTP 工具集,tools/list 与它相等(多出/少了都红——删工具必红);
//   ② HTTP 工具面(daemon /v1/mcp,无状态 JSON-RPC/SSE):真 Engine + createGwServer + 真鉴权闸 + adminRouter——
//      逐工具覆盖查票/查账/查事件/查注册面/effect 队列/输出契约/触发漂移巡检/技能面/知识检索;分权:admin/legacy 全量、
//      普通票仅本人(跨 user 查询与聚合 403)、写工具非 admin 403、注册面聚合归 admin;
//      未登记工具名 -32602;回包过 vault.redact(无明文密钥);请求作用域 SSE 帧回包;无状态(#152:无
//      Mcp-Session-Id、未 initialize 可直接 tools/call、并发不串、GET stream 已移除→405);匿名 401。
// 自含、确定性,CI 常跑。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, Grants, schema, triggerUser } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---- ① 登记表(DESIGN §4.2 单一面)解析:HTTP 工具集 ----
const design = readFileSync(join(root, "docs", "DESIGN.md"), "utf8");
const section = design.split(/\n### 4\.2 /)[1]?.split(/\n## /)[0] ?? "";
const REG = [...section.matchAll(/^\| `([a-z_]+)` \| (读|写) \|/gm)].map((m) => m[1]).sort();

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

assert(REG.length > 0, "①DESIGN §4.2 登记表可解析(工具=" + REG.join(",") + ")");

// ---- ② HTTP 工具面(/v1/mcp):真链查票/账/事件 + 分权 + 脱敏 + HTTP/SSE ----
  const SECRET = "sk-TESTSECRET1234567890abcdef";
  const stateDir = mkdtempSync(join(tmpdir(), "cospi-mcp-web-"));
  const engine = new Engine(stateDir);
  // issue#146/#147:技能夹具两枚(demo 全档;secret-skill 只授权 root)+ grants 夹具(alice 对 demo 仅 read)。
  mkdirSync(join(stateDir, "skills"), { recursive: true });
  writeFileSync(join(stateDir, "skills", "demo.md"), "---\nname: demo\ndescription: 演示技能\ncategory: coding\n---\n# Demo\nBODY_MARKER_DEMO\n");
  writeFileSync(join(stateDir, "skills", "secret-skill.md"), "---\nname: secret-skill\ndescription: 私有技能\n---\n# Secret\nBODY_MARKER_SECRET\n");
  {
    const gx = new Grants(engine.db);
    gx.grant("person:root", "skill:demo", "use");
    gx.grant("person:root", "skill:secret-skill", "use");
    gx.grant("person:alice", "skill:demo", "read"); // read≠use:可读正文不可跑
  }
  // issue#134:daemon stateDir 的 config/output.json 两渠道夹具(chat-a 只 brief;chat-b report+approval)。
  mkdirSync(join(stateDir, "config"), { recursive: true });
  writeFileSync(
    join(stateDir, "config", "output.json"),
    JSON.stringify({
      version: 1,
      channels: {
        "*": { format: "report" },
        "chat-a": { format: "brief", capabilities: { formats: ["brief"] } },
        "chat-b": { format: "report", capabilities: { formats: ["report", "approval"] } },
      },
    }),
  );
  const iso = () => new Date().toISOString();
  const a = engine.submit({ text: `alice 排障任务 ${SECRET}`, trigger: "@local/im/alice", consumer: "alice", alias: "worker" });
  const b = engine.submit({ text: "bob 的任务", trigger: "@local/im/bob", consumer: "bob", alias: "worker" });
  const led = (id, user, t, cost) => ({
    gw_request_id: id, ts: iso(), trigger: `@local/im/${user}`, identity: user, consumer: user, purpose: "worker",
    ticket: t.ticketId, assignment: t.assignmentId, provider: "p", model_id: "m-small", model_class: "s",
    tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "gateway",
    status: "ok", latency_ms: 5, http_status: 200, cost,
  });
  engine.recordLedger(led("gw-a", "alice", a, 0.1));
  engine.recordLedger(led("gw-b", "bob", b, 0.2));
  engine.emit("probe.note", `ticket:${a.ticketId}`, { note: `alice 事件 ${SECRET}` });
  engine.emit("probe.note", `ticket:${b.ticketId}`, { note: "bob 事件" });
  engine.addEffect("im_notify", { ticketId: a.ticketId, assignmentId: a.assignmentId, text: `出站 ${SECRET}` });
  engine.addEffect("im_notify", { ticketId: b.ticketId, assignmentId: b.assignmentId, text: "bob 出站" });

  let scans = 0;
  const driftStub = {
    mode: "local",
    dir: stateDir,
    scan: () => {
      scans++;
      return { drift: false, mode: "local", snapshot: null, action: "clean", archived: false, restored: false, branch: null, proposal: null, notice: "webmcp 巡检(桩)" };
    },
    exportPatch: () => ({ ok: false, reason: "stub" }),
    propose: () => ({ ok: false, reason: "stub" }),
  };
  const web = createGwServer({
    config: { aliases: {} },
    reload: () => ({ aliases: {} }),
    recordLedger: () => {},
    auth: makeAuthGate(() => [], () => ({
      "admin-tok": { user: "root", scope: "admin" },
      "panel-tok": { user: "viewer", scope: "panel" },
      "chat-tok": { user: "alice", scope: "chat" },
      "worker-tok": { user: "w1", scope: "worker" },
    })),
    admin: (req, res, url) => adminRouter(engine, undefined, req, res, url, undefined, driftStub),
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const wbase = `http://127.0.0.1:${web.address().port}`;

  let wrpcSeq = 0;
  const wrpc = async (method, params, token = "admin-tok") => {
    const r = await fetch(`${wbase}/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++wrpcSeq, method, params }),
    });
    return { status: r.status, body: await r.json() };
  };
  const webCalled = new Set();
  const call = async (name, args, token = "admin-tok") => {
    const r = await wrpc("tools/call", { name, arguments: args ?? {} }, token);
    if (r.status === 200 && r.body?.result?.content) webCalled.add(name);
    return { status: r.status, body: r.body, text: (r.body?.result?.content ?? []).map((c) => c.text).join("") };
  };

  const init3 = await wrpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "smoke", version: "0" } });
  assert(init3.status === 200 && init3.body.result?.serverInfo?.name === "cospi", "③web initialize: " + JSON.stringify(init3.body).slice(0, 160));
  const wl = await wrpc("tools/list", {});
  const webNames = (wl.body.result?.tools ?? []).map((t) => t.name).sort();
  // ① 登记表一致性:web 面 tools/list == 登记表 web 行(admin 档=全表)。
  assert(JSON.stringify(webNames) === JSON.stringify(REG), "①HTTP tools/list == DESIGN §4.2 登记表行: " + webNames);
  assert((wl.body.result?.tools ?? []).every((t) => t.inputSchema?.type === "object"), "③web 工具 schema 形制(object)");

  // issue#159(已定 B):清单按票面档位收窄,且与 tools/call 准入同源——chat 档看不见 admin 专属工具。
  // 反误报:把 daemon 侧档位闸摘掉,这里必红(不是「包含」放水)。
  {
    const ADMIN_ONLY = ["registry_query", "drift_inspect"]; // 与 routes.ts WEB_TOOL_SCOPES 同源(缺档=全档)
    const wlChat = await wrpc("tools/list", {}, "chat-tok");
    const chatNames = (wlChat.body.result?.tools ?? []).map((t) => t.name).sort();
    assert(
      JSON.stringify(chatNames) === JSON.stringify(REG.filter((n) => !ADMIN_ONLY.includes(n))),
      "①chat 档可见集 = 登记表行 − admin 专属: " + chatNames,
    );
  }

  // 查票:admin 全量,普通票仅本人票;他票详情 404(不可见与不存在同形)
  {
    const ta = await call("ticket_query", {});
    const tickets = JSON.parse(ta.text).tickets ?? [];
    assert(!ta.body.result.isError && tickets.length === 2, "③admin ticket_query 全量(2 票): got " + tickets.length);
    const tc = await call("ticket_query", {}, "chat-tok");
    const own = JSON.parse(tc.text).tickets ?? [];
    assert(!tc.body.result.isError && own.length === 1 && own[0].consumer === "alice", "③普通票 ticket_query 仅本人票: " + JSON.stringify(own.map((t) => t.consumer)));
    const td = await call("ticket_query", { ticket_id: a.ticketId }, "chat-tok");
    assert(!td.body.result.isError && td.text.includes(a.ticketId), "③本人票详情可查");
    const tf = await call("ticket_query", { ticket_id: b.ticketId }, "chat-tok");
    assert(tf.body.result.isError && tf.text.startsWith("404"), "③他票详情=404: " + tf.text.slice(0, 80));
  }

  // 输出契约(#134):format_list/format_get 按渠道过滤两夹具各一断言;list 无 schema,get 含完整 schema;普通票他票 ticket_id=404 同形。
  {
    const fa = await call("format_list", { channel: "chat-a" });
    assert(!fa.body.result.isError && JSON.parse(fa.text).formats.map((f) => f.id).join(",") === "brief", "③chat-a 渠道夹具:只 brief: " + fa.text.slice(0, 140));
    const fb = await call("format_list", { channel: "chat-b" });
    assert(!fb.body.result.isError && JSON.parse(fb.text).formats.map((f) => f.id).join(",") === "report,approval", "③chat-b 渠道夹具:report+approval: " + fb.text.slice(0, 140));
    const ft = await call("format_list", {});
    assert(!ft.body.result.isError && JSON.parse(ft.text).formats.length === 3 && !ft.text.includes("$schema"), "③format_list 全表 3 个且无 schema: " + ft.text.slice(0, 140));
    const fg = await call("format_get", { id: "report", channel: "chat-b" });
    assert(!fg.body.result.isError && fg.text.includes("$schema") && fg.text.includes("文本块(Text)"), "③format_get 含完整 JSON Schema 与 z.toJSONSchema 描述");
    const fgx = await call("format_get", { channel: "chat-b", id: "brief" });
    assert(fgx.body.result.isError && fgx.text.startsWith("404"), "③format_get 渠道外=404 同形: " + fgx.text.slice(0, 80));
    const fx = await call("format_list", { ticket_id: b.ticketId }, "chat-tok");
    assert(fx.body.result.isError && fx.text.startsWith("404"), "③普通票查他票(ticket_id)渠道=404 同形: " + fx.text.slice(0, 80));
  }

  // 查账:普通票只见本人;跨 user 查询/聚合面一律 403(拒绝并说明,不模糊裁剪)
  {
    const uc = await call("usage_query", {}, "chat-tok");
    const rows = JSON.parse(uc.text).rows ?? [];
    assert(!uc.body.result.isError && rows.length > 0 && rows.every((r) => r.identity === "alice"), "③普通票查账只见本人: " + JSON.stringify(rows.map((r) => r.identity)));
    const ux = await call("usage_query", { user: "bob" }, "chat-tok");
    assert(ux.body.result.isError && ux.text.startsWith("403"), "③跨 user 查账 403: " + ux.text.slice(0, 80));
    const ug = await call("usage_query", { by: "user" }, "chat-tok");
    assert(ug.body.result.isError && ug.text.startsWith("403"), "③跨 user 聚合面 403: " + ug.text.slice(0, 80));
    const ua = await call("usage_query", { by: "user" });
    const agg = JSON.parse(ua.text).rows ?? [];
    assert(!ua.body.result.isError && agg.some((r) => r.key === "bob") && agg.every((r) => typeof r.basis === "string"), "③admin 跨 user 聚合按 basis 分列");
  }

  // 查事件:admin 全量,普通票仅本人票事件(面板 eventsPage 降权同口径);他票 404
  {
    const ea = await call("event_query", { type: "probe.note" });
    const evAll = JSON.parse(ea.text).events ?? [];
    assert(!ea.body.result.isError && evAll.some((e) => e.subject === `ticket:${b.ticketId}`), "③admin 查事件全量");
    const ec = await call("event_query", { type: "probe.note" }, "chat-tok");
    const evOwn = JSON.parse(ec.text).events ?? [];
    assert(evOwn.length > 0 && evOwn.every((e) => e.subject === `ticket:${a.ticketId}`), "③普通票查事件仅本人票事件: " + JSON.stringify(evOwn.map((e) => e.subject)));
    const ef = await call("event_query", { ticket_id: b.ticketId }, "chat-tok");
    assert(ef.body.result.isError && ef.text.startsWith("404"), "③普通票查他票事件=404");
  }

  // 查注册面:配置聚合面归 admin/legacy;普通票 403
  {
    const ra = await call("registry_query", {});
    const reg = JSON.parse(ra.text);
    assert(!ra.body.result.isError && ["cron", "triggers", "hooks", "channels"].every((k) => Array.isArray(reg[k])), "③admin 查注册面四类齐全");
    const rf = await call("registry_query", { face: "trigger" });
    const reg1 = JSON.parse(rf.text);
    assert(!rf.body.result.isError && Array.isArray(reg1.trigger) && reg1.hooks === undefined, "③face=trigger 单类");
    const rc = await call("registry_query", {}, "chat-tok");
    assert(rc.body.result.isError && rc.text.startsWith("403"), "③普通票查注册面 403: " + rc.text.slice(0, 80));
  }

  // effect 队列只读:admin 全量,普通票仅本人票效果行;status 过滤
  {
    const qa = await call("effect_query", {});
    const effAll = JSON.parse(qa.text);
    assert(!qa.body.result.isError && effAll.total >= 2 && effAll.rows.some((r) => r.payload?.ticketId === b.ticketId), "③admin effect 队列全量(total=" + effAll.total + ")");
    const qc = await call("effect_query", {}, "chat-tok");
    const effOwn = JSON.parse(qc.text);
    assert(effOwn.total >= 1 && effOwn.rows.every((r) => r.payload?.ticketId === a.ticketId), "③普通票 effect 队列仅本人票效果行(total=" + effOwn.total + ")");
    const qs = await call("effect_query", { status: "failed" });
    assert(JSON.parse(qs.text).rows.every((r) => r.status === "failed"), "③effect status 过滤");
  }

  // 写工具(触发漂移巡检)admin-only:非 admin 403 且零副作用;admin 真触发。
  // 面板/worker 票面在鉴权闸就被拒(/v1/mcp 至少 chat 级,worker 走任务面白名单),403 在 HTTP 层;chat 票面到工具闸,403 在工具层。
  {
    const wv = await call("drift_inspect", {}, "chat-tok");
    assert(wv.body.result.isError && wv.text.startsWith("403"), "③写工具 chat-tok=403(工具闸): " + wv.text.slice(0, 80));
  }
  for (const tok of ["panel-tok", "worker-tok"]) {
    const wv = await wrpc("tools/call", { name: "drift_inspect", arguments: {} }, tok);
    assert(wv.status === 403 || wv.body?.result?.isError === true, `③写工具 ${tok}=403(闸/工具闸): got ${wv.status} ${JSON.stringify(wv.body).slice(0, 80)}`);
  }
  assert(scans === 0, "③403 路径零副作用(巡检未触发)");
  const wa = await call("drift_inspect", {});
  assert(!wa.body.result.isError && scans === 1 && wa.text.includes("webmcp 巡检"), "③admin 触发漂移巡检真执行: " + wa.text.slice(0, 120));

  // 出口脱敏:回包无明文密钥与派生形式,命中处 [REDACTED:*
  for (const [name, args] of [["ticket_query", {}], ["event_query", { type: "probe.note" }], ["effect_query", {}]]) {
    const r = await call(name, args);
    const raw = r.text;
    assert(!raw.includes(SECRET), `③${name} 回包不含明文密钥`);
    assert(!raw.includes(Buffer.from(SECRET).toString("base64")), `③${name} 回包不含密钥 base64 派生形式`);
    assert(raw.includes("[REDACTED"), `③${name} 命中处变 [REDACTED:*]`);
  }

  // 传输形态(issue#152 无状态化):SSE 帧回包(请求作用域) / GET 一律 405 / 通知 202 / 坏体 400 / 匿名 401
  {
    const sseRes = await fetch(`${wbase}/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer admin-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping", params: {} }),
    });
    const sseText = await sseRes.text();
    assert(sseRes.status === 200 && (sseRes.headers.get("content-type") ?? "").includes("text/event-stream"), "③POST SSE 回包 content-type");
    assert(sseText.startsWith("event: message\ndata: "), "③POST SSE 帧形制: " + sseText.slice(0, 60));
    const frame = JSON.parse(sseText.split("\n").find((l) => l.startsWith("data: ")).slice(6));
    assert(frame.id === 99 && JSON.stringify(frame.result) === "{}", "③SSE 帧内 JSON-RPC 响应");

    // issue#152:GET stream 已从 MCP 2026-07-28 修订移除——不论 Accept 都 405(不再 200 长 SSE/心跳)
    for (const accept of ["text/event-stream", "application/json"]) {
      const g = await fetch(`${wbase}/v1/mcp`, { headers: { accept, authorization: "Bearer admin-tok" } });
      assert(g.status === 405, `③GET /v1/mcp(Accept:${accept}) → 405(got ${g.status})`);
      assert(g.headers.get("allow") === "POST", "③405 带 Allow: POST");
    }

    const notif = await fetch(`${wbase}/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer admin-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert(notif.status === 202, "③通知回 202(got " + notif.status + ")");
    const bad = await fetch(`${wbase}/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer admin-tok" },
      body: "not json",
    });
    assert(bad.status === 400, "③坏体 400(got " + bad.status + ")");
    const anon = await fetch(`${wbase}/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert(anon.status === 401, "③匿名 401(got " + anon.status + ")");
  }

  // issue#152 无状态化(对齐 MCP 2026-07-28 Streamable HTTP):无 protocol session、逐请求自包含、并发互不串
  {
    // 不先 initialize 也能直接 tools/call(服务器不记「是否已初始化」);响应无 Mcp-Session-Id。
    const direct = await fetch(`${wbase}/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer admin-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 700, method: "tools/call", params: { name: "ticket_query", arguments: { ticket_id: a.ticketId } } }),
    });
    assert(!direct.headers.get("mcp-session-id"), "③POST 响应无 Mcp-Session-Id(无 protocol session)");
    const directBody = await direct.json();
    assert(direct.status === 200 && directBody.id === 700 && JSON.stringify(directBody).includes(a.ticketId), "③未 initialize 直接 tools/call 可用(无状态)");

    // 并发 N 个 tools/call:每个请求带自己的 id 与不同票,结果必须对号且互不串(零共享会话态)。
    const pairs = [a.ticketId, b.ticketId];
    const conc = await Promise.all(pairs.flatMap((tid, i) => [0, 1].map(async (j) => {
      const id = 1000 + i * 10 + j;
      const resp = await fetch(`${wbase}/v1/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer admin-tok" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ticket_query", arguments: { ticket_id: tid } } }),
      });
      return { id, tid, body: await resp.json() };
    })));
    for (const x of conc) {
      assert(x.body.id === x.id, "③并发响应 id 对号: " + x.body.id);
      const text = JSON.stringify(x.body);
      assert(text.includes(x.tid), "③并发结果含自己的票: " + x.tid);
      const other = pairs.find((t) => t !== x.tid);
      assert(!text.includes(other), "③并发结果不含他票(不串): " + x.tid);
    }
  }

  // 不暴露未登记工具:登记表外工具名一律 -32602;未知方法 -32601
  {
    const un = await call("not_a_registered_tool", {});
    assert(un.body.error?.code === -32602, "③未登记工具名 -32602: " + JSON.stringify(un.body).slice(0, 80));
    const bad = await wrpc("no/such/method", {});
    assert(bad.body.error?.code === -32601, "③未知方法 -32601");
  }

  // issue#146/#147:技能/知识工具(HTTP 面):scope 档位闸 AND grants 闸;skill_get 全文;skill_run 要 use;wiki_search。
  {
    const sl = await call("skill_list", {});
    const adminNames = (JSON.parse(sl.text).skills ?? []).map((s) => s.name).sort();
    assert(!sl.body.result.isError && JSON.stringify(adminNames) === JSON.stringify(["demo", "secret-skill"]), "③admin skill_list 两技能可见: " + JSON.stringify(adminNames));
    assert(!sl.text.includes("BODY_MARKER"), "③skill_list 不含正文");

    const slA = await call("skill_list", {}, "chat-tok");
    const aliceNames = (JSON.parse(slA.text).skills ?? []).map((s) => s.name);
    assert(!slA.body.result.isError && JSON.stringify(aliceNames) === JSON.stringify(["demo"]), "③alice skill_list 只见有 grant 的 demo: " + JSON.stringify(aliceNames));

    const sg = await call("skill_get", { name: "demo" }, "chat-tok");
    assert(!sg.body.result.isError && sg.text.includes("BODY_MARKER_DEMO"), "③skill_get 返回 SKILL.md 全文: " + sg.text.slice(0, 120));
    const sgX = await call("skill_get", { name: "secret-skill" }, "chat-tok");
    const sgN = await call("skill_get", { name: "nope" }, "chat-tok");
    assert(
      sgX.body.result.isError && sgN.body.result.isError && sgX.text === sgN.text && sgX.text.startsWith("404"),
      "③skill_get 不可见与不存在同形 404: " + sgX.text.slice(0, 80),
    );

    // read≠use:alice 对 demo 只有 read → skill_run 404 同形;root 有 use → 真建票(简报=SKILL.md 全文)。
    const srA = await call("skill_run", { skill: "demo" }, "chat-tok");
    assert(srA.body.result.isError && srA.text.startsWith("404") && srA.text === sgN.text, "③skill_run 仅 read grant=404 同形: " + srA.text.slice(0, 80));
    const sr = await call("skill_run", { skill: "demo" });
    const srJson = JSON.parse(sr.text);
    assert(!sr.body.result.isError && typeof srJson.ticket_id === "string" && srJson.skill === "demo", "③admin skill_run 建票: " + sr.text.slice(0, 120));
    const nt = engine.getTicket(srJson.ticket_id);
    assert(!!nt && String(nt.brief ?? "").includes("BODY_MARKER_DEMO"), "③skill_run 票简报=SKILL.md 全文");

    const ws = await call("wiki_search", { query: "demo" });
    const wsJson = JSON.parse(ws.text);
    assert(!ws.body.result.isError && wsJson.query === "demo" && Array.isArray(wsJson.hits), "③wiki_search 形状 {query,hits}: " + ws.text.slice(0, 120));
    const wsE = await call("wiki_search", {});
    assert(wsE.body.result.isError && wsE.text.startsWith("400"), "③wiki_search 缺 query=400");
    const wsA = await call("wiki_search", { query: "demo" }, "chat-tok");
    assert(!wsA.body.result.isError, "③chat 票 wiki_search 可用");

    // 审计:HTTP 面同口径落 mcp.tool_called / mcp.tool_denied(带 tool/scope/user)。
    const evs = engine.db.select().from(schema.domainEvents).all()
      .filter((e) => e.type === "mcp.tool_called" || e.type === "mcp.tool_denied")
      .map((e) => ({ type: e.type, subject: e.subject, data: JSON.parse(e.data ?? "{}") }));
    assert(evs.some((e) => e.type === "mcp.tool_called" && e.data.tool === "skill_list" && e.data.user === "alice" && e.data.scope === "chat" && e.subject === "user:alice"), "③HTTP MCP 审计 mcp.tool_called(tool/scope/user/subject)");
    assert(evs.some((e) => e.type === "mcp.tool_denied" && e.data.tool === "skill_run" && e.data.user === "alice" && String(e.data.reason).includes("404")), "③HTTP MCP 审计 mcp.tool_denied(带 reason)");
  }

  // issue#159:submit_task 上 HTTP 面——建票语义同 /v1/admin/submit(归属=票面 Bearer 主体,自报 user 作废)。
  {
    const st = await call("submit_task", { text: "写一份周报", max_calls: 3 });
    const stJson = JSON.parse(st.text);
    assert(st.status === 200 && !st.body.result.isError && typeof stJson.ticket_id === "string", "③admin submit_task 建票: " + st.text.slice(0, 120));

    const stChat = await call("submit_task", { text: "chat 档建票", user: "mallory" }, "chat-tok");
    const stChatJson = JSON.parse(stChat.text);
    assert(stChat.status === 200 && !stChat.body.result.isError && typeof stChatJson.ticket_id === "string", "③chat 档 submit_task 可调: " + stChat.text.slice(0, 120));
    const tk = engine.getTicket(stChatJson.ticket_id);
    assert(!!tk && triggerUser(tk.trigger) === "alice", "③submit_task 归属=票面身份段(自报 mallory 作废): trigger=" + JSON.stringify(tk?.trigger));

    // worker 档整面被鉴权闸拒(§82 白名单不含 /v1/mcp);即便放行也须在工具/档位层拒,且不得建票(#159-3)。
    const stWorker = await call("submit_task", { text: "worker 想建票" }, "worker-tok");
    assert(stWorker.status === 403 || stWorker.body?.result?.isError === true, "③worker 档 submit_task 必拒: " + JSON.stringify(stWorker.body).slice(0, 120));
  }

  // 新工具覆盖:登记表 web 行的每个工具都至少真调用过一次
  const missing = REG.filter((n) => !webCalled.has(n));
  assert(missing.length === 0, "②登记表工具全覆盖,缺: " + missing);

  web.close();
  engine.db.$client.close();
  rmSync(stateDir, { recursive: true, force: true });
  console.log("MCP-OK web=" + webNames.join(","));
  process.exit(0);

setTimeout(() => fail("TIMEOUT"), 60000);
