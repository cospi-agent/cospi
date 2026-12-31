// 跨身份只读权限项(read.all 全量 / read.person:<id> 按人委托)验收。真源只有一份:resource_grant 行
// + config/grants.json(与技能/MCP 授权同一张清单),所以这里验的是「那条清单被改动时,读取面立刻跟着变」:
//   ① 默认关闭 ⇒ 非管理档只看得到本人(档再高也一样,但档位本身不在这条链上被收窄)。
//   ② 授予后 ⇒ 同一主体(非管理档)能跨身份读:面板快照 / 审计导出 / daemon 票面 / usage 一起放开。
//   ③ 撤销后 ⇒ 立刻回到只看自己(每请求现算授权面,不留缓存里的旧授权)。
//   ④ 非管理档调管理面(读面 + 写面)⇒ 403,且不给「给自己发权限」的口子。
//   ⑤ 管理档不受影响:全量读照旧(admin 档 + 受信共享票都仍拿全量)。
//   ⑥ 形状细节:`*` 通配基线不算持有;过期行不算持有;写面写穿真源文件时带上授予者与过期时刻。
//   ⑦ 按人委托:委托集合 = 本人 ∪ 被委托的那几个人,逐人下推 SQL;发·撤走 /v1/admin/permissions 同一条口。
//   ⑧ 同一条委托的**本人自管面** /v1/delegations:非管理档只查/只写自己名下的(碰他人名下=403),
//     自授=400;发出去的委托要真的进读者视野,收回后立刻夹回。
// 自含、确定性、零真模型出口:fixture 直插 Engine,面板面与 daemon 面都走内存 req/res。
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Grants, ResourceResolver } from "../packages/core/src/index.ts";
import { setPrincipal } from "../packages/core/src/principal.ts";
import { viewScopeOf, holdsReadAll, isAdmin, READ_ALL_RESOURCE } from "../packages/core/src/access.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    fails++;
  }
};

const home = mkdtempSync(join(tmpdir(), "read-all-"));
const engine = new Engine(home);
const tA = engine.submit({ text: "甲的活(甲=alice)", trigger: "@local/webapp/alice", consumer: "alice" });
const tB = engine.submit({ text: "乙的活(乙=bob)", trigger: "@local/webapp/bob", consumer: "bob" });
const led = (id, user, ticket) => ({
  gw_request_id: id, ts: new Date().toISOString(), trigger: `@local/webapp/${user}`, identity: user, consumer: user, purpose: "worker",
  ticket, assignment: `asg-${id}`, provider: "p", model_id: "m", model_class: "s",
  tokens_in: 10, tokens_out: 5, cache_read: 0, reasoning: 0, transport: "local",
  status: "ok", latency_ms: 1, http_status: 200, cost: 0.1, basis: "reported_external",
});
engine.recordLedger(led("ga", "alice", tA.ticketId));
engine.recordLedger(led("gb", "bob", tB.ticketId));

const panel = mountPanel(engine);
const ALICE = { user: "alice", scope: "chat" };
const ROOT = { user: "root", scope: "admin" };
const SHARED = { user: "local", scope: "admin", legacy: true };

// —— 内存 req/res(与 access-test 同形:GET 无体,POST 体经 data/end 送达) ——
function mockReq(method = "GET", body, principal) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { "content-type": "application/json" };
  req.destroy = () => {};
  if (principal) setPrincipal(req, principal);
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
      this.headers = { ...this.headers, ...(headers ?? {}) };
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk)));
      res.resolve();
    },
  };
  res.done = new Promise((r) => (res.resolve = r));
  return res;
}
async function face(path, { method = "GET", body, principal } = {}) {
  const req = mockReq(method, body, principal);
  const res = mockRes();
  const handled = panel(req, res, new URL(path, "http://t.local"));
  ok(handled === true, `${path}:面板面未接管(返回 ${handled})`);
  await res.done;
  return { status: res.statusCode, text: Buffer.concat(res.chunks).toString("utf8"), json() { return JSON.parse(this.text); } };
}
async function daemon(path, { method = "GET", body, principal } = {}) {
  const req = mockReq(method, body, principal);
  const res = mockRes();
  const handled = await adminRouter(engine, undefined, req, res, new URL(path, "http://t.local"), undefined, undefined);
  ok(handled === true, `${path}:daemon 命令面未接管(返回 ${handled})`);
  await res.done;
  return { status: res.statusCode, text: Buffer.concat(res.chunks).toString("utf8"), json() { return JSON.parse(this.text); } };
}

