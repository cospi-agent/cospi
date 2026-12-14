import type { IncomingMessage, ServerResponse } from "node:http";
import { principalOf, type Principal } from "@cospi/core";
import { type OAuthConfig } from "./oauth.ts";
/** principals.json 的票面:`{ "<token>": { user, scope?, hard_cny?, soft_cny? } }`。传函数=热改不重启。 */
export interface PrincipalDef {
    user: string;
    /** panel=只读观察(看板全量只读,不能派单对话);chat=可对话派单(默认,只看本人数据);admin=全部 */
    scope?: "panel" | "chat" | "admin";
    /** 日预算硬顶(元):达到即模型调用 429 */
    hard_cny?: number;
    /** 日预算软线(元):越过当日报警一次 */
    soft_cny?: number;
}
export interface AuthGate {
    required: boolean;
    /** true=响应已发出,调用方必须立刻 return,不再走后续路由 */
    handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}
/**
 * Bearer/cookie 鉴权闸(M9 起为多票面):
 * - `COSPI_TOKEN` 共享票 → legacy Principal(user=local,有全部访问、**不覆盖自报归因**,存量零变化)
 * - `principals.json` 具名票 → Principal{user,scope,预算}:归因以票面为准(自报 header 无效),
 *   scope 卡访问面,hard_cny 由 chat 路由执法(429),soft_cny 由 ledger 收口处报警。
 * - **OAuth 人票(M14/§33.1)**:三段式 JWT → `verifyJwt`(oauth.json HS256/RS256)→ sub 交
 *   `identityOf`(中心 identity 表)→ person+role 定 scope;未映射 → `oauth:<sub>` chat 级降权,
 *   不拒绝对话但无委托人。票=机器、JWT=人,各服务一类主体。
 * - POST /v1/auth {token} 换 httpOnly cookie(面板/SSE 用,EventSource 不能带 header)
 * - GET /v1/auth/check {required, ok, user?} 无鉴权(bootstrap 用,不回显 token)
 */
export declare function makeAuthGate(token: string | undefined, principals?: () => Record<string, PrincipalDef>, oauth?: {
    config: () => OAuthConfig | undefined;
    identityOf: (sub: string, autoProject: boolean) => {
        user: string;
        scope: "chat" | "admin";
    } | null;
}, 
/** 本地凭据(daemon.secret,每启生成 0600):同机其他用户进程读不到——闸必开的根基(§49)。 */
localSecret?: string): AuthGate;
export { principalOf, type Principal };
