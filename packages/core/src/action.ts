// issue#131 动作回执面(「按钮被点」这类反馈回到内核的那一条闸)。
// 设计口径(与 #127 输出契约 / #129 投递分层同源):
// - 反馈只带**不透明引用**回来,不带块内展示 id——展示 id 可预测可伪造,不作回调键;
// - 反查与消费只有**一条闸**:入站转发面(渠道 ingest → 对话口)与事件面(域事件派发/插件 onEvent)
//   共用本文件的 `resolveActionRef`,不复制第二份查重(一条查重一条不查=同一动作在两面各生效一次);
// - 反查失败一律**显式拒绝**(调用方拿到 refused 后必须既不建票也不进模型),引用侧的 `action.error`
//   域事件由 `Engine.consumeActionRef` 落账,这里不重复写审计面。

/** 一次性引用 id 前缀:引用 id 由发送侧铸造,长度固定、不可猜;面板/审计按它判别「这是回调引用」。 */
export const ACTION_REF_PREFIX = "aref_";

/** 引用 id 形态(唯一合法形态:前缀 + 24 位十六进制;其余一律「不是引用」)。 */
const ACTION_REF_RE = /^aref_[0-9a-f]{24}$/;

/**
 * 入站信封/事件体承载引用的唯一合法键位(信封顶层 `ref`;`actionId` 只用于查引用,不作幂等键)。
 * **审计事件(`action.confirm`/`action.error`/`action.expired`)的载荷不得带这个键**——`Engine.emit` 把 data 摊进
 * `SysEvent.context`,事件面的引用闸只看这里;审计事件带 `ref` 会被当「按钮被点」再消费一次(配额被自己的事件吃掉,#154)。
 */
export const ACTION_REF_KEY = "ref" as const;

/** 从入站信封/事件体 data 里取引用:形状不符=没有引用(返回空串,按普通文本处理)。 */
export function actionRefOf(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const ref = (raw as Record<string, unknown>)[ACTION_REF_KEY];
  return isActionRef(ref) ? ref : "";
}

/** 一次性引用判别:只认封闭 id 形态(长宽/字符集不符=形状不符=不是引用)。 */
export function isActionRef(v: unknown): v is string {
  return typeof v === "string" && v.length === ACTION_REF_PREFIX.length + 24 && v.startsWith(ACTION_REF_PREFIX) && ACTION_REF_RE.test(v);
}

/** 引用账本(`Engine` 的结构性子集:两个入口都从这里反查;测试可桩,不必真引擎)。 */
export interface ActionRefLedger {
  /** 一次事务内判空/判态/判时效:不可用即 null(引用侧已落 `action.error`,调用方不必再补审计)。 */
  consumeActionRef(input: { ref: string; channel?: string; userId?: string; cost?: number }): ActionRefLike | null;
}

/** 账本回行的最小形状(只取闸门要用的两列:归属票与产出格式)。 */
export interface ActionRefLike {
  /** 引用登记的票(反查失败=null/undefined)。 */
  issue_id: string | null;
  /** 产出格式身份 = 引用类型;与 `kind` 同列。 */
  kind: string | null;
}

/** 反查结果:ok=引用可用(已消费一次,带票面归属);refused=拒(调用方据此不建票、不进模型)。 */
export type ActionRefOutcome =
  | { ok: true; ref: string; ticketId: string | null; format: string | null }
  | { ok: false; refused: true; ref: string; kind: "empty" | "malformed" | "unknown_ref"; note: string };

/** 回执链服务面(Engine 的结构性子集;入站面与事件面都只依赖这一层)。 */
export interface ActionRefService {
  /** 反查+消费+建票:反查失败=不建票、不派工、不进模型;成功=引用已消费并记进随之产生的票面归属。
   *  issue#321:票面主体=trigger(哪来)+consumer(为谁)+replyTo(投递地址),与 Engine.actionReply 同形。 */
  actionReply(input: { ref: string; text: string; trigger?: string; consumer?: string; replyTo?: string; cost?: number }):
    | { ok: true; ticketId: string; triggerId: string; assignmentId: string; format: string | null }
    | { ok: false; refused: true; kind: string; note: string };
  /** 只读反查(投递面判别用,不消费引用):查无此引用=undefined。 */
  getActionRef(ref: string): { action_ref: string; state: string } | undefined;
}

/**
 * 反查 + 消费(一条闸,两个入口共用)。
 * - 空串/形状不符 → `{ok:false, kind:"empty"|"malformed"}`:没有这条反馈的引用,或引用形状不对(不可回溯)→ 拒;
 * - 账本未接线 → `{ok:false, kind:"malformed", note:"…引用面未接线…"}`:引用回不来=审计断链,fail-closed 拒,不静默放行;
 * - 查无此引用 → `{ok:false, kind:"unknown_ref"}`(引用侧 `action.error` 已由账本落账);
 * - 成功 → `{ok:true, ticketId, format}`:引用已扣一次消费(计数/归属由账本落)。
 */
export function resolveActionRef(ledger: ActionRefLedger | undefined, ref: string, ctx: { channel?: string; userId?: string; cost?: number } = {}): ActionRefOutcome {
  if (!ref) return { ok: false, refused: true, ref: "", kind: "empty", note: "回执未带引用(引用缺位=无法回溯,拒)" };
  if (!isActionRef(ref)) return { ok: false, refused: true, ref, kind: "malformed", note: `引用 ${ref} 形状不合法(非封闭引用形态,拒)` };
  if (!ledger) return { ok: false, refused: true, ref, kind: "malformed", note: `引用 ${ref} 不可回溯(引用账本未接线,拒:不猜测、不静默)` };
  const row = ledger.consumeActionRef({ ref, ...ctx });
  if (!row) return { ok: false, refused: true, ref, kind: "unknown_ref", note: `引用 ${ref} 不可用(查无/已耗尽/已过期/非 open,拒)` };
  return { ok: true, ref, ticketId: row.issue_id ?? null, format: row.kind ?? null };
}