/** 面板快照里看得到的票 id(收窄与否就看这个集合是否含他人票)。 */
const seenTickets = (json) => (json.tickets ?? []).map((t) => t.id);
const hasOthers = (ids) => ids.includes(tB.ticketId);

// 授权面直接写库(= 面板写面背后干的同一件事);写穿到真源文件,与 daemon 同一条路。
const grant = (subject, opts) => new Grants(engine.db, { truth: { path: join(home, "config", "grants.json") } }).grant(subject, READ_ALL_RESOURCE, "read", "测试授予", opts);
const revoke = (subject) => new Grants(engine.db, { truth: { path: join(home, "config", "grants.json") } }).revoke(subject, READ_ALL_RESOURCE);

// ---- ① 默认关闭:非管理档只看得到本人 ----
{
  ok(!holdsReadAll(mockReq("GET", undefined, ALICE)), "①没有授权面可查 = 不持有(默认关闭不靠档位兜底)");
  ok(!holdsReadAll(mockReq("GET", undefined, ALICE), new Grants(engine.db)), "①空清单 = 不持有");
  ok(!holdsReadAll(mockReq(), new Grants(engine.db)), "①无身份 = 不持有(权限项挂在具名主体上)");

  const st = await face("/panel/state", { principal: ALICE });
  ok(!hasOthers(seenTickets(st.json())), `①alice 默认只看自己那张票:${JSON.stringify(seenTickets(st.json()))}`);
  const trend = st.json().budgetTrend ?? [];
  ok(trend.length > 0 && trend.every((r) => r.user === "alice"), `①默认 trend 只回本人账:${JSON.stringify(trend.map((r) => r.user))}`);
  const foreign = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: ALICE });
  ok(foreign.status === 403 && !foreign.text.includes("乙的活"), `①默认导他人票审计=403 且体不外漏(got ${foreign.status})`);
  const tickets = await daemon("/v1/admin/tickets", { principal: ALICE });
  ok(!tickets.json().tickets.some((t) => t.id === tB.ticketId), "①默认 daemon 票面列不出他人票");
  const usage = await daemon("/v1/usage", { principal: ALICE });
  ok(usage.json().rows.every((r) => r.identity === "alice"), `①默认 usage 只回本人账:${JSON.stringify(usage.json().rows.map((r) => r.identity))}`);
}

