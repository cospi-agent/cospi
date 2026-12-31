// issue#112 面板身份三档验收(owner 设备信任/受邀认领/fail-closed;team OIDC 不在本单):
//   ① 魔法链接:兑换→cookie(HttpOnly/SameSite)+设备票落 principals(label=设备名);同链接二次打开失效(一次性);
//   ② URL hash 清洗(SPA 兑换即焚,票不留痕地址栏;源码锚点);
//   ③ 长效 cookie:principals 持久(重启仍效=重读文件即认);吊销设备→401(真故障用例);
//   ④ 配对码:过期拒/重用拒(各一用例);
//   ⑤ 受邀链:认领码一次性(重放拒)、chat 票按人收窄(只见面本人)、越权访问他人票 403、吊销即拒;
//   ⑥ fail-closed:匿名管理面 403、伪造票 401、登录票冒充认领码拒、批量越权尝试全 401/403。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/local.ts";
import { setPrincipal } from "../packages/core/src/principal.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import { makeAuthGate } from "../packages/modelgw/src/index.ts";
import { readPrincipals, revokeToken } from "../packages/cli/src/tokens.ts";

const ROOT = join(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "panel-auth-"));
const engine = openEngine(home);
const panel = mountPanel(engine);

// —— 远端调用骨架(同 panel-ux-test:mock req/res;POST 体经 data/end 送达) ——
function mockReq(method = "GET", body) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { "content-type": "application/json" };
  req.destroy = () => {};
  queueMicrotask(() => {
    if (body !== undefined) req.emit("data", Buffer.from(body));
    req.emit("end");
  });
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
      // Node 语义:writeHead 与 setHeader 合并(同名以 writeHead 为准)——cookie 走 setHeader 不被覆盖。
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
async function call(path, { method = "GET", body, principal } = {}) {
  const req = mockReq(method, body);
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  await adminRouter(engine, undefined, req, res, new URL(path, "http://t.local"), undefined, undefined);
  await res.done;
  const text = Buffer.concat(res.chunks).toString("utf8");
  return { status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) };
}
async function panelCall(path, principal) {
  const req = mockReq();
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  panel(req, res, new URL(path, "http://t.local"));
  await res.done;
  const text = Buffer.concat(res.chunks).toString("utf8");
  return { status: res.statusCode, text, json: () => JSON.parse(text) };
}
const cookieOf = (r) => String(r.headers["set-cookie"] ?? "").split(";")[0];
const gate = () => makeAuthGate(() => [], () => readPrincipals(home));
const gatePass = async (cookie) => {
  const challenge = await gate().check(new Request("http://t.local/panel/state", { headers: { cookie } }), new URL("http://t.local/panel/state"));
  return challenge === null;
};

// ① 魔法链接:兑换→cookie+设备票;一次性
{
  const t = engine.loginTicketIssue("magic", "root", "admin");
  const r = await call("/v1/auth/exchange", { method: "POST", body: JSON.stringify({ code: t.code }) });
  assert.equal(r.status, 200, `兑换成功:${r.text}`);
  const cookie = cookieOf(r);
  assert.match(cookie, /^cospi_token=tk_[0-9a-f]{48}$/, "cookie 本体=设备票(tk_)");
  assert.match(String(r.headers["set-cookie"]), /HttpOnly/, "cookie HttpOnly");
  assert.match(String(r.headers["set-cookie"]), /SameSite=Strict/, "cookie SameSite=Strict");
  const entry = readPrincipals(home)[cookie.slice("cospi_token=".length)];
  assert.equal(entry?.label, "魔法链接设备", "设备票带 label 落 principals");
  assert.ok(entry?.created_ts, "设备票记发放时间");
  assert.ok(await gatePass(cookie), "设备票过闸(兑换即登录)");
  const again = await call("/v1/auth/exchange", { method: "POST", body: JSON.stringify({ code: t.code }) });
  assert.equal(again.status, 401, "同链接二次打开失效(一次性)");
  assert.ok(again.json().error.includes("一次性"), `重用拒因点明一次性:${again.json().error}`);
  console.log("① 魔法链接兑换/一次性: OK");
}

