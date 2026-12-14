import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const readJson = (p) => {
    try {
        return JSON.parse(readFileSync(p, "utf8"));
    }
    catch {
        return undefined;
    }
};
const writeJsonAtomic = (p, obj) => {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2));
    renameSync(tmp, p);
};
function applyOne(api, cfg) {
    const bundlePath = join(cfg.drop_dir, "bundle.json");
    const bundle = readJson(bundlePath);
    if (!bundle?.version)
        return "no-bundle";
    const appliedPath = join(api.stateDir, "magpie", "applied.json");
    const applied = readJson(appliedPath);
    if (applied?.version === bundle.version)
        return "noop";
    const tier = cfg.tier ?? "personal";
    const providersPath = cfg.providers_path ?? join(api.stateDir, "magpie", "providers.json");
    const skillsDir = cfg.skills_dir ?? join(api.stateDir, "skills");
    const mcpPath = cfg.mcp_path ?? join(api.stateDir, "magpie", "mcp.json");
    const skillHashes = {};
    if (bundle.providers) {
        const pick = bundle.providers[tier];
        if (pick === undefined) {
            api.log(`providers: tier "${tier}" 不在 bundle,保留旧档`);
        }
        else {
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
        if (prev === skillHashes[s.name] && existsSync(dest))
            continue; // magpie 侧没更新:不动(保住自进化改写)
        mkdirSync(dirname(dest), { recursive: true });
        const tmp = `${dest}.tmp`;
        copyFileSync(src, tmp); // 复制:断开 magpie 可能下的硬链
        renameSync(tmp, dest);
    }
    if (bundle.mcp?.mcpServers) {
        const existing = readJson(mcpPath) ?? {};
        const servers = (existing.mcpServers ?? {});
        writeJsonAtomic(mcpPath, { ...existing, mcpServers: { ...servers, ...bundle.mcp.mcpServers } });
    }
    writeJsonAtomic(appliedPath, { version: bundle.version, ts: new Date().toISOString(), skillHashes });
    return `applied ${bundle.version}`;
}
let last = "init";
export default function setup(api, cfg) {
    if (!cfg?.drop_dir)
        throw new Error("magpie-plugin: drop_dir required");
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
export function provides() {
    return { status: () => last };
}