// ---- ② 授予后:同一主体能跨身份读(四张面一起放开) ----
{
  grant("person:alice", { by: "root" });
  ok(holdsReadAll(mockReq("GET", undefined, ALICE), new Grants(engine.db)), "②授予后 alice 持有 read.all");

  const st = await face("/panel/state", { principal: ALICE });
  ok(hasOthers(seenTickets(st.json())), `②授予后 alice 看得到乙的票:${JSON.stringify(seenTickets(st.json()))}`);
  const trend = st.json().budgetTrend ?? [];
  ok(trend.some((r) => r.user === "bob"), "②授予后 trend 含他人账(全量读放开)");
  const foreign = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: ALICE });
  ok(foreign.status === 200 && foreign.json().ticket?.id === tB.ticketId, `②授予后导他人票审计=200(got ${foreign.status})`);
  const tickets = await daemon("/v1/admin/tickets", { principal: ALICE });
  ok(tickets.json().tickets.some((t) => t.id === tB.ticketId), "②授予后 daemon 票面列得出他人票");
  const one = await daemon(`/v1/admin/ticket?id=${tB.ticketId}`, { principal: ALICE });
  ok(one.status === 200, `②授予后看得起他人的单票详情(got ${one.status})`);
  const usage = await daemon("/v1/usage", { principal: ALICE });
  ok(usage.json().rows.some((r) => r.identity === "bob"), "②授予后 usage 不再夹回本人");
  const narrowed = await daemon(`/v1/usage?person=bob`, { principal: ALICE });
  ok(narrowed.json().rows.every((r) => r.identity === "bob"), "②?person= 指名他人也放行(跨身份读=可指名,不只是放开全量)");

  // 审计面:持有清单要答得出「谁持有 / 谁给的 / 何时过期」。
  const list = await daemon("/v1/admin/permissions", { principal: ROOT });
  const row = list.json().holders?.find((h) => h.subject === "person:alice");
  ok(list.status === 200 && !!row, `②审计面列得出持有者(got ${list.status})`);
  ok(row?.granted_by === "root", `②审计面答得出谁给的:${JSON.stringify(row?.granted_by)}`);
  ok(row?.expires_ts === null && row?.active === true, `②未给过期时刻 = 不过期且标记在效:${JSON.stringify([row?.expires_ts, row?.active])}`);

  // 撤销后立刻回到只看自己(不留缓存里的旧授权)。
  ok(revoke("person:alice"), "③撤销返回 true(确有一行可撤)");
  ok(!holdsReadAll(mockReq("GET", undefined, ALICE), new Grants(engine.db)), "③撤销后判定面立刻收回");
  const after = await face("/panel/state", { principal: ALICE });
  ok(!hasOthers(seenTickets(after.json())), `③撤销后面板快照回到只看自己:${JSON.stringify(seenTickets(after.json()))}`);
  const afterAudit = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: ALICE });
  ok(afterAudit.status === 403, `③撤销后导他人票审计回到 403(got ${afterAudit.status})`);
  const afterUsage = await daemon("/v1/usage", { principal: ALICE });
  ok(afterUsage.json().rows.every((r) => r.identity === "alice"), "③撤销后 usage 回到只回本人");
  const listed = await daemon("/v1/admin/permissions", { principal: ROOT });
  ok(!listed.json().holders.some((h) => h.subject === "person:alice"), "③撤销后审计面也查不到这一行");
}

// ---- ④ 非管理档调管理面 ⇒ 403 且零副作用 ----
{
  const before = JSON.parse(readFileSync(join(home, "config", "grants.json"), "utf8")).grants.length;
  const read = await daemon("/v1/admin/permissions", { principal: ALICE });
  ok(read.status === 403, `④非管理档查持有清单=403(got ${read.status})`);
  ok(!read.text.includes("person:"), `④403 回包不外漏持有情况:${read.text.slice(0, 80)}`);
  const self = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "grant", subject: "alice" }), principal: ALICE });
  ok(self.status === 403, `④非管理档给自己发跨身份读=403(got ${self.status})`);
  const after = JSON.parse(readFileSync(join(home, "config", "grants.json"), "utf8")).grants.length;
  ok(after === before, `④403 零副作用:真源文件没多出行(${before} → ${after})`);
  const anon = await daemon("/v1/admin/permissions");
  ok(anon.status === 403, `④匿名查持有清单=403(got ${anon.status})`);
}

// ---- ⑤ 管理档不受影响(全量仍绿) ----
{
  for (const [label, p] of [["admin 档", ROOT], ["受信共享票", SHARED]]) {
    const st = await face("/panel/state", { principal: p });
    ok(hasOthers(seenTickets(st.json())), `⑤${label} 仍看全量(乙的票在):${JSON.stringify(seenTickets(st.json()))}`);
    const aud = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: p });
    ok(aud.status === 200, `⑤${label} 导他人票审计仍=200(got ${aud.status})`);
    const usage = await daemon("/v1/usage", { principal: p });
    ok(usage.json().rows.some((r) => r.identity === "bob"), `⑤${label} usage 仍不被夹回本人`);
    const list = await daemon("/v1/admin/permissions", { principal: p });
    ok(list.status === 200, `⑤${label} 查持有清单=200(got ${list.status})`);
  }
  const issued = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "grant", subject: "bob", expires: "2099-01-01T00:00:00.000Z" }), principal: ROOT });
  ok(issued.status === 200, `⑤管理档写面放行(got ${issued.status})`);
  const truth = JSON.parse(readFileSync(join(home, "config", "grants.json"), "utf8"));
  const row = truth.grants.find((g) => g.subject === "person:bob" && g.resource_id === READ_ALL_RESOURCE);
  ok(row?.level === "read" && row?.by === "root" && row?.expires === "2099-01-01T00:00:00.000Z", `⑤写穿真源带齐 by/expires:${JSON.stringify(row)}`);
  const bad = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "grant", subject: "*" }), principal: ROOT });
  ok(bad.status === 400, `⑤` + "`" + `*` + "`" + ` 通配主体=400(不给「默认全开」的口子,got ${bad.status})`);
  const gone = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "revoke", subject: "person:bob" }), principal: ROOT });
  ok(gone.status === 200, `⑤撤销已持有的那一行=200(got ${gone.status})`);
  const none = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "revoke", subject: "person:nobody" }), principal: ROOT });
  ok(none.status === 404, `⑤撤销不存在的 grant=404(got ${none.status})`);
}

