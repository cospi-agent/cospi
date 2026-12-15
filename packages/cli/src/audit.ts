// issue#21(b) 授权审计=纯读:manifest(config/grants.json / config/repos.json / cospi.json)与
// git 暂存区资源清单交叉核对——不建库、不写 catalog、不跑 syncCatalog(同步归 daemon boot)。
// 缺必要清单 / git 不可用 = 报错(fail-closed),绝不静默 clean;暂存删除的资源被授权引用即拦提交。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface AuditResult {
  problems: string[];
  /** 核对到的暂存资源数(清单派生 id)。 */
  resources: number;
  /** 核对到的授权条目数。 */
  grants: number;
}

export interface StagedInventory {
  /** 暂存清单派生的资源 id → 暂存路径。 */
  ids: Map<string, string>;
  problems: string[];
}

function stagedPaths(home: string): string[] {
  const out = execFileSync("git", ["ls-files", "--stage"], { cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return out.split("\n").filter(Boolean).map((line) => line.slice(line.indexOf("\t") + 1)).filter(Boolean);
}

function stagedContent(home: string, path: string): string {
  return execFileSync("git", ["show", `:${path}`], { cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** 暂存区资源清单(index 里的真源,不是工作树):skills/ 递归 md、workflows/ 各目录、config/mcp.json 的 server。 */
export function stagedInventory(home: string, paths: string[]): StagedInventory {
  const ids = new Map<string, string>();
  const problems: string[] = [];
  for (const path of paths) {
    const m = path.match(/^skills\/(.+)\.md$/i);
    if (m) ids.set(`skill:${m[1]}`, path);
    const w = path.match(/^workflows\/([^/]+)\//);
    if (w) ids.set(`workflow:${w[1]}`, path);
    if (path === "config/mcp.json") {
      try {
        const raw: unknown = JSON.parse(stagedContent(home, path));
        const servers = raw && typeof raw === "object" && "mcpServers" in raw ? (raw as { mcpServers?: unknown }).mcpServers : undefined;
        if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
          problems.push(`bad manifest: ${path}(mcpServers 应为对象)`);
        } else if (servers && typeof servers === "object") {
          for (const k of Object.keys(servers as Record<string, unknown>)) ids.set(`mcp:${k}`, path);
        }
      } catch {
        problems.push(`bad manifest: ${path}(暂存内容不可读/非法 JSON)`);
      }
    }
  }
  return { ids, problems };
}

/** 纯读审计:悬空授权 / 悬空个人声明 / 缺必要清单 / 暂存删资源 → problems 非空(调用方 exit 1)。 */
export function auditGrants(home: string): AuditResult {
  const problems: string[] = [];
  // 必要清单:仓库 manifest + 授权真源 + 托管仓库声明;缺=报错(CI 不许静默 clean)。
  const manifestPath = join(home, "cospi.json");
  const grantsPath = join(home, "config", "grants.json");
  const reposPath = join(home, "config", "repos.json");
  if (!existsSync(manifestPath)) problems.push(`缺必要清单: ${manifestPath}(create 生成的仓库 manifest)`);
  if (!existsSync(grantsPath)) problems.push(`缺必要清单: ${grantsPath}(授权真源,issue#21)`);
  if (!existsSync(reposPath)) problems.push(`缺必要清单: ${reposPath}(托管仓库声明,issue#21)`);

  let paths: string[] = [];
  try {
    paths = stagedPaths(home);
  } catch (e) {
    problems.push(`git 暂存清单不可读(fail-closed,不静默 clean):${String((e as Error)?.message ?? e).slice(0, 120)}`);
  }
  const inv = stagedInventory(home, paths);
  problems.push(...inv.problems);

  // ① 悬空授权:resource_id 不在暂存清单(含暂存删除的资源);`*` 通配恒不悬空。
  let grantsCount = 0;
  if (existsSync(grantsPath)) {
    try {
      const raw: unknown = JSON.parse(readFileSync(grantsPath, "utf8"));
      const file = raw as { version?: unknown; grants?: unknown[] };
      if (file.version !== 1 || !Array.isArray(file.grants)) throw new Error("形制应为 {version:1, grants:[…]}");
      for (const g of file.grants) {
        const e = g as Record<string, unknown>;
        if (typeof e?.subject !== "string" || typeof e?.resource_id !== "string" || (e.level !== "read" && e.level !== "use")) {
          problems.push(`bad grant entry: ${JSON.stringify(g).slice(0, 120)}`);
          continue;
        }
        grantsCount++;
        if (e.resource_id !== "*" && !inv.ids.has(e.resource_id)) {
          problems.push(`dangling grant: ${e.subject} → ${e.resource_id} (${e.level})`);
        }
      }
    } catch (err) {
      problems.push(`bad manifest: ${grantsPath}(${String((err as Error)?.message ?? err).slice(0, 120)})`);
    }
  }

  // ② 个人声明(workspaces/<person>/resources.json,暂存内容为准):指向的资源必须在清单。
  for (const path of paths) {
    const d = path.match(/^workspaces\/([^/]+)\/resources\.json$/);
    if (!d || d[1] === "_shared") continue;
    let entries: unknown;
    try {
      entries = JSON.parse(stagedContent(home, path));
    } catch {
      problems.push(`bad declaration: ${path}(暂存内容不可读/非法 JSON)`);
      continue;
    }
    if (!Array.isArray(entries)) {
      problems.push(`bad declaration: ${path}(应为数组)`);
      continue;
    }
    for (const ent of entries) {
      const id = ent !== null && typeof ent === "object" ? (ent as Record<string, unknown>).resource_id : undefined;
      if (typeof id !== "string" || id === "") {
        problems.push(`bad declaration: ${path}(缺 resource_id)`);
        continue;
      }
      if (id !== "*" && !inv.ids.has(id)) problems.push(`dangling declaration: ${path} → ${id}`);
    }
  }

  // ③ 托管仓库声明:条目必须有 url(名字合法由 repofs 侧把关)。
  if (existsSync(reposPath)) {
    try {
      const raw: unknown = JSON.parse(readFileSync(reposPath, "utf8"));
      const file = raw as { version?: unknown; repos?: unknown };
      if (file.version !== 1 || !file.repos || typeof file.repos !== "object") throw new Error("形制应为 {version:1, repos:{…}}");
      for (const [name, r] of Object.entries(file.repos as Record<string, unknown>)) {
        const url = r && typeof r === "object" ? (r as Record<string, unknown>).url : undefined;
        if (typeof url !== "string" || !url) problems.push(`bad repo declaration: ${name}(缺 url)`);
      }
    } catch (err) {
      problems.push(`bad manifest: ${reposPath}(${String((err as Error)?.message ?? err).slice(0, 120)})`);
    }
  }

  return { problems, resources: inv.ids.size, grants: grantsCount };
}
