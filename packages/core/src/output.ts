// issue#127/#129 输出契约:一条消息 = 一张可寻址文档(`OutputDoc`:version + format 身份 + 块)。
// 单一真源 = 本文件的 Zod 定义(内置报表类最小标准 report/approval/brief + 插件命名空间 format);
// 流式 = 快照帧(update)+ 增量帧(delta)双支持:核心必有 reducer(`applyDelta` 纯函数)、seq 连续才 apply、
// 断号丢弃等下一快照重同步、final 必带全量兜底;渠道只吃快照时由核心折叠后喂整份文档。
// 降级到纯文本走 `OutputDocToText`(#130 显式降级用)。#128 的 send/stream 渠道契约按本文件的结构形对齐。
import { z } from "zod";
import { isFlatName } from "./paths.ts";

// Zod 单一真源随 core 再导出:插件注册自管 format 时不必自备 zod 依赖(同版 4.6.7 精确锁版)。
export { z };

export const OUTPUT_PROTOCOL_VERSION = 1 as const;

/** format id 形态:内置名(report/approval/brief)或插件命名空间 `<plugin>:<id>`(每段扁平名,禁 `..`/空段)。 */
export const OUTPUT_FORMAT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}(:[a-z0-9][a-z0-9._-]{0,63})?$/i;
const OUTPUT_FORMAT_ID_FULL_RE = /^[a-z0-9][a-z0-9._-]{0,63}(:[a-z0-9][a-z0-9._-]{0,63})?$/;

const blockId = () => z.string().min(1).describe("块 id(doc 内唯一;delta 按它定位)");

/** 键值字段(KeyValue 条目):label 缺省用 key 展示。 */
export const OutputFieldSchema = z
  .object({
    key: z.string().min(1).describe("字段键(机器可读稳定名)"),
    label: z.string().min(1).optional().describe("字段展示标签(缺省用 key)"),
    value: z.string().describe("字段值(已脱敏文本)"),
  })
  .describe("键值字段(OutputField):字段名 → 值");
export type OutputField = z.infer<typeof OutputFieldSchema>;

// ---- 公共块词表(最小集):Text / Table / KeyValue / ToolTrace / FourLine / Approval(actions) / Form / Divider ----

export const TextBlockSchema = z
  .object({
    type: z.literal("Text"),
    id: blockId(),
    text: z.string().describe("正文文本(可多行;已脱敏)"),
    tone: z.enum(["plain", "muted", "emphasis", "code"]).optional().describe("文本语气:plain 常规、muted 弱化、emphasis 强调、code 等宽"),
  })
  .describe("文本块(Text):一段正文");

export const TableBlockSchema = z
  .object({
    type: z.literal("Table"),
    id: blockId(),
    columns: z.array(z.string().min(1)).min(1).describe("列标题(顺序即列序)"),
    rows: z.array(z.array(z.string())).describe("数据行;每行长度须等于 columns 列数"),
    caption: z.string().optional().describe("表格标题"),
  })
  .describe("表格块(Table):列头 + 数据行");

export const KeyValueBlockSchema = z
  .object({
    type: z.literal("KeyValue"),
    id: blockId(),
    title: z.string().optional().describe("可选标题"),
    items: z.array(OutputFieldSchema).min(1).describe("键值字段列表"),
  })
  .describe("键值块(KeyValue):字段名 → 值清单");

const ToolTraceEntrySchema = z
  .object({
    tool: z.string().min(1).describe("工具名"),
    ok: z.boolean().describe("是否成功"),
    durationMs: z.number().nonnegative().nullable().describe("耗时毫秒;未知时 null,不得伪 0"),
  })
  .describe("工具轨迹条目");

export const ToolTraceBlockSchema = z
  .object({
    type: z.literal("ToolTrace"),
    id: blockId(),
    entries: z.array(ToolTraceEntrySchema).describe("工具调用轨迹(耗时/成败归渲染方)"),
  })
  .describe("工具轨迹块(ToolTrace):工具调用记录");

/** 四行统一格式(卡点 / 已尝试 / 推荐动作 / 唯一输入):与 Inbox 四行同口径。 */
export const FourLineSchema = z
  .object({
    blocker: z.string().describe("卡点(当前阻塞在哪)"),
    tried: z.string().describe("Agent 已尝试"),
    suggested: z.string().describe("推荐动作"),
    need: z.string().describe("需要你提供的唯一输入"),
  })
  .describe("四行统一格式(卡点/已尝试/推荐动作/需要你提供的唯一输入)");
export type FourLine = z.infer<typeof FourLineSchema>;

export const FourLineBlockSchema = z
  .object({
    type: z.literal("FourLine"),
    id: blockId(),
    lines: FourLineSchema.describe("四行内容"),
  })
  .describe("四行块(FourLine):等人/决策类四行摘要");

const OutputActionSchema = z
  .object({
    actionId: z.string().min(1).describe("动作 id(块内唯一;回调按它还原动作)"),
    label: z.string().min(1).describe("按钮/动作文案"),
    style: z.enum(["default", "primary", "danger"]).optional().describe("展示样式"),
    payload: z.record(z.string(), z.string()).optional().describe("动作附带上行载荷(仅非敏感短文本;消费键是发送侧铸的不透明 actionRef,见 Engine.createActionRef/consumeActionRef,#131)"),
  })
  .describe("可交互动作(按钮):只带 actionId/文案/载荷,不透明 actionRef 由发送侧生成(#131);actionId 非回调键,回调一律带 actionRef");

export const ApprovalBlockSchema = z
  .object({
    type: z.literal("Approval"),
    id: blockId(),
    title: z.string().optional().describe("审批标题"),
    text: z.string().describe("待批正文(已脱敏)"),
    actions: z.array(OutputActionSchema).min(1).describe("可选动作(至少一个,如 批准/拒绝)"),
  })
  .describe("审批块(Approval):待批正文 + 可交互动作");

const FormFieldSchema = z
  .object({
    name: z.string().min(1).describe("字段名(提交键)"),
    label: z.string().min(1).describe("字段展示标签"),
    kind: z.enum(["text", "number", "select", "checkbox"]).describe("输入种类"),
    required: z.boolean().optional().describe("是否必填"),
    options: z.array(z.string()).optional().describe("select 选项"),
    placeholder: z.string().optional().describe("输入提示"),
  })
  .describe("表单字段");

export const FormBlockSchema = z
  .object({
    type: z.literal("Form"),
    id: blockId(),
    title: z.string().optional().describe("表单标题"),
    fields: z.array(FormFieldSchema).min(1).describe("字段列表"),
    submitLabel: z.string().optional().describe("提交按钮文案(缺省 提交)"),
  })
  .describe("表单块(Form):待填写字段 + 提交");

export const DividerBlockSchema = z
  .object({
    type: z.literal("Divider"),
    id: blockId(),
  })
  .describe("分隔线块(Divider)");

export const OutputBlockSchema = z
  .discriminatedUnion("type", [TextBlockSchema, TableBlockSchema, KeyValueBlockSchema, ToolTraceBlockSchema, FourLineBlockSchema, ApprovalBlockSchema, FormBlockSchema, DividerBlockSchema])
  .describe("输出块(公共块词表):Text/Table/KeyValue/ToolTrace/FourLine/Approval/Form/Divider");
export type OutputBlock = z.infer<typeof OutputBlockSchema>;
export type OutputBlockType = OutputBlock["type"];

export const OutputErrorSchema = z
  .object({
    kind: z.string().min(1).describe("错误类别(机器可读)"),
    message: z.string().describe("错误说明(已脱敏)"),
  })
  .describe("错误体:错误态必须显式呈现,不得空卡/静默");
export type OutputErrorBody = z.infer<typeof OutputErrorSchema>;

/**
 * 对话回合的 footer 原料(#145,与 `OutputContext` 同一词表)。chat 回复不走 OutputDoc(它是**流式源**契约),
 * 所以这份原料另起一栏随回复带出:① `/v1/chat` 响应原样带(面板/CLI 自己渲染);② 渠道 `ingest` 拿它填 `MessageOpts.context`。
 * 刻意不含身份字段(user/person 不进渠道面,§33.5);缺省字段=没这条事实,不编数。
 */
export type ChatTurnContext = {
  /** 实际模型 id(usage_ledger.model_id 本回合最后一条;一笔账都没有=整个 context 缺省)。 */
  model?: string;
  /** 本回合解析出的路由别名(与模型侧账分列,不相加——#31 口径)。 */
  alias: string;
  tokensIn?: number;
  tokensOut?: number;
  costCny?: number;
};

