// issue#74 Web 标准装配面:chat 路由 Request → Response(零 node:http)——Node 侧由 server.ts 薄包装。
// 语义不变:转发 OpenAI/Anthropic 形上游、计量收口(LedgerRecord)、日预算硬顶/并发闸、凭据载荷拒发、SSE 流式。
import { randomUUID } from "node:crypto";
import { APICallError, generateText, streamText, type LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { payloadLeakNames, isSharedTicket, principalOf, type LedgerRecord, type SecretVault } from "@cospi/core";
import type { AliasConfig, GwConfig } from "./config.ts";
import { mapFinishReason, toModelMessages, toOpenAiUsage, toToolChoice, toToolSet, type OpenAiUsageJson } from "./translate.ts";

export interface Attribution {
  user?: string;
  channel?: string;
  /** issue#321 票面主体①整条三段串(调用方给;给不出 = null,不从前两段反推)。 */
  trigger?: string;
  /** issue#321 票面主体②「为谁做」= person id。 */
  consumer?: string;
  purpose?: string;
  ticket?: string;
  assignment?: string;
  /** issue#123:派发侧解析出的场景名(route.selected 同源);显式覆盖又无场景归因时记 "bypass"。 */
  scene?: string;
  /** issue#125:派发侧候选链(routing="order" 有序候选;首跳=本次 model,后续跳为降级候选)。 */
  chain?: string[];
}

export interface ChatDeps {
  config: GwConfig;
  recordLedger: (rec: LedgerRecord) => void;
  /** issue#124 场景帽执法:该场景今日累计 settled 花费(元;本地零点日界)。给了才可能触发场景 hard 429。 */
  sceneDayCost?: (scene: string) => number;
  /** issue#124 场景预算帽查表(scene.budget 优先;未配回退同名 principal 的 hard_cny/soft_cny 兼容预算;无场景/未配=undefined)。 */
  sceneBudgetOf?: (scene: string, user?: string | null) => { hard_cny?: number | null; soft_cny?: number | null } | undefined;
  /** M12 票级硬顶:传票 id,超限返回拒因(429),未超返回 null。 */
  ticketOverBudget?: (ticket: string) => string | null;
  /** issue#31 预算主体:worker 票面的可信任务上下文(token 绑定 assignment→ticket→归属人);缺省=无绑定不认自报。 */
  accounteeOf?: (assignmentId: string) => { user: string; ticket: string } | undefined;
  /** issue#125/#101 §7:alias 的 key 健康失效(env 标 invalid)→ true=该候选直接跳过;缺省=全部健康。 */
  aliasInvalid?: (aliasKey: string) => boolean;
  /**
   * issue#41:已知凭据名单。给了就在发往上游前扫一遍完整载荷(消息、指令、工具参数与
   * 嵌套字符串),命中即拒发——密钥不该顺着请求体出网。不给=不扫(存量零变化)。
   */
  vault?: SecretVault;
}

const modelCache = new Map<string, LanguageModel>();

function modelFor(key: string, alias: AliasConfig): LanguageModel {
  const ck = `${alias.provider ?? "openai-compatible"}|${alias.base}|${alias.key}|${alias.model}`;
  let model = modelCache.get(ck);
  if (!model) {
    model = alias.provider === "anthropic"
      ? createAnthropic({ apiKey: alias.key, ...(alias.base ? { baseURL: alias.base } : {}) })(alias.model)
      : createOpenAICompatible({ name: `gw-${key}`, baseURL: alias.base, apiKey: alias.key, includeUsage: true })(alias.model);
    modelCache.set(ck, model);
  }
  return model;
}

function parseAttribution(header: string | undefined): Attribution {
  if (!header) return {};
  try {
    const raw: unknown = JSON.parse(header);
    if (!raw || typeof raw !== "object") return {};
    const o = raw as Record<string, unknown>;
    const out: Attribution = {};
    for (const k of ["user", "channel", "purpose", "ticket", "assignment", "scene", "trigger", "consumer"] as const) {
      if (typeof o[k] === "string") out[k] = o[k] as string;
    }
    if (Array.isArray(o.chain)) out.chain = o.chain.filter((x): x is string => typeof x === "string").slice(0, 16);
    return out;
  } catch {
    return {};
  }
}

function baseLedger(alias: AliasConfig, attr: Attribution, gwId: string, started: number, modelId: string): LedgerRecord {
  return {
    gw_request_id: gwId,
    ts: new Date().toISOString(),
    trigger: attr.trigger ?? null,
    identity: attr.user ?? null,
    consumer: attr.consumer ?? null,
    purpose: attr.purpose ?? null,
    ticket: attr.ticket ?? null,
    assignment: attr.assignment ?? null,
    provider: alias.provider ?? "openai-compatible",
    model_id: modelId,
    model_class: alias.class,
    tokens_in: null,
    tokens_out: null,
    cache_read: null,
    reasoning: null,
    transport: alias.transport,
    status: "ok",
    latency_ms: Math.round(performance.now() - started),
    http_status: null,
    cost: 0,
    scene: attr.scene ?? null,
  };
}

function costOf(alias: AliasConfig, usage: OpenAiUsageJson | null): number {
  if (!usage) return 0;
  return (alias.cost_per_1k_in ?? 0) * (usage.prompt_tokens / 1000)
    + (alias.cost_per_1k_out ?? 0) * (usage.completion_tokens / 1000);
}

function fillUsage(rec: LedgerRecord, usage: OpenAiUsageJson | null, alias: AliasConfig): void {
  if (!usage) {
    rec.status = "ok_no_usage";
    return;
  }
  rec.tokens_in = usage.prompt_tokens;
  rec.tokens_out = usage.completion_tokens;
  rec.cache_read = usage.prompt_tokens_details.cached_tokens;
  rec.reasoning = usage.completion_tokens_details.reasoning_tokens;
  rec.cost = costOf(alias, usage);
}

const ENCODER = new TextEncoder();

/** SSE 帧写入(Response 流写端):客户端断开=写失败静默,上游由 req.signal 收口中止。 */
function sse(writer: WritableStreamDefaultWriter<Uint8Array>, obj: unknown): void {
  void writer.write(ENCODER.encode(`data: ${JSON.stringify(obj)}\n\n`)).catch(() => {});
}

const numOpt = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

/** issue#31(c) 在途计数(单网关进程内即全集):预算并发闸的预留口径。 */
const inflight = new Map<string, number>();

/** issue#31(c) 单笔预留估计(保守):输入 ≤ 每字符 1 token、输出按请求上界(max_tokens ?? 8192),各按出价折元。 */
function estCallCny(alias: AliasConfig, body: Record<string, unknown>): number {
  const maxOut = numOpt(body.max_tokens) ?? 8192;
  const msgs = body.messages;
  const chars = Array.isArray(msgs) ? JSON.stringify(msgs).length : 0;
  return (chars / 1000) * (alias.cost_per_1k_in ?? 0) + (maxOut / 1000) * (alias.cost_per_1k_out ?? 0);
}

export function chatRoute(deps: ChatDeps) {
  return (req: Request, bodyBuf: Uint8Array): Promise<Response> => {
    const started = performance.now();
    const gwId = `gw_${randomUUID().slice(0, 12)}`;
    return runChat(deps, bodyBuf, gwId, started, req);
  };
}

async function runChat(deps: ChatDeps, bodyBuf: Uint8Array, gwId: string, started: number, req: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(new TextDecoder().decode(bodyBuf));
    if (!raw || typeof raw !== "object") throw new Error("body not an object");
    body = raw as Record<string, unknown>;
  } catch {
    return sendError(400, "invalid JSON body");
  }
  const attr = parseAttribution(req.headers.get("x-mastrap-attribution") ?? undefined);
  // M9:具名票=已验证归因(自报 header 作废);legacy 共享票维持自报,存量零变化。硬预算在派单前执法。
  // issue#31:worker 票面的预算主体从 token 绑定的可信任务上下文派生(assignment→ticket→归属人),
  // COSPI_ATTR 自报换不了账——header 里的 user/ticket/assignment 一概不采信。
  const principal = principalOf(req);
  if (principal && !isSharedTicket(req) && principal.scope === "worker") {
    const bound = principal.assignment ? deps.accounteeOf?.(principal.assignment) : undefined;
    attr.user = bound?.user ?? principal.user;
    attr.ticket = bound?.ticket;
    attr.assignment = principal.assignment;
  } else if (principal && !isSharedTicket(req)) {
    attr.user = principal.user;
  }
  const aliasKey = typeof body.model === "string" && deps.config.aliases[body.model] ? body.model : deps.config.default_alias;
  const alias = deps.config.aliases[aliasKey];
  if (!alias) return sendError(404, `no alias configured for model "${String(body.model)}"`);
  // issue#123 方案4 定稿(Q4=A):显式 body.model 命中 alias 且 ≠ default_alias = 绕组直选(显式覆盖)→ 记 scene="bypass";
  // 派发侧已给出解析出的场景(归因头 scene)时保留它——绕组不绕帽,账仍归属解析场景(场景帽执法归 #124)。
  // 派发侧给了候选链(归因头 chain)时一律以链为准(显式覆盖在派发侧已落成单跳链 [alias]);
  // 无链直连网关且 body.model ≠ default_alias 才按显式覆盖处理(scene="bypass")。
  const explicitAlias = typeof body.model === "string" && body.model !== deps.config.default_alias && !!deps.config.aliases[body.model] && !attr.chain?.length;
  if (explicitAlias && !attr.scene) attr.scene = "bypass";
  // metering choke point: unknown models fall to default alias, never passthrough

  // issue#125 降级链(routing="order" 组内顺序 fallback):无链=单跳;有链按派发侧候选链逐跳。
  // #101 §7 联动:key 健康失效(env 标 invalid)的 alias 直接跳过;全链尽=fail-closed(不静默降级到未声明路径)。
  const rawChain = attr.chain?.length ? attr.chain : [aliasKey];
  const chain = rawChain.filter((k) => !!deps.config.aliases[k] && !deps.aliasInvalid?.(k));
  if (chain.length === 0) {
    return sendError(503, `场景路由无可用候选:${rawChain.join(" → ")}(全部不可用:alias 未配置或 key 健康失效;fail-closed)`);
  }

  // issue#124 预算执法按场景(触发人只记录不拦):帽=场景可选属性 budget;无 scene=不设帽只记账(两本账只认 settled)。
  // 场景帽是硬闸:429 直接收口,不跳次优候选(#125 方案 5)。
  const scene = attr.scene;
  const sceneBudget = scene && deps.sceneBudgetOf ? deps.sceneBudgetOf(scene, attr.user ?? null) : undefined;
  const sceneHard = typeof sceneBudget?.hard_cny === "number" ? sceneBudget.hard_cny : undefined;
  if (scene && sceneHard !== undefined && deps.sceneDayCost) {
    const used = deps.sceneDayCost(scene);
    if (used >= sceneHard) return sendError(429, `场景日预算耗尽:${scene} 已用 ${used.toFixed(4)} ≥ ${sceneHard} 元(本地零点重置)`);
  }
  // M12 票级硬顶:排障票的调用/token 上限在转发前执法(§36 停止条件③,宿主裁决非模型自觉)。
  if (attr.ticket && deps.ticketOverBudget) {
    const over = deps.ticketOverBudget(attr.ticket);
    if (over) return sendError(429, over);
  }
  const run = () => runChain(deps, body, chain, attr, gwId, started, req);

  // issue#31(c)/#124 预算并发闸(按 scene 键控;软预检+落账收口,无成本预留):
  // 预留估计=单笔请求上界,常态收口;唯一放宽=该场景零在途时的最后一笔越顶(串行口径=「最多超一笔」)。
  if (scene && sceneHard !== undefined && deps.sceneDayCost) {
    const settled = deps.sceneDayCost(scene);
    const est = estCallCny(alias, body);
    const key = `scene:${scene}`;
    const inflightN = inflight.get(key) ?? 0;
    if (!(settled + est * (inflightN + 1) <= sceneHard || (settled < sceneHard && inflightN === 0))) {
      return sendError(429, `并发预算闸:场景 ${scene} 在途 ${inflightN} 笔,放行将越顶(已用 ${settled.toFixed(4)} / ${sceneHard} 元)`);
    }
    inflight.set(key, inflightN + 1);
    try {
      return await run();
    } finally {
      const n = (inflight.get(key) ?? 1) - 1;
      if (n <= 0) inflight.delete(key);
      else inflight.set(key, n);
    }
  }
  return run();
}

