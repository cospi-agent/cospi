import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hasInlineSecrets, isFlatName } from "@cospi/core";

/** P0-5 计划段工具面(pi defaultTools 平名单=替换选择集;write/edit/bash/powershell 物理不给)。 */
export const READONLY_TOOLS = ["read", "grep", "find", "ls"];

export interface AgentDirOpts {
  /** 技能源目录(stateDir/skills);缺省=不注入技能。 */
  skillsDir?: string;
  /** resolver 判 use 放行的技能文件(相对 skillsDir 的逻辑相对路径);缺省=全量(仍逐文件物化,issue#19 不指全局目录)。 */
  skillsAllow?: string[];
  /** P0-5 计划段(dry-run plan/awaiting):defaultTools 收窄为只读面,写/执行工具物理不给。 */
  readOnlyTools?: boolean;
  /**
   * issue#19:每票物化的最小 MCP 配置(经 ResourceResolver use 闸过滤后的 mcpServers 映射);缺省=不注入。
   * issue#148:落位从 `settings.json` 的 `mcpServers` 键改成 `<dir>/mcp.json`(顶层 `mcpServers` 键)——
   * 前者全仓无读者(僵尸注入),pi 的 MCP 客户端只吃 `<agentDir>/mcp.json`(以及受 projectTrusted 闸的 `<cwd>/.pi/mcp.json`)。
   */
  mcpServers?: Record<string, unknown>;
  /**
   * 要在这一票上装载的 pi 扩展(名字 + 源文件绝对路径)。落位方式与技能视图一致:
   * 逐文件复制进 agent 目录,不软链、不指全局清单——没进这一票清单的就不会被这一票装载(issue#43)。
   */
  piExtensions?: PiExtensionRef[];
  /**
   * issue#49:本票放行扩展的非敏感配置(qualifiedName → config)。落盘 <dir>/cospi-ext-config.json
   * (0600),经 COSPI_PI_EXT_CONFIG 环境变量交给扩展读取;明文密钥段拒写(落盘前二次密钥检查)。
   */
  piExtConfig?: Record<string, Record<string, unknown>>;
}

/** 一个 pi 扩展的引用:名字用于落位与自检,文件是源(仓库或状态目录里的 .ts)。 */
export interface PiExtensionRef {
  name: string;
  file: string;
}

/**
 * Writes agent dir files for the given gateway host (127.0.0.1 host workers, 10.0.2.101 sandbox VMs).
 * Attribution rides on the request header; the per-worker child resolves
 * $COSPI_ATTR from its own process env (set by the Supervisor).
 * P0-4/P0-5/issue#19:技能面按 resolver 过滤逐文件物化(skillsAllow),MCP 面同过滤注入,计划段工具面只读。
 */
export function writeAgentDir(dir: string, baseUrlHost: string, gwPort: number, aliases: string[], apiKey: string, opts: AgentDirOpts = {}): void {
  mkdirSync(dir, { recursive: true });
  materializeExtensionsView(dir, opts);
  materializeExtConfig(dir, opts.piExtConfig); // issue#49:无扩展也清旧配置(每次落位重写)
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
  // issue#19/#148:MCP 面同 skills 收口——只进 resolver 放行的 server(连接/调用授权的执行期硬闸),
  // 并且落 <dir>/mcp.json 才有人读;不放行就删旧文件(每次落位重写,续跑/换机不拿旧配置)。
  materializeMcpConfig(dir, opts.mcpServers, baseUrlHost);
}

/**
 * issue#148:MCP 客户端配置的真落位=<dir>/mcp.json(0600,形如 {mcpServers:{...}})。
 * settings.json 里的 mcpServers 键从 #19 起就没有读者——写在那里等于写一份"看起来像白名单"的惰性字段
 * (同 extensions 键的教训:惰性字段比没有它更危险)。
 */
function materializeMcpConfig(dir: string, servers: Record<string, unknown> | undefined, baseUrlHost: string): void {
  const path = join(dir, MCP_CONFIG_FILE);
  rmSync(path, { force: true });
  if (!servers || Object.keys(servers).length === 0) return;
  // issue#148 B路③:L1 VM 里 127.0.0.1 是客体自己——回环代理 url 的主机改写成宿主网关地址(与 models.json baseUrl 同 host)。
  const isLoopHost = baseUrlHost === "127.0.0.1" || baseUrlHost === "localhost" || baseUrlHost === "::1" || baseUrlHost === "[::1]";
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(servers)) {
    const s = v as { url?: unknown } & Record<string, unknown>;
    if (!isLoopHost && typeof s?.url === "string") {
      try {
        const u = new URL(s.url);
        if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]") {
          u.hostname = baseUrlHost;
          out[k] = { ...s, url: u.toString() };
          continue;
        }
      } catch {
        /* 非法 URL 原样保留(daemon 代理按形制闸拒) */
      }
    }
    out[k] = v;
  }
  writeFileSync(path, JSON.stringify({ mcpServers: out }, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600); // mode 只对新建生效,老文件补 chmod
}

