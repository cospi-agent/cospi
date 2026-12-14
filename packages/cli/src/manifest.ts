// ---------- 标准目录 manifest(cospi create) ----------
// create 策略模块(issue#14):core 不点名用户目录——MANIFEST/白名单/create 形制归 cli。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
