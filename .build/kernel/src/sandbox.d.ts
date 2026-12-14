/** quicksand-backed L1 execution: one VM per assignment, gateway-only network. */
export interface SandboxConfig {
    /** python 3.11+ with quick-sandbox installed */
    venvPy: string;
    /** absolute path to the saved worker VM (node + pi + git baked in) */
    image: string;
    /** quicksand workspace holding saves */
    workspace: string;
    gwPort: number;
    memory?: string;
    cpus?: number;
}
export declare function sandboxLauncherPath(): string;
export interface SandboxLaunchInput {
    hostTicketDir: string;
    timeoutMs: number;
    attribution: string;
}
/**
 * Spec handed to sandbox-launcher.mjs through env COSPI_QS. Guest view:
 * ticket dir at /work (session + .agentdir inside), gateway on 10.0.2.101.
 */
export declare function sandboxSpec(cfg: SandboxConfig, input: SandboxLaunchInput): Record<string, unknown>;
