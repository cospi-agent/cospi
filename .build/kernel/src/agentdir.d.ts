/**
 * Materializes the pi agent dir pointing at the cospi gateway.
 * Attribution rides on the request header; the per-worker child resolves
 * $COSPI_ATTR from its own process env (set by the Supervisor).
 */
export declare function materializeAgentDir(stateDir: string, gwPort: number, aliases: string[], apiKey: string): string;
/** Writes agent dir files for the given gateway host (127.0.0.1 host workers, 10.0.2.101 sandbox VMs). */
export declare function writeAgentDir(dir: string, baseUrlHost: string, gwPort: number, aliases: string[], apiKey: string, skillsDir?: string): void;
