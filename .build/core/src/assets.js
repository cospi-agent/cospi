import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
/** key 卫生:逻辑路径,拒绝穿越/绝对/反斜杠——S3 的 key 语义,不是文件系统口子。 */
function safeKey(key) {
    const k = normalize(key);
    if (!key || key.startsWith("/") || key.startsWith("\\") || k === "." || k.startsWith("..") || k.includes(`..${sep}`) || k.includes("\\") || k.includes("\0")) {
        throw new Error(`asset key 非法: ${key}`);
    }
    return k;
}
export const DEFAULT_SWEEP = { archiveAfterDays: 30, deleteAfterDays: 90 };
export class LocalAssetStore {
    objects;
    metaDir;
    archive;
    constructor(root) {
        this.objects = join(root, "objects");
        this.metaDir = join(root, "meta");
        this.archive = join(root, "archive");
        for (const d of [this.objects, this.metaDir, this.archive])
            mkdirSync(d, { recursive: true });
    }
    metaPath(key) {
        return join(this.metaDir, `${key}.json`);
    }
    dataPath(key, archived) {
        return join(archived ? this.archive : this.objects, key);
    }
    put(key, data, meta = {}) {
        const k = safeKey(key);
        const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
        const file = this.dataPath(k, false);
        // key 前缀互斥(低危#10):本地文件后端上对象 "a" 与 "a/b" 不能并存——探测后给明确错误,不裸抛 ENOTDIR(S3 后端无此约束)。
        let cur = this.objects;
        for (const part of k.split("/").slice(0, -1)) {
            cur = join(cur, part);
            if (existsSync(cur) && statSync(cur).isFile())
                throw new Error(`asset key 前缀冲突: ${k} 与已存对象不能并存(本地文件后端限制)`);
        }
        if (existsSync(file) && statSync(file).isDirectory())
            throw new Error(`asset key 前缀冲突: ${k} 是已存在的目录前缀`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, buf);
        const m = {
            key: k,
            size: buf.length,
            content_type: meta.contentType ?? "application/octet-stream",
            created_ts: new Date().toISOString(),
            expires_ts: meta.expiresTs ?? null,
            archived: false,
            ticket: meta.ticket ?? null,
        };
        const mp = this.metaPath(k);
        mkdirSync(dirname(mp), { recursive: true });
        writeFileSync(mp, JSON.stringify(m));
        return m;
    }
    head(key) {
        const k = safeKey(key);
        const mp = this.metaPath(k);
        if (!existsSync(mp))
            return null;
        return JSON.parse(readFileSync(mp, "utf8"));
    }
    get(key) {
        const m = this.head(key);
        if (!m)
            return null;
        const file = this.dataPath(m.key, m.archived);
        if (!existsSync(file))
            return null;
        return { meta: m, data: readFileSync(file) };
    }
    list(prefix = "") {
        const out = [];
        const walk = (dir) => {
            if (!existsSync(dir))
                return;
            for (const e of readdirSync(dir, { withFileTypes: true })) {
                const p = join(dir, e.name);
                if (e.isDirectory())
                    walk(p);
                else if (e.name.endsWith(".json")) {
                    const m = JSON.parse(readFileSync(p, "utf8"));
                    if (!prefix || m.key.startsWith(prefix))
                        out.push(m);
                }
            }
        };
        walk(this.metaDir);
        out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return out;
    }
    delete(key) {
        const k = safeKey(key);
        const mp = this.metaPath(k);
        if (!existsSync(mp))
            return false;
        rmSync(mp, { force: true });
        rmSync(this.dataPath(k, false), { force: true });
        rmSync(this.dataPath(k, true), { force: true });
        return true;
    }
    /** 定期归档/删除:expires_ts 过期即删;活跃超 archiveAfter 进冷存;冷存超 deleteAfter 删。 */
    sweep(policy = DEFAULT_SWEEP, now = Date.now()) {
        let archived = 0;
        let deleted = 0;
        for (const m of this.list()) {
            const ageDays = (now - Date.parse(m.created_ts)) / 86_400_000;
            if (m.expires_ts && Date.parse(m.expires_ts) <= now) {
                this.delete(m.key);
                deleted++;
                continue;
            }
            if (!m.archived && ageDays > policy.archiveAfterDays) {
                const from = this.dataPath(m.key, false);
                if (existsSync(from)) {
                    const to = this.dataPath(m.key, true);
                    mkdirSync(dirname(to), { recursive: true });
                    renameSync(from, to);
                }
                writeFileSync(this.metaPath(m.key), JSON.stringify({ ...m, archived: true }));
                archived++;
                continue;
            }
            if (m.archived && ageDays > policy.deleteAfterDays) {
                this.delete(m.key);
                deleted++;
            }
        }
        return { archived, deleted };
    }
}
/** 网页/文件归档为资产(资产系统入口之一):内容+类型+票归属一步落库。 */
export function archivePage(store, key, html, opts = {}) {
    return store.put(key, html, { contentType: "text/html; charset=utf-8", ticket: opts.ticket ?? null, expiresTs: opts.expiresTs ?? null });
}
/** 文件资产化(AI 临时产出捕获):读本地文件进店,meta 记来源票。 */
export function putFile(store, key, filePath, opts = {}) {
    const st = statSync(filePath);
    return store.put(key, readFileSync(filePath), {
        contentType: opts.contentType ?? "application/octet-stream",
        ticket: opts.ticket ?? null,
        expiresTs: opts.expiresTs ?? null,
    });
}