// ---- ⑥ 形状:`*` 基线与过期行都不算持有 ----
{
  const g = new Grants(engine.db);
  g.grant("*", READ_ALL_RESOURCE, "read");
  ok(g.levelFor("mallory", "skill:nope") === null, "⑥悬空资源仍 fail-closed(权限项豁免只针对 perm: 自己)");
  ok(g.holdsPermission("mallory", READ_ALL_RESOURCE) === null, "⑥`*` 通配行不算持有(否则默认关闭=默认全开)");
  ok(g.holdsPermission("mallory", "skill:nope") === null, "⑥没登记过的资源判不出持有");
  g.revoke("*", READ_ALL_RESOURCE);
  ok(g.dangling().length === 0, `⑥perm: 权限项不算悬空:${JSON.stringify(g.dangling())}`);

  g.grant("person:carol", READ_ALL_RESOURCE, "read", undefined, { expires: "2020-01-01T00:00:00.000Z" });
  const CAROL = { user: "carol", scope: "chat" };
  ok(!holdsReadAll(mockReq("GET", undefined, CAROL), g), "⑥过期行不算持有(到期即收回,不必谁来撤)");
  ok(viewScopeOf(mockReq("GET", undefined, CAROL), g).full === false, "⑥过期后视角回到只看自己");
  g.grant("person:carol", READ_ALL_RESOURCE, "read", undefined, { expires: "2099-01-01T00:00:00.000Z" });
  ok(holdsReadAll(mockReq("GET", undefined, CAROL), g), "⑥未来时刻算持有");
  ok(viewScopeOf(mockReq("GET", undefined, CAROL), g).full === true, "⑥在效期间 = 全量读");
  ok(isAdmin(mockReq("GET", undefined, CAROL)) === false, "⑥权限项不改档位:carol 仍是非管理档");

  // 执行授权那把闸同过一遍:两档语义没被这次改动搅浑。
  const resolver = new ResourceResolver(g);
  ok(!resolver.can("mallory", READ_ALL_RESOURCE, "use"), "⑥跨身份只读不给 use(只读就是只读)");
  ok(!resolver.can("carol", "skill:nope", "read"), "⑥未登记资源恒拒(fail-closed 不变)");
}

