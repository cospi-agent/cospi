/**
 * 排障回路(M12/§36)宿主侧裁决——`decideNext` 是纯函数:模型只供候选与证据,
 * 停不停由这里判(设计铁律:判定者不能是模型自评)。预算硬顶另有网关预检执法,
 * 这里是回路层的软收口。L1 全分支单测锁死。
 */
export interface TriageState {
    /** 立案时登记的关键症状总数 */
    symptoms_total: number;
    /** 已挂上有效证据的症状数 */
    symptoms_covered: number;
    /** 保留(未排除)的候选原因数 */
    retained: number;
    /** 已排除的候选原因数 */
    excluded: number;
    /** 排除时挂了证据的数量(≤excluded) */
    excluded_evidenced: number;
    /** 本票已发生的工具/证据调用次数 */
    calls: number;
    /** 本票已耗 token(in+out 合计) */
    tokens: number;
    /** 已用反问次数(≤2,由调用方保证) */
    clarifications?: number;
}
export interface TriageBudget {
    max_calls: number;
    max_tokens: number;
    /** 默认 0.6,可票级覆盖 */
    confidence_threshold?: number;
}
export type TriageAction = "continue" | "conclude" | "escalate";
export interface TriageDecision {
    action: TriageAction;
    reason: "budget" | "complete" | "low_confidence" | "working";
    confidence: number;
}
/** confidence = 0.6×症状覆盖 + 0.4×排他完成(保留=1 记满,其余按已挂证据/候选数)。 */
export declare function confidenceOf(s: TriageState): number;
export declare function decideNext(s: TriageState, b: TriageBudget): TriageDecision;
/**
 * 证据链落库前的宿主铁律(§36.2):findings 里无有效证据的 claim **降级**进
 * pending_hypotheses,不进正文。返回清洗后的对象与降级数(降级要留痕)。
 */
export declare function sanitizeReport(report: Record<string, unknown>): {
    clean: Record<string, unknown>;
    demoted: number;
};
