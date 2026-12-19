// issue#153 验收:面板插件页面区域(api.page)+ 权限闸 + 面板清单端点 + HTML 页服务。
//   ① api.page 需声明 http 权限(未声明 fail-closed);登记进清单(plugin/name/title/path);
//   ② GET /v1/plugin/<plugin>/<path> 直接提供 HTML 页;unregisterPage 后清单空+路由 404;
//   ③ 面板 GET /panel/plugins/pages 只出元信息(不含 html 体);非 GET → 405。
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { openEngine } from "../packages/core/src/index.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const dir = mkdtempSync(join(tmpdir(), "plugin-page-test-"));
const ORDER = join(dir, "order.log");
writeFileSync(ORDER, "");
const head = `import { appendFileSync } from "node:fs";\nconst mark = (s) => appendFileSync(${JSON.stringify(ORDER)}, s + "\\n");\n`;
const P = (name, body) => {
  const p = join(dir, `${name}.ts`);
  writeFileSync(p, head + body);
  return p;
};
P("pgp", `export default function setup(api){\n  api.page({ name: "home", title: "插件主页", path: "page/home", html: "<!doctype html><h1>ok-page</h1>" });\n  mark("page:ok");\n}\n`);
P("noperm", `export default function setup(api){\n  try { api.page({ name: "x", title: "x", path: "p", html: "x" }); mark("granted:page"); } catch (e) { mark("denied:" + e.message); }\n}\n`);

const stateDir = join(dir, "state");
mkdirSync(stateDir, { recursive: true });
writeFileSync(
  join(stateDir, "plugins.json"),
  JSON.stringify([
    { module: join(dir, "pgp.ts"), name: "pgp", enabled: true, permissions: ["http"] },
    { module: join(dir, "noperm.ts"), name: "noperm", enabled: true, permissions: [] },
  ]),
);
const engineStub = { db: openDb(":memory:"), submit: () => ({ ticketId: "tkt_fake" }), emit: () => {}, stateDir, workersDir: dir };
const registry = new PluginHttpRegistry();
const host = PluginHost.fromConfig({ stateDir, engine: engineStub, http: registry });
ok(host !== null, "host created from plugins.json");
await host.start();

// ① api.page 登记 + 权限闸
const pages = registry.listPages();
ok(
  pages.length === 1 && pages[0].plugin === "pgp" && pages[0].name === "home" && pages[0].title === "插件主页" && pages[0].path === "/v1/plugin/pgp/page/home",
  `api.page 登记进清单(plugin/name/title/path): ${JSON.stringify(pages)}`,
);
ok(readFileSync(ORDER, "utf8").includes('denied:permission "http" not declared'), "未声明 http 权限 → api.page fail-closed");

// ② HTML 页服务
const srv = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  void registry.handle(req, res, url).then((handled) => {
    if (!handled) {
      res.writeHead(404);
      res.end("not handled");
    }
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
let r = await fetch(base + pages[0].path);
ok(r.status === 200 && (r.headers.get("content-type") ?? "").includes("text/html") && (await r.text()).includes("ok-page"), "GET /v1/plugin/pgp/page/home → 200 HTML");

// ③ 面板端点
const engDir = join(dir, "eng");
mkdirSync(engDir, { recursive: true });
const engine = openEngine(engDir);
const panel = mountPanel(engine, { pluginPages: () => registry.listPages() });
const call = async (method, path) => {
  const req = Readable.from([]);
  req.method = method;
  req.headers = { "content-type": "application/json" };
  let resolveDone;
  const done = new Promise((x) => (resolveDone = x));
  const chunks = [];
  const res = {
    statusCode: 0,
    writeHead(s) {
      this.statusCode = s;
      return this;
    },
    end(c) {
      if (c) chunks.push(Buffer.from(String(c)));
      resolveDone();
    },
  };
  const handled = panel(req, res, new URL(`http://127.0.0.1${path}`));
  if (!handled) resolveDone();
  await done;
  const text = Buffer.concat(chunks).toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.statusCode, text, json };
};
r = await call("GET", "/panel/plugins/pages");
ok(r.status === 200 && r.json?.pages?.[0]?.path === "/v1/plugin/pgp/page/home" && r.json.pages[0].title === "插件主页", "面板 /panel/plugins/pages 列出插件页");
ok(!JSON.stringify(r.json).includes("ok-page"), "清单不含 html 体(只元信息)");
r = await call("POST", "/panel/plugins/pages");
ok(r.status === 405, `非 GET → 405(got ${r.status})`);

// ④ 卸载页
registry.unregisterPage("pgp", "home");
ok(registry.listPages().length === 0, "unregisterPage 后清单空");
r = await fetch(base + pages[0].path);
ok(r.status === 404, "unregisterPage 后页面路由 404");

host.stop();
srv.close();
srv.closeAllConnections?.();
engine.db.$client.close();
rmSync(dir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`plugin-page-test: FAIL(${failures} 项)`);
  process.exit(1);
}
console.log("plugin-page-test: OK");
