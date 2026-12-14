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

/** 事件总线:订阅回执退订函数;单订阅者异常隔离(记日志,绝不外溢到发布方)。 */
export class EventBus {
  private readonly subs = new Set<(e: SysEvent) => void>();

  subscribe(fn: (e: SysEvent) => void): () => void {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  }

  emit(e: SysEvent): void {
    for (const fn of this.subs) {
      try {
        fn(e);
      } catch (err) {
        console.error(`event bus: 订阅者异常(已隔离):${String((err as Error)?.message ?? err)}`);
      }
    }
  }
}

export interface Schedule {
  name: string;
  /** `@every` 档的间隔毫秒(parseEvery 出参)。 */
  everyMs?: number;
  /** 5 段 cron 子集(分 时 日 月 周);与 everyMs 二选一。 */
  cron?: string;
  /** 下次触发时刻(ISO);配合 persist 实现崩溃安全:在未来则武装等待,不提前触发。 */
  nextTs?: string;
  /** 崩溃安全:触发后回写下次触发时刻(ISO),重启按它武装。 */
  persist?: (iso: string) => void;
  run: () => void | Promise<void>;
}

interface SchedState {
  s: Schedule;
  /** @every 档的下次触发时刻(ms);cron 档兼作 nextTs 武装门。 */
  nextFire: number;
  /** cron 档 fire-once 的分钟去重键。 */
  minute: string;
}

/** 统一调度器:无论多少条声明,只持有这一个 setInterval(5s tick)。 */
export class Scheduler {
  private readonly schedules = new Map<string, SchedState>();
  private timer: NodeJS.Timeout | undefined;

  /** 按 name 登记(同名重登记 = 覆盖)。 */
  add(s: Schedule): void {
    const armed = s.nextTs ? Date.parse(s.nextTs) : NaN;
    this.schedules.set(s.name, {
      s,
      // 有 nextTs 即按它武装(未来=等待,过去=补触发);无则从登记起按 everyMs 武装。
      nextFire: Number.isFinite(armed) ? armed : Date.now() + (s.everyMs ?? 0),
      minute: "",
    });
  }

  remove(name: string): void {
    this.schedules.delete(name);
  }

  /** 内部 tick:@every 走 everyMs 间隔(fire-once 去重),cron 按分钟匹配去重;nextTs 未到不触发。 */
  tick(): void {
    const now = Date.now();
    const d = new Date(now);
    const minuteKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
    for (const st of this.schedules.values()) {
      const { s } = st;
      if (now < st.nextFire) continue;
      if (s.everyMs) {
        const next = now + s.everyMs;
        this.fire(s);
        st.nextFire = next;
        s.persist?.(new Date(next).toISOString());
      } else if (s.cron) {
        if (st.minute === minuteKey) continue;
        if (!cronMatches(s.cron, d)) continue;
        st.minute = minuteKey;
        this.fire(s);
        if (s.persist) {
          const nx = nextCronTime(s.cron, d);
          if (nx) s.persist(nx.toISOString());
        }
      }
    }
  }

  /** 任务异常不得拖垮 tick(吞掉,与派发面"异常吞录继续"同义)。 */
  private fire(s: Schedule): void {
    void (async () => {
      try {
        await s.run();
      } catch {
        /* 调度任务自身故障:不影响其他声明 */
      }
    })();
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