/**
 * 输出上下文(#144):渠道 footer 的原料——本次调用的模型/票/上下文/花费。
 * 刻意只有这些字段:身份(user/person)不进渠道面(§33.5);缺省字段=没这条事实,不编数。
 */
export const OutputContextSchema = z
  .object({
    model: z.string().min(1).optional().describe("实际模型 id(usage_ledger.model_id;多次调用取最近一条;无网关日志则缺省)"),
    alias: z.string().min(1).optional().describe("路由别名(ticket.model_alias,如 worker)"),
    ticketId: z.string().min(1).optional().describe("票 id(渠道据此回跳面板)"),
    tokensIn: z.number().nonnegative().optional().describe("输入 tokens(assignment.tokens_in)"),
    tokensOut: z.number().nonnegative().optional().describe("输出 tokens(assignment.tokens_out)"),
    costCny: z.number().nonnegative().optional().describe("本次花费(元;usage_ledger 按派遣聚合 settled 口径)"),
  })
  .describe("输出上下文(渠道 footer 原料):模型/票/上下文/花费");
export type OutputContext = z.infer<typeof OutputContextSchema>;

// ---- OutputDoc:一条消息 = 一张可寻址文档 ----

const versionField = z.literal(OUTPUT_PROTOCOL_VERSION).describe("输出协议版本(当前恒为 1;其他值拒)");
const docIdField = z.string().min(1).optional().describe("文档身份 id(同一输出的寻址键;#128 live 卡定位)");
const sessionKeyField = z.string().min(1).optional().describe("会话键(#128 live 卡 upsert 归属)");
const finalField = z.boolean().optional().describe("是否终稿(终态文档为 true)");
const errorField = OutputErrorSchema.optional().describe("错误态(失败时必带;渲染方必须显式呈现)");

function refineDoc(doc: { blocks: readonly OutputBlock[] }, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const b of doc.blocks) {
    if (seen.has(b.id)) ctx.addIssue({ code: "custom", path: ["blocks"], message: `块 id 重复:${b.id}(doc 内块 id 必须唯一,delta 按 id 定位)` });
    seen.add(b.id);
    if (b.type === "Table") {
      const bad = b.rows.findIndex((r) => r.length !== b.columns.length);
      if (bad >= 0) ctx.addIssue({ code: "custom", path: ["blocks"], message: `Table 块 "${b.id}" 第 ${bad + 1} 行列数(${b.rows[bad].length})≠ 列头数(${b.columns.length})` });
    }
  }
}

/** 产物引用位(#282):内容寻址引用,不是下载 URL,也不内联内容 —— 字段名与 `artifactlink.ts` 的 `ArtifactLink` 同形。
 *
 * 放 **doc 级 `refs`** 而不是新增块类型:块类型扩张会波及所有 format 的 `superRefine` 校验与全部渠道渲染器。
 * 可见性**不在这一层判** —— `scope` 只是携带值,判定走 `auditArtifactLinks` 单判定(缺省/`null` = 不公开)。
 * 本文件没有读者上下文,所以 `OutputDocToText` 只负责"渲染出来",可见性收窄必须在投递前做。 */
export const OutputRefSchema = z
  .object({
    artifactRef: z.string().min(1).describe("asset key(逻辑路径;禁目录穿越,与 AssetStore.safeKey 同形)"),
    target: z.string().describe("投递目标 `channel:id` 之类;空串 = 不指向具体目标(与 report_artifact 主键的 target 同形)"),
    sha256: z.string().length(64).nullish().describe("内容摘要;缺省/null = 未校验(不等于「内容不存在」)"),
    scope: z.string().min(1).nullish().describe("私密 scope(`scope:<id>`);缺省/null = 不公开 ⇒ 缺省不公开,不是缺省公开"),
  })
  .describe("产物引用(OutputRef):一条交付产出的内容寻址引用");
export type OutputRef = z.infer<typeof OutputRefSchema>;

export const OutputDocSchema = z
  .object({
    version: versionField,
    format: z.string().regex(OUTPUT_FORMAT_ID_RE).describe("format 全名:内置 report/approval/brief,或插件命名空间 <plugin>:<id>"),
    docId: docIdField,
    sessionKey: sessionKeyField,
    blocks: z.array(OutputBlockSchema).describe("块列表(文档主体)"),
    final: finalField,
    error: errorField,
    context: OutputContextSchema.optional().describe("输出上下文(#144 渠道 footer 原料;缺省=不展示)"),
    refs: z.array(OutputRefSchema).optional().describe("产物引用位(#282):这次交付产出了哪些产物;缺省=无产物"),
  })
  .superRefine(refineDoc)
  .describe("OutputDoc:一条消息 = 一张可寻址文档(version + format 身份 + 块;所有块字段已带 .describe() 供 AI 读)");
export type OutputDoc = z.infer<typeof OutputDocSchema>;

// ---- 内置报表类最小标准:report / approval / brief(core 只标准化这一类;插件 format 走命名空间自管) ----

const reportBlocks = z.discriminatedUnion("type", [TextBlockSchema, TableBlockSchema, KeyValueBlockSchema, ToolTraceBlockSchema, FourLineBlockSchema, DividerBlockSchema]);
const approvalBlocks = z.discriminatedUnion("type", [TextBlockSchema, KeyValueBlockSchema, ApprovalBlockSchema, DividerBlockSchema]);
const briefBlocks = z.discriminatedUnion("type", [FourLineBlockSchema, TextBlockSchema, KeyValueBlockSchema, DividerBlockSchema]);

export const ReportDocSchema = z
  .object({
    version: versionField,
    format: z.literal("report").describe("format 身份:report(内置报表)"),
    docId: docIdField,
    sessionKey: sessionKeyField,
    blocks: z.array(reportBlocks).describe("report 允许的块列表(Text/Table/KeyValue/ToolTrace/FourLine/Divider)"),
    final: finalField,
    error: errorField,
    context: OutputContextSchema.optional().describe("输出上下文(模型/票/上下文/花费;脱敏文档不带)"),
    refs: z.array(OutputRefSchema).optional().describe("产物引用位(#282):这次交付产出了哪些产物;缺省=无产物"),
  })
  .superRefine(refineDoc)
  .describe("报表文档(report):汇报类输出(Text/Table/KeyValue/ToolTrace/FourLine/Divider)");

export const ApprovalDocSchema = z
  .object({
    version: versionField,
    format: z.literal("approval").describe("format 身份:approval(内置审批)"),
    docId: docIdField,
    sessionKey: sessionKeyField,
    blocks: z.array(approvalBlocks).describe("approval 允许的块列表(Text/KeyValue/Approval/Divider)"),
    final: finalField,
    error: errorField,
    context: OutputContextSchema.optional().describe("输出上下文(模型/票/上下文/花费;脱敏文档不带)"),
    refs: z.array(OutputRefSchema).optional().describe("产物引用位(#282):这次交付产出了哪些产物;缺省=无产物"),
  })
  .superRefine(refineDoc)
  .describe("审批文档(approval):待批输出(Text/KeyValue/Approval/Divider)");

export const BriefDocSchema = z
  .object({
    version: versionField,
    format: z.literal("brief").describe("format 身份:brief(内置简报)"),
    docId: docIdField,
    sessionKey: sessionKeyField,
    blocks: z.array(briefBlocks).describe("brief 允许的块列表(FourLine/Text/KeyValue/Divider)"),
    final: finalField,
    error: errorField,
    context: OutputContextSchema.optional().describe("输出上下文(模型/票/上下文/花费;脱敏文档不带)"),
    refs: z.array(OutputRefSchema).optional().describe("产物引用位(#282):这次交付产出了哪些产物;缺省=无产物"),
  })
  .superRefine(refineDoc)
  .describe("简报文档(brief):短摘要输出(FourLine/Text/KeyValue/Divider)");

/** format 注册表条目:`{ id, description, schema }`——description 类 tool 说明(一句/一段可读说明);schema 为 Zod 真源。 */
export interface OutputFormatSpec {
  id: string;
  description: string;
  schema: z.ZodType;
  /** 内置(core 报表类最小标准)=true;插件注册=false。 */
  builtin: boolean;
}

