import type { Engine } from "@cospi/core";
export interface ToolAuditEntry {
    tool: string;
    args: Record<string, unknown>;
    result: unknown;
}
/**
 * Structural view of @cospi/ext's ExecRegistry — remote-compute providers registered
 * by worker-type plugins. Narrow on purpose: router stays free of an ext dependency.
 */
export interface ExecToolLike {
    name: string;
    run(input: {
        code: string;
        args?: unknown;
        timeoutMs?: number;
    }): Promise<{
        ok: boolean;
        output?: string;
        logs?: string[];
        error?: string;
    }>;
}
export interface ExecToolBus {
    list(): {
        name: string;
    }[];
    get(name?: string): ExecToolLike | undefined;
}
/**
 * Router toolset: the router never executes work itself, it dispatches through the engine.
 * `audit` collects every call (with args + result) for the /v1/chat response and event trail.
 * remote_exec is added only when worker-type plugins have registered exec providers.
 * 返回统一 Record 类型:条件工具的联合返回在 exactOptionalPropertyTypes 下会膨胀出
 * `key?: undefined` 臂,mastra ToolsInput 拒收。
 */
export declare function createRouterTools(engine: Engine, user: string, channel: string, audit: ToolAuditEntry[], execs?: ExecToolBus, person?: string): Record<string, any>;
