// issue#148 B路③ 验收:daemon 回环 MCP 代理——worker 只拿代理 url + ${COSPI_MCP_TOKEN} 占位;上游凭据每请求现解析。
//   ① 有 grant:转发到上游,上游收到的 Authorization 是 env:引用现解析值(改环境变量 → 下一请求即换,不缓存);
//   ② 不可见=不存在:无 grant / 未登记 同一 404 体;匿名 401;坏形制(stdio/自指向/明文凭据)404;env 缺失 502 不回显细节;
//   ③ worker 侧 mcp.json:proxyMcpEntry 只含回环代理 url + 占位;L1 宿主网关 host(10.0.2.101)落盘时改写；
//   ④ 形制闸 parseMcpServerConfig:只认 streamable-HTTP url 形 + env: 引用。
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Grants, ResourceResolver, openEngine, setPrincipal } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { handleMcpProxy, parseMcpServerConfig, proxyMcpEntry } from "../packages/cli/src/mcpproxy.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { writeAgentDir } from "../packages/kernel/src/agentdir.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};
const sandbox = mkdtempSync(join(tmpdir(), "mcp-proxy-test-"));

// 上游假 MCP 服务:记录收到的 Authorization/头/体。
let lastAuth = null;
let lastExtra = null;
let lastBody = "";
const upstream = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    lastAuth = req.headers.authorization ?? null;
    lastExtra = req.headers["x-extra"] ?? null;
    lastBody = Buffer.concat(chunks).toString("utf8");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, id: 1 }));
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const upUrl = `http://127.0.0.1:${upstream.address().port}/mcp`;

const stateDir = join(sandbox, "state");
mkdirSync(join(stateDir, "config"), { recursive: true });
writeFileSync(
  join(stateDir, "config", "mcp.json"),
  JSON.stringify({
    mcpServers: {
      up: { url: upUrl, headers: { Authorization: "env:UP_TOKEN", "X-Extra": "plain-extra" } },
      noenv: { url: upUrl, headers: { Authorization: "env:MISSING_MCP_TOKEN" } },
      dead: { url: "http://127.0.0.1:1/mcp" },
      stdio: { command: "node", args: ["x.js"] },
      self: { url: "http://127.0.0.1:3470/v1/mcp" },
      litsecret: { url: upUrl, headers: { Authorization: "sk-1234567890abcdef" } },
    },
  }),
);
const engine = openEngine(stateDir);
const grants = new Grants(engine.db, { defaultPolicy: "deny" });
const mcpPath = join(stateDir, "config", "mcp.json");
for (const k of ["up", "noenv", "dead", "stdio", "self", "litsecret"]) grants.upsertResource({ id: `mcp:${k}`, type: "mcp", path: mcpPath });
for (const k of ["up", "noenv", "dead", "stdio", "self", "litsecret"]) grants.grant("person:alice", `mcp:${k}`, "use");
const resolver = new ResourceResolver(grants);

