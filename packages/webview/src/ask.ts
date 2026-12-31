// issue#96 问一问链(§1/§2):问题建票(purpose=analysis,归属提问者)→ 分析数据组装器按提问者
// principal 裁剪 →(越权诉求=结构化拒绝,零模型调用)→ 模型调用(台账 purpose=analysis,
// 谁问的/基于什么数据/花多少 token 全可回溯)→ 结论回贴(=票报告,#86 turn 错误态/报告语义不动)。
// 分权结构性成立:数据面裁剪在组装器收口、发生在进 prompt 之前,模型可见面=提问者可见面。
import type { Engine, Stage } from "@cospi/core";
import { analysisPrompt, assembleAnalysis, formatTrigger, renderAnalysisData, type AnalysisScope } from "@cospi/core";

/** 问一问回包线格式(镜像 packages/webview/ui/src/api.ts 的 AskResult,改一侧两处同步)。 */
export interface AskResult {
  ticket_id: string;
  stage: Stage;
  refused: boolean;
  /** 结论全文(=票报告同文;拒绝=结构化拒绝;失败=#86 错误态一行)。 */
  conclusion: string;
}

export interface AskInput {
  text: string;
  /** 提问者可见面(admin/legacy 全量;普通仅本人)。 */
  scope: AnalysisScope;
  /** 委托人(identity 映射命中才有;票面 person 链路照常)。 */
  person?: string;
  /** 模型网关地址(与面板同进程端口回环)。 */
  gateway: string;
  /** 原请求凭据透传:模型调用以提问者身份过闸——归因/预算同源,记账换不了人。 */
  credentials: { authorization?: string; cookie?: string };
}

/** 模型调用:单轮非流式,记账走网关计量收口(attribution=purpose:analysis+票/派遣,全链可对)。 */
async function callAnalysisModel(engine: Engine, input: AskInput, ticketId: string, assignmentId: string, system: string, prompt: string):
  Promise<{ content: string; tokensIn: number; tokensOut: number }> {
  const res = await fetch(`${input.gateway}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(input.credentials.authorization ? { authorization: input.credentials.authorization } : {}),
      ...(input.credentials.cookie ? { cookie: input.credentials.cookie } : {}),
      "x-mastrap-attribution": JSON.stringify({ user: input.scope.user, channel: "panel", purpose: "analysis", trigger: formatTrigger({ instance: engine.nodeId, lane: "panel", identity: input.scope.user }), consumer: input.person ?? input.scope.user, ticket: ticketId, assignment: assignmentId }),
    },
    body: JSON.stringify({
      model: "analysis",
      messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
      temperature: 0.2,
      max_tokens: 1024,
    }),
  });
  if (!res.ok) throw new Error(`分析模型调用失败:${res.status} ${(await res.text()).slice(0, 200)}`);
  const out = (await res.json()) as { choices?: { message?: { content?: string | null } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  return {
    content: out.choices?.[0]?.message?.content ?? "",
    tokensIn: out.usage?.prompt_tokens ?? 0,
    tokensOut: out.usage?.completion_tokens ?? 0,
  };
}

/** 问一问整链:建票(五词链,归属提问者)→ 组装/拒绝 → 模型作答 → 结论回贴票报告。 */
export async function askQuestion(engine: Engine, input: AskInput): Promise<AskResult> {
  let refused = false;
  const run = await engine.execInline(
    {
      text: input.text,
      // issue#321 面板问一问没有渠道回推目标 ⇒ 不给 replyTo(不虚构一个),身份进 trigger 第三段、为谁做进 consumer。
      trigger: formatTrigger({ instance: engine.nodeId, lane: "panel", identity: input.scope.user }),
      consumer: input.person ?? input.scope.user,
      alias: "analysis",
      kind: "analysis",
    },
    async ({ ticketId, assignmentId }) => {
      const a = assembleAnalysis(engine, input.text, input.scope);
      if (a.refused) {
        refused = true;
        // 结构化拒绝零模型调用;明确零自报账(三态可辨:不是未报,是明确零)。
        engine.recordLedger({
          gw_request_id: `inline-${assignmentId}`, ts: new Date().toISOString(),
          trigger: formatTrigger({ instance: engine.nodeId, lane: "panel", identity: input.scope.user }),
          identity: input.scope.user,
          consumer: input.person ?? input.scope.user,
          purpose: "analysis",
          ticket: ticketId, assignment: assignmentId,
          provider: "inline", model_id: null, model_class: null,
          tokens_in: 0, tokens_out: 0, cache_read: 0, reasoning: 0,
          transport: "local", status: "ok", latency_ms: 0, http_status: null, cost: 0,
          basis: "reported_external",
        });
        return { ok: true, result: a.conclusion, tokensIn: 0, tokensOut: 0, cost: 0 };
      }
      const { system, user: prompt } = analysisPrompt(input.text, a);
      const m = await callAnalysisModel(engine, input, ticketId, assignmentId, system, prompt);
      return {
        ok: true,
        result: `${m.content}\n\n—— 数据面引用(口径分列,零并账) ——\n${renderAnalysisData(a)}`,
        tokensIn: m.tokensIn,
        tokensOut: m.tokensOut,
        cost: 0, // 成本以网关实测账(settled)为准,这里不自报第二套数
      };
    },
  );
  const t = engine.getTicket(run.ticketId);
  if (!t) return { ticket_id: run.ticketId, stage: "ended", refused, conclusion: "" };
  if (t.stage === "failed") {
    let kind = "error";
    let message = "执行失败";
    try {
      const parsed = JSON.parse(t.report_json ?? "{}") as { error?: { kind?: unknown; message?: unknown } };
      if (parsed.error) {
        if (typeof parsed.error.kind === "string") kind = parsed.error.kind;
        if (typeof parsed.error.message === "string") message = parsed.error.message;
      }
    } catch { /* 坏值按默认错误态呈现 */ }
    return { ticket_id: t.id, stage: t.stage, refused, conclusion: `执行出错(${kind}): ${message}` };
  }
  return { ticket_id: t.id, stage: t.stage, refused, conclusion: t.report ?? "" };
}
