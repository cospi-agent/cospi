// issue#107 决策策略层(Trigger 域):规则=宪法 → system_one 判断槽位 → system_two agent → human 级联漏斗。
// 槽位纪律:模式词表 = rule|system_one|system_two|human(不写实现名);模型调用由调用方注入 providers,走 ModelGW 记账(红线)。
// 高频决策点封顶(trigger.filter 不给 agent 通道,规则+判断层封顶);缺席=显式降级(级联缩短+成本警告),不静默;
// 规则冲突不自动仲裁(人裁);τ 先默认后实测(每类决策点各定,playbook 式校准)。

/** 终审模式(封闭词表:槽位名,不写实现名)。 */
export type DecisionMode = "rule" | "system_one" | "system_two" | "human";

/** 决策点(代码缝,封闭词表):trigger.filter=高频封顶;dispatch.route/workflow.branch=低频全链;score.priority=中频。 */
export type DecisionPoint = "trigger.filter" | "dispatch.route" | "workflow.branch" | "score.priority";

/** 漏斗一步(逐层留痕,decision_log 可回放"规则没命中→0.72→派给它")。 */
export interface DecisionStep {
  mode: DecisionMode;
  /** 该层结论:null=未命中/不确定/缺席(缺席带 degraded)。 */
  decision: string | null;
  confidence: number | null;
  /** 显式降级标记(槽位空缺/降级条款),不静默。 */
  degraded?: string;
  note?: string;
}

export interface DecisionInput {
  point: DecisionPoint;
  /** 输入状态摘要(落 decision_log.input,可回放)。 */
  state: Record<string, unknown>;
  subject?: { ticket?: string; trigger?: string };
}

export interface RuleHit {
  decision: string;
  confidence?: number;
  note?: string;
}

/** 槽位返回:"retry"=调用失败(交调用方退避,本轮不定);null=不确定(交下一环);其余=结论+置信。 */
export type SlotOutcome = { decision: string; confidence: number } | "retry" | null;

export interface DecisionProviders {
  /** 规则=宪法:返回全部命中(多命中即冲突检测输入)。 */
  rules?: (input: DecisionInput) => RuleHit[];
  systemOne?: (input: DecisionInput) => SlotOutcome | Promise<SlotOutcome>;
  systemTwo?: (input: DecisionInput) => SlotOutcome | Promise<SlotOutcome>;
}

export interface DecisionResult {
  point: DecisionPoint;
  decision: string;
  mode: DecisionMode;
  confidence: number | null;
  /** 漏斗全路径。 */
  funnel: DecisionStep[];
  /** 规则冲突(不自动仲裁,人裁+通知用户)。 */
  conflict: boolean;
  /** 落人工(waiting_human)。 */
  escalated: boolean;
  /** 有槽位缺席/降级条款命中(级联缩短,成本警告面)。 */
  degraded: boolean;
}

export interface DecisionPointSpec {
  /** 允许的漏斗链(顺序即优先级;不在链里的槽位=封顶永不可达,零调用)。 */
  chain: DecisionMode[];
  /** 低置信阈值 τ:置信 < τ = 不确定,交下一环。 */
  tau: number;
  /** 全链因槽位缺席而穷尽时的降级条款(显式+成本警告;trigger.filter=默认送审,其余=落人工)。 */
  fallback: { decision: string; mode: DecisionMode; note: string };
}

export const DECISION_POINTS: Record<DecisionPoint, DecisionPointSpec> = {
  "trigger.filter": {
    chain: ["rule", "system_one", "human"],
    tau: 0.6,
    fallback: { decision: "accept", mode: "rule", note: "缺判断层:降级走默认条款(存疑送审),长尾全走大模型=成本警告" },
  },
  "dispatch.route": {
    chain: ["rule", "system_one", "system_two", "human"],
    tau: 0.6,
    fallback: { decision: "waiting_human", mode: "human", note: "槽位缺席且无人可判:落人工" },
  },
  "workflow.branch": {
    chain: ["rule", "system_one", "system_two", "human"],
    tau: 0.6,
    fallback: { decision: "waiting_human", mode: "human", note: "槽位缺席且无人可判:落人工" },
  },
  "score.priority": {
    chain: ["rule", "system_one", "human"],
    tau: 0.6,
    fallback: { decision: "waiting_human", mode: "human", note: "槽位缺席且无人可判:落人工" },
  },
};

