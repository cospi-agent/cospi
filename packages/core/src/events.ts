/** 事件面(issue#14 概念链:Event → Trigger → Ticket → Executor → Report):全系统一条事件总线、一个调度器,声明再多也只有一只定时器。 */

/** 事件来源封闭词表:人手 / webhook / 定时 / 域内 / watchdog / 渠道。 */
export type EventSource = "manual" | "webhook" | "cron" | "domain" | "watchdog" | "channel";

const EVENT_SOURCES: readonly string[] = ["manual", "webhook", "cron", "domain", "watchdog", "channel"];

/** 来源校验(fail-closed):不在封闭词表内即拒。 */
export function isEventSource(v: unknown): v is EventSource {
  return typeof v === "string" && (EVENT_SOURCES as readonly string[]).includes(v);
}

/** 系统事件:总线上的唯一件形。type=族("cospi"|"cron"|"command"…),action=动作/域事件名。 */
export interface SysEvent {
  type: string;
  action: string;
  source: EventSource;
  /** 会话/主体键:票 id、渠道会话或域事件 subject */
  sessionKey: string;
  context: Record<string, unknown>;
  timestamp: Date;
  messages: string[];
}

/** 订阅者签名:同步 void 或异步 Promise(总线接住其拒绝)。 */
export type Subscriber = (e: SysEvent) => void | Promise<void>;

/** 订阅者失败统计:被隔离异常的留痕(计数 + 最近错误)。 */
export interface BusStats {
  failures: number;
  lastError?: string;
}

/**
 * issue#123 域事件 `route.selected`(与 budget.soft 同构:落 domain_events + 过总线):
 * data 走 route 维度——场景路由怎么分配的(场景/候选链/命中跳/触发人)可回放。
 * 记账红线不变:推断出的 alias 仍经 ModelGW 出口调用并落 ledger。
 */
export const ROUTE_SELECTED_EVENT = "route.selected" as const;

export interface RouteSelectedData {
  /** 解析出的场景名(个人场景=user 名 / purpose 场景 / default_alias)。 */
  scene: string;
  /** 候选链(class_cap 过滤后;显式 alias 绕组直选时=[显式 alias])。 */
  chain: string[];
  /** 命中跳(0-based;降级链多跳归 #125)。 */
  hop: number;
  /** 触发人(只记录,不参与拦截)。 */
  user: string | null;
}

/** 事件总线:订阅回执退订函数;单订阅者异常隔离(同步抛错/异步 reject 一律吞录计数,绝不外溢到发布方)。 */
export class EventBus {
  private readonly subs = new Set<Subscriber>();
  private failures = 0;
  private lastError: string | undefined;

  subscribe(fn: Subscriber): () => void {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  }

  /**
   * 发布一条事件:逐订阅者独立投递(单订阅者故障不牵连他人),返回 Promise 等全部订阅者落定。
   * 订阅者返回的 Promise 拒绝与同步抛错同样被接住(计数+记日志,绝不成为 unhandledRejection);恒 resolve 不 reject。
   */
  emit(e: SysEvent): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const fn of this.subs) {
      try {
        const r = fn(e);
        if (r && typeof (r as Promise<void>).then === "function") {
          pending.push((r as Promise<void>).catch((err) => this.noteFailure(err)));
        }
      } catch (err) {
        this.noteFailure(err);
      }
    }
    return pending.length ? Promise.all(pending).then(() => undefined) : Promise.resolve();
  }

  /** 失败统计:被隔离的订阅者异常(同步/异步)计数与最近错误。 */
  stats(): BusStats {
    return { failures: this.failures, lastError: this.lastError };
  }

  private noteFailure(err: unknown): void {
    const msg = String((err as Error)?.message ?? err);
    this.failures += 1;
    this.lastError = msg;
    console.error(`event bus: 订阅者异常(已隔离):${msg}`);
  }
}

/** occurrence 生命周期:点火前 "fired",run 落定 "done"(成功)/"failed"(失败)。 */
export type OccurrenceState = "fired" | "done" | "failed";

/** occurrence 流水钩子:kill 在点火与落定之间 → 流水恒只见 "fired"(fired-but-not-done,可恢复)。 */
export interface OccurrenceJournal {
  onOccurrence(id: string, state: OccurrenceState): void;
}

/** 重叠策略:skip=上一次未落定则丢弃本次槽位(缺省,不重入);queue=排队,落定后串行补跑。 */
export type OverlapPolicy = "skip" | "queue";

/**
 * 调度持久面(HOOK.md schedule 与插件 api.every 共用同一契约):nextTs 回写 + occurrence 流水。
 * CLI 接线把它落到统一事件队列(trigger_queue,审计同路);测试可落内存/journal 文件。
 */
