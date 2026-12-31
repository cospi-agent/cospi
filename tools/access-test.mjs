// 身份 / 管理权限两轴验收(单一真源 = packages/core/src/access.ts):
//   轴一「有没有身份」与轴二「是不是管理档」互不相干、互不推导。
//   ① 判定面本身:两轴 + 一张访问面档位表(worker 走白名单,其余比档位阶梯)。
//   ② 无身份 ⇒ 拿不到全量(此前「没带票面」被当成全量读,是反向泄漏)。
//   ③ 普通档 ⇒ 只看本人(票 / 事件 / 审计 / 投递账 / 趋势按 user 收敛)。
//   ④ 管理档(admin 档 ∪ 受信共享票)⇒ 全量。
//   ⑤ 非管理档调身份管理写面 ⇒ 403 且零副作用(对照:管理档同一口 200,证明门是档位不是恒拒)。
//   ⑥ 按人委托**写**(perm:op.person:<id>)与委托只读分开:只持 read 只许读,写仍 403;
//     加持才放开,且只放开那一个人的票(不越到第三人);`*` 通配行不算写委托;撤销后下一请求立即失效。
// 自含、确定性、零真模型出口:fixture 直插 Engine,面板面与 daemon 面都走内存 req/res。
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { setPrincipal, principalOf } from "../packages/core/src/principal.ts";
import { Grants } from "../packages/core/src/grants.ts";
import { isPrincipal, isSharedTicket, isAdmin, viewScopeOf, visibleTo, operableTo, rankAtLeast, pathAllowed, rankOfPath } from "../packages/core/src/access.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { readPrincipals } from "../packages/cli/src/tokens.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    fails++;
  }
};

const home = mkdtempSync(join(tmpdir(), "access-"));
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
const ANON = null;
const ALICE = { user: "alice", scope: "chat" };
const BOB = { user: "bob", scope: "chat" };
const ROOT = { user: "root", scope: "admin" };
const SHARED = { user: "local", scope: "admin", legacy: true };

// —— 内存 req/res(与 panel-agents-test 同形:GET 无体,POST 体经 data/end 送达) ——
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
  const req = mockReq(method, body, principal ?? undefined);
  const res = mockRes();
  const handled = panel(req, res, new URL(path, "http://t.local"));
  ok(handled === true, `${path}:面板面未接管(返回 ${handled})`);
  await res.done;
  return { status: res.statusCode, text: Buffer.concat(res.chunks).toString("utf8"), json() { return JSON.parse(this.text); } };
}
async function daemon(path, { method = "GET", body, principal } = {}) {
  const req = mockReq(method, body, principal ?? undefined);
  const res = mockRes();
  const handled = await adminRouter(engine, undefined, req, res, new URL(path, "http://t.local"), undefined, undefined);
  ok(handled === true, `${path}:daemon 命令面未接管(返回 ${handled})`);
  await res.done;
  return { status: res.statusCode, text: Buffer.concat(res.chunks).toString("utf8"), json() { return JSON.parse(this.text); } };
}

