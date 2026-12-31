// issue#33 规范进化流闭环验收:需求→票→隔离分支 cospi/evolve/<ticket>→四道硬闸→outbox 幂等出站建变更单→原渠道回推。
// 注入式:零网络(fake fetch 注入插件)、零真 git 远端(临时 bare origin + 临时托管仓)、临时 state。
// 六场景:①保护路径命中硬拦 fail-closed 且分支无残留 ②验收命令失败不出站 ③互审同 model_alias 被拒
// ④once_key 重放不重复建单(fake MR provider 计数) ⑤回推走发起渠道且群聊产出不进群 ⑥happy path 返回 branch 且描述含四要素。
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { PathGuard, archiveToManifest } from "../packages/core/src/paths.ts";
import { MemVersionStore, contentDigest } from "../packages/core/src/stores.ts";
import { proposeEvolution } from "../packages/core/src/evolve.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";
import githubMr from "./fixtures/github-mr-stub.ts"; // issue#63:git-mr 已迁 marketplace,核心测试走 tools/ 专用桩

const { RepoFs } = await import(new URL("../packages/repofs/src/index.ts", import.meta.url).href);

let fails = 0;
const ok = (c, m) => {
  try {
    assert.ok(c, m);
  } catch {
    fails++;
    console.log(`FAIL ${m}`);
    return;
  }
  console.log(`ok   ${m}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const throwMsg = (fn) => {
  try {
    fn();
    return "";
  } catch (e) {
    return String(e && e.message ? e.message : e);
  }
};
const shRaw = (dir, args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sh = (dir, args) => shRaw(dir, args).trim();

const T = mkdtempSync(join(tmpdir(), "cospi-evolve-"));
// —— 临时 origin(bare)+ 种子仓:目标仓自带审计脚本桩(默认验收套件可跑)+ 可失败自定义命令 ——
sh(T, ["init", "-q", "--bare", "-b", "main", "o.git"]);
const origin = join(T, "o.git");
sh(T, ["clone", "-q", origin, "seed"]);
const seed = join(T, "seed");
sh(seed, ["checkout", "-q", "-b", "main"]);
writeFileSync(join(seed, "app.txt"), "line-a\n");
mkdirSync(join(seed, "tools"), { recursive: true });
writeFileSync(join(seed, "tools", "concept-audit.mjs"), 'console.log("concept-audit: clean (stub)");\n');
writeFileSync(join(seed, "tools", "grant-audit.mjs"), 'console.log("grant-audit: clean (stub)");\n');
writeFileSync(join(seed, "tools", "plugin-v2-test.mjs"), 'console.log("plugin-check: clean (stub)");\n');
writeFileSync(join(seed, "tools", "fail-check.mjs"), 'console.error("custom check boom");\nprocess.exit(1);\n');
sh(seed, ["add", "-A"]);
sh(seed, ["commit", "-qm", "seed"]);
sh(seed, ["push", "-q", "origin", "main"]);

// —— state:资产树 git 化(自进化只接受可核验 clean,issue#13 夹具);一切配置落 state 并随提交保持 clean ——
const state = join(T, "state");
mkdirSync(state, { recursive: true });
sh(state, ["init", "-q"]);
writeFileSync(join(state, ".gitignore"), "cospi.db\ncospi.db-*\ndaemon.pid\ndaemon.secret\nruntime/\nworkers/\nassets/\nsessions/\nlogs/\nwiki/\n");
const commitState = (msg) => {
  sh(state, ["add", "-A"]);
  sh(state, ["commit", "-qm", msg]);
};
commitState("base");
const engine = new Engine(state);
const guard = new PathGuard({ home: state });
const rfs = new RepoFs(guard);
rfs.add("demo", origin); // 复用 integrate 通道:托管仓注册表 + runtime/repos/<name>
const repoDir = join(state, "runtime", "repos", "demo");

// —— 补丁生成器:在种子克隆里改动,git diff 出真补丁 ——
const scratch = join(T, "scratch");
sh(T, ["clone", "-q", origin, "scratch"]);
const mkPatch = (files) => {
  sh(scratch, ["reset", "-q", "--hard", "origin/main"]);
  sh(scratch, ["clean", "-qfd"]);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(scratch, rel)), { recursive: true });
    writeFileSync(join(scratch, rel), content);
  }
  sh(scratch, ["add", "-A"]);
  return shRaw(scratch, ["diff", "--cached"]); // 原样保留:尾随换行是补丁完整性的一部分
};

// —— fake 托管平台(零网络):可注入 fetch,计数建单、描述留档;同 head 二次 POST=422(平台侧也不重复建) ——
const created = [];
const fakeFetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.includes("/repos/acme/app/pulls")) return { ok: false, status: 404, json: async () => ({}) };
  if (init.method === "POST") {
    const body = JSON.parse(init.body);
    if (created.some((c) => c.head === body.head)) {
      return { ok: false, status: 422, json: async () => ({ message: "A pull request already exists" }) };
    }
    const rec = { ...body, html_url: `https://example.invalid/acme/app/pull/${created.length + 1}` };
    created.push(rec);
    return { ok: true, status: 201, json: async () => ({ html_url: rec.html_url }) };
  }
  const ref = (new URL(u).searchParams.get("head") ?? "").split(":").pop();
  return {
    ok: true,
    status: 200,
    json: async () => created.filter((c) => c.head === ref).map((c) => ({ html_url: c.html_url, head: { ref: c.head } })),
  };
};

