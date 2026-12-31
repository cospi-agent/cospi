/** 资源总目录(issue#14:技能/工作流/外部工具一次扫描):消费方只读本模块,不各自再扫盘。 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fnResources, listFunctions } from "./functions.ts";

/** 扫描面产出 skill/workflow/mcp;插件/清单面可登记其他类型(如 pi_ext),id 合成仍为 `<type>:<id>`。 */
export type ResourceType = "skill" | "workflow" | "mcp" | (string & {});

export interface Resource {
  id: string;
  type: ResourceType;
  path: string;
  title?: string;
  description?: string;
  /** 版本(内容 hash,见 fileVersion);grant 指 id 不指版本,钉版本 pin 后置。 */
  version?: string;
}

interface MdMeta {
  name?: string;
  description?: string;
  heading?: string;
  firstLine?: string;
}

/** 通用 md 元数据:frontmatter name/description + 首个 `# ` 标题 + 首个非空行。 */
function parseMd(text: string): MdMeta {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  let heading: string | undefined;
  let firstLine: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (!firstLine) firstLine = t.replace(/^#\s+/, "");
    const h = t.match(/^#\s+(.+)$/);
    if (h && !heading) heading = h[1].trim();
    if (firstLine && heading) break;
  }
  return { name, description, heading, firstLine };
}

function walkMd(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkMd(p, out);
    else if (e.isFile() && extname(e.name).toLowerCase() === ".md") out.push(p);
  }
  return out;
}

/** 版本 = 源文件内容 sha256 短哈希(touch 不改版,同大小改正文必改版);读不出 → "unreadable" 显式标记(绝不拿 mtime 冒充)。 */
export function fileVersion(p: string): string {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12);
  } catch {
    return "unreadable";
  }
}

/** 稳定 id(issue#15):`<type>:<扫描 id>`,如 skill:deploy、workflow:w1、mcp:github。 */
export function resourceId(r: Pick<Resource, "type" | "id">): string {
  return `${r.type}:${r.id}`;
}

/** 唯一扫描口:skills(递归 *.md)、workflows(带 WORKFLOW.md|workflow.json 的目录)、mcp(config/mcp.json)。 */
export function loadResources(stateDir: string): { skills: Resource[]; workflows: Resource[]; mcp: Resource[]; fns: Resource[]; all: Resource[]; missing: string[] } {
  // skills:资产树 skills/ 下每个 *.md;id = 相对路径去扩展名。
  const skillsDir = join(stateDir, "skills");
  const skills: Resource[] = walkMd(skillsDir).map((p) => {
    const meta = parseMd(readFileSync(p, "utf8"));
    return {
      id: relative(skillsDir, p).split("\\").join("/").replace(/\.md$/i, ""),
      type: "skill" as const,
      path: p,
      title: meta.name ?? meta.heading ?? meta.firstLine,
      description: meta.description ?? meta.firstLine,
      version: fileVersion(p),
    };
  });
  skills.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // workflows:workflows/<name>/ 目录带 WORKFLOW.md 或 workflow.json 才算;id = 目录名。
  const workflows: Resource[] = [];
  const wfRoot = join(stateDir, "workflows");
  if (existsSync(wfRoot)) {
    for (const e of readdirSync(wfRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = join(wfRoot, e.name);
      const mdPath = join(dir, "WORKFLOW.md");
      const jsonPath = join(dir, "workflow.json");
      const hasMd = existsSync(mdPath);
      if (!hasMd && !existsSync(jsonPath)) continue;
      let title: string | undefined;
      let description: string | undefined;
      if (hasMd) {
        const meta = parseMd(readFileSync(mdPath, "utf8"));
        title = meta.name ?? meta.heading ?? meta.firstLine;
        description = meta.description ?? meta.firstLine;
      } else {
        try {
          const j = JSON.parse(readFileSync(jsonPath, "utf8")) as { name?: string; description?: string };
          title = j.name;
          description = j.description;
        } catch {
          /* 元数据坏文件:照登不出题面 */
        }
      }
      workflows.push({ id: e.name, type: "workflow", path: dir, title, description, version: fileVersion(hasMd ? mdPath : jsonPath) });
    }
    workflows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  // mcp:config/mcp.json 的 mcpServers 逐条;id = 键名,description = command/args 摘要。
  const mcp: Resource[] = [];
  const mcpPath = join(stateDir, "config", "mcp.json");
  if (existsSync(mcpPath)) {
    try {
      const cfg = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, { command?: string; args?: string[]; url?: string } | undefined> };
      for (const [key, v] of Object.entries(cfg.mcpServers ?? {})) {
        const cmd = [v?.command, ...(v?.args ?? [])].filter(Boolean).join(" ");
        mcp.push({ id: key, type: "mcp", path: mcpPath, description: cmd || v?.url, version: fileVersion(mcpPath) });
      }
    } catch {
      /* 坏 mcp.json:当无 mcp 资源 */
    }
  }

  // issue#64:固化函数一等资源(fn:<name>;违规函数 issues 非空不登记=不可授权不可调用)。
  const fns = fnResources(listFunctions(stateDir));

  // DEC-32:资产树目录「不存在」与「存在但为空」可区分——缺失显式留痕,不静默塌成空面。
  // 两处扫描口都不得静默:skills/(walkMd 扫)与 functions/(listFunctions 扫)缺失都进 missing。
  const missing = ["skills", "workflows", "functions"].filter((d) => !existsSync(join(stateDir, d)));

  return { skills, workflows, mcp, fns, all: [...skills, ...workflows, ...mcp, ...fns], missing };
}