// ---- ① 判定面:两轴 + 档位表 ----
{
  const anon = mockReq();
  const alice = mockReq("GET", undefined, ALICE);
  const root = mockReq("GET", undefined, ROOT);
  const shared = mockReq("GET", undefined, SHARED);
  const worker = { user: "w1", scope: "worker", assignment: "asg-x" };

  ok(!isPrincipal(anon) && !isAdmin(anon), "①无身份:两轴都无值(不是「档最高」)");
  ok(isPrincipal(alice) && !isAdmin(alice), "①有身份但非管理档:轴一真、轴二假(两轴互不推导)");
  ok(isPrincipal(root) && isAdmin(root), "①admin 档:两轴都真");
  ok(isPrincipal(shared) && isSharedTicket(shared) && isAdmin(shared), "①受信共享票:算管理档");
  // 形状含 `delegates`(被委托只读的 person 集合);没有授权清单可查时恒空 = 默认只看得见自己。
  ok(JSON.stringify(viewScopeOf(anon)) === JSON.stringify({ user: "local", full: false, delegates: [] }), `①无身份视角=只看 local:${JSON.stringify(viewScopeOf(anon))}`);
  ok(JSON.stringify(viewScopeOf(alice)) === JSON.stringify({ user: "alice", full: false, delegates: [] }), `①普通档视角=只看 alice:${JSON.stringify(viewScopeOf(alice))}`);
  ok(JSON.stringify(viewScopeOf(root)) === JSON.stringify({ user: "root", full: true, delegates: [] }), `①管理档视角=全量且归因仍记真名:${JSON.stringify(viewScopeOf(root))}`);
  // 手搭视角不给 `delegates`(只给 {user, full})也必须判得出收窄,不能因为缺字段就抛或放行。
  ok(!visibleTo({ user: "alice", full: false, delegates: [] }, "bob") && visibleTo({ user: "alice", full: false, delegates: [] }, "alice"), "①空 delegates 仍按「只看本人」收窄");
  ok(!visibleTo({ user: "alice", full: false }, "bob") && !visibleTo({ user: "alice", full: false }, undefined), "①delegates 缺省也不抛(只读面不给 500 的口子)");
  ok(principalOf(anon) === undefined && principalOf(alice)?.user === "alice", "①挂载面:无身份不伪造身份");

  ok(rankAtLeast(alice, "chat") && !rankAtLeast(alice, "admin"), "①chat 档够得着 chat 面、够不着 admin 面");
  ok(!rankAtLeast(anon, "panel"), "①无身份不给任何档位的通行证");
  ok(pathAllowed(worker, "/v1/exec/poll") && pathAllowed(worker, "/v1/chat/completions"), "①worker 白名单:任务面 + 模型端点放行");
  ok(!pathAllowed(worker, "/panel/state") && !pathAllowed(worker, "/v1/mcp"), "①worker 白名单:表外一律拒(不给看板的眼睛)");
  ok(rankOfPath("/panel/state") === "panel" && rankOfPath("/admin/reload") === "admin" && rankOfPath("/v1/mcp") === "chat", "①档位表:/panel=panel、/admin/reload=admin、表外=chat");
}

// ---- ② 无身份 ⇒ 拿不到全量 ----
{
  const st = await face("/panel/state", { principal: ANON });
  const ids = (st.json().tickets ?? []).map((t) => t.id);
  ok(!ids.includes(tA.ticketId) && !ids.includes(tB.ticketId), `②匿名不回他人票(甲/乙都在):${JSON.stringify(ids)}`);
  const trend = st.json().budgetTrend ?? [];
  ok(!trend.some((r) => r.user === "alice" || r.user === "bob"), `②匿名 trend 不掺他人账:${JSON.stringify(trend)}`);
  ok(st.json().agents === undefined, "②匿名不带子 agent 名册面");
  ok((st.json().resources?.dangling ?? []).length === 0, "②匿名不带 dangling 授权盘点");

  const aud = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: ANON });
  ok(aud.status === 403 && !aud.text.includes(tB.ticketId) && !aud.text.includes("乙的活"), `②匿名导他人票审计=403 且体不外漏(got ${aud.status})`);
  const drift = await face(`/panel/drift?ticket=${tB.ticketId}`, { principal: ANON });
  ok(drift.status === 403, `②匿名漂移面=403(got ${drift.status})`);
  const reg = await face("/panel/registry", { principal: ANON });
  ok(reg.status === 403, `②匿名注册盘点=403(got ${reg.status})`);
  const ev = await face("/panel/events?scope=all", { principal: ANON });
  ok(!(ev.json().groups ?? []).some((g) => g.ticket === tB.ticketId), `②匿名事件聚合不掺他人票:${JSON.stringify((ev.json().groups ?? []).map((g) => g.subject))}`);
}

// ---- ③ 普通档 ⇒ 只看自己 ----
{
  const mine = await face("/panel/state", { principal: ALICE });
  const ids = (mine.json().tickets ?? []).map((t) => t.id);
  ok(ids.includes(tA.ticketId) && !ids.includes(tB.ticketId), `③alice 只看自己那张票:${JSON.stringify(ids)}`);
  const trend = mine.json().budgetTrend ?? [];
  ok(trend.length > 0 && trend.every((r) => r.user === "alice"), `③alice trend 只回本人账:${JSON.stringify(trend)}`);

  const foreign = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: ALICE });
  ok(foreign.status === 403 && !foreign.text.includes("乙的活"), `③alice 打他人票审计=403 且体不外漏(got ${foreign.status})`);
  const own = await face(`/panel/audit?ticket=${tA.ticketId}`, { principal: ALICE });
  ok(own.status === 200 && own.json().ticket?.id === tA.ticketId, `③alice 导本人票审计=200(got ${own.status})`);

  const his = await face("/panel/state", { principal: BOB });
  const hisIds = (his.json().tickets ?? []).map((t) => t.id);
  ok(hisIds.includes(tB.ticketId) && !hisIds.includes(tA.ticketId), `③bob 只看自己那张票(反向证明不是「非管理档恒空」):${JSON.stringify(hisIds)}`);
}

