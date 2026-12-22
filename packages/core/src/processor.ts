// issue#110 处理器三族同契约(=Executor 一词收编):函数/Mastra workflow/agent(ACP/L1/L2/external)
// 只声明能力"能干什么"(provides),派发只选覆盖所需能力者(∩ 过滤,#107 dispatch.route 同判据)。
// 注册/授权落 resource_catalog/resource_grant(type=processor,零新表);活性复用 exec_health 口径。
// agent 发现(magpie 模式):适配=插件声明扫描规则,扫描=CLI 调用执行——core/daemon 永不扫描(requires_host)。
import type { Db } from "./db.ts";
import * as schema from "./schema.ts";
import { eq, sql } from "drizzle-orm";

/** 处理器族:函数(纯函数/规则)、workflow(Mastra 形,兼容风险装载期警告不硬拦)、agent(ACP/L1/L2/external)。 */
export type ProcessorFamily = "function" | "workflow" | "agent";

/** issue#117 Agent Card 元数据(注册即声明,A2A 对齐落点):身份/端点/auth 声明/模型档 + 管理面(预算帽/优先级)。 */
export interface AgentCard {
  /** 身份名(缺省=处理器 id)。 */
  name?: string;
  /** 端点(agent 族必填:ACP/远端入口;缺=拒注册)。 */
  endpoint: string;
  /** auth 声明(如 bearer:env:VAR / mtls / none;agent 族必填,缺=拒注册——只声明不实现)。 */
  auth: string;
  /** 模型档(如 cheap/worker/reviewer)。 */
  modelTier?: string;
  version?: string;
  /** 管理操作:预算帽(累计成本达帽不接新票)/ 派发优先级(大者先,同级按注册序)。 */
  budgetCap?: number;
  priority?: number;
  /** issue#118 A2A 对齐:实现风味(acp=仅本机回环 DESIGN §82 红线;mesh=跨机 agent-mesh;external=其他)。 */
  flavor?: "acp" | "mesh" | "external";
  /** issue#118 信任分级(IBM FR-04):full=全权;reduced(缺省)=降权接入(handoff env_tier 锁 l0)。 */
  trust?: "full" | "reduced";
}

