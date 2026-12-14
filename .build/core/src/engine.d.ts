import type { DatabaseSync } from "node:sqlite";
import { WikiIndex } from "./wiki.ts";
export type Stage = "open" | "queued" | "working" | "waiting_exec" | "waiting_human" | "ready" | "failed" | "ended";
/** ExecRegistry 名册条目(§32.7;owner/stale 硬闸见 02 单实现)。 */
export interface ExecDef {
    id: string;
    caps: string[];
    enabled?: boolean;
    max_parallel?: number;
    owner?: string;
}
export interface SubmitInput {
    text: string;
    user?: string;
    channel?: string;
    alias?: string;
    envTier?: string;
    /** 绑定的托管仓库名(repofs `repo add` 注册过);worker 直接在 cospi/<ticket> worktree 里干活。 */
    repo?: string;
    /** M11 拉取面:external=不外派本机 worker,等外部执行体 poll/claim;human=人执行(02 单:提交即 waiting_human,自由回执即交付)。 */
    execHint?: "external" | "human";
    /** 任务声明能力(§32 封闭词表);缺省=最小集 fail-closed。 */
    caps?: string[];
    /** 票种:triage=排障链(证据链报告契约+宿主裁决可用)。 */
    kind?: "triage";
    /** 票级硬顶(M12):网关预检执法,超限 429——不能只靠模型自觉收口。 */
    maxCalls?: number;
    maxTokens?: number;
    /** M14 委托人(identity 表解析后的 person id;未映射=调用方不传,票面 null)。 */
    person?: string;
    /** M15 输出侧隔离(§33.5):true=public(群/渠道可发全文);默认 owner=全文只回私聊+面板。 */
    public?: boolean;
    /** M16 外部同步(§43):外部来源引用(如 `github:owner/repo#12`);同一 origin 不重复建票(双来源归并)。 */
    origin?: string;
    /** M18 破坏性四档(§46):readonly/artifact=无审批;reversible=可回滚副作用;irreversible=不可逆——dry-run 清单+人批后才执行。 */
    destructive?: "readonly" | "artifact" | "reversible" | "irreversible";
    /** M18 review 换执行体(§46):被审票 id。硬闸:alias 不得与被审票相同(写的人不能审自己的活,fail-closed)。 */
    reviewOf?: string;
}
export interface LedgerRecord {
    gw_request_id: string;
    ts: string;
    user: string | null;
    channel: string | null;
    purpose: string | null;
    ticket: string | null;
    assignment: string | null;
    provider: string | null;
    model_id: string | null;
    model_class: string | null;
    tokens_in: number | null;
    tokens_out: number | null;
    cache_read: number | null;
    reasoning: number | null;
    transport: string;
    status: string;
    latency_ms: number;
    http_status: number | null;
    cost: number;
    /** M11 两本账:实测=settled(默认),外部执行体自报=reported_external。 */
    basis?: "settled" | "reported_external";
}
export interface TicketRow {
    id: string;
    created_ts: string;
    updated_ts: string;
    stage: Stage;
    title: string;
    brief: string;
    user: string;
    channel: string;
    origin_trigger: string | null;
    model_alias: string;
    env_tier: string;
    repo: string | null;
    report: string | null;
    report_ts: string | null;
    exec_hint: string | null;
    caps: string | null;
    exec_attempts: number;
    kind: string | null;
    budget_calls: number | null;
    budget_tokens: number | null;
    report_json: string | null;
    human: string | null;
    person: string | null;
    visibility: string;
    origin: string | null;
    destructive: string;
    review_of: string | null;
    dryrun: string | null;
}
export interface AssignmentRow {
    id: string;
    ticket_id: string;
    created_ts: string;
    started_ts: string | null;
    ended_ts: string | null;
    status: string;
    cwd: string | null;
    session_dir: string | null;
    pid: number | null;
    result: string | null;
    error: string | null;
    tokens_in: number;
    tokens_out: number;
    cost: number;
}
export interface TriggerQueueRow {
    id: string;
    ts: string;
    source: string;
    kind: string;
    key: string | null;
    text: string;
    status: "pending" | "ignored" | "routed" | "failed";
    verdict: string | null;
    verdict_by: string | null;
    ticket_id: string | null;
    next_ts: string | null;
}
export declare class BusyError extends Error {
}
type Handler = (payload: Record<string, unknown>) => Promise<void> | void;
export declare class Engine {
    db: DatabaseSync;
    stateDir: string;
    workersDir: string;
    /** Search index over deepwiki output (<stateDir>/wiki); lazily re-syncs on every query. */
    wiki: WikiIndex;
    /** Presentation hook: called when a report lands (daemon console/SSE in M3). */
    onReport: ((ticket: TicketRow, assignmentId: string | null) => void | Promise<void>) | undefined;
    private handlers;
    private listeners;
    private timer;
    constructor(stateDir: string, opts?: {
        readOnly?: boolean;
    });
    /** 每个 kind 只许一个处理器:重复注册=劫持/误配,直接抛错(§49)。 */
    on(kind: string, h: Handler): void;
    /** 域事件订阅(§43 github-sync 出站联动用):每条 emit 落库后同步回调;监听者异常不外溢。 */
    onEvent(fn: (e: {
        ts: string;
        type: string;
        subject: string;
        data: unknown;
    }) => void): void;
    emit(type: string, subject: string, data?: unknown): void;
    /**
     * 长跑磁盘治理:终态(ready/failed/ended)工单超过 days 天 → 删 workers/<id>/session
     * (会话 JSONL 已由 archive 插件入归档仓,报告在库,本地无需长留)。产物目录保留。
     * days<=0 关闭。返回清理的目录数。启动时跑一次即可。
     */
    gcWorkerSessions(days: number): number;
    setStage(ticketId: string, stage: Stage, note?: string): void;
    /** 逐工具轨迹(issue#9 P2):卡片 toolTrace 与复盘共用;seq=作业内工具序号(从 1 起)。 */
    private toolHistoryReady;
    logTool(assignmentId: string, seq: number, tool: string, ok: boolean, durationMs: number): void;
    toolHistory(assignmentId: string, limit?: number): {
        seq: number;
        tool: string;
        ok: boolean;
        durationMs: number;
    }[];
    /** 外部来源引用反查(github-sync 归并/回写定位)。 */
    ticketByOrigin(origin: string): TicketRow | undefined;
    /**
     * 幂等效果入队(§43):once_key 给定时全表至多一行(唯一索引兜底,查重给明确返回)。
     * 内部 kind 强制确定性键(issue#9 P1):launch=<launch:assignmentId>、create_approval=<create_approval:模板:hash12(字段+人)>,
     * 缺键要素即抛(fail-fast);崩溃重放/恢复自动去重,「恰好一次」名实相符。
     * 出站回写=同一逻辑效果失败重试复用原行,绝不重复生效。
     */
    addEffect(kind: string, payload: unknown, onceKey?: string): {
        effectId: number;
        deduped: boolean;
    };
    /**
     * 外部联动收口(§43 冲突优先级):仅未落地的 open/queued 可被外部关单→ended——
     * 连 pending assignment 与 launch_worker effect 一并作废(关了单还冒出 worker=事故)。
     * working/waiting_* 与终态返回 false:内部执行中不许外部改写,由调用方落 verdict。
     */
    closeTicket(ticketId: string, note: string): boolean;
    submit(input: SubmitInput): {
        ticketId: string;
        triggerId: string;
        assignmentId: string;
    };
    recordLedger(rec: LedgerRecord): void;
    getAssignment(id: string): AssignmentRow | undefined;
    getTicket(id: string): TicketRow | undefined;
    markAssignmentStarted(assignmentId: string, cwd: string, sessionDir: string, pid: number | null): void;
    finishAssignment(assignmentId: string, ok: boolean, data: {
        result?: string;
        error?: string;
        tokensIn?: number;
        tokensOut?: number;
        cost?: number;
    }): void;
    startLoop(ms?: number): void;
    stopLoop(): void;
    /**
     * Crash recovery: effects stuck in running and assignments never finished
     * are re-queued so their side effects replay exactly once more.
     */
    recoverOnBoot(): number;
    /** 会话目录热度:最新文件 mtime 在 60s 内=可能有孤儿 pi 还在写(中危#10)——冷却后再重派,避免双进程写同一 session。 */
    private sessionHot;
    /** 本地派遣恢复(boot 与 tick 共用,幂等):running 孤儿冷却后转 pending 重派;pending 缺 launch 补队。 */
    recoverLocalAssignments(): number;
    tick(): void;
    /** 本地日切口的累计成本(元)。ts 存 UTC ISO,lexicographic 比较成立。 */
    dayCost(user: string): number;
    /**
     * 软预算报警,每人每天至多一条(domain_events 即去重状态,零新表)。
     * 返回是否刚发出(调用方据此打日志)。
     */
    maybeSoftBudget(user: string, softCny: number): boolean;
    /**
     * 外部事件入队等 Router 注意。key 去重:同 key 尚在 pending、或自 `sameSince`
     * 以来已处理过(=watchdog 的"同一进展点只报警一次")即吞掉。
     */
    addTrigger(input: {
        source: string;
        kind: string;
        text: string;
        key?: string;
        sameSince?: string;
    }): {
        triggerId: string;
        deduped: boolean;
    };
    triageTrigger(id: string, status: "ignored" | "routed" | "failed", verdict: string, verdictBy: string, ticketId?: string): void;
    /** 瞬时失败(如 gw 抖动)退回 pending 带退避,事件不丢。 */
    retryTrigger(id: string, afterMs: number): void;
    /** 未声明能力的任务按最小集(fail-closed,§32.2)。 */
    static readonly MIN_CAPS: string[];
    static readonly LEASE_TTL_MS = 900000;
    static readonly MAX_ATTEMPTS = 3;
    /**
     * ExecRegistry 名册(`<stateDir>/executors.json`,热读):裸数组或 `{ stale_after_s?, executors: [...] }`。
     * 条目 `{ id, caps, enabled?, max_parallel?, owner?, kind? }`——名册是名册不是调度器。
     * `stale_after_s`:last_seen 超窗视为不可用(02 单健康降级);未声明不降级。
     * `owner`:归属硬闸(02 单)——只接 person 相符的票(person=user 前段)。
     * 文件缺失/坏=空名册=闸门关闭(维持 queued,由 poll/claim 当场校验兜底)。
     */
    registry(): {
        defs: ExecDef[];
        staleAfterS: number | null;
    };
    executors(): ExecDef[];
    /** last_seen 超窗=过期集;从未露面(无健康行)不算过期——新执行体随时可出现。 */
    private staleIds;
    /** owner 硬闸:无 owner=不限;票无主时对 owner 限定执行体不放行(fail-closed)。 */
    private static ownerOk;
    private touchHealth;
    private declaredCaps;
    /** 可领任务=external 且 queued/waiting_exec 且无有效租约,且执行体能力 ⊇ 任务声明(双 fail-closed)。 */
    execPoll(executorCaps: string[], limit?: number, executor?: string): {
        ticket_id: string;
        title: string;
        brief: string;
        caps: string[];
        attempt: number;
    }[];
    /** 单行 CAS:并发双 claim 恰好一成功,其余 409(taken)。disabled/stale/forbidden(busy)=名册硬闸。 */
    execClaim(executor: string, ticketId: string, executorCaps: string[], ttlMs?: number): {
        ok: true;
        leaseId: string;
        expiresAt: string;
    } | {
        ok: false;
        conflict: "no_ticket" | "stage" | "taken" | "caps" | "disabled" | "busy" | "stale" | "forbidden";
    };
    execHeartbeat(leaseId: string, ttlMs?: number): {
        ok: true;
        expiresAt: string;
    } | {
        ok: false;
        gone: true;
    };
    /** 迟到回写(租约过期/已消费/未知)一律拒绝并留痕——已重新派发的票不得被旧结果覆盖。 */
    execReport(leaseId: string, ok: boolean, data: {
        result?: string;
        error?: string;
        usage?: {
            tokens_in?: number;
            tokens_out?: number;
            cost?: number;
        };
    }): {
        ok: true;
    } | {
        ok: false;
        rejected: "late";
    };
    /** watchdog:过期租约回收(assignment 记失败、attempt++、回 queued);attempt 到顶弃单。tick 内周期跑。 */
    recoverExecLeases(): number;
    private reclaimLease;
    pendingTriggers(limit?: number): TriggerQueueRow[];
    listTriggers(limit?: number): TriggerQueueRow[];
    /**
     * Watchdog 信号:running 中的 assignment,以 session JSONL 最新 mtime 为进展证据
     * (agent 每轮写会话文件;长时间停更 = 卡死/挂等的可疑信号)。started_ts 兜底。
     */
    stalledAssignments(stallMs: number): {
        id: string;
        ticket_id: string;
        title: string;
        started_ts: string;
        progress_ts: string;
        stall_ms: number;
    }[];
    /** 结构化报告落库:无证据 claim 由 sanitizeReport 降级进 pending(宿主铁律)。 */
    reportJsonSet(ticketId: string, raw: unknown): {
        ok: boolean;
        demoted: number;
        error?: string;
    };
    /** 票级硬顶=达顶即拒下一笔(M9 同款语义):超限返回拒因,未超 null。票面账(settled+外报)全计入。 */
    ticketOverBudget(ticketId: string): string | null;
    /** 本票台账权威计数(宿主裁决用:calls/tokens 不信任模型自报)。 */
    ticketUsage(ticketId: string): {
        calls: number;
        tokens: number;
    };
    /**
     * 自我进化候选(§47.2):同类第 n 次出现才提名——事前询问只在计数命中时,不打扰。
     * 计数=trigger_queue 该 kind 全量;命中即发域事件,候选走 trigger 全链(L2 验收)。
     */
    selfdevTick(kind: string, everyN: number): {
        due: boolean;
        count: number;
    };
    /**
     * 窄接口(§46):公司审批单创建——模板注册表 <stateDir>/approval-templates.json(host 侧校验,
     * 字段枚举/必填 fail-closed,越界即拒);成功=入 effects(create_approval,公司集成插件注册
     * handler 消费)+域事件。模型只递参,不认识字段语义。
     */
    approvalCreate(templateId: string, fields: Record<string, string>, who: {
        user?: string;
        channel?: string;
        person?: string;
    }): {
        ok: boolean;
        ref?: string;
        error?: string;
    };
    /** 人回合(§32.5):反问必须给候选(开放式追问装载即拒),默认=首个候选,超时 assumed。 */
    askHuman(ticketId: string, q: {
        question: string;
        options: string[];
        defaultOption?: string;
        deadlineHours?: number;
        role?: "approval";
    }): {
        ok: boolean;
        error?: string;
    };
    replyHuman(ticketId: string, choice: string): {
        ok: boolean;
        error?: string;
    };
    private humanStack;
    /** 超时人回合:按默认选项继续并标 assumed,不死等(§36 反问超限同款语义)。tick 周期调用。 */
    recoverHumanTimeouts(): number;
    /** person id 白名单:入库前必过(auto-project 的 sub 也要 sanitize)。 */
    static readonly PERSON_ID_RE: RegExp;
    /** 渠道入站登记:未知身份落账(可见性降权归检索/呈现侧),返回是否新身份。 */
    identityNote(provider: string, externalId: string, note?: string): boolean;
    /** 有效映射 → person id;未映射/已解绑一律 null(fail-closed,不做模糊匹配)。 */
    resolvePerson(provider: string, externalId: string): string | null;
    pendingIdentities(): {
        provider: string;
        external_id: string;
        note: string | null;
    }[];
    identities(): {
        provider: string;
        external_id: string;
        person_id: string | null;
        claimed_ts: string | null;
        revoked_ts: string | null;
    }[];
    persons(): {
        id: string;
        display: string | null;
        role: string;
    }[];
    ensurePerson(id: string, display?: string, role?: string): {
        ok: boolean;
        error?: string;
    };
    /** 认领码:一次性、10 分钟;重发即废旧码——同一身份同时至多一个有效码。8 hex=32bit:10 分钟窗+单码在效,暴力余地有限;放宽有效期需同步加宽位数(issue#9 P3)。 */
    claimIssue(provider: string, externalId: string): {
        code: string;
        expiresTs: string;
    };
    /** 绑码:验码(未用过+未过期)→ person 自动建立 → 绑定 + `identity.claim` 留痕。 */
    claimBind(code: string, personId: string): {
        ok: boolean;
        error?: string;
    };
    /** 解绑:置 revoked_ts 不删行(审计可溯),事件留痕。 */
    revokeIdentity(provider: string, externalId: string): {
        ok: boolean;
        error?: string;
    };
    /**
     * OAuth sub → Principal 身份(auto-project 仅在调用方明确允许时发生)。
     * 命中映射 → person(角色 admin→admin 否则 chat);未命中且允许自动建 → `oid-<sha1前8>` sanitize 建 person;
     * 都不满足 → null(由闸回落为 `oauth:<sub>` 降权身份,不拒绝对话但无委托人)。
     */
    oauthPerson(sub: string, autoProject: boolean): {
        user: string;
        scope: "chat" | "admin";
    } | null;
    listTickets(stage?: string, forUser?: string | null): TicketRow[];
    ticketShow(ticketId: string): {
        ticket: TicketRow | undefined;
        assignments: AssignmentRow[];
        timeline: {
            stage: Stage;
            ts: string;
            note: string | null;
        }[];
        usage: {
            calls: number;
            tokens_in: number;
            tokens_out: number;
            cache_read: number;
            cost: number;
        };
        by_basis: {
            basis: string;
            calls: number;
            tokens_in: number;
            tokens_out: number;
            cache_read: number;
            cost: number;
        }[];
    };
    private ensureEnvKv;
    /** 设置运行环境变量:落库 + 即时进 process.env(新 worker/hooks/插件/进程内即刻生效)。 */
    envSet(key: string, value: string): {
        ok: true;
        hint: string;
    };
    /** 列表只回残影(尾 4 位+长度)——值只能设不能读,任何出口都不得回明文。 */
    envList(): {
        key: string;
        hint: string;
        updated_ts: string;
    }[];
    envDelete(key: string): boolean;
    /** 启动注入:库内变量进 process.env(store 权威);env:KEY 解析、worker、插件全部即刻生效。 */
    envApply(): number;
    usageSummary(user?: string): {
        user: string;
        channel: string;
        purpose: string;
        model_class: string | null;
        transport: string;
        basis: string;
        calls: number;
        tokens_in: number;
        tokens_out: number;
        cost: number;
    }[];
    /** Stage-to-stage durations per ticket (ms) from stage_history. */
    stageDurations(): {
        ticket_id: string;
        stage: Stage;
        ms: number | null;
    }[];
    /** Per-user daily cost trend since an ISO instant (budget history chart). */
    budgetTrend(sinceIso: string): {
        user: string;
        day: string;
        cost: number;
        calls: number;
    }[];
    /**
     * M10 审计包:一票的全记录原始行(票/派遣/时间线/账/域事件),可整体导出 JSON。
     * 事件按 subject 收口:ticket:<id>、其全部 assignment、来源 trigger。
     */
    auditBundle(ticketId: string): {
        exported_ts: string;
        ticket: TicketRow | undefined;
        assignments: AssignmentRow[];
        timeline: {
            stage: Stage;
            ts: string;
            note: string | null;
        }[];
        ledger: Record<string, unknown>[];
        events: {
            ts: string;
            type: string;
            subject: string;
            data: string | null;
        }[];
    };
}
export {};
