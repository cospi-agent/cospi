// issue#123 场景路由组②(派发接线)验收:解析顺序四级/选链(class_cap)/显式覆盖/route.selected 域事件/
// Router·Triage·submit_task 真接线/ModelGW 场景归因(绕组不绕帽)。假 gw 脚本应答,自含确定性,CI 常跑。
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { parseRoutes, sceneOf, sceneChainOf, resolveRoute } from "../packages/core/src/routes.ts";
import { setPrincipal } from "../packages/core/src/principal.ts";
import { Router } from "../packages/router/src/router.ts";
import { Triage } from "../packages/router/src/triage.ts";
import { chatRoute } from "../packages/modelgw/src/chat.ts";
import { SecretVault } from "../packages/core/src/secrets.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails += 1;
};

// ---- 夹具:多场景并存(#123 验收⑦)+ 冲突场景(验优先级)----
const ROUTES_TEXT = JSON.stringify({
  version: 1,
  scenes: {
    ask: { members: ["ask-cheap", "worker"], routing: "order", class_cap: "s" },
    coding: { members: ["coding-strong", "worker"], routing: "order", class_cap: "l" },
    wuyiwei: { members: ["wuyiwei-mid", "worker"], routing: "order", budget: { hard_cny: 20, soft_cny: 10 } },
    filter: { members: ["filter-cheap", "worker"], routing: "order", class_cap: "s" },
    window: { members: ["window-cheap", "worker"], routing: "order", class_cap: "s" },
    router: { members: ["router-cheap", "router"], routing: "order", class_cap: "s" },
  },
  override: { explicit_alias: "bypass_scene" },
});
const cfg = parseRoutes(ROUTES_TEXT);
const CLASSES = {
  "ask-cheap": "s", worker: "m", "coding-strong": "l", "wuyiwei-mid": "m", "max-9": "xl",
  "filter-cheap": "s", "window-cheap": "s", "router-cheap": "s", router: "m",
};

// ---- ⑦ 多场景枚举夹具 ----
{
  ok(Object.keys(cfg.scenes).length === 6 && sceneOf(cfg, "ask")?.class_cap === "s" && sceneOf(cfg, "wuyiwei")?.budget?.hard_cny === 20, "⑦ 多场景并存解析(6 个场景,各自属性保留)");
  const empty = parseRoutes("");
  const e = resolveRoute({ cfg: empty, user: "alice", purpose: "ask", defaultAlias: "worker", classes: CLASSES });
  ok(e.scene === "default" && e.alias === "worker" && e.level === "default", "⑦ 空配置零破坏(落 default_alias,现行为不变)");
  let threw = false;
  try { parseRoutes('{"version":1,"scenes":{"x":{"members":["a"],"routing":"order","class_cap":"xxl"}}}'); } catch (err) { threw = /class_cap/.test(err.message); }
  ok(threw, "⑦ 非法 class_cap fail-closed");
  threw = false;
  try { parseRoutes('{"version":1,"scenes":{"a":{"members":["x","x"],"routing":"order"}}}'); } catch (err) { threw = /重名/.test(err.message); }
  ok(threw, "⑦ 候选链重名 fail-closed");
  threw = false;
  try { parseRoutes('{"version":1,"scenes":{"a":{"members":["x"],"routing":"order","unknown_field":1}}}'); } catch (err) { threw = /未知字段/.test(err.message); }
  ok(threw, "⑦ 未知字段 fail-closed");
}

