// issue#127/#134 输出契约工具面:worker prompt 组装(从 main.ts 拆出,tools/output-test.mjs ③ 对真函数出形状断言)。
// #134 定论:prompt 不塞 JSON Schema,只带极简指引——worker 需要结构化输出时按需自查该票渠道可用的输出契约。
// worker 侧「同一对工具」取 CLI 子命令 `cospi format list|get`(main.ts cmdFormat)而非另立 pi 工具集:
// worker 会话本就经 shell 跑 `bin/cospi`(triage 契约先例),子命令直读本地 stateDir,不新增网络面与 scope 白名单;
// MCP 面(MCP stdio 门面 + daemon /v1/mcp)的 format_list/format_get 与 CLI 子命令共用 core listFormatsForChannel/getFormatForChannel,过滤口径同一。
// 断言牙齿提示(output-test.mjs ③):本文件产出的 prompt 不得出现 `$schema` / `"properties"` / `additionalProperties`。

export type WorkerPromptKind = string | null | undefined;

/** worker 会话 prompt:任务简报 + 技能清单(按票过滤)+ 输出契约查询指引 + dry-run/计划段 + 排障契约(triage 票)。 */
export function workerPrompt(
  brief: string,
  ticketId: string,
  kind: WorkerPromptKind,
  dryrun: string | null | undefined,
  plan: string | null | undefined,
  skills: string,
): string {
  let base = `You are a cospi worker for ticket ${ticketId}.

Task:
${brief}

Complete the task autonomously in the current directory. When done, reply with a final report: what was done, which files changed, how you verified it.`;
  base += `

Before producing structured output, query the available output contracts (formats) for this ticket's channel: \`bin/cospi format list --ticket ${ticketId}\` (id + description, without schema); use \`bin/cospi format get <id> --ticket ${ticketId}\` to retrieve the full contract (description + schema). No schema text embedded in this prompt.`;
  base += skills; // P0-4:技能清单按票过滤(skills.ts,与共享技能目录同一收口)
  if (dryrun === "plan") {
    // M18 不可逆档 dry-run(§46):报告即清单——先清单后人批,批了才准动。
    base += `

【dry-run(不可逆档,只准计划)】只输出"我将会做什么"完整清单:步骤/涉及文件/将执行命令/风险/回滚方式。禁止执行任何改动。清单即交付,人批后另派执行。`;
  } else if (dryrun === "approved" && plan) {
    base += `

【已批准的执行计划(按此执行,偏离需说明)】
${plan}`;
  }
  if (kind !== "triage") return base;
  return base + `

【排障契约(本票是排障票,收口按此铁律)】
1. 回路:提假设 → 取证据(日志行号/代码文件:行号/查询结果) → 评估;每轮先问宿主再继续:
   \`bin/cospi triage decide --ticket ${ticketId} --json '{"symptoms_total":N,"symptoms_covered":N,"retained":N,"excluded":N,"excluded_evidenced":N}'\`
   返回 continue|conclude|escalate(宿主裁决,必须遵守;calls/tokens 以台账为准,票级硬顶由网关强制超限 429)。
2. 最终回复=单个 JSON 对象(不要任何周围文字):
   {"symptoms":[{"text":"症状","evidence":["log:文件:起-止行"]}],
    "findings":[{"claim":"结论","status":"confirmed","evidence":[{"type":"log|code|query","ref":"文件:行 或 tpl:<模板id>","quote":"原文摘句"}]}],
    "pending_hypotheses":[{"claim":"待验证假设","missing":"缺什么证据"}],
    "excluded":N,"retained":N,"assumed":false}
3. 没有证据的结论只能进 pending_hypotheses——宿主落库前会把无证据 claim 机械降级,写在 findings 里也会被降级并留痕。
4. 信息不足允许反问(最多 2 次,必须给候选):
   \`bin/cospi triage ask --ticket ${ticketId} --question "..." --options "候选A,候选B" --default "候选A"\`
   人选默认或超时按默认继续并在报告标 assumed=true。`;
}
