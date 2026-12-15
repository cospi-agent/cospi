// P0-4 技能注入按票过滤:prompt 清单与共享技能目录同一收口(grants.allows(person, `skill:<id>`, "read"))——
// 不过滤=worker 侧技能全量可见(缺陷);null person 只吃 `*` 基线(grants 语义),默认策略兜底。
import { join, relative } from "node:path";
import { loadResources, type Grants, type Resource } from "@cospi/core";

function loadSkills(stateDir: string): Resource[] {
  try {
    return loadResources(stateDir).skills;
  } catch {
    return []; // 无技能目录
  }
}

const relFile = (stateDir: string, r: Resource): string =>
  relative(join(stateDir, "skills"), r.path).split("\\").join("/");

/** prompt 注入的技能清单段(仅 grant 允许的;注入面收窄:控制字符剥离+引号剥除+长度封顶)。 */
export function skillsInventory(stateDir: string, person: string | null, grants: Grants): string {
  const lines: string[] = [];
  for (const r of loadSkills(stateDir).filter((s) => grants.allows(person, `skill:${s.id}`, "read"))) {
    const [nameRaw, descRaw] = [r.title ?? r.id, r.description ?? ""].map((s) => s.replace(/\p{C}/gu, "").trim().replace(/^["']|["']$/g, ""));
    lines.push(`- ${nameRaw.slice(0, 80)}${descRaw ? `: ${descRaw.slice(0, 200)}` : ""}（读 ${r.path}）`);
  }
  if (!lines.length) return "";
  return `\n\n【可用技能(任务匹配先 read 其 SKILL.md 全文再动手;工具调用用绝对路径)】\n${lines.join("\n")}`;
}

export interface SkillView {
  /** 技能源目录(stateDir/skills)。 */
  src: string;
  /** grant 允许注入的技能文件(相对 src,含子目录)。 */
  allow: string[];
  /** 是否被 grants 收窄(收窄 → 内核 per-launch agent dir 注入过滤视图,共享目录不再全量可见)。 */
  restricted: boolean;
}

/** worker 技能面(P0-4):prompt 与内核注入共用同一过滤,收窄时内核只落允许文件。 */
export function skillView(stateDir: string, person: string | null, grants: Grants): SkillView {
  const all = loadSkills(stateDir);
  const allowed = all.filter((r) => grants.allows(person, `skill:${r.id}`, "read"));
  return {
    src: join(stateDir, "skills"),
    allow: allowed.map((r) => relFile(stateDir, r)),
    restricted: allowed.length < all.length,
  };
}
