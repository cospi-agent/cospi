import { fileURLToPath } from "node:url";
import { PI_EXT_CONFIG_FILE } from "./agentdir.ts";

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

export function sandboxLauncherPath(): string {
  return fileURLToPath(new URL("../sandbox-launcher.mjs", import.meta.url));
}

export interface SandboxLaunchInput {
  hostTicketDir: string;
  timeoutMs: number;
  attribution: string;
  /** issue#148 B路③:worker 票面(给 daemon 回环 MCP 代理鉴权;mcp.json 里是 ${COSPI_MCP_TOKEN} 占位)。 */
  mcpToken?: string;
  /** issue#49:有配置注入时给客体下发 COSPI_PI_EXT_CONFIG(9p 视图 /work/.agentdir/<文件>)。 */
  piExtConfig?: Record<string, Record<string, unknown>>;
}

/**
 * Spec handed to sandbox-launcher.mjs through env COSPI_QS. Guest view:
 * ticket dir at /work (session + .agentdir inside), gateway on 10.0.2.101.
 */
export function sandboxSpec(cfg: SandboxConfig, input: SandboxLaunchInput): Record<string, unknown> {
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
      ...(input.mcpToken ? { COSPI_MCP_TOKEN: input.mcpToken } : {}),
      // issue#49:L1 映射宿主 .agentdir 落位的配置文件(9p:/work/.agentdir/<文件>),与 L0 同一份数据。
      ...(input.piExtConfig && Object.keys(input.piExtConfig).length > 0
        ? { COSPI_PI_EXT_CONFIG: `/work/.agentdir/${PI_EXT_CONFIG_FILE}` }
        : {}),
    },
  };
}
