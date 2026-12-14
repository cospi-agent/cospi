import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { validatePermissions, type Permission } from "./perms.ts";

const execAsync = promisify(exec);

/**
 * hooks 系统(对齐 OpenClaw internal hooks,迁移兼容;issue#11 权限边界与派发语义):
 * - 文件夹承载:`hooks/<name>/HOOK.md`(元数据)+ handler 模块(handler.ts|handler.js|index.ts|index.js 同序查找);
 * - 发现:启动扫描 + 目录实时监听(增删改热重载,不重启 daemon);
 * - 权限:HOOK.md frontmatter `permissions`(与 ext v2 同一张封闭名表,校验器共用);未声明不提供能力,
 *   未知能力装载失败;声明 schedule 必须持有 cron;handler 签名 (event, ctx),ctx 只含已声明能力 + AbortSignal;
 * - 派发:同一事件并发派发、每 hook 独立超时、超时真 abort(ctx 写口在 aborted 后全部封锁);异常吞录继续;
 * - 事件双名:cospi 域事件(原生 `cospi:<type>`)+ OpenClaw 兼容名(只留真等价映射,见 COMPAT)。
 */

export interface HookEvent {
  /** OpenClaw 兼容三段名的 family("command"|"session"|"agent"|"gateway"|"message")或 "cospi"|"cron" */
  type: string;
  /** 动作名("new"|"startup"|域事件名…) */
  action: string;
  /** 会话/主体键:票 id、渠道会话或域事件 subject */
  sessionKey: string;
  context: Record<string, unknown>;
  timestamp: Date;
  messages: string[];
}

/** handler 上下文:只含已声明能力;写口在超时(abort)后一律拒绝——超时后不再执行任何写。 */
export interface HookCtx {
  signal: AbortSignal;
  /** permission: submit */
  submit?: (input: { text: string; user?: string; channel?: string; origin?: string; public?: boolean }) => { ticketId: string };
  /** permission: effect */
  effect?: (kind: string, payload: unknown, once?: string) => { effectId: number; deduped: boolean };
  /** permission: events */
  onEvent?: (fn: (e: { ts: string; type: string; subject: string; data: unknown }) => void) => void;
  /** permission: trigger */
  trigger?: (input: { source: string; kind: string; text: string; key?: string }) => { triggerId: string; deduped: boolean };
  /** permission: knowledge */
  knowledge?: (query: string, opts?: { repo?: string; limit?: number }) => unknown[];
  /** permission: exec */
  exec?: (cmd: string) => Promise<string>;
  /** permission: http */
  http?: (url: string, init?: RequestInit) => Promise<Response>;
  // channel / cron 为触发侧授权(cron 门控 schedule 声明),不提供执行口。
}

export type HookHandler = (event: HookEvent, ctx: HookCtx) => void | Promise<void>;

export interface HookEntry {
  name: string;
  events: string[];
  /** 定时触发(cron 由 workflow/hooks 承载):`@every 30s` 或 5 段 cron 子集(分 时 日 月 周;支持 *、星斜 n、a-b、列表)。 */
  schedule?: string;
  /** 权限声明(封闭名表);未声明 = 无任何能力。 */
  permissions: Permission[];
  handler: HookHandler;
  path: string;
}

/** handler 可触达的引擎面(结构化最小接口;测试可桩)。 */
export interface HookEngine {
  submit(input: { text: string; user?: string; channel?: string; origin?: string; public?: boolean }): { ticketId: string };
  addEffect(kind: string, payload: unknown, onceKey?: string): { effectId: number; deduped: boolean };
  onEvent(fn: (e: { ts: string; type: string; subject: string; data: unknown }) => void): void;
  addTrigger(input: { source: string; kind: string; text: string; key?: string }): { triggerId: string; deduped: boolean };
  wiki: { search(query: string, opts?: { repo?: string; limit?: number }): unknown[] };
}

export interface HooksConfig {
  enabled?: boolean;
  entries?: Record<string, { enabled?: boolean; env?: Record<string, string> }>;
  load?: { extraDirs?: string[] };
  /** 每 handler 派发上限(ms),超时真 abort(ctx 写口封锁),默认 15000 */
  timeoutMs?: number;
}

const HANDLER_FILES = ["handler.ts", "handler.js", "index.ts", "index.js"];