export const BUILTIN_OUTPUT_FORMATS: readonly OutputFormatSpec[] = [
  {
    id: "report",
    description: "报表(report):结构化汇报输出——由 Text/Table/KeyValue/ToolTrace/FourLine/Divider 块组成;适合任务结果、数据汇总与过程记录。",
    schema: ReportDocSchema,
    builtin: true,
  },
  {
    id: "approval",
    description: "审批(approval):待批请求输出——正文 + Approval(actions) 可交互动作块;适合审批链、二选一裁决。",
    schema: ApprovalDocSchema,
    builtin: true,
  },
  {
    id: "brief",
    description: "简报(brief):短摘要输出——以 FourLine 四行摘要为核心,辅以少量 Text/KeyValue/Divider。",
    schema: BriefDocSchema,
    builtin: true,
  },
];

/** 插件 format 命名空间收口:裸 id 自动加 `<plugin>:`;显式带命名空间必须是本插件前缀(防跨插件劫持/撞内置名)。 */
export function qualifyFormatId(plugin: string, raw: string): string {
  if (!isFlatName(plugin)) throw new Error(`输出 format 注册失败:插件名 "${plugin}" 非法(扁平名 ^[a-z0-9][a-z0-9._-]{0,63}$)`);
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id) throw new Error("输出 format 注册失败:id 必填");
  const parts = id.split(":");
  if (parts.length > 2) throw new Error(`输出 format 注册失败:id "${id}" 形态非法(至多一个命名空间冒号:${plugin}:<id>)`);
  if (parts.length === 2) {
    const [ns, suffix] = parts;
    if (ns !== plugin) throw new Error(`输出 format 注册失败:插件 "${plugin}" 不得注册命名空间 "${ns}"(只许 ${plugin}:<id>,防跨插件劫持)`);
    if (!isFlatName(suffix)) throw new Error(`输出 format 注册失败:id "${id}" 后缀非法(须 ^[a-z0-9][a-z0-9._-]{0,63}$)`);
    return `${plugin}:${suffix}`;
  }
  if (!isFlatName(id)) throw new Error(`输出 format 注册失败:id "${id}" 形态非法(须 ^[a-z0-9][a-z0-9._-]{0,63}$)`);
  return `${plugin}:${id}`;
}

/** format 注册表:内置三 spec 在位;插件可注册命名空间自管 format(重复注册拒、坏 schema 装载期拒)。 */
export class OutputFormatRegistry {
  private readonly specs = new Map<string, OutputFormatSpec>();

  constructor(builtins: readonly OutputFormatSpec[] = BUILTIN_OUTPUT_FORMATS) {
    for (const s of builtins) this.specs.set(s.id, s);
  }

  /**
   * 注册 format:**装载期校验**(fail-closed):id 形态/重复注册/description 非空/schema 必须是可用 Zod schema
   * 且能导出对象型 JSON Schema(z.toJSONSchema)。任何一项不过直接抛,调用方(插件装载)记失败不静默降级。
   */
  register(def: { id: string; description: string; schema: unknown }): OutputFormatSpec {
    const id = typeof def?.id === "string" ? def.id.trim() : "";
    if (!id) throw new Error("输出 format 注册失败:id 必填");
    if (!OUTPUT_FORMAT_ID_FULL_RE.test(id)) throw new Error(`输出 format 注册失败:id "${id}" 形态非法(内置名或 <plugin>:<id>,每段 ^[a-z0-9][a-z0-9._-]{0,63}$)`);
    if (this.specs.has(id)) throw new Error(`输出 format 重复注册:${id}`);
    const description = typeof def?.description === "string" ? def.description.trim() : "";
    if (!description) throw new Error(`输出 format 注册失败(${id}):description 必填且非空`);
    const schema = def?.schema as z.ZodType | undefined;
    if (!schema || typeof schema !== "object" || !("safeParse" in schema) || typeof schema.safeParse !== "function") {
      throw new Error(`输出 format 注册失败(${id}):坏 schema(必须是 Zod schema,带 safeParse;装载期拒)`);
    }
    let json: unknown;
    try {
      json = z.toJSONSchema(schema);
    } catch (e) {
      throw new Error(`输出 format 注册失败(${id}):坏 schema(无法导出 JSON Schema:${String((e as Error)?.message ?? e).slice(0, 120)})`);
    }
    if (!json || typeof json !== "object" || !("type" in json) || json.type !== "object") {
      throw new Error(`输出 format 注册失败(${id}):坏 schema(JSON Schema 根必须是 object,得 ${JSON.stringify(json).slice(0, 80)})`);
    }
    const spec: OutputFormatSpec = { id, description, schema, builtin: false };
    this.specs.set(id, spec);
    return spec;
  }

  /** 注销(仅插件自管;内置三 spec 不可注销)。返回是否真删。 */
  unregister(id: string): boolean {
    const cur = this.specs.get(id);
    if (!cur || cur.builtin) return false;
    return this.specs.delete(id);
  }

  get(id: string): OutputFormatSpec | undefined {
    return this.specs.get(id);
  }

  has(id: string): boolean {
    return this.specs.has(id);
  }

  list(): OutputFormatSpec[] {
    return [...this.specs.values()];
  }

  ids(): string[] {
    return [...this.specs.keys()];
  }

  /** format 的 JSON Schema(给 AI 读/工具定义):内部每次由 Zod 真源现算,不缓存漂移。 */
  jsonSchema(id: string): Record<string, unknown> {
    const spec = this.specs.get(id);
    if (!spec) throw new Error(`未知输出 format:${id}(已注册:${this.ids().join(", ")})`);
    return z.toJSONSchema(spec.schema) as Record<string, unknown>;
  }
}

const REGISTRY = new OutputFormatRegistry();

/** 进程内 format 注册表单例(内置 report/approval/brief 在位;插件注册由插件宿主装载期写入、拆卸期注销)。 */
export function formatRegistry(): OutputFormatRegistry {
  return REGISTRY;
}

/** G5 按需工具 `output_format.list` 的载荷:只给 id + 一句话简介(不含 schema,省上下文)。 */
export function outputFormatList(registry: OutputFormatRegistry = REGISTRY): { id: string; description: string; builtin: boolean }[] {
  return registry.list().map((s) => ({ id: s.id, description: s.description, builtin: s.builtin }));
}

/** G5 按需工具 `output_format.get` 的载荷:完整 description + 由 Zod 真源导出的 JSON Schema。 */
export function outputFormatGet(id: string, registry: OutputFormatRegistry = REGISTRY): { id: string; description: string; builtin: boolean; schema: Record<string, unknown> } {
  const spec = registry.get(id);
  if (!spec) throw new Error(`未知输出 format:${id}(已注册:${registry.ids().join(", ")})`);
  return { id: spec.id, description: spec.description, builtin: spec.builtin, schema: registry.jsonSchema(spec.id) };
}

/** 输出目录 JSON(output-formats.json 同形):format 全表(含 schema)+ 工程偏好(config/output.json 解析后)。 */
export function renderOutputFormatsJson(registry: OutputFormatRegistry = REGISTRY, config?: OutputConfig): string {
  return (
    JSON.stringify(
      {
        version: OUTPUT_PROTOCOL_VERSION,
        formats: registry.list().map((s) => ({ id: s.id, description: s.description, builtin: s.builtin, schema: registry.jsonSchema(s.id) })),
        ...(config ? { channels: config.channels } : {}),
      },
      null,
      2,
    ) + "\n"
  );
}

/** 输出目录 Markdown(output-formats.md 同形):人/AI 可读说明 + 块词表 + 每 format 的 JSON Schema。 */
export function renderOutputFormatsMd(registry: OutputFormatRegistry = REGISTRY, config?: OutputConfig): string {
  const lines: string[] = [
    "# cospi 输出 format 目录",
    "",
    "一条消息 = 一张可寻址文档(`OutputDoc`):`version`(恒 1)+ `format`(format 全名)+ `blocks`;",
    "内置报表类最小标准 `report` / `approval` / `brief`,插件自管 format 走命名空间 `<plugin>:<id>`。",
    "公共块词表:`Text` / `Table` / `KeyValue` / `ToolTrace` / `FourLine` / `Approval(actions)` / `Form` / `Divider`。",
    "",
    "## formats",
    "",
  ];
  for (const s of registry.list()) {
    lines.push(`### ${s.id}${s.builtin ? "(内置)" : "(插件)"}`, "", s.description, "", "```json", JSON.stringify(registry.jsonSchema(s.id), null, 2), "```", "");
  }
  if (config && Object.keys(config.channels).length) {
    lines.push("## 工程偏好(config/output.json)", "", "```json", JSON.stringify(config.channels, null, 2), "```", "");
  }
  return lines.join("\n");
}