// 代理挂到真 http 服务器(handleMcpProxy 的真实 res 形态;鉴权闸在真实 daemon 里由 makeAuthGate 挂 principal)。
const proxy = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://proxy.local");
  const auth = req.headers.authorization;
  if (auth === "Bearer alice") setPrincipal(req, { user: "alice", scope: "worker", assignment: "asg-1" });
  else if (auth === "Bearer bob") setPrincipal(req, { user: "bob", scope: "worker", assignment: "asg-2" });
  void handleMcpProxy(req, res, url, { engine, resolver, stateDir }).then((handled) => {
    if (!handled) {
      res.writeHead(418, { "content-type": "text/plain" });
      res.end("not proxy");
    }
  });
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${proxy.address().port}`;
const call = async (path, opts = {}) => {
  const method = opts.method ?? "POST";
  const headers = { "content-type": "application/json", ...(opts.auth ? { authorization: `Bearer ${opts.auth}` } : {}) };
  const r = await fetch(base + path, {
    method,
    headers,
    ...(method === "GET" ? {} : { body: JSON.stringify(opts.body ?? { jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
  });
  return { status: r.status, text: await r.text() };
};

// ① 有 grant:转发成功 + 上游收到的 Authorization 由 env: 现解析。
{
  // env 引用值即完整 header 值(如 "Bearer xxx"——与 gw.json 的 env: 引用同口径)。
  process.env.UP_TOKEN = "Bearer token-1";
  const r = await call("/mcp-proxy/up", { auth: "alice" });
  ok(r.status === 200 && JSON.parse(r.text).ok === true, "有 grant:转发到上游 200");
  ok(lastAuth === "Bearer token-1" && lastExtra === "plain-extra", "上游收到 env: 解析后的 Authorization 与透传头");
  ok(lastBody.includes("tools/list"), "请求体透传到上游");
  process.env.UP_TOKEN = "Bearer token-2";
  await call("/mcp-proxy/up", { auth: "alice" });
  ok(lastAuth === "Bearer token-2", "每请求现解析(改环境变量 → 下一请求即换,不缓存)");
  const evCount = (kind) => engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type=?").get(kind).n;
  ok(evCount("mcp.proxy") >= 2, `代理层审计落域事件 mcp.proxy(谁/哪个 server/状态;计数 ${evCount("mcp.proxy")})`);
  const rGet = await call("/mcp-proxy/up", { auth: "alice", method: "GET" });
  ok(rGet.status === 200, "GET 方法同样转发(SSE/流式面)");
}

// ② 不可见=不存在 + 匿名 + 坏形制 + env 缺失 + 上游不可达。
{
  const unauth = await call("/mcp-proxy/up", {});
  ok(unauth.status === 401, "匿名(无 principal)→ 401");
  const noGrant = await call("/mcp-proxy/up", { auth: "bob" });
  const noSuch = await call("/mcp-proxy/nope", { auth: "alice" });
  ok(noGrant.status === 404 && noSuch.status === 404 && noGrant.text === noSuch.text, "无 grant 与不存在同一 404 体(不可见=不存在)");
  ok(engine.db.$client.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='mcp.refused'").get().n >= 2, "拒绝面落域事件 mcp.refused(可审计)");
  ok((await call("/mcp-proxy/stdio", { auth: "alice" })).status === 404, "stdio command/args 条目 → 404");
  ok((await call("/mcp-proxy/self", { auth: "alice" })).status === 404, "自指向 /v1/mcp 条目 → 404");
  ok((await call("/mcp-proxy/litsecret", { auth: "alice" })).status === 404, "headers 明文凭据条目 → 404");
  const noenv = await call("/mcp-proxy/noenv", { auth: "alice" });
  ok(noenv.status === 502 && noenv.text.includes("upstream credential unavailable"), "env 引用缺失 → 502 通用文案(不回显细节)");
  const dead = await call("/mcp-proxy/dead", { auth: "alice" });
  ok(dead.status === 502, "上游不可达 → 502");
  const other = await call("/other/path", { auth: "alice" });
  ok(other.status === 418 && other.text === "not proxy", "非 /mcp-proxy 路径不接管(交后续路由)");
}

// ③ worker 侧 mcp.json:代理 url + ${COSPI_MCP_TOKEN} 占位;L1 宿主机 host 改写。
{
  const e = proxyMcpEntry("up", 3470);
  ok(e.url === "http://127.0.0.1:3470/mcp-proxy/up" && e.headers.Authorization === "Bearer ${COSPI_MCP_TOKEN}", "proxyMcpEntry:回环代理 url + 占位头");
  const s = JSON.stringify(e);
  ok(!s.includes("env:") && !s.includes(upUrl), "worker 侧条目不含上游 url 与 env: 引用");
  const d1 = join(sandbox, "agentdir-loop");
  writeAgentDir(d1, "127.0.0.1", 3470, ["worker"], "tok", { mcpServers: { up: e } });
  const m1 = JSON.parse(readFileSync(join(d1, "mcp.json"), "utf8"));
  ok(m1.mcpServers.up.url === "http://127.0.0.1:3470/mcp-proxy/up", "L0 落盘保持 127.0.0.1 代理 url");
  ok((statSync(join(d1, "mcp.json")).mode & 0o777) === 0o600, "mcp.json 0600");
  const d2 = join(sandbox, "agentdir-l1");
  writeAgentDir(d2, "10.0.2.101", 3470, ["worker"], "tok", { mcpServers: { up: e } });
  const m2 = JSON.parse(readFileSync(join(d2, "mcp.json"), "utf8"));
  ok(m2.mcpServers.up.url === "http://10.0.2.101:3470/mcp-proxy/up", "L1 落盘改写主机为宿主网关(10.0.2.101)");
  const d3 = join(sandbox, "agentdir-none");
  writeAgentDir(d3, "127.0.0.1", 3470, ["worker"], "tok", {});
  ok(!existsSync(join(d3, "mcp.json")), "无放行 MCP=不落 mcp.json");
}

// ④ 形制闸单一真源。
{
  ok(parseMcpServerConfig("up", { url: upUrl, headers: { Authorization: "env:UP_TOKEN" } }) !== null, "合法条目通过");
  ok(parseMcpServerConfig("cospi", { url: upUrl }) === null, "名为 cospi 的自指向条目拒");
  ok(parseMcpServerConfig("self", { url: "http://127.0.0.1:3470/v1/mcp" }) === null, "指向 /v1/mcp 的自指向拒");
  ok(parseMcpServerConfig("s", { command: "node" }) === null, "stdio command 拒");
  ok(parseMcpServerConfig("s", { url: "ftp://x/y" }) === null, "非 http(s) 协议拒");
  ok(parseMcpServerConfig("s", { url: "not a url" }) === null, "坏 url 拒");
  ok(parseMcpServerConfig("s", { url: upUrl, headers: { Authorization: "sk-1234567890abcdef" } }) === null, "明文凭据 header 拒");
}

// ⑤ 真鉴权闸(makeAuthGate,不再用 setPrincipal 伪造票面绕闸):worker 白名单必须放行 /mcp-proxy/ 与 /v1/tickets(落票整改 P0-1 + 受控落票口)。
{
  process.env.UP_TOKEN = "Bearer token-1";
  const stateDir5 = join(sandbox, "gate");
  mkdirSync(join(stateDir5, "config"), { recursive: true });
  writeFileSync(join(stateDir5, "config", "mcp.json"), JSON.stringify({ mcpServers: { up: { url: upUrl, headers: { Authorization: "env:UP_TOKEN" } } } }));
  const engine5 = openEngine(stateDir5);
  const grants5 = new Grants(engine5.db, { defaultPolicy: "deny" });
  grants5.upsertResource({ id: "mcp:up", type: "mcp", path: join(stateDir5, "config", "mcp.json") });
  grants5.grant("person:w1", "mcp:up", "use"); // 主体键=person:<user>(与主链 `person:alice` 同形制;裸 user 查不到=404)
  const resolver5 = new ResourceResolver(grants5);
  const asg = engine5.submit({ text: "母票", user: "w1", channel: "cli" });
  const gate = makeAuthGate(undefined, () => ({
    "wk-tok": { user: "w1", scope: "worker", assignment: asg.assignmentId },
    "panel-tok": { user: "viewer", scope: "panel" },
  }));
  const server5 = createGwServer({
    config: { aliases: {} },
    reload: () => ({ aliases: {} }),
    recordLedger: () => {},
    auth: gate,
    // 必须 await:handleMcpProxy 是 async,不 await 则 Promise 真值让 `||` 短断 → /v1/tickets 永远进不了 adminRouter。
    admin: async (req, res, url) => (await handleMcpProxy(req, res, url, { engine: engine5, resolver: resolver5, stateDir: stateDir5 })) || adminRouter(engine5, undefined, req, res, url),
  });
  await new Promise((r) => server5.listen(0, "127.0.0.1", r));
  const base5 = `http://127.0.0.1:${server5.address().port}`;
  const call5 = async (path, token, body) => {
    const r = await fetch(base5 + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body ?? { jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    return { status: r.status, text: await r.text() };
  };
  const wk = await call5("/mcp-proxy/up", "wk-tok");
  ok(wk.status === 200 && JSON.parse(wk.text).ok === true, `真闸:worker 票面打 /mcp-proxy/up 放行(got ${wk.status};修复前=403「任务面白名单外」)`);
  const panel = await call5("/mcp-proxy/up", "panel-tok");
  ok(panel.status === 403, `对照:panel 票面同路 = 403(白名单收窄未扩面)(got ${panel.status})`);
  const wkTickets = await call5("/v1/tickets", "wk-tok", { text: "派生:核对账单" });
  ok(wkTickets.status === 201, `真闸:worker 票面打 /v1/tickets 放行到 handler(201;修复前=gate 403)(got ${wkTickets.status})`);
  const panelTickets = await call5("/v1/tickets", "panel-tok", { text: "派生:核对账单" });
  ok(panelTickets.status === 403, "panel 票面 /v1/tickets=403(任务面封闭词表未扩面)");
  server5.close();
  server5.closeAllConnections?.();
  engine5.db.$client.close();
  rmSync(stateDir5, { recursive: true, force: true });
}

upstream.close();
upstream.closeAllConnections?.();
proxy.close();
proxy.closeAllConnections?.();
rmSync(sandbox, { recursive: true, force: true });
if (failures > 0) {
  console.error(`mcp-proxy-test: FAIL(${failures} 项)`);
  process.exit(1);
}
console.log("mcp-proxy-test: OK");
