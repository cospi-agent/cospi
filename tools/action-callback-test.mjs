// issue#131 actionRef 回执链端到端验收(真 webapp 渠道:plugins/webapp.ts 的 channel() + api.channel + onWorkerReport):
//   ① 重复 once_key 幂等(组合唯一 (once_key, action_type) 复用原行)+ 单连接 20 路并发 Promise.all 同一引用 → 恰 1 条落账;
//   ② 过期(注入 expires_ts 已过 / sweepActionRefs 收口后)→ 引用闸返 null 且 action.error 域事件可查;
//   ③ 点一次后 count>=max_uses 自动失效(max_uses=2:第 3 条回执不再建票);
//   ④ 真 webapp channel:live 卡 upsert 不回归(onWorkerReport 并入同 sessionKey)+ 群隔离脱敏在回执链上同样生效。
// 空库跑绿:自建 freshEngine(临时目录,不共享库、不依赖预置 usage_ledger 历史);全程无真 LLM。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request, Agent } from "node:http";
import { Engine } from "../packages/core/src/index.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";

let fails = 0;
const ok = (cond, msg) => {
  if (cond) console.log(`ok   ${msg}`);
  else {
    console.error(`FAIL ${msg}`);
    fails++;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dir = mkdtempSync(join(tmpdir(), "actcb-"));
// 空库:各引擎独立 stateDir(仿 trigger-window-test 的 freshEngine 模式;断言不看预置历史)
const freshEngine = (name) => new Engine(join(dir, name));
const engine = freshEngine("e1"); // 回执链主库(webapp 渠道挂这里)
const engine2 = freshEngine("e2"); // 另一套库:跨库引用照拒(不串账)

const httpReg = new PluginHttpRegistry();
let chatCalls = 0; // 进模型的次数(带 ref 的回执不应进对话口)
const srv = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/v1/chat") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      chatCalls++;
      const parsed = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ reply: `pong:${parsed.message}`, tickets: [] }));
    });
    return;
  }
  void Promise.resolve(httpReg.handle(req, res, url)).then((handled) => {
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

// 真 ChannelManager:refs 直传真 Engine(#131 引用反查+建票与 daemon 同路)
const channels = new ChannelManager({
  baseUrl: `${base}/v1`,
  db: engine.db,
  emit: (type, subject, data) => engine.emit(type, subject, data),
  refs: engine,
  nodeId: engine.nodeId,
});

const stateOk = join(dir, "state-ok");
mkdirSync(stateOk, { recursive: true });
const webappModule = join(process.cwd(), "plugins/webapp.ts");
writeFileSync(
  join(stateOk, "plugins.json"),
  JSON.stringify([{ module: webappModule, name: "webapp", enabled: true, permissions: ["channel", "http"], config: { user: "webuser" } }]),
);
const host = PluginHost.fromConfig({ stateDir: stateOk, engine, channels, http: httpReg });
await host.start();

// SSE 帧读取器(同 webapp-channel-test:真 HTTP 流,不看内部状态)
function frameReader(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  return async (wantKind, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rest = deadline - Date.now();
      if (rest <= 0) throw new Error(`SSE 帧 ${wantKind} 超时,已收:${buf}`);
      const m = /data: (.*)\n\n/.exec(buf);
      if (m) {
        buf = buf.slice(m.index + m[0].length);
        const j = JSON.parse(m[1]);
        if (wantKind === "*" || j.kind === wantKind) return j;
        continue;
      }
      const { value, done } = await Promise.race([reader.read(), new Promise((_, rej) => setTimeout(() => rej(new Error("read timeout")), rest))]);
      if (done) throw new Error("SSE 提前结束");
      buf += dec.decode(value, { stream: true });
    }
  };
}

const ac = new AbortController();
const sse = await fetch(`${base}/v1/plugin/webapp/events?session=tab1`, { signal: ac.signal });
ok(sse.status === 200, "真实 webapp SSE 建立(200)");
const next = frameReader(sse);
const hello = await next("hello");
ok(hello.kind === "hello" && hello.target === "tab1", "SSE hello 携带 target");

// 单连接(keep-alive,maxSockets:1):20 路并发挤同一条 TCP 连接
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
let conns = 0;
srv.on("connection", () => conns++);
const postInbound = (payload) =>
  new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = request(
      { host: "127.0.0.1", port: srv.address().port, path: "/v1/plugin/webapp/inbound", method: "POST", agent, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode, body: b }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });

