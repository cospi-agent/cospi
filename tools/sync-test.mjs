// M16 外部对接验收(§43 / 04 单):magpie 资源分发(bundle 施加/合并非覆盖/skills 独占写)
// + GitHub 双向同步(origin 归并、防回声、冲突三情形、HMAC、幂等回写+退避重试不重复生效)+ 日对账。
// 纯进程内 + 本地 fake GH server;CI 常跑。
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { symlinkSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";
import { decideConflict, classifyInbound } from "./fixtures/github-sync.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
};

// ================= A) magpie-plugin:bundle 施加 =================
const root = mkdtempSync(join(tmpdir(), "magpie-"));
const drop = join(root, "inbox");
const state1 = join(root, "state1");
// issue#69 发布态语义:@cospi/magpie-plugin 以项目 node_modules 解析——fixture 软链 workspace 包,不依赖仓库源码解析。
{ const nm = join(state1, "node_modules", "@cospi"); mkdirSync(nm, { recursive: true }); symlinkSync(join(import.meta.dirname, "..", "packages", "magpie-plugin"), join(nm, "magpie-plugin"), "dir"); }
mkdirSync(join(drop, "files"), { recursive: true });
mkdirSync(join(state1, "magpie"), { recursive: true });
writeFileSync(join(drop, "files", "greet.md"), "GREET v1\n");
linkSync(join(drop, "files", "greet.md"), join(drop, "files", "greet-sidecar.md")); // 模拟 magpie 硬链下发
writeFileSync(join(state1, "magpie", "mcp.json"), JSON.stringify({ mcpServers: { "local-keep": { command: "keep" }, alpha: { command: "old" } }, keepTop: true }));

const bundle = (version, skillText) => {
  if (skillText) writeFileSync(join(drop, "files", "greet.md"), skillText);
  writeFileSync(join(drop, "bundle.json"), JSON.stringify({
    version,
    providers: { personal: { gw: "magpie" }, enterprise: { gw: "company-gw" } },
    skills: [{ name: "greet", file: "files/greet.md" }],
    mcp: { mcpServers: { alpha: { command: "new" } } },
  }));
};

const engines = [];
let hosts = [];
async function boot(extra = {}) {
  const entries = [{ module: "@cospi/magpie-plugin", name: "magpie-plugin", enabled: true, permissions: ["cron", "http"], config: { drop_dir: drop, interval_s: 999999, ...extra } }];
  writeFileSync(join(state1, "plugins.json"), JSON.stringify(entries));
  const engine = engines[0] ?? new Engine(state1);
  engines[0] = engine;
  const host = PluginHost.fromConfig({ stateDir: state1, engine, http: new PluginHttpRegistry() });
  await host.start();
  hosts.push(host);
  return { engine, host };
}
const reboot = async (extra) => {
  for (const h of hosts) h.stop();
  hosts = [];
  engines[0].db.$client.prepare("DELETE FROM plugin_cron").run(); // 模拟到期:重启即追平
  return boot(extra);
};

bundle("v1");
const { engine: e1 } = await boot();
await sleep(50);
ok(readJson(join(state1, "magpie", "providers.json"))?.gw === "magpie", "providers 按 tier=personal 整档落盘");
const mcpAfter = readJson(join(state1, "magpie", "mcp.json"));
ok(mcpAfter?.mcpServers?.alpha?.command === "new" && mcpAfter?.mcpServers?.["local-keep"]?.command === "keep" && mcpAfter?.keepTop === true, "mcp 合并非覆盖(本地私有 server+顶层键保留,同名以 bundle 为准)");
ok(readFileSync(join(state1, "skills", "greet", "SKILL.md"), "utf8").trim() === "GREET v1", "skills 复制进 skills 目录");
// 断硬链:自进化改写(write-new+rename)不回染 magpie 侧
writeFileSync(join(state1, "skills", "greet", "SKILL.md.tmp"), "EVOLVED");
const { renameSync } = await import("node:fs");
renameSync(join(state1, "skills", "greet", "SKILL.md.tmp"), join(state1, "skills", "greet", "SKILL.md"));
// 同 version=整体 no-op
unlinkSync(join(state1, "magpie", "providers.json"));
await reboot();
await sleep(50);
ok(!existsSync(join(state1, "magpie", "providers.json")), "version 未变=不重放(noop)");
// version 变、skill 源未变:保自进化改写;bundle 原件+硬链侧读数不变
bundle("v2");
await reboot();
await sleep(50);
ok(readJson(join(state1, "magpie", "providers.json"))?.gw === "magpie", "version 变更→重新施加");
ok(readFileSync(join(state1, "skills", "greet", "SKILL.md"), "utf8") === "EVOLVED", "skill 源未更新→自进化改写保留(cospi 独占写)");
ok(readFileSync(join(drop, "files", "greet-sidecar.md"), "utf8").trim() === "GREET v1", "magpie 侧硬链读数正确(复制断链,改写不回染)");
// version 变、skill 源也变:magpie 更新为准
bundle("v3", "GREET v3\n");
await reboot();
await sleep(50);
ok(readFileSync(join(state1, "skills", "greet", "SKILL.md"), "utf8").trim() === "GREET v3", "skill 源变更→分发覆盖(更新优先)");
// 企业档:零代码分支,只是配置换 tier
bundle("v4");
await reboot({ tier: "enterprise" });
await sleep(50);
ok(readJson(join(state1, "magpie", "providers.json"))?.gw === "company-gw", "tier=enterprise 走公司网关档(配置切换,无代码分支)");
for (const h of hosts) h.stop();
e1.db.$client.close();