// ---- ④ 管理档 ⇒ 全量 ----
{
  for (const [label, p] of [["admin 档", ROOT], ["受信共享票", SHARED]]) {
    const st = await face("/panel/state", { principal: p });
    const ids = (st.json().tickets ?? []).map((t) => t.id);
    ok(ids.includes(tA.ticketId) && ids.includes(tB.ticketId), `④${label} 看全量(甲+乙都在):${JSON.stringify(ids)}`);
    ok(Array.isArray(st.json().agents), `④${label} 带子 agent 名册面`);
    const trend = st.json().budgetTrend ?? [];
    ok(trend.some((r) => r.user === "alice") && trend.some((r) => r.user === "bob"), `④${label} trend 含两人账:${JSON.stringify(trend)}`);
  }
  const aud = await face(`/panel/audit?ticket=${tB.ticketId}`, { principal: ROOT });
  ok(aud.status === 200, `④管理档导他人票审计=200(got ${aud.status})`);
  const drift = await face(`/panel/drift?ticket=${tB.ticketId}`, { principal: ROOT });
  ok(drift.status === 200 || drift.status === 404, `④管理档漂移面放行(无快照=404,不是 403;got ${drift.status})`);
  const reg = await face("/panel/registry", { principal: ROOT });
  ok(reg.status === 200, `④管理档注册盘点=200(got ${reg.status})`);
}

// ---- ⑤ 身份管理写面:非管理档 403 且零副作用 ----
{
  const before = Object.keys(readPrincipals(home)).length;
  const tok = await daemon("/v1/admin/tokens", { method: "POST", body: JSON.stringify({ action: "issue", who: "mallory", scope: "chat" }), principal: ALICE });
  ok(tok.status === 403, `⑤非管理档发票=403(got ${tok.status})`);
  ok(Object.keys(readPrincipals(home)).length === before, "⑤403 零副作用:principals.json 未多一行");
  const grants = await daemon("/v1/admin/grants", { method: "POST", body: JSON.stringify({ action: "list" }), principal: ALICE });
  ok(grants.status === 403, `⑤非管理档改 grants=403(got ${grants.status})`);
  const ident = await daemon("/v1/admin/identity", { method: "POST", body: JSON.stringify({ op: "list" }), principal: ALICE });
  ok(ident.status === 403, `⑤非管理档动 identity/person=403(got ${ident.status})`);
  // #259 新增的两条写口同属身份管理面:建成员与改角色都不许从非管理档发起,且零副作用。
  const mkPerson = await daemon("/v1/admin/identity", { method: "POST", body: JSON.stringify({ op: "person", person: "mallory", role: "admin" }), principal: ALICE });
  ok(mkPerson.status === 403 && !engine.persons().some((p) => p.id === "mallory"), `⑤非管理档建成员=403 且没凭空多出档案(got ${mkPerson.status})`);
  const beforeRole = engine.persons().find((p) => p.id === "alice")?.role;
  const setRole = await daemon("/v1/admin/identity", { method: "POST", body: JSON.stringify({ op: "role", person: "alice", role: "user" }), principal: ALICE });
  ok(setRole.status === 403 && engine.persons().find((p) => p.id === "alice")?.role === beforeRole, `⑤非管理档改角色=403 且档位没被改动(got ${setRole.status})`);
  const cancel = await daemon("/v1/chat/cancel", { method: "POST", body: JSON.stringify({ session: "webapp:x" }), principal: ANON });
  ok(cancel.status === 403, `⑤匿名掐他人回合=403(got ${cancel.status})`);

  const admin = await daemon("/v1/admin/tokens", { method: "POST", body: JSON.stringify({ action: "issue", who: "mallory", scope: "chat" }), principal: ROOT });
  ok(admin.status === 201 && Object.keys(readPrincipals(home)).length === before + 1, `⑤对照:管理档同一口=201 且真落库(got ${admin.status})`);
}