/** 库面只读探针(空库起跑:只数本次真的落了什么)。 */
const q = (eng, sql, ...p) => eng.db.$client.prepare(sql).get(...p);
const qa = (eng, sql, ...p) => eng.db.$client.prepare(sql).all(...p);
const refRow = (eng, ref) => q(eng, "SELECT state, count, max_uses, used_by, error, expires_ts FROM exec_action_ref WHERE action_ref = ?", ref) ?? null;
const ticketsOf = (eng) => q(eng, "SELECT COUNT(*) AS n FROM ticket").n;
const ledgerRows = (eng, ref) => qa(eng, "SELECT ticket, assignment, purpose, format, cost, transport, gw_request_id FROM usage_ledger WHERE gw_request_id = ?", `aref:${ref}`).length;
// #154:审计事件载荷不再带可反查的 `ref` 键——按 subject(`actionRef:<ref>`)取,与 auditBundle 同一口径。
const actionEvents = (eng, type, ref) =>
  qa(eng, "SELECT data FROM domain_events WHERE type = ? AND subject = ?", type, `actionRef:${ref}`)
    .map((r) => JSON.parse(r.data));
const waitFor = async (cond, timeoutMs = 4000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return true;
    await sleep(10);
  }
  return cond();
};

// ───────────────────────── ① 重复 once_key 幂等 + 单连接 20 路并发恰好一次落账 ─────────────────────────
const r1 = engine.createActionRef({ actionType: "approval", onceKey: "approval:t1:approve", kind: "report", sessionKey: "web:tab1", maxUses: 1 });
const r1dup = engine.createActionRef({ actionType: "approval", onceKey: "approval:t1:approve", kind: "report", sessionKey: "web:tab1", maxUses: 1 });
ok(r1dup.deduped === true && r1dup.actionRef === r1.actionRef, "重复 once_key 铸造复用原行(deduped=true,同 ref)");
ok(q(engine, "SELECT COUNT(*) AS n FROM exec_action_ref WHERE once_key = ? AND action_type = ?", "approval:t1:approve", "approval").n === 1, "(once_key, action_type) 组合唯一:引用表恰 1 行");
const before1 = ticketsOf(engine);
const conns0 = conns;
const flood = await Promise.all(Array.from({ length: 20 }, () => postInbound({ session: "tab1", text: "批准执行", ref: r1.actionRef })));
ok(flood.every((f) => f.status === 202), `20 路并发入站均获 202 受理(实际 ${flood.map((f) => f.status).join(",")})`);
const settled1 = await waitFor(() => actionEvents(engine, "action.error", r1.actionRef).length >= 19 && refRow(engine, r1.actionRef)?.count === 1);
ok(settled1, "20 路回执收口(1 通过 + 19 拒)");
ok(conns - conns0 === 1, `20 路并发复用单连接(TCP 连接数=${conns - conns0})`);
const row1 = refRow(engine, r1.actionRef);
ok(row1?.state === "consumed" && row1?.count === 1 && row1?.max_uses === 1, `点一次后自动失效(state=${row1?.state},count=${row1?.count}/1)`);
ok(row1?.used_by === "web:tab1:webuser", `used_by 落消费面+用户(${row1?.used_by})`);
ok(ticketsOf(engine) - before1 === 1, `20 路并发只建 1 张票(实得 ${ticketsOf(engine) - before1} 张)`);
ok(ledgerRows(engine, r1.actionRef) === 1, `20 路并发只 1 条落账(usage_ledger 引用账 ${ledgerRows(engine, r1.actionRef)} 行)`);
ok(chatCalls === 0, `带 ref 的回执不进模型(/v1/chat 调用数=${chatCalls})`);
const ev1 = actionEvents(engine, "action.confirm", r1.actionRef);
ok(ev1.length === 1 && ev1[0].consumed === 1, `action.confirm 恰 1 条(consumed=${ev1[0]?.consumed})`);
// 20 条回执的渠道回执帧(1 受理 + 19 拒收)全落 SSE 且显式可见
const msgFrames = [];
for (let i = 0; i < 20; i++) msgFrames.push((await next("message")).text ?? "");
ok(msgFrames.filter((t) => t.includes("回执已受理")).length === 1 && msgFrames.filter((t) => t.includes("回执拒收")).length === 19, `渠道回执面:1×受理 + 19×拒收(实得 受理${msgFrames.filter((t) => t.includes("回执已受理")).length}/拒收${msgFrames.filter((t) => t.includes("回执拒收")).length})`);
const errs1 = actionEvents(engine, "action.error", r1.actionRef);
ok(errs1.length === 19 && errs1.every((e) => e.kind === "already_consumed"), `19 条拒全部留 action.error(kind=${[...new Set(errs1.map((e) => e.kind))].join("/")})`);
// 归属面:新票/派遗记了引用 → auditBundle 能反查到这条回执
const t1 = q(engine, "SELECT id, action_ref FROM ticket ORDER BY created_ts DESC, id DESC LIMIT 1");
const asg1 = q(engine, "SELECT id, action_ref FROM assignment WHERE ticket_id = ?", t1.id);
ok(t1.action_ref === r1.actionRef && asg1?.action_ref === r1.actionRef, "票面/派遣归属记了 actionRef(ticket.action_ref=assignment.action_ref=ref)");
const bundle = engine.auditBundle(t1.id);
ok(bundle.action_events.some((e) => e.type === "action.confirm") && bundle.action_events.filter((e) => e.type === "action.error").length === 19, `auditBundle('ticket:<id>') 反查到该回执(action_events=${bundle.action_events.length} 条)`);

