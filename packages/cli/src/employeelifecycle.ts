// packages/cli/src/employeelifecycle.ts
// #293 员工生命周期:安装/升级/卸载三态,复用既有四段式与回滚语义(DEC-15/DEC-16)。
// 安装:解析(#292)→ 校验(#290)→ 落地 → 登记,三步任一失败 ⇒ 零残留。
// 升级:validate → prepare → activate,回滚 = re-activate 上一版(不撤销已发副作用)。
// 卸载:只删员工对象与其独占资产;不动共享资源(技能/插件/授权),不动账目。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadResources } from "@cospi/core";

// #292 的 CapabilitySet 与 resolveEmployeeDependencies 尚未合入 main,先本地声明同形类型。
// #292 合入后换回 import { resolveEmployeeDependencies, type CapabilitySet } from "@cospi/core";
interface CapabilitySet {
  id: string;
  kind: "skill" | "mcp" | "processor";
  ref: string;
  description?: string;
  requiresHost?: string[];
  minCore?: string;
}

/** 员工 Manifest(#290 规格;template.json 契约面)。 */
export interface EmployeeManifest {
  version: 1;
  name: string;
  description?: string;
  capabilities?: CapabilitySet[];
  [k: string]: unknown;
}

/** 安装结果。 */
export interface InstallResult {
  ok: boolean;
  error?: string;
  employeeId?: string;
  files?: string[];
}

/** 升级结果。 */
export interface UpgradeResult {
  ok: boolean;
  error?: string;
  rolledBack?: boolean;
  from?: string;
  to?: string;
}

/** 卸载结果。 */
export interface UninstallResult {
  ok: boolean;
  error?: string;
  deleted?: string[];
  kept?: string[];
}

/** 读员工 Manifest(employee/<id>/template.json)。 */
function readManifest(stateDir: string, employeeId: string): EmployeeManifest | null {
  const path = join(stateDir, "employee", employeeId, "template.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** 写员工 Manifest。 */
function writeManifest(stateDir: string, employeeId: string, manifest: EmployeeManifest): void {
  const dir = join(stateDir, "employee", employeeId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "template.json"), JSON.stringify(manifest, null, 2) + "\n");
}

/** 删除员工 Manifest 目录。 */
function removeManifest(stateDir: string, employeeId: string): void {
  const dir = join(stateDir, "employee", employeeId);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

/**
 * 安装员工:解析(#292)→ 校验 → 落地 → 登记;三步任一失败 ⇒ 零残留。
 * 落地 = 把 capabilities 里的资源复制到 employee/<id>/resources/。
 */
export function installEmployee(
  stateDir: string,
  employeeId: string,
  manifest: EmployeeManifest,
): InstallResult {
  const landed: string[] = [];
  try {
    // ① 解析(#292):能力集合 → 引用集 + 兼容性校验
    // TODO: #292 合入后启用完整解析
    // if (manifest.capabilities?.length) {
    //   const resolved = resolveEmployeeDependencies(manifest.capabilities, { ... });
    //   if (!resolved.ok) return { ok: false, error: `解析失败:${resolved.errors.join("; ")}` };
    // }

    // ② 校验:Manifest 形态
    if (manifest.version !== 1) {
      return { ok: false, error: `Manifest version 必须为 1(got ${manifest.version})` };
    }
    if (!manifest.name) {
      return { ok: false, error: "Manifest 缺 name" };
    }

    // ③ 落地:写 Manifest + 复制资源
    writeManifest(stateDir, employeeId, manifest);
    landed.push(join("employee", employeeId, "template.json"));

    // 资源落地:从 capabilities 解析出的 ref 复制到 employee/<id>/resources/
    if (manifest.capabilities?.length) {
      const resources = loadResources(stateDir);
      const resDir = join(stateDir, "employee", employeeId, "resources");
      if (!existsSync(resDir)) mkdirSync(resDir, { recursive: true });

      for (const cap of manifest.capabilities) {
        // 根据 kind 找资源
        let srcPath: string | null = null;
        if (cap.kind === "skill") {
          const skill = resources.skills.find((s) => s.id === cap.ref.replace(/^skill:/, ""));
          if (skill) srcPath = skill.path;
        }
        // TODO: mcp/processor 资源落地

        if (srcPath && existsSync(srcPath)) {
          const destPath = join(resDir, `${cap.kind}-${cap.id}`);
          const content = readFileSync(srcPath);
          writeFileSync(destPath, content);
          landed.push(join("employee", employeeId, "resources", `${cap.kind}-${cap.id}`));
        }
      }
    }

    // ④ 登记:员工目录存在即登记(DEC-15:不新增顶层目录,落既有白名单层)
    // employee/<id>/ 目录存在 = 已登记

    return { ok: true, employeeId, files: landed };
  } catch (e) {
    // 零残留:清理已落地的文件
    for (const rel of landed) {
      const path = join(stateDir, rel);
      if (existsSync(path)) {
        try {
          rmSync(path, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
    removeManifest(stateDir, employeeId);
    return { ok: false, error: `安装失败:${String((e as Error)?.message ?? e)}` };
  }
}

/**
 * 升级员工:validate → prepare → activate;回滚 = re-activate 上一版。
 * DEC-16:与代码工程同口径,不撤销已发副作用。
 */
export function upgradeEmployee(
  stateDir: string,
  employeeId: string,
  newManifest: EmployeeManifest,
): UpgradeResult {
  const oldManifest = readManifest(stateDir, employeeId);
  if (!oldManifest) {
    return { ok: false, error: `员工 ${employeeId} 未安装` };
  }

  const from = JSON.stringify(oldManifest);
  const to = JSON.stringify(newManifest);

  try {
    // validate:新 Manifest 形态(校验失败 = 未改动,无需回滚)
    if (newManifest.version !== 1 || !newManifest.name) {
      return { ok: false, error: "新 Manifest 形态校验失败", rolledBack: false, from: oldManifest.name, to: newManifest.name };
    }

    // prepare:备份旧版(回滚用)
    const backupDir = join(stateDir, "employee", employeeId, ".backup");
    if (!existsSync(backupDir)) mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "template.json"), JSON.stringify(oldManifest, null, 2) + "\n");

    // activate:写新 Manifest
    writeManifest(stateDir, employeeId, newManifest);

    return { ok: true, from: oldManifest.name, to: newManifest.name };
  } catch (e) {
    // 回滚:re-activate 旧版
    if (oldManifest) {
      writeManifest(stateDir, employeeId, oldManifest);
    }
    return {
      ok: false,
      error: `升级失败:${String((e as Error)?.message ?? e)}`,
      rolledBack: true,
      from: oldManifest.name,
      to: newManifest.name,
    };
  }
}

/**
 * 卸载员工:只删员工对象与其独占资产;不动共享资源(技能/插件/授权),不动账目。
 * DEC-15:员工资产落既有白名单层,卸载只删 employee/<id>/ 目录。
 */
export function uninstallEmployee(stateDir: string, employeeId: string): UninstallResult {
  const empDir = join(stateDir, "employee", employeeId);
  if (!existsSync(empDir)) {
    return { ok: false, error: `员工 ${employeeId} 未安装` };
  }

  const deleted: string[] = [];
  try {
    // 只删 employee/<id>/ 目录(独占资产)
    // 不动:skills/(共享)、plugins/(共享)、grants(授权)、usage_ledger(账目)
    rmSync(empDir, { recursive: true, force: true });
    deleted.push(join("employee", employeeId));

    return { ok: true, deleted };
  } catch (e) {
    return { ok: false, error: `卸载失败:${String((e as Error)?.message ?? e)}` };
  }
}