// ② URL hash 清洗(票即焚,不留痕地址栏)
{
  const app = readFileSync(join(ROOT, "packages/webview/ui/src/App.tsx"), "utf8");
  assert.ok(app.includes("replaceState"), "SPA 兑换前清洗 URL hash");
  assert.ok(/#&\]ticket=/.test(app) && /#&\]claim=/.test(app), "hash 双票(ticket/claim)解析");
  console.log("② URL hash 清洗: OK");
}

// ③ 长效 cookie(重启仍效=文件持久)+ 吊销即 401(真故障用例)
{
  const t = engine.loginTicketIssue("magic", "root", "admin");
  const r = await call("/v1/auth/exchange", { method: "POST", body: JSON.stringify({ code: t.code }) });
  const cookie = cookieOf(r);
  assert.ok(await gatePass(cookie), "重启前过闸");
  // "重启 daemon" = 全新 Engine+闸实例,只认 principals.json 持久面(主句柄不动,后续用例继续用)
  const engine2 = openEngine(home);
  engine2.db.$client.close();
  assert.ok(await gatePass(cookie), "重启后仍有效(principals 持久,每次现读)");
  const token = cookie.slice("cospi_token=".length);
  revokeToken(home, token, { match: "key" });
  assert.equal(await gatePass(cookie), false, "吊销设备后 401(真故障:旧 cookie 即刻拒)");
  console.log("③ 长效 cookie/吊销 401: OK");
}

// ④ 配对码:过期拒/重用拒
{
  const exp = engine.loginTicketIssue("pair", "root", "admin");
  engine.db.$client.prepare("UPDATE claim_code SET expires_ts='2000-01-01T00:00:00.000Z' WHERE code=?").run(exp.code);
  const late = await call("/v1/auth/pair", { method: "POST", body: JSON.stringify({ code: exp.code }) });
  assert.equal(late.status, 401, "过期配对码拒");
  assert.ok(late.json().error.includes("过期"), `拒因点明过期:${late.json().error}`);
  assert.match(exp.code, /^\d{6}$/, "配对码 6 位");
  const ok = await call("/v1/auth/pair", { method: "POST", body: JSON.stringify({ code: exp.code }) });
  assert.equal(ok.status, 401, "过期码兑换后仍拒(不复用)");
  const fresh = engine.loginTicketIssue("pair", "root", "admin");
  assert.equal((await call("/v1/auth/pair", { method: "POST", body: JSON.stringify({ code: fresh.code }) })).status, 200, "在效配对码兑换成功");
  const reuse = await call("/v1/auth/pair", { method: "POST", body: JSON.stringify({ code: fresh.code }) });
  assert.equal(reuse.status, 401, "重用拒(一次性)");
  console.log("④ 配对码过期/重用: OK");
}

// ⑤ 受邀链:认领一次性 + 按人收窄 + 越权 403 + 吊销即拒
{
  const alice = engine.submit({ text: "alice 的单", trigger: "@local/test/alice", consumer: "alice" });
  const bob = engine.submit({ text: "bob 的单", trigger: "@local/test/bob", consumer: "bob" });
  const inv = engine.claimIssue("panel", "bob-handle");
  const r = await call("/v1/auth/claim", { method: "POST", body: JSON.stringify({ code: inv.code, person: "bob" }) });
  assert.equal(r.status, 200, `认领成功:${r.text}`);
  assert.equal(r.json().scope, "chat", "受邀者默认 chat 级(§33.6 按人收窄面)");
  const cookie = cookieOf(r);
  assert.ok(await gatePass(cookie), "受邀者设备票过闸");
  const replay = await call("/v1/auth/claim", { method: "POST", body: JSON.stringify({ code: inv.code, person: "mallory" }) });
  assert.equal(replay.status, 401, "认领码重放拒(一次性)");
  // 按人收窄:bob 只见面本人票
  const BOB = { user: "bob", scope: "chat" };
  const st = (await panelCall("/panel/state", BOB)).json();
  const seen = st.tickets.map((t) => t.id);
  assert.ok(seen.includes(bob.ticketId) && !seen.includes(alice.ticketId), `按人收窄(只见 bob 自己的票):${JSON.stringify(seen)}`);
  // 越权访问他人票 403
  const foreign = await panelCall(`/panel/report?ticket=${alice.ticketId}`, BOB);
  assert.equal(foreign.status, 403, "越权访问他人票 403");
  // 吊销即拒(票面+身份双撤)
  revokeToken(home, cookie.slice("cospi_token=".length), { match: "key" });
  assert.equal(await gatePass(cookie), false, "吊销票面即拒");
  engine.revokeIdentity("panel", "bob-handle");
  assert.ok(engine.db.$client.prepare("SELECT revoked_ts FROM identity WHERE provider='panel' AND external_id='bob-handle'").get().revoked_ts, "身份吊销留痕(revoked_ts)");
  console.log("⑤ 受邀链: OK");
}

// ⑥ fail-closed:匿名/伪造/混用批量全拒
{
  assert.equal((await call("/v1/admin/tokens")).status, 403, "匿名管理面 403");
  assert.equal((await call("/v1/admin/invites")).status, 403, "匿名邀请面 403");
  assert.equal((await call("/v1/auth/exchange", { method: "POST", body: JSON.stringify({ code: "FORGED" }) })).status, 401, "伪造票 401");
  assert.equal((await call("/v1/auth/exchange", { method: "POST", body: "not-json" })).status, 400, "坏体 400");
  assert.equal(await gatePass("cospi_token=tk_deadbeef"), false, "无记名假票 401");
  // 登录票冒充认领码
  const login = engine.loginTicketIssue("magic", "root", "admin");
  const misuse = await call("/v1/auth/claim", { method: "POST", body: JSON.stringify({ code: login.code, person: "mallory" }) });
  assert.equal(misuse.status, 401, "登录票冒充认领码拒(login:* 不可认领)");
  assert.ok(misuse.json().error.includes("认领码"), `拒因:${misuse.json().error}`);
  console.log("⑥ fail-closed: OK");
}

// ⑦ cospi panel CLI(魔法链接/配对码出票)——owner 主路实测
{
  const out = execFileSync(process.execPath, ["packages/cli/src/main.ts", "panel", "--open", "false"], { cwd: ROOT, env: { ...process.env, COSPI_HOME: home }, encoding: "utf8", timeout: 60_000 });
  assert.match(out, /#ticket=[0-9A-F]{24}/, `CLI 打印带一次性票的魔法链接:${out.trim().split("\n")[0]}`);
  const pair = execFileSync(process.execPath, ["packages/cli/src/main.ts", "panel", "pair"], { cwd: ROOT, env: { ...process.env, COSPI_HOME: home }, encoding: "utf8", timeout: 60_000 });
  assert.match(pair, /配对码:\d{6}/, `CLI 出 6 位配对码:${pair.trim().split("\n")[0]}`);
  console.log("⑦ cospi panel CLI: OK");
}

engine.db.$client.close();
rmSync(home, { recursive: true, force: true });
console.log("panel-auth-test: OK");
