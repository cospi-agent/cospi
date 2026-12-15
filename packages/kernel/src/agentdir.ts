import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** P0-5 计划段工具面(pi defaultTools 平名单=替换选择集;write/edit/bash/powershell 物理不给)。 */
export const READONLY_TOOLS = ["read", "grep", "find", "ls"];

export interface AgentDirOpts {
  /** 技能源目录(stateDir/skills);缺省=不注入技能。 */
  skillsDir?: string;
  /** resolver 判 use 放行的技能文件(相对 skillsDir 的逻辑相对路径);缺省=全量(仍逐文件物化,issue#19 不指全局目录)。 */
  skillsAllow?: string[];
  /** P0-5 计划段(dry-run plan/awaiting):defaultTools 收窄为只读面,写/执行工具物理不给。 */
  readOnlyTools?: boolean;
  /** issue#19:每票物化的最小 MCP 配置(经 ResourceResolver use 闸过滤后的 mcpServers 映射);缺省=不注入。 */
  mcpServers?: Record<string, unknown>;
}

/**
 * Writes agent dir files for the given gateway host (127.0.0.1 host workers, 10.0.2.101 sandbox VMs).
 * Attribution rides on the request header; the per-worker child resolves
 * $COSPI_ATTR from its own process env (set by the Supervisor).
 * P0-4/P0-5/issue#19:技能面按 resolver 过滤逐文件物化(skillsAllow),MCP 面同过滤注入,计划段工具面只读。
 */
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
    // issue#19:MCP 面同 skills 收口——只进 resolver 放行的 server(连接/调用授权的执行期硬闸)。
    ...(opts.mcpServers && Object.keys(opts.mcpServers).length > 0 ? { mcpServers: opts.mcpServers } : {}),
    // P0-5 计划段:defaultTools 平名单替换选择集——只读面,提示词不是执法。
    ...(opts.readOnlyTools ? { defaultTools: READONLY_TOOLS } : {}),
  };
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
  chmodSync(join(dir, "settings.json"), 0o600);
}

/** 递归列出目录内全部文件(逻辑相对路径)——全量视图也逐文件物化,不软链整目录(issue#19)。 */
function walkRel(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walkRel(join(dir, e.name), rel));
    else if (e.isFile() || e.isSymbolicLink()) out.push(rel);
  }
  return out;
}

/**
 * skills→worker 消费链(内核 v8,真机制):pi 的 loadSkills 只吃 settings.skills 显式路径(includeDefaults=false,
 * 默认目录根本不扫)。issue#19 每票物化最小视图:dir/skills 只落授权文件(逐文件软链)——worker 不再被
 * 指向全局技能目录;未给 skillsAllow=全量(仍逐文件,同法物化)。返回注入面路径,不注入=undefined。
 */
function materializeSkillsView(dir: string, opts: AgentDirOpts): string | undefined {
  const src = opts.skillsDir;
  if (!src || !existsSync(src)) return undefined;
  const link = join(dir, "skills");
  try { rmSync(link, { recursive: true, force: true }); } catch { /* 无旧链 */ }
  const allow = opts.skillsAllow ?? walkRel(src);
  if (allow.length === 0) return undefined; // 一个都不放行=不注入
  mkdirSync(link, { recursive: true });
  for (const rel of allow) {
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

