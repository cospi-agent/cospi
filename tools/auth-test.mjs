// COSPI_TOKEN 鉴权面验收：闸关=行为不变；闸开=除 health 全拦、Bearer/cookie 放行、auth 换 cookie。CI 常跑。
import { makeAuthGate, createGwServer } from "../packages/modelgw/src/index.ts";

const CFG = { aliases: {} };
const ADMIN_MARKER = "ADMIN-OK";
const build = (token) =>
  createGwServer({
    config: structuredClone(CFG),
    reload: () => structuredClone(CFG),
    recordLedger: () => {},
    auth: makeAuthGate(token),
    admin: (_req, res) => (res.writeHead(200, { "content-type": "text/plain" }), res.end(ADMIN_MARKER), true),
  });

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const serve = async (token) => {
  const s = build(token);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { s, base: `http://127.0.0.1:${s.address().port}` };
};

// —— 闸关：全放行（存量行为零变化）
{
  const { s, base } = await serve(undefined);
  const r = await fetch(base + "/marker");
  ok((await r.text()) === ADMIN_MARKER, "无 token 配置应放行");
  s.close();
}

// —— 闸开
{
  const { s, base } = await serve("sekrit");
  ok((await (await fetch(base + "/admin/health")).ok) === true, "health 应免鉴权");
  ok((await (await fetch(base + "/marker")).status) === 401, "admin 面无 token 应 401");
  ok((await (await fetch(base + "/v1/chat/completions", { method: "POST", body: "{}" })).status) === 401, "模型端点必须同闸");
  const chk = await (await fetch(base + "/v1/auth/check")).json();
  ok(chk.required === true && chk.ok === false, "check 应报告 required/未登录");
  const bad = await fetch(base + "/v1/auth", { method: "POST", body: JSON.stringify({ token: "nope" }) });
  ok(bad.status === 401, "错 token 应 401");
  const good = await fetch(base + "/v1/auth", { method: "POST", body: JSON.stringify({ token: "sekrit" }) });
  const cookie = (good.headers.getSetCookie?.()[0] ?? good.headers.get("set-cookie") ?? "").split(";")[0];
  ok(good.status === 200 && cookie === "cospi_token=sekrit", `对 token 应发 cookie, got ${cookie}`);
  ok((await (await fetch(base + "/marker", { headers: { cookie } })).text()) === ADMIN_MARKER, "cookie 应放行");
  ok((await (await fetch(base + "/marker", { headers: { authorization: "Bearer sekrit" } })).text()) === ADMIN_MARKER, "Bearer 应放行");
  ok((await (await fetch(base + "/marker", { headers: { authorization: "Bearer wrong" } })).status) === 401, "错 Bearer 应 401");
  {
    const entry = await fetch(base + "/panel");
    ok(entry.status === 200, "面板入口(闸下零数据 HTML)必须豁免,否则 token 层无从弹出");
    ok((await (await fetch(base + "/panel", { headers: { authorization: "Bearer wrong" } })).status) === 200, "面板入口坏 token 也应给 HTML");
    // SPA 迁移后登录层在构建产物里:哈希资产若被闸住,页面永远进不去登录框(自锁)。
    ok((await (await fetch(base + "/panel/assets/index-abc123.js")).status) === 200, "面板 JS 资产必须豁免(静态面零数据)");
    ok((await (await fetch(base + "/panel/assets/index-abc123.css")).status) === 200, "面板样式资产必须豁免");
    // 数据面绝不能跟着资产一起漏出去。
    ok((await (await fetch(base + "/panel/state")).status) === 401, "/panel/state 仍须在闸内");
    ok((await (await fetch(base + "/panel/audit?ticket=x")).status) === 401, "/panel/audit 仍须在闸内");
    ok((await (await fetch(base + "/panel/events")).status) === 401, "/panel/events 仍须在闸内");
  }
  const chk2 = await (await fetch(base + "/v1/auth/check", { headers: { cookie } })).json();
  ok(chk2.ok === true, "check 带 cookie 应 ok");
  s.close();
}
// —— 本地密钥(§49):无共享票也必验——同机任意进程不再裸进
{
  const s = createGwServer({
    config: structuredClone(CFG),
    reload: () => structuredClone(CFG),
    recordLedger: () => {},
    auth: makeAuthGate(undefined, undefined, undefined, "localsecret-xyz"),
    admin: (_req, res) => (res.writeHead(200, { "content-type": "text/plain" }), res.end(ADMIN_MARKER), true),
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${s.address().port}`;
  ok((await (await fetch(base + "/marker")).status) === 401, "无凭据=401(本地密钥在场闸必开)");
  ok((await (await fetch(base + "/marker", { headers: { authorization: "Bearer localsecret-xyz" } })).text()) === ADMIN_MARKER, "本地密钥 Bearer 放行(admin 语义)");
  const chk = await (await fetch(base + "/v1/auth/check")).json();
  ok(chk.required === true && chk.ok === false, "check 报告 required/未登录");
  s.close();
}

// —— issue#45:模型目录不回显上游凭据 + 配置重载口收 admin 级
{
  const KEY = "sk-upstream-1f4a9c7e2b6d8035aabbcc";
  const base = { base: "http://127.0.0.1:3425/v1", key: KEY, model: "auto/deepseek-flash", class: "s", transport: "gateway" };
  const cfg = { port: 3470, default_alias: "worker", aliases: { worker: { ...base }, direct: { ...base, transport: "direct", class: "l" } } };
  const gate = (principals) =>
    createGwServer({
      config: structuredClone(cfg),
      reload: () => structuredClone(cfg),
      recordLedger: () => {},
      auth: makeAuthGate(undefined, () => principals, undefined, "localsecret-xyz"),
      admin: (_req, res) => (res.writeHead(200, { "content-type": "text/plain" }), res.end(ADMIN_MARKER), true),
    });
  const serve = async (principals) => {
    const s = gate(principals);
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return { s, base: `http://127.0.0.1:${s.address().port}` };
  };

  // ① 任何票面读到的模型目录都不许带出上游密钥(含派生形式)
  {
    const { s, base } = await serve({});
    const text = await (await fetch(base + "/v1/models", { headers: { authorization: "Bearer localsecret-xyz" } })).text();
    ok(!text.includes(KEY) && !text.includes(Buffer.from(KEY).toString("base64")), "models 响应不含 alias.key 原文/派生形式");
    ok(JSON.parse(text).data.every((d) => d.cospi && d.cospi.key === undefined && d.cospi.base === undefined), "投影面只剩非敏感元信息");
    s.close();
  }

  // ② 配置重载口要 admin 级:chat 与 worker 票面一律 403(改坏运行中的网关配置=全体 worker 断线)
  {
    const { s, base } = await serve({ "chat-tok": { user: "guest", scope: "chat" }, "wk-tok": { user: "runner", scope: "worker" }, "ad-tok": { user: "ops", scope: "admin" } });
    ok((await (await fetch(base + "/admin/reload", { method: "POST", headers: { authorization: "Bearer chat-tok" } })).status) === 403, "chat 票面打 /admin/reload = 403");
    ok((await (await fetch(base + "/admin/reload", { method: "POST", headers: { authorization: "Bearer wk-tok" } })).status) === 403, "worker 票面打 /admin/reload = 403");
    ok((await (await fetch(base + "/admin/reload", { method: "POST", headers: { authorization: "Bearer ad-tok" } })).status) === 200, "admin 票面仍可重载(能力没被削掉)");
    s.close();
  }
}

console.log("auth-test: 全部通过");
