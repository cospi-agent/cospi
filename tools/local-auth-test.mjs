// issue#262 本机免登录面验收(环回限定 + 降档):
//   ① 绑环回 ∧ 名单里有那把会话票 ⇒ 匿名 POST /v1/auth/local 换到 cookie(免的是「每次抄凭据」)。
//   ② 换到的 cookie 走**普通票面判定**:闸认得出这把票,跨人读面照旧要 READ_ALL_RESOURCE 或委托项。
//   ③ 绑 0.0.0.0/网卡 IP ⇒ 这条面根本不存在 ⇒ **404 而不是 401/403**(不给探测者「这里有个免登录口」的信号)。
//   ④ principals.json 权限宽于 0600 ⇒ 拒用;名单里没有那把票 ⇒ 也 404(撤销即关,不自动补铸)。
//   ⑤ 跨源写(Origin 不同源)照旧 403 —— 这条口在闸的豁免名单里,Origin 门由路由层自己扛。
//   ⑥ 登录页整条链(#277):`GET /panel/login` 答 local:true ⇒ 免登录 CTA 才有料可渲染 ⇒ 点它匿名 POST 换 cookie ⇒
//      带着 cookie 再打闸内数据面。绑非环回时探针不答这条门、这条面本身 404(不是 403/401)。
// 自含、确定性:fixture 直插 Engine + 内存 req/res,不起真 daemon、不出口。
import { mkdtempSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { makeAuthGate, createGwServer } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { isLoopback } from "../packages/cli/src/listen.ts";
import { LOCAL_SESSION_LABEL, issueLocalSession, localSessionTicket, readPrincipals } from "../packages/cli/src/tokens.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    fails++;
  }
};

const KEY = "tk_" + "a".repeat(48); // 形状同 mint():48 hex + tk_ 前缀
const BOB = "tk_" + "b".repeat(48);
const FUTURE = new Date(Date.now() + 3_600_000).toISOString();
const PAST = new Date(Date.now() - 3_600_000).toISOString();