/** issue#49:配置注入文件名(COSPI_PI_EXT_CONFIG 指向它;L1 客体视图 /work/.agentdir/<名>)。 */
export const PI_EXT_CONFIG_FILE = "cospi-ext-config.json";

/** issue#148:每票最小 MCP 配置落位文件名(与 models.json/settings.json 同级,0600)。 */
export const MCP_CONFIG_FILE = "mcp.json";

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
 * pi 执行期扩展的物化(issue#43):把清单放行的扩展逐份复制进 <dir>/extensions/。
 *
 * 落位方式只有这一条成立,原因要写清,否则下一个人会以为 settings.json 里那份名单在把关:
 *  - pi 会自行扫 <agentDir>/extensions/ 并装载其中的 *.ts(discoverAndLoadExtensions 的
 *    第 2 步,与 configuredPaths 无关)。把文件放进这个目录 = 它会被装载,不需要另写一份名单。
 *  - settings.json 的 extensions 键只吃 `!`/`-`(排除)与 `+`(强制 inclusion)前缀;
 *    裸路径既不放开也不关闭——实测写与不写都是同一个装载集。所以这里**不写**这个键:
 *    一份"看起来像白名单"的惰性字段,比没有它更危险(有人往里加 `!name` 就会静默关掉守卫)。
 *  - 复制而不是软链:技能视图用软链是因为那只是只读文本;扩展是**会被编译并执行的代码**,
 *    链出去等于把源目录当隐式依赖——源被改动会静默影响之后每一票。
 *  - 目录每次重写:续跑/换机重来时不能拿旧清单去装载。
 * 名字不合法或源文件读不出的整条跳过:清单是人的声明不是事实,笔误不该废掉一票。
 *
 * 默认关 = 没有清单就没有这个目录,因此"默认不装"是真的默认不装(不是扫全量再过滤)。
 */
function materializeExtensionsView(dir: string, opts: AgentDirOpts): void {
  const refs = opts.piExtensions ?? [];
  const extDir = join(dir, "extensions");
  try {
    rmSync(extDir, { recursive: true, force: true });
  } catch {
    /* 无旧副本 */
  }
  if (refs.length === 0) return;
  mkdirSync(extDir, { recursive: true });

  for (const ref of refs) {
    // 名字只当落位文件名用:统一扁平合法名(issue#48 共用 core 校验)——`/`、`\`、`..`、空名一律拒,
    // 直接杜绝 `security/scrub` 这类名字把 writeFileSync 拖进 ENOENT 的面。
    if (!isFlatName(ref.name)) continue;
    if (!existsSync(ref.file)) continue;
    const dest = join(extDir, ref.name + ".ts");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(ref.file));
  }
}

/**
 * issue#49 配置注入:<dir>/cospi-ext-config.json(0600,按 qualifiedName 分段)。
 * 落盘前二次密钥检查——上游派单闸已拒过,这里防的是直调 writeAgentDir 的旁路:明文凭据段拒写。
 * 无配置 = 不留文件(每次落位重写,续跑不拿旧配置)。返回实际写入的文件绝对路径(undefined=没写)。
 */
function materializeExtConfig(dir: string, config: Record<string, Record<string, unknown>> | undefined): string | undefined {
  const path = join(dir, PI_EXT_CONFIG_FILE);
  rmSync(path, { force: true });
  const clean: Record<string, Record<string, unknown>> = {};
  for (const [name, cfg] of Object.entries(config ?? {})) {
    if (!isFlatName(name) || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    if (hasInlineSecrets(cfg)) {
      console.warn(`pi-ext: ${name} 配置含明文密钥,拒写 ${PI_EXT_CONFIG_FILE}(issue#49)`);
      continue;
    }
    clean[name] = cfg;
  }
  if (Object.keys(clean).length === 0) return undefined;
  writeFileSync(path, JSON.stringify(clean, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600); // mode 只对新建生效,老文件补 chmod
  return path;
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