// ---- 增量指令(可执行指令,不是意图)与 reducer ----

export const OutputDeltaSchema = z
  .discriminatedUnion("op", [
    z
      .object({
        op: z.literal("appendText"),
        blockId: z.string().min(1).describe("目标 Text 块 id"),
        text: z.string().describe("追加的文本片段"),
      })
      .describe("appendText:向指定 Text 块尾部追加文本"),
    z
      .object({
        op: z.literal("upsertBlock"),
        block: OutputBlockSchema.describe("整块内容(同 id 替换,无则追加到末尾)"),
      })
      .describe("upsertBlock:按块 id 新增或整块替换"),
    z
      .object({
        op: z.literal("removeBlock"),
        blockId: z.string().min(1).describe("待移除块 id"),
      })
      .describe("removeBlock:按块 id 删除"),
  ])
  .describe("OutputDelta:可执行增量指令(不是意图;核心 reducer 可确定执行)");
export type OutputDelta = z.infer<typeof OutputDeltaSchema>;

/** 默认告警出口:未知 blockId / 断号等不静默(丢弃必须出声)。 */
const warnDefault = (msg: string): void => {
  console.warn(msg);
};

/**
 * 纯函数 reducer:`applyDelta(doc, delta) → doc`(不修改输入;输出必过 OutputDocSchema)。
 * 未知 blockId / 类型不符:忽略该 delta + 告警(返回原 doc);结果不合 schema 同样拒 apply + 告警(fail-closed)。
 */
export function applyDelta(doc: OutputDoc, delta: OutputDelta, onWarn: (msg: string) => void = warnDefault): OutputDoc {
  const parsed = OutputDeltaSchema.safeParse(delta);
  if (!parsed.success) {
    onWarn(`applyDelta: delta 非法,忽略(${parsed.error.issues[0]?.message ?? "schema 不通过"})`);
    return doc;
  }
  const d = parsed.data;
  let next: OutputDoc;
  if (d.op === "appendText") {
    const idx = doc.blocks.findIndex((b) => b.id === d.blockId);
    if (idx < 0) {
      onWarn(`applyDelta: 未知 blockId "${d.blockId}",appendText 忽略`);
      return doc;
    }
    const blk = doc.blocks[idx];
    if (blk.type !== "Text") {
      onWarn(`applyDelta: 块 "${d.blockId}" 类型为 ${blk.type},appendText 只作用于 Text,忽略`);
      return doc;
    }
    const blocks = doc.blocks.slice();
    blocks[idx] = { ...blk, text: blk.text + d.text };
    next = { ...doc, blocks };
  } else if (d.op === "upsertBlock") {
    const idx = doc.blocks.findIndex((b) => b.id === d.block.id);
    const blocks = doc.blocks.slice();
    if (idx >= 0) blocks[idx] = d.block;
    else blocks.push(d.block);
    next = { ...doc, blocks };
  } else {
    const idx = doc.blocks.findIndex((b) => b.id === d.blockId);
    if (idx < 0) {
      onWarn(`applyDelta: 未知 blockId "${d.blockId}",removeBlock 忽略`);
      return doc;
    }
    next = { ...doc, blocks: doc.blocks.filter((b) => b.id !== d.blockId) };
  }
  const check = OutputDocSchema.safeParse(next);
  if (!check.success) {
    onWarn(`applyDelta: ${d.op} 结果不合 OutputDoc,忽略(${check.error.issues[0]?.message ?? "schema 不通过"})`);
    return doc;
  }
  return next;
}

// ---- 流式帧协议:start → (update | delta)* → final,error 收口 ----

const frameSeq = () => z.number().int().nonnegative().describe("帧序号(单调递增;delta/update/final/error 须 = 上一帧 + 1)");

export const OutputFrameSchema = z
  .discriminatedUnion("t", [
    z
      .object({
        t: z.literal("start"),
        seq: z.literal(0).describe("起始帧序号恒为 0"),
        doc: OutputDocSchema.optional().describe("可选起始文档(若带=首份全量快照)"),
      })
      .describe("start:流开始(可带初始文档)"),
    z
      .object({
        t: z.literal("update"),
        seq: frameSeq(),
        doc: OutputDocSchema.describe("快照文档(整份替换当前文档)"),
      })
      .describe("update:快照帧(全量替换;亦可作断号后的重同步点)"),
    z
      .object({
        t: z.literal("delta"),
        seq: frameSeq(),
        delta: OutputDeltaSchema.describe("增量指令(经 applyDelta 折叠)"),
      })
      .describe("delta:增量帧"),
    z
      .object({
        t: z.literal("final"),
        seq: frameSeq(),
        doc: OutputDocSchema.describe("完整终稿文档(必带全量;兜底自愈)"),
      })
      .describe("final:终稿帧(必带全量文档)"),
    z
      .object({
        t: z.literal("error"),
        seq: frameSeq(),
        error: OutputErrorSchema.describe("错误体(已脱敏)"),
      })
      .describe("error:错误帧(流收口)"),
  ])
  .describe("OutputFrame:流式输出帧协议(start → (update|delta)* → final,或 error 收口)");
export type OutputFrame = z.infer<typeof OutputFrameSchema>;

/** 帧折叠状态(纯数据,可序列化)。 */
export interface OutputFoldState {
  /** 当前折叠出的文档(delta 已折叠;null=尚未有文档) */
  doc: OutputDoc | null;
  /** 已应用的最后一帧 seq(-1=尚未开始) */
  lastSeq: number;
  /** 是否与帧流同步(false=断号失步,丢弃增量等下一快照重同步) */
  synced: boolean;
  /** 是否已收口(final/error) */
  done: boolean;
  /** 终态错误(error 帧) */
  error?: { kind: string; message: string };
  /** 折叠过程告警(未知 blockId / 断号丢弃 / 乱序等;不静默) */
  warnings: string[];
}

export function initialOutputFoldState(): OutputFoldState {
  return { doc: null, lastSeq: -1, synced: false, done: false, warnings: [] };
}

export interface OutputFrameOutcome {
  state: OutputFoldState;
  /** 本帧产出的完整快照(delta 折叠后 / update / final);null=本帧未产出新快照 */
  snapshot: OutputDoc | null;
  /** 本帧是否被接受;false=被拒/丢弃(断号等) */
  accepted: boolean;
  /** 本帧是否作为快照/终稿完成重同步(整份替换) */
  resynced: boolean;
}

/**
 * 单帧折叠(纯函数):连续 seq 才 apply;delta 断号→丢弃并置 synced=false,等下一快照(update/final)重同步;
 * update=整份快照随时可重同步;final=必带全量、兜底自愈(即使断号也收,收口 done);error=收口带错。
 */
