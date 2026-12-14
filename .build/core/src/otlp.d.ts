import type { Engine } from "./engine.ts";
/**
 * OTLP 出库(§48):自建台账/事件/阶段耗时 → 任何 OTel 后端(Jaeger/Prometheus/Grafana/…)。
 * 与 audit/ledger 同级的**数据出库面**,住 core 不进插件(插件不该开台账读口)。
 *
 * 协议:OTLP/HTTP JSON(`POST {endpoint}/v1/traces|metrics|logs`,application/json),
 * 零新依赖——protobuf-JSON 映射手写,fetch 直发。
 *
 * 语义:
 *  - traces:终态工单一次导出完整 trace(root=ticket span,子 span=各 stage 段+各 assignment),
 *    traceId/spanId 由 ticket id 确定性派生——重放/重发幂等。进行中的工单不出(面板管实时,
 *    OTLP 管趋势);崩溃安全=从库重算,无内存态。
 *  - metrics:累计口径(cumulative sum),每次 flush 全量重算——重启/丢包自愈,不需要 delta 游标。
 *    lead_time/stage 时长走 histogram(explicit bounds)。
 *  - logs:domain_events 增量(游标按行 id)。
 * 失败=该流游标不前进,下轮重试(不丢不重);导出永不拖垮 daemon(调用方 catch)。
 */
export interface OtlpConfig {
    /** 文件存在即启用;显式 false 关闭 */
    enabled?: boolean;
    /** collector 根地址(不含 /v1 后缀),如 http://127.0.0.1:4318 */
    endpoint: string;
    headers?: Record<string, string>;
    service_name?: string;
    interval_s?: number;
    traces?: boolean;
    metrics?: boolean;
    logs?: boolean;
}
export declare class OtlpExporter {
    private readonly engine;
    private readonly cfg;
    private readonly cursorPath;
    constructor(engine: Engine, stateDir: string, cfg: OtlpConfig);
    private readCursor;
    private writeCursor;
    private resource;
    private post;
    /**
     * 导出一轮。各流独立成败:成功的流推进游标,失败的下轮重试。
     * 返回各流结果;调用方(仅 daemon)catch 住一切,导出永不影响主链。
     */
    private flushing;
    /** 互斥(中危#10):上一轮未完跳过本轮——否则并发读同一游标全量重复导出、游标回退成无限重复循环。 */
    flush(): Promise<{
        traces: string;
        metrics: string;
        logs: string;
    }>;
}