export interface ScheduleStore extends OccurrenceJournal {
  /** 重启武装:持久的下次触发时刻(ISO);无记录=undefined(按声明武装)。 */
  nextTs(name: string): string | undefined;
  /** run 落定后回写:下次触发时刻(按声明节奏算)+ occurrence 溯源。 */
  persist(name: string, nextIso: string, occurrenceId: string): void;
}

export interface Schedule {
  /** 稳定 schedule_id(同名重登记=覆盖,身份不变):occurrence id 的前缀。 */
  name: string;
  /** `@every` 档的间隔毫秒(parseEvery 出参)。 */
  everyMs?: number;
  /** 5 段 cron 子集(分 时 日 月 周);与 everyMs 二选一。 */
  cron?: string;
  /** 下次触发时刻(ISO);配合 persist 实现崩溃安全:在未来则武装等待,不提前触发。 */
  nextTs?: string;
  /** 重叠策略(缺省 skip):run 未落定再到期时丢弃槽位(skip)或排队补跑(queue)。 */
  overlap?: OverlapPolicy;
  /** occurrence 流水(崩溃安全:点火即 "fired",落定才 "done"/"failed")。 */
  journal?: OccurrenceJournal;
  /** 崩溃安全:run 落定后(成功/失败都)回写下次触发时刻与 occurrence id。 */
  persist?: (nextIso: string, occurrenceId: string) => void;
  run: () => void | Promise<void>;
}

interface SchedState {
  s: Schedule;
  /** @every 档的 cadence 网格下一槽(ms);cron 档兼作 nextTs 武装门。 */
  nextFire: number;
  /** cron 档 fire-once 的分钟去重键。 */
  minute: string;
  /** run 在飞(上一次未落定)。 */
  running: boolean;
  /** overlap:"queue" 的待跑槽(skip 档恒空)。 */
  pending: { slot: number; nextIso: string }[];
}

/** cadence 网格:槽点 + n×interval 中 now 之后的第一格(节奏按声明时刻推进,不按完成时刻)。 */
function gridAfter(slot: number, everyMs: number, now: number): number {
  return slot + (Math.floor((now - slot) / everyMs) + 1) * everyMs;
}

/** 统一调度器:无论多少条声明,只持有这一个 setInterval(5s tick)。 */
export class Scheduler {
  private readonly schedules = new Map<string, SchedState>();
  private timer: NodeJS.Timeout | undefined;

  /**
   * 按 name 登记(同名重登记 = 覆盖 run/persist 等声明;节奏未变则保留武装槽与在飞状态,热重载不打断计时)。
   * name 即稳定 schedule_id;occurrence id = `<name>#<槽点 ISO>`(同一槽点可对账,不重复计次)。
   */
  add(s: Schedule): void {
    const prev = this.schedules.get(s.name);
    const armed = s.nextTs ? Date.parse(s.nextTs) : NaN;
    const sameCadence = prev !== undefined && prev.s.everyMs === s.everyMs && prev.s.cron === s.cron;
    this.schedules.set(s.name, {
      s,
      // 同节奏重登记沿用原武装槽;否则有 nextTs 即按它武装(未来=等待,过去=补触发),无则从登记起按 everyMs 武装。
      nextFire: sameCadence ? prev.nextFire : Number.isFinite(armed) ? armed : Date.now() + (s.everyMs ?? 0),
      minute: sameCadence ? prev.minute : "",
      running: sameCadence ? prev.running : false,
      pending: sameCadence ? prev.pending : [],
    });
  }

  remove(name: string): void {
    this.schedules.delete(name);
  }

  /**
   * 内部 tick:@every 走 cadence 网格(fire-once 去重),cron 按分钟匹配去重;nextTs 未到不触发。
   * 重叠策略:skip(缺省)=run 在飞时丢弃到点槽位(不产生 occurrence,不重入);queue=排队,落定后串行补跑。
   * misfire 策略(补一次):积压槽不逐格追赶——一次触发后网格直接跃到 now 之后的第一格;
   * cron 档错过的分钟不补(boot 分钟自身命中才触发)。
   */
  tick(): void {
    const now = Date.now();
    const d = new Date(now);
    const minuteKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
    for (const st of this.schedules.values()) {
      const { s } = st;
      if (now < st.nextFire) continue;
      if (s.everyMs) {
        const slot = st.nextFire;
        st.nextFire = gridAfter(slot, s.everyMs, now);
        this.due(st, slot, new Date(st.nextFire).toISOString());
      } else if (s.cron) {
        if (st.minute === minuteKey) continue;
        if (!cronMatches(s.cron, d)) continue;
        st.minute = minuteKey;
        const slot = now;
        const nx = nextCronTime(s.cron, d);
        this.due(st, slot, (nx ?? d).toISOString());
      }
    }
  }

