import { redactSecrets } from "./secrets.ts";

/**
 * LogSink 契约(issue#87 A7②):daemon 运行日志流(<stateDir>/daemon.log 的行流)可插拔出库。
 *
 * 契约:LogSink = { name, append(batch), flush() };多 sink 并存,注册进 LogSinkHub 统一 fan-out。
 * 管线纪律(DESIGN §8 出库原则):
 *  - 出进程前统一过脱敏收口(redact 缺省 redactSecrets 特征规则,daemon 装配注入 vault.redact 同口径)——凭据不出去;
 *  - 失败退避统一在管线:指数退避(有上限),待重试缓冲超上限即丢最旧并计数(dropped),绝不无限囤积;
 *  - 单 sink 失败(append 同步抛/异步拒、flush 拒)绝不 throw 出 hub 边界,不拖垮 daemon 与其他 sink;
 *  - flush()=显式补投(pending 强制重试一轮)+ 逐 sink flush(),全部 await,失败同样吞进统计。
 *
 * 内置 OTLP logs sink(otlp.ts `otlpLogsSink`)只是 sink 之一,与外部 sink 并存互不干扰;
 * OtlpExporter 三流(traces/metrics/域事件 logs)各自游标、独立成败语义不变,不经本管线。
 */
export interface LogSink {
  name: string;
  /** 投递一批已脱敏行;失败抛/拒交由管线统一退避重试,sink 自身无需重试逻辑。 */
  append(batch: string[]): void | Promise<void>;
  /** 把 sink 内部缓冲推出去(无内部缓冲的 sink 空实现即可)。 */
  flush(): void | Promise<void>;
}

export interface LogSinkHubOptions {
  /** 出进程前统一脱敏收口(vault.redact/redactSecrets 同口径);缺省=redactSecrets 特征规则兜底。 */
  redact?: (text: string) => string;
  /** 测试可控时钟(缺省 Date.now)。 */
  now?: () => number;
  /** 待重试缓冲上限(行),超限丢最旧并计数。缺省 5000。 */
  maxPendingLines?: number;
  /** 退避基数/上限(毫秒):失败后 delay = min(base * 2^(连续失败-1), max)。缺省 1000 / 60000。 */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface SinkStats {
  name: string;
  /** 成功送达行数。 */
  delivered: number;
  /** append 失败次数(每次调用计一次)。 */
  failed: number;
  /** 缓冲超上限丢弃行数。 */
  dropped: number;
  /** 待重试行数。 */
  pending: number;
  consecutiveFailures: number;
  /** 距下次自动重试毫秒(0=健康)。 */
  retryInMs: number;
}

interface SinkState {
  sink: LogSink;
  pending: string[];
  inflight: Promise<void> | null;
  failures: number;
  nextAt: number;
  delivered: number;
  failed: number;
  dropped: number;
}

/** 多 sink fan-out 管线:注册表 + 统一脱敏 + 统一失败退避 + 丢弃计数;对外永不 throw/reject。 */
export class LogSinkHub {
  private readonly sinks = new Map<string, SinkState>();
  private readonly redact: (text: string) => string;
  private readonly now: () => number;
  private readonly maxPending: number;
  private readonly baseBackoff: number;
  private readonly maxBackoff: number;

  constructor(opts: LogSinkHubOptions = {}) {
    this.redact = opts.redact ?? ((text) => redactSecrets(text).text);
    this.now = opts.now ?? Date.now;
    this.maxPending = Math.max(1, opts.maxPendingLines ?? 5000);
    this.baseBackoff = Math.max(1, opts.baseBackoffMs ?? 1000);
    this.maxBackoff = Math.max(this.baseBackoff, opts.maxBackoffMs ?? 60_000);
  }

  /** 注册 sink(同名=替换,热重载先注销再注册);返回注销句柄(幂等,重复调用无害)。 */
  register(sink: LogSink): () => void {
    if (!sink || typeof sink.name !== "string" || sink.name === "" || typeof sink.append !== "function" || typeof sink.flush !== "function") {
      throw new Error("LogSink 须含 name/append/flush");
    }
    const st: SinkState = { sink, pending: [], inflight: null, failures: 0, nextAt: 0, delivered: 0, failed: 0, dropped: 0 };
    this.sinks.set(sink.name, st);
    return () => {
      if (this.sinks.get(sink.name) === st) this.sinks.delete(sink.name);
    };
  }

  /** 一行/多行进管线:统一脱敏后 fan-out;永不 throw(单 sink 异常吞进统计,不拖垮别人)。 */
  emit(lines: string | readonly string[]): void {
    const arr = (typeof lines === "string" ? [lines] : [...lines]).map((l) => this.redact(String(l)));
    if (arr.length === 0) return;
    for (const st of this.sinks.values()) {
      try {
        st.pending.push(...arr);
        this.trim(st);
        this.pump(st);
      } catch {
        /* 单 sink 入队异常绝不外溢 */
      }
    }
  }

  /** 显式补投(pending 强制重试一轮)+ 逐 sink flush;全部 await,单 sink 失败吞进统计,永不 reject。 */
  async flush(): Promise<void> {
    await Promise.all(
      [...this.sinks.values()].map(async (st) => {
        try {
          if (st.inflight) await st.inflight;
          this.pump(st, true);
          if (st.inflight) await st.inflight;
          await st.sink.flush();
        } catch {
          /* 单 sink 失败绝不外溢 */
        }
      }),
    );
  }

  stats(): SinkStats[] {
    return [...this.sinks.values()].map((st) => ({
      name: st.sink.name,
      delivered: st.delivered,
      failed: st.failed,
      dropped: st.dropped,
      pending: st.pending.length,
      consecutiveFailures: st.failures,
      retryInMs: Math.max(0, st.nextAt - this.now()),
    }));
  }

  private trim(st: SinkState): void {
    const excess = st.pending.length - this.maxPending;
    if (excess > 0) {
      st.pending.splice(0, excess); // 丢最旧
      st.dropped += excess;
    }
  }

  /** 送批出口:退避窗口内不动(缓冲等重试);append 同步抛/异步拒都算失败(回炉保序 + 指数退避)。 */
  private pump(st: SinkState, force = false): void {
    if (st.inflight || st.pending.length === 0) return;
    if (!force && this.now() < st.nextAt) return;
    const batch = st.pending;
    st.pending = [];
    const ok = (): void => {
      st.delivered += batch.length;
      st.failures = 0;
      st.nextAt = 0;
    };
    const bad = (): void => {
      st.failed++;
      st.failures++;
      st.nextAt = this.now() + Math.min(this.baseBackoff * 2 ** (st.failures - 1), this.maxBackoff);
      st.pending = batch.concat(st.pending); // 失败批回炉保序;超上限由 trim 丢最旧并计数
      this.trim(st);
    };
    try {
      const r = st.sink.append(batch);
      st.inflight = Promise.resolve(r)
        .then(ok, bad)
        .then(() => {
          st.inflight = null;
          this.pump(st); // 结算后补投积压;退避期只缓冲,到期由下一次 emit/flush 驱动
        });
    } catch {
      bad();
    }
  }
}