// ───────────────────────── ② 过期 → 引用闸拒 + action.error 审计 ─────────────────────────
const r2 = engine.createActionRef({ actionType: "approval", onceKey: "approval:t2:approve", kind: "report", sessionKey: "web:tab1", ttlMs: 15 });
await sleep(30);
ok(engine.consumeActionRef({ ref: r2.actionRef, channel: "cli", userId: "bob" }) === null, "expires_ts 已过:consumeActionRef 返回 null");
ok(actionEvents(engine, "action.error", r2.actionRef).some((e) => e.kind === "expired"), "过期拒留 action.error(kind=expired)");
const before2 = ticketsOf(engine);
// 走真 webapp 入站:过期引用 → 不建票、不进模型
await postInbound({ session: "tab1", text: "过期点击", ref: r2.actionRef });
const settled2 = await waitFor(() => actionEvents(engine, "action.error", r2.actionRef).length >= 2);
ok(settled2, "过期回执经 webapp 入站被拒并二次留痕");
ok(ticketsOf(engine) - before2 === 0 && chatCalls === 0, "过期回执不建票、不进模型");
const refMsg = await next("message");
ok(typeof refMsg.text === "string" && refMsg.text.includes("回执拒收") && refMsg.text.includes("过期"), `渠道面收到显式拒收(SSE message:${refMsg.text?.slice(0, 40)}…)`);
// sweep 收口后同样拒
const swept = engine.sweepActionRefs();
ok(swept.expired >= 1 && refRow(engine, r2.actionRef)?.state === "failed" && refRow(engine, r2.actionRef)?.error === "expired", `sweepActionRefs 收口过期引用(failed/error=expired,expired=${swept.expired})`);
const before2b = ticketsOf(engine);
await postInbound({ session: "tab1", text: "sweep 后再点", ref: r2.actionRef });
const settled2b = await waitFor(() => actionEvents(engine, "action.error", r2.actionRef).length >= 3);
ok(settled2b && ticketsOf(engine) - before2b === 0, "sweep 收口后的引用再回执:拒、不建票");
await next("message");

