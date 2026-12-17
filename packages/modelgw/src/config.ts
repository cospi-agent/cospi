import { resolveSecrets } from "@cospi/core";

export interface AliasConfig {
  /** Wire adapter; magpie/ollama/lmstudio/openai all speak openai-compatible. */
  provider?: "openai-compatible" | "anthropic";
  base: string;
  key: string;
  model: string;
  class: "s" | "m" | "l" | "xl";
  transport: "gateway" | "local" | "direct";
  cost_per_1k_in?: number;
  cost_per_1k_out?: number;
}

export interface GwConfig {
  port: number;
  /** issue#81:监听地址(默认 127.0.0.1 环回;非环回=对外暴露面,启动必配 token 票面 fail-closed)。 */
  host?: string;
  /** issue#81:对外宣告地址(canonical URL,分享/展示用;与 bind 分开——绑 0.0.0.0 ≠ 对外地址)。 */
  public_url?: string;
  default_alias: string;
  /** P0-4:资源授权默认策略(缺省 deny)——skills 注入/共享技能目录过滤用;面板沿用 core 默认。 */
  grants?: { defaultPolicy?: "deny" | "public" };
  aliases: Record<string, AliasConfig>;
}

export const DEFAULTS: GwConfig = {
  port: 3470,
  host: "127.0.0.1",
  default_alias: "worker",
  aliases: {
    worker: {
      base: "http://127.0.0.1:3425/v1",
      key: "",
      model: "auto/deepseek-flash",
      class: "m",
      transport: "gateway",
    },
    local: {
      base: "http://127.0.0.1:8081/v1",
      key: "",
      model: "local",
      class: "s",
      transport: "local",
    },
    router: {
      base: "http://127.0.0.1:3425/v1",
      key: "",
      model: "auto/deepseek-flash",
      class: "m",
      transport: "gateway",
    },
  },
};

function isAliasConfig(v: unknown): v is AliasConfig {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (o.provider !== undefined && o.provider !== "openai-compatible" && o.provider !== "anthropic") return false;
  return typeof o.base === "string" && (o.key === undefined || typeof o.key === "string") && typeof o.model === "string"
    && (o.class === "s" || o.class === "m" || o.class === "l" || o.class === "xl")
    && (o.transport === "gateway" || o.transport === "local" || o.transport === "direct");
}

export function parseGwConfig(text: string): GwConfig {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object") throw new Error("gw.json: not an object");
  const o = raw as Record<string, unknown>;
  if (typeof o.port !== "number" || typeof o.default_alias !== "string" || !o.aliases || typeof o.aliases !== "object") {
    throw new Error("gw.json: missing port/default_alias/aliases");
  }
  const aliases: Record<string, AliasConfig> = {};
  for (const [k, v] of Object.entries(o.aliases as Record<string, unknown>)) {
    if (!isAliasConfig(v)) throw new Error(`gw.json: bad alias ${k}`);
    // issue:密钥不落盘——key 可缺省(空),真实凭据走 env: 引用/env_kv(cospi env set)。
    aliases[k] = { ...v, key: typeof v.key === "string" ? v.key : "" };
  }
  const rawGrants: unknown = o.grants;
  let grants: GwConfig["grants"] = undefined;
  if (rawGrants && typeof rawGrants === "object" && "defaultPolicy" in rawGrants) {
    const dp: unknown = rawGrants.defaultPolicy;
    if (dp === "public" || dp === "deny") grants = { defaultPolicy: dp };
  }
  return resolveSecrets({
    port: o.port,
    default_alias: o.default_alias,
    aliases,
    ...(grants ? { grants } : {}),
    ...(typeof o.host === "string" ? { host: o.host } : {}),
    ...(typeof o.public_url === "string" ? { public_url: o.public_url } : {}),
  });
}