export function foldOutputFrame(state: OutputFoldState, frame: OutputFrame, onWarn: (msg: string) => void = warnDefault): OutputFrameOutcome {
  const warn = (msg: string): void => {
    onWarn(msg);
  };
  const parsed = OutputFrameSchema.safeParse(frame);
  if (!parsed.success) {
    const msg = `输出帧非法,丢弃(${parsed.error.issues[0]?.path.join(".") ?? "schema"}: ${parsed.error.issues[0]?.message ?? "schema 不通过"})`;
    warn(msg);
    return { state: { ...state, warnings: [...state.warnings, msg] }, snapshot: null, accepted: false, resynced: false };
  }
  const f = parsed.data;
  if (state.done) {
    const msg = `输出流已收口,丢弃 t=${f.t} seq=${f.seq}`;
    warn(msg);
    return { state: { ...state, warnings: [...state.warnings, msg] }, snapshot: null, accepted: false, resynced: false };
  }
  const warnings = [...state.warnings];
  const note = (msg: string): void => {
    warnings.push(msg);
    warn(msg);
  };

  if (f.t === "start") {
    if (state.lastSeq >= 0) note(`收到新的 start 帧(上一流 lastSeq=${state.lastSeq}),重置折叠状态`);
    const next: OutputFoldState = { doc: f.doc ?? null, lastSeq: 0, synced: true, done: false, warnings };
    return { state: next, snapshot: f.doc ?? null, accepted: true, resynced: true };
  }

  if (f.t === "error") {
    if (f.seq <= state.lastSeq) {
      note(`error 帧 seq=${f.seq} 不大于已应用 lastSeq=${state.lastSeq},丢弃`);
      return { state: { ...state, warnings }, snapshot: null, accepted: false, resynced: false };
    }
    const next: OutputFoldState = { doc: state.doc, lastSeq: f.seq, synced: state.synced, done: true, error: f.error, warnings };
    return { state: next, snapshot: null, accepted: true, resynced: false };
  }

  if (f.t === "final") {
    // final 必带全量文档:兜底自愈——即使此前断号失步也收它作为唯一真源。
    if (f.seq <= state.lastSeq) {
      note(`final 帧 seq=${f.seq} 不大于已应用 lastSeq=${state.lastSeq},丢弃`);
      return { state: { ...state, warnings }, snapshot: null, accepted: false, resynced: false };
    }
    if (f.seq !== state.lastSeq + 1) note(`final 帧 seq=${f.seq} 非连续(期望 ${state.lastSeq + 1}),按全量终稿兜底收口`);
    const next: OutputFoldState = { doc: f.doc, lastSeq: f.seq, synced: true, done: true, warnings };
    return { state: next, snapshot: f.doc, accepted: true, resynced: true };
  }

  if (f.t === "update") {
    if (f.seq <= state.lastSeq) {
      note(`update 帧 seq=${f.seq} 不大于已应用 lastSeq=${state.lastSeq}(重复/乱序),丢弃`);
      return { state: { ...state, warnings }, snapshot: null, accepted: false, resynced: false };
    }
    if (f.seq !== state.lastSeq + 1) note(`update 快照 seq=${f.seq} 跳过 ${f.seq - state.lastSeq - 1} 帧,以快照重同步`);
    const next: OutputFoldState = { doc: f.doc, lastSeq: f.seq, synced: true, done: false, warnings };
    return { state: next, snapshot: f.doc, accepted: true, resynced: true };
  }

  // delta:只在前述状态连续时 apply;断号丢弃等下一快照。
  if (state.lastSeq < 0) {
    note(`未收到 start 帧即收到 delta(seq=${f.seq}),丢弃`);
    return { state: { ...state, synced: false, warnings }, snapshot: null, accepted: false, resynced: false };
  }
  if (f.seq !== state.lastSeq + 1) {
    note(`seq 断号:期望 ${state.lastSeq + 1} 实得 ${f.seq} → 丢弃该 delta,等下一快照重同步`);
    const next: OutputFoldState = { ...state, synced: false, warnings };
    return { state: next, snapshot: null, accepted: false, resynced: false };
  }
  if (!state.doc) {
    note(`暂无文档(lastSeq=${state.lastSeq}),delta seq=${f.seq} 丢弃,等下一快照重同步`);
    const next: OutputFoldState = { ...state, synced: false, warnings };
    return { state: next, snapshot: null, accepted: false, resynced: false };
  }
  const folded = applyDelta(state.doc, f.delta, note);
  const next: OutputFoldState = { doc: folded, lastSeq: f.seq, synced: true, done: false, warnings };
  return { state: next, snapshot: folded, accepted: true, resynced: false };
}

export interface OutputFoldResult extends OutputFoldState {
  /** 所有产出过的快照序列(delta 折叠后的整份文档;渠道只吃快照时逐份喂它) */
  snapshots: OutputDoc[];
}

/** 消费整条帧流(同步或异步可迭代):折叠出快照序列与终态文档。 */
/**
 * 消费整条帧流(同步或异步可迭代):折叠出快照序列与终态文档。
 * 源中途抛错(超时/断流)= 显式错误收口,不往上抛(抛出去=这一轮输出静默丢失);已折叠出的半程内容保留。
 */
export async function foldOutputFrames(
  frames: AsyncIterable<OutputFrame> | Iterable<OutputFrame>,
  opts: { onWarn?: (msg: string) => void; onSnapshot?: (doc: OutputDoc, frame: OutputFrame) => void } = {},
): Promise<OutputFoldResult> {
  const warn = opts.onWarn ?? warnDefault;
  let state = initialOutputFoldState();
  const snapshots: OutputDoc[] = [];
  try {
    for await (const frame of frames as AsyncIterable<OutputFrame>) {
      const out = foldOutputFrame(state, frame, warn);
      state = out.state;
      if (out.snapshot) {
        snapshots.push(out.snapshot);
        opts.onSnapshot?.(out.snapshot, frame);
      }
    }
  } catch (e) {
    const msg = `输出流中断:${String((e as Error)?.message ?? e).slice(0, 120)}`;
    warn(msg);
    state = { ...state, done: true, error: { kind: "stream_error", message: String((e as Error)?.message ?? e).slice(0, 200) } };
  }
  return { ...state, snapshots };
}

// ---- 流式源端(#129):文档 → 增量帧流(源侧收口);消费侧一律经 foldOutputFrame,不另立第二套 delta 语义 ----

/**
 * 把一份**已组装好**的文档摊成增量帧流:`start(seq 0) → delta*(seq 1..n) → final(seq n+1)`。
 * - seq 逐帧 +1;块定位照 `applyDelta` 的 blockId 词表(upsertBlock 建/换块,appendText 续写),不自创 op。
 * - `emptyFirst=true`:先出一帧空文档 start,再逐块 delta 长出来(2..n+1 帧);缺省 false:只 1 帧(final 带全量)。
 * - `chunk`:长 Text 块的摊分粒度(字符),超出即"先建块、再续写";缺省 0=不摊分(1 块 1 帧)。
 * - 终稿帧必带全量(断号时消费侧靠它自愈);带 `error` 的文档改以 `error` 帧收口(错误态不静默)。
 * 折叠回原形:`foldOutputFrames(streamDoc(doc, …))` 的终稿 === doc(缺帧只丢内容,永不改变形状)。
 */
export function streamDoc(doc: OutputDoc, opts: { emptyFirst?: boolean; chunk?: number } = {}): AsyncGenerator<OutputFrame, void, undefined> {
  return assembleDocFrames(doc, opts.emptyFirst === true, Math.max(0, opts.chunk ?? 0));
}

async function* assembleDocFrames(doc: OutputDoc, emptyFirst: boolean, chunk: number): AsyncGenerator<OutputFrame, void, undefined> {
  // #144:context 随信封带到每一帧(脱敏文档不带 = 这里没有它),否则流式折叠出的快照拿不到 footer 原料。
  const envelope = {
    version: doc.version,
    format: doc.format,
    ...(doc.docId ? { docId: doc.docId } : {}),
    ...(doc.sessionKey ? { sessionKey: doc.sessionKey } : {}),
    ...(doc.context ? { context: doc.context } : {}),
  };
  const chunked = (b: OutputBlock): b is Extract<OutputBlock, { type: "Text" }> => b.type === "Text" && chunk > 0 && b.text.length > chunk;
  const frames: OutputFrame[] = emptyFirst ? [{ t: "start", seq: 0, doc: { ...envelope, blocks: [] } }] : [];
  let seq = emptyFirst ? 1 : 0;
  for (const b of doc.blocks) {
    if (chunked(b)) {
      frames.push({ t: "delta", seq: seq++, delta: { op: "upsertBlock", block: { ...b, text: b.text.slice(0, chunk) } } });
      for (let at = chunk; at < b.text.length; at += chunk) {
        frames.push({ t: "delta", seq: seq++, delta: { op: "appendText", blockId: b.id, text: b.text.slice(at, at + chunk) } });
      }
    } else {
      frames.push({ t: "delta", seq: seq++, delta: { op: "upsertBlock", block: b } });
    }
  }
  // 带错误态的文档以 error 帧收口(不再补 final);其余以 final 帧带全量终稿兜底收口。
  frames.push(doc.error ? { t: "error", seq, error: doc.error } : { t: "final", seq, doc: doc });
  for (const f of frames) yield f;
}