// ───────────────────────── ③ count>=max_uses 自动失效(第 3 条回执不再建票) ─────────────────────────
const r3 = engine.createActionRef({ actionType: "exec", onceKey: "exec:t3:cmd1", kind: "report", sessionKey: "web:tab1", maxUses: 2 });
const before3 = ticketsOf(engine);
await postInbound({ session: "tab1", text: "第一次", ref: r3.actionRef });
ok(await waitFor(() => refRow(engine, r3.actionRef)?.count === 1), "第 1 条回执消费成功(count=1)");
ok(refRow(engine, r3.actionRef)?.state === "open", "max_uses=2:第 1 条后仍 open");
await postInbound({ session: "tab1", text: "第二次", ref: r3.actionRef });
ok(await waitFor(() => refRow(engine, r3.actionRef)?.count === 2), "第 2 条回执消费成功(count=2)");
ok(refRow(engine, r3.actionRef)?.state === "consumed", "用满 max_uses 自动转 consumed(自动失效)");
await postInbound({ session: "tab1", text: "第三次", ref: r3.actionRef });
ok(await waitFor(() => actionEvents(engine, "action.error", r3.actionRef).length === 1), "第 3 条回执被拒并留 action.error");
ok(ticketsOf(engine) - before3 === 2, `第 3 条回执不再建票(建票数=${ticketsOf(engine) - before3},期望 2)`);
ok(ledgerRows(engine, r3.actionRef) === 2, `落账 2 条(与 max_uses 对齐,实际 ${ledgerRows(engine, r3.actionRef)})`);
const msg3 = [];
for (let i = 0; i < 3; i++) msg3.push((await next("message")).text ?? "");
ok(msg3.filter((t) => t.includes("回执已受理")).length === 2 && msg3.filter((t) => t.includes("回执拒收")).length === 1, `max_uses=2 渠道面:2×受理 + 1×拒收(实得 ${msg3.map((t) => (t.includes("受理") ? "受理" : "拒收")).join(",")})`);
// 跨库引用照拒:另一套库(engine2)铸的引用在本库回执 = 查无此引用(不串账)
const rCross = engine2.createActionRef({ actionType: "approval", onceKey: "approval:cross:x", sessionKey: "web:tab1" });
const before3b = ticketsOf(engine);
await postInbound({ session: "tab1", text: "跨库引用", ref: rCross.actionRef });
ok(await waitFor(() => actionEvents(engine, "action.error", rCross.actionRef).some((e) => e.kind === "unknown_ref")), "跨库引用在回执面被拒(unknown_ref,不串账)");
ok(ticketsOf(engine) - before3b === 0 && engine2.getActionRef(rCross.actionRef).count === 0, "跨库回执不建票、不扣另一套库的引用计数");
await next("message");

