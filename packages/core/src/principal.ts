/**
 * 已验证凭证身份(M9):鉴权闸解析 Bearer/cookie 后挂到 request 上。
 * 归因(user)与访问(auth)从本轮起**同源**——持票人只能以票面身份记账,
 * 自报 header 只在无凭证(legacy 共享 token)或渠道面(IM 平台已验证 id)生效。
 * issue#74:挂载面改 WeakMap<object, Principal>——Node `IncomingMessage` 与 Web `Request` 同一口
 * (纯 Map 抽象,零宿主依赖),不再往 request 对象上打符号属性。
 */
export interface Principal {
  /** 记账/归因用的稳定身份名 */
  user: string;
  /** 日硬预算(元):达到即网关拒单 429 */
  hardCny?: number;
  /** 日软告警(元):越过当日报警一次(domain event `budget.soft`) */
  softCny?: number;
  /** true=COSPI_TOKEN 共享票:有权但不覆盖自报归因(存量零变化) */
  legacy?: boolean;
  /** issue#31 归因随绑定:worker 票面绑定的可信任务上下文(assignment id)——预算主体从它派生,自报 header 换不了账。 */
  assignment?: string;
  /** 访问面用途:panel=可看;chat=可对话/派单;admin=可改配置;worker=执行体工作票面(只到任务面:模型调用+poll/claim/heartbeat/report) */
  scope: "panel" | "chat" | "admin" | "worker";
}

const MOUNTED = new WeakMap<object, Principal>();

export function setPrincipal(req: object, p: Principal): void {
  MOUNTED.set(req, p);
}

export function principalOf(req: object): Principal | undefined {
  return MOUNTED.get(req);
}
