// issue#74 本地文件加载面:gw.json 的落盘/读取(纯内存解析在 config.ts;本文件是唯一碰盘处)。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { applyMagpieConfig, DEFAULTS, parseGwConfig, parseMagpieConfig, type GwConfig, type MagpieConfig } from "./config.ts";

/** magpie agent 托管文件:显式参数 > COSPI_MAGPIE_CONFIG > stateDir/magpie.json > ~/.cospi/magpie.json(全局覆盖)。 */
export function magpieConfigPath(gwPath: string): string {
  if (process.env.COSPI_MAGPIE_CONFIG) return process.env.COSPI_MAGPIE_CONFIG;
  const local = join(dirname(gwPath), "magpie.json");
  if (existsSync(local)) return local;
  const global = join(homedir(), ".cospi", "magpie.json");
  return existsSync(global) ? global : local;
}

function readMagpieConfig(path: string): MagpieConfig | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`magpie.json 忽略(${path}): ${String((e as Error)?.message ?? e)}(回退 gw.json)`);
    return null;
  }
  // issue#138:magpie `cospi default` 断开后残留 `{}` 或仅剩 `baseUrl/apiKey`(无 model)→ 视为未托管,静默回退 gw.json,不误报坏文件。
  if (raw !== null && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (Object.keys(o).length === 0 || typeof o.model !== "string" || o.model.trim() === "") return null;
  }
  try {
    return parseMagpieConfig(JSON.stringify(raw));
  } catch (e) {
    console.error(`magpie.json 忽略(${path}): ${String((e as Error)?.message ?? e)}(回退 gw.json)`);
    return null;
  }
}

export function ensureGwConfig(path: string, magpiePath?: string): GwConfig {
  let config: GwConfig;
  if (existsSync(path)) {
    config = parseGwConfig(readFileSync(path, "utf8"));
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(DEFAULTS, null, 2));
    config = structuredClone(DEFAULTS);
  }
  return applyMagpieConfig(config, readMagpieConfig(magpiePath ?? magpieConfigPath(path)));
}