  /** 到点处置:run 在飞时按 overlap 策略丢弃/排队;否则点火。 */
  private due(st: SchedState, slot: number, nextIso: string): void {
    if (st.running) {
      if ((st.s.overlap ?? "skip") === "queue") st.pending.push({ slot, nextIso });
      return;
    }
    this.fire(st, slot, nextIso);
  }

  /**
   * 点火一次 occurrence:先记 "fired",run 落定才记 "done"/"failed" 并 persist(nextIso, occurrenceId)——
   * persist 不抢跑;nextIso 按声明节奏的槽点算(非完成时刻)。任务异常不拖垮 tick(吞掉,记 "failed")。
   */
  private fire(st: SchedState, slot: number, nextIso: string): void {
    const s = st.s;
    const occId = `${s.name}#${new Date(slot).toISOString()}`;
    st.running = true;
    this.safe(() => s.journal?.onOccurrence(occId, "fired"));
    void (async () => {
      let state: OccurrenceState = "done";
      try {
        await s.run();
      } catch {
        state = "failed"; // 调度任务自身故障:不影响其他声明
      }
      st.running = false;
      this.safe(() => s.journal?.onOccurrence(occId, state));
      this.safe(() => s.persist?.(nextIso, occId));
      const nxt = st.pending.shift();
      if (nxt) this.fire(st, nxt.slot, nxt.nextIso);
    })();
  }

  /** journal/persist 是外围持久面:它自身故障不得拖垮调度循环(吞录)。 */
  private safe(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      console.error(`scheduler: 持久面异常(已隔离):${String((e as Error)?.message ?? e)}`);
    }
  }

  /** 起动:全调度器共用这一只 interval;重复 start 不叠加。 */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 5_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** `@every 30s|5m|1h` → 毫秒;非该形返回 undefined。 */
export function parseEvery(s: string): number | undefined {
  const m = s.match(/^@every\s+(\d+)\s*(s|m|h)$/i);
  if (!m) return undefined;
  return Number(m[1]) * (m[2].toLowerCase() === "s" ? 1000 : m[2].toLowerCase() === "m" ? 60_000 : 3_600_000);
}

/** 单段字段编译:*、星斜 n(每 n 单位)、a、a-b、a-b/n、逗号列表;语义与逐次解析一致,供 cron 扫描复用。 */
function compileField(spec: string, lo0: number, hi0: number): (val: number) => boolean {
  const parts = spec.split(",").map((raw) => {
    const seg = raw.replace(/^\*\/(\d+)$/, `0-${hi0}/$1`);
    const [range, stepS] = seg.split("/");
    const step = stepS ? Number(stepS) : 1;
    const [a, b] = range.split("-").map(Number);
    const lo = Number.isFinite(a) ? a : lo0;
    const hi = range.includes("-") && Number.isFinite(b) ? b : Number.isFinite(a) ? a : hi0;
    return { lo, hi, step };
  });
  return (val) => parts.some(({ lo, hi, step }) => val >= lo && val <= hi && (val - lo) % step === 0);
}

/** 5 段 cron 子集(分 时 日 月 周):周 0=周日;非 5 段恒不匹配。 */
export function cronMatches(expr: string, d: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return (
    compileField(parts[0], 0, 59)(d.getMinutes()) &&
    compileField(parts[1], 0, 23)(d.getHours()) &&
    compileField(parts[2], 1, 31)(d.getDate()) &&
    compileField(parts[3], 1, 12)(d.getMonth() + 1) &&
    compileField(parts[4], 0, 6)(d.getDay())
  );
}

/** 下一次命中时刻(分钟粒度向后扫,上限 400 天);给 persist 回写用。 */
function nextCronTime(expr: string, from: Date): Date | undefined {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const fields = [
    compileField(parts[0], 0, 59),
    compileField(parts[1], 0, 23),
    compileField(parts[2], 1, 31),
    compileField(parts[3], 1, 12),
    compileField(parts[4], 0, 6),
  ];
  let t = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 60 * 24 * 400; i++, t += 60_000) {
    const d = new Date(t);
    if (fields[0](d.getMinutes()) && fields[1](d.getHours()) && fields[2](d.getDate()) && fields[3](d.getMonth() + 1) && fields[4](d.getDay())) return d;
  }
  return undefined;
}
