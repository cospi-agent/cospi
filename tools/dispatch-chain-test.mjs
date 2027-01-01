// #346:dispatch.route → ProcessorRegistry.dispatch() 生产派发链台架
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { ProcessorRegistry } from "../packages/core/src/processor.ts";

let pass = 0;
function ok(cond, msg) { assert.ok(cond, msg); pass++; console.log(`  ✓ ${msg}`); }

const state = mkdtempSync(join(tmpdir(), "cospi-346-"));

try {
  // 建 cospi.json 让 Engine 有 nodeId
  mkdirSync(join(state, "config"), { recursive: true });
  writeFileSync(join(state, "cospi.json"), JSON.stringify({ node_id: "test-node" }));

  // 无 processors 注入 + 无 executors.json ⇒ routeDispatch 落人工(无人覆盖)⇒ dispatched=false
  const engine1 = new Engine(state);
  const t1 = engine1.submit({ text: "no-proc", caps: ["code"] });
  const r1 = await engine1.dispatchByRoute(t1.ticketId);
  ok(r1.dispatched === false, "无 processors + 无 executors ⇒ dispatched=false");
  ok(r1.decision === "waiting_human", "无 processors + 无 executors ⇒ waiting_human");

  // 空 need ⇒ 落人工(DEC-03)
  const t2 = engine1.submit({ text: "empty-need" });
  const r2 = await engine1.dispatchByRoute(t2.ticketId);
  ok(r2.dispatched === false, "空 need ⇒ dispatched=false");
  ok(r2.decision === "waiting_human", "空 need ⇒ waiting_human");

  // 有 processors 注入 + executors.json 有匹配条目 ⇒ 生产路径可达
  // routeDispatch 的 rule 槽查 executors.json(this.registry()),ProcessorRegistry.dispatch() 是执行层。
  // 两层都要有对应条目:executors.json 给决策选面,ProcessorRegistry 给实际 invoke。
  writeFileSync(join(state, "executors.json"), JSON.stringify([
    { id: "test-proc", caps: ["code"], enabled: true },
  ]));
  const procRegistry = new ProcessorRegistry(engine1.db);
  let invokeCalled = false;
  procRegistry.register({
    id: "test-proc",
    family: "local",
    provides: ["code"],
    invoke: async () => { invokeCalled = true; return { ok: true, output: "done" }; },
  });
  const engine2 = new Engine(state, { processors: procRegistry });
  const t3 = engine2.submit({ text: "with-proc", caps: ["code"] });
  const r3 = await engine2.dispatchByRoute(t3.ticketId);
  ok(r3.dispatched === true, "有 processors + executors.json ⇒ dispatched=true");
  ok(invokeCalled, "ProcessorRegistry.dispatch() 被调用(生产路径可达)");
  ok(r3.processor === "test-proc", `派发到 test-proc: ${r3.processor}`);

  // select() 空 ⇒ fail-closed 不硬派
  const t4 = engine2.submit({ text: "no-cover", caps: ["nonexistent"] });
  const r4 = await engine2.dispatchByRoute(t4.ticketId);
  ok(r4.dispatched === false, "无人覆盖 ⇒ dispatched=false(fail-closed)");

  // compatWarn = 警告+照常尝试(不硬拦)
  const procRegistry2 = new ProcessorRegistry(engine1.db);
  procRegistry2.register({
    id: "warn-proc",
    family: "local",
    provides: ["code"],
    compat: () => ({ ok: false, detail: "test warning" }),
    invoke: async () => ({ ok: true, output: "warned" }),
  });
  const engine3 = new Engine(state, { processors: procRegistry2 });
  const t5 = engine3.submit({ text: "compat-warn", caps: ["code"] });
  const r5 = await engine3.dispatchByRoute(t5.ticketId);
  ok(r5.dispatched === true, "compatWarn ⇒ 照常尝试(dispatched=true)");
  ok(r5.compatWarn?.includes("test warning"), "compatWarn 带出警告");

  // 子票能力 = 父 ∩ 声明(降权链)
  const tParent = engine2.submit({ text: "parent", caps: ["code", "review"] });
  const tChild = engine2.submit({ text: "child", caps: ["code"], parent: tParent.ticketId });
  const rChild = await engine2.dispatchByRoute(tChild.ticketId);
  ok(rChild.dispatched === true, "子票(code ⊆ test-proc.provides)派发成功");

  console.log(`\n${pass} passed, OK`);
} finally {
  rmSync(state, { recursive: true, force: true });
}