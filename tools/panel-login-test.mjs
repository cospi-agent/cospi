// issue#260 登录面清单验收(自含、确定性、ok() 计分;不跑全仓套,不动 ci.yml):
//   ① 未配 `oidc.json` ⇒ `/panel/login` 逐字回 `{"oidc":false}`(连 `oidc_url` 这个键都不给)。
//      登录页那枚 OIDC 主 CTA 唯一的真源就是这个回包 ⇒ 回包说「这条门不存在」,CTA 子树恒为 `null`
//      ⇒ 未配 oidc.json 的部署里登录页渲染树与 #260 之前逐字一致(⑤ 用源码锚点把这条钉住)。
//   ② 配齐 `oidc.json` ⇒ `{oidc:true,oidc_url}`;坏 JSON / 缺 issuer / 缺 client_id 与缺文件同档
//      (与 `packages/cli/src/oidc-login.ts` 的 `handleOidc` 503 同口径,不给「以为开了其实没开」留口子)。
//   ③ 每请求现读:写盘 ⇒ 下一请求立刻 true,删文件 ⇒ 下一请求立刻 false(面板不缓存「这条门开没开」)。
//   ④ `/panel/login` 零票可达(列进鉴权闸豁免名单)+ 非 GET|HEAD = 405;对照:闸内数据面匿名仍 401。
//   ⑤ 源码锚点:`loginView` 在 App.tsx 只有一处 JSX 读取且由 `loginView.oidc && loginView.oidc_url` 门控,
//      探针只在登录页问一次(不进 5 秒轮询),客户端镜像 `fetchLoginView` 缺省回 `{oidc:false}`。
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/index.ts";
import { createGwFetch, makeAuthGate } from "../packages/modelgw/src/index.ts";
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
async function face(path, method = "GET") {
  const req = mockReq(method);
  const res = mockRes();
  const handled = panel(req, res, new URL(path, "http://t.local"));
  ok(handled === true, `${method} ${path}:面板面未接管(返回 ${handled})`);
  await res.done;
  const text = Buffer.concat(res.chunks).toString("utf8");
  return { status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) };
}

const OFF = '{"oidc":false}';
const ON = '{"oidc":true,"oidc_url":"/v1/oidc/login"}';
const oidcPath = join(engine.stateDir, "oidc.json");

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

// ---- ⑤ 源码锚点:登录页唯一新增节点由 loginView 门控 ----
console.log("⑤ 登录页「逐字一致」的可执行判定(源码锚点)");
{
  const appText = readFileSync(join(UI_SRC, "App.tsx"), "utf8");
  const apiText = readFileSync(join(UI_SRC, "api.ts"), "utf8");
  const GUARD = /loginView !== null && loginView\.oidc && loginView\.oidc_url \? \(/;
  ok(GUARD.test(appText), "⑤CTA 子树整块挂在 `loginView.oidc && loginView.oidc_url` 三元里(假 ⇒ 渲染 null,DOM 零增量)");
  ok(!/loginView\.(?!oidc\b|oidc_url\b)/.test(appText.replace(/const \[loginView, setLoginView\][^\n]*/, "")), "⑤App.tsx 里没有第二处 loginView 判定(只有那一处门控,UI 不另判这条门开没开)");
  ok(/if \(!needLogin\) return;\s*\n\s*let mine = true;\s*\n\s*fetchLoginView\(\)/.test(appText), "⑤探针只在登录页打开时问一次(不进 5 秒轮询/SSE 刷新)");
  ok(apiText.includes('fetch("/panel/login", { cache: "no-store" })'), "⑤客户端探针带 cache:no-store(不留「改了但缓存里还写着开过」)");
  ok(/if \(!r\.ok\) return \{ oidc: false \};/.test(apiText), "⑤探针失败/非 2xx 缺省回 {oidc:false}(UI 不自己猜 oidc.json 在不在)");
}

rmSync(home, { recursive: true, force: true });
if (failures) {
  console.error(`panel-login-test: ${failures} 处失败`);
  process.exit(1);
}
console.log("panel-login-test: 全部通过");
