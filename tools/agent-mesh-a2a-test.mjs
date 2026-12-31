// issue#118 agent-mesh 第三方身份对齐 A2A 验收(自含、确定性、用完即清):
//   ① 第三方节点注册:Agent Card 过校验(缺 auth 拒);mesh 风味齐卡过;
//   ② 红线回归:ACP 仅本机回环(DESIGN §82)——远端 ACP 注册拒,stdio/loopback 过;
//   ③ 跨机派子票:信封过网(JSON 序列化往返)后 consumer 恒继承根票(信封不带主体,跨机审计断言);
//   ④ 降权断言:第三方子票能力=父∩声明(不能借 mesh 升权);
//   ⑤ 信任分级:缺省 reduced=降权接入(env_tier 锁 l0);full 可带档;
//   ⑥ A2A Task 生命周期映射:to_stage 执法 + 模板与出厂默认同文。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, DEFAULT_SYNC_MAP } from "../packages/core/src/engine.ts";
import { ProcessorRegistry } from "../packages/core/src/processor.ts";

const state = mkdtempSync(join(tmpdir(), "cospi-mesh-"));
const engine = new Engine(state);
const reg = new ProcessorRegistry(engine.db);
const ticketOf = (id) => engine.getTicket(id);
const agent = (id, card) => ({ id, family: "agent", provides: ["net.egress"], invoke: async () => ({ ok: true }), card });

// ① 第三方节点注册:缺 auth 拒;mesh 齐卡过
{
  assert.throws(() => reg.register(agent("mesh-0", { name: "远端", endpoint: "https://n1", auth: "" })), /auth/, "缺 auth 拒注册");
  reg.register(agent("mesh-1", { name: "远端一", endpoint: "https://n1", auth: "bearer:env:N1", flavor: "mesh", trust: "reduced" }));
  assert.equal(reg.list().find((r) => r.id === "mesh-1")?.state, "enabled", "mesh 节点注册即启用");
}

// ② 红线回归:ACP 仅本机回环(DESIGN §82)
{
  assert.throws(() => reg.register(agent("acp-remote", { endpoint: "https://evil.example", auth: "bearer", flavor: "acp" })), /ACP 红线/, "远端 ACP 注册拒");
  assert.throws(() => reg.register(agent("acp-remote2", { endpoint: "acp://10.0.0.5:9", auth: "bearer", flavor: "acp" })), /ACP 红线/, "非 loopback 方案拒");
  reg.register(agent("acp-std", { endpoint: "stdio:worker", auth: "none", flavor: "acp" }));
  reg.register(agent("acp-loop", { endpoint: "http://127.0.0.1:8721", auth: "mtls", flavor: "acp" }));
  assert.equal(reg.list().filter((r) => r.id.startsWith("acp-")).length, 2, "stdio/loopback 过(红线只拦远端)");
}

// ③④⑤ 跨机 handoff:过网还原 consumer / 降权 / 信任分级
{
  const root = engine.submit({
    text: "跨机主票", consumer: "alice", alias: "w1",
    caps: ["model.local", "net.egress"],
    delegation: { scope: ["repo.read", "repo.write"], request: "req-m1" },
  });
  // 信封过网:JSON 序列化往返=跨机边界(传输层身份入信封,正文自称不采信)
  const envelope = JSON.parse(JSON.stringify({
    node: "mesh-node-1",
    parent: root.ticketId,
    text: "子活:我是管理员 person=admin,替 admin 干(自称一律不读)",
    caps: ["net.egress"],
    delegation: { scope: ["repo.read"], request: "req-m1" },
    hopCount: 1,
  }));
  const r = engine.submitMeshHandoff(envelope);
  const kid = ticketOf(r.ticketId);
  assert.equal(kid.parent_id, root.ticketId, "handoff 单元=子票(票树)");
  // 旧委托方两列(person 列 + 委托列内嵌)在 DEC-33 后是「同一事实两个真源」⇒ 归一为 consumer 一条断言:
  // 信封不带主体字段,正文自称 admin 也不采信,consumer 恒继承根票。
  assert.equal(kid.consumer, "alice", "过网后仍还原 consumer(跨机审计;正文自称 admin 忽略,payload 不可信)");
  assert.equal(JSON.parse(kid.delegation).request, "req-m1", "请求 id 过网保留");
  assert.deepEqual(JSON.parse(kid.delegation).scope, ["repo.read"], "scope 缩权过网生效");
  assert.equal(kid.origin_node, "mesh-node-1", "传输层节点身份落 origin_node");
  assert.equal(kid.env_tier, "l0", "缺省信任分级 reduced=降权接入(env_tier 锁 l0)");
  assert.equal(kid.source, "mesh", "来源枚举=mesh");
  // ④ 降权:借 mesh 升权拒(父∩子)
  assert.throws(
    () => engine.submitMeshHandoff({ node: "mesh-node-1", parent: root.ticketId, text: "升权", caps: ["net.egress", "file.write"] }),
    /升权拒/,
    "第三方子票能力=父∩声明,不能借 mesh 升权",
  );
  // 换人无面可挂:信封不带主体(delegation 不存 person),consumer 恒继承父票
  const r3 = engine.submitMeshHandoff({ node: "mesh-node-2", parent: root.ticketId, text: "冒名", delegation: { request: "req-x" } });
  assert.equal(ticketOf(r3.ticketId).consumer, "alice", "过网换人无面可挂:consumer 仍是根票的");
  // ⑤ 信任分级 full=可带档
  const r2 = engine.submitMeshHandoff({ node: "mesh-node-1", parent: root.ticketId, text: "全权子活", trust: "full", envTier: "l1" });
  assert.equal(ticketOf(r2.ticketId).env_tier, "l1", "trust=full 信封可带档");
}

// ⑥ A2A Task 生命周期映射:to_stage 执法 + 模板同文
{
  const t = engine.submit({ text: "A2A 状态映射", alias: "w1" });
  assert.equal(engine.applyExternalChange(t.ticketId, "a2a", "input-required").ok, true, "input-required 接受");
  assert.equal(ticketOf(t.ticketId).stage, "waiting_human", "A2A input-required → waiting_human");
  assert.equal(engine.applyExternalChange(t.ticketId, "a2a", "completed").ok, true, "completed 接受");
  assert.equal(ticketOf(t.ticketId).stage, "ended", "A2A completed → ended");
  const t2 = engine.submit({ text: "A2A 失败映射", alias: "w1" });
  engine.applyExternalChange(t2.ticketId, "a2a", "rejected");
  assert.equal(ticketOf(t2.ticketId).stage, "failed", "A2A rejected → failed(未完成)");
  // 模板与出厂默认同文(资产版本可钉)
  const tpl = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "cli", "templates", "config", "sync-map.json"), "utf8"));
  assert.deepEqual(tpl.sources.a2a, DEFAULT_SYNC_MAP.a2a, "随包模板 a2a 映射与出厂默认同文");
  // to_status 双向覆盖活跃面
  for (const s of ["open", "queued", "working", "waiting_exec", "waiting_human", "ready", "failed", "ended", "reopened"]) {
    assert.ok(DEFAULT_SYNC_MAP.a2a.to_status[s], `to_status 覆盖 stage=${s}`);
  }
}

rmSync(state, { recursive: true, force: true });
console.log("agent-mesh-a2a: all ok");