// ---- ⑦ 按人委托(perm:read.person:<id>):只放开「那一个人的票」,不是全量 ----
{
  const tD = engine.submit({ text: "丁的活(丁=dave)", trigger: "@local/webapp/dave", consumer: "dave" });
  engine.recordLedger(led("gd", "dave", tD.ticketId));
  const grants = () => new Grants(engine.db, { truth: { path: join(home, "config", "grants.json") } });
  const ERIN = { user: "erin", scope: "chat" };

  ok(viewScopeOf(mockReq("GET", undefined, ALICE)).delegates.length === 0, "⑦不递授权快照 = 查不到委托(缺省语义与 read.all 同形)");
  ok(viewScopeOf(mockReq("GET", undefined, ALICE), new Grants(engine.db)).delegates.length === 0, "⑦空清单 = 无委托");

  grants().grant("person:alice", "perm:read.person:bob", "read", "测试委托", { by: "root" });
  const scope = viewScopeOf(mockReq("GET", undefined, ALICE), new Grants(engine.db));
  ok(JSON.stringify(scope.delegates) === JSON.stringify(["bob"]), `⑦委托只读进集合:${JSON.stringify(scope.delegates)}`);
  ok(scope.full === false, "⑦按人委托不给全量档:delegates 只装被委托的那个人");

  const st = await face("/panel/state", { principal: ALICE });
  const ids = seenTickets(st.json());
  ok(ids.includes(tB.ticketId) && !ids.includes(tD.ticketId), `⑦只放开乙的票,丁的票仍看不到:${JSON.stringify(ids)}`);
  const aud = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: ALICE });
  ok(aud.status === 200, `⑦被委托那个人的审计包=200(got ${aud.status})`);
  const audD = await face(`/panel/audit?ticket=${tD.ticketId}`, { principal: ALICE });
  ok(audD.status === 403 && !audD.text.includes("丁的活"), `⑦未委托那人的审计包仍 403 且体不外漏(got ${audD.status})`);
  const one = await daemon(`/v1/admin/ticket?id=${tB.ticketId}`, { principal: ALICE });
  ok(one.status === 200, `⑦daemon 单票详情看得起乙的票(got ${one.status})`);
  const oneD = await daemon(`/v1/admin/ticket?id=${tD.ticketId}`, { principal: ALICE });
  ok(oneD.status === 404, `⑦丁的单票详情仍 404(got ${oneD.status})`);
  const list = await daemon("/v1/admin/tickets", { principal: ALICE });
  ok(list.json().tickets.some((t) => t.id === tB.ticketId) && !list.json().tickets.some((t) => t.id === tD.ticketId), "⑦daemon 票面列得出乙的票、列不出丁的票");

  const usage = await daemon("/v1/usage", { principal: ALICE });
  ok(usage.json().rows.every((r) => r.identity === "alice"), `⑦默认 usage 仍只回本人:${JSON.stringify(usage.json().rows.map((r) => r.identity))}`);
  const delegated = await daemon("/v1/usage?user=bob", { principal: ALICE });
  ok(delegated.json().rows.every((r) => r.identity === "bob"), `⑦?user= 指名被委托人放行:${JSON.stringify(delegated.json().rows.map((r) => r.identity))}`);
  const over = await daemon("/v1/usage?user=dave", { principal: ALICE });
  ok(over.json().rows.every((r) => r.identity === "alice"), `⑦?user= 指名未委托人夹回本人:${JSON.stringify(over.json().rows.map((r) => r.identity))}`);
  const narrowed = await daemon("/v1/usage?person=bob", { principal: ALICE });
  ok(narrowed.json().rows.every((r) => r.identity === "bob"), "⑦?person= 指名被委托人放行");

  // 委托有生产入口:管理档经 /v1/admin/permissions 发·撤,不必手编 grants.json,也不另建第二份名单。
  const issued = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "grant", subject: "person:alice", resource: "perm:read.person:dave" }), principal: ROOT });
  ok(issued.status === 200 && issued.json().grant?.resource_id === "perm:read.person:dave", `⑦按人委托走同一条授权面(got ${issued.status}:${issued.text.slice(0, 70)})`);
  const wildcard = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "grant", subject: "person:erin", resource: "*" }), principal: ROOT });
  ok(wildcard.status === 400, `⑦资源通配 \`*\` 不走这条口(got ${wildcard.status})`);
  const listed = await daemon("/v1/admin/permissions", { principal: ROOT });
  ok(listed.json().delegations?.some((d) => d.subject === "person:alice" && d.person === "dave" && d.active === true), `⑦「谁能看谁的票」在持有清单上查得到:${listed.text.slice(0, 120)}`);
  const revoked = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "revoke", subject: "person:alice", resource: "perm:read.person:dave" }), principal: ROOT });
  ok(revoked.status === 200, `⑦撤销走同一条口(got ${revoked.status})`);
  ok(JSON.stringify(viewScopeOf(mockReq("GET", undefined, ALICE), new Grants(engine.db)).delegates) === JSON.stringify(["bob"]), "⑦撤销委托后立刻夹回「只看本人 + 仍被委托的那个人」");

  // 裸名读者在两条写面上同法归一:此前权限项面归一、委托面不归一 ⇒ 同一语义两种结果,
  // 而 /v1/delegations 这条恰好是面板与 CLI 教用户写裸名那条 ⇒ 静默 no-op 没人发现。
  const bareIssued = await daemon("/v1/admin/permissions", { method: "POST", body: JSON.stringify({ action: "grant", subject: "erin", resource: "perm:read.person:dave" }), principal: ROOT });
  ok(bareIssued.status === 200 && bareIssued.json().grant?.subject === "person:erin", `⑦权限项写面也把裸名归一成 person:<名>(got ${bareIssued.status}:${bareIssued.text.slice(0, 90)})`);
  const bareListed = await daemon("/v1/admin/permissions", { principal: ROOT });
  ok(bareListed.json().delegations?.some((d) => d.subject === "person:erin" && d.person === "dave"), `⑦归一后的键在持有清单上查得到:${bareListed.text.slice(0, 120)}`);

  // 过期即收回(不必谁来撤),与 read.all 同口径:丁那条已经过期 ⇒ 委托集合里不该有 dave。
  grants().grant("person:alice", "perm:read.person:dave", "read", undefined, { expires: "2020-01-01T00:00:00.000Z" });
  ok(JSON.stringify(viewScopeOf(mockReq("GET", undefined, ALICE), new Grants(engine.db)).delegates) === JSON.stringify(["bob"]), "⑦过期的委托行不算委托");

  // 资源通配行 `*` 解锁的是「全部权限项」,由 full 解释,不混进委托集合(否则持有清单查不到持有者)。
  grants().grant("person:erin", "*", "use", "默认放行基线");
  const erin = viewScopeOf(mockReq("GET", undefined, ERIN), new Grants(engine.db));
  ok(erin.full === true && erin.delegates.length === 0, `⑦\`*\` 通配行答成 full,不答成委托:${JSON.stringify(erin)}`);
  ok(new Grants(engine.db).dangling().length === 0, "⑦perm: 权限项与 `*` 都不算悬空(都不在扫描面里)");
}

