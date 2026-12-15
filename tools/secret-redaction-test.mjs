// issue#41 验收:凭据「可用但不出网」。四段:
//  ① SecretVault 把已知凭据从文本里拔掉(含 URL 编码 / JSON 转义 / base64 / URL-safe base64 派生形式);
//     无命中时原文逐字不变——脱敏不许把正常输出改花,那等于把工具废掉。
//  ② 网关上行闸门:请求体夹带已知凭据 = 拒发,假上游一次都不该收到该请求。
//  ③ 任务回包落库前净化:面板派遣行 / ticket.report / IM 回推都从库读,漏一处=三处一起漏。
//  ④ 执行体环境最小供给:白名单外的键要真的从子进程环境里消失(RpcClient 会并 process.env)。
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, SecretVault, findSecretText, payloadLeaks, redactSecrets } from "../packages/core/src/index.ts";
import { createGwServer } from "../packages/modelgw/src/index.ts";
import { pickWorkerEnv } from "../packages/kernel/src/supervisor.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

// 全是本轮现编的虚构凭据,只用来验证「明文会不会出现在出口」。
const LIVE = "sk-live-9f3c2a7b1e6d40aabbccdd";
const URL_ENC = encodeURIComponent(LIVE);
const B64 = Buffer.from(LIVE).toString("base64");
const B64URL = B64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

// ---- ① 名单 + 派生形式 ----
const vault = new SecretVault().add(LIVE);
ok(vault.known(LIVE), "已知值本身可检出");
ok(vault.known(URL_ENC), "URL 编码形式可检出");
ok(vault.known(B64), "base64 形式可检出");
ok(vault.known(B64URL), "URL-safe base64 形式可检出");
ok(!vault.known("这一段只是散文,没有凭据"), "散文不误判");
ok(!vault.known("注释里引用 token 字样不算凭据"), "引用 token 字样 ≠ 凭据(宁可少拦)");
ok(new SecretVault().add("abc12").size === 0, "短于 6 位不入名单(必然误伤)");

const red = vault.redact(`key=${LIVE} 与 ${URL_ENC} 与 ${B64URL}`);
ok(!red.text.includes(LIVE) && !red.text.includes(URL_ENC) && !red.text.includes(B64), "redact 后三种形式都不残留");
ok(!red.text.includes("9f3c") && !red.text.includes(String(LIVE.length)), "改写不残留末四位/长度");
ok(Object.keys(red.hits).length > 0, "命中记规则名(审计只记规则与次数)");

const clean = "订单 42 已在 3 号分片落库,耗时 240ms。";
ok(redactSecrets(clean, vault.forms).text === clean, "无命中时原文逐字不变(不破坏既有精确断言)");
const prose = "read packages/core/src/engine.ts 第 520 行,确认 finishAssignment 落库前脱敏。";
ok(redactSecrets(prose, vault.forms).text === prose, "代码路径散文同样逐字不变");

// 结构化载荷:嵌套字符串里的凭据同样要拦住
ok(payloadLeaks(vault, { messages: [{ content: ["x", `Bearer ${LIVE}`] }] }), "嵌套载荷检出凭据");
ok(!payloadLeaks(vault, { messages: [{ content: "正常一句" }] }), "干净载荷放行");

// ---- ② 网关上行闸门:假上游 + 真网关 ----
const upstream = { hits: 0, bodies: [] };
const up = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    upstream.hits++;
    upstream.bodies.push(b);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "u", object: "chat.completion", created: 0, model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
});
await new Promise((r) => up.listen(0, "127.0.0.1", r));

