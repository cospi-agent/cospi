var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const HANDLER_FILES = ["handler.ts", "handler.js", "index.ts", "index.js"];
function parseHookMd(text) {
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
    const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
    const description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
    // events 双源:metadata.openclaw.events(JSON 内联) 或顶层 events: a,b(简化行)。
    let events = [];
    const meta = fm.match(/"events"\s*:\s*\[([\s\S]*?)\]/)?.[1];
    if (meta)
        events = [...meta.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    if (!events.length) {
        const line = fm.match(/^events:\s*(.+)$/m)?.[1] ?? "";
        events = line.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    }
    const schedule = fm.match(/^schedule:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
    return { name, description, events, schedule };
}
export class HooksRunner {
    entries = [];
    dirs;
    config;
    log;
    watchers = [];
    rescanTimer;
    constructor(opts) {
        this.dirs = opts.dirs;
        this.config = opts.config ?? {};
        this.log = opts.log ?? ((m) => console.error(m));
    }
    /** 启动扫描:每个目录的直接子级=一个 hook 目录(HOOK.md+handler)。 */
    load() {
        if (this.config.enabled === false)
            return 0;
        const found = new Map();
        for (const dir of this.dirs) {
            if (!existsSync(dir))
                continue;
            for (const e of readdirSync(dir, { withFileTypes: true })) {
                if (!e.isDirectory())
                    continue;
                const hookDir = join(dir, e.name);
                const mdPath = join(hookDir, "HOOK.md");
                if (!existsSync(mdPath))
                    continue;
                const meta = parseHookMd(readFileSync(mdPath, "utf8"));
                const name = meta.name ?? e.name;
                const entryCfg = this.config.entries?.[name];
                if (entryCfg?.enabled === false)
                    continue;
                const handlerFile = HANDLER_FILES.map((f) => join(hookDir, f)).find((p) => existsSync(p));
                if (!handlerFile) {
                    this.log(`hooks: ${name} 无 handler(${HANDLER_FILES.join("/")}),跳过`);
                    continue;
                }
                if (!meta.events.length) {
                    this.log(`hooks: ${name} 未声明 events,跳过`);
                    continue;
                }
                // 同步 import 不可用:loader 保持异步缓存语义——load() 只登记路径,handler 惰性解析(见 resolve)。
                found.set(name, { name, events: meta.events, handler: undefined, path: handlerFile, schedule: meta.schedule });
            }
        }
        this.entries = [...found.values()];
        return this.entries.length;
    }
    /** 惰性解析 handler(带 mtime 缓存,文件改动即重载)。 */
    async resolve(entry) {
        try {
            const url = `${pathToFileURL(entry.path).href}?mtime=${statSync(entry.path).mtimeMs}`;
            const mod = (await import(__rewriteRelativeImportExtension(url)));
            return typeof mod.default === "function" ? mod.default : null;
        }
        catch (e) {
            this.log(`hooks: ${entry.name} 加载失败:${String(e?.message ?? e)}`);
            return null;
        }
    }
    /** 实时扫描:目录增删改 → 防抖重载(500ms)。 */
    watch() {
        if (this.config.enabled === false)
            return;
        for (const dir of this.dirs) {
            try {
                this.watchers.push(watch(dir, { recursive: true }, () => {
                    clearTimeout(this.rescanTimer);
                    this.rescanTimer = setTimeout(() => {
                        const n = this.load();
                        this.log(`hooks: 目录变更,重扫 → ${n} 个 hook`);
                    }, 500);
                }));
            }
            catch {
                /* 目录不存在或平台不支持递归监听:退化为启动扫描 */
            }
        }
    }
    /** 匹配:精确 "type:action" 或 family "type"。 */
    match(ev) {
        const exact = `${ev.type}:${ev.action}`;
        return this.entries.filter((h) => h.events.includes(exact) || h.events.includes(ev.type));
    }
    /** 派发一个事件:命中 hook 顺序 await、异常吞录继续;超时放弃等待但不取消副作用(OpenClaw 语义)。 */
    async dispatch(ev) {
        if (this.config.enabled === false)
            return 0;
        const hit = this.match(ev);
        const budget = this.config.timeoutMs ?? 15_000;
        for (const entry of hit) {
            const handler = await this.resolve(entry);
            if (!handler)
                continue;
            try {
                await Promise.race([
                    Promise.resolve(handler(ev)),
                    new Promise((r) => setTimeout(r, budget)),
                ]);
            }
            catch (e) {
                this.log(`hooks: ${entry.name} 处理 ${ev.type}:${ev.action} 异常:${String(e?.message ?? e)}`);
            }
        }
        return hit.length;
    }
    /** cospi 域事件桥:原生名恒发;已知域另发 OpenClaw 兼容名(映射表见 docs/hooks.md)。 */
    async handleDomainEvent(e) {
        const data = (e.data ?? {});
        const sessionKey = e.subject;
        const base = { sessionKey, context: { ...data, subject: e.subject, ts: e.ts }, timestamp: new Date(), messages: [] };
        await this.dispatch({ type: "cospi", action: e.type, ...base });
        for (const alias of COMPAT[e.type] ?? []) {
            await this.dispatch({ type: alias.type, action: alias.action, ...base });
        }
    }
    list() {
        return this.entries.map(({ name, events, path }) => ({ name, events, path }));
    }
    /** 定时调度(cron 由 workflow/hooks 承载):@every 走毫秒间隔,cron 子集按分钟匹配;tick 内 fire-once 去重。 */
    schedTimer;
    lastFired = new Map();
    startScheduler() {
        if (this.config.enabled === false)
            return;
        this.schedTimer = setInterval(() => {
            const now = new Date();
            const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
            for (const e of this.entries) {
                if (!e.schedule)
                    continue;
                const ev = { type: "cron", action: e.name, sessionKey: `cron:${e.name}`, context: { schedule: e.schedule }, timestamp: now, messages: [] };
                const everyMs = parseEvery(e.schedule);
                if (everyMs) {
                    const last = Number(this.lastFired.get(e.name) ?? 0);
                    if (now.getTime() - last >= everyMs) {
                        this.lastFired.set(e.name, now.getTime());
                        void this.dispatch(ev);
                    }
                }
                else if (cronMatches(e.schedule, now)) {
                    if (this.lastFired.get(e.name) === minuteKey)
                        continue;
                    this.lastFired.set(e.name, minuteKey);
                    void this.dispatch(ev);
                }
            }
        }, 5_000);
        this.schedTimer.unref?.();
    }
    stop() {
        clearTimeout(this.rescanTimer);
        clearInterval(this.schedTimer);
        for (const w of this.watchers)
            w.close();
        this.watchers = [];
    }
}
/** cospi 域事件 → OpenClaw 兼容事件名(语义对齐才映射,其余只走原生名)。 */
const COMPAT = {
    "ticket.created": [{ type: "command", action: "new" }],
    "report.delivered": [{ type: "message", action: "sent" }],
    "exec.reported": [{ type: "session", action: "patch" }],
};
/** `@every 30s|5m|1h` → 毫秒;非该形返回 undefined。 */
function parseEvery(s) {
    const m = s.match(/^@every\s+(\d+)\s*(s|m|h)$/i);
    if (!m)
        return undefined;
    return Number(m[1]) * (m[2].toLowerCase() === "s" ? 1000 : m[2].toLowerCase() === "m" ? 60_000 : 3_600_000);
}
/** 5 段 cron 子集(分 时 日 月 周):*、星斜 n(每 n 单位)、a、a-b、a-b/n、逗号列表;周 0=周日。 */
function cronMatches(expr, d) {
    const parts = expr.trim().split(/\s+/);
    if (parts.length !== 5)
        return false;
    const hit = (spec, val, lo0, hi0) => spec.split(",").some((raw) => {
        const seg = raw.replace(/^\*\/(\d+)$/, `0-${hi0}/$1`);
        const [range, stepS] = seg.split("/");
        const step = stepS ? Number(stepS) : 1;
        const [a, b] = range.split("-").map(Number);
        const lo = Number.isFinite(a) ? a : lo0;
        const hi = range.includes("-") && Number.isFinite(b) ? b : Number.isFinite(a) ? a : hi0;
        return val >= lo && val <= hi && (val - lo) % step === 0;
    });
    return (hit(parts[0], d.getMinutes(), 0, 59) &&
        hit(parts[1], d.getHours(), 0, 23) &&
        hit(parts[2], d.getDate(), 1, 31) &&
        hit(parts[3], d.getMonth() + 1, 1, 12) &&
        hit(parts[4], d.getDay(), 0, 6));
}
