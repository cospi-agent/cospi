// ---------- 标准目录 manifest(cospi create) ----------
// create 策略模块(issue#14):core 不点名用户目录——MANIFEST/白名单/create 形制归 cli。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const MANIFEST_NAME = "cospi.json";

/** 顶层白名单写死:create 只生成这些,别的不进树。 */
export const TOP_LEVEL_WHITELIST = ["hooks", "skills", "workflows", "config", "workspaces", "plugins"] as const;

export interface CreateManifest {
  version: 1;
  createdAt: string;
  topLevel: string[];
  runtime: string;
}

export function buildManifest(runtimeRel: string): CreateManifest {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    topLevel: [...TOP_LEVEL_WHITELIST],
    runtime: runtimeRel,
  };
}

export function readManifest(home: string): CreateManifest | null {
  const p = join(home, MANIFEST_NAME);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as CreateManifest;
}

/**
 * P0-1 运行根对齐:state 根解析 = COSPI_HOME(绝对覆写)→ cwd 最近祖先里的 cospi.json(create 标记的仓库根)
 * → 兼容回退 <cwd>/.cospi。cospi create 建在哪,cospi start/doctor 就跑在哪——同一棵树,绝不错位。
 */
export function resolveStateDir(cwd: string = process.cwd(), env: { COSPI_HOME?: string } = process.env): string {
  if (env.COSPI_HOME) return resolve(env.COSPI_HOME);
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, MANIFEST_NAME))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(cwd, ".cospi");
}
