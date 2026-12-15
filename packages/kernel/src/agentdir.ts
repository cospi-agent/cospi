import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** P0-5 计划段工具面(pi defaultTools 平名单=替换选择集;write/edit/bash/powershell 物理不给)。 */
export const READONLY_TOOLS = ["read", "grep", "find", "ls"];

export interface AgentDirOpts {
  /** 技能源目录(stateDir/skills);缺省=不注入技能。 */
  skillsDir?: string;
  /** 允许注入的技能文件(相对 skillsDir 的逻辑相对路径,已按 grants 过滤);缺省=全量软链整目录(兼容旧面)。 */
  skillsAllow?: string[];
  /** P0-5 计划段(dry-run plan/awaiting):defaultTools 收窄为只读面,写/执行工具物理不给。 */
  readOnlyTools?: boolean;
}

/**
 * Materializes the pi agent dir pointing at the cospi gateway.
 * Attribution rides on the request header; the per-worker child resolves
 * $COSPI_ATTR from its own process env (set by the Supervisor).
 * P0-4/P0-5:技能面按 grants 过滤注入(skillsAllow),计划段工具面只读(readOnlyTools)。
 */
export function materializeAgentDir(stateDir: string, gwPort: number, aliases: string[], apiKey: string, opts: AgentDirOpts = {}): string {
  const dir = join(stateDir, "pi-agent");
  const skillsSrc = join(stateDir, "skills");
  const hasSkills = existsSync(skillsSrc);
  writeAgentDir(dir, "127.0.0.1", gwPort, aliases, apiKey, { ...opts, skillsDir: hasSkills ? skillsSrc : undefined });
  return dir;
}

/** Writes agent dir files for the given gateway host (127.0.0.1 host workers, 10.0.2.101 sandbox VMs). */
export function writeAgentDir(dir: string, baseUrlHost: string, gwPort: number, aliases: string[], apiKey: string, opts: AgentDirOpts = {}): void {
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
  const skillsView = materializeSkillsView(dir, opts);
  const settings = {
    defaultProvider: "cospi",
    defaultModel: aliases.includes("worker") ? "worker" : (aliases[0] ?? "worker"),
    // settings.skills 显式列技能目录(pi settings-schema: skills: string[])——worker 起步即进 <available_skills>。
    ...(skillsView ? { skills: [skillsView] } : {}),
    // P0-5 计划段:defaultTools 平名单替换选择集——只读面,提示词不是执法。
    ...(opts.readOnlyTools ? { defaultTools: READONLY_TOOLS } : {}),
  };
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
  chmodSync(join(dir, "settings.json"), 0o600);
}

/**
 * skills→worker 消费链(内核 v8,真机制):pi 的 loadSkills 只吃 settings.skills 显式路径(includeDefaults=false,
 * 默认目录根本不扫)。全量=软链整目录(settings.skills 指源目录);过滤=dir/skills 只落 grant 允许的文件
 * (每文件软链,settings.skills 指过滤视图)——共享技能目录不再全量可见。返回注入面路径,不注入=undefined。
 */
function materializeSkillsView(dir: string, opts: AgentDirOpts): string | undefined {
  const src = opts.skillsDir;
  if (!src || !existsSync(src)) return undefined;
  const link = join(dir, "skills");
  try { rmSync(link, { recursive: true, force: true }); } catch { /* 无旧链 */ }
  if (opts.skillsAllow === undefined) {
    symlinkSync(src, link, "dir"); // 软链兜底:工作区里也摸得到 skills/
    return src;
  }
  if (opts.skillsAllow.length === 0) return undefined; // 一个都不放行=不注入
  mkdirSync(link, { recursive: true });
  for (const rel of opts.skillsAllow) {
    const clean = rel.split("\\").join("/").replace(/^\/+/, "");
    if (!clean || clean.split("/").includes("..")) continue; // 只收源目录内逻辑相对路径
    const target = join(src, clean);
    if (!existsSync(target)) continue;
    const dest = join(link, clean);
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(target, dest, "file");
  }
  return link;
}
