var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSecrets } from "@cospi/core";
export { principalOf } from "@cospi/core"; // 插件从 @cospi/ext 拿得到已验证身份,不必直依赖 core
export { listPlugins, installPlugin, removePlugin, setEnabled, inspectPlugin } from "./manager.js";
/**
 * Extension protocol v2. The v1 surface (submit/cron/channel/onStop/log/stateDir) is
 * unchanged; v2 layers three declarations on top of it:
 * - `permissions`: capability whitelist, hard-gated. Every gated api.* member throws when
 *   undeclared; entries without the field keep the v1 trio (see DEFAULT_PERMISSIONS).
 * - `requires`: inter-extension dependencies. Entries load in topological order and each
 *   plugin may export `provides()` whose value is injected into dependents via api.deps.
 *   Missing dep or cycle fails only the affected entries — everyone else still loads.
 * - `exec`: worker-type capability slot. A plugin registers a remote-compute provider
 *   (e.g. the Cloudflare Code Mode runner) and the kernel exposes it to the Router as
 *   the remote_exec tool. The kernel keeps a registry and nothing else — the capability
 *   itself is pure plugin code (DESIGN §23 ruling: CF is a plugin, not a kernel tier).
 * - `http`: webhook-style surface. A plugin mounts GET/POST handlers under
 *   `/v1/ext/<plugin>/<path>` on the daemon port — the inbound lane HTTP-callback
 *   channels need (webapp control page, Telegram webhook, …).
 */
/** v1 compat: undeclared entries keep the legacy trio; anything newer (exec…) must be declared. */
const DEFAULT_PERMISSIONS = ["submit", "cron", "channel", "trigger"];
/**
 * Kernel-side provider registry. The Router consumes it structurally
 * (tools.ExecToolBus), so no package dependency points back here.
 */
export class ExecRegistry {
    providers = new Map();
    register(provider) {
        if (this.providers.has(provider.name))
            throw new Error(`exec provider "${provider.name}" already registered`);
        this.providers.set(provider.name, provider);
    }
    /** named provider; without a name the first registered one acts as default. */
    get(name) {
        return name ? this.providers.get(name) : this.providers.values().next().value;
    }
    list() {
        return [...this.providers.keys()].map((n) => ({ name: n }));
    }
}
/**
 * Exact-match route table mounted into the daemon admin chain before the panel router
 * falls through. Paths are namespaced per plugin by api.http (`/v1/ext/<name>/<path>`).
 */
export class ExtHttpRegistry {
    routes = new Map();
    register(method, path, handler) {
        const key = `${method} ${path}`;
        if (this.routes.has(key))
            throw new Error(`ext http route "${key}" already registered`);
        this.routes.set(key, handler);
    }
    async handle(req, res, url) {
        const h = this.routes.get(`${req.method} ${url.pathname}`);
        return h ? h(req, res, url) : false;
    }
}
/**
 * 效果命名空间(§49):插件产出/消费的 kind 一律前缀 `<插件名>:`——跨插件与内核互不可见,
 * onEffect 无法劫持他人效果。保留字=内核调度面(launch_worker/deliver_report)直接抛错;
 * 全局字=create_approval(公司集成消费钩子,core 产出、任意插件可接)不加前缀。
 */