/**
 * 级联漏斗(纯函数,providers 可单测):
 * ① 规则命中即终审(零模型调用);多命中相冲突 → 冲突留痕+人裁(不自动仲裁);
 * ② 槽位缺席=显式降级跳过(级联缩短);不确定/低置信=交下一环;"retry"=本轮不定;
 * ③ 走到链尾:全链因缺席穷尽 → 降级条款;否则落 waiting_human(人裁)。
 */
export async function runDecision(input: DecisionInput, providers: DecisionProviders): Promise<DecisionResult> {
  const spec = DECISION_POINTS[input.point];
  if (!spec) throw new Error(`未知决策点 "${String(input.point)}"(fail-closed)`);
  const funnel: DecisionStep[] = [];
  const finish = (decision: string, mode: DecisionMode, confidence: number | null, flags: { conflict?: boolean; escalated?: boolean } = {}): DecisionResult => ({
    point: input.point,
    decision,
    mode,
    confidence,
    funnel,
    conflict: flags.conflict === true,
    escalated: flags.escalated === true,
    degraded: funnel.some((s) => s.degraded !== undefined),
  });

  const hits = providers.rules?.(input) ?? [];
  if (hits.length > 0) {
    const decisions = [...new Set(hits.map((h) => h.decision))];
    if (decisions.length === 1) {
      funnel.push({ mode: "rule", decision: decisions[0]!, confidence: 1, note: hits.map((h) => h.note).filter(Boolean).join(";") || undefined });
      return finish(decisions[0]!, "rule", 1);
    }
    for (const h of hits) funnel.push({ mode: "rule", decision: h.decision, confidence: h.confidence ?? 1, note: h.note });
    return finish("waiting_human", "human", null, { conflict: true, escalated: true });
  }
  funnel.push({ mode: "rule", decision: null, confidence: null });

  const slots: { mode: DecisionMode; run: DecisionProviders["systemOne"] }[] = [
    { mode: "system_one", run: providers.systemOne },
    { mode: "system_two", run: providers.systemTwo },
  ];
  let absent = false;
  for (const slot of slots) {
    if (!spec.chain.includes(slot.mode)) continue; // 封顶:不在链里=永不可达(计费零调用)
    if (!slot.run) {
      absent = true;
      funnel.push({ mode: slot.mode, decision: null, confidence: null, degraded: "槽位空缺:级联缩短" });
      continue;
    }
    const outcome = await slot.run(input);
    if (outcome === "retry") {
      funnel.push({ mode: slot.mode, decision: null, confidence: null, note: "调用失败:本轮不定,退避重试" });
      return finish("retry", slot.mode, null);
    }
    if (outcome === null) {
      funnel.push({ mode: slot.mode, decision: null, confidence: 0, note: "不确定" });
      continue;
    }
    if (outcome.confidence >= spec.tau) {
      funnel.push({ mode: slot.mode, decision: outcome.decision, confidence: outcome.confidence });
      return finish(outcome.decision, slot.mode, outcome.confidence);
    }
    funnel.push({ mode: slot.mode, decision: outcome.decision, confidence: outcome.confidence, note: `低置信(<τ=${spec.tau}):交下一环` });
  }

  const spoke = funnel.some((s) => s.mode !== "rule" && s.decision !== null);
  if (absent && !spoke) {
    funnel.push({ mode: spec.fallback.mode, decision: spec.fallback.decision, confidence: null, degraded: spec.fallback.note });
    return finish(spec.fallback.decision, spec.fallback.mode, null);
  }
  return finish("waiting_human", "human", null, { escalated: true });
}

/** issue#107 空槽位降级警告(doctor 显式提示,不静默):filled=部署实际填充的槽位。 */
export function decisionSlotWarnings(filled: { system_one?: boolean; system_two?: boolean }): string[] {
  const warnings: string[] = [];
  if (!filled.system_one) {
    warnings.push("system_one 槽位空缺:trigger.filter 级联缩短为 规则→默认条款(存疑送审,长尾全走大模型=成本警告);dispatch.route 等直落 agent/人工");
  }
  return warnings;
}
