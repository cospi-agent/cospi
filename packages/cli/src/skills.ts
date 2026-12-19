// P0-4/issue#19 技能执行面按授权物化:prompt 清单与内核技能视图同一收口——执行注入=resolver 判 `use`
// (read≠use:只读可读不可用);每票物化最小视图(worker 不再指向全局技能目录),override 路径同走 resolver。
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { categoryOf, loadResources, type Resource, type ResourceResolver } from "@cospi/core";

function loadSkills(stateDir: string): Resource[] {
  try {
    return loadResources(stateDir).skills;
  } catch {
    return []; // 无技能目录
  }
}

const relFile = (stateDir: string, r: Resource): string =>
  relative(join(stateDir, "skills"), r.path).split("\\").join("/");

/** prompt 注入的技能清单段(仅 resolver 判 use 放行;注入面收窄:控制字符剥离+引号剥除+长度封顶)。 */
export function skillsInventory(stateDir: string, person: string | null, resolver: ResourceResolver): string {
  const lines: string[] = [];
  for (const r of loadSkills(stateDir).filter((s) => resolver.can(person, `skill:${s.id}`, "use"))) {
    const [nameRaw, descRaw] = [r.title ?? r.id, r.description ?? ""].map((s) => s.replace(/\p{C}/gu, "").trim().replace(/^["']|["']$/g, ""));
    lines.push(`- ${nameRaw.slice(0, 80)}${descRaw ? `: ${descRaw.slice(0, 200)}` : ""}（读 ${r.path}）`);
  }
  if (!lines.length) return "";
  return `\n\n【可用技能(任务匹配先 read 其 SKILL.md 全文再动手;工具调用用绝对路径)】\n${lines.join("\n")}`;
}

export type SkillScope = "admin" | "panel" | "chat" | "worker";

const SKILL_SCOPE_WORDS: Record<string, true> = { admin: true, panel: true, chat: true, worker: true };
const SKILL_SCOPE_RANK: Record<SkillScope, number> = { worker: 0, panel: 1, chat: 2, admin: 3 };

export interface SkillEntry {
  /** frontmatter name;缺省=资源 id(skills/ 下相对路径去扩展名)。 */
  name: string;
  /** 资源 id(loadResources 稳定 id;grant 键=skill:<id>)。 */
  id: string;
  description: string;
  /** issue#97 分类词表归一(词表外落 uncategorized 展示兜底桶)。 */
  category: string;
  /** frontmatter scope:可见所需最低票面档;null=全档(词表外 fail-closed 按 admin)。 */
  scope: SkillScope | null;
  /** SKILL.md 绝对路径(skill_get 读全文用)。 */
  path: string;
}

function skillFrontmatter(text: string): Record<string, string> {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const out: Record<string, string> = {};
  for (const line of fm.split(/\r?\n/)) {
    const m = line.match(/^([a-z_]+):\s*(.+)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function toSkillEntry(r: Resource): SkillEntry {
  const meta = skillFrontmatter(readFileSync(r.path, "utf8"));
  const raw = meta.scope?.trim();
  // scope 词表外 fail-closed:按最高档(admin)兜底——不猜、不降档。
  const scope: SkillScope | null = raw === undefined ? null : SKILL_SCOPE_WORDS[raw] ? (raw as SkillScope) : "admin";
  return { name: meta.name ?? r.id, id: r.id, description: r.description ?? r.title ?? "", category: categoryOf(meta.category), scope, path: r.path };
}

/**
 * issue#146/#147 MCP 面技能可见性 = 两闸 AND:
 *  ① scope 档位闸(票面 scope ≥ 技能声明档);
 *  ② grants 闸(ResourceResolver.can(person, `skill:<id>`, level);read≠use——list/get 要 read,run 要 use)。
 * 不可见与不存在同形:调用方统一按 404 回,不区分「没权限」与「没有」。
 */
export function listSkillEntries(
  stateDir: string,
  callerScope: SkillScope,
  person: string | null,
  resolver: ResourceResolver,
  level: "read" | "use" = "read",
): SkillEntry[] {
  return loadSkills(stateDir)
    .map(toSkillEntry)
    .filter((e) => (e.scope === null || SKILL_SCOPE_RANK[callerScope] >= SKILL_SCOPE_RANK[e.scope]) && resolver.can(person, `skill:${e.id}`, level));
}

/** issue#150:面板授权面按技能名找 grant 键(`skill:<id>`,id = skills/ 下相对路径去 .md;与 listSkillEntries 同一套 id)。未装上=undefined。 */
export function skillResourceId(stateDir: string, name: string): string | undefined {
  for (const r of loadSkills(stateDir)) {
    if (toSkillEntry(r).name === name) return `skill:${r.id}`;
  }
  return undefined;
}

/** 按 name/资源 id 找可见 skill(同 listSkillEntries 两闸);不可见=undefined。 */
export function findSkillEntry(
  stateDir: string,
  name: string,
  callerScope: SkillScope,
  person: string | null,
  resolver: ResourceResolver,
  level: "read" | "use" = "read",
): SkillEntry | undefined {
  return listSkillEntries(stateDir, callerScope, person, resolver, level).find((e) => e.name === name || e.id === name);
}

export interface SkillView {
  /** 技能源目录(stateDir/skills)。 */
  src: string;
  /** resolver 判 use 放行的技能文件(相对 src,含子目录);内核逐文件物化成 per-ticket 视图。 */
  allow: string[];
}

/** worker 技能面(issue#19):prompt 与内核注入共用同一 resolver 闸;路径过 canPath(override 归位再判,不旁路)。 */
export function skillView(stateDir: string, person: string | null, resolver: ResourceResolver): SkillView {
  const allowed = loadSkills(stateDir).filter((r) => resolver.canPath(person, `skills/${relFile(stateDir, r)}`, "use"));
  return {
    src: join(stateDir, "skills"),
    allow: allowed.map((r) => relFile(stateDir, r)),
  };
}
