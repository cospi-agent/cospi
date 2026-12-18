import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { validatePermissions, type Permission, type Domain } from "./perms.ts";
import { Scheduler, parseEvery, cronMatches, type EventBus, type SysEvent, type ScheduleStore } from "./events.ts";
import { actionRefOf, resolveActionRef, type ActionRefLedger } from "./action.ts";

const execAsync = promisify(exec);

/**
 * 事件订阅系统(issue#11 权限边界与派发语义):
 * - 文件夹承载:<订阅目录>/<name>/HOOK.md(元数据)+ handler 模块(handler.ts|handler.js|index.ts|index.js 同序查找);
 * - 发现:启动扫描 + 目录实时监听(增删改热重载,不重启 daemon);
 * - 权限:HOOK.md frontmatter `permissions`(与 ext v2 同一张封闭名表,校验器共用);未声明不提供能力,
 *   未知能力装载失败;声明 schedule 必须持有 cron;handler 签名 (event, ctx),ctx 只含已声明能力 + AbortSignal;
 * - 派发:同一事件并发派发、每订阅独立超时、超时真 abort(ctx 写口在 aborted 后全部封锁);异常吞录继续;
 * - 事件双名:cospi 域事件(原生 `cospi:<type>`)+ 兼容别名(只留真等价映射,见 COMPAT;别名仅参与匹配)。
 */

/** handler 签名:事件 + 只含已声明能力的上下文。 */
export type SubHandler = (event: SysEvent, ctx: SubCtx) => void | Promise<void>;