// ---- ① 解析顺序四级(显式 > 个人场景 > purpose 场景 > default_alias;构造冲突场景)----
{
  const conflict = { cfg, user: "wuyiwei", purpose: "ask", defaultAlias: "worker", classes: CLASSES };
  const a = resolveRoute({ ...conflict, explicitScene: "coding" });
  ok(a.scene === "coding" && a.alias === "coding-strong" && a.level === "explicit", `① 显式 --scene 压过个人/purpose/default(got ${a.scene}/${a.alias})`);
  const b = resolveRoute(conflict);
  ok(b.scene === "wuyiwei" && b.alias === "wuyiwei-mid" && b.level === "personal", `① 个人场景(user 名)压过 purpose/default(got ${b.scene}/${b.alias})`);
  const c = resolveRoute({ ...conflict, user: "alice" });
  ok(c.scene === "ask" && c.alias === "ask-cheap" && c.level === "purpose", `① purpose 场景压过 default(got ${c.scene}/${c.alias})`);
  const d = resolveRoute({ ...conflict, user: "alice", purpose: "nothing-named" });
  ok(d.scene === "default" && d.alias === "worker" && d.level === "default", `① 都不命中落 default_alias(got ${d.scene}/${d.alias})`);
}

// ---- ② purpose=ask → ask 组 → ask-cheap ----
{
  const r = resolveRoute({ cfg, user: "alice", purpose: "ask", defaultAlias: "worker", classes: CLASSES });
  ok(r.scene === "ask" && r.alias === "ask-cheap" && r.hop === 0, `② purpose=ask 选 ask 组命中 ask-cheap(got ${r.alias})`);
  ok(r.chain.join(",") === "ask-cheap", `② class_cap=s 把 m 档 worker 滤出候选链(got chain=${r.chain.join(",")})`);
}

// ---- ③ user=wuyiwei 有个人场景 → 命中个人场景 ----
{
  const r = resolveRoute({ cfg, user: "wuyiwei", purpose: "ask", defaultAlias: "worker", classes: CLASSES });
  ok(r.scene === "wuyiwei" && r.alias === "wuyiwei-mid" && r.level === "personal", `③ 个人场景命中(got ${r.scene}/${r.alias})`);
}

// ---- ④ 显式 --model-alias=max-9 绕组直选但仍归属解析场景 ----
{
  const r = resolveRoute({ cfg, user: "wuyiwei", purpose: "ask", defaultAlias: "worker", classes: CLASSES, explicitAlias: "max-9" });
  ok(r.bypass === true && r.alias === "max-9" && r.chain.join(",") === "max-9" && r.hop === 0, "④ 显式 --model-alias 绕过选链直选");
  ok(r.scene === "wuyiwei", `④ 绕组不绕场景:scene 仍记解析出的个人场景(got ${r.scene})`);
  let threw = false;
  try { resolveRoute({ cfg, user: "wuyiwei", explicitAlias: "no-such-alias", classes: CLASSES }); } catch (err) { threw = /未在 gw\.json aliases 中配置/.test(err.message); }
  ok(threw, "④ 显式 alias 未配置=fail-closed 可行动报错");
}

// ---- ⑤ class_cap 过滤 ----
{
  const classOf = (m) => CLASSES[m];
  ok(sceneChainOf(cfg, "ask", { classOf }).join(",") === "ask-cheap", "⑤ class_cap=s 滤掉 m 档 worker");
  ok(sceneChainOf(cfg, "coding", { classOf }).join(",") === "coding-strong,worker", "⑤ class_cap=l 保留 l/m 档候选");
  ok(sceneChainOf(cfg, "wuyiwei", { classOf }).join(",") === "wuyiwei-mid,worker", "⑤ 无 class_cap 不滤");
  const tight = parseRoutes(JSON.stringify({ version: 1, scenes: { tight: { members: ["worker"], routing: "order", class_cap: "s" } } }));
  let threw = false;
  try { resolveRoute({ cfg: tight, purpose: "tight", defaultAlias: "worker", classes: CLASSES }); } catch (err) { threw = /候选链为空/.test(err.message); }
  ok(threw, "⑤ class_cap 过滤后空链=fail-closed");
}

