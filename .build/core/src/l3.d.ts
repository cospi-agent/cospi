/**
 * L3 回归台架的宿主侧纯件(§44 / 06 单):
 *  - resolveEvidence:证据引用必须真实可解析——`file:start[-end]` 指向语料里真实存在的
 *    文件与行号区间。报告里的"行号"不是装饰,解析失败=假证据,重放判负。
 *  - redactPii:L3 回归集快照落盘前强制脱敏(§33.6 泄漏面收口)——密钥/口令/邮箱/IP/
 *    家目录/手机号一律 [REDACTED:*],宁可过杀。
 */
export interface EvidenceRefLike {
    type?: string;
    ref?: string;
    quote?: string;
}
export interface ResolveResult {
    ok: boolean;
    why?: string;
}
/** 证据 ref=`<语料文件>:<起行>[-<止行>]`;文件缺失/行越界/区间倒挂=不可解析。 */
export declare function resolveEvidence(corpus: Record<string, string>, ev: EvidenceRefLike): ResolveResult;
/** 全模式扫一遍;返回脱敏文本与逐模式命中数(hits 供审计:脱敏本身也要可审计)。 */
export declare function redactPii(text: string): {
    text: string;
    hits: Record<string, number>;
};
