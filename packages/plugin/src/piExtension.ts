import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * pi 执行期扩展的导入清单(issue#43)。
 *
 * 与插件宿主(PluginHost,跑在 daemon 进程内)是两种东西:这里装的是 **pi 子进程**
 * 要装载的扩展,由 pi 自己的加载器编译执行,不经过 PluginHost,也拿不到 api.*。
 * 清单只管"哪些扩展进这一票",授权判定仍归 ResourceResolver——本模块不新增权限模型。
 *
 * 清单形状(`<stateDir>/pi-extensions.json`,数组;缺失/坏文件 = 一个都不装):
 *   [{ "name": "secret-scrub", "file": "pi-extensions/secret-scrub.ts",
 *      "enabled": true, "aliases": ["worker"] }]
 * - `file` 相对 state 目录解析(与 skills/ 同一落点:都在 state 树内,随 state 目录一起备份迁移);
 *   绝对路径原样用。
 * - `aliases` 缺省 = 所有 worker alias 都装;给了就只在这些 alias 上装。
 */
export interface PiExtensionEntry {
  name: string;
  file: string;
  enabled?: boolean;
  aliases?: string[];
}

/** 交给内核的落位引用:名字 = 落位文件名,file = 解析后的绝对路径。 */
export interface PiExtensionRef {
  name: string;
  file: string;
}

function readPiExtensions(stateDir: string): PiExtensionEntry[] {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, "pi-extensions.json"), "utf8")) as unknown;
    return Array.isArray(raw) ? (raw as PiExtensionEntry[]) : [];
  } catch {
    return []; // 没配 = 一个都不装(默认关),和 skills/MCP 面同一口径
  }
}

/** 名单 + 存在性:给 `cospi doctor` 与面板用,坏条目要看得见,不能静默少装。 */
export function listPiExtensions(stateDir: string): (PiExtensionEntry & { present: boolean; path: string })[] {
  return readPiExtensions(stateDir).map((e) => {
    const path = isAbsolute(e.file) ? e.file : join(stateDir, e.file);
    return { ...e, path, present: existsSync(path) };
  });
}

/**
 * 这一票要装哪些扩展。源文件读不出来的条目**跳过而不是报错**——
 * 清单是人的声明,不是事实;把"文件不在"变成整票失败,等于让人手滑一个笔误就废掉一票。
 * (真正的 fail-closed 在内核:落位后还要验一次"确实装载了",没装载才算这一票作废。)
 */
export function piExtensionsFor(stateDir: string, alias: string): PiExtensionRef[] {
  const out: PiExtensionRef[] = [];
  for (const e of listPiExtensions(stateDir)) {
    if (e.enabled === false) continue;
    if (e.aliases && !e.aliases.includes(alias)) continue;
    if (!e.name || e.name.includes("..") || e.name.startsWith("/") || !e.present) continue;
    out.push({ name: e.name, file: e.path });
  }
  return out;
}
