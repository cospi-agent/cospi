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
 * 注:依赖 #291 的 exportEmployee(未合入,返回占位)。
 * DEC-23:调用同一份导出实现,不复制逻辑。
 */
export async function panelExportEmployee(
  engine: Engine,
  employeeId: string,
  out: string,
): Promise<PanelExportResult> {
  // TODO: #291 合入后启用真实导出
  return {
    ok: false,
    error: "面板导出功能依赖 #291,待其合入后启用",
  };
}

/**
 * 面板导入员工包到本地工作区。
 * 注:依赖 #291 的 importEmployee(未合入,返回占位)。
 * 红线:面板不直接写 state 目录,走既有服务面。
 */
export async function panelImportEmployee(
  engine: Engine,
  file: string,
): Promise<PanelImportResult> {
  // TODO: #291 合入后启用真实导入
  return {
    ok: false,
    error: "面板导入功能依赖 #291,待其合入后启用",
  };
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