// ───────────────────────── ④ 真 webapp channel:live 卡 upsert 不回归 + 群隔离脱敏 ─────────────────────────
// (a) live 卡:notify 报告帧 + worker-report 并入同 sessionKey 的 live 文档(整份替换帧,不新开卡)
// issue#321:notify 面按 origin_trigger→trigger_msg.channel 反查投递地址(票面 channel 键已退场)⇒ 用真票,手拼旧形票对象解析不出地址。
const liveTicket = engine.submit({ text: "跑个数", trigger: "@local/web/webuser", replyTo: "web:tab1" });
engine.db.$client.prepare("UPDATE ticket SET report='结果是 42', stage='ready' WHERE id=?").run(liveTicket.ticketId);
await channels.notify(engine.getTicket(liveTicket.ticketId), "asg_live");
const rep = await next("doc.replace");
ok(rep.doc?.final === true && rep.doc.sessionKey === "web:tab1" && rep.doc.blocks.some((b) => b.type === "Text" && b.text.includes("结果是 42")), "webapp notify → doc.replace 报告帧(含结果正文)");
engine.emit("worker-report", `ticket:${liveTicket.ticketId}`, { ticketId: liveTicket.ticketId, assignmentId: "asg_live", sessionKey: "web:tab1", ok: true, body: "并入 live 卡的增量报告" });
const merged = await next("doc.replace");
ok(merged.doc.sessionKey === "web:tab1" && merged.doc.blocks.some((b) => b.type === "Text" && b.text === "并入 live 卡的增量报告"), "onWorkerReport 并入同 sessionKey live 文档(整份替换,不回归)");
ok(merged.doc.docId === rep.doc.docId, `并入后仍是同一张 live 卡(docId=${merged.doc.docId})`);

// (a2) 投递面带引用:ref 取不到 = 交互面不可用 → 另发 action.error(kind=ref_unavailable,#142 不再借道三因词表)+ 回退纯文本(内容不丢)
const badRef = "aref_111111111111111111111111";
const degBefore = q(engine, "SELECT COUNT(*) AS n FROM domain_events WHERE type = 'output.degraded'").n;
await channels.deliverOutput("web", "tab1", { version: 1, format: "brief", docId: "d_refbad", sessionKey: "web:tab1", blocks: [{ type: "Text", id: "t-body", text: "引用不可达时的降级正文" }], final: true }, { sessionKey: "web:tab1", ref: badRef });
const degAfter = q(engine, "SELECT COUNT(*) AS n FROM domain_events WHERE type = 'output.degraded'").n;
ok(degAfter === degBefore, `投递面 ref 取不到不虚报降级:output.degraded ${degBefore}→${degAfter}(三因统计不被无关场景污染)`);
const refErr = qa(engine, "SELECT data FROM domain_events WHERE type = 'action.error' ORDER BY id DESC LIMIT 1")[0];
ok(!!refErr && JSON.parse(refErr.data).kind === "ref_unavailable", `引用不可用改落 action.error(kind=${refErr ? JSON.parse(refErr.data).kind : "无"})——非静默,但不进三因词表`);
const fbMsg = await next("message");
ok(fbMsg.text === "引用不可达时的降级正文", `引用不可用仍回退纯文本投递(SSE message:${fbMsg.text})`);

// (b) 群隔离脱敏:非 public 群票只发摘要,摘要与全文都不得出现在跨群面
const groupSends = new Map(); // target → 收到的文本数组
channels.register({
  name: "im",
  manifest_version: 2,
  send: async (target, output) => {
    const text = typeof output === "string" ? output : output.blocks.map((b) => (b.type === "Text" ? b.text : "")).join("\n");
    if (!groupSends.has(target)) groupSends.set(target, []);
    groupSends.get(target).push(text);
  },
  resolveTarget: (t) => ({ kind: "group", id: t }),
  capabilities: ["dm", "group"],
});
const grpTicket = engine.submit({ text: "内部报告", trigger: "@local/im/webuser", replyTo: "im:g1", public: false });
engine.db.$client.prepare("UPDATE ticket SET report='机密全文-不应出群', stage='ready' WHERE id=?").run(grpTicket.ticketId);
await channels.notify(engine.getTicket(grpTicket.ticketId), "asg_grp");
const g1 = groupSends.get("g1") ?? [];
const g2 = groupSends.get("g2") ?? [];
ok(g1.length === 1 && g1[0].includes("已完成") && !g1[0].includes("机密全文-不应出群"), "非 public 群票只发摘要(不含全文)");
ok(g2.length === 0 && !g2.join("").includes("已完成") && !g2.join("").includes("机密全文"), "跨群面(g2)既无摘要也无全文");
// public 群票才发全文(同一条投递链)
const pubTicket = engine.submit({ text: "公开报告", trigger: "@local/im/webuser", replyTo: "im:g1", public: true });
engine.db.$client.prepare("UPDATE ticket SET report='公开全文可以出群', stage='ready' WHERE id=?").run(pubTicket.ticketId);
await channels.notify(engine.getTicket(pubTicket.ticketId), "asg_grp2");
const g1b = groupSends.get("g1") ?? [];
ok(g1b.length === 2 && g1b[1].includes("公开全文可以出群"), "public 群票发全文(对照)");
const g2b = groupSends.get("g2") ?? [];
ok(g2b.length === 0, "public 群票也不串到别的群(g2 仍为空)");

