// packages/webview/src/panel-export-import.ts
// #297 面板导出导入闭环:Panel → CLI → 本地工作区。
// DEC-23:面板导出调用 #291 同一份导出实现,不复制逻辑、不走中间格式。
// 红线:面板不直接写 state 目录(走既有服务面)。

import type { Engine } from "@cospi/core";

/** 面板导出结果。 */
export interface PanelExportResult {
  ok: boolean;
  error?: string;
  file?: string;
}

/** 面板导入结果。 */
export interface PanelImportResult {
  ok: boolean;
  error?: string;
  actionable?: string; // 可行动提示(哪个资源缺、哪条授权缺)
}

/**
 * 面板导出员工包。
 * #347:#291 已合入,通过 routes.ts 注入的 exportFn 调用同一份实现(DEC-23:不复制逻辑)。
 * 未注入 ⇒ 返回占位(向后兼容)。
 */
export async function panelExportEmployee(
  engine: Engine,
  employeeId: string,
  out: string,
  exportFn?: (stateDir: string, employeeId: string, opts: { out: string }) => { ok: boolean; error?: string; file?: string },
): Promise<PanelExportResult> {
  if (!exportFn) return { ok: false, error: "导出功能未接线(路由层未注入 exportEmployee)" };
  return exportFn(engine.stateDir, employeeId, { out });
}

/**
 * 面板导入员工包到本地工作区。
 * #347:#291 已合入,通过 routes.ts 注入的 importFn 调用同一份实现。
 * 红线:面板不直接写 state 目录,走既有服务面。
 */
export async function panelImportEmployee(
  engine: Engine,
  file: string,
  importFn?: (stateDir: string, file: string, opts?: { employeeId?: string }) => { ok: boolean; error?: string },
): Promise<PanelImportResult> {
  if (!importFn) return { ok: false, error: "导入功能未接线(路由层未注入 importEmployee)" };
  return importFn(engine.stateDir, file);
}

/**
 * 从错误信息提取可行动提示(哪个资源缺、哪条授权缺)。
 * 注:不是原始堆栈,是可行动的用户提示。
 */
export function extractActionableHint(error: string): string {
  // 简化版:提取关键信息
  if (error.includes("sha256")) {
    return "包被篡改或损坏,请重新导出";
  }
  if (error.includes("缺宿主能力")) {
    return "缺少宿主能力,请检查 requires_host 声明";
  }
  if (error.includes("未授权")) {
    return "缺少授权,请使用 cospi grant 或面板「资源」页授权";
  }
  return "导入失败,请检查包完整性";
}