// ---- ⑥ Router / Triage / submit_task 真接线 + route.selected 域事件 ----
const textResp = (content) => ({
  id: "c", object: "chat.completion", created: 0, model: "e",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const toolResp = (name, args) => ({
  id: "c", object: "chat.completion", created: 0, model: "e",
  choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_" + Math.random().toString(36).slice(2), type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

async function harness(script, opts = {}) {
  const captured = [];
  const gw = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      captured.push({ body: JSON.parse(b), attr: JSON.parse(req.headers["x-mastrap-attribution"] ?? "{}") });
      const resp = script.shift();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(resp ?? textResp("(脚本外请求)")));
    });
  });
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));
  const state = mkdtempSync(join(tmpdir(), "scene-dispatch-"));
  const engine = new Engine(state);
  const gwBase = `http://127.0.0.1:${gw.address().port}/v1`;
  const router = new Router({
    engine, db: engine.db, gwBaseUrl: gwBase, alias: "router",
    ...(opts.routes ? { routes: opts.routes, aliasClasses: CLASSES, defaultAlias: "worker" } : {}),
  });
  const events = () => engine.db.$client.prepare("SELECT subject, data FROM domain_events WHERE type='route.selected' ORDER BY id").all().map((r) => ({ subject: r.subject, ...JSON.parse(r.data) }));
  return {
    engine, router, captured, events, gwBase,
    close: async () => { gw.close(); engine.db.$client.close(); rmSync(state, { recursive: true, force: true }); },
  };
}

// ⑥+③ Router 个人场景:user=wuyiwei → 命中个人场景,归因头带 scene,域事件含 scene/候选/命中跳/user
{
  const h = await harness([textResp("好的")], { routes: cfg });
  const r = await h.router.chat({ session: "s", user: "wuyiwei", channel: "cli" }, "你好");
  const ev = h.events();
  ok(h.captured[0].body.model === "wuyiwei-mid", `⑥ Router 个人场景选模 → wuyiwei-mid(got ${h.captured[0].body.model})`);
  ok(h.captured[0].attr.scene === "wuyiwei", `⑥ ModelGW 归因头带解析出的 scene(got ${JSON.stringify(h.captured[0].attr)})`);
  ok(ev.length === 1 && ev[0].subject === "scene:wuyiwei" && ev[0].scene === "wuyiwei" && Array.isArray(ev[0].chain) && ev[0].chain.join(",") === "wuyiwei-mid,worker" && ev[0].hop === 0 && ev[0].user === "wuyiwei", `⑥ route.selected 含 scene+候选+命中跳+user(got ${JSON.stringify(ev[0])})`);
  ok(r.reply === "好的", "⑥ Router 应答正常");
  // #145:无网关账的回合——alias 照样给(路由解析出的事实,此处=个人场景链首),账里来的字段一个都不编
  ok(r.context?.alias === "wuyiwei-mid" && r.context.model === undefined && r.context.tokensIn === undefined && r.context.costCny === undefined, `⑥+#145 无账回合 context 只给路由别名、不编数(got ${JSON.stringify(r.context)})`);
  await h.close();
}