// ---- ⑧ 按人委托的**本人自管面** /v1/delegations ----
// 与 ⑦ 分开的理由:⑦ 验的是「委托集合怎么被读」,这里验的是「非管理档自己动这条委托」——
// 只回自己名下的、写他人名下=403、自授=400,且发出去的委托要真的进读者视野(不只落一行)。
{
  const ASSISTANT = { user: "assistant", scope: "chat" };
  const grants = () => new Grants(engine.db, { truth: { path: join(home, "config", "grants.json") } });
  // alice 名下一条(bob 可读 alice 的)+ bob 名下一条(alice 可读 bob 的,⑦ 发的)。
  grants().grant("person:bob", "perm:read.person:alice", "read", "测试委托", { by: "root" });

  const mine = await daemon("/v1/delegations", { principal: ALICE });
  const rows = mine.status === 200 ? (mine.json().delegations ?? []) : [];
  ok(mine.status === 200 && rows.length > 0 && rows.every((d) => d.person === "alice"), `⑧非管理档只回自己名下的委托:${mine.text.slice(0, 140)}`);
  ok(rows.some((d) => d.subject === "person:bob" && d.active === true), `⑧自己放开的那条查得到:${mine.text.slice(0, 140)}`);

  const all = await daemon("/v1/delegations", { principal: ROOT });
  ok(all.status === 200 && all.json().delegations.some((d) => d.person !== "alice"), `⑧管理档看得到他人名下的:${all.text.slice(0, 140)}`);

  const anon = await daemon("/v1/delegations");
  ok(anon.status === 403, `⑧没有身份 = 403(没有可收窄的「自己」,也不给无主查询的口子)(got ${anon.status})`);

  const others = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "grant", subject: "person:carol", person: "bob" }), principal: ALICE });
  ok(others.status === 403, `⑧非管理档写他人名下 = 403(got ${others.status})`);
  const self = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "grant", subject: "person:alice" }), principal: ALICE });
  ok(self.status === 400, `⑧自授(读者=被读者)一律 400(got ${self.status})`);

  const gave = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "grant", subject: "person:assistant", note: "我的助理可管我" }), principal: ALICE });
  ok(gave.status === 200, `⑧放开自己的数据给具名读者(got ${gave.status}:${gave.text.slice(0, 90)})`);
  ok(viewScopeOf(mockReq("GET", undefined, ASSISTANT), new Grants(engine.db)).delegates.includes("alice"), "⑧发出去的委托立刻进读者视野(不只落一行)");
  const back = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "revoke", subject: "person:assistant" }), principal: ALICE });
  ok(back.status === 200, `⑧收回走同一条口(got ${back.status})`);
  ok(!viewScopeOf(mockReq("GET", undefined, ASSISTANT), new Grants(engine.db)).delegates.includes("alice"), "⑧收回后读者视野立刻夹回");
  const ghost = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "revoke", subject: "person:nobody" }), principal: ALICE });
  ok(ghost.status === 404, `⑧收回一条不存在的委托 = 404(got ${ghost.status})`);

  // 审计要答得出「谁给的、什么时候」:发与撤各落一条域事件,挂在**被放开的那个人**名下。
  const evs = engine.db.$client.prepare("SELECT type, subject, data FROM domain_events WHERE type LIKE 'delegation.%'").all();
  ok(evs.length === 2 && evs.every((e) => e.subject === "person:alice"), `⑧授予/撤销各落一条域事件,挂在被放开的人名下:${JSON.stringify(evs.map((e) => `${e.type}/${e.subject}`))}`);
  ok(JSON.parse(evs[0].data).by === "alice" && JSON.parse(evs[0].data).reader === "person:assistant", `⑧域事件带「谁给的 + 给谁」:${evs[0].data}`);

  // 裸名读者:面板「谁可管我」那条输入框的占位符教的就是裸名 ⇒ 它必须真的生效,不能落成一行永不匹配的授权。
  const ASSISTANT2 = { user: "assistant2", scope: "chat" };
  const bare = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "grant", subject: "assistant2" }), principal: ALICE });
  ok(bare.status === 200 && bare.json().delegation?.subject === "person:assistant2", `⑧裸名读者归一成 person:<名> 才落库(got ${bare.status}:${bare.text.slice(0, 90)})`);
  ok(viewScopeOf(mockReq("GET", undefined, ASSISTANT2), grants()).delegates.includes("alice"), "⑧裸名读者也立刻进读者视野(不在写面静默 no-op)");
  const bareBack = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "revoke", subject: "assistant2" }), principal: ALICE });
  ok(bareBack.status === 200 && !viewScopeOf(mockReq("GET", undefined, ASSISTANT2), grants()).delegates.includes("alice"), `⑧裸名形发得出也收得回(got ${bareBack.status})`);
}