// ================= B) github-sync:双向同步 =================
const root2 = mkdtempSync(join(tmpdir(), "ghsync-"));
const state2 = join(root2, "state2");
const engine2 = new Engine(state2);
// fake GitHub API:记录评论;failMode=先 500 后退避重试
const comments = [];
let failMode = false;
const gh = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "POST" && /\/repos\/acme\/app\/issues\/\d+\/comments/.test(req.url)) {
      if (failMode) {
        res.writeHead(500).end("{}");
        return;
      }
      comments.push(JSON.parse(body).body);
      res.writeHead(201).end("{}");
      return;
    }
    res.writeHead(404).end();
  });
});
await new Promise((r) => gh.listen(0, "127.0.0.1", r));
const ghBase = `http://127.0.0.1:${gh.address().port}`;
// ext http registry + front server(等价 daemon 挂载)
const reg2 = new PluginHttpRegistry();
const front = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  void Promise.resolve(reg2.handle(req, res, url)).then((h) => {
    if (!h) {
      res.writeHead(404).end();
    }
  });
});
await new Promise((r) => front.listen(0, "127.0.0.1", r));
const port2 = front.address().port;

writeFileSync(join(state2, "plugins.json"), JSON.stringify([
  { module: join(process.cwd(), "tools/fixtures/github-sync.ts"), name: "github-sync", enabled: true, permissions: ["submit", "effect", "events", "http"], config: { base: ghBase, token: "t", bot_login: "bot", webhook_secret: "s3cr3t", user: "gh-user", dispatch_label: "cospi" } },
]));
const host2 = PluginHost.fromConfig({ stateDir: state2, engine: engine2, http: reg2 });
await host2.start();