// ───────────────────────── ⑤ 事件面(Subscriptions.dispatch):带 ref 的事件过同一条引用闸 ─────────────────────────
const hooksDir = join(dir, "hooks");
const hookDir = join(hooksDir, "receipt-hook");
mkdirSync(hookDir, { recursive: true });
writeFileSync(
  join(hookDir, "HOOK.md"),
  `---\nname: receipt-hook\ndescription: "test hook"\nmetadata: { "openclaw": { "events": ["cospi:reply"] } }\npermissions: submit\n---\n# receipt-hook\n`,
);
writeFileSync(
  join(hookDir, "handler.js"),
  `export default (ev, ctx) => {
  globalThis.__hookHits.push(ev.context.ref);
  const r = ctx.submit({ text: "回执:" + ev.context.ref, channel: "web:tab1", user: "alice", actionRef: ev.context.ref });
  globalThis.__hookTickets.push(r.ticketId);
};
`,
);
globalThis.__hookHits = [];
globalThis.__hookTickets = [];
const { Subscriptions } = await import("../packages/core/src/index.ts");
const subs = new Subscriptions({ dirs: [hooksDir], config: {}, engine });
ok(subs.load() === 1, "事件面:订阅发现 1 个(cospi:reply)");
const evtOf = (ref) => ({ type: "cospi", action: "reply", source: "domain", sessionKey: "web:tab1", context: { ref, user: "alice" }, timestamp: new Date(), messages: [] });
const r6 = engine.createActionRef({ actionType: "reply-ack", onceKey: "reply:t6:ack", kind: "report", sessionKey: "web:tab1", maxUses: 1 });
const before6 = ticketsOf(engine);
const hit1 = await subs.dispatch(evtOf(r6.actionRef));
ok(hit1 === 1 && globalThis.__hookHits.length === 1, "事件面:可用引用 → 派发 1 个订阅");
ok(await waitFor(() => globalThis.__hookTickets.length === 1), "事件面:handler 建票成功");
const t6 = q(engine, "SELECT id, action_ref FROM ticket WHERE action_ref = ?", r6.actionRef);
ok(t6?.action_ref === r6.actionRef && ticketsOf(engine) - before6 === 1, "事件面:建票并记了 actionRef 归属(同一条引用闸)");
ok(engine.auditBundle(t6.id).action_events.some((e) => e.type === "action.confirm"), "事件面:auditBundle 反查到回执(action.confirm)");
const hit2 = await subs.dispatch(evtOf(r6.actionRef));
ok(hit2 === 0 && globalThis.__hookHits.length === 1, "事件面:重放同一引用 → 不派发(不建票、不进模型)");
ok(ticketsOf(engine) - before6 === 1, "事件面:重放不新增票");
ok(actionEvents(engine, "action.error", r6.actionRef).some((e) => e.kind === "already_consumed"), "事件面:重放拒留 action.error(already_consumed)");
const hit3 = await subs.dispatch(evtOf("aref_000000000000000000000000"));
ok(hit3 === 0 && actionEvents(engine, "action.error", "aref_000000000000000000000000").some((e) => e.kind === "unknown_ref"), "事件面:查无此引用 → 不派发 + action.error(unknown_ref)");
subs.stop();