/**
 * issue#125 组内顺序 fallback:按候选链逐跳尝试,每跳无论成败都经 completeChat 留账(status 区分);
 * 全链尽 = fail-closed 错误卡(逐跳原因,不静默降级到未声明路径)。流式为单跳(响应头已发无法回退)。
 */
async function runChain(deps: ChatDeps, body: Record<string, unknown>, chain: string[], attr: Attribution, gwId: string, started: number, req: Request): Promise<Response> {
  if (body.stream === true || chain.length === 1) {
    const k = chain[0];
    return completeChat(deps, body, deps.config.aliases[k], k, attr, gwId, started, req);
  }
  const trail: string[] = [];
  for (const k of chain) {
    const res = await completeChat(deps, body, deps.config.aliases[k], k, attr, gwId, started, req);
    // 可跳下一跳的失败:上游 5xx / 限流 429 / 认证类 401·402·403;400 等请求错误不跳(重试无意义)。
    const eligible = res.status >= 500 || res.status === 429 || res.status === 401 || res.status === 402 || res.status === 403;
    if (res.status === 200 || !eligible) return res;
    trail.push(`${k}:${res.status}`);
  }
  return sendError(503, `全链尽(fail-closed):候选 ${chain.join(" → ")} 均不可用(${trail.join(", ")})`);
}

