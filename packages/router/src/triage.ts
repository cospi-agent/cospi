import { formatTrigger, runDecision, resolveRoute, type DecisionInput, type RuleHit, type RoutesConfig } from "@cospi/core";
import type { Engine, TriggerQueueRow } from "@cospi/core";
import type { Router } from "./router.ts";

export interface TriageRule {
  /** 精确匹配 source(渠道/来源),省略=不限 */
  source?: string;
  /** 精确匹配 kind,省略=不限 */
  kind?: string;
  /** 文本正则(string 形态,兼容 JSON 配置),省略=不限 */
  match?: string;
  /** issue#108:accept/ignore=宪法即审;human=需人处理(实时出列,不被批量归纳吞掉,流人工)。 */
  action: "accept" | "ignore" | "human";
}

export interface TriageOptions {
  /** 过滤调用走自家网关(计量入 ledger,purpose=filter) */
  gwBaseUrl: string;
  /** 内部凭据(daemon.secret):chat/completions 闸必开,过滤调用必须携带(issue#9 P0) */
  token?: string;
  /** 廉价过滤模型 alias;不设=只有规则层,review 直接进 Router */
  filterAlias?: string;
  rules?: TriageRule[];
  pollMs?: number;
  /** watchdog 停顿阈值(ms);0/undefined=关 */
  stallMs?: number;
  /** issue#108 双轨:批量轨窗口时长(秒,默认 300;固定窗口,自适应后置)。 */
  windowSeconds?: number;
  /** issue#108 压缩归纳模型(缺省复用 filterAlias;两者皆缺=确定性拼接,显式降级零调用)。 */
  windowAlias?: string;
  /** issue#108 实时轨判据(默认 /@\\w/:@提及/明确点名=实时必达)。 */
  realtimeMatch?: string;
  /** issue#123 场景路由:config/routes.json(缺省=不接线;命中 purpose 场景 filter/window 才接管,空配置零破坏)。 */
  routes?: RoutesConfig;
  /** issue#123 alias → class 表(gw.json aliases 的 class):class_cap 过滤。 */
  aliasClasses?: Record<string, string>;
}

/** issue#107 规则=宪法:返回**全部**命中(多命中即冲突检测输入,冲突人裁不自动仲裁);坏正则视同不命中。 */
export function matchRules(rules: TriageRule[] | undefined, t: Pick<TriggerQueueRow, "source" | "kind" | "text">): TriageRule[] {
  const hits: TriageRule[] = [];
  for (const r of rules ?? []) {
    if (r.source && r.source !== t.source) continue;
    if (r.kind && r.kind !== t.kind) continue;
    if (r.match) {
      let re: RegExp;
      try {
        re = new RegExp(r.match);
      } catch {
        continue; // 坏正则规则视同不命中,不拖垮整轮
      }
      if (!re.test(t.text)) continue;
    }
    hits.push(r);
  }
  return hits;
}

/**
 * M8 主动性闭环(DSH 两级过滤移植):外部事件先过 规则 → 廉价小模型 两道闸,
 * ignore 一条不进 Router(零大模型 token);accept/存疑才交 Router 决断。
 * 同轮跑 Watchdog:working 且 session 文件长时间停更的工单生成 stall 事件,
 * 走同一条管道但**免过滤**(卡死告警不允许被过滤器吞掉)。
 */
export class Triage {
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private engine: Engine;
  private router: Router | undefined;
  private opts: TriageOptions;