/** handler 上下文:只含已声明能力;写口在超时(abort)后一律拒绝——超时后不再执行任何写。 */
export interface SubCtx {
  signal: AbortSignal;
  /** permission: submit(issue#131:带 actionRef=「按钮被点」这类回执建票,引用反查在建票前,失败不建票) */
  submit?: (input: { text: string; user?: string; channel?: string; origin?: string; public?: boolean; actionRef?: string; cost?: number }) => { ticketId: string };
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

export interface Subscription {
  name: string;
  events: string[];
  /** 定时触发(声明即登记统一调度器):`@every 30s` 或 5 段 cron 子集(分 时 日 月 周;支持 *、星斜 n、a-b、列表)。 */
  schedule?: string;
  /** 权限声明(封闭名表);未声明 = 无任何能力。 */
  permissions: (Permission | Domain)[];
  handler: SubHandler;
  path: string;
}

/** handler 可触达的引擎面(结构化最小接口;测试可桩)。 */
export interface SubEngine {
  submit(input: { text: string; user?: string; channel?: string; origin?: string; public?: boolean; actionRef?: string; cost?: number }): { ticketId: string };
  /** issue#131 回执链(事件面):引用反查+消费的唯一一条闸(与入站面共用 action.ts 的 resolveActionRef)。 */
  consumeActionRef?(input: { ref: string; channel?: string; userId?: string; cost?: number }): { issue_id: string | null; kind: string | null } | null;
  addEffect(kind: string, payload: unknown, onceKey?: string): { effectId: number; deduped: boolean };
  onEvent(fn: (e: { ts: string; type: string; subject: string; data: unknown }) => void): void;
  addTrigger(input: { source: string; kind: string; text: string; key?: string }): { triggerId: string; deduped: boolean };
  wiki: { search(query: string, opts?: { repo?: string; limit?: number }): unknown[] };
}

export interface SubConfig {
  enabled?: boolean;
  entries?: Record<string, { enabled?: boolean; env?: Record<string, string> }>;
  load?: { extraDirs?: string[] };
  /** 每 handler 派发上限(ms),超时真 abort(ctx 写口封锁),默认 15000 */
  timeoutMs?: number;
}

const HANDLER_FILES = ["handler.ts", "handler.js", "index.ts", "index.js"];

function parseSubMd(text: string): { name?: string; description?: string; events: string[]; schedule?: string; permissions: string[] } {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  // events 双源:metadata JSON 内联 `"events"` 数组 或顶层 events: a,b(简化行)。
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

export class Subscriptions {
  private entries: Subscription[] = [];
  private readonly dirs: string[];
  private readonly config: SubConfig;
  private readonly log: (msg: string) => void;
  private readonly engine: SubEngine | undefined;
  private readonly bus: EventBus | undefined;
  private readonly sharedScheduler: Scheduler | undefined;
  private readonly store: ScheduleStore | undefined;
  private activeScheduler: Scheduler | undefined;
  private scheduled = new Set<string>();
  private busOff: (() => void) | undefined;
  private watchers: FSWatcher[] = [];
  private rescanTimer: NodeJS.Timeout | undefined;

  constructor(opts: { dirs: string[]; config?: SubConfig; log?: (msg: string) => void; engine?: SubEngine; bus?: EventBus; scheduler?: Scheduler; store?: ScheduleStore }) {
    this.dirs = opts.dirs;
    this.config = opts.config ?? {};
    this.log = opts.log ?? ((m) => console.error(m));
    this.engine = opts.engine;
    this.bus = opts.bus;
    this.sharedScheduler = opts.scheduler;
    this.store = opts.store; // 调度持久面(nextTs/persist/occurrence 流水):HOOK.md schedule 与 api.every 同契约
    this.attachBus();
  }

  /** 事件总线接线:总线事件走同一派发路(一条事件只投一次)。 */
  private attachBus(): void {
    if (!this.bus || this.busOff) return;
    this.busOff = this.bus.subscribe((e) => {
      // 派发恒吞错:dispatch 内部已逐订阅隔离,这里兜底防任何漏网 rejection 成 unhandledRejection。
      void this.dispatch(e).catch((err) => this.log(`sub: 派发异常:${String((err as Error)?.message ?? err)}`));
    });
  }

  /** 启动扫描:每个目录的直接子级=一个订阅目录(HOOK.md+handler);权限越界即装载失败。 */
  load(): number {
    if (this.config.enabled === false) return 0;
    const found = new Map<string, Subscription>();
    for (const dir of this.dirs) {
      if (!existsSync(dir)) continue;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const subDir = join(dir, e.name);
        const mdPath = join(subDir, "HOOK.md");
        if (!existsSync(mdPath)) continue;
        const meta = parseSubMd(readFileSync(mdPath, "utf8"));
        const name = meta.name ?? e.name;
        const entryCfg = this.config.entries?.[name];
        if (entryCfg?.enabled === false) continue;
        const handlerFile = HANDLER_FILES.map((f) => join(subDir, f)).find((p) => existsSync(p));
        if (!handlerFile) {
          this.log(`sub: ${name} 无 handler(${HANDLER_FILES.join("/")}),跳过`);
          continue;
        }
        if (!meta.events.length) {
          this.log(`sub: ${name} 未声明 events,跳过`);
          continue;
        }
        // 权限校验(issue#11):未知能力装载失败;schedule 必须持有 cron。
        let permissions: (Permission | Domain)[];
        try {
          permissions = validatePermissions(meta.permissions);
        } catch (err) {
          this.log(`sub: ${name} 装载失败:${String((err as Error)?.message ?? err)}`);
          continue;
        }
        if (meta.schedule && !permissions.includes("cron")) {
          this.log(`sub: ${name} 装载失败:声明 schedule 需要 cron 权限`);
          continue;
        }
        // 同步 import 不可用:loader 保持异步缓存语义——load() 只登记路径,handler 惰性解析(见 resolve)。
        found.set(name, { name, events: meta.events, handler: undefined as unknown as SubHandler, path: handlerFile, schedule: meta.schedule, permissions });
      }
    }
    this.entries = [...found.values()];
    // 热重载后调度声明同步(增删改都反映到统一调度器)。
    if (this.activeScheduler) this.registerSchedules(this.activeScheduler);
    return this.entries.length;
  }

  /**
   * 惰性解析 handler(带 mtime 缓存,文件改动即重载)。
   * 动态 import 无法避免:handler 路径装载期才从文件系统发现,mtime 查询串还要破除模块缓存——静态 import 表达不了。
   */
  private async resolve(entry: Subscription): Promise<SubHandler | null> {
    try {
      const url = `${pathToFileURL(entry.path).href}?mtime=${statSync(entry.path).mtimeMs}`;
      const mod = (await import(url)) as { default?: SubHandler };
      return typeof mod.default === "function" ? mod.default : null;
    } catch (e) {
      this.log(`sub: ${entry.name} 加载失败:${String((e as Error)?.message ?? e)}`);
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
              this.log(`sub: 目录变更,重扫 → ${n} 个订阅`);
            }, 500);
          }),
        );
      } catch {
        /* 目录不存在或平台不支持递归监听:退化为启动扫描 */
      }
    }
  }

  /** 匹配:精确 "type:action" 或 family "type";域事件另按 COMPAT 别名命中(别名只参与匹配,不另发事件)。 */
  private match(ev: SysEvent): Subscription[] {
    const names = new Set<string>([`${ev.type}:${ev.action}`, ev.type]);
    if (ev.type === "cospi") {
      for (const alias of COMPAT[ev.action] ?? []) {
        names.add(`${alias.type}:${alias.action}`);
        names.add(alias.type);
      }
    }
    return this.entries.filter((h) => h.events.some((e) => names.has(e)));
  }

  /** ctx 构造:只放行已声明能力;写口先查 abort——超时后不再执行任何写。 */
  private makeCtx(entry: Subscription, signal: AbortSignal): SubCtx {
    const granted = new Set(entry.permissions);
    const gate = (perm: Permission): void => {
      if (signal.aborted) throw new Error(`订阅 ${entry.name} 已超时,${perm} 封锁`);
      if (!granted.has(perm)) throw new Error(`permission "${perm}" not declared`);
    };
    const engine = this.engine;
    const ctx: SubCtx = { signal };
    if (granted.has("submit")) {
      ctx.submit = (input) => {
        gate("submit");
        if (!engine) throw new Error("engine 不可用");
        return engine.submit(input);
      };
    }
    if (granted.has("effect")) {
      ctx.effect = (kind, payload, once) => {
        gate("effect");
        if (!engine) throw new Error("engine 不可用");
        return engine.addEffect(kind, payload, once);
      };
    }
    if (granted.has("events")) {
      ctx.onEvent = (fn) => {
        gate("events");
        if (!engine) throw new Error("engine 不可用");
        engine.onEvent(fn);
      };
    }
    if (granted.has("trigger")) {
      ctx.trigger = (input) => {
        gate("trigger");
        if (!engine) throw new Error("engine 不可用");
        return engine.addTrigger(input);
      };
    }
    if (granted.has("knowledge")) {
      ctx.knowledge = (query, opts) => {
        gate("knowledge");
        if (!engine) throw new Error("engine 不可用");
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
   * 派发一个事件:命中订阅并发派发、每订阅独立超时;超时真 abort(ctx 写口封锁),
   * 慢订阅不拖其他订阅;异常吞录继续,不阻断核心流。
   */
  async dispatch(ev: SysEvent): Promise<number> {
    if (this.config.enabled === false) return 0;
    // issue#131 回执链(事件面入口):事件体带不透明引用=「按钮被点」这类回执——与入站面共用同一条反查+审计闸,
    // 不另写一份查重。反查失败(查无此引用/已耗尽/已过期/非 open)→ 不派发(不进模型、不建票;action.error 已落账)。
    // 通过=引用已消费一次;订阅方拿到的仍是同一份上下文(按 ref 可把回执记进随之产生的票面归属)。
    const ref = actionRefOf(ev.context);
    if (ref !== "") {
      const ledger: ActionRefLedger | undefined = this.engine?.consumeActionRef
        ? { consumeActionRef: (input) => this.engine!.consumeActionRef!(input) }
        : undefined;
      const outcome = resolveActionRef(ledger, ref, {
        channel: ev.sessionKey,
        userId: typeof ev.context.user === "string" ? ev.context.user : undefined,
        cost: typeof ev.context.cost === "number" ? ev.context.cost : undefined,
      });
      if (!outcome.ok) {
        this.log(`sub: 回执引用拒(不派发):${outcome.note}`);
        return 0;
      }
    }
    const hit = this.match(ev);
    const budget = this.config.timeoutMs ?? 15_000;
    await Promise.all(
      hit.map(async (entry) => {
        const handler = await this.resolve(entry);
        if (!handler) return;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error(`订阅 ${entry.name} 超时 ${budget}ms`)), budget);
        const aborted = Promise.withResolvers<void>();
        ac.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        try {
          await Promise.race([
            Promise.resolve(handler(ev, this.makeCtx(entry, ac.signal))),
            aborted.promise,
          ]);
        } catch (e) {
          this.log(`sub: ${entry.name} 处理 ${ev.type}:${ev.action} 异常:${String((e as Error)?.message ?? e)}`);
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return hit.length;
  }

  list(): { name: string; events: string[]; path: string; permissions: (Permission | Domain)[] }[] {
    return this.entries.map(({ name, events, path, permissions }) => ({ name, events, path, permissions }));
  }

  /** 悬空订阅体检:订阅了但从不触发的事件(拼写错 / 已退役名),由 doctor 子命令呈现。 */
  doctor(): { name: string; event: string }[] {
    const dangling: { name: string; event: string }[] = [];
    for (const h of this.entries) {
      for (const ev of h.events) {
        if (!eventKnown(ev)) dangling.push({ name: h.name, event: ev });
      }
    }
    return dangling;
  }

  /** 定时调度:声明登记到统一调度器(@every 走毫秒间隔,cron 子集按分钟匹配,tick 内 fire-once 去重)。 */
  startScheduler(): void {
    if (this.config.enabled === false) return;
    this.attachBus();
    this.activeScheduler ??= this.sharedScheduler ?? new Scheduler();
    this.registerSchedules(this.activeScheduler);
    this.activeScheduler.start();
  }

  /** 把 entries 的 schedule 声明落到调度器;热重载后重登记(同名覆盖,消失的移除)。 */
  private registerSchedules(sched: Scheduler): void {
    for (const name of this.scheduled) {
      if (!this.entries.some((e) => e.name === name && e.schedule)) sched.remove(name);
    }
    this.scheduled.clear();
    const store = this.store;
    for (const e of this.entries) {
      if (!e.schedule) continue;
      const everyMs = parseEvery(e.schedule);
      sched.add({
        name: e.name,
        everyMs,
        cron: everyMs ? undefined : e.schedule,
        // 崩溃安全与 api.every 同走持久面:nextTs 重启武装,persist 落定回写,occurrence 流水可恢复。
        nextTs: store?.nextTs(e.name),
        journal: store,
        persist: store ? (iso, occId) => store.persist(e.name, iso, occId) : undefined,
        run: () => {
          void this
            .dispatch({ type: "cron", action: e.name, source: "cron", sessionKey: `cron:${e.name}`, context: { schedule: e.schedule }, timestamp: new Date(), messages: [] })
            .catch((err) => this.log(`sub: ${e.name} 派发异常:${String((err as Error)?.message ?? err)}`));
        },
      });
      this.scheduled.add(e.name);
    }
  }

  stop(): void {
    clearTimeout(this.rescanTimer);
    for (const w of this.watchers) w.close();
    this.watchers = [];
    // 自建调度器才停表;共用调度器只摘掉自己登记的声明,不打断别人。
    if (this.activeScheduler) {
      if (this.sharedScheduler) {
        for (const name of this.scheduled) this.activeScheduler.remove(name);
      } else {
        this.activeScheduler.stop();
      }
    }
    this.scheduled.clear();
    this.activeScheduler = undefined;
    this.busOff?.();
    this.busOff = undefined;
  }
}

/** 域事件 → 兼容事件别名(仅作匹配翻译):只留真等价(近似项删除,如 exec.reported ⇸ session:patch)。 */
const COMPAT: Record<string, { type: string; action: string }[]> = {
  "ticket.created": [{ type: "command", action: "new" }],
  "report.delivered": [{ type: "message", action: "sent" }],
};

// 医生词表:family 名 + engine 域事件面(对齐 engine emit;退役/拼错的订阅会被 doctor 点名)。
const SUB_FAMILIES: Record<string, true> = {
  cospi: true, cron: true, command: true, session: true, agent: true, gateway: true, message: true,
};
const DOMAIN_EVENT_TYPES = [
  "action.confirm", "action.error", "action.expired",
  "approval.created", "assignment.recovered", "budget.soft", "exec.abandoned", "exec.claimed", "exec.late_report",
  "exec.lease_reclaimed", "exec.reported", "exec.resumed", "exec.unavailable", "human.answered", "human.requested",
  "human.timeout", "identity.auto", "identity.claim", "identity.claim_issued", "identity.revoke",
  "output.degraded",
  "report.deliver_attempt", "report.deliver_failed", "report.delivered",
  "route.selected", "selfdev.candidate", "stage.changed", "ticket.created", "triage.demoted", "triage.report_unstructured",
  "trigger.enqueued", "trigger.received", "trigger.triaged", "worker-report",
];

function eventKnown(ev: string): boolean {
  if (SUB_FAMILIES[ev] === true) return true; // family 订阅恒有效
  const i = ev.indexOf(":");
  if (i < 0) return false; // 裸域名从不命中:精确名是 cospi:<type>
  const fam = ev.slice(0, i);
  const act = ev.slice(i + 1);
  if (fam === "cospi") return DOMAIN_EVENT_TYPES.includes(act);
  return SUB_FAMILIES[fam] === true; // 兼容族精确名由渠道/桥在运行期派发
}


