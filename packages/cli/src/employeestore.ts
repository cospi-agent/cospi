// packages/cli/src/employeestore.ts
// #291 员工包导出/导入:自包含包(DEC-21:资源本体进包 + 清单记 sha256)。
// 导出 = Manifest + 资源本体 + sha256 清单;导入 = 校验 + 装入本地工作区(与手工拼装一致)。
// 安全闸:沿用 template.ts 同口径(isSensitivePath / hasInlineSecrets / findSecretText)。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { findSecretText, hasInlineSecrets, isSensitivePath, loadResources } from "@cospi/core";

const sha256 = (buf: Buffer | string): string => createHash("sha256").update(buf).digest("hex");

/** 能力集合项(#292 CapabilitySet 同形;#292 未合 main 前本地声明,合后换 import)。 */
interface CapabilitySetItem {
  id: string;
  kind: "skill" | "mcp" | "processor";
  ref: string;
  description?: string;
  requiresHost?: string[];
  minCore?: string;
}

/** 导出包形态(DEC-21 自包含:资源本体进包 + 清单记 sha256)。 */
export interface EmployeeExport {
  apiVersion: 1;
  kind: "employee-export";
  employee: {
    id: string;
    name: string;
    description?: string;
    capabilities?: CapabilitySetItem[];
    [k: string]: unknown;
  };
  files: Array<{ path: string; sha256: string; content: string }>; // content = base64
}

/** 扫描员工资源(skills/workflows/mcp/fns),返回相对路径→内容。 */
function scanEmployeeResources(stateDir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const res = loadResources(stateDir);
  for (const r of res.all) {
    // path 可能是绝对形或相对形;统一取仓内相对形
    const rel = r.path.startsWith(stateDir) ? relative(stateDir, r.path) : r.path;
    const abs = join(stateDir, rel);
    if (existsSync(abs) && statSync(abs).isFile()) {
      out.set(rel, readFileSync(abs));
    }
  }
  return out;
}

/** 安全闸:拒敏感文件 + 拒内联明文密钥(与 template.ts 同口径)。 */
function securityGates(files: Map<string, Buffer>): string[] {
  const problems: string[] = [];
  for (const [rel, buf] of files) {
    if (isSensitivePath(rel)) problems.push(`敏感文件:${rel}`);
    const text = buf.toString("utf8");
    if (hasInlineSecrets(text)) problems.push(`内联明文密钥:${rel}`);
    const hits = findSecretText(text);
    if (hits.length) problems.push(`明文密钥命中:${rel}(${hits.join(",")})`);
  }
  return problems;
}

/** 导出员工包(自包含:Manifest + 资源本体 + sha256 清单)。 */
export function exportEmployee(
  stateDir: string,
  employeeId: string,
  opts: { out: string; manifest?: Record<string, unknown> },
): { ok: boolean; error?: string; file?: string; fileCount?: number } {
  // 读 Manifest(employee/<id>/template.json 或 state 根 template.json)
  const manifestPath = join(stateDir, "employee", employeeId, "template.json");
  const altManifestPath = join(stateDir, "template.json");
  let manifest: Record<string, unknown> = opts.manifest ?? {};
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } else if (existsSync(altManifestPath)) {
    manifest = JSON.parse(readFileSync(altManifestPath, "utf8"));
  }
  if (!manifest.name && !opts.manifest) {
    return { ok: false, error: `员工 ${employeeId} 无 Manifest(employee/${employeeId}/template.json 或 template.json)` };
  }

  // 扫描资源
  const resources = scanEmployeeResources(stateDir);

  // 安全闸
  const problems = securityGates(resources);
  if (problems.length) return { ok: false, error: `安全闸拒导:${problems.join("; ")}` };

  // 构建导出包
  const files: EmployeeExport["files"] = [];
  for (const [rel, buf] of resources) {
    files.push({ path: rel, sha256: sha256(buf), content: buf.toString("base64") });
  }
  const exp: EmployeeExport = {
    apiVersion: 1,
    kind: "employee-export",
    employee: {
      id: employeeId,
      name: (manifest.name as string) ?? employeeId,
      description: manifest.description as string | undefined,
      capabilities: manifest.capabilities as CapabilitySetItem[] | undefined,
      ...manifest,
    },
    files,
  };

  // 写出
  const outDir = dirname(opts.out);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  writeFileSync(opts.out, JSON.stringify(exp, null, 2) + "\n");
  return { ok: true, file: opts.out, fileCount: files.length };
}

/** 导入员工包(校验 sha256 + 装入本地工作区;与手工拼装一致)。 */
export function importEmployee(
  stateDir: string,
  filePath: string,
  opts: { employeeId?: string } = {},
): { ok: boolean; error?: string; installed?: string[]; conflict?: string[] } {
  if (!existsSync(filePath)) return { ok: false, error: `导出包不存在:${filePath}` };
  let exp: EmployeeExport;
  try {
    exp = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (e) {
    return { ok: false, error: `导出包解析失败:${String(e)}` };
  }
  if (exp.kind !== "employee-export" || exp.apiVersion !== 1) {
    return { ok: false, error: `导出包形态认不出:kind=${exp.kind} apiVersion=${exp.apiVersion}` };
  }

  // 校验 sha256(fail-closed:篡改任一资源 ⇒ 拒 + 点名)
  for (const f of exp.files) {
    const buf = Buffer.from(f.content, "base64");
    const actual = sha256(buf);
    if (actual !== f.sha256) {
      return { ok: false, error: `sha256 校验失败:${f.path}(期望 ${f.sha256},实际 ${actual})——包被篡改` };
    }
  }

  // 安全闸(导入侧也查,防导出侧漏)
  const files = new Map<string, Buffer>();
  for (const f of exp.files) files.set(f.path, Buffer.from(f.content, "base64"));
  const problems = securityGates(files);
  if (problems.length) return { ok: false, error: `安全闸拒装:${problems.join("; ")}` };

  // 装入工作区(与手工拼装一致:写文件到对应路径)
  const employeeId = opts.employeeId ?? exp.employee.id;
  const installed: string[] = [];
  const conflict: string[] = [];
  for (const f of exp.files) {
    // 拒路径穿越
    if (f.path.includes("..") || f.path.startsWith("/") || f.path.includes("\\")) {
      return { ok: false, error: `路径穿越拒装:${f.path}` };
    }
    const dest = join(stateDir, f.path);
    const destDir = dirname(dest);
    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
    if (existsSync(dest)) {
      // 已存在:比对内容,不同 = 冲突(不静默覆盖)
      const existing = readFileSync(dest);
      if (sha256(existing) !== f.sha256) {
        conflict.push(f.path);
        continue;
      }
      // 内容相同 = 幂等(跳过)
      continue;
    }
    writeFileSync(dest, Buffer.from(f.content, "base64"));
    installed.push(f.path);
  }

  // 写 Manifest(employee/<id>/template.json)
  const manifestDir = join(stateDir, "employee", employeeId);
  if (!existsSync(manifestDir)) mkdirSync(manifestDir, { recursive: true });
  const manifestPath = join(manifestDir, "template.json");
  const { id, name, description, capabilities, ...rest } = exp.employee;
  writeFileSync(manifestPath, JSON.stringify({ version: 1, name, description, capabilities, ...rest }, null, 2) + "\n");

  return { ok: conflict.length === 0, installed, conflict: conflict.length ? conflict : undefined };
}