const RESERVED_EFFECTS = { launch_worker: true, deliver_report: true };
const GLOBAL_EFFECTS = { create_approval: true };
function effectKind(plugin, kind) {
    if (RESERVED_EFFECTS[kind])
        throw new Error(`effect kind "${kind}" 是内核保留字(调度面),插件不可注册或投递`);
    return GLOBAL_EFFECTS[kind] ? kind : `${plugin}:${kind}`;
}
/** setTimeout caps at ~24.8d; re-arm chained for longer intervals. */
const MAX_MS = 2 ** 31 - 1;
function isoPlus(seconds) {
    return new Date(Date.now() + seconds * 1000).toISOString();
}
export class ExtensionHost {
    timers = new Map();
    db;
    engine;
    stateDir;
    entries;
    channels;
    execs;
    http;
    services = new Map();
    stopHooks = [];
    seq = 0;
    constructor(opts) {
        this.stateDir = opts.stateDir;
        this.engine = opts.engine;
        this.entries = opts.entries;
        this.channels = opts.channels;
        this.execs = opts.execs;
        this.http = opts.http;
        this.db = opts.engine.db;
        this.db.exec(`CREATE TABLE IF NOT EXISTS ext_cron(name TEXT PRIMARY KEY, next_ts TEXT NOT NULL)`);
    }
    /** Reads <stateDir>/extensions.json; undefined when absent or nothing enabled. */
    static fromConfig(opts) {
        const file = join(opts.stateDir, "extensions.json");
        if (!existsSync(file))
            return undefined;
        let entries;
        try {
            entries = JSON.parse(readFileSync(file, "utf8"));
        }
        catch (e) {
            console.error(`extensions: bad ${file}:`, e);
            return undefined;
        }
        const live = entries.filter((x) => x.enabled && x.module);
        if (live.length === 0)
            return undefined;
        return new ExtensionHost({ ...opts, entries: live });
    }
    /**
     * Topological load. ensure() walks each entry's `requires` first; any failure (missing
     * dep, cycle, import/permission throw) fails only that subtree — dependents then fail
     * as "missing dependency" and the remaining entries still load.
     */
    async start() {
        const byName = new Map();
        for (const entry of this.entries)
            byName.set(entry.name ?? entry.module, entry);
        const status = new Map();
        const ensure = async (name) => {
            const st = status.get(name);
            if (st === "ok" || st === "fail")
                return;
            if (st === "loading")
                throw new Error(`dependency cycle at "${name}"`);
            const entry = byName.get(name);
            if (!entry)
                throw new Error(`unknown extension "${name}"`);
            status.set(name, "loading");
            try {
                for (const dep of entry.requires ?? []) {
                    if (!byName.has(dep))
                        throw new Error(`missing dependency "${dep}"`);
                    await ensure(dep);
                }
                await this.loadOne(name, entry);
                status.set(name, "ok");
            }
            catch (e) {
                status.set(name, "fail");
                throw e;
            }
        };
        for (const entry of this.entries) {
            const name = entry.name ?? entry.module;
            try {
                await ensure(name);
            }
            catch (e) {
                console.error(`ext ${name}: load failed:`, e);
            }
        }
    }
    async loadOne(name, entry) {
        const bare = !entry.module.startsWith(".") && !entry.module.startsWith("/") && !entry.module.endsWith(".ts");
        let mod;
        if (entry.module.startsWith("@cospi/")) {
            const bundled = resolve(this.stateDir, "..", "extensions", `${entry.module.slice("@cospi/".length).replace(/\.ts$/, "")}.ts`);
            mod = existsSync(bundled) ? (await import(__rewriteRelativeImportExtension(pathToFileURL(bundled).href))) : (await import(__rewriteRelativeImportExtension(entry.module)));
        }
        else {
            mod = bare
                ? (await import(__rewriteRelativeImportExtension(entry.module)))
                : (await import(__rewriteRelativeImportExtension(pathToFileURL(resolve(this.stateDir, "..", entry.module)).href)));
        }
        if (typeof mod.default !== "function")
            throw new Error(`${entry.module} has no default setup export`);
        await mod.default(this.makeApi(name, entry), resolveSecrets(entry.config ?? {}));
        if (typeof mod.provides === "function")
            this.services.set(name, await mod.provides());
        console.log(`ext ${name}: loaded`);
    }
    stop() {
        for (const t of this.timers.values())
            clearTimeout(t);
        this.timers.clear();
        // Reverse order: later plugins may depend on earlier ones (e.g. channel bus consumers).
        for (const fn of this.stopHooks.reverse()) {
            try {
                void Promise.resolve(fn()).catch((e) => console.error("ext onStop hook failed:", e));
            }
            catch (e) {
                console.error("ext onStop hook failed:", e);
            }
        }
        this.stopHooks.length = 0;
    }
    makeApi(name, entry) {
        const host = this;
        const granted = new Set(entry.permissions ?? DEFAULT_PERMISSIONS);
        const deny = (perm) => {
            throw new Error(`permission "${perm}" not declared`);
        };
        return {
            submit(input) {
                if (!granted.has("submit"))
                    deny("submit");
                const r = host.engine.submit({
                    text: input.text,
                    user: input.user ?? "cron",
                    channel: input.channel ?? `cron:${name}`,
                    alias: input.alias,
                    origin: input.origin,
                    public: input.public,
                });
                return { ticketId: r.ticketId };
            },
            findTicket(origin) {
                if (!granted.has("submit"))
                    deny("submit");
                const t = host.engine.ticketByOrigin(origin);
                return t ? { id: t.id, stage: t.stage } : null;
            },
            getTicket(ticketId) {
                if (!granted.has("submit"))
                    deny("submit");
                const t = host.engine.getTicket(ticketId);
                return t ? { id: t.id, stage: t.stage, origin: t.origin } : null;
            },
            closeTicket(ticketId, note) {
                if (!granted.has("submit"))
                    deny("submit");
                return host.engine.closeTicket(ticketId, note);
            },
            effect(input) {
                if (!granted.has("effect"))
                    deny("effect");
                return host.engine.addEffect(effectKind(name, input.kind), input.payload, input.once);
            },
            onEffect(kind, handler) {
                if (!granted.has("effect"))
                    deny("effect");
                host.engine.on(effectKind(name, kind), handler);
            },
            onEvent(fn) {
                if (!granted.has("events"))
                    deny("events");
                host.engine.onEvent(fn);
            },
            get knowledge() {
                if (!granted.has("knowledge"))
                    deny("knowledge");
                const wiki = host.engine.wiki;
                return {
                    upsert(input) {
                        const persons = [...(input.acl?.persons ?? [])];
                        let dropped = 0;
                        for (const e of input.acl?.external ?? []) {
                            const p = host.engine.resolvePerson(e.provider, e.external_id);
                            if (p)
                                persons.push(p);
                            else
                                dropped++;
                        }
                        // acl 未声明=public(源自证);声明了就照实落——空列表=仅 admin,坏映射不得变 public。
                        const acl = input.acl === undefined ? undefined : input.acl.public ? "public" : persons;
                        const ok = wiki.upsertPage({ repo: input.repo, path: input.path, title: input.title, body: input.body, source: input.source, mtime: input.mtime, acl });
                        return { ok, dropped };
                    },
                    remove: (repo, path) => wiki.removePage(repo, path),
                    cursor: (source) => wiki.syncCursor(source),
                    setCursor: (source, cursor) => wiki.setSyncCursor(source, cursor),
                    resolvePerson: (provider, external_id) => host.engine.resolvePerson(provider, external_id),
                };
            },
            trigger(input) {
                if (!granted.has("trigger"))
                    deny("trigger");
                return host.engine.addTrigger({
                    source: input.source ?? `plugin:${name}`,
                    kind: input.kind,
                    text: input.text,
                    key: input.key,
                    sameSince: input.sameSince,
                });
            },
            every(seconds, job) {
                if (!granted.has("cron"))
                    deny("cron");
                const jobName = `${name}#${host.seq++}`;
                const arm = () => {
                    const next = host.nextOf(jobName, seconds);
                    const delay = Math.max(0, new Date(next).getTime() - Date.now());
                    const t = setTimeout(() => void run(), Math.min(delay, MAX_MS));
                    host.timers.set(jobName, t);
                };
                const run = async () => {
                    try {
                        await job();
                    }
                    catch (e) {
                        console.error(`ext ${jobName}: job failed:`, e);
                    }
                    host.db.prepare("UPDATE ext_cron SET next_ts=? WHERE name=?").run(isoPlus(seconds), jobName);
                    arm();
                };
                const stored = host.db.prepare("SELECT next_ts FROM ext_cron WHERE name=?").get(jobName);
                if (!stored) {
                    host.db.prepare("INSERT INTO ext_cron(name,next_ts) VALUES(?,?)").run(jobName, isoPlus(seconds));
                    void run(); // overdue by construction: first ever occurrence fires at boot
                }
                else {
                    arm(); // persisted next_ts governs; restart never re-fires within one period
                }
            },
            channel(def) {
                if (!granted.has("channel"))
                    deny("channel");
                const bus = host.channels;
                if (!bus)
                    throw new Error(`ext ${name}: channel bus unavailable (daemon bug)`);
                bus.register(def);
                return (e) => bus.ingest(def.name, e.target, e.user, e.text, def.resolveSender ? def.resolveSender(e) ?? undefined : undefined);
            },
            exec(provider) {
                if (!granted.has("exec"))
                    deny("exec");
                if (!host.execs)
                    throw new Error(`ext ${name}: exec registry unavailable (daemon bug)`);
                host.execs.register(provider);
                console.log(`ext ${name}: exec provider "${provider.name}" registered`);
            },
            http(def) {
                if (!granted.has("http"))
                    deny("http");
                if (!host.http)
                    throw new Error(`ext ${name}: http registry unavailable (daemon bug)`);
                const path = `/v1/ext/${name}/${def.path.replace(/^\/+/, "")}`;
                host.http.register(def.method, path, def.handler);
                console.log(`ext ${name}: http ${def.method} ${path} mounted`);
            },
            get deps() {
                // requires entries are guaranteed loaded (ok status) before setup runs, so services are settled.
                return Object.fromEntries((entry.requires ?? []).map((r) => [r, host.services.get(r)]));
            },
            onStop(fn) {
                host.stopHooks.push(fn);
            },
            log(msg) {
                console.log(`[ext:${name}] ${msg}`);
            },
            stateDir: host.stateDir,
        };
    }
    nextOf(jobName, seconds) {
        const row = this.db.prepare("SELECT next_ts FROM ext_cron WHERE name=?").get(jobName);
        if (!row)
            return isoPlus(seconds);
        return row.next_ts;
    }
}
