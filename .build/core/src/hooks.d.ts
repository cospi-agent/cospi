/**
 * hooks 系统(对齐 OpenClaw internal hooks,迁移兼容):
 * - 文件夹承载:`hooks/<name>/HOOK.md`(元数据)+ handler 模块(handler.ts|handler.js|index.ts|index.js 同序查找);
 * - 发现:启动扫描 + 目录实时监听(增删改热重载,不重启 daemon);
 * - 派发:同一事件顺序 await、异常吞录继续(OpenClaw internal 语义);handler 返回 void|Promise<void>,不能阻断核心流;
 * - 事件双名:cospi 域事件(原生 `cospi:<type>`)+ OpenClaw 兼容名(gateway:startup / message:sent …,见 docs/hooks.md 映射表)。
 */
export interface HookEvent {
    /** OpenClaw 兼容三段名的 family("command"|"session"|"agent"|"gateway"|"message")或 "cospi" */
    type: string;
    /** 动作名("new"|"startup"|域事件名…) */
    action: string;
    /** 会话/主体键:票 id、渠道会话或域事件 subject */
    sessionKey: string;
    context: Record<string, unknown>;
    timestamp: Date;
    messages: string[];
}
export type HookHandler = (event: HookEvent) => void | Promise<void>;
export interface HookEntry {
    name: string;
    events: string[];
    /** 定时触发(cron 由 workflow/hooks 承载):`@every 30s` 或 5 段 cron 子集(分 时 日 月 周;支持 *、星斜 n、a-b、列表)。 */
    schedule?: string;
    handler: HookHandler;
    path: string;
}
export interface HooksConfig {
    enabled?: boolean;
    entries?: Record<string, {
        enabled?: boolean;
        env?: Record<string, string>;
    }>;
    load?: {
        extraDirs?: string[];
    };
    /** 每 handler 派发上限(ms),超时仅放弃等待不取消副作用——对齐 OpenClaw 超时语义,默认 15000 */
    timeoutMs?: number;
}
export declare class HooksRunner {
    private entries;
    private readonly dirs;
    private readonly config;
    private readonly log;
    private watchers;
    private rescanTimer;
    constructor(opts: {
        dirs: string[];
        config?: HooksConfig;
        log?: (msg: string) => void;
    });
    /** 启动扫描:每个目录的直接子级=一个 hook 目录(HOOK.md+handler)。 */
    load(): number;
    /** 惰性解析 handler(带 mtime 缓存,文件改动即重载)。 */
    private resolve;
    /** 实时扫描:目录增删改 → 防抖重载(500ms)。 */
    watch(): void;
    /** 匹配:精确 "type:action" 或 family "type"。 */
    private match;
    /** 派发一个事件:命中 hook 顺序 await、异常吞录继续;超时放弃等待但不取消副作用(OpenClaw 语义)。 */
    dispatch(ev: HookEvent): Promise<number>;
    /** cospi 域事件桥:原生名恒发;已知域另发 OpenClaw 兼容名(映射表见 docs/hooks.md)。 */
    handleDomainEvent(e: {
        ts: string;
        type: string;
        subject: string;
        data: unknown;
    }): Promise<void>;
    list(): {
        name: string;
        events: string[];
        path: string;
    }[];
    /** 定时调度(cron 由 workflow/hooks 承载):@every 走毫秒间隔,cron 子集按分钟匹配;tick 内 fire-once 去重。 */
    private schedTimer;
    private lastFired;
    startScheduler(): void;
    stop(): void;
}
