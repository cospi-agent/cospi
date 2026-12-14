import type { IncomingMessage, ServerResponse } from "node:http";
import { type Engine } from "@cospi/core";
export { principalOf } from "@cospi/core";
export { listPlugins, installPlugin, removePlugin, setEnabled, inspectPlugin, type PluginEntry, type PluginSource, type MarketplaceIndex, type MarketplacePlugin, type InstallResult } from "./manager.ts";
export interface ExecRunInput {
    code: string;
    args?: unknown;
    timeoutMs?: number;
}
export interface ExecRunResult {
    ok: boolean;
    /** JSON-serialized result of the remote execution, when produced */
    output?: string;
    logs?: string[];
    error?: string;
}
/** worker-type capability: cheap isolated compute behind a plugin (CF runner, container pool, …). */
export interface ExecProvider {
    name: string;
    health(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
    run(input: ExecRunInput): Promise<ExecRunResult>;
}
/**
 * Kernel-side provider registry. The Router consumes it structurally
 * (tools.ExecToolBus), so no package dependency points back here.
 */
export declare class ExecRegistry {
    private readonly providers;
    register(provider: ExecProvider): void;
    /** named provider; without a name the first registered one acts as default. */
    get(name?: string): ExecProvider | undefined;
    list(): {
        name: string;
    }[];
}
export type ExtHttpHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean>;
/**
 * Exact-match route table mounted into the daemon admin chain before the panel router
 * falls through. Paths are namespaced per plugin by api.http (`/v1/ext/<name>/<path>`).
 */
export declare class ExtHttpRegistry {
    private readonly routes;
    register(method: "GET" | "POST", path: string, handler: ExtHttpHandler): void;
    handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}
/** Narrow surface handed to every extension; gated members throw unless declared. */
export interface ExtApi {
    /** permission "submit" */
    submit(input: {
        text: string;
        user?: string;
        channel?: string;
        alias?: string;
        origin?: string;
        public?: boolean;
    }): {
        ticketId: string;
    };
    /**
     * permission "submit"。外部来源引用反查(§43 双来源归并):已建过票的 origin 不再重复派单。
     * 返回 null=无票。
     */
    findTicket(origin: string): {
        id: string;
        stage: string;
    } | null;
    /** permission "submit"。按票 id 窄查(回写联动定位 origin 用);无票=null。 */
    getTicket(ticketId: string): {
        id: string;
        stage: string;
        origin: string | null;
    } | null;
    /** permission "submit"。外部联动收口:仅未落地的 open/queued 可关单→ended(assignment 一并作废);返回是否生效(§43 冲突优先级)。 */
    closeTicket(ticketId: string, note: string): boolean;
    /**
     * permission "knowledge"。外部源落同一索引(§45 数据源):repo=源名,path=源内文档 id。
     * 工具面不按源分裂——检索统一走 wiki_search(query, source?)。
     * acl 三态:未声明=public(源自证)/ public / 显式列表;external 身份经 identity 映射(归中心),
     * 未映射 fail-closed 丢弃并计 dropped(审计用);显式声明但解析为空=仅 admin 可见。
     */
    knowledge: {
        upsert(input: {
            repo: string;
            path: string;
            title: string;
            body: string;
            source: string;
            mtime?: number;
            acl?: {
                public?: boolean;
                persons?: string[];
                external?: {
                    provider: string;
                    external_id: string;
                }[];
            };
        }): {
            ok: boolean;
            dropped: number;
        };
        remove(repo: string, path: string): void;
        cursor(source: string): string | null;
        setCursor(source: string, cursor: string): void;
        /** 源身份 → person(映射归中心);未映射=null。 */
        resolvePerson(provider: string, external_id: string): string | null;
    };
    /**
     * permission "effect"。幂等效果入队:once_key 给定时同一逻辑效果至多一行——失败由引擎退避
     * 重试复用原行,「回写失败重试不重复生效」由此保证。kind 处理器经 onEffect 注册。
     */
    effect(input: {
        kind: string;
        payload: unknown;
        once?: string;
    }): {
        effectId: number;
        deduped: boolean;
    };
    /** permission "effect"。注册效果处理器(与内核 launch_worker 同一队列/退避)。 */
    onEffect(kind: string, handler: (payload: Record<string, unknown>) => void | Promise<void>): void;
    /** permission "events"。订阅域事件(落库后同步回调);出站联动(如 stage.changed→回写)入口。 */
    onEvent(fn: (e: {
        ts: string;
        type: string;
        subject: string;
        data: unknown;
    }) => void): void;
    /**
     * permission "trigger". 外部事件入过滤队列(规则→廉价模型→Router),不直接烧大模型:
     * 观察者型插件(仓库变更/群聊监控/CI 回调)的标准入口。key 去重:同 key 在 pending
     * 或(sameSince 之后已处置)直接吞掉——watchdog 式"同一进展点只报一次"。
     */
    trigger(input: {
        kind: string;
        text: string;
        source?: string;
        key?: string;
        sameSince?: string;
    }): {
        triggerId: string;
        deduped: boolean;
    };
    /**
     * permission "cron". Run `job` every `seconds`. Next-fire time persists in ext_cron,
     * so a daemon restart never double-fires within one period; overdue jobs run once at boot.
     */
    every(seconds: number, job: () => Promise<void>): void;
    /**
     * permission "channel". Register an IM transport (channel plugin). The returned ingest
     * pushes inbound messages into Router chat and answers back through `send`. The plugin
     * owns its own lifecycle: connect during setup, teardown via onStop.
     */
    channel(def: {
        name: string;
        send(target: string, text: string): Promise<void>;
        /** 无状态翻译(§33.4):入站事件 → 渠道身份;映射归中心 identity 表。返回 null=本事件无人称(系统消息)。 */
        resolveSender?(e: {
            target: string;
            user: string;
            text: string;
            raw?: unknown;
        }): {
            provider: string;
            external_id: string;
        } | null;
        /** target 形态翻译:dm=私聊、group=群(输出侧隔离 33.5 的输入)。 */
        resolveTarget?(target: string): {
            kind: "dm" | "group";
            id: string;
        };
        capabilities?: ("dm" | "group" | "media")[];
    }): (e: {
        target: string;
        user: string;
        text: string;
        raw?: unknown;
    }) => Promise<void>;
    /** permission "exec". Register a worker-type remote-compute provider (consumed as Router remote_exec). */
    exec(provider: ExecProvider): void;
    /**
     * permission "http". Mount a handler at `/v1/ext/<this-plugin>/<def.path>` on the daemon
     * port. Return true once the response is (or will be) written — SSE handlers keep `res`
     * open and still return true immediately.
     */
    http(def: {
        method: "GET" | "POST";
        path: string;
        handler: ExtHttpHandler;
    }): void;
    /** `provides()` exports of the plugins named in this entry's `requires`, keyed by name. */
    deps: Record<string, unknown>;
    /** Daemon-shutdown hook; hooks run in reverse order of registration. */
    onStop(fn: () => void | Promise<void>): void;
    log(msg: string): void;
    stateDir: string;
}
export type ExtSetup = (api: ExtApi, config: any) => void | Promise<void>;
export type ExtProvides = () => unknown | Promise<unknown>;
/**
 * Kernel surface the host needs for api.channel — @cospi/channel's ChannelManager
 * satisfies it structurally; typing it narrowly keeps ext free of a channel dependency.
 */
export interface ExtChannelBus {
    register(adapter: {
        name: string;
        send(target: string, text: string): Promise<void>;
    }): void;
    ingest(adapterName: string, target: string, user: string, text: string, identity?: {
        provider: string;
        external_id: string;
    }): Promise<void>;
}
export declare class ExtensionHost {
    private readonly timers;
    private readonly db;
    private readonly engine;
    private readonly stateDir;
    private readonly entries;
    private readonly channels;
    private readonly execs;
    private readonly http;
    private readonly services;
    private readonly stopHooks;
    private seq;
    private constructor();
    /** Reads <stateDir>/extensions.json; undefined when absent or nothing enabled. */
    static fromConfig(opts: {
        stateDir: string;
        engine: Engine;
        channels?: ExtChannelBus;
        execs?: ExecRegistry;
        http?: ExtHttpRegistry;
    }): ExtensionHost | undefined;
    /**
     * Topological load. ensure() walks each entry's `requires` first; any failure (missing
     * dep, cycle, import/permission throw) fails only that subtree — dependents then fail
     * as "missing dependency" and the remaining entries still load.
     */
    start(): Promise<void>;
    private loadOne;
    stop(): void;
    private makeApi;
    private nextOf;
}
