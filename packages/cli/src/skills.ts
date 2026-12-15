// P0-4/issue#19 技能执行面按授权物化:prompt 清单与内核技能视图同一收口——执行注入=resolver 判 `use`
// (read≠use:只读可读不可用);每票物化最小视图(worker 不再指向全局技能目录),override 路径同走 resolver。
import { join, relative } from "node:path";
import { loadResources, type Resource, type ResourceResolver } from "@cospi/core";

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
