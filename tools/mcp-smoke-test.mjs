// MCP 工具面验收(docs/DESIGN.md §4.2 登记表 = 真源;issue#96 §3 webmcp):
//   ① 登记表一致性:DESIGN §4.2「MCP 工具登记表」解析出 stdio/web 面工具名,两面 tools/list 各自与登记表行集合相等(多出/少了都红);
//   ② stdio 窄门(@cospi/mcp):回环 mock daemon(仅 5 个端点)+ spawn packages/mcp/src/main.ts(stdio)。
//      走真实 MCP JSON-RPC:initialize → tools/list(登记表 stdio 行)→ tools/call
//      wiki_search/task_status/submit_task/usage_query/skill_list/skill_run/format_list/format_get,断言归属默认值(user=mcp)与透传、
//      sandbox→envTier=l1、usage 范围参数、skill 面空清单/未知 skill=404、format 按票渠道过滤(两渠道夹具)、daemon 不可达时 isError。
//      门面 stateDir 隔离到临时 COSPI_HOME(无票表=开放面,零机器态依赖)。无需真 daemon;
//   ③ web 工具面(daemon /v1/mcp,HTTP/SSE):真 Engine + createGwServer + 真鉴权闸 + adminRouter——
//      逐工具覆盖查票/查账/查事件/查注册面/effect 队列/触发漂移巡检;分权:admin/legacy 全量、
//      普通票仅本人(跨 user 查询与聚合 403)、写工具非 admin 403、注册面聚合归 admin;
//      未登记工具名 -32602;回包过 vault.redact(无明文密钥);请求作用域 SSE 帧回包;无状态(#152:无
//      Mcp-Session-Id、未 initialize 可直接 tools/call、并发不串、GET stream 已移除→405);匿名 401。
// 自含、确定性,CI 常跑。
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, Grants, schema } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---- ① 登记表(DESIGN §4.2)解析:两面各自只出登记清单内工具 ----
const design = readFileSync(join(root, "docs", "DESIGN.md"), "utf8");
const section = design.split(/\n### 4\.2 /)[1]?.split(/\n## /)[0] ?? "";
const tableRows = [...section.matchAll(/^\| `([a-z_]+)` \| (stdio|web) \|/gm)].map((m) => ({ name: m[1], face: m[2] }));
const REG = {
  stdio: tableRows.filter((r) => r.face === "stdio").map((r) => r.name).sort(),
  web: tableRows.filter((r) => r.face === "web").map((r) => r.name).sort(),
};

const seen = []; // mock daemon 收到的请求
let wikiHits = 0;
// mock 票 → 渠道(issue#134 format_list/format_get 按票渠道过滤用):tkt_chA=chat-a(只 brief),其余=chat-b(report+approval)。
const mockTicketChannel = (id) => (id === "tkt_chA" ? "chat-a" : "chat-b");

const daemon = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/v1/admin/submit") {
      res.end(JSON.stringify({ ok: true, ticketId: "tkt_mock1", assignmentId: "asg_mock1" }));
    } else if (url.pathname === "/v1/admin/tickets") {
      res.end(JSON.stringify({ tickets: [{ id: "tkt_mock1", stage: "ready", title: "x", visibility: "public" }] }));
    } else if (url.pathname === "/v1/admin/ticket") {
      res.end(JSON.stringify({ ticket: { id: url.searchParams.get("id"), stage: "ready", visibility: "public", channel: mockTicketChannel(url.searchParams.get("id")) } }));
    } else if (url.pathname === "/v1/wiki/search") {
      wikiHits = 1;
      res.end(JSON.stringify({ query: url.searchParams.get("q"), hits: [{ repo: "demo", path: "overview.md", title: "t", snippet: "s" }] }));
    } else if (url.pathname === "/v1/usage") {
      res.end(JSON.stringify({ rows: [{ user: url.searchParams.get("user") ?? "mcp", basis: "reported_external", transport: "external", calls: 1, cost: 0.1 }] }));
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no route " + url.pathname }));
    }
  });
});

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

