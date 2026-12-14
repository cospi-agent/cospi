// issue#15 工作区视图 = 按 grant 过滤的只读 lower 视图 + 个人可写 upper 层(VFS 落点)。
// lower:catalog 资源按 grant 挂给这个人(带生效档位),下层不可改;upper:本人工作区现状
// (workspaces/<person>/ 文件 + memory),写只落上层(#12 存储语义不动,本模块纯读)。
// 遮蔽规则(upper 覆盖 lower,上层同名让上层):upper 的 knowledge 相对路径 / memory 逻辑路径
// (去前导 /)命中 ① 资源路径归一(skills/…、workflows/…、config/…;绝对路径切类型根之后的相对段)
// 或 ② id 派生路径 `resources/<resource.id>`(同名 `.md` 亦算)之一 → 该资源 `overridden: true`。
// 懒建:view() 不建目录、不落文件——工作区首次写(putMemory/putKnowledge)才创建。
import type { Resource } from "./catalog.ts";
import type { GrantLevel, Grants } from "./grants.ts";
import type { VfsNodeRow, WorkspaceStore } from "./workspace.ts";

/** lower 资源的 id 派生逻辑路径:resources/<id>,如 resources/skill:deploy。 */
export function lowerResourcePath(id: string): string {
  return `resources/${id}`;
}

/** 资源路径归一为相对资产根的类型段路径(扫描器给绝对路径时切 skills|workflows|config 之后)。 */
function relResourcePath(path: string): string {
  const norm = path.split("\\").join("/").replace(/\/+$/, "");
  const m = norm.match(/(?:^|\/)(skills|workflows|config)\/(.+)$/);
  return (m ? `${m[1]}/${m[2]}` : norm).replace(/^\/+/, "");
}

export interface LowerEntry {
  id: string;
  type: Resource["type"];
  title: string | null;
  level: GrantLevel;
  overridden: boolean;
}

export interface UpperView {
  files: { path: string; content: string }[];
  memory: VfsNodeRow[];
}

export interface WorkspaceView {
  lower: LowerEntry[];
  upper: UpperView;
}

export class WorkView {
  private readonly grants: Grants;
  private readonly workspace: WorkspaceStore;

  constructor(grants: Grants, workspace: WorkspaceStore) {
    this.grants = grants;
    this.workspace = workspace;
  }

  /** lower 只显示 grant 允许的资源(生效档位);upper = 本人可写层现状。纯读,零副作用。 */
  view(personId: string): WorkspaceView {
    const upper = this.workspace.exportWorkspace(personId); // 只读遍历,不建目录
    const shadow = new Set<string>();
    for (const p of [...upper.files.map((f) => f.path), ...upper.memory.map((m) => m.path)]) {
      shadow.add(p.replace(/^\/+/, ""));
    }
    const lower: LowerEntry[] = [];
    for (const r of this.grants.resources()) {
      const level = this.grants.levelFor(personId, r.id);
      if (level === null) continue;
      lower.push({
        id: r.id,
        type: r.type,
        title: r.title ?? null,
        level,
        overridden: shadow.has(relResourcePath(r.path)) || shadow.has(lowerResourcePath(r.id)) || shadow.has(`${lowerResourcePath(r.id)}.md`),
      });
    }
    return { lower, upper: { files: upper.files, memory: upper.memory } };
  }
}
