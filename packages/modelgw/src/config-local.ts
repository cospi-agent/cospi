// issue#74 本地文件加载面:gw.json 的落盘/读取(纯内存解析在 config.ts;本文件是唯一碰盘处)。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULTS, parseGwConfig, type GwConfig } from "./config.ts";

export function ensureGwConfig(path: string): GwConfig {
  if (existsSync(path)) {
    return parseGwConfig(readFileSync(path, "utf8"));
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(DEFAULTS, null, 2));
  return structuredClone(DEFAULTS);
}