async function completeChat(deps: ChatDeps, body: Record<string, unknown>, alias: AliasConfig, aliasKey: string, attr: Attribution, gwId: string, started: number, req: Request): Promise<Response> {
  const { messages, system } = toModelMessages(Array.isArray(body.messages) ? body.messages : []);
  const tools = toToolSet(body.tools);
  const toolChoice = toToolChoice(body.tool_choice, tools !== undefined);
  const streaming = body.stream === true;
  const includeUsage = (body.stream_options as Record<string, unknown> | undefined)?.include_usage === true;

  // 发往上游前扫一遍:载荷里夹着已知凭据=拒发(错误串不含原文)。
  const leaks = deps.vault ? payloadLeakNames(deps.vault, body) : [];
  if (leaks.length > 0) {
    deps.recordLedger({ ...baseLedger(alias, attr, gwId, started, alias.model), status: "redacted" });
    return sendError(400, `request payload contains a known credential (redacted at the gateway): ${leaks.join(",")}`);
  }

  // 客户端断开(换页/取消)=中止上游:Request.signal 由装配侧接线(Node 包装层把 socket close 接到它)。
  const abortSignal = AbortSignal.any([AbortSignal.timeout(streaming ? 600_000 : 300_000), req.signal]);

  const callOptions = {
    model: modelFor(aliasKey, alias),
    messages,
    abortSignal,
    ...(system !== undefined ? { instructions: system } : {}),
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(numOpt(body.temperature) !== undefined ? { temperature: body.temperature as number } : {}),
    ...(numOpt(body.top_p) !== undefined ? { topP: body.top_p as number } : {}),
    ...(numOpt(body.max_tokens) !== undefined ? { maxOutputTokens: body.max_tokens as number } : {}),
    ...(Array.isArray(body.stop) || typeof body.stop === "string"
      ? { stopSequences: Array.isArray(body.stop) ? (body.stop as unknown[]).filter((s): s is string => typeof s === "string") : [body.stop as string] }
      : {}),
  };

  if (!streaming) {
    try {
      const r = await generateText(callOptions);
      const usage = toOpenAiUsage(await Promise.resolve(r.usage));
      const toolCalls = r.toolCalls;
      const rec = baseLedger(alias, attr, gwId, started, alias.model);
      rec.status = "ok";
      rec.http_status = 200;
      fillUsage(rec, usage, alias);
      deps.recordLedger(rec);
      return json(200, {
        id: gwId,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: alias.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: r.text || (toolCalls.length > 0 ? null : ""),
            ...(toolCalls.length > 0
              ? { tool_calls: toolCalls.map((c) => ({ id: c.toolCallId, type: "function", function: { name: c.toolName, arguments: JSON.stringify(c.input ?? {}) } })) }
              : {}),
          },
          finish_reason: mapFinishReason(await Promise.resolve(r.finishReason)),
        }],
        usage,
      }, { "x-gw-request-id": gwId });
    } catch (err) {
      const rec = baseLedger(alias, attr, gwId, started, alias.model);
      let status = 502;
      if (err instanceof APICallError && typeof err.statusCode === "number") {
        status = err.statusCode;
        rec.status = "error_http";
        rec.http_status = err.statusCode;
      } else {
        rec.status = "transport_error";
      }
      deps.recordLedger(rec);
      return sendError(status, String((err as Error)?.message ?? err));
    }
  }

  // 流式:Response 立即返回(可读端=TransformStream),生产端在后台边产边写——与 res.write 语义同形。
  const ts = new TransformStream<Uint8Array, Uint8Array>();
  const writer = ts.writable.getWriter();
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: Record<string, unknown>, finish?: string): unknown => ({
    id: gwId, object: "chat.completion.chunk", created, model: alias.model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  });
  let streamStatus: LedgerRecord["status"] = "ok";
  let streamError: string | null = null;
  let toolIndex = 0;
  sse(writer, chunk({ role: "assistant", content: "" }));
  void (async () => {
    try {
      const result = streamText(callOptions);
      for await (const part of result.stream) {
        if (part.type === "text-delta") sse(writer, chunk({ content: part.text }));
        else if (part.type === "reasoning-delta") sse(writer, chunk({ reasoning_content: part.text }));
        else if (part.type === "tool-call") {
          sse(writer, chunk({
            tool_calls: [{
              index: toolIndex++, id: part.toolCallId, type: "function",
              function: { name: part.toolName, arguments: JSON.stringify(part.input ?? {}) },
            }],
          }));
        } else if (part.type === "error") {
          streamStatus = "stream_error";
          streamError = String(part.error ?? "stream error");
        }
      }
      let usage: OpenAiUsageJson | null = null;
      let finish = "stop";
      try {
        usage = toOpenAiUsage(await result.totalUsage);
        finish = mapFinishReason(await result.finishReason);
      } catch (err) {
        if (streamStatus === "ok") {
          streamStatus = "stream_error";
          streamError = String((err as Error)?.message ?? err);
        }
      }
      if (streamStatus === "ok") {
        sse(writer, chunk({}, finish === "tool_calls" && toolIndex > 0 ? "tool_calls" : finish));
      } else {
        sse(writer, { error: { message: streamError ?? "stream error" } });
      }
      if (usage && includeUsage) {
        sse(writer, { id: gwId, object: "chat.completion.chunk", created, model: alias.model, choices: [], usage });
      }
      const rec = baseLedger(alias, attr, gwId, started, alias.model);
      rec.http_status = 200;
      if (usage) {
        fillUsage(rec, usage, alias);
        rec.status = streamStatus;
      } else {
        rec.status = streamStatus === "ok" ? "ok_no_usage" : streamStatus;
      }
      deps.recordLedger(rec);
    } catch (err) {
      sse(writer, { error: { message: String((err as Error)?.message ?? err) } });
      const rec = baseLedger(alias, attr, gwId, started, alias.model);
      rec.status = "stream_error";
      rec.http_status = 200;
      deps.recordLedger(rec);
    } finally {
      await writer.write(ENCODER.encode("data: [DONE]\n\n")).catch(() => {});
      await writer.close().catch(() => {});
    }
  })();
  return new Response(ts.readable, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-gw-request-id": gwId },
  });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function sendError(status: number, message: string): Response {
  return json(status, { error: { message, type: "gw_error" } });
}