// ---- ⑥ 按人委托写(perm:op.person:<id>):写判定与读判定各答一次 ----
// 需求 ② 的「可管理的管理员」= 查看(读,#253)+ 管理(写,这里)。两者混成一个权限项就会让
// 「只读观察员」和「可动手的人」不可分档,所以这里验的是:给了读不等于给了写,给了写也只给到那一个人。
{
  const grants = () => new Grants(engine.db, { truth: { path: join(home, "config", "grants.json") } });
  const MALLORY = { user: "mallory", scope: "chat" };
  const reply = (body, principal) => daemon("/v1/triage/reply", { method: "POST", body: JSON.stringify(body), principal });
  const tC = engine.submit({ text: "丙的活(丙=carol)", trigger: "@local/webapp/carol", consumer: "carol" });

  ok(!operableTo(mockReq("GET", undefined, ALICE), "bob", grants()), "⑥空授权清单 = 没有写委托(默认关闭不靠档位兜底)");
  ok(!operableTo(mockReq("GET", undefined, ALICE), "bob", undefined), "⑥不递授权快照 = 查不到写委托(与 viewScopeOf 同口径)");
  ok(!operableTo(mockReq(), "bob", grants()), "⑥无身份 = 查不到写委托(权限项挂在具名主体上)");
  ok((await reply({ ticket_id: tB.ticketId, choice: "继续" }, ALICE)).status === 403, "⑥没有委托 ⇒ 动不了他人的票");

  // 只持委托**只读**:读面放开了,写面仍关着 —— 两条判定互不蕴含。
  grants().grant("person:alice", "perm:read.person:bob", "read", "测试委托", { by: "root" });
  ok(!operableTo(mockReq("GET", undefined, ALICE), "bob", grants()), "⑥只持 perm:read.person:<id> 只许读,不给写");
  ok((await reply({ ticket_id: tB.ticketId, choice: "继续" }, ALICE)).status === 403, "⑥只持委托只读 ⇒ 写面仍 403(有读 ≠ 有写)");

  // 加持委托**写**:写面放开,而且只放开 bob 的票。
  grants().grant("person:alice", "perm:op.person:bob", "use", "测试委托", { by: "root" });
  ok(operableTo(mockReq("GET", undefined, ALICE), "bob", grants()), "⑥加持 perm:op.person:bob ⇒ 写委托成立");
  const opened = await reply({ ticket_id: tB.ticketId, choice: "继续" }, ALICE);
  ok(opened.status !== 403, `⑥持有写委托后写面不再 403(got ${opened.status})`);
  ok((await reply({ ticket_id: tC.ticketId, choice: "继续" }, ALICE)).status === 403, "⑥写委托不越到第三人的票(丙的票仍 403)");

  // 撤销即时收回:每请求现算,不给缓存留口子。
  grants().revoke("person:alice", "perm:op.person:bob");
  ok(!operableTo(mockReq("GET", undefined, ALICE), "bob", grants()), "⑥撤销后立刻不再持有写委托");
  ok((await reply({ ticket_id: tB.ticketId, choice: "继续" }, ALICE)).status === 403, "⑥撤销后下一个请求就 403");

  // 档位阈值:挂在 perm:op.person:<id> 上的 read 档不算写委托 —— 那条权限项答的是「动得了手吗」,
  // read 档没回答这个问题(它答的是「看得了账」,那条走 perm:read.person:<id>)。
  grants().grant("person:mallory", "perm:op.person:bob", "read", "档位给错了");
  ok(!operableTo(mockReq("GET", undefined, MALLORY), "bob", grants()), "⑥op 权限项只给到 read 档 ⇒ 仍不算写委托");
  grants().revoke("person:mallory", "perm:op.person:bob");

  // 通配态不给:`*` 资源行解锁的是「全部权限项」,在这里也不算写委托(否则「对所有人的票都能动手」可授予)。
  grants().grant("person:mallory", "*", "use", "默认放行基线");
  ok(!operableTo(mockReq("GET", undefined, MALLORY), "bob", grants()), `⑥\`*\` 通配行不算写委托:${JSON.stringify(operableTo(mockReq("GET", undefined, MALLORY), "bob", grants()))}`);
  ok(new Grants(engine.db).dangling().length === 0, "⑥perm:op.person:<id> 与 `*` 都不算悬空(都不在扫描面里)");
}

engine.db.$client.close();
rmSync(home, { recursive: true, force: true });
if (fails) {
  console.error(`access-test: ${fails} 处失败`);
  process.exit(1);
}
console.log("access-test: 全部通过");
