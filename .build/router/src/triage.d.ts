import type { Engine, TriggerQueueRow } from "@cospi/core";
import type { Router } from "./router.ts";
export interface TriageRule {
    /** 精确匹配 source(渠道/来源),省略=不限 */
    source?: string;
    /** 精确匹配 kind,省略=不限 */
    kind?: string;
    /** 文本正则(string 形态,兼容 JSON 配置),省略=不限 */
    match?: string;
    action: "accept" | "ignore";
}
export interface TriageOptions {
    /** 过滤调用走自家网关(计量入 ledger,purpose=filter) */
    gwBaseUrl: string;
    /** 内部凭据(daemon.secret):chat/completions 闸必开,过滤调用必须携带(issue#9 P0) */
    token?: string;
    /** 廉价过滤模型 alias;不设=只有规则层,review 直接进 Router */
    filterAlias?: string;
    rules?: TriageRule[];
    pollMs?: number;
    /** watchdog 停顿阈值(ms);0/undefined=关 */
    stallMs?: number;
}
/** 首条命中规则生效:source/kind 精确,match 正则;全缺省 = 永不命中。 */
export declare function matchRule(rules: TriageRule[] | undefined, t: Pick<TriggerQueueRow, "source" | "kind" | "text">): TriageRule | undefined;
/**
 * M8 主动性闭环(DSH 两级过滤移植):外部事件先过 规则 → 廉价小模型 两道闸,
 * ignore 一条不进 Router(零大模型 token);accept/存疑才交 Router 决断。
 * 同轮跑 Watchdog:working 且 session 文件长时间停更的工单生成 stall 事件,
 * 走同一条管道但**免过滤**(卡死告警不允许被过滤器吞掉)。
 */
export declare class Triage {
    private timer;
    private busy;
    private engine;
    private router;
    private opts;
    constructor(engine: Engine, router: Router | undefined, opts: TriageOptions);
    start(): void;
    stop(): void;
    /** 手动压一轮(测试/CLI 用)。 */
    tick(): Promise<void>;
    private watchdogTick;
    private pollPending;
    private route;
    /** YES=值得注意;NO=吞掉;null=调用失败(可重试)。极小 max_tokens,省到极致。 */
    private modelFilter;
}
