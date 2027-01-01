// packages/webview/src/capability-editor.ts
// #296 能力组合编辑器:面板侧选择能力→校验→预览→导出。
// DEC-21/DEC-23:导出调用 #291 同一份实现,不写第二套转换规则。
// 红线:只能编辑「要装哪些能力」(声明面),不能直接写 resource_grant(授权面归 cospi grant / 面板「资源」页)。

import { resourceCatalog } from "../../core/src/schema.ts";
import { type Category } from "../../core/src/categories.ts";
import type { Engine } from "@cospi/core";

/** 能力选择器条目(从 resource_catalog 读)。 */
export interface CapabilityEntry {
  id: string;
  kind: "skill" | "mcp" | "processor";
  ref: string;
  category?: Category;
  description?: string;
}

/** 校验结果。 */
export interface ValidationResult {
  ok: boolean;
  conflicts: string[]; // 冲突的能力 id
  missingHost: string[]; // 缺宿主能力的能力 id
  missingGrant: string[]; // 缺授权的能力 id
  versionMismatch: string[]; // 版本不兼容的能力 id
}

/**
 * 能力选择器数据源:从 resource_catalog 读,不另建清单。
 * CATEGORY_IDS 从 categories.ts 读出,不在面板侧硬编码。
 */
export function listCapabilities(engine: Engine): CapabilityEntry[] {
  const rows = engine.db
    .select()
    .from(resourceCatalog)
    .all()
    .filter((r) => r.type === "skill" || r.type === "mcp" || r.type === "processor");

  return rows.map((r) => ({
    id: r.id,
    kind: r.type as "skill" | "mcp" | "processor",
    ref: `${r.type}:${r.id}`,
    category: r.card ? JSON.parse(r.card).category : undefined,
    description: r.description ?? undefined,
  }));
}

/**
 * 实时校验:冲突 / 缺宿主能力 / 缺授权 / 版本不兼容,点名到具体条目。
 * 注:完整解析依赖 #292 的 resolver;这里做基础校验(冲突检测)。
 */
export function validateCapabilities(
  engine: Engine,
  selected: CapabilityEntry[],
): ValidationResult {
  const conflicts: string[] = [];
  const missingHost: string[] = [];
  const missingGrant: string[] = [];
  const versionMismatch: string[] = [];

  // 基础冲突检测:同一能力被两个不同版本满足
  const byId = new Map<string, CapabilityEntry[]>();
  for (const cap of selected) {
    const list = byId.get(cap.id) ?? [];
    list.push(cap);
    byId.set(cap.id, list);
  }
  for (const [id, list] of byId) {
    if (list.length > 1) {
      const refs = list.map((c) => c.ref);
      if (new Set(refs).size > 1) {
        conflicts.push(id);
      }
    }
  }

  // 缺授权检测:简化版(完整检测依赖 #292 的 resolver)
  // 注:这里跳过授权检查,由 #292 合入后启用完整解析

  return {
    ok: conflicts.length === 0 && missingHost.length === 0 && missingGrant.length === 0 && versionMismatch.length === 0,
    conflicts,
    missingHost,
    missingGrant,
    versionMismatch,
  };
}

/**
 * 预览:展示最终解析出的引用集与落点位置。
 * 注:完整预览依赖 #292 的 resolver;这里返回选中能力的引用集。
 */
export function previewCapabilities(selected: CapabilityEntry[]): { refs: string[]; landing: string[] } {
  const refs = selected.map((c) => c.ref);
  const landing = selected.map((c) => `employee/<id>/resources/${c.kind}-${c.id}`);
  return { refs, landing };
}

/**
 * 导出:#347 已接线 —— 通过注入的 exportFn 调用 #291 的 exportEmployee(同一份契约 + 同一套安全闸)。
 * 未注入 ⇒ 返回占位(向后兼容)。
 */
export async function exportCapabilities(
  stateDir: string,
  employeeId: string,
  selected: CapabilityEntry[],
  out: string,
  exportFn?: (stateDir: string, employeeId: string, opts: { out: string }) => { ok: boolean; error?: string },
): Promise<{ ok: boolean; error?: string }> {
  if (!exportFn) return { ok: false, error: "导出功能未接线(路由层未注入 exportEmployee)" };
  return exportFn(stateDir, employeeId, { out });
}

/**
 * 红线检查:面板不能直接改授权。
 * 需要授权时引导到既有授权面(cospi grant / 面板「资源」页)。
 */
export function checkAuthorizationWriteAttempt(): { ok: boolean; reason: string } {
  return {
    ok: false,
    reason: "面板不能直接写 resource_grant(授权面);请使用 cospi grant 或面板「资源」页",
  };
}