const hook = async (event, payload, opts = {}) => {
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", opts.secret ?? "s3cr3t").update(raw).digest("hex");
  const res = await fetch(`http://127.0.0.1:${port2}/v1/plugin/github-sync/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": sig },
    body: raw,
  });
  return { s: res.status, b: await res.json().catch(() => null) };
};
const issueEv = (n, action, login = "human") => ({
  action,
  repository: { full_name: "acme/app" },
  actor: { login },
  issue: { number: n, title: `issue ${n}`, body: "细节在此", labels: [{ name: "cospi" }] },
});
const tickUntil = async (pred, rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    engine2.tick();
    await sleep(80);
    if (pred()) return true;
  }
  return pred();
};
const effectsOf = (once) => engine2.db.$client.prepare("SELECT * FROM effects WHERE once_key=?").all(once);

// L1 纯函数
ok(decideConflict(undefined) === "ignore" && decideConflict("queued") === "close" && decideConflict("working") === "hold_internal" && decideConflict("ready") === "settled", "decideConflict 三情形");
ok(classifyInbound({ bot_login: "bot", dispatch_label: "cospi" }, "issues", issueEv(9, "opened", "bot")).why.startsWith("echo"), "classify:bot 事件=回声吞(核心负向)");
ok(classifyInbound({ bot_login: "bot" }, "issue_comment", { sender: { login: "bot" } }).why.startsWith("echo"), "classify:bot 评论事件=回声吞");
ok(classifyInbound({ bot_login: "bot" }, "issues", { action: "edited", repository: { full_name: "a/b" }, issue: { number: 1, title: "t", labels: [] }, actor: { login: "x" } }).kind === "ignore", "classify:无标记=忽略");

// HMAC
ok((await hook("issues", issueEv(1, "opened"), { secret: "wrong" })).s === 401, "HMAC 验签失败=401");

// 派单 + 归并
const d1 = await hook("issues", issueEv(1, "opened"));
const t1 = d1.b?.ticketId;
ok(d1.s === 201 && !!t1, "带标 issue opened→建票");
const row1 = engine2.ticketByOrigin("github:acme/app#1");
ok(row1?.id === t1 && row1.user === "gh-user" && row1.channel === "github:acme/app", "票面 origin/user/channel 正确");
ok((await hook("issues", issueEv(1, "opened"))).b.action === "merged", "同 origin 再到达=归并不建票(双来源)");
ok(engine2.db.$client.prepare("SELECT COUNT(*) c FROM ticket WHERE origin='github:acme/app#1'").get().c === 1, "同 issue 只有一张票");
ok((await hook("issues", issueEv(2, "opened", "bot"))).b.action === "ignored", "活体防回声:bot 自发 opened 不派单");
ok(engine2.ticketByOrigin("github:acme/app#2") === undefined, "防回声后无票");

// 出站幂等回写:dispatch 即 queued → 评论
ok(await tickUntil(() => comments.length === 1), "stage.changed→回写评论落 GH");
ok(comments[0].startsWith(`cospi:stage:queued ticket=${t1}`), "评论带 cospi:stage 标记(服务端幂等锚点)");
// 失败→退避重试→成功且不重复
engine2.setStage(t1, "working");
failMode = true;
engine2.tick();
await sleep(120);
const wRow = effectsOf(`gh:${t1}:working`)[0];
ok(wRow?.status === "pending" && wRow?.last_error?.includes("500") && new Date(wRow.next_ts).getTime() > Date.now() - 500, "回写 500→退避重试排期(attempts 复用原行)");
engine2.db.$client.prepare("UPDATE effects SET next_ts=? WHERE once_key=?").run(new Date().toISOString(), `gh:${t1}:working`);
failMode = false;
ok(await tickUntil(() => comments.length === 2), "退避到期→重试成功");
engine2.setStage(t1, "working"); // 同 stage 再触发
ok(effectsOf(`gh:${t1}:working`).length === 1, "once 键:同一逻辑回写至多一行(重试不重复生效)");
engine2.tick();
await sleep(80);
ok(comments.length === 2, "重复回写无第二条 commit");
// 冲突三情形(活体)
const c1 = await hook("issues", issueEv(1, "closed"));
ok(c1.b?.verdict === "hold_internal" && c1.b?.applied === false && engine2.getTicket(t1).stage === "working", "外部 close 遇内部执行中→内部为准");
const d2 = await hook("issues", issueEv(3, "opened"));
const c3 = await hook("issues", issueEv(3, "closed"));
ok(c3.b?.verdict === "close" && c3.b?.applied === true && engine2.getTicket(d2.b.ticketId).stage === "ended", "外部 close 遇未落地→关单");
ok(engine2.db.$client.prepare("SELECT COUNT(*) c FROM assignment WHERE ticket_id=? AND status='cancelled'").get(d2.b.ticketId).c === 1, "关单连带作废 pending assignment");
ok((await hook("issues", { action: "closed", repository: { full_name: "acme/app" }, actor: { login: "h" }, issue: { number: 77, title: "t", labels: [] } })).b.verdict === "ignore", "无关联 issue 的 close=忽略");
ok(await tickUntil(() => comments.some((c) => c.includes(":stage:ended"))), "ended 也回写(两来源归并后回写仍锚定同一票)");
ok((await hook("issue_comment", { action: "created", sender: { login: "bot" }, repository: { full_name: "acme/app" }, issue: { number: 1, title: "t" } })).b.why.startsWith("echo"), "回写触发的评论 webhook=回声吞(闭环)");

host2.stop();
engine2.db.$client.close();
gh.close();
gh.closeAllConnections();
front.close();
front.closeAllConnections();
rmSync(root, { recursive: true, force: true });
rmSync(root2, { recursive: true, force: true });

// ================= C) 日对账 =================
const root3 = mkdtempSync(join(tmpdir(), "recon-"));
const { execFileSync } = await import("node:child_process");
const cli = join(process.cwd(), "packages/cli/src/main.ts");
const runRecon = (home, settlePath, tol) => {
  try {
    const out = execFileSync(process.execPath, [cli, "reconcile", "--settlement", settlePath, "--rate", "1000", "--tol", String(tol)], { env: { ...process.env, COSPI_HOME: home }, encoding: "utf8" });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout ?? "") };
  }
};
// 口径差在阈值内→ok 放行
const homeA = join(root3, "homeA");
const ea = new Engine(homeA);
ea.recordLedger({ gw_request_id: "r1", ts: new Date().toISOString(), user: "alice", channel: "gw", purpose: "worker", ticket: null, assignment: null, provider: "p", model_id: "m", model_class: "s", tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "remote", status: "ok", latency_ms: 1, http_status: 200, cost: 0.98 });
ea.db.$client.close();
const settle1 = join(root3, "settle-ok.json");
writeFileSync(settle1, JSON.stringify([{ user: "alice", points: 1000 }])); // 结算 1.0 vs 台账 0.98
const rA = runRecon(homeA, settle1, 0.5);
ok(rA.code === 0 && /ok\s+alice/.test(rA.out) && rA.out.includes("diff=+0.0200"), "日对账:阈值内 diff 放行");
// 超阈值→EXCEED + 非零退出(不静默改账)
const homeB = join(root3, "homeB");
new Engine(homeB).db.$client.close(); // 无台账
const settle2 = join(root3, "settle-bad.json");
writeFileSync(settle2, JSON.stringify([{ user: "alice", points: 1000 }]));
const rB = runRecon(homeB, settle2, 0.5);
ok(rB.code === 1 && rB.out.includes("EXCEED alice"), "日对账:超阈值 EXCEED+exit1");
rmSync(root3, { recursive: true, force: true });
if (fails) { console.log(`\n${fails} FAILURES`); process.exit(1); }
console.log("\nsync-test: all green");
