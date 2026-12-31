// issue#84 面板 UX 验收(自含、确定性、ok() 计分;不跑全仓套,不动 ci.yml):
//   ① terms.json 与 <Term id> 挂载点双向覆盖:每个术语有挂载、每个挂载存在术语;stage 词面与 STAGE_LABEL 同源(不出现第二套说法);
//   ② 每个已知截断点(事件 data / verdict / report_preview / drift diff / 审计行 / 文件列表>20)都有查看器接线;
//   ③ 日志 Tab 请求路径与契约为准:GET /v1/admin/logs/tail?limit=&offset=,{path,lines,totalLines,nextOffset,eof,windowed};
//      客户端扫源 + adminRouter 真链(admin 门 403、offset 游标、文件缺失 200 空窗);
//   ④ §6 终态回溯:焦点区「失败」灯直达终态过滤态;/panel/history 检索(库内票行 ∪ GC 归档,按 id/时间/状态)+ 归档补丁全文;
//   ⑤ §7 注册盘点:cron/trigger/hook/channel 四类在面板可见、与 plugins Tab 互链;/panel/registry 真链(含 transport 派生值);
//   ⑥ 查看器端点真链:/panel/report {ticket,text}、/panel/drift {ticket,diff,files}(200/403/404 契约)+ /panel/events?since= 游标页。
//   8 issue#241 票树与耗时两列:/panel/tree 父子链契约(200 {ticket,root,depth,members,truncated} · 403 foreign · 404 {error} · 非 full 只见本人票)
//      + /panel/state 快照的 7d 成本走势列与逐 stage 耗时列确有读者(面板挂卡,不是只有类型声明)。
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine, setPrincipal, schema, eq, resolveRuntime, LocalAssetStore } from "../packages/core/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import { STAGE_LABEL, buildFileTree, countFiles, flattenTree } from "../packages/webview/ui/src/api.ts";
import { renderMarkdown } from "../packages/webview/ui/src/lib/markdown.ts";
import { buildState } from "../packages/webview/src/state.ts";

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

// ---------- 源码收集(扫点用) ----------
function collect(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) collect(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}
const uiFiles = collect(UI_SRC);
const uiText = new Map(uiFiles.map((f) => [f, readFileSync(f, "utf8")]));
const uiAll = [...uiText.values()].join("\n");
const appText = uiText.get(join(UI_SRC, "App.tsx")) ?? "";
const apiText = uiText.get(join(UI_SRC, "api.ts")) ?? "";
const dialogText = uiText.get(join(UI_SRC, "components/detail-dialog.tsx")) ?? "";
const logsText = uiText.get(join(UI_SRC, "logs.tsx")) ?? "";