/** OutputDoc → 纯文本(delta 已折叠的整份文档渲染;不丢错误态,不静默)。 */
export function OutputDocToText(doc: OutputDoc): string {
  const parts: string[] = [];
  for (const b of doc.blocks) {
    switch (b.type) {
      case "Text":
        parts.push(b.text);
        break;
      case "Table": {
        const lines: string[] = [];
        if (b.caption) lines.push(b.caption);
        lines.push(b.columns.join(" | "));
        lines.push(b.columns.map(() => "---").join(" | "));
        for (const r of b.rows) lines.push(r.join(" | "));
        parts.push(lines.join("\n"));
        break;
      }
      case "KeyValue": {
        const lines: string[] = [];
        if (b.title) lines.push(b.title);
        for (const it of b.items) lines.push(`${it.label ?? it.key}: ${it.value}`);
        parts.push(lines.join("\n"));
        break;
      }
      case "ToolTrace": {
        parts.push(b.entries.map((e) => `${e.ok ? "✓" : "✗"} ${e.tool}${e.durationMs === null ? "" : ` (${e.durationMs}ms)`}`).join("\n"));
        break;
      }
      case "FourLine":
        parts.push([`卡点: ${b.lines.blocker}`, `已尝试: ${b.lines.tried}`, `推荐动作: ${b.lines.suggested}`, `需要你提供: ${b.lines.need}`].join("\n"));
        break;
      case "Approval": {
        const lines: string[] = [];
        if (b.title) lines.push(b.title);
        lines.push(b.text);
        lines.push(b.actions.map((a) => `[${a.label}](${a.actionId})`).join(" / "));
        parts.push(lines.join("\n"));
        break;
      }
      case "Form": {
        const lines: string[] = [];
        if (b.title) lines.push(b.title);
        for (const f of b.fields) lines.push(`- ${f.label}${f.required ? "*" : ""}(${f.kind}${f.options?.length ? `: ${f.options.join("/")}` : ""})`);
        lines.push(`[${b.submitLabel ?? "提交"}]`);
        parts.push(lines.join("\n"));
        break;
      }
      case "Divider":
        parts.push("———");
        break;
    }
  }
  // #282:产物引用是**交付内容的一部分**,不是元数据 ⇒ 降级到纯文本时也要渲染出来,不静默丢弃。
  // 这里只渲染、不判可见性(判定在投递前,走 auditArtifactLinks);在渲染器里再写一份 scope 比较 = 第二套真源。
  if (doc.refs?.length) parts.push(`产物(${doc.refs.length}): ${doc.refs.map((r) => `${r.artifactRef}${r.sha256 ? `@${r.sha256.slice(0, 12)}` : "(未校验摘要)"}${r.scope ? `[${r.scope}]` : "[不公开]"}`).join(" · ")}`);
  if (doc.error) parts.push(`错误(${doc.error.kind}): ${doc.error.message}`);
  return parts.join("\n\n");
}

// ---- #128/#129 地基:渠道能力位(stream/formats/callbacks)+ 流式投递选择(#130 显式降级前的位置) ----

/** 渠道输出能力声明:stream=消费流式帧;formats=支持的 format id(缺省/["*"]=不限);callbacks=交互回调(#131)。 */
export const ChannelCapabilitiesSchema = z
  .object({
    stream: z.boolean().optional().describe("渠道是否消费流式帧(stream 契约,#128)"),
    formats: z.array(z.string()).optional().describe('渠道支持的 format id 列表;缺省或 ["*"] = 不限(全部可用)'),
    callbacks: z.boolean().optional().describe("渠道是否回报交互动作回调(#131)"),
  })
  .describe("渠道输出能力声明(ChannelCapabilities):选格式/选流式/降级的依据");
export type ChannelCapabilities = z.infer<typeof ChannelCapabilitiesSchema>;

/** 能力位 → 该渠道可用的 format 列表(capabilities.formats 的真实消费口;未声明或 "*" = 全部)。 */
export function formatsForCapabilities(capabilities?: ChannelCapabilities, registry: OutputFormatRegistry = REGISTRY): OutputFormatSpec[] {
  const all = registry.list();
  const list = capabilities?.formats;
  if (!list || list.length === 0 || list.includes("*")) return all;
  return all.filter((s) => list.includes(s.id));
}

/** 单 format 是否落在渠道能力内(capabilities.formats 声明了就按它收窄;缺省=放行)。 */
export function channelSupportsFormat(capabilities: ChannelCapabilities | undefined, formatId: string): boolean {
  const list = capabilities?.formats;
  if (!list || list.length === 0 || list.includes("*")) return true;
  return list.includes(formatId);
}

/** #128 渠道输出结构形(send 必注册,stream? 可选,capabilities? 声明能力;核心不依赖插件包,按结构匹配)。 */
export interface OutputChannel {
  send(target: string, output: OutputDoc | string, opts?: { sessionKey?: string }): Promise<void>;
  /** 实时面(可选,#128/#129):只吃**整份快照**——核心逐帧折叠 + 按 coalesceMs 合并成最新一份,绝不逐 delta 直发;
   *  仅 capabilities.stream === true 且实现本方法时投递才走它(单看其一都不放行)。 */
  stream?(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string }): Promise<void>;
  capabilities?: ChannelCapabilities;
}

/** 渠道是否真的能走流式:能力位声明 stream=true 且 stream 方法在位(单看其一都不放行,fail-closed)。 */
export function canStreamOutput(channel: Pick<OutputChannel, "stream" | "capabilities">): boolean {
  return channel.capabilities?.stream === true && typeof channel.stream === "function";
}

// ---- G3 投递语义分层(#129/#130 地基) ----
// 帧(delta / update 快照)= best-effort/ephemeral:不重试、可丢,丢了等下一快照/final 自愈;
// final = durable:复用既有 deliver_report 效果 + effects.once_key(`deliver:<ticketId>:<assignmentId>`,同引擎终态回推键),
// 走既有 effects 队列 at-least-once + 唯一索引幂等;绝不新造 ledger 幂等键。

/** 最小效果队列形(Engine.addEffect 的结构子集;core 不依赖 Engine 实例)。 */
export interface OutputEffectQueue {
  addEffect(kind: string, payload: unknown, onceKey?: string): { effectId: number; deduped: boolean };
}

/** 终稿 durable 收口元(调用方给与已有票据/派遣身份,once_key 由既有约定派生)。 */
export interface OutputDurableClose {
  queue: OutputEffectQueue;
  ticketId: string;
  assignmentId: string;
}

export interface DurableFinalResult {
  effectId: number;
  deduped: boolean;
  onceKey: string;
}

/**
 * 终稿 durable 收口(final 帧/终态整份文档):复用既有 `deliver_report` 效果 + once_key
 * `deliver:<ticketId>:<assignmentId>`(与 engine.ts 派发终态回推同键;effects.once_key 唯一索引兜底,重放/重复只一行)。
 */
export function recordFinalOutput(queue: OutputEffectQueue, input: { ticketId: string; assignmentId: string }): DurableFinalResult {
  if (!input.ticketId || !input.assignmentId) throw new Error("recordFinalOutput: ticketId/assignmentId 必填(once_key 要素缺失,拒绝入队)");
  const onceKey = `deliver:${input.ticketId}:${input.assignmentId}`;
  const r = queue.addEffect("deliver_report", { ticketId: input.ticketId, assignmentId: input.assignmentId }, onceKey);
  return { effectId: r.effectId, deduped: r.deduped, onceKey };
}

/** 帧流观察者(不消费/不改帧):合法 final 帧先触发 onFinal(落 durable)再透传;非法帧告警后原样透传(不触发 durable)。 */
export async function* observeFinalFrames(
  frames: AsyncIterable<OutputFrame>,
  onFinal: (doc: OutputDoc, frame: OutputFrame) => void,
  onWarn: (msg: string) => void = warnDefault,
): AsyncIterable<OutputFrame> {
  for await (const frame of frames) {
    const parsed = OutputFrameSchema.safeParse(frame);
    if (!parsed.success) onWarn(`observeFinalFrames: 非法帧不触发 durable 收口(${parsed.error.issues[0]?.message ?? "schema 不通过"}),原样透传`);
    else if (parsed.data.t === "final") onFinal(parsed.data.doc, parsed.data);
    yield frame;
  }
}

/**
 * 帧流中止缝(#129:stream 生命周期跨 plugin reload 可 abort → AsyncIterator.return):
 * 返回带 `abort()` 的帧流;abort/return 都会向源调用 `return()` 并让后续 next() 立即 done。
 */
export interface AbortableFrameStream extends AsyncIterable<OutputFrame> {
  abort(): void;
  readonly aborted: boolean;
}