/** 起一台内存 daemon:loopback 决定免登录面挂不挂(= main.ts 传的 isLoopback(bindHost));`panel` = 面板面(/panel/*),串在 adminRouter 之前。 */
async function serve({ home, principals, loopback = true, adminOnly = false, panel }) {
  const engine = new Engine(home);
  const table = {};
  for (const [token, def] of Object.entries(principals ?? {})) table[token] = def;
  writeFileSync(join(home, "principals.json"), JSON.stringify(table, null, 2) + "\n", { mode: 0o600 });
  chmodSync(join(home, "principals.json"), 0o600);
  const panelRouter = panel?.(engine); // 与真 daemon 同形:面板面在 adminRouter 之前接管 /panel/*
  const server = createGwServer({
    config: { port: 0, aliases: {}, default_alias: "a" },
    reload: () => ({ port: 0, aliases: {}, default_alias: "a" }),
    recordLedger: () => {},
    auth: makeAuthGate(() => (adminOnly ? ["master-key-under-test"] : []), () => readPrincipals(home)),
    admin: (req, res, url) => (panelRouter?.(req, res, url) ?? false) || adminRouter(engine, undefined, req, res, url, undefined, undefined, undefined, loopback),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const SESSION = { user: "local", scope: "chat", label: LOCAL_SESSION_LABEL, expires_ts: FUTURE };

// ---- ① 环回 + 已武装 ⇒ 匿名换 cookie,且 cookie 走普通票面判定 ----
{
  const home = mkdtempSync(join(tmpdir(), "local-auth-"));
  const s = await serve({ home, principals: { [KEY]: SESSION, [BOB]: { user: "bob", scope: "chat" } } });
  const r = await fetch(`${s.base}/v1/auth/local`, { method: "POST", body: "{}" });
  const cookie = r.headers.get("set-cookie") ?? "";
  ok(r.status === 200, `① 环回 + 有票应 200,实得 ${r.status}`);
  ok(/cospi_token=/.test(cookie), "① 应落 cospi_token cookie");
  ok(/HttpOnly/i.test(cookie), "① cookie 必须 HttpOnly");
  ok(/Max-Age=\d+/.test(cookie) && Number(/Max-Age=(\d+)/.exec(cookie)[1]) > 0, "① Max-Age 必须跟票面时效同调");
  ok(cookie.includes(encodeURIComponent(KEY)), "① cookie 本体 = 名单里那把票");

  // ② 带着这把 cookie 再打:闸必须认得出「这是 local 的 chat 档票」,不是「免鉴权放行」
  const checked = await (await fetch(`${s.base}/v1/auth/check`, { headers: { cookie: `cospi_token=${KEY}` } })).json();
  ok(checked.ok === true && checked.user === "local", `② 免登录 cookie 应解析成 local 身份,实得 ${JSON.stringify(checked)}`);
  // admin 档面(/admin/reload 在档位表里是 admin)对 chat 档会话票必须拒 —— 降档是真的
  const reloaded = await fetch(`${s.base}/admin/reload`, { method: "POST", body: "{}", headers: { cookie: `cospi_token=${KEY}` } });
  ok(reloaded.status === 403, `② chat 档会话票碰 admin 档面应 403,实得 ${reloaded.status}`);
  // 对照:同一口给 admin 档票面就放行 ⇒ 证明 403 来自档位,不是这条口恒拒
  const s2 = await serve({ home: mkdtempSync(join(tmpdir(), "local-auth-")), principals: {}, adminOnly: true });
  const adminHit = await fetch(`${s2.base}/admin/reload`, { method: "POST", body: "{}", headers: { authorization: "Bearer master-key-under-test" } });
  ok(adminHit.status === 200, `② 对照:管理档碰 /admin/reload 应 200,实得 ${adminHit.status}`);
  await s2.close();
  await s.close();
  rmSync(home, { recursive: true, force: true });
}

// ---- ③ 绑非环回(0.0.0.0/网卡 IP)⇒ 这条面不存在 ⇒ 404,不是 401/403 ----
{
  const home = mkdtempSync(join(tmpdir(), "local-auth-"));
  const s = await serve({ home, principals: { [KEY]: SESSION }, loopback: false });
  const r = await fetch(`${s.base}/v1/auth/local`, { method: "POST", body: "{}" });
  ok(r.status === 404, `③ 非环回绑定时应 404(面不存在),实得 ${r.status}`);
  ok((r.headers.get("set-cookie") ?? "") === "", "③ 非环回绝不发 cookie");
  await s.close();
  rmSync(home, { recursive: true, force: true });
}

// ---- ④ 名单权限宽于 0600 ⇒ 拒用;名单里没有那把票 ⇒ 404(撤销即关) ----
{
  const home = mkdtempSync(join(tmpdir(), "local-auth-"));
  const s = await serve({ home, principals: { [KEY]: SESSION } });
  chmodSync(join(home, "principals.json"), 0o644);
  const loose = await fetch(`${s.base}/v1/auth/local`, { method: "POST", body: "{}" });
  ok(loose.status === 403, `④ 名单权限 0644 应拒用(403),实得 ${loose.status}`);
  ok((await loose.text()).includes("0600"), "④ 拒用要给出可行动的 hint");
  chmodSync(join(home, "principals.json"), 0o600);
  await s.close();
  rmSync(home, { recursive: true, force: true });
}
{
  const home = mkdtempSync(join(tmpdir(), "local-auth-"));
  const s = await serve({ home, principals: { [BOB]: { user: "bob", scope: "chat", expires_ts: FUTURE } } });
  const r = await fetch(`${s.base}/v1/auth/local`, { method: "POST", body: "{}" });
  ok(r.status === 404, `④ 名单里没有免登录会话票 ⇒ 应 404(这条面没武装),实得 ${r.status}`);
  await s.close();
  rmSync(home, { recursive: true, force: true });
  const home2 = mkdtempSync(join(tmpdir(), "local-auth-"));
  const engine = new Engine(home2);
  const armed = issueLocalSession(home2);
  ok(armed.tokens.length === 1 && armed.remaining === 1, "武装:一次只铸一把,且该人只剩这一把");
  const got = localSessionTicket(home2);
  ok(got.ok === true && got.scope === "chat", "武装后取票口应取回那把 chat 档会话票");
  const spent = JSON.parse(JSON.stringify(readPrincipals(home2)));
  delete spent[armed.tokens[0]];
  writeFileSync(join(home2, "principals.json"), JSON.stringify(spent, null, 2) + "\n", { mode: 0o600 });
  ok(localSessionTicket(home2).ok === false, "撤销(删掉名单条目)后取票口必须永久关,不自动补铸");
  const dead = JSON.parse(JSON.stringify(readPrincipals(home2)));
  dead[`tk_${"c".repeat(48)}`] = { user: "local", scope: "chat", label: LOCAL_SESSION_LABEL, expires_ts: PAST };
  writeFileSync(join(home2, "principals.json"), JSON.stringify(dead, null, 2) + "\n", { mode: 0o600 });
  ok(localSessionTicket(home2).ok === false, "过期视同没有:不给过期票兜底");
  rmSync(home2, { recursive: true, force: true });
  void engine;
}

// ---- ⑤ 跨源写照旧拦(这条口豁免了闸,但 Origin 门在路由层) ----
{
  const home = mkdtempSync(join(tmpdir(), "local-auth-"));
  const s = await serve({ home, principals: { [KEY]: SESSION } });
  const cross = await fetch(`${s.base}/v1/auth/local`, { method: "POST", body: "{}", headers: { origin: "http://evil.example" } });
  ok(cross.status === 403, `⑤ 跨源 POST 应 403,实得 ${cross.status}`);
  const same = await fetch(`${s.base}/v1/auth/local`, { method: "POST", body: "{}", headers: { origin: `http://127.0.0.1:${new URL(s.base).port}` } });
  ok(same.status === 200, `⑤ 同源 POST 应放行,实得 ${same.status}`);
  await s.close();
  rmSync(home, { recursive: true, force: true });
}

// ---- ⑥ 登录页整条链:探针答 local:true ⇒ CTA 上板 ⇒ 匿名 POST 换 cookie ⇒ cookie 让面板重新登录态 ----
{
  // 探针注入式 = main.ts 在 mountPanel 调用点注入的那一条(环回 ∧ 取票口 ok)⇒ 探针答的与这条面存不存在恒同调。
  const loginPage = (loopback) => (engine) => mountPanel(engine, { keylessOpen: () => isLoopback(loopback ? "127.0.0.1" : "0.0.0.0") && localSessionTicket(engine.stateDir).ok === true });
  const home = mkdtempSync(join(tmpdir(), "local-auth-"));
  const s = await serve({ home, principals: { [KEY]: SESSION }, panel: loginPage(true) });
  const view = await (await fetch(`${s.base}/panel/login`)).json();
  ok(view.local === true, `⑥ 登录页探针应把免登录门答成存在(否则 CTA 恒不渲染),实得 ${JSON.stringify(view)}`);
  const r = await fetch(`${s.base}/v1/auth/local`, { method: "POST", body: "{}", headers: { origin: s.base } });
  const cookie = r.headers.get("set-cookie") ?? "";
  ok(r.status === 200 && /cospi_token=/.test(cookie), `⑥ 同源匿名 POST 应 200 且落 cookie,实得 ${r.status} / ${JSON.stringify(cookie)}`);
  const checked = await (await fetch(`${s.base}/v1/auth/check`, { headers: { cookie: `cospi_token=${KEY}` } })).json();
  ok(checked.ok === true, `⑥ 换到的 cookie 应让面板重新拿到登录态,实得 ${JSON.stringify(checked)}`);
  await s.close();
  rmSync(home, { recursive: true, force: true });
  const home2 = mkdtempSync(join(tmpdir(), "local-auth-"));
  const s2 = await serve({ home: home2, principals: { [KEY]: SESSION }, loopback: false, panel: loginPage(false) });
  const view2 = await (await fetch(`${s2.base}/panel/login`)).json();
  ok(view2.local !== true, `⑥ 非环回 ⇒ 探针不宣布这条门,实得 ${JSON.stringify(view2)}`);
  const gone = await fetch(`${s2.base}/v1/auth/local`, { method: "POST", body: "{}", headers: { origin: s2.base } });
  ok(gone.status === 404, `⑥ 非环回 ⇒ 点 CTA 会撞 404(这条面不存在),实得 ${gone.status}`);
  await s2.close();
  rmSync(home2, { recursive: true, force: true });
}

console.log(fails === 0 ? "local-auth-test: all ok" : `local-auth-test: ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
