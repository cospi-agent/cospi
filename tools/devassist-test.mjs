// M18 开发助手验收(§46 / 设计单 07):破坏性四档、不可逆档 dry-run 两阶段+人批、
// review 换执行体硬闸、create_approval 窄接口(宿主校验 fail-closed)。引擎级,CI 常跑。
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { createRouterTools } from "../packages/router/src/tools.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

const state = mkdtempSync(join(tmpdir(), "devassist-"));
// #30 dirty 闸三态:不可逆档只接受可核验的 clean——fixture 状态树必须 git 化,否则 unknown fail-closed。
execFileSync("git", ["init", "-q"], { cwd: state });
writeFileSync(join(state, ".gitignore"), "cospi.db\ncospi.db-*\ndaemon.pid\ndaemon.secret\nruntime/\nworkers/\nassets/\nsessions/\nlogs/\n"); // 库/运行面不进资产树版本(同 create 布局)
execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: state });
execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"], { cwd: state });
const engine = new Engine(state);
const launched = [];
engine.on("launch_worker", (p) => {
  launched.push(String(p.assignmentId));
});

const assignmentOf = (ticketId) =>
  engine.db.$client.prepare("SELECT id FROM assignment WHERE ticket_id=? ORDER BY created_ts").all(ticketId);
const throwMsg = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
};

// ---- review 换执行体硬闸:写的人不能审自己的活 ----
const t1 = engine.submit({ text: "写支付模块", alias: "claude", user: "alice" });
ok(throwMsg(() => engine.submit({ text: "审 t1", alias: "claude", reviewOf: t1.ticketId }))?.includes("换执行体"), "同 alias review=拒(fail-closed)");
ok(throwMsg(() => engine.submit({ text: "审 ghost", alias: "gpt", reviewOf: "tkt_nope" }))?.includes("不存在"), "reviewOf 不存在=拒");
const t2 = engine.submit({ text: "审 t1 的实现", alias: "gpt", reviewOf: t1.ticketId });
ok(engine.getTicket(t2.ticketId)?.review_of === t1.ticketId && engine.getTicket(t2.ticketId)?.model_alias === "gpt", "换执行体 review 建票带 review_of");

// ---- 破坏性四档:默认 readonly,档位落票面 ----
ok(engine.getTicket(t1.ticketId)?.destructive === "readonly", "默认档=readonly");
const tR = engine.submit({ text: "触发 CI", destructive: "reversible" });
ok(engine.getTicket(tR.ticketId)?.destructive === "reversible", "reversible 档落票面");

// ---- 不可逆档:dry-run 两阶段 + 人批 ----
const dryFlow = () => {
  const r = engine.submit({ text: "迁移生产库表结构", destructive: "irreversible", alias: "claude" });
  const t = engine.getTicket(r.ticketId);
  ok(t.dryrun === "plan", "irreversible 提交即 plan 态(只准计划)");
  const aid = assignmentOf(r.ticketId)[0].id;
  engine.finishAssignment(aid, true, { result: "PLAN: 1) 全量备份 2) 变更脚本 3) 校验行数 4) 回滚=还原备份" });
  return r.ticketId;
};

// 拒绝路径
const t3 = dryFlow();
const t3row = engine.getTicket(t3);
ok(t3row.dryrun === "awaiting" && t3row.stage === "waiting_human", "清单落库→等人批(不批不落地)");
ok(t3row.report?.startsWith("PLAN:"), "报告即 dry-run 清单");
const stack3 = JSON.parse(t3row.human);
ok(stack3.at(-1).role === "approval" && stack3.at(-1).options.join() === "批准执行,拒绝", "审批人回合:候选固定两枚");
ok(engine.replyHuman(t3, "拒绝").ok && engine.getTicket(t3).dryrun === "rejected" && engine.getTicket(t3).stage === "ended", "拒绝→收口不留尾巴");

// 批准路径:建执行派遣(计划随票面给 worker)
const t4 = dryFlow();
ok(engine.replyHuman(t4, "批准执行").ok, "批准放行");
const t4row = engine.getTicket(t4);
ok(t4row.dryrun === "approved" && t4row.stage === "queued", "批准→执行态");
ok(assignmentOf(t4).length === 2, "批准后建第二个派遣(执行)");
const aid2 = assignmentOf(t4)[1].id;
ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM effects WHERE kind='launch_worker' AND status='pending' AND payload LIKE ?").get(`%"assignmentId":"${aid2}"%`).c === 1, "执行派遣挂 launch_worker(计划+执行两派遣各有其效果)");

// 超时 fail-closed:审批不允许超时自动批准
const t5 = dryFlow();
{
  const row = engine.getTicket(t5);
  const stack = JSON.parse(row.human);
  stack[stack.length - 1].deadline_ts = new Date(Date.now() - 1000).toISOString();
  engine.db.$client.prepare("UPDATE ticket SET human=? WHERE id=?").run(JSON.stringify(stack), t5);
}
ok(engine.recoverHumanTimeouts() >= 1, "过期审批人回合被回收");
const t5row = engine.getTicket(t5);
ok(t5row.dryrun === "rejected" && t5row.stage === "ended" && JSON.parse(t5row.human).at(-1).answer === "拒绝" && JSON.parse(t5row.human).at(-1).assumed === true, "审批超时=按拒绝收口(不可逆动作不许超时自动批,负向核心)");

// ---- create_approval 窄接口:宿主校验 fail-closed ----
writeFileSync(join(state, "approval-templates.json"), JSON.stringify({
  deploy: { fields: { env: { required: true, enum: ["staging", "prod"] }, reason: { required: true } } },
}));
const audit = [];
const tools = createRouterTools(engine, "alice", "cli", audit);
const ap = (template_id, fields) => tools.create_approval.execute({ template_id, fields });
const good = await ap("deploy", { env: "staging", reason: "hotfix-42" });
ok(good.ok === true && String(good.ref).startsWith("apr_"), "合法审批单→ref");
ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM effects WHERE kind='create_approval'").get().c === 1, "入 effects 队列(公司集成插件消费)");
// once_key 幂等:同请求者+模板+字段的逻辑审批只入队一次(重放/重试不重复开单)
await ap("deploy", { env: "staging", reason: "hotfix-42" });
await ap("deploy", { env: "staging", reason: "hotfix-42" });
ok(engine.db.$client.prepare("SELECT COUNT(*) c FROM effects WHERE kind='create_approval'").get().c === 1, "once_key:同模板+字段重复提交只入队一次");
ok((await ap("deploy", { env: "prod" })).ok === false, "缺必填字段=拒");
ok((await ap("deploy", { env: "dev", reason: "x" })).error?.includes("越界"), "枚举越界=拒");
ok((await ap("deploy", { env: "staging", reason: "x", extra: "y" })).error?.includes("未知字段"), "未知字段=拒");
ok((await ap("nope", {})).error?.includes("未知模板"), "未知模板=拒");
rmSync(join(state, "approval-templates.json"));
ok((await ap("deploy", { env: "staging", reason: "x" })).ok === false, "无注册表=拒(热加载,删了就不认)");

engine.db.$client.close();
rmSync(state, { recursive: true, force: true });
if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\ndevassist-test: all green");
