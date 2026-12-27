// issue#81 daemon HTTP 面监听与对外地址(默认零破坏:不配仍环回;acp 环回红线不动)。
// 纯判定 + 配置解析(单测可测):flag > 配置 > env > 默认;非环回必配 token,fail-closed 拒启——绝不裸暴露。
// PATH 收口哲学的网络版:报真相与安全闸,不自动改用户的暴露面。
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 配置/旗标/env 的监听解析(优先级:flag > gw.json > COSPI_HOST > 127.0.0.1)。 */
export function resolveListenHost(input: { flag?: string; config?: string; env?: string }): string {
  return input.flag ?? input.config ?? input.env ?? "127.0.0.1";
}

/** 环回判定:仅回环地址=本机访问面;0.0.0.0/::/具体网卡 IP 都是对外暴露面。 */
export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** 非环回暴露的准入闸(issue#81 红线,与 #77 身份分权联动):
 *  暴露到非环回地址必须已配 token 票面(COSPI_TOKEN 或 principals.json 非空),否则拒启动——
 *  错误信息可行动(给 cospi token issue);daemon.secret 是内网主控凭据,不算分布式票面。 */
export function assertExposureAllowed(host: string, have: { envToken: boolean; principals: number }): void {
  if (isLoopback(host)) return;
  if (have.envToken || have.principals > 0) return;
  throw new Error(
    `拒绝启动:监听 ${host} 是对外暴露面,必须先配置 token 票面(否则等于裸暴露)。见 \`cospi token issue --user <名> --scope admin\` 写入 principals.json,或设 COSPI_TOKEN;默认 127.0.0.1 环回可不配。`,
  );
}

/** 内部消费地址(自环 API/Router/ChannelManager):0.0.0.0/:: 覆盖环回,直连 127.0.0.1;绑具体地址则用之。 */
export function apiHostOf(bind: string): string {
  return bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind;
}

/** URL 主机形(IPv6 需方括号;内部消费/探针同口径)。 */
export function apiUrlHost(bind: string): string {
  const h = apiHostOf(bind);
  return h.includes(":") ? `[${h}]` : h;
}

/** 读某实例的监听面(gw.json `host` > `COSPI_HOST` > 127.0.0.1):daemon 启动与 CLI helper/探针共用这一条解析,不再各写各的。 */
export function readListenHostAt(home: string, env?: string): string {
  let cfgHost: string | undefined;
  try {
    const raw = JSON.parse(readFileSync(join(home, "gw.json"), "utf8")) as { host?: unknown };
    if (typeof raw.host === "string") cfgHost = raw.host;
  } catch {
    /* 无 gw.json / 坏文件 = 默认环回 */
  }
  return resolveListenHost({ ...(cfgHost !== undefined ? { config: cfgHost } : {}), ...(env !== undefined && env !== "" ? { env } : {}) });
}

/** 内部消费主机(裸形,给 net.connect/fetch 探针用):跟随监听面。绑 0.0.0.0/:: 落环回;绑具体网卡口则用该口——那时环回没有 listener,照 127.0.0.1 连必拒。 */
export function apiHostAt(home: string, env?: string): string {
  return apiHostOf(readListenHostAt(home, env));
}
