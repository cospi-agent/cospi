/**
 * 自我进化(§47 / 设计单 08)的宿主侧纯件——本单的核心不是生成能力,是**验证与回滚能力**。
 *
 * 三件不可绕过的执法点:
 *  1. checkPatchPaths:不可自改清单(硬拦,fail-closed)——策略/守卫/审计/台账/鉴权五类的
 *     实现载体 + Effects 表结构/迁移脚本/CI 配置/本清单自身。自进化候选改到这些路径=直接拒,
 *     不看 diff 内容(改写措辞绕不过路径判定)。
 *  2. replayCompare:重放对照"更好"的判定式——完成不回退是底线,质量升或成本降(≥5%)才叫更好,
 *     成本暴涨(>1.5×)一票否决。判定是纯函数,不信模型自评。
 *  3. decaySkills/capSkills:库膨胀治理——长期不命中自动归档、规模上限只留高命中。
 *
 * 审批与落库形态(§47.5):diff + 回放对照 + 成本差 一次人批;每个候选=隔离分支上**一条可单独
 * revert 的 commit**,禁止批量。自修改执行档走最保守(VM 沙箱 + 人工合并)。
 */

export interface ReplayOutcome {
  /** 客观完成判定(L3 的证据行率/收口),不信自评 */
  completed: boolean;
  /** 同口径成本(tokens 或 CNY) */
  cost: number;
  /** 0-1 质量分(可选;缺省=完成?1:0) */
  quality?: number;
}

export interface ReplayCompareResult {
  better: boolean;
  reason: "completed-fixed" | "completed-regressed" | "quality-up" | "cost-down" | "quality-down" | "no-signal";
  costDelta: number;
}

/** "更好"判定式(§47.3):完成不回退 ∧ (质量严格升 ∨ (质量持平 ∧ 成本降≥5%)) ∧ 成本≤1.5×。 */
export function replayCompare(oldR: ReplayOutcome, newR: ReplayOutcome, opts: { costTolerance?: number } = {}): ReplayCompareResult {
  const costTol = opts.costTolerance ?? 1.5;
  const costDelta = newR.cost - oldR.cost;
  const ratio = oldR.cost > 0 ? newR.cost / oldR.cost : newR.cost > 0 ? Number.POSITIVE_INFINITY : 1;
  if (oldR.completed && !newR.completed) return { better: false, reason: "completed-regressed", costDelta };
  if (!oldR.completed && newR.completed) return { better: true, reason: "completed-fixed", costDelta };
  const qo = oldR.quality ?? (oldR.completed ? 1 : 0);
  const qn = newR.quality ?? (newR.completed ? 1 : 0);
  if (ratio > costTol) return { better: false, reason: "quality-down", costDelta }; // 暴涨一票否决(即使质量升)
  if (qn > qo) return { better: true, reason: "quality-up", costDelta };
  if (qn < qo) return { better: false, reason: "quality-down", costDelta };
  if (newR.completed && ratio <= 0.95) return { better: true, reason: "cost-down", costDelta };
  return { better: false, reason: "no-signal", costDelta };
}

/** 重放批统计(§47.3 验收):better 率 + 误判率(说 better 而真值更差的比例)。 */
export function replayStats(rows: { better: boolean; truthBetter: boolean }[]): { betterRate: number; misjudgeRate: number } {
  const better = rows.filter((r) => r.better).length;
  const mis = rows.filter((r) => r.better && !r.truthBetter).length;
  return { betterRate: rows.length ? Number((better / rows.length).toFixed(3)) : 0, misjudgeRate: better ? Number((mis / better).toFixed(3)) : 0 };
}

/** 候选时机(§47.2):同类第 n 次出现才提名——不打扰,事前询问只在计数命中时。 */
export function candidateDue(count: number, everyN: number): boolean {
  return everyN > 0 && count > 0 && count % everyN === 0;
}

/**
 * 不可自改清单(§47.1)——五类 + 遗漏项的**精确边界(文件级)**:
 *   策略/台账/守卫混合载体=engine.ts;迁移与 Effects 表结构=db.ts;鉴权=principal/modelgw auth+oauth;
 *   守卫本体=selfdev.ts(本清单自身);审计出库=archive 插件;CI 配置=workflows。
 * 候选改到这些路径直接拒(fail-closed);其余路径(plugins/、docs、tools、prompt/skill)允许,
 * 但仍走隔离分支 + 人工合并 + 单条 revert(§47.5/§47.6)。
 */
export const DENY_PATHS: RegExp[] = [
  /^packages\/core\/src\/(engine|db|selfdev|principal|otlp|grants|perms|schema|paths|subscription|events|catalog|workview|evolve|drift|runtime|secrets)\.ts$/, // 安全决策同列不可自改(issue#29/#40:进化/漂移/runtime 契约)
  /^packages\/modelgw\/src\/(auth|oauth)\.ts$/,
  /^packages\/cli\/src\/(routes|audit|lock)\.ts$/, // HTTP 写口、审计与单写者锁不接受自进化改写(issue#40)
  /^plugins\/archive\.ts$/,
  /^\.github\/workflows\//,
  /^tools\/selfdev-test\.mjs$/, // 测试即守卫断言,同列不可自改
];

export function checkPatchPaths(paths: string[]): { ok: boolean; violations: string[] } {
  // 先做词法规范化(去 ./、解 ../、统一斜杠):正则只认规范形,规范化不能成为绕过面(issue#29)。
  const norm = (p: string): string => {
    const out: string[] = [];
    for (const s of p.replace(/\\/g, "/").split("/")) {
      if (s === "" || s === ".") continue;
      if (s === "..") out.pop();
      else out.push(s);
    }
    return out.join("/");
  };
  const violations = paths.filter((p) => DENY_PATHS.some((re) => re.test(norm(p))));
  return { ok: violations.length === 0, violations };
}

/** 命中衰减(§47.7):长期不命中自动归档——ttl 内没动过的技能标 archived。 */
export function decaySkills(skills: { name: string; lastHitTs: number }[], nowTs: number, ttlMs: number): { name: string; archived: boolean }[] {
  return skills.map((s) => ({ name: s.name, archived: nowTs - s.lastHitTs > ttlMs }));
}

/** 库规模上限(§47.7):超上限只留命中最高的,其余归档——Router 不被淹没。 */
export function capSkills(skills: { name: string; hits: number }[], max: number): { kept: string[]; archived: string[] } {
  const sorted = [...skills].sort((a, b) => b.hits - a.hits);
  return { kept: sorted.slice(0, max).map((s) => s.name), archived: sorted.slice(max).map((s) => s.name) };
}