// ───────────────────────── ⑥ #154:引擎自己的 action.* 审计事件不得被引用闸再消费(订阅面收得到、配额不被吃、无自激链) ─────────────────────────
{
  const watchDir = join(hooksDir, "action-watch");
  mkdirSync(watchDir, { recursive: true });
  writeFileSync(
    join(watchDir, "HOOK.md"),
    `---\nname: action-watch\ndescription: "watch action events"\nmetadata: { "openclaw": { "events": ["cospi:action.confirm", "cospi:action.error"] } }\npermissions: events\n---\n# action-watch\n`,
  );
  writeFileSync(
    join(watchDir, "handler.js"),
    `export default (ev) => { globalThis.__actionSeen.push({ action: ev.action, ref: ev.context.ref, consumed: ev.context.consumed }); };`,
  );
  globalThis.__actionSeen = [];
  const busSubs = new Subscriptions({ dirs: [hooksDir], config: {}, engine, bus: engine.bus });
  ok(busSubs.load() === 2, `#154 总线订阅发现 2 个(receipt-hook + action-watch)`);
  const r7 = engine.createActionRef({ actionType: "approval", onceKey: "approval:t7:approve", kind: "report", maxUses: 2 });
  const c1 = engine.consumeActionRef({ ref: r7.actionRef, channel: "web", userId: "alice" });
  await waitFor(() => globalThis.__actionSeen.some((e) => e.action === "action.confirm"));
  await sleep(60);
  const row1 = engine.getActionRef(r7.actionRef);
  ok(!!c1 && row1.count === 1 && row1.state === "open", `#154 一次真人点击只烧一格(maxUses=2 → count=${row1.count},state=${row1.state})`);
  ok(
    globalThis.__actionSeen.some((e) => e.action === "action.confirm" && e.consumed === 1) && globalThis.__actionSeen.every((e) => e.ref === undefined),
    `#154 action.confirm 真派发到订阅面且载荷不再带 ref 键(实得 ${JSON.stringify(globalThis.__actionSeen)})`,
  );
  const c2 = engine.consumeActionRef({ ref: r7.actionRef, channel: "web", userId: "bob" });
  await sleep(80);
  const row2 = engine.getActionRef(r7.actionRef);
  ok(!!c2 && row2.count === 2 && row2.state === "consumed", `#154 第二个人点得动(2/2 用满才 consumed:count=${row2.count},state=${row2.state})`);
  const errs7 = actionEvents(engine, "action.error", r7.actionRef);
  ok(errs7.length === 0, `#154 无自激链:该引用名下 action.error 0 条(实得 ${errs7.length})`);
  const confirms7 = globalThis.__actionSeen.filter((e) => e.action === "action.confirm").length;
  ok(confirms7 === 2, `#154 两次点击 → 订阅面恰收 2 条 action.confirm(实得 ${confirms7})`);
  busSubs.stop();
}

// 正常入站(不带 ref)不回归:仍进 /chat(模型)
await postInbound({ session: "tab1", text: "hi" });
ok(await waitFor(() => chatCalls === 1), `不带 ref 的普通入站照常进 /v1/chat(调用数=${chatCalls})`);
const normalReply = await next("message");
ok(normalReply.text === "pong:hi", `普通入站回复照常落 SSE(${normalReply.text})`);

// 收尾
ac.abort();
await host.stop();
srv.close();
try {
  rmSync(dir, { recursive: true, force: true });
} catch {
  /* 只读清理失败不影响断言 */
}
console.log(fails ? `action-callback-test: ${fails} 处失败` : "action-callback-test: OK");
if (fails) process.exit(1);