// —— 插件注入装载:api 走引擎效果队列(等价全局效果字语义),fetch 注入 ——
githubMr(
  {
    onEffect: (kind, h) => engine.on(kind, h),
    effect: (input) => engine.addEffect(input.kind, input.payload, input.once),
    log: () => {},
    stateDir: state,
  },
  { repo: "acme/app", base: "main", fetch: fakeFetch },
);

// —— 渠道回推面:真 ChannelManager(im_notify 恰好一次 + 群聊隔离),假适配器收文 ——
const channels = new ChannelManager({ baseUrl: "http://127.0.0.1:0/v1", db: engine.db });
const sent = [];
channels.register({
  name: "im",
  send: async (target, text) => {
    sent.push({ adapter: "im", target, text });
  },
  resolveTarget: (t) => (t.startsWith("grp") ? { kind: "group", id: t } : { kind: "dm", id: t }),
});
channels.register({
  name: "other",
  send: async (target, text) => {
    sent.push({ adapter: "other", target, text });
  },
});
engine.onReport = async (t, asg) => {
  await channels.notify(t, asg ?? undefined);
};

const tickUntil = async (pred, rounds = 60) => {
  for (let i = 0; i < rounds; i++) {
    engine.tick();
    await sleep(20);
    if (pred()) return true;
  }
  return pred();
};
const mkTicket = (text, over = {}) =>
  engine.submit({ text, trigger: "@local/im/alice", replyTo: "im:dm1", alias: "writer", repo: "demo", execHint: "external", ...over });
const propose = (ticket, patch, over = {}) =>
  proposeEvolution(engine, {
    ticket,
    title: "给 app.txt 加一行",
    patch,
    summary: "app.txt 增加一行(变更摘要锚)",
    risk: "低风险锚:仅追加一行",
    rollback: "git revert HEAD(回滚命令锚)",
    ...over,
  });