// ---------- ① terms.json ↔ <Term id> 双向覆盖 ----------
console.log("① 术语表单一真源:terms.json ↔ <Term id> 挂载点双向覆盖");
{
  const terms = JSON.parse(readFileSync(join(UI_SRC, "terms.json"), "utf8"));
  const ids = new Set();
  for (const t of terms) {
    ok(typeof t.id === "string" && /^[a-z0-9][a-z0-9:_-]*$/.test(t.id), `词条 id 合法:${t.id}`);
    ok(!ids.has(t.id), `词条 id 不重复:${t.id}`);
    ids.add(t.id);
    ok(typeof t.term === "string" && t.term.length > 0, `词条词面非空:${t.id}`);
    ok(typeof t.one === "string" && t.one.length > 0, `词条一句话解释非空:${t.id}`);
    ok(Array.isArray(t.where) && t.where.length > 0, `词条标注挂载面:${t.id}`);
  }
  ok(terms.length >= 20, `术语表 ≥ 20 条(实有 ${terms.length})`);

  // 挂载点:① 字面量 <Term id="X">;② 间接 <Term id={MAP[...]}>,MAP 对象字面量的取值即挂载 id。
  const mountIds = new Set();
  const mapNames = new Set();
  for (const text of uiText.values()) {
    for (const m of text.matchAll(/<Term\b[^>]*?\bid=["']([A-Za-z0-9:_-]+)["']/gs)) mountIds.add(m[1]);
    for (const m of text.matchAll(/<Term\b[^>]*?\bid=\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*[[.({]/gs)) mapNames.add(m[1]);
  }
  for (const name of mapNames) {
    const mapRe = new RegExp(`(?:export )?const ${name}[^=]*=\\s*\\{([^}]*)\\}`, "s");
    let found = false;
    for (const text of uiText.values()) {
      const body = mapRe.exec(text)?.[1];
      if (body === undefined) continue;
      found = true;
      for (const v of body.matchAll(/["']([A-Za-z0-9:_-]+)["']/g)) mountIds.add(v[1]);
    }
    ok(found, `间接挂载映射 ${name} 在 ui/src 有定义`);
  }

  for (const id of ids) ok(mountIds.has(id), `每个术语有挂载:${id}`);
  for (const id of mountIds) ok(ids.has(id), `每个挂载存在术语:${id}`);

  // 不出现第二套说法:stage 词面与 api.ts STAGE_LABEL 同源(改动必须两处一致)。
  for (const [s, label] of Object.entries(STAGE_LABEL)) {
    const term = terms.find((t) => t.id === `stage-${s}`);
    ok(!!term && term.term === label, `stage 词面同源:${s} = "${label}"`);
  }
}

// ---------- ② 已知截断点全部接查看器 ----------
console.log("② 六个已知截断点的查看器接线");
{
  // kind → 截断点(每点一处 kind: "…" 的查看器打开调用;onOpenViewer/setViewer 同一查看器入口)
  const points = {
    "event-data": "事件 data 列",
    "trigger-verdict": "verdict 列",
    report: "report_preview",
    "drift-diff": "drift diff",
    "audit-line": "审计行",
    "drift-files": "文件列表>20",
  };
  for (const [kind, label] of Object.entries(points)) {
    const wired = new RegExp(`(?:onOpenViewer|setViewer)\\(\\s*\\{\\s*kind:\\s*"${kind}"`, "s").test(uiAll);
    ok(wired, `${label} 截断点接查看器(kind: "${kind}")`);
    ok(dialogText.includes(`"${kind}"`), `${label} 查看器消费该 kind(DetailDialog ViewerRequest)`);
  }
  // report_preview 与「查看全部 N 项」两个截断面本身存在
  ok(appText.includes("t.report_preview"), "report_preview 在票卡上有截断展示");
  ok(/slice\(0,\s*20\)/.test(appText) && appText.includes("查看全部"), "文件列表>20 截断 + 「查看全部 N 项」入口");
  // 查看器取数接线(report 全文 / drift 全量 / 归档补丁 / 审计行)
  ok(apiText.includes("/panel/report?ticket="), "report 全文经 GET /panel/report 取");
  ok(apiText.includes("/panel/drift?ticket="), "drift 全量 diff 经 GET /panel/drift 取");
  ok(apiText.includes("/panel/history?archive="), "GC 归档全文经 GET /panel/history?archive= 取");
  ok(apiText.includes("/panel/audit?ticket=") && apiText.includes("format=jsonl"), "审计行经 /panel/audit jsonl 取;导出深链复用 auditUrl");
  ok(dialogText.includes("fetchArchivePreview") && dialogText.includes("fetchReport") && dialogText.includes("fetchDrift"), "DetailDialog 消费取数口");
  // 行窗口 + 复制反馈 + 导出深链(查看器本体行为锚点)
  ok(/LINE_WINDOW = 200/.test(dialogText) && dialogText.includes("继续加载"), ">200 行行窗口 + 继续加载");
  ok(dialogText.includes("navigator.clipboard") && dialogText.includes("已复制"), "一键复制带已复制反馈");
  ok(dialogText.includes("auditUrl(") && /EXPORT_THRESHOLD/.test(dialogText), "超大内容附审计包导出深链(auditUrl)");

  // issue#88:漂移卡片一句话说明(新手能懂)+ 漂移/巡检词条挂载(不出现第二套说法)
  ok(appText.includes("工程目录运行期被改"), "漂移卡片一句话说明:漂移 = 工程目录运行期被改");
  ok(/<Term id="drift"/.test(appText) && /<Term id="drift-scan"/.test(appText), "漂移/巡检双词条挂在漂移卡片");
}

// ---------- ③ 日志 Tab 请求路径与契约 ----------
console.log("③ 日志 Tab:/v1/admin/logs/tail 请求路径与契约");
{
  ok(/\/v1\/admin\/logs\/tail\?limit=/.test(apiText) && /\/v1\/admin\/logs\/tail\?limit=\$\{limit\}&offset=\$\{offset\}/.test(apiText), "客户端请求路径为 /v1/admin/logs/tail?limit=&offset=");
  const tail = /export interface LogTail \{([\s\S]*?)\n\}/.exec(apiText)?.[1] ?? "";
  for (const f of ["path", "lines", "totalLines", "nextOffset", "eof", "windowed"]) {
    ok(new RegExp(`\\b${f}\\b`).test(tail), `LogTail 契约字段 ${f}`);
  }
  ok(logsText.includes("fetchDaemonLogTail"), "日志 Tab 消费 fetchDaemonLogTail");
  ok(logsText.includes("tail.nextOffset"), "上翻更旧走 offset 游标(nextOffset)");
  ok(/30_000|30000/.test(logsText) && logsText.includes("setInterval"), "30s 自动刷新");
  ok(logsText.includes("刷新") && logsText.includes("上翻更旧"), "手动刷新 + 上翻更旧按钮");
  ok(logsText.includes("还没有日志行"), "无日志给空态说明");
}

// ---------- 远端调用骨架(mock req/res,principal 经 setPrincipal 注入) ----------
function mockReq(method = "GET") {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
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
      this.headers = headers ?? {};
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
async function panelCall(panel, path, principal) {
  const req = mockReq();
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  const handled = panel(req, res, new URL(path, "http://panel.local"));
  await res.done;
  const raw = Buffer.concat(res.chunks);
  return { handled, status: res.statusCode, text: raw.toString("utf8"), json: () => JSON.parse(raw.toString("utf8")) };
}
async function adminCall(engine, path, principal) {
  const req = mockReq();
  if (principal) setPrincipal(req, principal);
  const res = mockRes();
  await adminRouter(engine, undefined, req, res, new URL(path, "http://admin.local"), undefined, undefined);
  await res.done;
  const raw = Buffer.concat(res.chunks);
  return { status: res.statusCode, text: raw.toString("utf8"), json: () => JSON.parse(raw.toString("utf8")) };
}

const sandbox = mkdtempSync(join(tmpdir(), "cospi-panel-ux-"));
const stateDir = join(sandbox, "state");
mkdirSync(stateDir, { recursive: true });
const engine = openEngine(stateDir);
const panel = mountPanel(engine);
const ADMIN = { user: "root", scope: "admin" };
const ALICE = { user: "alice", scope: "chat" };
const MALLORY = { user: "mallory", scope: "chat" };

// 造数:一张 alice 的票(report 全文)+ failed 终态 + 一张仅存归档的已回收票
const { ticketId } = engine.submit({ text: "ux 验收票", trigger: "@local/test/alice", consumer: "alice" });
const REPORT_TEXT = ["# 报告", "第一行", "R".repeat(400)].join("\n");
engine.db.update(schema.ticket).set({ report: REPORT_TEXT }).where(eq(schema.ticket.id, ticketId)).run();
const { ticketId: failedId } = engine.submit({ text: "会失败的票", trigger: "@local/test/alice", consumer: "alice" });
engine.setStage(failedId, "failed", "验收造数");

// ---------- ⑥ 查看器端点真链:report / drift / events?since= ----------
console.log("⑥ /panel/report 与 /panel/drift 契约(200 {ticket,text|diff,files} · 403 foreign · 404 {error})");
{
  const r1 = await panelCall(panel, `/panel/report?ticket=${ticketId}`, ADMIN);
  ok(r1.status === 200, "report:admin 200");
  ok(r1.json().ticket === ticketId && r1.json().text === REPORT_TEXT, "report:契约 {ticket,text} 且全文不截断");

  const r2 = await panelCall(panel, `/panel/report?ticket=${ticketId}`, ALICE);
  ok(r2.status === 200 && r2.json().text === REPORT_TEXT, "report:票主(普通票)看本人全文");

  const r3 = await panelCall(panel, `/panel/report?ticket=${ticketId}`, MALLORY);
  ok(r3.status === 403 && typeof r3.json().error === "string", "report:foreign 403 {error}");

  const r4 = await panelCall(panel, "/panel/report", ADMIN);
  ok(r4.status === 400, "report:缺 ticket 参数 400");

  const r5 = await panelCall(panel, "/panel/report?ticket=tkt_nope", ADMIN);
  ok(r5.status === 404 && typeof r5.json().error === "string", "report:查无票 404 {error}");

  // drift:域事件(截断摘要)+ 归档补丁(全量)→ /panel/drift 给全量
  const DRIFT_TICKET = "drift-1001";
  const FULL_PATCH = "diff --git a/x b/x\n+FULL-PATCH-LINE-ONE\n+FULL-PATCH-LINE-TWO\n";
  engine.emit("asset.drift", "project:t", {
    phase: "detected",
    ticket: DRIFT_TICKET,
    files: [{ path: "x", status: "M" }],
    diff: "…(diff 摘要截断:全文 9999 字)",
    truncated: true,
  });
  const diffBuf = Buffer.from(FULL_PATCH, "utf8");
  const archiveText =
    `[cospi-gc v1]\nticket: ${DRIFT_TICKET}\ndiff-sha256: ${createHash("sha256").update(diffBuf).digest("hex")}\ndiff-bytes: ${diffBuf.length}\n[diff]\n` +
    FULL_PATCH +
    `\n[files]\ncount: 0\n[end]\n`;
  const arcDir = join(resolveRuntime(stateDir).runtime, "archive");
  mkdirSync(arcDir, { recursive: true });
  writeFileSync(join(arcDir, `${DRIFT_TICKET}.archive`), archiveText);

  const d1 = await panelCall(panel, `/panel/drift?ticket=${DRIFT_TICKET}`, ADMIN);
  ok(d1.status === 200, "drift:admin 200");
  const dj = d1.json();
  ok(dj.ticket === DRIFT_TICKET && Array.isArray(dj.files), "drift:契约 {ticket,diff,files}");
  ok(dj.diff === FULL_PATCH, "drift:截断快照走归档取全量 diff");
  ok(dj.files.length === 1 && dj.files[0].path === "x" && dj.files[0].status === "M", "drift:files 与域事件清单同形");

  const d2 = await panelCall(panel, `/panel/drift?ticket=${DRIFT_TICKET}`, ALICE);
  ok(d2.status === 403, "drift:普通票(非本人面)403");

  const d3 = await panelCall(panel, "/panel/drift?ticket=drift_nope", ADMIN);
  ok(d3.status === 404 && typeof d3.json().error === "string", "drift:查无快照 404 {error}");

  // 事件游标页(/panel/events?since=「加载更多」)
  for (let i = 0; i < 5; i++) engine.emit("ux.ping", "x", { i });
  const e1 = await panelCall(panel, "/panel/events?since=999999&limit=2", ADMIN);
  ok(e1.status === 200, "events 游标页 200");
  const ej = e1.json();
  ok(Array.isArray(ej.events) && ej.events.length === 2 && ej.events[0].id > ej.events[1].id, "events 游标页 desc 一页 2 条");
  ok(typeof ej.nextSince === "number" && typeof ej.eof === "boolean", "events 游标页带 nextSince/eof 游标");
  const e2 = await panelCall(panel, `/panel/events?since=${ej.nextSince}&limit=500`, ADMIN);
  ok(e2.json().events.every((x) => x.id < ej.nextSince), "events since 游标向更旧翻页(不含游标行)");
}

// ---------- ④ §6 终态回溯 ----------
console.log("④ §6 终态回溯:失败灯直达终态过滤态;/panel/history 库 ∪ 归档检索");
{
  ok(/label:\s*"失败"[\s\S]{0,240}setHistoryStage\("failed"\)/.test(appText), "焦点区「失败」灯点击直达终态过滤态(历史 failed)");
  ok(appText.includes("HistoryPanel") && appText.includes('value="history"'), "历史视图入口(终态列之外的回溯面)");
  ok(/fetchHistory\(/.test(apiText) && apiText.includes("/panel/history?"), "历史检索经 GET /panel/history?…");

  // 仅存归档的已回收票(GC 后票行不在,仍可回溯)
  const GC_ID = "tkt_gc_only";
  const gcDiff = "diff --git a/old b/old\n+GC-CAPTURE-LINE\n";
  const gcBuf = Buffer.from(gcDiff, "utf8");
  const gcText =
    `[cospi-gc v1]\nticket: ${GC_ID}\ndiff-sha256: ${createHash("sha256").update(gcBuf).digest("hex")}\ndiff-bytes: ${gcBuf.length}\n[diff]\n` +
    gcDiff +
    `\n[files]\ncount: 0\n[end]\n`;
  new LocalAssetStore(join(stateDir, "assets")).put(`gc/${GC_ID}.archive`, gcText, { ticket: GC_ID, contentType: "text/plain" });

  const h1 = await panelCall(panel, "/panel/history", ADMIN);
  ok(h1.status === 200, "history:admin 200");
  const hj = h1.json();
  const ids = hj.entries.map((e) => e.id);
  ok(ids.includes(ticketId) && ids.includes(failedId) && ids.includes(GC_ID), "history:库内票行 ∪ GC 归档并集");
  const gcEntry = hj.entries.find((e) => e.id === GC_ID);
  ok(gcEntry && gcEntry.source === "archive" && gcEntry.archived === true, "history:已回收票以归档面回溯(source=archive)");

  const h2 = await panelCall(panel, "/panel/history?stage=failed", ADMIN);
  ok(h2.json().entries.every((e) => e.stage === "failed") && h2.json().entries.some((e) => e.id === failedId), "history:按状态检索");
  const h3 = await panelCall(panel, `/panel/history?ticket=${failedId.slice(0, 8)}`, ADMIN);
  ok(h3.json().entries.length >= 1 && h3.json().entries.every((e) => e.id.includes(failedId.slice(0, 8))), "history:按票 id 检索(片段)");
  const h4 = await panelCall(panel, "/panel/history?since=2000-01-01T00:00:00.000Z&until=2100-01-01T00:00:00.000Z", ADMIN);
  ok(h4.json().entries.length >= 3, "history:按时间检索");
  const h5 = await panelCall(panel, "/panel/history", ALICE);
  ok(h5.json().entries.every((e) => e.user === "alice"), "history:普通票只见本人(§33.6)");
  const h6 = await panelCall(panel, "/panel/history", MALLORY);
  ok(h6.json().entries.length === 0, "history:别人的票不外漏");

  const a1 = await panelCall(panel, `/panel/history?archive=${GC_ID}`, ADMIN);
  ok(a1.status === 200 && a1.json().ticket === GC_ID && a1.json().diff === gcDiff, "history:归档补丁全文(读回校验格式)");
  ok(Array.isArray(a1.json().files), "history:归档带文件清单");
  const a2 = await panelCall(panel, "/panel/history?archive=tkt_nope", ADMIN);
  ok(a2.status === 404 && typeof a2.json().error === "string", "history:查无归档 404 {error}");
  const a3 = await panelCall(panel, `/panel/history?archive=${GC_ID}`, ALICE);
  ok(a3.status === 403, "history:归档面归 full,普通票 403");
}

// ---------- ⑤ §7 注册面盘点 ----------
console.log("⑤ §7 注册盘点:cron/trigger/hook/channel 四类可见 + plugins Tab 互链 + /panel/registry 真链");
{
  // 面板侧:四类都在 + 双向互链(插件行 → 注册过滤;注册行 → 插件 Tab)
  for (const label of ["调度(cron)", "触发(trigger)", "订阅(hook/onEvent)", "渠道(channel)"]) {
    ok(appText.includes(label), `注册盘点可见:${label}`);
  }
  ok(/onShowRegistry/.test(appText) && /setRegistryPlugin/.test(appText), "plugins 行「注册」→ 注册 Tab(按插件过滤)");
  ok(/goTab\("plugins"\)/.test(appText), "注册行插件名 → plugins Tab(互链)");
  ok(/<Term id="registry"/.test(appText), "注册术语挂 tooltip");
  ok(/<Term id="resource"/.test(appText) && /<Term id="catalog"/.test(appText) && /<Term id="grant"/.test(appText), "资源 = catalog 里的能力 id,grant 决定谁能用(三词全挂)");
  ok(apiText.includes('/panel/registry"') || apiText.includes("fetch(\"/panel/registry\")"), "注册盘点经 GET /panel/registry");

  // 真链造数:插件声明(本地/远端)+ hook + 调度 + 触发
  writeFileSync(
    join(stateDir, "plugins.json"),
    JSON.stringify([
      { module: "x/webapp.ts", name: "webapp", enabled: true, permissions: ["channel", "events"] },
      { module: "plugins/remote.ts", name: "remoteplug", enabled: true, permissions: ["channel"], source: { kind: "market", ref: "https://example.com/remote.ts" } },
      { module: "x/quiet.ts", name: "quiet", enabled: false, permissions: ["submit"] },
    ]),
  );
  mkdirSync(join(stateDir, "hooks", "demo"), { recursive: true });
  writeFileSync(join(stateDir, "hooks", "demo", "HOOK.md"), "---\nname: demo\nevents: stage.changed, ticket.ended\nschedule: @every 30s\npermissions: submit,effect\n---\n# demo\n");
  writeFileSync(join(stateDir, "hooks", "demo", "handler.ts"), "export default {};\n");
  // 无任何调度登记(表都未建)= 空清单,不是 500
  const g0 = await panelCall(panel, "/panel/registry", ADMIN);
  ok(g0.status === 200 && g0.json().cron.length === 0, "registry:无调度登记给空清单(不 500)");
  // plugin_cron 是插件宿主懒建的持久面(与 PluginHost 同款 DDL);空引擎没有 → 先按运行时口径建表
  engine.db.$client.exec("CREATE TABLE IF NOT EXISTS plugin_cron(name TEXT PRIMARY KEY, next_ts TEXT NOT NULL)");
  engine.db.insert(schema.extCron).values({ name: "webapp#every-60-0", next_ts: "2030-01-01T00:00:00.000Z" }).run();
  engine.db.insert(schema.extCron).values({ name: "demo", next_ts: "2030-01-01T00:00:00.000Z" }).run();
  engine.addTrigger({ source: "manual", kind: "ux.check", text: "注册盘点造数" });

  const g1 = await panelCall(panel, "/panel/registry", ADMIN);
  ok(g1.status === 200, "registry:admin 200");
  const rj = g1.json();
  ok(Array.isArray(rj.cron) && Array.isArray(rj.triggers) && Array.isArray(rj.hooks) && Array.isArray(rj.channels), "registry:契约 {cron[],triggers[],hooks[],channels[]}");

  const pluginCron = rj.cron.find((c) => c.name === "webapp#every-60-0");
  ok(!!pluginCron && pluginCron.plugin === "webapp" && pluginCron.every_s === 60 && pluginCron.next_ts === "2030-01-01T00:00:00.000Z", "registry:cron 记 job:id、周期、next_ts、来源插件");
  const hookCron = rj.cron.find((c) => c.name === "demo");
  ok(!!hookCron && hookCron.source === "hook" && hookCron.schedule === "@every 30s", "registry:hook schedule 与 api.every 同一持久面");

  const trg = rj.triggers.find((t) => t.source === "manual" && t.kind === "ux.check");
  ok(!!trg && trg.counts.pending >= 1 && trg.last_ts !== null, "registry:trigger 来源与入队裁决分布");

  const hook = rj.hooks.find((h) => h.name === "demo");
  ok(!!hook && hook.source === "hook" && hook.events.includes("stage.changed") && hook.permissions.includes("effect") && hook.active === true, "registry:hook 订阅列监听事件/权限命名空间/活跃");
  const onEvent = rj.hooks.find((h) => h.name === "webapp" && h.source === "plugin");
  ok(!!onEvent && onEvent.active === true, "registry:插件 onEvent(events 权限)入订阅盘点");

  const local = rj.channels.find((c) => c.name === "webapp");
  const remote = rj.channels.find((c) => c.name === "remoteplug");
  ok(!!local && local.transport === "local", "registry:channel 本地适配器(transport 派生值 local)");
  ok(!!remote && remote.transport === "remote", "registry:channel 远端适配器(transport 派生值 remote)");
  ok(!rj.channels.some((c) => c.name === "quiet"), "registry:无 channel 权限不入渠道注册");

  const g2 = await panelCall(panel, "/panel/registry", ALICE);
  ok(g2.status === 403, "registry:配置面归 full,普通票 403");
}

// ---------- ③ 日志契约真链(adminRouter) ----------
console.log("③ 日志契约真链:/v1/admin/logs/tail(admin 门 · offset 游标 · 缺文件空窗)");
{
  const lines = Array.from({ length: 25 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}`);
  writeFileSync(join(stateDir, "daemon.log"), lines.join("\n") + "\n");

  const l1 = await adminCall(engine, "/v1/admin/logs/tail?limit=10&offset=0", ADMIN);
  ok(l1.status === 200, "logs:admin 200");
  const j1 = l1.json();
  ok(j1.path === "daemon.log", "logs:契约 path=daemon.log");
  for (const f of ["lines", "totalLines", "nextOffset", "eof", "windowed"]) ok(f in j1, `logs:响应含 ${f}`);
  ok(j1.lines.length === 10 && j1.lines[0] === "line-16" && j1.lines[9] === "line-25", "logs:尾窗=最新 limit 行");
  ok(j1.totalLines === 25 && j1.eof === false && j1.windowed === false, "logs:totalLines/eof/windowed 形制");
  ok(j1.nextOffset === 10, "logs:nextOffset 是上翻更旧的 offset 游标");

  const l2 = await adminCall(engine, `/v1/admin/logs/tail?limit=10&offset=${j1.nextOffset}`, ADMIN);
  const j2 = l2.json();
  ok(j2.lines[0] === "line-06" && j2.lines[9] === "line-15", "logs:offset 游标向更旧翻页(不含已取行)");
  const l3 = await adminCall(engine, `/v1/admin/logs/tail?limit=10&offset=${j2.nextOffset}`, ADMIN);
  ok(l3.json().eof === true && l3.json().lines[0] === "line-01", "logs:翻到尽头 eof=true");

  const l4 = await adminCall(engine, "/v1/admin/logs/tail?limit=10&offset=0", ALICE);
  ok(l4.status === 403, "logs:admin 门,普通票 403");

  const emptyDir = join(sandbox, "empty");
  mkdirSync(emptyDir, { recursive: true });
  const emptyEngine = openEngine(emptyDir);
  const l5 = await adminCall(emptyEngine, "/v1/admin/logs/tail?limit=10&offset=0", ADMIN);
  ok(l5.status === 200 && l5.json().lines.length === 0 && l5.json().totalLines === 0 && l5.json().eof === true, "logs:文件缺失 200 空窗(不 500)");
}

// ---------- ⑦ 面板 UX 第二批(issue#113:间距/窄屏 tab/OTLP 人话/资源人话/文件树/富文本/登录人/员工档案) ----------
console.log("⑦ 面板 UX 第二批(#113)");
{
  // #1 首页卡片间距:统计区↔预算水位↔焦点灯纵向留白 + 预算卡片区 gap
  ok(/className="px-6 pb-4"/.test(appText), "预算水位卡块纵向留白(pb-4,不与上下贴死)");
  ok(/grid gap-3 p-4 pt-0 sm:grid-cols-2 lg:grid-cols-4/.test(appText), "预算水位卡片间 gap(窄屏堆叠也留白)");

  // #2 窄屏 tab:换行收纳 → 360px 全 tab 可达(不靠横向拖拽),模型配置在列
  const tabsText = uiText.get(join(UI_SRC, "components/ui/tabs.tsx")) ?? "";
  ok(/flex-wrap/.test(tabsText) && /min-h-9/.test(tabsText), "TabsList 换行收纳(窄屏不溢出屏幕)");
  // 注:验收原文点名的「模型配置」tab 标签不在本树(最近似=环境变量配置面);断言改为全部在册 tab 可达——
  // wrap 修法对任何 tab(含插件新增)一视同仁,360px 不靠横向拖拽。
  const tabValues = ["board", "history", "env", "events", "triggers", "registry", "usage", "compare", "recon", "otlp", "logs", "plugins", "resources", "runs", "approvals"];
  ok(tabValues.every((v) => appText.includes(`value="${v}"`)), `全部 ${tabValues.length} 个在册 tab 在位(含尾部 runs/approvals 与配置面 env)`);

  // #3 OTLP 人话 + 部署推荐(SkyWalking 推荐语同 docs/quickstart;照抄配置入口)
  const obsText = uiText.get(join(UI_SRC, "obs.tsx")) ?? "";
  ok(obsText.includes("OTLP 是什么") && obsText.includes("OpenTelemetry"), "OTLP 一句话人话");
  ok(obsText.includes("SkyWalking") && obsText.includes("Jaeger") && obsText.includes("Tempo"), "SkyWalking 推荐 + 兼容平台清单");
  ok(/endpoint: "http:\/\/127\.0\.0\.1:4318"/.test(obsText), "照抄配置入口(endpoint 预填)");
  ok(obsText.includes("https://skywalking.apache.org/"), "推荐链接可达(外链在位)");

  // #4 资源人话:title/description 落投影面(真数据),前端渲染 title、id 降副文本
  {
    mkdirSync(join(stateDir, "skills"), { recursive: true });
    writeFileSync(join(stateDir, "skills", "evolve-workflow.md"), "---\nname: 演进工作流\ndescription: 自进化流程说明\n---\n# 正文\n");
    const st = buildState(engine);
    const entry = st.resources.resources.find((r) => r.id === "skill:evolve-workflow");
    ok(entry?.title === "演进工作流" && entry?.description === "自进化流程说明", `资源 title/description 落投影面:${JSON.stringify(entry)}`);
    ok(/meta\?\.title/.test(appText) && /meta\?\.description/.test(appText), "资源卡渲染 title+悬停 description(裸 id 降副文本)");
  }

  // #5 运行文件树:纯函数树化(不丢文件/折叠展开/顶层 slice)
  {
    const files = [{ path: "node_modules/a/x.js" }, { path: "node_modules/a/y.js" }, { path: "workers/t1/s.jsonl" }, { path: "root.txt" }];
    const tree = buildFileTree(files);
    ok(tree.length === 3 && tree.reduce((n, c) => n + countFiles(c), 0) === 4, "树化不丢文件(顶层 3 项,Σ计数=4)");
    const nm = tree.find((n) => n.name === "node_modules");
    ok(nm?.dir === true && countFiles(nm) === 2, "node_modules 折叠为一行(计 2 文件)");
    ok(flattenTree(tree, new Set()).length === 3, "默认全折叠=顶层行数(node_modules 一行)");
    ok(flattenTree(tree, new Set(["node_modules"])).length === 4, "点击展开出子项(记忆在展开集)");
    ok(/tree\.slice\(0, 20\)/.test(appText) && appText.includes("查看全部"), "slice 语义=顶层条目数 + 查看全部入口");
    ok(appText.includes("toggleDir") && appText.includes("openDirs"), "展开/折叠交互接线");
  }

  // #6 统一 markdown 渲染器(单实例共用)+ XSS 消毒
  {
    const html = renderMarkdown("# 标题\n\n- 一\n- 二\n\n```js\ncode\n```\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
    ok(html.includes("<h1>") && html.includes("<li>") && html.includes("<pre") && html.includes("<table>"), "标题/列表/代码块/表格渲染");
    const xss = renderMarkdown('<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n<img src=x onerror=alert(1)>');
    ok(!xss.includes("<script") && !xss.includes("<img") && !xss.includes('href="javascript'), `XSS 消毒:注入不成标签/危险 href(${xss.slice(0, 48)}…)`);
    const mdMounts = [...uiText.values()].flatMap((t) => t.match(/<Markdown\b/g) ?? []).length;
    ok(mdMounts >= 3, `渲染器单实例共用(问一问/报告/员工档案,${mdMounts} 处挂载同一组件)`);
  }

  // #7 当前登录人 + #8 员工档案(真链:panel/state 现读)
  {
    writeFileSync(join(stateDir, "soul.md"), "# 性格\n先给结论。");
    writeFileSync(join(stateDir, "AGENTS.md"), "# 约束\n改规范走 PR。");
    const r = await panelCall(panel, "/panel/state", ADMIN);
    const j = r.json();
    ok(j.me?.user === "root" && j.me?.scope === "admin" && typeof j.me?.source === "string" && j.me.source.length > 0, `面板出当前登录人(名/scope/来源):${JSON.stringify(j.me)}`);
    ok(j.profile?.soul?.includes("先给结论") && j.profile?.agents?.includes("走 PR"), "员工档案上墙(soul/AGENTS 热读只读)");
    writeFileSync(join(stateDir, "soul.md"), "# 性格\n改了立刻见。");
    const j2 = (await panelCall(panel, "/panel/state", ADMIN)).json();
    ok(j2.profile?.soul?.includes("改了立刻见"), "档案改文件刷新即见(热读生效)");
    ok(appText.includes("<ProfileCard") && appText.includes("当前登录人"), "UI 挂载档案区 + 登录人区");
  }
}

// ---------- 8 issue#241:票树只读面(父子链)+ 快照两列(7d 成本走势 / 逐 stage 耗时) ----------
console.log("8 issue#241:票树 /panel/tree 契约(200 {ticket,root,depth,members,truncated} · 403 foreign · 404 {error})+ 快照两列");
{
  // 造一棵三层树:root(alice)→ child(alice)→ grand(mallory);另造 mallory 的独立票与 alice 的独立票
  const rootId = engine.submit({ text: "树根票", trigger: "@local/test/alice", consumer: "alice" }).ticketId;
  const childId = engine.submit({ text: "子票", trigger: "@local/test/alice", consumer: "alice" }).ticketId;
  const grandId = engine.submit({ text: "孙票(别人的)", trigger: "@local/test/mallory", consumer: "mallory" }).ticketId;
  const foreignId = engine.submit({ text: "别人的独立票", trigger: "@local/test/mallory", consumer: "mallory" }).ticketId;
  const soloId = engine.submit({ text: "独立票", trigger: "@local/test/alice", consumer: "alice" }).ticketId;
  engine.db.update(schema.ticket).set({ parent_id: rootId }).where(eq(schema.ticket.id, childId)).run();
  engine.db.update(schema.ticket).set({ parent_id: childId }).where(eq(schema.ticket.id, grandId)).run();
  engine.setStage(childId, "working", "造数·执行");
  engine.setStage(childId, "ready", "造数·复核");
  const ledgerTs = new Date().toISOString();
  engine.db.insert(schema.usageLedger).values([
    { gw_request_id: "req-241-a", ts: ledgerTs, trigger: "@local/test/alice", identity: "alice", ticket: childId, cost: 0.25, basis: "settled" },
    { gw_request_id: "req-241-b", ts: ledgerTs, trigger: "@local/test/alice", identity: "alice", ticket: childId, cost: 0.5, basis: "reported_external" },
  ]).run();

  const t1 = await panelCall(panel, `/panel/tree?ticket=${grandId}`, ADMIN);
  ok(t1.status === 200, "tree:admin 200");
  const tj = t1.json();
  ok(tj.ticket === grandId && tj.root === rootId && tj.depth === 2, `tree:契约 {ticket,root,depth} — 锚点在孙辈时回根 + 层深(${tj.root}/${tj.depth})`);
  ok(tj.members.length === 3 && tj.members[0].id === rootId && tj.members[1].id === childId && tj.members[2].id === grandId,
    "tree:整棵树成员按层深排,父恒在子前(不是只回子树)");
  const kid = tj.members.find((m) => m.id === childId);
  ok(kid.depth === 1 && kid.parent_id === rootId, "tree:成员带 parent_id + 距根层深(画层级用)");
  ok(kid.cost === 0.25 && kid.cost_external === 0.5, `tree:两本账分列不并账(cost=${kid.cost} / 外报=${kid.cost_external})`);
  ok(kid.steps.length >= 2 && kid.steps[0].ms === null && kid.steps.slice(1).every((s) => typeof s.ms === "number"),
    `tree:逐 stage 耗时到每张子票(首段未知 + 后续段可算:${JSON.stringify(kid.steps.map((s) => s.ms))})`);
  ok(typeof kid.total_ms === "number", `tree:每子票总耗时可算(total_ms=${kid.total_ms})`);
  ok(tj.truncated === false, "tree:未超份数上限时 truncated=false");

  const t2 = await panelCall(panel, `/panel/tree?ticket=${childId}`, ADMIN);
  ok(t2.json().root === rootId && t2.json().members.length === 3, "tree:从中间层进也回整棵树(含祖父与孙)");

  const t3 = await panelCall(panel, `/panel/tree?ticket=${soloId}`, ADMIN);
  ok(t3.status === 200 && t3.json().root === soloId && t3.json().members.length === 1, "tree:独立票=单成员树(不编造父子链)");

  const t4 = await panelCall(panel, `/panel/tree?ticket=${foreignId}`, ALICE);
  ok(t4.status === 403 && typeof t4.json().error === "string", "tree:别人的票 403 {error}(与 /panel/audit 同形)");
  const t5 = await panelCall(panel, `/panel/tree?ticket=${foreignId}`, MALLORY);
  ok(t5.status === 200 && t5.json().members.length === 1, "tree:本人面只见本人票");
  const t6 = await panelCall(panel, `/panel/tree?ticket=${childId}`, ALICE);
  ok(t6.status === 200 && t6.json().members.length === 2 && t6.json().members.every((m) => m.user === "alice"),
    `tree:降权主体不借道看别人(链上 mallory 的孙票不进回包,实有 ${t6.json().members.map((m) => m.user).join("/")})`);
  const t7 = await panelCall(panel, "/panel/tree", ADMIN);
  ok(t7.status === 400, "tree:缺 ticket 参数 400");
  const t8 = await panelCall(panel, "/panel/tree?ticket=tkt_nope", ADMIN);
  ok(t8.status === 404 && typeof t8.json().error === "string", "tree:查无此树 404 {error}(与 /panel/audit 同形)");

  // 快照两列:7d 成本走势(user×本地日)+ 逐 stage 耗时(带票锚点)
  const snap = buildState(engine);
  const trend = snap.budgetTrend.filter((r) => r.user === "alice");
  ok(snap.budgetTrend.length > 0 && trend.length > 0 && trend.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.day) && typeof r.cost === "number" && typeof r.calls === "number"),
    `state 快照带 7d 成本走势列(user×本地日 ${snap.budgetTrend.length} 行,alice ${trend.length} 行)`);
  const dur = snap.stageDurations.filter((r) => r.ticket_id === childId);
  ok(snap.stageDurations.length > 0 && dur.length >= 2 && dur.some((r) => typeof r.ms === "number"),
    `state 快照带逐 stage 耗时列(带 ticket_id;子票实有 ${dur.length} 行)`);

  // UI 接线:两列 + 票树都真挂在界面上(有类型声明不等于有读者)
  ok(appText.includes("<CostTrendCard") && appText.includes("<StageTimeCard"), "成本走势/逐 stage 耗时上界面(成本·对账 Tab 两卡)");
  ok(appText.includes("state.budgetTrend") && appText.includes("state.stageDurations"), "两列读自 /panel/state 快照(不另开 5 秒轮询读面)");
  ok(appText.includes("<TicketTreeCard") && appText.includes("fetchTree("), "票树上界面(票详情 Sheet 画派生树)");
  ok(apiText.includes("/panel/tree?ticket="), "票树经 GET /panel/tree?ticket= 取(面板专用读面,ticketShow 形状不动)");
}

if (failures) {
  console.error(`panel-ux-test: ${failures} 项失败`);
  process.exit(1);
}
console.log("panel-ux-test: 全部通过");