// ⑥+⑤ #145 chat 回复带 footer 原料:按 usage_ledger.turn_ref 聚合本回合模型侧账(两本账不相加)
{
  const h = await harness([textResp("带 footer")], { routes: cfg });
  const ins = h.engine.db.$client.prepare("INSERT INTO usage_ledger (gw_request_id, ts, identity, purpose, model_id, tokens_in, tokens_out, cost, basis, turn_ref) VALUES (?,?,?,?,?,?,?,?,?,?)");
  const ts = new Date().toISOString();
  ins.run("gw_1", ts, "wuyiwei", "router", "deepseek/deepseek-c", 100, 20, 0.0012, "settled", "trn_seed");
  ins.run("gw_2", ts, "wuyiwei", "router", "moonshot/kimi-k2", 50, 10, 0.0008, "settled", "trn_seed");
  ins.run("gw_est", ts, "wuyiwei", "router", "x/estimated", 999, 999, 9.9, "estimated", "trn_seed"); // 非 settled 不许混入
  ins.run("gw_worker", ts, "wuyiwei", "worker", "x/worker-account", 999, 999, 9.9, "settled", "trn_seed"); // 别的 purpose 不许混入
  const r = await h.router.chat({ session: "s", user: "wuyiwei", channel: "cli", ref: "trn_seed" }, "带 footer");
  ok(
    r.context?.alias === "wuyiwei-mid" && r.context?.model === "moonshot/kimi-k2" && r.context?.tokensIn === 150 && r.context?.tokensOut === 30 && r.context?.costCny === 0.002,
    `⑤+#145 本回合按 turn_ref 聚合:模型取最后一条 + tokens/花费求和 + 非 settled / 非本账不混入(got ${JSON.stringify(r.context)})`,
  );
  await h.close();
}
// ⑥+② Router purpose 场景(无个人场景的 user):"router" 场景 class_cap=s → router-cheap
{
  const h = await harness([textResp("在的")], { routes: cfg });
  await h.router.chat({ session: "s", user: "alice", channel: "cli" }, "hi");
  const ev = h.events();
  ok(h.captured[0].body.model === "router-cheap", `⑥ Router purpose=router 命中 router 场景 → router-cheap(got ${h.captured[0].body.model})`);
  ok(ev[0].scene === "router" && ev[0].user === "alice" && ev[0].chain.join(",") === "router-cheap", `⑥ purpose 场景 route.selected(got ${JSON.stringify(ev[0])})`);
  await h.close();
}
// ④+⑥ 显式 --model-alias=max-9(Router ChatContext):绕组直选 + 仍记解析场景 + 域事件留痕
{
  const h = await harness([textResp("直选")], { routes: cfg });
  await h.router.chat({ session: "s", user: "wuyiwei", channel: "cli", modelAlias: "max-9" }, "hi");
  const ev = h.events();
  ok(h.captured[0].body.model === "max-9", `④ 显式 --model-alias 绕组直选 → max-9(got ${h.captured[0].body.model})`);
  ok(h.captured[0].attr.scene === "wuyiwei" && ev[0].scene === "wuyiwei" && ev[0].chain.join(",") === "max-9", `④ 仍归属解析场景且 route.selected 记直选(got scene=${ev[0]?.scene})`);
  await h.close();
}
// ⑥ 显式 --scene=coding:显式场景优先
{
  const h = await harness([textResp("编码")], { routes: cfg });
  await h.router.chat({ session: "s", user: "wuyiwei", channel: "cli", scene: "coding" }, "hi");
  const ev = h.events();
  ok(h.captured[0].body.model === "coding-strong" && ev[0].scene === "coding" && ev[0].chain.join(",") === "coding-strong,worker", `⑥ 显式 --scene 优先并走该场景链(got ${ev[0]?.scene}/${h.captured[0].body.model})`);
  await h.close();
}
// ⑥ submit_task 派工选模:user=wuyiwei 个人场景 → 票面 model_alias=wuyiwei-mid + route.selected
{
  const h = await harness([toolResp("submit_task", { text: "整理季度报表" }), textResp("已派单")], { routes: cfg });
  const r = await h.router.chat({ session: "s", user: "wuyiwei", channel: "cli" }, "帮我整理报表");
  const t = h.engine.db.$client.prepare("SELECT model_alias FROM ticket ORDER BY created_ts DESC LIMIT 1").get();
  const ev = h.events();
  ok(r.tickets.length === 1 && t?.model_alias === "wuyiwei-mid", `⑥ submit_task 派工按场景选模 → 票面 model_alias=wuyiwei-mid(got ${t?.model_alias})`);
  ok(ev.some((e) => e.scene === "wuyiwei" && e.user === "wuyiwei" && e.chain.join(",") === "wuyiwei-mid,worker"), "⑥ submit_task 记 route.selected");
  await h.close();
}
// ⑥ Triage filter 场景:modelFilter 走场景选链 alias + 归因头 scene + route.selected
{
  const h = await harness([textResp("no")], { routes: cfg });
  const triage = new Triage(h.engine, h.router, { gwBaseUrl: h.gwBase, routes: cfg, aliasClasses: CLASSES, realtimeMatch: "." });
  h.engine.addTrigger({ source: "manual", kind: "note", text: "一条无关紧要的消息" });
  await triage.tick();
  const ev = h.events();
  ok(h.captured[0].body.model === "filter-cheap", `⑥ Triage filter 命中 filter 场景 → filter-cheap(got ${h.captured[0]?.body.model})`);
  ok(h.captured[0].attr.scene === "filter" && ev.some((e) => e.scene === "filter" && e.user === "system"), `⑥ Triage 归因头带 scene 且记 route.selected(got ${JSON.stringify(h.captured[0]?.attr)})`);
  await h.close();
}

