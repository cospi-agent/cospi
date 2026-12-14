import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
/**
 * Materializes the pi agent dir pointing at the cospi gateway.
 * Attribution rides on the request header; the per-worker child resolves
 * $COSPI_ATTR from its own process env (set by the Supervisor).
 */
export function materializeAgentDir(stateDir, gwPort, aliases, apiKey) {
    const dir = join(stateDir, "pi-agent");
    const skillsSrc = join(stateDir, "skills");
    const hasSkills = existsSync(skillsSrc);
    writeAgentDir(dir, "127.0.0.1", gwPort, aliases, apiKey, hasSkills ? skillsSrc : undefined);
    // skills→worker 消费链(内核 v8,真机制):pi 的 loadSkills 只吃 settings.skills 显式路径(includeDefaults=false,
    // 默认目录根本不扫)——settings.json 已注入;软链留作工具层兜底(工作区里也摸得到 skills/)。
    if (hasSkills) {
        const link = join(dir, "skills");
        try {
            rmSync(link, { recursive: true, force: true });
        }
        catch { /* 无旧链 */ }
        symlinkSync(skillsSrc, link, "dir");
    }
    return dir;
}
/** Writes agent dir files for the given gateway host (127.0.0.1 host workers, 10.0.2.101 sandbox VMs). */
export function writeAgentDir(dir, baseUrlHost, gwPort, aliases, apiKey, skillsDir) {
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
    writeFileSync(join(dir, "models.json"), JSON.stringify(models, null, 2), { mode: 0o600 });
    chmodSync(join(dir, "models.json"), 0o600); // 高危#10:apiKey 在内;mode 只对新建生效,老文件补 chmod
    const settings = {
        defaultProvider: "cospi",
        defaultModel: aliases.includes("worker") ? "worker" : (aliases[0] ?? "worker"),
        // settings.skills 显式列技能目录(pi settings-schema: skills: string[])——worker 起步即进 <available_skills>。
        ...(skillsDir ? { skills: [skillsDir] } : {}),
    };
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
    chmodSync(join(dir, "settings.json"), 0o600);
}
