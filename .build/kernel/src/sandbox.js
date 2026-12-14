import { fileURLToPath } from "node:url";
export function sandboxLauncherPath() {
    return fileURLToPath(new URL("../sandbox-launcher.mjs", import.meta.url));
}
/**
 * Spec handed to sandbox-launcher.mjs through env COSPI_QS. Guest view:
 * ticket dir at /work (session + .agentdir inside), gateway on 10.0.2.101.
 */
export function sandboxSpec(cfg, input) {
    return {
        venvPy: cfg.venvPy,
        driverPy: fileURLToPath(new URL("../sandbox-driver.py", import.meta.url)),
        image: cfg.image,
        workspace: cfg.workspace,
        memory: cfg.memory ?? "1536M",
        cpus: cfg.cpus ?? 2,
        gwPort: cfg.gwPort,
        timeoutS: Math.ceil(input.timeoutMs / 1000),
        cwd: "/work",
        mounts: [[input.hostTicketDir, "/work"]],
        env: {
            PI_CODING_AGENT_DIR: "/work/.agentdir",
            COSPI_ATTR: input.attribution,
        },
    };
}