function parseHookMd(text: string): { name?: string; description?: string; events: string[]; schedule?: string; permissions: string[] } {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  // events 双源:metadata.openclaw.events(JSON 内联) 或顶层 events: a,b(简化行)。
  let events: string[] = [];
  const meta = fm.match(/"events"\s*:\s*\[([\s\S]*?)\]/)?.[1];
  if (meta) events = [...meta.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (!events.length) {
    const line = fm.match(/^events:\s*(.+)$/m)?.[1] ?? "";
    events = line.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  }
  const schedule = fm.match(/^schedule:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const permLine = fm.match(/^permissions:\s*(.+)$/m)?.[1] ?? "";
  const permissions = permLine.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  return { name, description, events, schedule, permissions };
}

export class HooksRunner {
  private entries: HookEntry[] = [];
  private readonly dirs: string[];
  private readonly config: HooksConfig;
  private readonly log: (msg: string) => void;
  private readonly engine: HookEngine | undefined;
  private watchers: ReturnType<typeof watch>[] = [];
  private rescanTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(opts: { dirs: string[]; config?: HooksConfig; log?: (msg: string) => void; engine?: HookEngine }) {
    this.dirs = opts.dirs;
    this.config = opts.config ?? {};
    this.log = opts.log ?? ((m) => console.error(m));
    this.engine = opts.engine;
  }

  /** 启动扫描:每个目录的直接子级=一个 hook 目录(HOOK.md+handler);权限越界即装载失败。 */
  load(): number {
    if (this.config.enabled === false) return 0;
    const found = new Map<string, HookEntry>();
    for (const dir of this.dirs) {
      if (!existsSync(dir)) continue;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const hookDir = join(dir, e.name);
        const mdPath = join(hookDir, "HOOK.md");
        if (!existsSync(mdPath)) continue;
        const meta = parseHookMd(readFileSync(mdPath, "utf8"));
        const name = meta.name ?? e.name;
        const entryCfg = this.config.entries?.[name];
        if (entryCfg?.enabled === false) continue;
        const handlerFile = HANDLER_FILES.map((f) => join(hookDir, f)).find((p) => existsSync(p));
        if (!handlerFile) {
          this.log(`hooks: ${name} 无 handler(${HANDLER_FILES.join("/")}),跳过`);
          continue;
        }
        if (!meta.events.length) {
          this.log(`hooks: ${name} 未声明 events,跳过`);
          continue;
        }
        // 权限校验(issue#11):未知能力装载失败;schedule 必须持有 cron。
        let permissions: Permission[];
        try {
          permissions = validatePermissions(meta.permissions);
        } catch (err) {
          this.log(`hooks: ${name} 装载失败:${String((err as Error)?.message ?? err)}`);
          continue;
        }
        if (meta.schedule && !permissions.includes("cron")) {
          this.log(`hooks: ${name} 装载失败:声明 schedule 需要 cron 权限`);
          continue;
        }
        // 同步 import 不可用:loader 保持异步缓存语义——load() 只登记路径,handler 惰性解析(见 resolve)。
        found.set(name, { name, events: meta.events, handler: undefined as unknown as HookHandler, path: handlerFile, schedule: meta.schedule, permissions });
      }
    }
    this.entries = [...found.values()];
    return this.entries.length;
  }

  /** 惰性解析 handler(带 mtime 缓存,文件改动即重载)。 */
  private async resolve(entry: HookEntry): Promise<HookHandler | null> {
    try {
      const url = `${pathToFileURL(entry.path).href}?mtime=${statSync(entry.path).mtimeMs}`;
      const mod = (await import(url)) as { default?: HookHandler };
      return typeof mod.default === "function" ? mod.default : null;
    } catch (e) {
      this.log(`hooks: ${entry.name} 加载失败:${String((e as Error)?.message ?? e)}`);
      return null;
    }
  }

  /** 实时扫描:目录增删改 → 防抖重载(500ms)。 */
  watch(): void {
    if (this.config.enabled === false) return;
    for (const dir of this.dirs) {
      try {
        this.watchers.push(
          watch(dir, { recursive: true }, () => {
            clearTimeout(this.rescanTimer);
            this.rescanTimer = setTimeout(() => {
              const n = this.load();
              this.log(`hooks: 目录变更,重扫 → ${n} 个 hook`);
            }, 500);
          }),
        );
      } catch {
        /* 目录不存在或平台不支持递归监听:退化为启动扫描 */
      }
    }
  }

  /** 匹配:精确 "type:action" 或 family "type"。 */
  private match(ev: HookEvent): HookEntry[] {
    const exact = `${ev.type}:${ev.action}`;
    return this.entries.filter((h) => h.events.includes(exact) || h.events.includes(ev.type));
  }

  /** ctx 构造:只放行已声明能力;写口先查 abort——超时后不再执行任何写。 */
  private makeCtx(entry: HookEntry, signal: AbortSignal): HookCtx {
    const granted = new Set(entry.permissions);
    const gate = (perm: Permission): void => {
      if (signal.aborted) throw new Error(`hook ${entry.name} 已超时,${perm} 封锁`);
      if (!granted.has(perm)) throw new Error(`permission "${perm}" not declared`);
    };
    const engine = this.engine;
    const ctx: HookCtx = { signal };
    if (granted.has("submit")) {
      ctx.submit = (input) => {
        gate("submit");
        if (!engine) throw new Error("hook engine 不可用");
        return engine.submit(input);
      };
    }
    if (granted.has("effect")) {
      ctx.effect = (kind, payload, once) => {
        gate("effect");
        if (!engine) throw new Error("hook engine 不可用");
        return engine.addEffect(kind, payload, once);
      };
    }
    if (granted.has("events")) {
      ctx.onEvent = (fn) => {
        gate("events");
        if (!engine) throw new Error("hook engine 不可用");
        engine.onEvent(fn);
      };
    }
    if (granted.has("trigger")) {
      ctx.trigger = (input) => {
        gate("trigger");
        if (!engine) throw new Error("hook engine 不可用");
        return engine.addTrigger(input);
      };
    }
    if (granted.has("knowledge")) {
      ctx.knowledge = (query, opts) => {
        gate("knowledge");
        if (!engine) throw new Error("hook engine 不可用");
        return engine.wiki.search(query, opts);
      };
    }
    if (granted.has("exec")) {
      ctx.exec = async (cmd) => {
        gate("exec");
        const r = await execAsync(cmd, { signal });
        return r.stdout;
      };
    }
    if (granted.has("http")) {
      ctx.http = async (url, init) => {
        gate("http");
        return await fetch(url, { ...init, signal });
      };
    }
    return ctx;
  }

  /**
   * 派发一个事件:命中 hook 并发派发、每 hook 独立超时;超时真 abort(ctx 写口封锁),
   * 慢 hook 不拖其他 hook;异常吞录继续,不阻断核心流。
   */
  async dispatch(ev: HookEvent): Promise<number> {
    if (this.config.enabled === false) return 0;
    const hit = this.match(ev);
    const budget = this.config.timeoutMs ?? 15_000;
    await Promise.all(
      hit.map(async (entry) => {
        const handler = await this.resolve(entry);
        if (!handler) return;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error(`hook ${entry.name} 超时 ${budget}ms`)), budget);
        try {
          await Promise.race([
            Promise.resolve(handler(ev, this.makeCtx(entry, ac.signal))),
            new Promise((r) => ac.signal.addEventListener("abort", () => r(undefined), { once: true })),
          ]);
        } catch (e) {
          this.log(`hooks: ${entry.name} 处理 ${ev.type}:${ev.action} 异常:${String((e as Error)?.message ?? e)}`);
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return hit.length;
  }

  /** cospi 域事件桥:原生名恒发;已知域另发 OpenClaw 兼容名(只留真等价,映射表见 COMPAT)。 */
  async handleDomainEvent(e: { ts: string; type: string; subject: string; data: unknown }): Promise<void> {
    const data = (e.data ?? {}) as Record<string, unknown>;
    const sessionKey = e.subject;
    const base = { sessionKey, context: { ...data, subject: e.subject, ts: e.ts }, timestamp: new Date(), messages: [] as string[] };
    await this.dispatch({ type: "cospi", action: e.type, ...base });
    for (const alias of COMPAT[e.type] ?? []) {
      await this.dispatch({ type: alias.type, action: alias.action, ...base });
    }
  }

  list(): { name: string; events: string[]; path: string; permissions: Permission[] }[] {
    return this.entries.map(({ name, events, path, permissions }) => ({ name, events, path, permissions }));
  }

  /** 悬空订阅体检:订阅了但从不触发的事件(拼写错 / 已退役名),`cospi hooks doctor` 呈现。 */
  doctor(): { name: string; event: string }[] {
    const dangling: { name: string; event: string }[] = [];
    for (const h of this.entries) {
      for (const ev of h.events) {
        if (!eventKnown(ev)) dangling.push({ name: h.name, event: ev });
      }
    }
    return dangling;
  }

  /** 定时调度(cron 由 workflow/hooks 承载):@every 走毫秒间隔,cron 子集按分钟匹配;tick 内 fire-once 去重。 */
  private schedTimer: ReturnType<typeof setInterval> | undefined;
  private lastFired = new Map<string, number | string>();
  startScheduler(): void {
    if (this.config.enabled === false) return;
    this.schedTimer = setInterval(() => {
      const now = new Date();
      const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
      for (const e of this.entries) {
        if (!e.schedule) continue;
        const ev: HookEvent = { type: "cron", action: e.name, sessionKey: `cron:${e.name}`, context: { schedule: e.schedule }, timestamp: now, messages: [] };
        const everyMs = parseEvery(e.schedule);
        if (everyMs) {
          const last = Number(this.lastFired.get(e.name) ?? 0);
          if (now.getTime() - last >= everyMs) {
            this.lastFired.set(e.name, now.getTime());
            void this.dispatch(ev);
          }
        } else if (cronMatches(e.schedule, now)) {
          if (this.lastFired.get(e.name) === minuteKey) continue;
          this.lastFired.set(e.name, minuteKey);
          void this.dispatch(ev);
        }
      }
    }, 5_000);
    this.schedTimer.unref?.();
  }

  stop(): void {
    clearTimeout(this.rescanTimer);
    clearInterval(this.schedTimer);
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }
}

/** cospi 域事件 → OpenClaw 兼容事件名:只留真等价(近似项删除,如 exec.reported ⇸ session:patch)。 */
const COMPAT: Record<string, { type: string; action: string }[]> = {
  "ticket.created": [{ type: "command", action: "new" }],
  "report.delivered": [{ type: "message", action: "sent" }],
};

// 医生词表:family 名 + engine 域事件面(对齐 engine emit;退役/拼错的订阅会被 doctor 点名)。
const HOOK_FAMILIES = new Set(["cospi", "cron", "command", "session", "agent", "gateway", "message"]);
const DOMAIN_EVENT_TYPES = [
  "approval.created", "assignment.recovered", "budget.soft", "exec.abandoned", "exec.claimed", "exec.late_report",
  "exec.lease_reclaimed", "exec.reported", "exec.resumed", "exec.unavailable", "human.answered", "human.requested",
  "human.timeout", "identity.auto", "identity.claim", "identity.claim_issued", "identity.revoke", "report.delivered",
  "selfdev.candidate", "stage.changed", "ticket.created", "triage.demoted", "triage.report_unstructured",
  "trigger.enqueued", "trigger.received", "trigger.triaged",
];

function eventKnown(ev: string): boolean {
  if (HOOK_FAMILIES.has(ev)) return true; // family 订阅恒有效
  const i = ev.indexOf(":");
  if (i < 0) return false; // 裸域名从不命中:精确名是 cospi:<type>
  const fam = ev.slice(0, i);
  const act = ev.slice(i + 1);
  if (fam === "cospi") return DOMAIN_EVENT_TYPES.includes(act);
  return HOOK_FAMILIES.has(fam); // 兼容族精确名由渠道/桥在运行期派发
}

/** `@every 30s|5m|1h` → 毫秒;非该形返回 undefined。 */
function parseEvery(s: string): number | undefined {
  const m = s.match(/^@every\s+(\d+)\s*(s|m|h)$/i);
  if (!m) return undefined;
  return Number(m[1]) * (m[2].toLowerCase() === "s" ? 1000 : m[2].toLowerCase() === "m" ? 60_000 : 3_600_000);
}

/** 5 段 cron 子集(分 时 日 月 周):*、星斜 n(每 n 单位)、a、a-b、a-b/n、逗号列表;周 0=周日。 */
function cronMatches(expr: string, d: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const hit = (spec: string, val: number, lo0: number, hi0: number): boolean =>
    spec.split(",").some((raw) => {
      const seg = raw.replace(/^\*\/(\d+)$/, `0-${hi0}/$1`);
      const [range, stepS] = seg.split("/");
      const step = stepS ? Number(stepS) : 1;
      const [a, b] = range.split("-").map(Number);
      const lo = Number.isFinite(a) ? a : lo0;
      const hi = range.includes("-") && Number.isFinite(b) ? b : Number.isFinite(a) ? a : hi0;
      return val >= lo && val <= hi && (val - lo) % step === 0;
    });
  return (
    hit(parts[0], d.getMinutes(), 0, 59) &&
    hit(parts[1], d.getHours(), 0, 23) &&
    hit(parts[2], d.getDate(), 1, 31) &&
    hit(parts[3], d.getMonth() + 1, 1, 12) &&
    hit(parts[4], d.getDay(), 0, 6)
  );
}