// ---- ⑨ 委托写档 perm:op.person:<id>:同一条自管面放开「动手」,与「只看」分档 ----
// 只验形状会漏掉真正的洞:发出去的写委托必须真的让持有人动得了手,收回后立刻动不了。
{
  const OPS = { user: "ops", scope: "chat" };

  const shut = await daemon("/v1/triage/reply", { method: "POST", body: JSON.stringify({ ticket_id: tA.ticketId, choice: "继续" }), principal: OPS });
  ok(shut.status === 403, `⑨没有写委托时 ops 动不了 alice 的票(got ${shut.status})`);

  const gave = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "grant", subject: "person:ops", level: "use" }), principal: ALICE });
  ok(gave.status === 200 && gave.json().delegation?.level === "use", `⑨自管面发得出写档委托(got ${gave.status}:${gave.text.slice(0, 90)})`);
  const listed = await daemon("/v1/delegations", { principal: ALICE });
  ok(listed.json().delegations.some((d) => d.subject === "person:ops" && d.person === "alice" && d.level === "use"), `⑨写档委托在清单上查得到(got ${listed.text.slice(0, 140)})`);
  const bad = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "grant", subject: "person:ops", level: "write" }), principal: ALICE });
  ok(bad.status === 400, `⑨level 只认 read|use(got ${bad.status})`);

  const opened = await daemon("/v1/triage/reply", { method: "POST", body: JSON.stringify({ ticket_id: tA.ticketId, choice: "继续" }), principal: OPS });
  ok(opened.status !== 403, `⑨拿着写委托就能动 alice 的票(got ${opened.status})`);
  const took = await daemon("/v1/delegations", { method: "POST", body: JSON.stringify({ action: "revoke", subject: "person:ops" }), principal: ALICE });
  ok(took.status === 200, `⑨收回写委托走同一条口(got ${took.status})`);
  ok((await daemon("/v1/triage/reply", { method: "POST", body: JSON.stringify({ ticket_id: tA.ticketId, choice: "继续" }), principal: OPS })).status === 403, "⑨收回后下一个请求就 403");
}

engine.db.$client.close();
rmSync(home, { recursive: true, force: true });
if (fails) {
  console.error(`read-all-test: ${fails} 处失败`);
  process.exit(1);
}
console.log("read-all-test: 全部通过");
