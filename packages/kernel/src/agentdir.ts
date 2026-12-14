import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Materializes the pi agent dir pointing at the cospi gateway.
 * Attribution rides on the request header; the per-worker child resolves
 * $COSPI_ATTR from its own process env (set by the Supervisor).
 */
export function materializeAgentDir(stateDir: string, gwPort: number, aliases: string[], apiKey: string): string {
  const dir = join(stateDir, "pi-agent");
  writeAgentDir(dir, "127.0.0.1", gwPort, aliases, apiKey);
  // skills→worker 消费链(内核 v8):pi 原生扫 <agentDir>/skills(system prompt 只注名+描述,按需 read)——
  // 软链到 magpie 分发面 stateDir/skills,分发改写实时生效零拷贝零 prompt 账单;L1 VM 不跟随软链,启用前需挂载/复制。
  const skillsSrc = join(stateDir, "skills");
  if (existsSync(skillsSrc)) {
    const link = join(dir, "skills");
    try { rmSync(link, { recursive: true, force: true }); } catch { /* 无旧链 */ }
    symlinkSync(skillsSrc, link, "dir");
  }
  return dir;
}

/** Writes agent dir files for the given gateway host (127.0.0.1 host workers, 10.0.2.101 sandbox VMs). */
export function writeAgentDir(dir: string, baseUrlHost: string, gwPort: number, aliases: string[], apiKey: string): void {
  mkdirSync(dir, { recursive: true });
  const models = {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      cospi: {
        baseUrl: `http://${baseUrlHost}:${gwPort}/v1`,
        api: "openai-completions",
        apiKey,
        headers: { "X-Mastrap-Attribution": "$COSPI_ATTR" },
        models: aliases.map((id) => ({
          id,
          name: `cospi:${id}`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 131072,
          maxTokens: 8192,
        })),
      },
    },
  };
  writeFileSync(join(dir, "models.json"), JSON.stringify(models, null, 2));
  const settings = {
    defaultProvider: "cospi",
    defaultModel: aliases.includes("worker") ? "worker" : (aliases[0] ?? "worker"),
  };
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2));
}
