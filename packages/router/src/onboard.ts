// 渠道内置引导响应:不依赖模型,用户发"你好/help/?"时返回功能概览。
// 设计原则:零网络、零模型调用、纯文本;多渠道共用同一份内容。

/** 触发引导的关键词(精确匹配;仅帮助/身份类请求,不含日常问候如 hi/你好)。 */
const GREETING_RE = /^(help|帮助|？|\?|能做什么|你能做什么|你是谁|介绍|what can you do|who are you|功能|怎么用|使用方法)/i;

/** 是否为引导/问候类消息(触发内置响应而非走模型)。 */
export function isGreeting(text: string): boolean {
  return GREETING_RE.test(text.trim());
}

/** 内置功能概览(纯文本,渠道无关;各渠道可自行包装格式)。 */
export function onboardText(opts?: { userName?: string; channels?: string[]; employees?: number; identity?: { provider: string; externalId: string; claimed: boolean; personName?: string } }): string {
  const name = opts?.userName ?? "用户";
  const lines: string[] = [];

  // 身份提示:未认领用户优先显示认领引导
  if (opts?.identity && !opts.identity.claimed) {
    lines.push(`👋 你好！我是 cospi，你的数字员工底座。`);
    lines.push("");
    lines.push(`⚠️ **你还未认领身份**`);
    lines.push(`当前渠道身份: ${opts.identity.provider}:${opts.identity.externalId}`);
    lines.push("");
    lines.push("认领后我可以识别你、追踪你的任务成本和权限。");
    lines.push("在终端执行:");
    lines.push("```");
    lines.push(`cospi identity issue ${opts.identity.provider} ${opts.identity.externalId}`);
    lines.push("```");
    lines.push("然后在飞书/聊天里回复收到的认领码即可完成绑定。");
    lines.push("");
    lines.push("---");
    lines.push("");
  } else {
    lines.push(`你好${name}！我是 cospi，你的数字员工底座。`);
    lines.push("");
  }

  lines.push("## 我能做什么");
  lines.push("");
  lines.push("📋 **任务管理** — 给我派活，我建票、调度执行体、追踪状态、交付报告");
  lines.push("💬 **对话问答** — 直接问我问题，Router 实时回答");
  lines.push("📊 **用量审计** — 每次模型调用入账，按人/场景/员工维度追踪成本");
  lines.push("👥 **员工管理** — 安装/升级/回滚数字员工，独立凭据与预算");
  lines.push("🔌 **多渠道** — 飞书/Telegram/Discord/Slack 等 20+ 渠道插件");
  lines.push("🔒 **权限隔离** — 资源授权、破坏性操作审批、全链路脱敏");
  lines.push("");

  if (opts?.channels && opts.channels.length > 0) {
    lines.push(`## 当前已接渠道`);
    lines.push(opts.channels.map((c) => `• ${c}`).join("\n"));
    lines.push("");
  }

  if (opts?.employees != null && opts.employees > 0) {
    lines.push(`## 已装员工: ${opts.employees} 个`);
    lines.push("");
  }

  lines.push("## 怎么用");
  lines.push("");
  lines.push("• 直接发消息 = 对话（Router 即时回答）");
  lines.push("• 说「帮我做 XXX」= 建票派活（Worker 后台执行）");
  lines.push("• 说「查一下工单」= 查看任务状态");
  lines.push("• 说「用量」= 查看成本统计");
  lines.push("");
  lines.push("💡 面板管理: 打开 Web 面板可查看工单、用量、审计、员工等完整信息。");

  return lines.join("\n");
}

/** 模型不可用时的兜底响应(告知用户系统状态 + 内置引导)。 */
export function fallbackText(error?: string): string {
  const lines: string[] = [];
  lines.push("⚠️ 模型暂时不可用，无法处理复杂请求。");
  if (error) lines.push(`错误: ${error.slice(0, 200)}`);
  lines.push("");
  lines.push(onboardText());
  return lines.join("\n");
}