export function abortableOutputFrames(source: AsyncIterable<OutputFrame>): AbortableFrameStream {
  const it = source[Symbol.asyncIterator]();
  let aborted = false;
  let closed = false;
  const closeSource = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await it.return?.();
    } catch {
      /* 源收尾异常不阻断 abort(丢弃即弃;ephemeral 帧可丢) */
    }
  };
  return {
    get aborted() {
      return aborted;
    },
    abort() {
      aborted = true;
      void closeSource();
    },
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<OutputFrame>> {
          if (aborted) return { done: true, value: undefined };
          const r = await it.next();
          if (aborted || r.done) return { done: true, value: undefined };
          return r;
        },
        async return(): Promise<IteratorResult<OutputFrame>> {
          aborted = true;
          await closeSource();
          return { done: true, value: undefined };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  };
}

/**
 * 可推帧队列(#135 G1 源端接流):生产者 push 帧 / close 收口,消费者按 AsyncIterable<OutputFrame> 消费
 * (交给 core `deliverOutput` 折叠,或直接喂 channel 流式面)。背压=不阻塞(帧 best-effort/ephemeral,
 * 丢了等下一快照/final 自愈);close/return 后 next() 一律 done(无悬挂)。
 */
export class OutputFrameQueue implements AsyncIterable<OutputFrame> {
  private readonly buf: OutputFrame[] = [];
  private waiter: ((r: IteratorResult<OutputFrame>) => void) | null = null;
  private closed = false;

  push(frame: OutputFrame): void {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ done: false, value: frame });
    } else {
      this.buf.push(frame);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ done: true, value: undefined });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<OutputFrame> {
    return {
      next: (): Promise<IteratorResult<OutputFrame>> => {
        const f = this.buf.shift();
        if (f !== undefined) return Promise.resolve({ done: false, value: f });
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        const { promise, resolve } = Promise.withResolvers<IteratorResult<OutputFrame>>();
        this.waiter = resolve;
        return promise;
      },
      return: (): Promise<IteratorResult<OutputFrame>> => {
        this.close();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}

/** 429/限流回执感知:从错误对象读 retry_after(秒)或 retryAfterMs(毫秒);读不出=undefined。 */
export function outputRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  if ("retryAfterMs" in error && typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)) return Math.max(0, error.retryAfterMs);
  if ("retry_after" in error) {
    const raw = error.retry_after;
    const sec = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  }
  return undefined;
}

export interface SnapshotCoalescerOptions {
  /** 最小发送节拍(ms):两次 take 之间至少间隔;缺省 0(不节流) */
  minGapMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * latest-snapshot coalescing(积压只留最新快照):单槽信箱——put 覆盖旧槽(中间快照直接丢弃,只累计 coalesced 计数),
 * take 取走槽里最新一份(节拍/429 退避期间继续收新快照,取到的是最新那份)。只用于只吃快照的渠道;
 * 不重试(ephemeral):发送失败=丢,等下一快照或 final 自愈。
 */
export class OutputSnapshotCoalescer {
  private latest: OutputDoc | null = null;
  private nextAt = 0;
  private backoffUntil = 0;
  private coalescedCount = 0;
  private readonly minGapMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: SnapshotCoalescerOptions = {}) {
    this.minGapMs = Math.max(0, opts.minGapMs ?? 0);
    this.now = opts.now ?? Date.now;
    this.sleep =
      opts.sleep ??
      ((ms) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, ms);
        return promise;
      });
  }

  /** 积压里被新快照覆盖掉(丢弃)的旧快照数 */
  get coalesced(): number {
    return this.coalescedCount;
  }

  get pending(): boolean {
    return this.latest !== null;
  }

  /** 入槽:覆盖旧快照(积压只留最新) */
  put(doc: OutputDoc): void {
    if (this.latest !== null) this.coalescedCount++;
    this.latest = doc;
  }

  /** 429/限流回执:推迟下个可取窗口(retry_after 感知;只推迟不提前) */
  noteRetryAfter(ms: number): void {
    const until = this.now() + Math.max(0, ms);
    if (until > this.backoffUntil) this.backoffUntil = until;
  }

  /** 取下一份可发的最新快照:无积压=null;节拍/退避窗口未到先等够(期间 put 覆盖只留最新) */
  async take(): Promise<OutputDoc | null> {
    if (this.latest === null) return null;
    const wait = Math.max(this.nextAt, this.backoffUntil) - this.now();
    if (wait > 0) await this.sleep(wait);
    const doc = this.latest;
    this.latest = null;
    this.nextAt = this.now() + this.minGapMs;
    return doc;
  }

  /** 排空到 sink:每次只发槽里最新一份;sink 抛错=丢帧(不重试)+ 若错误带 retry_after 则记退避并停止本轮。 */
  async drain(sink: (doc: OutputDoc) => Promise<void>, onWarn: (msg: string) => void = warnDefault): Promise<{ sent: number; coalesced: number }> {
    let sent = 0;
    for (;;) {
      const doc = await this.take();
      if (doc === null) break;
      try {
        await sink(doc);
        sent++;
      } catch (e) {
        const retryMs = outputRetryAfterMs(e);
        if (retryMs !== undefined) this.noteRetryAfter(retryMs);
        onWarn(`快照发送失败(ephemeral 不重试,等下一快照/final 自愈):${String((e as Error)?.message ?? e).slice(0, 80)}`);
        break;
      }
    }
    return { sent, coalesced: this.coalescedCount };
  }
}

export interface DeliverResult {
  mode: "stream" | "send";
  /** 实投给渠道的内容:send=折叠后的整份文档;stream=合并后**实投的最后一份快照**(没产出快照=null) */
  doc: OutputDoc | null;
  /** 实投的快照序列(stream 模式=合并后真投出去的那几份;send 模式=折叠出的快照序列) */
  snapshots: OutputDoc[];
  /** 被合并丢弃的中间快照数(积压只留最新) */
  coalesced: number;
  /** 降级原因(显式非静默;落事件由调用方负责):源不是流式但渠道能流式=no-stream-source;帧流+渠道不能流式=channel-no-stream;帧流以 error 收口=stream-error */
  degraded?: "no-stream-source" | "channel-no-stream" | "stream-error";
  /** 折叠过程告警 */
  warnings: string[];
  /** 终稿 durable 收口结果(调用方给了 durable 且到达合法 final/终稿时填;once_key 幂等) */
  durableFinal?: DurableFinalResult | null;
  /** 帧流中止句柄(跨 plugin reload 主动 abort → AsyncIterator.return;非帧源不提供) */
  abort?: () => void;
  /** 折叠失步(断号丢弃后到收口都没再对齐):真机据此回落整份快照,不信任残缺形 */
  desynced: boolean;
}

/**
 * 投递选择(#129 帧折叠 → 快照 / #128 stream 通道的真实调用路径;@cospi/channel 的适配器实现经此收口):
 * - 单份 OutputDoc → 校验后 `send`(源侧本来就没有流式;渠道能流式则记 `no-stream-source`);
 * - 帧流 → 核心先**逐帧折叠**成快照序列(seq 连续才 apply;断号丢弃并置失步,失步到收口即回落整份 send);
 * - 渠道 `capabilities.stream === true` 且 `stream` 在位 → `stream(target, snapshots)`:按 `coalesceMs`(缺省 500ms)
 *   节拍只投**最新一份整份快照**——积压被覆盖的中间快照丢弃,绝不逐 delta 直发;
 * - 其余 → `send(target, 整份文档)`(显式降级理由 `channel-no-stream`)。
 * 三种落点全非静默:`degraded` 必取到值(no-stream-source / channel-no-stream / stream-error),落事件由调用方负责。
 * 传 `durable` 时:final 帧(或整份终稿)额外经 recordFinalOutput 入既有 effects 队列(once_key 幂等,重放不重复)。
 */