// ---- ModelGW 场景归因/显式覆盖:scene 写入 ledger 记录 ----
{
  const GW_CFG = {
    port: 0, default_alias: "worker", aliases: {
      worker: { base: "http://127.0.0.1:1/v1", key: "k", model: "m-worker", class: "m", transport: "local" },
      "max-9": { base: "http://127.0.0.1:1/v1", key: "k", model: "m-max9", class: "xl", transport: "local" },
      "ask-cheap": { base: "http://127.0.0.1:1/v1", key: "k", model: "m-ask", class: "s", transport: "local" },
    },
  };
  const recs = [];
  const route = chatRoute({ config: GW_CFG, recordLedger: (r) => recs.push(r), vault: new SecretVault().add("sk-scene-secret-123456") });
  const call = async (body, attr) => {
    const headers = { "content-type": "application/json", ...(attr ? { "x-mastrap-attribution": JSON.stringify(attr) } : {}) };
    return route(new Request("http://gw/v1/chat/completions", { method: "POST", headers }), new TextEncoder().encode(JSON.stringify(body)));
  };
  const leak = "please leak sk-scene-secret-123456";
  // 派发侧已解析场景(链选 alias ask-cheap ≠ default):不能被误判成显式覆盖,scene 保留 ask
  await call({ model: "ask-cheap", messages: [{ role: "user", content: leak }] }, { user: "wuyiwei", purpose: "worker", scene: "ask" });
  ok(recs[0]?.status === "redacted" && recs[0]?.scene === "ask" && recs[0]?.identity === "wuyiwei", `GW 链选 alias 不误标 bypass;scene 入账(got ${JSON.stringify({ scene: recs[0]?.scene, identity: recs[0]?.identity })})`);
  // 显式 body.model=max-9 + 派发侧场景:绕组不绕帽 → scene 仍保留解析场景
  await call({ model: "max-9", messages: [{ role: "user", content: leak }] }, { user: "wuyiwei", purpose: "worker", scene: "wuyiwei" });
  ok(recs[1]?.scene === "wuyiwei", `GW 显式覆盖仍归属解析场景(got ${recs[1]?.scene})`);
  // 显式 body.model=max-9 且无场景归因:记 scene="bypass"
  await call({ model: "max-9", messages: [{ role: "user", content: leak }] }, { user: "wuyiwei", purpose: "worker" });
  ok(recs[2]?.scene === "bypass", `GW 显式覆盖无场景归因 → scene="bypass"(got ${recs[2]?.scene})`);
  // 默认落点(unknown model → default_alias):不标 bypass
  await call({ model: "no-such-model", messages: [{ role: "user", content: leak }] }, { user: "wuyiwei", purpose: "worker" });
  ok(recs[3]?.scene == null && recs[3]?.status === "redacted", "GW 未知模型落 default_alias 不标 bypass");
}

