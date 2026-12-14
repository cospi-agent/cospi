import { type Engine } from "@cospi/core";
import { type SandboxConfig } from "./sandbox.ts";
export interface WorkerSpec {
    assignmentId: string;
    ticketId: string;
    user: string;
    channel: string;
    alias: string;
    prompt: string;
    timeoutMs: number;
    /** l1 = run inside a quicksand VM (needs sandbox config); anything else runs on host. */
    envTier?: "l0" | "l1";
    /** 托管仓库名:worker cwd 改为该仓库的 cospi/<ticket> worktree,结束后脏改动自动收口提交。 */
    repo?: string;
}
/**
 * One pi RPC child process per assignment: cwd, session dir, and the
 * COSPI_ATTR attribution env are isolated per worker (DESIGN §1/§3.1).
 */
export declare class Supervisor {
    private engine;
    private agentDir;
    private maxSlots;
    private sandbox;
    private aliases;
    private running;
    private freeMem;
    private memFloor;
    private internalToken;
    constructor(engine: Engine, agentDir: string, maxSlots?: number, opts?: {
        sandbox?: SandboxConfig;
        aliases?: string[];
        memFloorMb?: number;
        freeMem?: () => number;
        internalToken?: string;
    });
    get busyCount(): number;
    /** Stop every live pi child (kills its process tree) so no orphans outlive the daemon. */
    shutdown(): Promise<void>;
    launch(spec: WorkerSpec): Promise<void>;
}