export async function deliverOutput(
  channel: OutputChannel,
  target: string,
  source: OutputDoc | AsyncIterable<OutputFrame>,
  opts: { sessionKey?: string; onWarn?: (msg: string) => void; durable?: OutputDurableClose; coalesceMs?: number } = {},
): Promise<DeliverResult> {
  const warnings: string[] = [];
  const warn = (msg: string): void => {
    warnings.push(msg);
    opts.onWarn?.(msg);
  };
  const sendOpts = opts.sessionKey !== undefined ? { sessionKey: opts.sessionKey } : undefined;
  let durableFinal: DurableFinalResult | null = null;
  const closeDurable = (): void => {
    if (opts.durable && durableFinal === null) {
      try {
        durableFinal = recordFinalOutput(opts.durable.queue, opts.durable);
      } catch (e) {
        // once_key 要素缺失等:显式可行动报错,不静默吞(调用方传错配置)
        warn(`final durable 收口失败:${String((e as Error)?.message ?? e)}`);
      }
    }
  };
  const streamCap = canStreamOutput(channel);
  // ---- 整份文档/纯文本源:源侧没有流式可言 → 整份 send(渠道能流式也记 no-stream-source,不做假的流式)----
  if (!isAsyncIterable(source)) {
    const check = OutputDocSchema.safeParse(source as OutputDoc);
    if (!check.success) throw new Error(`输出文档非法,拒绝投递(${check.error.issues[0]?.path.join(".") ?? ""}: ${check.error.issues[0]?.message ?? "schema 不通过"})`);
    const doc = check.data;
    await channel.send(target, doc, sendOpts);
    closeDurable(); // 整份文档本身就是终稿:durable 当场收口
    return { mode: "send", doc, snapshots: [doc], coalesced: 0, degraded: doc.error ? "stream-error" : streamCap ? "no-stream-source" : undefined, warnings, durableFinal, desynced: false };
  }
  const frames = abortableOutputFrames(source);
  const abort = (): void => frames.abort();
  // ---- 渠道不能消费快照(无 stream / caps.stream 未声明 / scope 或 format 不匹配)→ 折叠成整份文档走 send ----
  if (!streamCap || !channel.stream) {
    const folded = await foldOutputFrames(frames, {
      onWarn: warn,
      onSnapshot: (_doc, frame) => {
        if (frame.t === "final" || frame.t === "error") closeDurable();
      },
    });
    const doc = folded.error ? withError(folded.doc, folded.error, opts.sessionKey) : folded.doc;
    if (!doc) throw new Error("帧流未产出可投递的 OutputDoc(缺快照/终稿),拒绝静默丢输出");
    await channel.send(target, doc, sendOpts);
    return {
      mode: "send",
      doc,
      snapshots: folded.snapshots,
      coalesced: 0,
      degraded: folded.error || !folded.synced ? "stream-error" : "channel-no-stream",
      warnings,
      durableFinal,
      abort,
      desynced: !folded.synced,
    };
  }
  // ---- 流式面(懒折叠 + 节拍合并):逐帧 applyDelta(reducer),断号 delta 丢弃、等下一快照重同步;
  //      每次只交出**最新一份整份快照**(500ms 节拍内新快照覆盖旧快照),绝不逐 delta 直发。
  //      终稿证据只在终稿真被交付后才落 durable:渠道提前 return 的半条流不留下"已完整送达"的证据。
  const pump = new OutputSnapshotCoalescer({ minGapMs: Math.max(0, opts.coalesceMs ?? 500) });
  let state = initialOutputFoldState();
  let delivered: OutputDoc | null = null;
  let latest: OutputDoc | null = null;
  async function* pacedSnapshots(): AsyncGenerator<OutputDoc> {
    try {
      for await (const frame of frames) {
        const out = foldOutputFrame(state, frame, warn);
        state = out.state;
        if (out.snapshot) {
          latest = out.snapshot;
          pump.put(out.snapshot);
        }
        if (pump.pending && out.state.done && !out.state.error) {
          // 终稿帧:交出槽里最新一份(已被覆盖的中间快照不投),收口后不再有帧。
          const doc = await pump.take();
          if (doc) {
            delivered = doc;
            yield doc;
          }
        }
        if (state.done) break;
      }
    } catch (e) {
      // 源中途抛错(超时/断流)= 显式错误收口,不往上抛(抛出去=这一轮输出静默丢失)。
      const msg = String((e as Error)?.message ?? e).slice(0, 200);
      warn(`输出流中断:${msg.slice(0, 120)}`);
      state = { ...state, done: true, error: { kind: "stream_error", message: msg } };
    }
    // 收口:错误帧只投一份 error 形态(半程内容并入它);正常终稿补最后一份(若节拍期间一直被覆盖就只剩它)。
    if (!state.error) {
      const tail = await pump.take();
      if (tail) {
        delivered = tail;
        yield tail;
      }
    } else {
      delivered = withError(latest, state.error, opts.sessionKey);
      yield delivered;
    }
    if (state.done || state.error) closeDurable();
  }
  await channel.stream(target, pacedSnapshots(), sendOpts);
  const errored = state.error !== undefined;
  // 渠道没收完就返回(半条流)= 流被中断:同样算流式中途失败,非静默。
  const incomplete = !state.done && !errored;
  return {
    mode: "stream",
    doc: delivered,
    snapshots: delivered ? [delivered] : [],
    coalesced: pump.coalesced,
    degraded: errored || incomplete ? "stream-error" : undefined,
    warnings,
    durableFinal,
    abort,
    desynced: incomplete || (state.done && !state.synced),
  };
}

/** 错误形态收口(#130 ③):半程内容(若有)保留 + 显式错误正文(既不是空卡,也不是静默丢弃)。 */
function withError(doc: OutputDoc | null, err: OutputErrorBody, sessionKey: string | undefined): OutputDoc {
  const base: OutputDoc = doc ?? { version: OUTPUT_PROTOCOL_VERSION, format: "brief", blocks: [], final: true, ...(sessionKey ? { sessionKey } : {}) };
  return {
    ...base,
    blocks: [...base.blocks, { type: "Text", id: "stream-error", text: `执行出错(${err.kind}): ${err.message}` }],
    error: err,
    final: true,
  };
}

/** 异步可迭代守卫(帧源 vs 单份文档判别)。 */
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === "function";
}

// ---- 工程输出偏好:config/output.json(键 "*" 为通配缺省,精确渠道名覆盖;fail-closed) ----
// 命名/正交纪律(G4):输出侧只叫 format / spec(specId);`scene` 是路由/预算主体(#122–#125),与 format 正交——
// scene 的 format? 字段可选、默认空=渠道自选,scene 不参与本处的 format 选择。

const OutputChannelConfigSchema = z
  .object({
    format: z
      .string()
      .describe("该渠道缺省输出 format(须在注册表内:内置 report/approval/brief 或插件 <plugin>:<id>)")
      .regex(OUTPUT_FORMAT_ID_RE),
    capabilities: ChannelCapabilitiesSchema.optional().describe("该渠道能力位缺省(工程配置兜底;渠道代码声明优先见 #128)"),
  })
  .describe("渠道输出偏好");

export const OutputConfigSchema = z
  .object({
    version: z.literal(OUTPUT_PROTOCOL_VERSION).describe("配置版本(当前恒为 1)"),
    channels: z.record(z.string(), OutputChannelConfigSchema).describe('渠道 → 输出偏好;键 "*" 为通配缺省,精确渠道名覆盖'),
  })
  .describe("输出契约配置(config/output.json)");
export type OutputConfig = z.infer<typeof OutputConfigSchema>;

export const DEFAULT_OUTPUT_CONFIG: OutputConfig = { version: OUTPUT_PROTOCOL_VERSION, channels: { "*": { format: "report" } } };

/** 解析 config/output.json 原文:缺失/null → 出厂默认(通配 report);非法 JSON/schema/未注册 format → 抛(fail-closed)。 */
export function parseOutputConfig(text: string | null, registry: OutputFormatRegistry = REGISTRY): OutputConfig {
  if (text === null || text.trim() === "") return { version: OUTPUT_PROTOCOL_VERSION, channels: { "*": { ...DEFAULT_OUTPUT_CONFIG.channels["*"]! } } };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("config/output.json 非法:不是合法 JSON(输出策略 fail-closed,不静默兜底)");
  }
  const parsed = OutputConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`config/output.json 非法:${issue?.path.join(".") || "根"} ${issue?.message ?? "schema 不通过"}`);
  }
  for (const [ch, entry] of Object.entries(parsed.data.channels)) {
    if (!registry.has(entry.format)) throw new Error(`config/output.json 非法:渠道 "${ch}" 引用未注册 format "${entry.format}"(fail-closed)`);
  }
  return parsed.data;
}

/** 按渠道解析生效偏好:精确渠道名覆盖通配 "*",capabilities 浅合并(精确覆盖通配)。 */
export function resolveChannelOutput(config: OutputConfig, channel: string): { format: string; capabilities: ChannelCapabilities | undefined } {
  const wild = config.channels["*"];
  const own = config.channels[channel];
  const format = own?.format ?? wild?.format ?? DEFAULT_OUTPUT_CONFIG.channels["*"]!.format;
  const merged = { ...(wild?.capabilities ?? {}), ...(own?.capabilities ?? {}) };
  return { format, capabilities: Object.keys(merged).length ? merged : undefined };
}
