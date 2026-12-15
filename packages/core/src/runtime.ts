// issue#22 唯一 runtime 上下文:home(资产树,git 真源)+ runtime(运行树,不进 git)一次解析、全员注入同一份——
// 消灭 stateDir / COSPI_RUNTIME 两套路径各自混算的旧面。所有落点解析(RepoFs/PathGuard/备份)都吃这份。
import { join, resolve } from "node:path";

/** issue#52 节点身份(防多机脑裂):cospi.json 持久化,生成一次后不变。 */
export interface NodeIdentity {
  /** 稳定短 ID(首建/首启生成;跨节点信封的 from 字段)。 */
  id: string;
  /** primary=常驻主节点;satellite=便携/从节点(缺省 primary;定时任务与 IM 渠道按此互斥)。 */
  role: "primary" | "satellite";
}

export interface RuntimeContext {
  /** 资产树根(COSPI_HOME 语义:配置/技能/工作流/工作区/插件,git 真源)。 */
  home: string;
  /** 运行树根(COSPI_RUNTIME ?? <home>/runtime,不进 git)。 */
  runtime: string;
  /** issue#52:节点身份(only_on 门与跨节点信封消费;缺省 primary 单机)。 */
  node: NodeIdentity;
}

/**
 * issue#22 耐久性三类(备份/恢复与 GC 的统一口径,谁丢谁重建由此定):
 * - persistent 持久事实:库(authz/记忆/台账/审批/env_kv)、版本化声明(config/)、个人工作区——丢了不可重建,备份必收。
 * - rebuildable 可重建缓存:wiki 索引、克隆的 repos——名义上可从真源重扫/重克隆,但其中的未推送分支
 *   不可重建,故备份仍收 repos/(分支随包走,restore 校验分支头)。
 * - scratch 一次性:tmp/、worktrees/ 残件、会话残件——终态即删/可由分支重建,永不备份。
 */
export const DURABILITY = {
  persistent: ["cospi.db", "config/", "workspaces/"],
  rebuildable: ["wiki/", "runtime/repos/"],
  scratch: ["runtime/tmp/", "runtime/cache/", "runtime/worktrees/", "workers/"],
} as const;

/** 唯一解析口:COSPI_HOME 显式覆写优先(调用方已定 home),runtime=COSPI_RUNTIME ?? <home>/runtime。 */
export function resolveRuntime(home: string, env: { COSPI_RUNTIME?: string } = process.env, node: NodeIdentity = { id: "local", role: "primary" }): RuntimeContext {
  return { home: resolve(home), runtime: resolve(env.COSPI_RUNTIME ?? join(home, "runtime")), node };
}