/** issue#118 本机端点判定(stdio: 方案或 loopback 主机)——ACP 红线守卫(DESIGN §82:仅本机回环)用。 */
function isLocalEndpoint(endpoint: string): boolean {
  const e = endpoint.trim();
  if (e.startsWith("stdio:")) return true;
  try {
    const u = new URL(e);
    return (u.protocol === "http:" || u.protocol === "https:") && ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

export interface ProcessorDef {
  id: string;
  family: ProcessorFamily;
  /** 能力声明(provides):派发只选 provides ⊇ 所需能力的处理器(封闭能力词表同 executors 口径)。 */
  provides: string[];
  /** 族实现:function=直接执行;workflow=Mastra 形 {execute};agent=ACP/远端形 {run}。 */
  invoke(input: { text: string; ticket?: string }): Promise<{ ok: boolean; output?: string; error?: string }>;
  /** 兼容风险探测(workflow 族=Mastra 装载期探测;不兼容→警告+照常尝试,不硬拦——用户拍板)。 */
  compat?: () => { ok: boolean; detail?: string };
  /** issue#117 Agent Card(agent 族必填:endpoint+auth 缺一拒注册;其余族可选声明)。 */
  card?: AgentCard;
}

/** issue#110 发现链:插件声明的扫描规则(适配=plugin;扫描=CLI 执行,core 零扫描)。 */
export interface ProcessorScanRule {
  id: string;
  /** 扫描实现(外部 agent 适配器各自的发现逻辑);返回发现的处理器定义。 */
  scan(): ProcessorDef[] | Promise<ProcessorDef[]>;
}

export interface ProcessorRow {
  id: string;
  family: ProcessorFamily;
  provides: string[];
  /** 活性(exec_health 口径,last_seen ISO;无行=从未露面)。 */
  last_seen: string | null;
  /** issue#117 生命周期(IBM FR-01):注册即 enabled;paused=新票不派;retired=摘牌。 */
  state: "enabled" | "paused" | "retired";
  card?: AgentCard;
}

/**
 * 处理器登记面(零新表):注册 → resource_catalog(type=processor)+ 域事件;派发 → 能力∩过滤 + 活性绕行。
 * 失联判定复用 exec_health 的 last_seen 口径(staleAfterS=失联阈值;无健康行不算失联——新处理器随时可来)。
 */
export class ProcessorRegistry {
  private readonly db: Db;
  private readonly defs = new Map<string, ProcessorDef>();

  constructor(db: Db) {
    this.db = db;
  }

  /** 注册处理器:登记面落 resource_catalog(授权走 resource_grant 现成),重复注册=同名覆盖(变更标识=id)。 */
  register(def: ProcessorDef, opts: { plugin?: string } = {}): void {
    if (!def.id) throw new Error("processor.id 必填");
    if (!Array.isArray(def.provides)) throw new Error(`processor "${def.id}" provides 必须是能力数组(声明'能干什么')`);
    // issue#117 Agent Card 校验:agent 族缺 auth/端点拒注册(fail-closed;注册元数据过校验)。
    if (def.family === "agent") {
      const c = def.card;
      if (!c) throw new Error(`agent 处理器 "${def.id}" 缺 Agent Card:注册拒(fail-closed,身份/端点/auth 须声明)`);
      if (!c.endpoint?.trim()) throw new Error(`agent 处理器 "${def.id}" Agent Card 缺 endpoint:注册拒`);
      if (!c.auth?.trim()) throw new Error(`agent 处理器 "${def.id}" Agent Card 缺 auth 声明:注册拒`);
      // issue#118 DESIGN §82 红线:ACP 仅本机回环(stdio/loopback)——远端 ACP 注册拒(fail-closed,守卫留痕)。
      if (c.flavor === "acp" && !isLocalEndpoint(c.endpoint)) {
        throw new Error(`ACP 红线拒注册(DESIGN §82:ACP 仅本机回环,跨机走 agent-mesh):${c.endpoint}`);
      }
    }
    this.defs.set(def.id, def);
    const now = new Date().toISOString();
    this.db.insert(schema.resourceCatalog)
      .values({
        id: `processor:${def.id}`,
        type: "processor",
        path: def.family,
        title: def.id,
        description: `${def.family} 处理器(provides: ${def.provides.join(",") || "无"})${opts.plugin ? ` · 来自 ${opts.plugin}` : ""}`,
        version: def.provides.join("+"),
        created_ts: now,
        updated_ts: now,
        state: "enabled",
        card: def.card ? JSON.stringify(def.card) : null,
      })
      .onConflictDoUpdate({
        // 重复注册=覆盖声明面,但生命周期状态保留(重启/重载不得把 paused/retired 悄悄复位)。
        target: schema.resourceCatalog.id,
        set: {
          description: `${def.family} 处理器(provides: ${def.provides.join(",") || "无"})${opts.plugin ? ` · 来自 ${opts.plugin}` : ""}`,
          version: def.provides.join("+"), card: def.card ? JSON.stringify(def.card) : null, updated_ts: now,
        },
      })
      .run();
    this.db.insert(schema.execHealth).values({ executor: `processor:${def.id}`, last_seen: now }).onConflictDoUpdate({
      target: schema.execHealth.executor,
      set: { last_seen: now },
    }).run();
  }

  /** 发现链登记(magpie 模式):扫描结果逐个注册(幂等)。 */
  registerAll(defs: readonly ProcessorDef[], opts: { plugin?: string } = {}): number {
    for (const d of defs) this.register(d, opts);
    return defs.length;
  }

  list(): ProcessorRow[] {
    return [...this.defs.values()].map((d) => {
      const row = this.db.select({ last_seen: schema.execHealth.last_seen })
        .from(schema.execHealth).where(eq(schema.execHealth.executor, `processor:${d.id}`)).get();
      const cat = this.db.select({ state: schema.resourceCatalog.state })
        .from(schema.resourceCatalog).where(eq(schema.resourceCatalog.id, `processor:${d.id}`)).get();
      return {
        id: d.id, family: d.family, provides: [...d.provides], last_seen: row?.last_seen ?? null,
        state: (cat?.state ?? "enabled") as ProcessorRow["state"],
        ...(d.card ? { card: d.card } : {}),
      };
    });
  }

  /**
   * §6 两本账:预算帽执法只认 settled(网关实测)。reported_external = 外报自账,只进对账不参与执法
   * (否则执行体少报/晚报就能把预算帽刷满)。与 sceneDayCost / ticketOverBudget 同一口径。
   * 没有「混算总量」版:唯一执法点就是这里,不留可被误用做预算判断的 helper。
   */
  spendSettled(id: string): number {
    const row = this.db.select({ cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}), 0)` })
      .from(schema.usageLedger)
      .innerJoin(schema.execLeases, eq(schema.execLeases.assignment_id, schema.usageLedger.assignment))
      .where(sql`${schema.execLeases.executor} IN (${id}, ${`processor:${id}`}) AND ${schema.usageLedger.basis} = 'settled'`)
      .get();
    return row?.cost ?? 0;
  }

  /**
   * 派发选面:provides ⊇ need 且未失联(last_seen 超窗=绕行,失联不接活)。
   * 返回按注册序的第一个匹配(调用方拿 dispatch 走全链);无匹配=[](fail-closed 不硬派)。
   */
  select(need: readonly string[], opts: { staleAfterS?: number } = {}): ProcessorDef[] {
    const out: ProcessorDef[] = [];
    for (const d of this.defs.values()) {
      if (!need.every((c) => d.provides.includes(c))) continue;
      const cat = this.db.select({ state: schema.resourceCatalog.state })
        .from(schema.resourceCatalog).where(eq(schema.resourceCatalog.id, `processor:${d.id}`)).get();
      const state = (cat?.state ?? "enabled") as ProcessorRow["state"];
      // issue#117 生命周期闸:paused=新票不派;retired=摘牌(IBM FR-01)。
      if (state !== "enabled") continue;
      // issue#117 管理操作·预算帽:settled 成本达帽不接新票(§6 执法口径只认 settled)。
      if (d.card?.budgetCap !== undefined && this.spendSettled(d.id) >= d.card.budgetCap) continue;
      if (opts.staleAfterS !== undefined) {
        const health = this.db.select({ last_seen: schema.execHealth.last_seen })
          .from(schema.execHealth).where(eq(schema.execHealth.executor, `processor:${d.id}`)).get();
        if (health?.last_seen && health.last_seen < new Date(Date.now() - opts.staleAfterS * 1000).toISOString()) continue; // 失联绕行
      }
      out.push(d);
    }
    // issue#117 管理操作·优先级:card.priority 大者先(同级保持注册序;稳定排序)。
    out.sort((a, b) => (b.card?.priority ?? 0) - (a.card?.priority ?? 0));
    return out;
  }

  /** 派发全链(选面→兼容探测→执行→活性回写):Mastra 兼容风险=警告+照常尝试(不硬拦)。 */
  async dispatch(need: readonly string[], input: { text: string; ticket?: string }, opts: { staleAfterS?: number } = {}):
    Promise<{ ok: boolean; processor?: string; output?: string; error?: string; compatWarn?: string }> {
    const [def] = this.select(need, opts);
    if (!def) return { ok: false, error: `无处理器覆盖能力:${need.join(",")}(fail-closed 不硬派)` };
    let compatWarn: string | undefined;
    if (def.compat) {
      const probe = def.compat();
      if (!probe.ok) {
        compatWarn = `处理器 ${def.id} 兼容探测不通过(${probe.detail ?? "原因未明"}):装载期警告,照常尝试(不硬拦)`;
        console.warn(compatWarn);
      }
    }
    const r = await def.invoke(input);
    this.db.insert(schema.execHealth).values({ executor: `processor:${def.id}`, last_seen: new Date().toISOString() }).onConflictDoUpdate({
      target: schema.execHealth.executor,
      set: { last_seen: new Date().toISOString() },
    }).run();
    return { ok: r.ok, processor: def.id, ...(r.output !== undefined ? { output: r.output } : {}), ...(r.error !== undefined ? { error: r.error } : {}), ...(compatWarn !== undefined ? { compatWarn } : {}) };
  }
}

/** 处理器扫描规则登记面(插件声明;CLI 触发执行——core 进程零扫描)。 */
export class ProcessorScanner {
  private readonly rules = new Map<string, ProcessorScanRule>();

  add(rule: ProcessorScanRule, opts: { plugin?: string } = {}): void {
    if (this.rules.has(rule.id)) throw new Error(`扫描规则 "${rule.id}" 重复注册`);
    this.rules.set(rule.id, rule);
    void opts; // plugin 归属记在调用侧事件里
  }

  /** CLI 扫描执行(唯一触发点;返回各规则发现数):core/daemon 永不调用本方法。 */
  async run(): Promise<{ rule: string; found: ProcessorDef[] }[]> {
    const out: { rule: string; found: ProcessorDef[] }[] = [];
    for (const [id, rule] of this.rules) {
      out.push({ rule: id, found: await rule.scan() });
    }
    return out;
  }

  ruleIds(): string[] {
    return [...this.rules.keys()];
  }
}

/** 能力交集断言(#107 dispatch.route 同判据):子票/处理器能力=父∩声明,派生只降不升。 */
export function capsCover(provides: readonly string[], need: readonly string[]): boolean {
  return need.every((c) => provides.includes(c));
}

/** 统计口径(SQL 共用):processor 登记数(catalog 对账)。 */
export function processorCatalogCount(db: Db): number {
  return db.select({ n: sql<number>`COUNT(*)` }).from(schema.resourceCatalog).where(eq(schema.resourceCatalog.type, "processor")).get()?.n ?? 0;
}

/** issue#117 面板/审计消费的 DB 态名册(不依赖进程内 defs:重启后仍可管理;card/state 落 catalog)。 */
export interface ProcessorRosterRow {
  /** 裸 id(catalog 行是 `processor:<id>`)。 */
  id: string;
  family: string;
  provides: string[];
  state: "enabled" | "paused" | "retired";
  card?: AgentCard;
  /** 活性(exec_health last_seen ISO;null=从未露面)。 */
  lastSeen: string | null;
  /** issue#117 归因口径:累计成本(usage_ledger 按 exec_leases 归到 executor,双名兼容)。 */
  spend: number;
}

export function processorRoster(db: Db): ProcessorRosterRow[] {
  const rows = db.select().from(schema.resourceCatalog).where(eq(schema.resourceCatalog.type, "processor")).all();
  return rows.map((r) => {
    const id = r.id.replace(/^processor:/, "");
    const health = db.select({ last_seen: schema.execHealth.last_seen })
      .from(schema.execHealth).where(eq(schema.execHealth.executor, r.id)).get();
    const spendRow = db.select({ cost: sql<number>`COALESCE(SUM(${schema.usageLedger.cost}), 0)` })
      .from(schema.usageLedger)
      .innerJoin(schema.execLeases, eq(schema.execLeases.assignment_id, schema.usageLedger.assignment))
      .where(sql`${schema.execLeases.executor} IN (${id}, ${r.id})`)
      .get();
    let card: AgentCard | undefined;
    if (r.card) {
      try {
        card = JSON.parse(r.card) as AgentCard;
      } catch { /* 坏卡=不带,面板照常 */ }
    }
    let provides: string[] = [];
    try {
      const v = JSON.parse(r.version ?? "[]") as unknown;
      if (Array.isArray(v)) provides = v.map(String);
    } catch { /* version 旧形=provides.join('+'),兜底拆回 */ provides = (r.version ?? "").split("+").filter(Boolean); }
    return {
      id,
      family: r.path,
      provides,
      state: (r.state ?? "enabled") as ProcessorRosterRow["state"],
      ...(card ? { card } : {}),
      lastSeen: health?.last_seen ?? null,
      spend: spendRow?.cost ?? 0,
    };
  });
}
