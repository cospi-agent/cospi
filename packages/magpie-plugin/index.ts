import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * magpie 资源分发(§43 / 设计单 04):magpie 管"有哪些资源",cospi 管"谁能用"。
 *
 * 契约:magpie 把 bundle 目录放进 drop_dir(约定 bundle.json+引用文件),本插件按 cron
 * 检查 version 变更后施加三件事——
 *   providers: bundle.providers[tier] 整档写入 providers_path(个人/企业两档只差这份配置,
 *              代码零分支:personal=cospi→magpie→各家,enterprise=cospi→公司网关→各家);
 *   skills:    复制进 skills_dir/<name>/SKILL.md(复制断硬链——cospi 独占写入,
 *              自进化改写 write-new+rename 绝不回染 magpie 侧原件);
 *   mcp:       servers 逐个合并进 mcp_path(合并非覆盖:本地私有 server 保留,同名以 bundle 为准)。
 *
 * skills 更新纪律:仅当 bundle 源内容 hash 相对上次施加变了才覆盖(自进化改过的、magpie
 * 没更新的→保留自进化版本);version 未变=整体 no-op。
 */

interface Bundle {
  version: string;
  providers?: Record<string, unknown>;
  skills?: { name: string; file?: string; content?: string }[]; // issue#82:HTTP 主路径内联 content,drop_dir 降级用 file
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

/** drop_dir 降级(离线/跨机):目录备好 bundle.json+引用文件 → 施加。 */
function applyOne(api: PluginApi, cfg: { drop_dir?: string; endpoint?: string; tier?: string; providers_path?: string; skills_dir?: string; mcp_path?: string }): string {
  if (!cfg.drop_dir) return "no-drop-dir";
  return applyBundle(api, cfg, readJson<Bundle>(join(cfg.drop_dir, "bundle.json")));
}

function applyBundle(api: PluginApi, cfg: { drop_dir?: string; endpoint?: string; tier?: string; providers_path?: string; skills_dir?: string; mcp_path?: string }, bundle?: Bundle | null): string {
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
    // issue#82 双形:HTTP 主路径内联 content,drop_dir 降级读文件。
    let srcBuf: Buffer | null = null;
    if (s.content) srcBuf = Buffer.from(s.content, "utf8");
    else if (s.file && cfg.drop_dir) {
      const src = join(cfg.drop_dir, s.file);
      if (existsSync(src)) srcBuf = readFileSync(src);
    }
    if (!srcBuf) {
      api.log(`skill ${s.name}: 无 content 且缺 ${s.file ?? "-"},跳过`);
      continue;
    }
    skillHashes[s.name] = sha(srcBuf);
    const prev = applied?.skillHashes?.[s.name];
    const dest = join(skillsDir, s.name, "SKILL.md");
    if (prev === skillHashes[s.name] && existsSync(dest)) continue; // magpie 侧没更新:不动(保住自进化改写)
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp`;
    writeFileSync(tmp, srcBuf); // 双形:内联 content / 文件字节同口径落盘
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

export default function setup(api: PluginApi, cfg: { drop_dir?: string; endpoint?: string; interval_s?: number; tier?: string; providers_path?: string; skills_dir?: string; mcp_path?: string }): void {
  // issue#82:缺配置=跳过+告警(对齐 #75 装载语义:跳过≠失败),不再 setup throw。
  if (!cfg?.drop_dir && !cfg?.endpoint) {
    api.log("magpie: skipped(缺 drop_dir 与 endpoint:配置 drop_dir 收件箱,或安装 magpie 侧导出插件直推 /bundle)");
    last = "skipped: no drop_dir/endpoint";
    return;
  }
  // issue#82 主路径:与 magpie 侧导出插件对账(HTTP 接收面,直推 bundle;内联 content 形)。
  api.http({ method: "POST", path: "/bundle", handler: async (req: Request) => {
    // Web 形(#75 一等形):Request → Response,与 magpie 侧直推对接;行数不多(发信面只记进度/状态,凭据不入日志)。
    let r: string;
    try {
      r = applyBundle(api, cfg, JSON.parse(await req.text()) as Bundle);
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: String(e).slice(0, 120) }), { status: 400 });
    }
    return new Response(JSON.stringify({ ok: true, result: r }), { status: 200 });
  } });
  last = applyOne(api, cfg); // 启动即追平(cron 首拍语义);失败不炸装载
  api.log(last);
  api.every(cfg.interval_s ?? 300, async () => {
    // issue#82 对账式拉取(主路径):endpoint 在场拉 magpie 侧导出面;drop_dir 轮询=降级(离线/跨机)。
    if (cfg.endpoint) {
      try {
        const res = await fetch(cfg.endpoint, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) {
          const r0 = applyBundle(api, cfg, (await res.json()) as Bundle);
          if (r0 !== "noop" && r0 !== "no-bundle") { last = r0; api.log(r0); }
        }
      } catch (e) {
        api.log(`magpie 对账拉取失败(不炸):${String((e as Error).message ?? e).slice(0, 80)}`);
      }
    }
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