daemon.listen(0, "127.0.0.1", async () => {
  assert(REG.stdio.length > 0 && REG.web.length > 0, "①DESIGN §4.2 登记表可解析(stdio=" + REG.stdio + " web=" + REG.web + ")");
  const base = `http://127.0.0.1:${daemon.address().port}/v1`;
  // 门面 stateDir 隔离(无 principals.json/daemon.secret=开放面;归属钉死,不吃机器/CI 环境态)。
  const facadeHome = mkdtempSync(join(tmpdir(), "cospi-mcp-stdio-"));
  // issue#134:门面 stateDir 的 config/output.json 两渠道夹具——chat-a 只准 brief;chat-b 准 report/approval。
  mkdirSync(join(facadeHome, "config"), { recursive: true });
  writeFileSync(
    join(facadeHome, "config", "output.json"),
    JSON.stringify({
      version: 1,
      channels: {
        "*": { format: "report" },
        "chat-a": { format: "brief", capabilities: { formats: ["brief"] } },
        "chat-b": { format: "report", capabilities: { formats: ["report", "approval"] } },
      },
    }),
  );
  const child = spawn(process.execPath, ["packages/mcp/src/main.ts"], {
    env: { ...process.env, COSPI_URL: base, COSPI_HOME: facadeHome, COSPI_TOKEN: "", COSPI_MCP_USER: "mcp", COSPI_MCP_PERSON: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });

  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        fail("bad jsonrpc line: " + line.slice(0, 120));
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let seq = 0;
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
  const textOf = (res) => res.result.content.map((c) => c.text).join("");

  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  });
  assert(init.result?.serverInfo?.name === "cospi", "bad initialize: " + JSON.stringify(init).slice(0, 160));
  await rpc("notifications/initialized", {}, true);

  const list = await rpc("tools/list", {});
  const names = (list.result?.tools ?? []).map((t) => t.name).sort();
  // ① 登记表一致性:stdio 面 tools/list == 登记表 stdio 行。
  assert(JSON.stringify(names) === JSON.stringify(REG.stdio), "①stdio tools == 登记表 stdio 行: " + names);
  const submitTool = list.result.tools.find((t) => t.name === "submit_task");
  assert(submitTool.inputSchema?.properties?.text?.type === "string", "submit_task schema: " + JSON.stringify(submitTool.inputSchema).slice(0, 200));

  const w = await rpc("tools/call", { name: "wiki_search", arguments: { query: "登录限流", repo: "demo" } });
  assert(!w.result.isError && textOf(w).includes("tkt") === false && textOf(w).includes("demo"), "wiki_search: " + textOf(w).slice(0, 120));
  assert(seen.some((r) => r.path === "/v1/wiki/search" && r.query.q === "登录限流" && r.query.repo === "demo"), "daemon 未收到 wiki 请求");

  const s = await rpc("tools/call", { name: "submit_task", arguments: { text: "做点事", alias: "cheap", sandbox: true } });
  const sBody = JSON.parse(seen.filter((r) => r.path === "/v1/admin/submit").pop().body);
  assert(textOf(s).includes("tkt_mock1"), "submit 返回: " + textOf(s).slice(0, 120));
  assert(sBody.user === "mcp" && sBody.channel === "mcp" && sBody.alias === "cheap" && sBody.envTier === "l1", "submit 归属/参数: " + JSON.stringify(sBody));

  const s2 = await rpc("tools/call", { name: "submit_task", arguments: { text: "y", user: "alice", channel: "mcp:cli" } });
  assert(s2.result && !s2.result.isError, "submit2 isError");
  const s2Body = JSON.parse(seen.filter((r) => r.path === "/v1/admin/submit").pop().body);
  assert(s2Body.user === "alice" && s2Body.channel === "mcp:cli" && s2Body.envTier === undefined, "submit 透传: " + JSON.stringify(s2Body));

  const st = await rpc("tools/call", { name: "task_status", arguments: { ticket_id: "tkt_mock1" } });
  assert(textOf(st).includes("tkt_mock1"), "task_status: " + textOf(st).slice(0, 120));

  const u = await rpc("tools/call", { name: "usage_query", arguments: {} });
  assert(!u.result.isError && textOf(u).includes("reported_external"), "usage_query: " + textOf(u).slice(0, 120));
  assert(seen.some((r) => r.path === "/v1/usage" && r.query.user === "mcp"), "usage_query 未带 user 时按主体(默认 mcp)收窄");
  const u2 = await rpc("tools/call", { name: "usage_query", arguments: { user: "alice" } });
  assert(!u2.result.isError, "usage_query(user) isError");
  assert(seen.some((r) => r.path === "/v1/usage" && r.query.user === "alice"), "usage_query user 过滤未传给 daemon");

  // #119 skill 面形制:skill_list 空清单(无技能目录);skill_run 未知 skill=404(不可见与不存在同形)。
  const sl = await rpc("tools/call", { name: "skill_list", arguments: {} });
  assert(!sl.result.isError && textOf(sl).includes('"skills": []'), "skill_list 空技能面: " + textOf(sl).slice(0, 120));
  const sr = await rpc("tools/call", { name: "skill_run", arguments: { skill: "nope" } });
  assert(sr.result.isError && textOf(sr).startsWith("404"), "skill_run 未知 skill=404: " + textOf(sr).slice(0, 80));

  // issue#134 G5: format_list/format_get —— 按票渠道过滤(两渠道两 format 夹具各一断言)+ list 无 schema / get 含完整 schema(z.toJSONSchema 描述在位)。
  const flAll = await rpc("tools/call", { name: "format_list", arguments: {} });
  const flAllJson = JSON.parse(textOf(flAll));
  assert(
    !flAll.result.isError && flAllJson.formats.map((f) => f.id).join(",") === "report,approval,brief" && !textOf(flAll).includes("$schema"),
    "format_list 未给渠道=全表 3 个且不带 schema: " + textOf(flAll).slice(0, 140),
  );
  const flA = await rpc("tools/call", { name: "format_list", arguments: { channel: "chat-a" } });
  assert(!flA.result.isError && JSON.parse(textOf(flA)).formats.map((f) => f.id).join(",") === "brief", "format_list 渠道夹具 chat-a:只 brief: " + textOf(flA).slice(0, 140));
  const flB = await rpc("tools/call", { name: "format_list", arguments: { channel: "chat-b" } });
  assert(!flB.result.isError && JSON.parse(textOf(flB)).formats.map((f) => f.id).join(",") === "report,approval", "format_list 渠道夹具 chat-b:report+approval: " + textOf(flB).slice(0, 140));
  const flT = await rpc("tools/call", { name: "format_list", arguments: { ticket_id: "tkt_mock1" } });
  assert(!flT.result.isError && JSON.parse(textOf(flT)).formats.map((f) => f.id).join(",") === "report,approval", "format_list 按 ticket_id 取票面渠道(chat-b)收窄: " + textOf(flT).slice(0, 140));
  assert(seen.some((r) => r.path === "/v1/admin/ticket" && r.query.id === "tkt_mock1"), "format_list(ticket_id) 查票取渠道");
  const flTA = await rpc("tools/call", { name: "format_list", arguments: { ticket_id: "tkt_chA" } });
  assert(!flTA.result.isError && JSON.parse(textOf(flTA)).formats.map((f) => f.id).join(",") === "brief", "format_list 按 ticket_id=tkt_chA 取到 chat-a: " + textOf(flTA).slice(0, 140));
  const fg = await rpc("tools/call", { name: "format_get", arguments: { id: "report", channel: "chat-b" } });
  assert(!fg.result.isError && textOf(fg).includes("$schema") && textOf(fg).includes("文本块(Text)"), "format_get 含完整 JSON Schema 与 z.toJSONSchema 描述: " + textOf(fg).slice(0, 140));
  const fgX = await rpc("tools/call", { name: "format_get", arguments: { channel: "chat-b", id: "brief" } });
  assert(fgX.result.isError && textOf(fgX).startsWith("404"), "format_get 渠道外=404 同形: " + textOf(fgX).slice(0, 80));
  const fgU = await rpc("tools/call", { name: "format_get", arguments: { id: "nope" } });
  assert(fgU.result.isError && textOf(fgU).startsWith("404"), "format_get 未注册=404 同形: " + textOf(fgU).slice(0, 80));

  child.stdin.end();
  child.kill();
  daemon.close();
  rmSync(facadeHome, { recursive: true, force: true });

  // ---- ③ web 工具面(/v1/mcp):真链查票/账/事件 + 分权 + 脱敏 + HTTP/SSE ----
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
  const a = engine.submit({ text: `alice 排障任务 ${SECRET}`, user: "alice", channel: "im", alias: "worker" });
  const b = engine.submit({ text: "bob 的任务", user: "bob", channel: "im", alias: "worker" });
  const led = (id, user, t, cost) => ({
    gw_request_id: id, ts: iso(), user, channel: "im", purpose: "worker",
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
    auth: makeAuthGate(undefined, () => ({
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
  assert(JSON.stringify(webNames) === JSON.stringify(REG.web), "①web tools == 登记表 web 行: " + webNames);
  assert((wl.body.result?.tools ?? []).every((t) => t.inputSchema?.type === "object"), "③web 工具 schema 形制(object)");

  // issue#159(已定 B):清单按票面档位收窄,且与 tools/call 准入同源——chat 档看不见 admin 专属工具。
  // 反误报:把 daemon 侧档位闸摘掉,这里必红(不是「包含」放水)。
  {
    const ADMIN_ONLY = ["registry_query", "drift_inspect"]; // 与 routes.ts WEB_TOOL_SCOPES 同源(缺档=全档)
    const wlChat = await wrpc("tools/list", {}, "chat-tok");
    const chatNames = (wlChat.body.result?.tools ?? []).map((t) => t.name).sort();
    assert(
      JSON.stringify(chatNames) === JSON.stringify(REG.web.filter((n) => !ADMIN_ONLY.includes(n))),
      "①chat 档可见集 = 登记表 web 行 − admin 专属: " + chatNames,
    );
  }

  // 查票:admin 全量,普通票仅本人票;他票详情 404(不可见与不存在同形)
  {
    const ta = await call("ticket_query", {});
    const tickets = JSON.parse(ta.text).tickets ?? [];
    assert(!ta.body.result.isError && tickets.length === 2, "③admin ticket_query 全量(2 票): got " + tickets.length);
    const tc = await call("ticket_query", {}, "chat-tok");
    const own = JSON.parse(tc.text).tickets ?? [];
    assert(!tc.body.result.isError && own.length === 1 && own[0].user === "alice", "③普通票 ticket_query 仅本人票: " + JSON.stringify(own.map((t) => t.user)));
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
    assert(!uc.body.result.isError && rows.length > 0 && rows.every((r) => r.user === "alice"), "③普通票查账只见本人: " + JSON.stringify(rows.map((r) => r.user)));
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
    assert(!!tk && tk.user === "alice", "③submit_task 归属=票面 user(自报 mallory 作废): user=" + JSON.stringify(tk?.user));

    // worker 档整面被鉴权闸拒(§82 白名单不含 /v1/mcp);即便放行也须在工具/档位层拒,且不得建票(#159-3)。
    const stWorker = await call("submit_task", { text: "worker 想建票" }, "worker-tok");
    assert(stWorker.status === 403 || stWorker.body?.result?.isError === true, "③worker 档 submit_task 必拒: " + JSON.stringify(stWorker.body).slice(0, 120));
  }

  // 新工具覆盖:登记表 web 行的每个工具都至少真调用过一次
  const missing = REG.web.filter((n) => !webCalled.has(n));
  assert(missing.length === 0, "③登记表 web 工具全覆盖,缺: " + missing);

  web.close();
  engine.db.$client.close();
  rmSync(stateDir, { recursive: true, force: true });
  console.log("MCP-OK stdio=" + names.join(",") + " web=" + webNames.join(","));
  process.exit(0);
});

setTimeout(() => fail("TIMEOUT"), 60000);
