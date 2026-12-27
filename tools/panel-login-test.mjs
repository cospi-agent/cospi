// issue#260 登录面清单验收(自含、确定性、ok() 计分;不跑全仓套,不动 ci.yml):
//   ① 未配 `oidc.json` ⇒ `/panel/login` 逐字回 `{"oidc":false,"local":false}`(连 `oidc_url` 这个键都不给)。
//      登录页那枚 OIDC 主 CTA 唯一的真源就是这个回包 ⇒ 回包说「这条门不存在」,CTA 子树恒为 `null`
//      ⇒ 未配 oidc.json 的部署里登录页渲染树与 #260 之前逐字一致(⑤ 用源码锚点把这条钉住)。
//   ② 配齐 `oidc.json` ⇒ `{oidc:true,oidc_url}`;坏 JSON / 缺 issuer / 缺 client_id 与缺文件同档
//      (与 `packages/cli/src/oidc-login.ts` 的 `handleOidc` 503 同口径,不给「以为开了其实没开」留口子)。
//   ③ 每请求现读:写盘 ⇒ 下一请求立刻 true,删文件 ⇒ 下一请求立刻 false(面板不缓存「这条门开没开」)。
//   ④ `/panel/login` 零票可达(列进鉴权闸豁免名单)+ 非 GET|HEAD = 405;对照:闸内数据面匿名仍 401。
//   ⑤ 源码锚点:登录页渲染的**每一条**登录入口都由探针回包里的某个布尔驱动(免登录读 `local`、OIDC 读 `oidc &&
//      oidc_url`),登录页那段源码里不出现主机名/文件路径这类「部署形状」⇒ UI 只渲染后端答的内容,不自己推断。
//      探针只在登录页问一次(不进 5 秒轮询),客户端镜像 `fetchLoginView` 缺省回 `{oidc:false,local:false}`(完整对象)。
//   ⑥ 免登录门(#277):`local` 答的是「这条门此刻存不存在」= 注入的 `keylessOpen` 的结论(环回 ∧ 名单里有那把
//      会话票 ∧ 名单 0600)。没注入/答 false ⇒ 回包不给 `local:true`;探针也不顺带回显票面、路径或名单文件名。
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/index.ts";
import { createGwFetch, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { isLoopback } from "../packages/cli/src/listen.ts";
import { LOCAL_SESSION_LABEL, localSessionTicket } from "../packages/cli/src/tokens.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const ROOT = new URL("..", import.meta.url).pathname;
const UI_SRC = join(ROOT, "packages/webview/ui/src");

const home = mkdtempSync(join(tmpdir(), "panel-login-"));
const engine = new Engine(home);
const panel = mountPanel(engine);

// —— 内存 req/res(与 read-all-test 同形:GET/HEAD/POST 都不读体,探针无体) ——
function mockReq(method = "GET") {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { "content-type": "application/json" };
  req.destroy = () => {};
  queueMicrotask(() => req.emit("end"));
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
async function face(path, method = "GET", router = panel) {
  const req = mockReq(method);
  const res = mockRes();
  const handled = router(req, res, new URL(path, "http://t.local"));
  ok(handled === true, `${method} ${path}:面板面未接管(返回 ${handled})`);
  await res.done;
  const text = Buffer.concat(res.chunks).toString("utf8");
  return { status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) };
}

// 探针回包的形状真源 = 两个布尔 + 可选 `oidc_url`。①②③ 逐字比这三串(比形状比「含不含某个键」更难糊弄)。
const OFF = '{"oidc":false,"local":false}';
const ON = '{"oidc":true,"oidc_url":"/v1/oidc/login","local":false}';
const oidcPath = join(engine.stateDir, "oidc.json");
const principalsPath = join(engine.stateDir, "principals.json");

// ---- ① 未配 oidc.json:登录页与改动前逐字一致 ----
console.log("① 未配 oidc.json:探针答「这条门不存在」,CTA 无料可渲染");
{
  const r = await face("/panel/login");
  ok(r.status === 200, `①缺 oidc.json 时探针仍 200(got ${r.status})`);
  ok(r.text === OFF, `①回包逐字 = ${OFF}(不给 oidc_url 键):${r.text}`);
  ok(r.headers["cache-control"] === "no-store", `①响应 no-store(got ${r.headers["cache-control"]})`);
  const head = await face("/panel/login", "HEAD");
  ok(head.status === 200 && head.text === "", `①HEAD 同形且回空体(got ${head.status},body ${JSON.stringify(head.text)})`);
}

// ---- ② 配齐 / 残缺:门开没开由后端答,但残缺不给「以为开了」的口子 ----
console.log("② 配齐才给 oidc_url;坏 JSON / 缺 issuer / 缺 client_id 与缺文件同档");
{
  writeFileSync(oidcPath, JSON.stringify({ issuer: "https://idp.example/realms/cospi", client_id: "cospi" }));
  const on = await face("/panel/login");
  ok(on.text === ON, `②配齐 ⇒ 回 ${ON}(CTA 有料可渲染):${on.text}`);
  for (const [label, body] of [
    ["坏 JSON", "{ issuer: idp,"],
    ["缺 issuer", JSON.stringify({ client_id: "cospi" })],
    ["缺 client_id", JSON.stringify({ issuer: "https://idp.example/realms/cospi" })],
    ["空文件", ""],
  ]) {
    writeFileSync(oidcPath, body);
    const r = await face("/panel/login");
    ok(r.status === 200 && r.text === OFF, `②${label} ⇒ 与缺文件同档 ${OFF}(不给「以为开了其实没开」留口子):${r.text}`);
  }
}

// ---- ③ 每请求现读:面板不缓存「这条门开没开」 ----
console.log("③ 热改 oidc.json 刷新即见(每请求现读,没有缓存)");
{
  rmSync(oidcPath);
  const off = await face("/panel/login");
  ok(off.text === OFF, `③删掉 oidc.json 后下一请求立刻收窄:${off.text}`);
  writeFileSync(oidcPath, JSON.stringify({ issuer: "https://idp.example/realms/cospi", client_id: "cospi" }));
  const back = await face("/panel/login");
  ok(back.text === ON, `③再写回来下一请求立刻放开(= 没有缓存这回事):${back.text}`);
  rmSync(oidcPath);
}

// ---- ④ 零票可达 + 方法门 ----
console.log("④ 探针零票可达(压在闸内就永远问不到「这台部署开没开 OIDC」)");
{
  const post = await face("/panel/login", "POST");
  ok(post.status === 405, `④非 GET|HEAD = 405(got ${post.status})`);
  const gate = makeAuthGate(() => ["daemon-secret-under-test"], () => ({}));
  const gw = createGwFetch({ config: { aliases: {} }, reload: () => ({ aliases: {} }), recordLedger: () => {}, auth: gate });
  const pass = await gw(new Request("http://127.0.0.1:3470/panel/login"));
  ok(pass === null, `④匿名 GET /panel/login 不被闸拦(got ${pass === null ? "null=放行给面板面" : `Response ${pass.status}`})`);
  const blocked = await gw(new Request("http://127.0.0.1:3470/panel/state"));
  ok(blocked !== null && blocked.status === 401, `④对照:闸内数据面匿名仍 401(got ${blocked?.status})`);
}

// ---- ⑤ 源码锚点:登录页列出的每条门都由探针回包里的某个布尔驱动 ----
console.log("⑤ 登录页「逐字一致」的可执行判定(源码锚点)");
{
  const appText = readFileSync(join(UI_SRC, "App.tsx"), "utf8");
  const apiText = readFileSync(join(UI_SRC, "api.ts"), "utf8");
  // 一条「门」= 一个由探针布尔门控的 CTA 子树:门不存在 ⇒ 整块渲染 null(DOM 零增量)。
  for (const [name, guard] of [
    ["免登录 CTA", /loginView\?\.local \? \(/],
    ["OIDC CTA", /loginView !== null && loginView\.oidc && loginView\.oidc_url \? \(/],
  ]) {
    ok(guard.test(appText), `⑤${name} 整块挂在探针回包的那个布尔的三元里(假 ⇒ 渲染 null,DOM 零增量)`);
  }
  // 探针回包只有这三个键 ⇒ 任何一处 loginView 读取都必须落在这三个布尔上(含 `?.` 形),否则就是 UI 在另判。
  ok(!/loginView\??\.(?!oidc\b|oidc_url\b|local\b)/.test(appText.replace(/const \[loginView, setLoginView\][^\n]*/, "")), "⑤App.tsx 里没有第二处 loginView 判定(门控只读探针布尔,UI 不另判这条门开没开)");
  // 登录页那一段本身不许出现「部署形状」的**判定式**:主机名 / 环回 IP / 名单文件名 —— 出现即 UI 在自行推断某条门存不存在
  // (纯文案里提到 stateDir 这类词不算判定式,故只扫代码形,不扫散文)。
  const loginPage = /if \(needLogin\) \{([\s\S]*?)\n  \}/.exec(appText)?.[1];
  ok(loginPage !== undefined && loginPage !== "", "⑤取到登录页分支整块源码(锚点式失效 ⇒ 下面两条判不到,先修锚点式)");
  ok(!/location\.hostname|location\.host\b|127\.0\.0\.1|"::1"|principals\.json/.test(loginPage ?? ""), "⑤登录页源码里没有主机名/IP/名单名这类部署形状判定式(该列哪条门只问后端)");
  ok(/if \(!needLogin\) return;\s*\n\s*let mine = true;\s*\n\s*fetchLoginView\(\)/.test(appText), "⑤探针只在登录页打开时问一次(不进 5 秒轮询/SSE 刷新)");
  ok(apiText.includes('fetch("/panel/login", { cache: "no-store" })'), "⑤客户端探针带 cache:no-store(不留「改了但缓存里还写着开过」)");
  ok(/if \(!r\.ok\) return \{ oidc: false, local: false \};/.test(apiText), "⑤探针失败/非 2xx 缺省回完整对象 {oidc:false,local:false}(UI 不自己猜这条门在不在)");
}

// ---- ⑥ 免登录门(#277):`local` 答的是「这条门此刻存不存在」,判定式由 cli 注入 ⇒ 本包只转述,不自己判 ----
console.log("⑥ 免登录门:环回 ∧ 名单里有那把会话票(0600)才答 local:true;撤销/过期/权限放宽立刻收回");
{
  const KEY = "tk_" + "a".repeat(48);
  const FUTURE = new Date(Date.now() + 3_600_000).toISOString();
  const PAST = new Date(Date.now() - 3_600_000).toISOString();
  const ticket = (iso) => ({ user: "local", scope: "chat", label: LOCAL_SESSION_LABEL, expires_ts: iso });
  const writeTable = (table, mode = 0o600) => {
    writeFileSync(principalsPath, JSON.stringify(table, null, 2) + "\n", { mode: 0o600 });
    chmodSync(principalsPath, mode); // writeFileSync 的 mode 只在新建时生效 ⇒ 显式压一次,别信它
  };
  // 注入式 = `main.ts` 在 mountPanel 调用点注入的那一条(不是写死的 true):探针答的必须与 /v1/auth/local 的存在性判定同源。
  const armed = mountPanel(engine, { keylessOpen: () => isLoopback("127.0.0.1") && localSessionTicket(engine.stateDir).ok === true });
  const exposed = mountPanel(engine, { keylessOpen: () => isLoopback("0.0.0.0") && localSessionTicket(engine.stateDir).ok === true });
  const closed = mountPanel(engine, { keylessOpen: () => false });
  // 探针匿名可达 ⇒ 回包只许出现两个布尔 + 可选 oidc_url,多一个字节都算泄漏(与 ①②③ 的逐字判定同一形状)。
  const SHAPE = /^\{"oidc":(?:true|false)(?:,"oidc_url":"\/v1\/oidc\/login")?,"local":(?:true|false)\}$/;
  const bodies = [];
  const probe = async (label, router) => {
    const r = await face("/panel/login", "GET", router);
    bodies.push(r.text);
    ok(r.status === 200, `⑥${label}:探针 200(got ${r.status})`);
    return r;
  };

  writeTable({ [KEY]: ticket(FUTURE) });
  const on = await probe("环回 + 已武装", armed);
  ok(on.json().local === true, `⑥环回 + 已武装(0600 名单里有那把票)⇒ local:true(CTA 有料可渲染):${on.text}`);
  const away = await probe("绑非环回", exposed);
  ok(away.json().local !== true, `⑥绑非环回 ⇒ 探针不宣布这条门(got ${away.text})`);
  const never = await probe("keylessOpen 答 false", closed);
  ok(never.json().local !== true, `⑥注入式答 false ⇒ 不给 local:true(got ${never.text})`);
  const absent = await probe("没注入 keylessOpen", panel);
  ok(absent.json().local !== true, `⑥没注入 ⇒ 探针不猜:local 缺省/false(got ${absent.text})`);
  writeTable({});
  const revoked = await probe("撤销", armed);
  ok(revoked.json().local === false, `⑥撤销(名单里删掉那把票)后下一请求立刻 false(每请求现读):${revoked.text}`);
  writeTable({ [KEY]: ticket(PAST) });
  const dead = await probe("过期票", armed);
  ok(dead.json().local === false, `⑥过期票视同没有 ⇒ false(不给过期票兜底):${dead.text}`);
  writeTable({ [KEY]: ticket(FUTURE) }, 0o644);
  const loose = await probe("名单 0644", armed);
  ok(loose.json().local === false, `⑥名单权限宽于 0600 ⇒ 拒用 ⇒ 探针也答 false(与 /v1/auth/local 的 403 同档):${loose.text}`);

  ok(bodies.every((t) => SHAPE.test(t)), `⑥回包形状恒为「两个布尔 + 可选 oidc_url」(零数据):${JSON.stringify(bodies)}`);
  ok(bodies.every((t) => !t.includes(KEY) && !t.includes(engine.stateDir)), `⑥探针不回显票面,也不回显 stateDir / 名单路径`);
}

rmSync(home, { recursive: true, force: true });
if (failures) {
  console.error(`panel-login-test: ${failures} 处失败`);
  process.exit(1);
}
console.log("panel-login-test: 全部通过");
