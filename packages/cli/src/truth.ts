// issue#21(a) 托管仓库声明真源=config/repos.json(版本化,git 跟版本);runtime/repos.json 只是派生注册表。
// 启动对齐:真源 → 派生重建;写穿:注册表变更(repo add)→ 重写真源 + 精确路径 commit(绝不 add -A)。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveRuntime, writeAtomic } from "@cospi/core";

export interface RepoDecl {
  url: string;
  default_branch?: string;
  added_ts?: string;
}

interface ReposFile {
  version: 1;
  repos: Record<string, RepoDecl>;
}

/** 资产树精确路径 commit(issue#26(c) 同则:只 stage 本次变更路径,绝不 add -A)。 */
export function gitCommit(home: string, msg: string, paths: string[]): void {
  try {
    execFileSync("git", ["add", "--", ...paths], { cwd: home });
    execFileSync("git", ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", msg, "--", ...paths], { cwd: home });
  } catch {
    /* 无 git / 无变更:内容已落盘 */
  }
}

function readRepos(path: string): Record<string, RepoDecl> {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!raw || typeof raw !== "object" || !("repos" in raw)) throw new Error(`repos 真源文件坏: ${path}`);
  const file = raw as { version?: unknown; repos?: unknown };
  if (file.version !== 1 || !file.repos || typeof file.repos !== "object") throw new Error(`repos 真源文件坏: ${path}`);
  return file.repos as Record<string, RepoDecl>;
}

/** 启动对齐:config/repos.json → runtime 注册表(派生重建);无真源=从注册表自举导出(+commit 入版本)。 */
export function alignReposTruth(home: string): number {
  const rt = resolveRuntime(home);
  const cfgPath = join(home, "config", "repos.json");
  const regPath = join(rt.runtime, "repos.json");
  if (!existsSync(cfgPath)) {
    const decl: ReposFile = { version: 1, repos: existsSync(regPath) ? readRepos(regPath) : {} };
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeAtomic(cfgPath, JSON.stringify(decl, null, 2) + "\n");
    gitCommit(home, "repos: 托管仓库声明自举入版本(config/repos.json)", ["config/repos.json"]);
    return Object.keys(decl.repos).length;
  }
  const declared = readRepos(cfgPath);
  const existing = existsSync(regPath) ? readRepos(regPath) : {};
  const merged: Record<string, Required<RepoDecl>> = {};
  for (const [name, d] of Object.entries(declared)) {
    if (typeof d?.url !== "string" || !d.url) throw new Error(`repos 真源条目缺 url: ${name}`);
    const old = existing[name];
    merged[name] = {
      url: d.url,
      default_branch: d.default_branch ?? old?.default_branch ?? "HEAD",
      added_ts: old?.added_ts ?? d.added_ts ?? new Date().toISOString(),
    };
  }
  mkdirSync(rt.runtime, { recursive: true, mode: 0o700 });
  writeAtomic(regPath, JSON.stringify(merged, null, 2) + "\n");
  return Object.keys(merged).length;
}

/** 写穿:注册表变更(repo add)→ 重写 config/repos.json + 精确路径 commit。 */
export function writeReposConfig(home: string): void {
  const rt = resolveRuntime(home);
  const regPath = join(rt.runtime, "repos.json");
  const cfgPath = join(home, "config", "repos.json");
  const decl: ReposFile = { version: 1, repos: existsSync(regPath) ? readRepos(regPath) : {} };
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeAtomic(cfgPath, JSON.stringify(decl, null, 2) + "\n");
  gitCommit(home, "repos: 托管仓库声明更新(config/repos.json)", ["config/repos.json"]);
}
