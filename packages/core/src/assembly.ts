// packages/core/src/assembly.ts
// #292 员工依赖解析:能力集合 → 引用集(复用既有三类 id 形制)+ 版本/兼容性校验。
// 解析结果登记进既有真源 resource_catalog(不新建第二个装配真源)。
//
// 三类 id 形制(与 resolver.ts / grants.ts 同形,不新造语法):
//   skill:<name>        → resource_catalog id = skill:<name>
//   mcp:<server>.<tool> → resource_catalog id = mcp:<server>.<tool>
//   processor:<id>      → resource_catalog id = processor:<id>
//
// 兼容性三类约束(各有明确判定,不静默):
//   1. min_core_version:coreAtLeast(coreVersion, minCore)
//   2. requires_host:requiresHost ⊆ hostCapabilities
//   3. 资源 version:同一能力被两个不同版本满足 ⇒ 点名冲突

import { type Resource } from "./catalog.ts";

// coreAtLeast 同形于 @cospi/plugin 的同名函数(数字三段比较);core 不引 plugin(分层纪律,第 1 层不得引第 3 层)。
function coreAtLeast(current: string, min: string): boolean {
  const a = current.split(".").map((x) => Number(x) || 0);
  const b = min.split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

/** 员工能力集合项(§14.4 CapabilitySet;kind 复用 3 类 id 形,不是新造 kind)。 */
export interface CapabilitySet {
  id: string;
  kind: "skill" | "mcp" | "processor";
  ref: string;
  description?: string;
  requiresHost?: string[];
  minCore?: string;
}

/** 依赖冲突:同一能力被两个不同版本满足 ⇒ 点名,不静默取一个。 */
export interface DependencyConflict {
  capability: string;
  ref: string;
  versions: string[];
}

/** 解析通过的依赖项(resource_catalog 登记用)。 */
export interface ResolvedDependency {
  capability: string;
  ref: string;
  kind: "skill" | "mcp" | "processor";
  version?: string;
  resourceId: string;
}

/** 解析结果:resolved = 通过;conflicts = 版本冲突(点名);errors = fail-closed 拒(点名)。 */
export interface DependencyResult {
  ok: boolean;
  resolved: ResolvedDependency[];
  conflicts: DependencyConflict[];
  errors: string[];
}

/** ref 形制校验:三类 id 形(skill:/mcp:/processor:)之外 = 未登记形态 ⇒ 拒。 */
const REF_PATTERNS: ReadonlyArray<{ kind: CapabilitySet["kind"]; re: RegExp }> = [
  { kind: "skill", re: /^skill:[A-Za-z0-9_.-]+$/ },
  { kind: "mcp", re: /^mcp:[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+$/ },
  { kind: "processor", re: /^processor:[A-Za-z0-9_.-]+$/ },
];

export function classifyRef(ref: string): CapabilitySet["kind"] | null {
  for (const { kind, re } of REF_PATTERNS) if (re.test(ref)) return kind;
  return null;
}

export interface ResolveOpts {
  /** 已登记资源(来自 loadResources / resource_catalog),用于版本冲突检测。 */
  existing?: Resource[];
  /** 宿主能力词表(detectHostCapabilities),用于 requires_host 判定。 */
  hostCapabilities?: readonly string[];
  /** 当前 core 版本(detectCoreVersion),用于 min_core_version 判定。 */
  coreVersion?: string;
}

/**
 * 员工依赖解析(纯函数;登记由调用方拿 resolved 列表走 Grants.upsertResource / syncCatalog)。
 *
 * fail-closed 纪律:
 *   - 未登记形态(三类 id 形之外)⇒ errors 点名拒;
 *   - 宿主能力不足 ⇒ errors 点名拒;
 *   - min_core_version 不满足 ⇒ errors 点名拒;
 *   - 同一能力两个版本 ⇒ conflicts 点名(不静默取一个)。
 */
export function resolveEmployeeDependencies(
  capabilities: readonly CapabilitySet[],
  opts: ResolveOpts = {},
): DependencyResult {
  const resolved: ResolvedDependency[] = [];
  const conflicts: DependencyConflict[] = [];
  const errors: string[] = [];
  const seenById = new Map<string, { ref: string; version?: string }>();

  for (const cap of capabilities) {
    // ① ref 形制校验(未登记 = 拒并点名)
    const kind = classifyRef(cap.ref);
    if (kind === null) {
      errors.push(`未登记引用形态:${cap.ref}(能力 ${cap.id};只认 skill:<name> / mcp:<server>.<tool> / processor:<id>,新形态须先登记入表)`);
      continue;
    }
    if (kind !== cap.kind) {
      errors.push(`能力 ${cap.id} 声明 kind=${cap.kind} 与 ref ${cap.ref} 的形制 ${kind} 不一致`);
      continue;
    }

    // ② requires_host 判定(宿主能力不足 = 拒)
    const missingHost = (cap.requiresHost ?? []).filter((c) => !(opts.hostCapabilities ?? []).includes(c));
    if (missingHost.length) {
      errors.push(`能力 ${cap.id} 缺宿主能力 ${missingHost.join("/")}(requires_host=${cap.requiresHost?.join(",")} ⊄ host=${(opts.hostCapabilities ?? []).join(",") || "无"})`);
      continue;
    }

    // ③ min_core_version 判定
    if (cap.minCore && opts.coreVersion && !coreAtLeast(opts.coreVersion, cap.minCore)) {
      errors.push(`能力 ${cap.id} 需 core>=${cap.minCore},当前 ${opts.coreVersion}`);
      continue;
    }

    // ④ 版本冲突检测(同一能力被两个不同版本满足 ⇒ 点名,不进 resolved)
    const existing = seenById.get(cap.id);
    if (existing && existing.ref !== cap.ref) {
      const already = conflicts.find((c) => c.capability === cap.id);
      if (already) {
        if (!already.versions.includes(existing.ref)) already.versions.push(existing.ref);
        if (!already.versions.includes(cap.ref)) already.versions.push(cap.ref);
      } else {
        // 首次冲突:把已进 resolved 的那条也撤出来,两个版本都点名
        conflicts.push({ capability: cap.id, ref: cap.ref, versions: [existing.ref, cap.ref] });
        const idx = resolved.findIndex((r) => r.capability === cap.id);
        if (idx >= 0) resolved.splice(idx, 1);
      }
      continue;
    }
    if (existing) continue; // 同 ref 重复 ⇒ 跳过(不重复 resolved)
    seenById.set(cap.id, { ref: cap.ref });

    resolved.push({
      capability: cap.id,
      ref: cap.ref,
      kind,
      resourceId: cap.ref, // 三类 id 形即 resource_catalog id(与 catalogResourceId 同形)
    });
  }

  return { ok: errors.length === 0 && conflicts.length === 0, resolved, conflicts, errors };
}
