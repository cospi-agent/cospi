// issue#134 G5 工具面补齐:「按票渠道过滤」的共用读接口(MCP stdio/web format_list/get、worker CLI `cospi format list|get`、
// external executor 领活 payload 四处同一对工具,全走本文件)。
// 两步收窄:config/output.json 渠道偏好(精确渠道名覆盖 "*" 通配,resolveChannelOutput)→ 能力位 capabilities.formats
// (未声明或 ["*"] = 全表,formatsForCapabilities)。渠道未给 = 不过滤全表(prompt/清单只带一句话简介,schema 需单独 get——#127 定论)。

import { formatRegistry, resolveChannelOutput, formatsForCapabilities, channelSupportsFormat, outputFormatGet, type OutputFormatRegistry, type OutputConfig } from "./output.ts";

/** 该渠道可用的输出 format 清单(id + 一句话简介,无 schema)。渠道未给(undefined/空串)= 不过滤,回全表。 */
export function listFormatsForChannel(
  channel: string | null | undefined,
  config: OutputConfig,
  registry: OutputFormatRegistry = formatRegistry(),
): { id: string; description: string; builtin: boolean }[] {
  const caps = channel ? resolveChannelOutput(config, channel).capabilities : undefined;
  return formatsForCapabilities(caps, registry).map((s) => ({ id: s.id, description: s.description, builtin: s.builtin }));
}

/**
 * 取单个 format 全文(description + JSON Schema)。
 * fail-closed:未注册、或渠道声明了能力位且把它筛掉 → undefined(调用方按"查无"处理,不猜、不降级)。
 */
export function getFormatForChannel(
  id: string,
  channel: string | null | undefined,
  config: OutputConfig,
  registry: OutputFormatRegistry = formatRegistry(),
): { id: string; description: string; builtin: boolean; schema: Record<string, unknown> } | undefined {
  if (!registry.has(id)) return undefined;
  if (channel && !channelSupportsFormat(resolveChannelOutput(config, channel).capabilities, id)) return undefined;
  return outputFormatGet(id, registry);
}
