// issue#119 skills over MCP:skill=场景封装(SKILL.md 指示文档),MCP=运输层,token=门禁。
// 发现复用 @cospi/core loadResources(唯一扫描口,不另扫盘);frontmatter `category`(issue#97 封闭词表)与
// `scope`(可见性门禁,缺省=全档;词表外按最高档兜底=fail-closed 不给降档)随文档携带——
// skill_list 按票面 scope 过滤:未授权 skill 不可见,不可见与不存在同形(404 同径,面板语义)。
import { readFileSync } from "node:fs";
import { categoryOf, loadResources, type Resource } from "@cospi/core";
import { SCOPE_RANK, type Caller, type TokenScope } from "./auth.ts";

export interface SkillEntry {
  /** frontmatter name;缺省=资源 id(skills/ 下相对路径去扩展名)。 */
  name: string;
  /** 资源 id(loadResources 稳定 id),skill_run 兜底按它命中。 */
  id: string;
  description: string;
  /** issue#97 分类词表归一(词表外落 uncategorized 展示兜底桶)。 */
  category: string;
  /** frontmatter scope:该 skill 所需最低票面档;null=全档。 */
  scope: TokenScope | null;
  /** 场景指示文档(SKILL.md)路径——skill_run 直接以全文作任务简报。 */
  path: string;
}

const SCOPE_WORDS: Record<string, true> = { admin: true, panel: true, chat: true, worker: true };

function frontmatter(text: string): Record<string, string> {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const out: Record<string, string> = {};
  for (const line of fm.split(/\r?\n/)) {
    const m = line.match(/^([a-z_]+):\s*(.+)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function toEntry(r: Resource): SkillEntry {
  const meta = frontmatter(readFileSync(r.path, "utf8"));
  const raw = meta.scope?.trim();
  // scope 词表外 fail-closed:按最高档(admin)兜底——不猜、不降档。
  const scope: TokenScope | null = raw === undefined ? null : SCOPE_WORDS[raw] ? (raw as TokenScope) : "admin";
  return { name: meta.name ?? r.id, id: r.id, description: r.description ?? "", category: categoryOf(meta.category), scope, path: r.path };
}

export function skillVisible(e: SkillEntry, caller: Caller): boolean {
  return e.scope === null || SCOPE_RANK[caller.scope] >= SCOPE_RANK[e.scope];
}

/** 可见 skill 清单(name/描述/分类;未授权 skill 不可见——按票面 scope 过滤)。 */
export function listSkills(stateDir: string, caller: Caller): SkillEntry[] {
  let resources: Resource[] = [];
  try {
    resources = loadResources(stateDir).skills;
  } catch {
    return []; // 无技能目录=空清单
  }
  return resources.map(toEntry).filter((e) => skillVisible(e, caller));
}

/** 按名/资源 id 找可见 skill;不可见与不存在同形(调用方回 404)。 */
export function findSkill(stateDir: string, name: string, caller: Caller): SkillEntry | undefined {
  return listSkills(stateDir, caller).find((e) => e.name === name || e.id === name);
}
