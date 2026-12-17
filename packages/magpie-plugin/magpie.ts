// issue#82/#20 magpie 侧资源导出入口(单包双入口:@cospi/magpie-plugin 的 exports["./server"];
// 装法 magpie plugin add @cospi/magpie-plugin,cospi 侧走同包 index.ts):读 magpie 本地资源
// (config.yaml 的 provider/mcp 面、agents/、skills/)→ 备 bundle → 直推 cospi 接收面(缺省),drop_dir 为降级。
// 形=OpenCode v1 插件(`async (input, options) => hooks`);options 配目标。辅助函数收 _internal
// (magpie 插件指南:入口文件不导出辅助函数——导出的函数都会被 host 当插件调用)。
// 契约=#82 Bundle(providers/skills/mcp);version=内容摘要(幂等:内容不变不重推)。脱敏红线:只搬接入配置,日志只记进度。
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname, basename } from "node:path";

export interface ExportOptions {
  /** cospi 接收面基址(如 http://127.0.0.1:3470);缺省走 drop_dir 降级。 */
  cospi_url?: string;
  /** cospi 票面(普通票只推本人面;admin/panel 视角全量)。 */
  token?: string;
  /** 降级收件箱(离线/跨机):写 bundle.json+引用文件。 */
  drop_dir?: string;
  /** 资源根(缺省 ~/.config/magpie;测试可指沙箱)。 */
  magpie_home?: string;
}

interface BundleSkill { name: string; content?: string; file?: string }
interface Bundle { version?: string; providers?: Record<string, unknown>; skills?: BundleSkill[]; mcp?: { mcpServers?: Record<string, unknown> } }

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** 极简 YAML→映射(缩进栈,仅取标量/映射;provider/mcpServers 两级面够用;复杂面走 drop_dir 降级)。 */
function parseYamlMap(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: { indent: number; obj: Record<string, unknown> }[] = [{ indent: -1, obj: root }];
  for (const raw of text.split("\n")) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^\s*/)![0].length;
    const m = raw.trim().match(/^(['"]?)([^:'"]+)\1:\s*(.*)$/);
    if (!m) continue;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].obj;
    const val = m[3].replace(/^['"]|['"]$/g, "");
    if (val === "") { const child: Record<string, unknown> = {}; parent[m[2]] = child; stack.push({ indent, obj: child }); }
    else parent[m[2]] = /^(true|false)$/.test(val) ? val === "true" : /^\d+$/.test(val) ? Number(val) : val;
  }
  return root;
}

/** 采集:config.yaml 的 provider/mcpServers + agents/(映射为 agent/<名>) + skills/(SKILL.md 内联)。 */
function collectBundle(home: string): Bundle {
  const skills: BundleSkill[] = [];
  const cfg = existsSync(join(home, "config.yaml")) ? parseYamlMap(readFileSync(join(home, "config.yaml"), "utf8")) : {};
  for (const dir of ["skills", "agents"]) {
    const base = join(home, dir);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const file = join(base, name, dir === "skills" ? "SKILL.md" : "AGENTS.md");
      const flat = dir === "skills" ? name : `agent/${name}`;
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) skills.push({ name: flat, content: readFileSync(file, "utf8") });
      else if (statSync(join(base, name), { throwIfNoEntry: false })?.isFile()) skills.push({ name: `${flat}.md`, content: readFileSync(join(base, name), "utf8") });
    }
  }
  const providerBlock = (cfg.provider ?? {}) as Record<string, unknown>;
  const mcpServers = { ...(((cfg.mcpServers ?? {}) as Record<string, unknown>)), ...(readJson(join(home, ".mcp.json"))?.mcpServers ?? {}) };
  const bundle: Bundle = { providers: providerBlock, skills, ...(Object.keys(mcpServers).length ? { mcp: { mcpServers } } : {}) };
  bundle.version = `m${sha(JSON.stringify(bundle)).slice(0, 12)}`;
  return bundle;
}

function readJson(p: string): any { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } }

/** 投递:直推 cospi 接收面(#82 POST /v1/plugin/magpie-plugin/bundle);缺接收面走 drop_dir 降级(离线/跨机)。 */
async function pushBundle(bundle: Bundle, opts: ExportOptions): Promise<string> {
  if (opts.cospi_url) {
    const res = await fetch(`${opts.cospi_url.replace(/\/$/, "")}/v1/plugin/magpie-plugin/bundle`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
      body: JSON.stringify(bundle),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`cospi ${res.status}`);
    return `pushed ${bundle.version}`;
  }
  if (opts.drop_dir) {
    mkdirSync(join(opts.drop_dir, "files"), { recursive: true });
    const out: Bundle = { ...bundle, skills: (bundle.skills ?? []).map((s) => ({ name: s.name, file: join("files", `${s.name.replace(/\//g, "-")}.md`) })) };
    for (const s of bundle.skills ?? []) writeFileSync(join(opts.drop_dir, "files", `${s.name.replace(/\//g, "-")}.md`), s.content ?? "");
    const tmp = join(opts.drop_dir, "bundle.json.tmp");
    writeFileSync(tmp, JSON.stringify(out));
    renameSync(tmp, join(opts.drop_dir, "bundle.json"));
    return `dropped ${bundle.version}`;
  }
  throw new Error("缺 cospi_url 与 drop_dir:options 配目标(magpie plugin add 后在 options 给 cospi_url)");
}

/** 测试/集成钩子(magpie 指南的 _internal 约定):host 只调用 default 导出,不触碰本对象。 */
export const _internal = { collectBundle, pushBundle };

/** OpenCode v1 插件形:async (input, options) => hooks;无 provider 钩子——本插件只做资源导出。
 *  自动投递:插件装载即推一次(host 启动即追平);同一 bundle 幂等(内容摘要 version,cospi 侧不重放)。 */
export default async (_input: unknown, options?: ExportOptions) => {
  const home = options?.magpie_home ?? join(homedir(), ".config", "magpie");
  try {
    console.error(`magpie-plugin(magpie): ${await pushBundle(collectBundle(home), options ?? {})}`);
  } catch (e) {
    // 跳过≠失败(#75 装载语义):导出失败只记日志,不崩 host;可行动指引给足。
    console.error(`magpie-plugin(magpie): skipped(${String(e).slice(0, 120)};options 给 cospi_url 或 drop_dir,详见 @cospi/magpie-plugin README(magpie 面))`);
  }
  return {};
};
