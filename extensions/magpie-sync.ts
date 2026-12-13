import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtApi } from "../packages/ext/src/index.ts";

/**
 * magpie 资源分发(§43 / 设计单 04):magpie 管"有哪些资源",mastrapi 管"谁能用"。
 *
 * 契约:magpie 把 bundle 目录放进 drop_dir(约定 bundle.json+引用文件),本插件按 cron
 * 检查 version 变更后施加三件事——
 *   providers: bundle.providers[tier] 整档写入 providers_path(个人/企业两档只差这份配置,
 *              代码零分支:personal=mastrapi→magpie→各家,enterprise=mastrapi→公司网关→各家);
 *   skills:    复制进 skills_dir/<name>/SKILL.md(复制断硬链——mastrapi 独占写入,
 *              自进化改写 write-new+rename 绝不回染 magpie 侧原件);
 *   mcp:       servers 逐个合并进 mcp_path(合并非覆盖:本地私有 server 保留,同名以 bundle 为准)。
 *
 * skills 更新纪律:仅当 bundle 源内容 hash 相对上次施加变了才覆盖(自进化改过的、magpie
 * 没更新的→保留自进化版本);version 未变=整体 no-op。
 */

interface Bundle {
  version: string;
  providers?: Record<string, unknown>;
  skills?: { name: string; file: string }[];
  mcp?: { mcpServers?: Record<string, unknown> };
}

interface Applied {
  version: string;
  ts: string;
  skillHashes: Record<string, string>;
}

const sha = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");
const readJson = <T>(p: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return undefined;
  }
};
const writeJsonAtomic = (p: string, obj: unknown): void => {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, p);
};

function applyOne(api: ExtApi, cfg: { drop_dir: string; tier?: string; providers_path?: string; skills_dir?: string; mcp_path?: string }): string {
  const bundlePath = join(cfg.drop_dir, "bundle.json");
  const bundle = readJson<Bundle>(bundlePath);
  if (!bundle?.version) return "no-bundle";
  const appliedPath = join(api.stateDir, "magpie", "applied.json");
  const applied = readJson<Applied>(appliedPath);
  if (applied?.version === bundle.version) return "noop";

  const tier = cfg.tier ?? "personal";
  const providersPath = cfg.providers_path ?? join(api.stateDir, "magpie", "providers.json");
  const skillsDir = cfg.skills_dir ?? join(api.stateDir, "skills");
  const mcpPath = cfg.mcp_path ?? join(api.stateDir, "magpie", "mcp.json");
  const skillHashes: Record<string, string> = {};

  if (bundle.providers) {
    const pick = bundle.providers[tier];
    if (pick === undefined) {
      api.log(`providers: tier "${tier}" 不在 bundle,保留旧档`);
    } else {
      writeJsonAtomic(providersPath, pick);
    }
  }

  for (const s of bundle.skills ?? []) {
    const src = join(cfg.drop_dir, s.file);
    if (!existsSync(src)) {
      api.log(`skill ${s.name}: 源文件缺失 ${s.file},跳过`);
      continue;
    }
    const srcBuf = readFileSync(src);
    skillHashes[s.name] = sha(srcBuf);
    const prev = applied?.skillHashes?.[s.name];
    const dest = join(skillsDir, s.name, "SKILL.md");
    if (prev === skillHashes[s.name] && existsSync(dest)) continue; // magpie 侧没更新:不动(保住自进化改写)
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp`;
    copyFileSync(src, tmp); // 复制:断开 magpie 可能下的硬链
    renameSync(tmp, dest);
  }

  if (bundle.mcp?.mcpServers) {
    const existing = readJson<Record<string, unknown>>(mcpPath) ?? {};
    const servers = (existing.mcpServers ?? {}) as Record<string, unknown>;
    writeJsonAtomic(mcpPath, { ...existing, mcpServers: { ...servers, ...bundle.mcp.mcpServers } });
  }

  writeJsonAtomic(appliedPath, { version: bundle.version, ts: new Date().toISOString(), skillHashes } satisfies Applied);
  return `applied ${bundle.version}`;
}

let last = "init";

export default function setup(api: ExtApi, cfg: { drop_dir: string; interval_s?: number; tier?: string; providers_path?: string; skills_dir?: string; mcp_path?: string }): void {
  if (!cfg?.drop_dir) throw new Error("magpie-sync: drop_dir required");
  last = applyOne(api, cfg); // 启动即追平(cron 首拍语义);失败不炸装载
  api.log(last);
  api.every(cfg.interval_s ?? 300, async () => {
    const r = applyOne(api, cfg);
    if (r !== "noop") {
      last = r;
      api.log(r);
    }
  });
}

export function provides(): { status: () => string } {
  return { status: () => last };
}