  constructor(engine: Engine, router: Router | undefined, opts: TriageOptions) {
    this.engine = engine;
    this.router = router;
    this.opts = opts;
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), this.opts.pollMs ?? 5000);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 手动压一轮(测试/CLI 用)。 */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.watchdogTick();
      await this.pollPending();
    } finally {
      this.busy = false;
    }
  }

  private watchdogTick(): void {
    if (!(this.opts.stallMs && this.opts.stallMs > 0)) return;
    for (const s of this.engine.stalledAssignments(this.opts.stallMs)) {
      this.engine.addTrigger({
        source: "watchdog",
        kind: "watchdog",
        // key 含进展时间戳:session 文件一旦更新,同一停顿只报一次;真卡死才再报
        key: `stall:${s.id}:${s.progress_ts}`,
        sameSince: s.progress_ts,
        text: `工单 ${s.ticket_id}(${s.title})running 已约 ${Math.max(1, Math.round(s.stall_ms / 60_000))} 分钟无会话进展(最后活动 ${s.progress_ts})。请判断:派单诊断、继续等待,还是需要问人?`,
      });
    }
  }

  /** issue#107/#108 trigger.filter 决策点(封顶:规则+判断层,不给 agent 通道)。
   *  双轨:规则命中(宪法即审,含 human=需人处理)/@点名/窗口聚合产物=实时轨;其余=批量轨攒窗,到期一次压缩归纳。 */
  private async pollPending(): Promise<void> {
    await this.flushWindows(); // issue#108 窗口到期先归并(同源一次压缩归纳,聚合产物直进漏斗)
    for (const t of this.engine.pendingTriggers()) {
      if (t.kind === "watchdog") {
        await this.route(t, "watchdog");
        continue;
      }
      const rules: RuleHit[] = matchRules(this.opts.rules, t).map((r) => ({
        decision: r.action,
        note: [r.source, r.kind, r.match].filter(Boolean).join("/"),
      }));
      const realtime = rules.length > 0 || t.kind === "window" || this.isRealtime(t);
      if (!realtime) {
        // 批量轨:攒窗(固定窗口;到期统一整理压缩归纳再处理)。
        this.engine.windowTrigger(t.id, new Date(Date.now() + (this.opts.windowSeconds ?? 300) * 1000).toISOString());
        continue;
      }
      // 判断层调用先于漏斗定性:调用失败=退避重试(S6 语义),不算"不确定"。
      // issue#123:场景路由命中 filter 场景→按选链 alias 过滤并带 scene 归因;未命中=回退现有 filterAlias(空配置零破坏)。
      const filterRoute = this.routeFor("filter");
      const filterAlias = filterRoute?.alias ?? this.opts.filterAlias;
      const filterOutcome = filterAlias ? await this.modelFilter(t, filterAlias, filterRoute?.scene, filterRoute?.chain) : "absent";
      if (filterOutcome === "failed") {
        this.engine.retryTrigger(t.id, 30_000); // 网关抖动:退回 pending 30s 后再来,事件不丢
        continue;
      }
      const input: DecisionInput = {
        point: "trigger.filter",
        state: { source: t.source, kind: t.kind, text: t.text.slice(0, 600) },
        subject: { trigger: t.id },
      };
      const decision = await runDecision(input, {
        rules: () => rules,
        systemOne: filterAlias
          ? () => (filterOutcome === "uncertain" ? null : { decision: filterOutcome === "yes" ? "accept" : "ignore", confidence: 0.9 })
          : undefined,
      });
      this.engine.recordDecision(input, decision);
      if (decision.decision === "retry") {
        this.engine.retryTrigger(t.id, 30_000);
        continue;
      }
      // 词表映射:decision_log.mode 用槽位名(不写实现名),trigger_queue.verdict_by 沿用既有词(rule/model/review)。
      const by = decision.degraded ? "review" : decision.mode === "system_one" ? "model" : "rule";
      if (decision.decision === "ignore") {
        const ruleNote = decision.funnel.find((s) => s.mode === "rule")?.note ?? "";
        this.engine.triageTrigger(t.id, "ignored", decision.mode === "rule" ? `规则吞掉:${ruleNote}` : "过滤模型判为不值得注意", by);
        continue;
      }
      if (decision.decision === "accept") {
        await this.route(t, by);
        continue;
      }
      // 规则转人工(需人处理)/冲突/全不确定 → 人裁(Trigger 等人裁决;#106 Inbox 投影面消费)
      const reason = decision.conflict
        ? "规则冲突,人裁(不自动仲裁)"
        : decision.mode === "rule"
          ? `规则转人工:${decision.funnel.find((s) => s.mode === "rule")?.note ?? ""}`
          : "全不确定,人裁";
      this.engine.triageTrigger(t.id, "waiting_human", reason, "human");
    }
  }

  /** issue#108 实时轨判据:@提及/明确点名(正则可配,默认 /@\\w/)。 */
  private isRealtime(t: TriggerQueueRow): boolean {
    try {
      return new RegExp(this.opts.realtimeMatch ?? "@\\w").test(t.text);
    } catch {
      return true; // 坏正则=不敢攒批:按实时处理(宁可多问,不可吞单)
    }
  }

  /** issue#108 窗口到期归并:同源窗口合并为**一次**压缩归纳 → 聚合产物(kind=window)直进漏斗。
   *  限深=1:kind=window 恒走实时轨,永不二次入窗(套娃封顶);产物文本尾注全部源 id,双向可回溯。 */
  private async flushWindows(): Promise<void> {
    const due = this.engine.windowedTriggers();
    if (!due.length) return;
    const bySource = new Map<string, TriggerQueueRow[]>();
    for (const t of due) {
      const list = bySource.get(t.source);
      if (list) list.push(t);
      else bySource.set(t.source, [t]);
    }
    for (const [source, rows] of bySource) {
      const summary = await this.compress(rows);
      const agg = this.engine.addTrigger({
        source: source as Parameters<typeof this.engine.addTrigger>[0]["source"],
        kind: "window",
        text: summary,
        key: `window:${rows.map((r) => r.id).join(",")}`, // 含全部源 id:重放去重不双开
      });
      for (const r of rows) {
        this.engine.triageTrigger(r.id, "routed", `并入窗口 ${agg.triggerId}(${rows.length} 条压缩归纳一次)`, "windowed");
      }
    }
  }

  /** issue#108 压缩归纳(每窗一次,便宜模型档 #98 分工):窗口消息 → 一条上下文摘要;调用失败降级确定性拼接(不丢消息)。 */
  private async compress(rows: TriggerQueueRow[]): Promise<string> {
    // issue#123:场景路由命中 window 场景→按选链 alias 归纳并带 scene 归因;未命中=回退 windowAlias/filterAlias。
    const routed = this.routeFor("window");
    const alias = routed?.alias ?? this.opts.windowAlias ?? this.opts.filterAlias;
    const body = rows.map((r, i) => `${i + 1}. [${r.kind}] ${r.text}`).join("\n");
    const head = `[窗口归纳·${rows.length} 条]`;
    const fallback = `${head}(压缩不可用,降级拼接)\n${body}`;
    if (!alias) return fallback;
    try {
      const res = await fetch(`${this.opts.gwBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.opts.token ? { authorization: `Bearer ${this.opts.token}` } : {}),
          "x-mastrap-attribution": JSON.stringify({ user: "system", channel: "triage", purpose: "window", trigger: formatTrigger({ instance: this.engine.nodeId, lane: "triage", identity: "system" }), ...(routed ? { scene: routed.scene, chain: routed.chain } : {}) }),
        },
        body: JSON.stringify({
          model: alias,
          max_tokens: 400,
          temperature: 0,
          messages: [
            { role: "system", content: "把一批同源事件消息压缩成一条上下文摘要:保留事实、数字、诉求与待办;不新增信息;一到三段。" },
            { role: "user", content: body.slice(0, 6000) },
          ],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return fallback;
      const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const c = String(j?.choices?.[0]?.message?.content ?? "").trim();
      if (!c) return fallback;
      return `${head}\n${c}\n\n(源:${rows.map((r) => r.id).join(",")})`;
    } catch {
      return fallback;
    }
  }

  private async route(t: TriggerQueueRow, by: string): Promise<void> {
    if (!this.router) {
      this.engine.triageTrigger(t.id, "failed", "未配置 router alias,事件无处送审", "none");
      return;
    }
    try {
      const r = await this.router.chat(
        // ref=源队列 ID(issue#87 A2):送审调用与派生票一样追得到触发。
        { session: "triggers", user: "system", channel: `trigger:${t.source}`, ref: t.id },
        `[事件·${t.source}/${t.kind}] ${t.text}`,
      );
      // issue#87 A1:首票写 trigger_queue.ticket_id(字段兼容),全部派生票逐票留 ticket.sourced 追源。
      this.engine.triageTrigger(t.id, "routed", r.reply, by, r.tickets);
    } catch (e) {
      this.engine.triageTrigger(t.id, "failed", `送审失败:${e instanceof Error ? e.message : String(e)}`, by);
    }
  }

  /** issue#123 派发选模:按 purpose 命中场景(同名 purpose 场景)才接管 alias 并记 route.selected;
   *  未命中(default 落点)= undefined,回退既有静态 alias——空配置/无关场景零破坏(不凭空开始花钱)。 */
  private routeFor(purpose: "filter" | "window"): { alias: string; scene: string; chain: string[] } | undefined {
    const cfg = this.opts.routes;
    if (!cfg) return undefined;
    const defaultAlias = this.opts.filterAlias ?? "worker";
    const sel = resolveRoute({
      cfg,
      user: "system",
      purpose,
      defaultAlias,
      ...(this.opts.aliasClasses ? { classes: this.opts.aliasClasses } : {}),
    });
    if (sel.level === "default") return undefined;
    this.engine.emit("route.selected", `scene:${sel.scene}`, { scene: sel.scene, chain: sel.chain, hop: sel.hop, user: sel.user });
    return { alias: sel.alias, scene: sel.scene, chain: sel.chain };
  }

  /** issue#107 判断层(system_one 槽位填充物):yes/no=结论;uncertain=看不准(交下一环);
   *  failed=调用失败(交调用方退避)。极小 max_tokens,省到极致。 */
  private async modelFilter(t: TriggerQueueRow, alias: string, scene?: string, chain?: string[]): Promise<"yes" | "no" | "uncertain" | "failed"> {
    try {
      const res = await fetch(`${this.opts.gwBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.opts.token ? { authorization: `Bearer ${this.opts.token}` } : {}),
          "x-mastrap-attribution": JSON.stringify({ user: "system", channel: "triage", purpose: "filter", trigger: formatTrigger({ instance: this.engine.nodeId, lane: "triage", identity: "system" }), ...(scene ? { scene } : {}), ...(chain ? { chain } : {}) }),
        },
        body: JSON.stringify({
          model: alias,
          max_tokens: 6,
          temperature: 0,
          messages: [
            { role: "system", content: "你是个人数字员工的注意力过滤器。仅凭事件文本判断是否值得 Router 注意(可能有动作可做或需要通知人)。只输出一个词:YES 或 NO。" },
            { role: "user", content: t.text.slice(0, 600) },
          ],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const gw = res.headers.get("x-gw-request-id");
      if (gw) this.engine.linkTurnRef(gw, t.id); // issue#87 A2:过滤调用归到本触发
      if (!res.ok) return "failed";
      const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const c = String(j?.choices?.[0]?.message?.content ?? "");
      if (/\byes\b/i.test(c)) return "yes";
      if (/\bno\b/i.test(c)) return "no";
      return "uncertain"; // issue#107 真故障面:模型说不出 YES/NO=不确定→交下一环(不再无限重试)
    } catch {
      return "failed";
    }
  }
}