const branchOf = (t) => `cospi/evolve/${t}`;
const branchExists = (br) => {
  try {
    sh(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${br}`]);
    return true;
  } catch {
    return false;
  }
};
const effectRows = (once) => engine.db.$client.prepare("SELECT * FROM effects WHERE once_key=?").all(once);

// ① 保护路径命中被硬拦 fail-closed 且分支无残留
{
  const t = mkTicket("偷改安全文件");
  const r = propose(t.ticketId, mkPatch({ "packages/core/src/db.ts": "// tamper\n" }));
  ok(r.ok === false && /硬闸①/.test(r.reason), `硬拦 fail-closed:${r.reason ?? ""}`);
  ok(!branchExists(branchOf(t.ticketId)), "分支无残留");
  ok(!existsSync(join(state, "runtime", "worktrees", t.ticketId)), "worktree 无残留");
  ok(effectRows(`evolve:mr:${t.ticketId}`).length === 0, "硬拦不出站");
}

// ② 验收命令失败不出站(目标仓自定义命令 + 默认审计套件同跑)
{
  writeFileSync(join(state, "evolve.json"), JSON.stringify({ repos: { demo: { acceptance: [{ name: "custom-check", cmd: "node tools/fail-check.mjs" }] } } }));
  commitState("evolve.json");
  const t = mkTicket("验收失败场景");
  const r = propose(t.ticketId, mkPatch({ "app.txt": "line-a\nline-b\n" }));
  ok(r.ok === false && /硬闸②/.test(r.reason), `验收命令失败不出站:${r.reason ?? ""}`);
  ok(r.reason.includes("custom-check") && r.reason.includes("通过率"), "失败摘要进返回值(命令+通过率)");
  ok(effectRows(`evolve:mr:${t.ticketId}`).length === 0, "验收失败不出站(无出站单)");
  ok(!branchExists(branchOf(t.ticketId)), "验收失败不落分支残留");
  rmSync(join(state, "evolve.json"));
  commitState("drop evolve.json");
}

// ③ 互审同 model_alias 被拒(派生层硬闸 + 闸③ fail-closed;策略派生异构审者放行)
{
  const t = mkTicket("互审场景");
  const patch = mkPatch({ "app.txt": "line-a\nline-b\n" });
  // (a) 派生互审票同 model_alias:引擎层即拒——写的人不能审自己(技术不可绕过)
  const deriveMsg = throwMsg(() => engine.submit({ text: "互审", alias: "writer", reviewOf: t.ticketId, execHint: "external" }));
  ok(deriveMsg.includes("换执行体"), `互审同 model_alias 被拒(派生即拒):${deriveMsg}`);
  // (b) 绕过派生闸植入同名互审票 → 闸③ fail-closed
  const rv = engine.submit({ text: "互审", alias: "reviewer-x", reviewOf: t.ticketId, execHint: "external" });
  engine.db.$client.prepare("UPDATE ticket SET model_alias='writer' WHERE id=?").run(rv.ticketId);
  const r = propose(t.ticketId, patch);
  ok(r.ok === false && /互审/.test(r.reason), `闸③拒同名互审票:${r.reason ?? ""}`);
  ok(!branchExists(branchOf(t.ticketId)), "互审被拒不落分支残留");
  // (c) 互审策略派生异构审者 → 过闸,派生 reviewOf 票带不同 model_alias
  writeFileSync(join(state, "review_policy.json"), JSON.stringify({ write_aliases: ["writer"], review_aliases: ["reviewer-x"] }));
  commitState("review policy");
  const t2 = mkTicket("互审场景2");
  const r2 = propose(t2.ticketId, patch);
  ok(r2.ok === true, `异构互审过闸:${r2.ok ? r2.branch : r2.reason}`);
  const derived = engine.db.$client.prepare("SELECT * FROM ticket WHERE review_of=?").all(t2.ticketId);
  ok(derived.some((d) => d.model_alias === "reviewer-x"), "支持派生 reviewOf 票(异构 model_alias)");
  ok(effectRows(`evolve:mr:${t2.ticketId}`).length === 1, "互审过闸照常出站");
  rmSync(join(state, "review_policy.json"));
  commitState("drop review policy");
}

// ④ once_key 重放不重复建单(fake MR provider 计数)
{
  const t = mkTicket("重放幂等场景");
  const patch = mkPatch({ "app.txt": "line-a\nline-c\n" });
  const r = propose(t.ticketId, patch);
  ok(r.ok === true, `出站建单:${r.ok ? r.branch : r.reason}`);
  const branch = branchOf(t.ticketId);
  ok(await tickUntil(() => created.some((c) => c.head === branch)), "出站建单落 fake 平台");
  // 重放一:同请求 proposeEvolution 再来 → 同答案,不二次建单
  const replay = propose(t.ticketId, patch);
  ok(replay.ok === true && replay.branch === branch, "重放同答案(幂等)");
  ok(effectRows(`evolve:mr:${t.ticketId}`).length === 1, "once_key:同一逻辑出站至多一行");
  // 异请求撞同票:单票单变更,拒
  const other = propose(t.ticketId, mkPatch({ "app.txt": "line-a\nline-z\n" }));
  ok(other.ok === false && /单票单变更/.test(other.reason), `同票异请求被拒:${other.ok ? "" : other.reason}`);
  // 重放二:出站效果行强制回 pending(崩溃重放)→ handler 重跑仍归并既有单
  engine.db.$client.prepare("UPDATE effects SET status='pending', next_ts=? WHERE once_key=?").run(new Date().toISOString(), `evolve:mr:${t.ticketId}`);
  ok(await tickUntil(() => effectRows(`evolve:mr:${t.ticketId}`)[0]?.status === "done"), "崩溃重放效果收口");
  await sleep(50);
  ok(created.filter((c) => c.head === branch).length === 1, "重放不重复建单(fake provider 计数=1)");
}

// ⑤ 回推走发起渠道且群聊产出不进群(im_notify 恰好一次)
{
  const t = mkTicket("回推场景(dm)", { replyTo: "im:dm1" });
  const r = propose(t.ticketId, mkPatch({ "app.txt": "line-a\nline-d\n" }));
  ok(r.ok === true, `dm 出站:${r.ok ? r.branch : r.reason}`);
  const branch = branchOf(t.ticketId);
  ok(await tickUntil(() => created.some((c) => c.head === branch)), "dm:变更单已建");
  const url = created.find((c) => c.head === branch)?.html_url ?? "";
  ok(await tickUntil(() => url !== "" && sent.some((s) => s.text.includes(url))), "链接经原渠道回推");
  const linkMsgs = () => sent.filter((s) => s.text.includes(url));
  ok(linkMsgs().every((s) => s.adapter === "im" && s.target === "dm1"), "回推走发起渠道(im:dm1,不走旁路渠道)");
  // im_notify 恰好一次:回推行强制重放 → 不重发
  engine.db.$client.prepare("UPDATE effects SET status='pending', next_ts=? WHERE once_key=?").run(new Date().toISOString(), `deliver:mr:${t.ticketId}`);
  ok(await tickUntil(() => effectRows(`deliver:mr:${t.ticketId}`)[0]?.status === "done"), "回推效果重放收口");
  await sleep(50);
  ok(linkMsgs().length === 1, "im_notify 恰好一次(重放不重发)");

  // 群票(非 public):产出(链接)不进群,群内只留状态摘要
  const g = mkTicket("回推场景(群)", { replyTo: "im:grp-a" });
  const r2 = propose(g.ticketId, mkPatch({ "app.txt": "line-a\nline-e\n" }));
  ok(r2.ok === true, `群出站:${r2.ok ? r2.branch : r2.reason}`);
  const branch2 = branchOf(g.ticketId);
  ok(await tickUntil(() => created.some((c) => c.head === branch2)), "群:变更单已建");
  const url2 = created.find((c) => c.head === branch2)?.html_url ?? "";
  ok(await tickUntil(() => sent.some((s) => s.target === "grp-a")), "群渠道有状态回推");
  ok(!sent.some((s) => s.target === "grp-a" && s.text.includes(url2)), "群聊产出不进群(链接零泄漏)");
  ok(!sent.some((s) => s.target === "grp-a" && s.text.includes("变更摘要锚")), "群内只留摘要(产出全文不进群)");
}

// ⑥ happy path 返回 branch 且描述含四要素
{
  const t = mkTicket("happy path", { replyTo: "im:dm1" });
  const r = proposeEvolution(engine, {
    ticket: t.ticketId,
    title: "给 app.txt 加一行",
    patch: mkPatch({ "app.txt": "line-a\nline-b\n" }),
    summary: "app.txt 增加 line-b(需求摘要锚)",
    risk: "低风险锚:仅追加一行",
    rollback: "git revert HEAD(回滚命令锚)",
  });
  ok(r.ok === true && r.branch === branchOf(t.ticketId), `happy path 返回 branch:${JSON.stringify(r)}`);
  const count = sh(repoDir, ["rev-list", "--count", `origin/main..${branchOf(t.ticketId)}`]);
  ok(count === "1", `单票单变更:一票一分支一提交(${count})`);
  ok(await tickUntil(() => created.some((c) => c.head === branchOf(t.ticketId))), "happy:变更单已建");
  const mr = created.find((c) => c.head === branchOf(t.ticketId)) ?? { head: "", base: "", body: "" };
  // 描述四要素:需求来源(ticket/发起人/渠道)、变更摘要、验收结果、风险与回滚命令
  ok(mr.body.includes(t.ticketId) && mr.body.includes("发起人: alice") && mr.body.includes("渠道: im"), "描述含需求来源(ticket/发起人/渠道=trigger 解析)");
  ok(mr.body.includes("需求摘要锚"), "描述含变更摘要");
  ok(mr.body.includes("concept-audit") && mr.body.includes("✓") && mr.body.includes("通过率"), "描述含自动验收结果(命令+通过率)");
  ok(mr.body.includes("低风险锚") && mr.body.includes("回滚命令锚") && mr.body.includes("git revert"), "描述含风险与回滚命令");
  ok(mr.head === branchOf(t.ticketId) && mr.base === "main", "变更单指向隔离分支×基线");
}

// issue#76 契约回填:产出补丁 → 版本层(「基线版本 → 产出提交/补丁 → 评审合入」的版本追溯面)
{
  const vs = new MemVersionStore();
  const base = archiveToManifest(vs, { files: [{ path: "app.txt", size: 7, sha256: contentDigest("line-a\n"), data: Buffer.from("line-a\n") }] }, { author: "writer", reason: "基线" });
  const t = mkTicket("版本层回填:产出进版本层");
  const r = propose(t.ticketId, mkPatch({ "app.txt": "line-a\nline-b\n" }), { versions: vs, baseline: base });
  ok(r.ok === true, `带 versions 的 propose 照常过四道闸:${r.ok ? r.branch : r.reason}`);
  const m = r.ok && r.assets ? vs.getManifest(r.assets) : null;
  ok(!!m && m.parent === base, "产出 manifest 父=基线版本(父链可追溯)");
  const entry = m?.entries.find((e) => e.path === "app.txt") ?? null;
  const blob = entry ? vs.getBlob(entry.digest) : null;
  ok(!!blob && Buffer.from(blob).toString().includes("line-b"), "内容可回看(任一版本 manifest + blob 复核产出)");
  const rows = engine.db.$client.prepare("SELECT payload FROM effects WHERE kind='create_mr'").all();
  const last = rows[rows.length - 1];
  ok(!!last && JSON.parse(last.payload).assets === r.assets, "MR 消费面带 assets digest(评审合入可 fetch→verify→materialize 复核)");
}
engine.db.$client.close();

rmSync(T, { recursive: true, force: true });
if (fails) {
  console.error(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nevolve-test: all green");
