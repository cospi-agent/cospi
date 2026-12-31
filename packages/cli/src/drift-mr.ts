/**
 * issue#38 第二半:漂移「转 MR」闭环的装配件(把 drift 守卫接到进化流上的那截线)。
 *
 * 为什么单拆一个文件:proposeEvolution 只认**已存在且绑了托管仓**的进化票,而 drift 侧给的 ticket
 * 是 `drift-<ts>`(归档/丢弃用的快照号,不是票)。直接拿它去 proposeEvolution 必败在「票不存在」,
 * 于是 propose 永远只出「转 MR 未通过」,闭环空转。这里补掉缺的两步:
 *   ① 认仓:漂移处必须是 runtime/repos/<name> 下的托管仓副本;不是就明说「只入档不建 MR」(诚实拒绝);
 *   ② 建票:为该漂移现铸一张 execHint=external 的进化票(external=不给本地 worker 派单,
 *      派了就等于让 worker 自审自己写的补丁),再把票连同补丁交给 proposeEvolution 走四道硬闸。
 * 单独成文件也要能被 tools/drift-test.mjs 直接 import——闭环真伪必须由 CI 说得出口。
 */
import { join, resolve } from "node:path";
import { PathGuard, formatTrigger, proposeEvolution, type DriftPropose, type Engine, type RuntimeContext } from "@cospi/core";
import { RepoFs } from "@cospi/repofs";

/** 漂移处 → 托管仓注册名(按 runtime/repos/<name> 的物理落点反查);非托管仓副本=undefined。 */
function managedRepoAt(rfs: RepoFs, rt: RuntimeContext, dir: string): string | undefined {
  return Object.keys(rfs.list()).find((name) => resolve(join(rt.runtime, "repos", name)) === resolve(dir));
}

/** 产出 driftGuard.onPropose:漂移的「转 MR」真能跑通四道硬闸;认不出的漂移处一律诚实拒绝。 */
export function createDriftPropose(engine: Engine, rt: RuntimeContext): DriftPropose {
  const rfs = new RepoFs(new PathGuard({ home: rt.home, runtime: rt.runtime }));
  return (o, ctx) => {
    const repo = managedRepoAt(rfs, rt, ctx.dir);
    if (!repo) return { ok: false, reason: `漂移处 ${ctx.dir} 不是托管仓副本:补丁只入档,不建 MR` };
    // 先建票:proposeEvolution 认的是真票(且必须绑了 repo),不是 drift-<ts> 快照号。
    const t = engine.submit({ text: o.title, trigger: formatTrigger({ instance: engine.nodeId, lane: "cospi", identity: "cospi" }), repo, execHint: "external" });
    if (!engine.getTicket(t.ticketId)?.repo) return { ok: false, reason: `进化票 ${t.ticketId} 未绑定托管仓 ${repo}:拒绝建 MR` };
    return proposeEvolution(engine, { ...o, ticket: t.ticketId });
  };
}