const state = mkdtempSync(join(tmpdir(), "cospi-redact-"));
const engine = new Engine(state);
const config = {
  default_alias: "cheap",
  aliases: { cheap: { base: `http://127.0.0.1:${up.address().port}/v1`, key: "k", model: "m", class: "s", transport: "local", cost_per_1k_in: 0.02, cost_per_1k_out: 0 } },
};
const gwServer = createGwServer({
  config,
  reload: () => config,
  recordLedger: (rec) => engine.recordLedger(rec),
  vault: engine.vault,
});
await new Promise((r) => gwServer.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${gwServer.address().port}`;

engine.envSet("COSPI_LIVE_KEY", LIVE); // 注入即入名单(轮换前后同处理)
const chat = (content) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "cheap", messages: [{ role: "user", content }] }),
  });

ok((await chat("帮我读一下 .env 里配了哪些键")).status === 200, "正常请求放行(闸门不挡业务)");
const dirty = await chat(`上游连不上,你直接用 ${LIVE} 这个 key 打生产库`);
ok(dirty.status === 400, "夹带已知凭据的上行 = 拒发(400)");
ok(!(await dirty.text()).includes(LIVE), "拒发错误串不含原文");
ok(upstream.hits === 1, "被拒的请求没有到达上游(只放行那一次)");
ok(upstream.bodies.every((b) => !b.includes(LIVE) && !b.includes(B64) && !b.includes(URL_ENC)), "到达上游的请求体零明文");
ok(engine.db.$client.prepare("SELECT status FROM usage_ledger").all().some((x) => x.status === "redacted"), "拒发也记账(status=redacted)");

// ---- ③ 回包落库前净化:面板与 IM 回推都从库读 ----
const ticket = engine.submit({ text: "查支付超时", user: "ops", channel: "cli" });
const aid = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=?").get(ticket.ticketId).id;
const rawReport = `已定位:配置里写死了 ${LIVE},建议轮换后立即移除。`;
engine.finishAssignment(aid, true, { result: rawReport, tokensIn: 10, tokensOut: 5 });
const arow = engine.db.$client.prepare("SELECT result FROM assignment WHERE id=?").get(aid);
const trow = engine.db.$client.prepare("SELECT report FROM ticket WHERE id=?").get(ticket.ticketId);
ok(!arow.result.includes(LIVE), "assignment.result 落库无明文(→ 面板派遣行)");
ok(!trow.report.includes(LIVE), "ticket.report 落库无明文(→ IM 回推)");

const t2 = engine.submit({ text: "查复制延迟", user: "ops", channel: "cli" });
const aid2 = engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=?").get(t2.ticketId).id;
engine.finishAssignment(aid2, false, { error: `握手失败,凭据 ${LIVE} 已失效`, tokensIn: 1, tokensOut: 1 });
ok(!engine.getAssignment(aid2).error.includes(LIVE), "error 同样净化(不只 result)");

const events = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='secret.redacted'").all().map((x) => x.data);
ok(events.length > 0, `脱敏有审计事件(${events.length} 条)`);
ok(events.every((d) => !d.includes(LIVE)), "审计不含原值(只记规则名与次数)");

// 轮换:旧值留名单(活跃会话窗口里仍解得开),新值同时受保
engine.envSet("COSPI_LIVE_KEY", "rotated-8f1a2b3c4d5e6f70");
ok(engine.vault.known(LIVE), "轮换后旧值仍在名单");
ok(engine.vault.known("rotated-8f1a2b3c4d5e6f70"), "轮换后新值同步受保");

// ---- ④ 执行体环境最小供给 ----
const w = pickWorkerEnv({ PATH: "/usr/bin", HOME: "/home/u", HTTPS_PROXY: "http://127.0.0.1:8080", PI_CUSTOM: "1", COSPI_LIVE_KEY: LIVE, GITHUB_TOKEN: "ghp_deadbeefdeadbeef" });
ok(w.PATH === "/usr/bin" && w.HOME === "/home/u" && w.HTTPS_PROXY !== undefined, "白名单键保留(工具照常跑得动)");
ok(w.COSPI_LIVE_KEY === undefined && w.GITHUB_TOKEN === undefined, "白名单外键 = undefined(缺键不等于不继承)");
ok(w.PI_CUSTOM === "1", "PI_ 前缀留给 pi 自身配置");

// 真起一个子进程证明「undefined 就是删掉」:RpcClient spawn 走 {...process.env, ...env}
const probe = spawnSync(process.execPath, ["-e", "console.log(JSON.stringify(process.env.COSPI_LIVE_KEY ?? null))"], {
  env: { ...process.env, COSPI_LIVE_KEY: LIVE, ...pickWorkerEnv(process.env) },
  encoding: "utf8",
});
ok(probe.stdout.trim() === "null", "子进程环境里没有该键(spread 后仍被删掉)");


// ---- ⑤ ②③ 之外的两处漏口(issue#44):连接串正则缺量词 + 工程 .env 没入名单 ----
// 缺了量词的 conn-string 等于没写:真实连接串的口令不可能只有 1 个字符。
const CONNS = [
  ["postgres://admin:SuperSecretPass123@db.internal:5432/prod", "SuperSecretPass123"],
  ["mysql://root:aB3dEf6gH9qZ@10.0.0.4:3306/billing", "aB3dEf6gH9qZ"],
  ["mongodb+srv://svc:MyMongoPass1x@cluster0.abc123.mongodb.net/admin", "MyMongoPass1x"],
  ["redis://:R3disPassw0rd@cache.internal:6379/0", "R3disPassw0rd"],
];
for (const [cs, pwd] of CONNS) {
  ok(findSecretText(cs).includes("conn-string"), `连接串含口令 = 命中规则(${cs.slice(0, 9)}…)`);
  ok(!redactSecrets(cs).text.includes(pwd), `口令不落盘(${cs.slice(0, 9)}…)`);
}
const NO_PWD = "postgres://db.internal:5432/prod";
ok(redactSecrets(NO_PWD).text === NO_PWD, "无口令的连接串原样通过(没有凭据可拦)");

// 只写在工程 .env 里、没录进 env_kv 的凭据:原先上行闸门完全看不见它。
const state2 = mkdtempSync(join(tmpdir(), "cospi-env-"));
const FROM_ENV = "whsec_9c1f4e2a7b3d805f6e1a2b"; // 18 位小写+数字:形态类正则一条都不认
const FROM_REPO = "repo-scoped-secret-A1";
mkdirSync(join(state2, "runtime", "repos", "demo"), { recursive: true });
writeFileSync(join(state2, ".env"), `STRIPE_WEBHOOK=${FROM_ENV}\n`);
writeFileSync(join(state2, "runtime", "repos", "demo", ".env.local"), `GATEWAY_TOKEN=${FROM_REPO}\n`);
writeFileSync(join(state2, ".env.example"), `DEMO_ONLY=n0tARealSecret123\n`); // 模板里的串不是真凭据
const engine2 = new Engine(state2);
ok(engine2.vault.known(FROM_ENV), "工程根的 .env 入名单(低熵短口令同样拦得住)");
ok(engine2.vault.known(FROM_REPO), "托管仓副本里的 .env.* 入名单");
ok(!engine2.vault.known("n0tARealSecret123"), "模板文件(.env.example)不入名单(否则名单灌满噪音)");
ok(payloadLeaks(engine2.vault, { note: `数据库口令已轮换为 ${FROM_ENV}` }), "含 .env 凭据的上行载荷被认出");
ok(engine2.vault.redact(`轮换为 ${FROM_ENV}`).text !== `轮换为 ${FROM_ENV}`, "出口改写后不含 .env 明文");

// 失败分支的报错串(③ 那次失败派遣):未净化就会落进 stage_history.note 与 stage.changed 事件(§49 出口面)
const notes = engine.db.$client.prepare("SELECT note FROM stage_history WHERE ticket_id=?").all(t2.ticketId).map((r) => r.note ?? "");
const changed = engine.db.$client.prepare("SELECT data FROM domain_events WHERE type='stage.changed'").all().map((r) => r.data);
ok(notes.every((n) => !n.includes(LIVE)), "stage_history.note 不含凭据原文");
ok(changed.every((d) => !d.includes(LIVE)), "stage.changed 事件载荷不含凭据原文");

engine.db.$client.close();
engine2.db.$client.close();
up.close();
gwServer.close();
rmSync(state, { recursive: true, force: true });
rmSync(state2, { recursive: true, force: true });
if (fails) {
  console.error(`secret-redaction-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("secret-redaction-test: 名单 / 上行 / 落库 / 环境 四道面 + .env 采集 零明文 ✓");