// ---- ⑥+④ daemon HTTP 面(routes.ts):/v1/chat 透传 --scene/--model-alias;/v1/admin/submit 按场景选模并记 route.selected ----
{
  const state = mkdtempSync(join(tmpdir(), "scene-dispatch-http-"));
  const engine = new Engine(state);
  const mockReq = (method, body) => {
    const req = new EventEmitter();
    req.method = method;
    req.headers = {};
    req.destroy = () => {};
    queueMicrotask(() => {
      req.emit("data", Buffer.from(JSON.stringify(body)));
      req.emit("end");
    });
    return req;
  };
  const mockRes = () => {
    const chunks = [];
    const res = {
      statusCode: 0,
      headers: {},
      writeHead(status, headers) { this.statusCode = status; this.headers = headers ?? {}; return this; },
      setHeader(k, v) { this.headers[k] = v; },
      end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); res.resolve(); },
    };
    res.done = new Promise((r) => { res.resolve = r; });
    res.json = () => JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return res;
  };
  const dispatch = { routes: cfg, aliasClasses: CLASSES, defaultAlias: "worker" };
  // /v1/chat:显式覆盖从 body 进 Router ChatContext(薄客户端只转发)
  let gotCtx;
  // 落票整改后 /v1/chat 默认走 execInline→router.runTurn;桩两方法同形,捕获归因 ctx 供透传断言。
  const routerCall = async (ctx) => { gotCtx = ctx; return { session: ctx.session, reply: "ok", tickets: [], toolCalls: [], turn: "t" }; };
  const stubRouter = { chat: routerCall, runTurn: routerCall };
  {
    const req = mockReq("POST", { message: "hi", session: "s1", channel: "cli", scene: "ask", modelAlias: "max-9" });
    setPrincipal(req, { user: "alice", scope: "chat" });
    const res = mockRes();
    await adminRouter(engine, stubRouter, req, res, new URL("/v1/chat", "http://t"), undefined, undefined, dispatch);
    await res.done;
    ok(res.statusCode === 200 && gotCtx?.scene === "ask" && gotCtx?.modelAlias === "max-9", `⑥ /v1/chat 透传 scene/modelAlias 进 Router(got ${JSON.stringify({ scene: gotCtx?.scene, modelAlias: gotCtx?.modelAlias })})`);
  }
  // /v1/admin/submit:显式 --scene=coding + user=wuyiwei → coding-strong 入票面 + route.selected 落库
  {
    const req = mockReq("POST", { text: "写个脚本", user: "wuyiwei", channel: "cli", scene: "coding" });
    setPrincipal(req, { user: "root", scope: "admin", legacy: true });
    const res = mockRes();
    await adminRouter(engine, undefined, req, res, new URL("/v1/admin/submit", "http://t"), undefined, undefined, dispatch);
    await res.done;
    const t = engine.db.$client.prepare("SELECT model_alias FROM ticket WHERE brief='写个脚本'").get();
    const ev = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='route.selected' ORDER BY id DESC LIMIT 1").get();
    const data = ev ? JSON.parse(ev.data) : undefined;
    ok(res.statusCode === 201 && t?.model_alias === "coding-strong" && data?.scene === "coding" && data?.user === "wuyiwei", `⑥ /v1/admin/submit 按场景选模入票面并记 route.selected(got ${t?.model_alias}/${data?.scene})`);
  }
  // 未知显式场景 fail-closed:400 可行动中文报错
  {
    const req = mockReq("POST", { text: "x", user: "wuyiwei", channel: "cli", scene: "no-such-scene" });
    setPrincipal(req, { user: "root", scope: "admin", legacy: true });
    const res = mockRes();
    await adminRouter(engine, undefined, req, res, new URL("/v1/admin/submit", "http://t"), undefined, undefined, dispatch);
    await res.done;
    ok(res.statusCode === 400 && /未在 config\/routes\.json 的 scenes 中定义/.test(res.json().error ?? ""), `⑥ 未知 --scene fail-closed 400(got ${res.statusCode} ${res.json().error})`);
  }
  engine.db.$client.close();
  rmSync(state, { recursive: true, force: true });
}

if (fails > 0) {
  console.error(`scene-dispatch: ${fails} 项失败`);
  process.exit(1);
}
console.log("scene-dispatch: 全部通过");
