/**
 * 身份 / 管理权限判定面(单一真源)。
 *
 * 两条互不相干、互不推导的轴:
 *  1. **有没有身份** = `isPrincipal(req)` —— 进门判定(面板只读面、agent/CLI 调用、渠道登录)。
 *     只取决于「有没有已验证身份」,**与档位无关**:档再高,没身份也进不来;有身份,进门不再叠档位条件。
 *  2. **是不是管理档** = `isAdmin(req)` —— 只有管理档(admin 档 ∪ 受信共享票)能看**全量**、
 *     能操作**身份管理**(增删改 principals / 改 grants·perms)。
 *
 * 两轴的乘积才是「这个请求能看多少」= `viewScopeOf(req, grants?)`:管理档=全量;其余(含**无身份**)一律按
 * `user` 收敛到本人 ⇒ 「没带身份」不再等于「看全量」。非管理档想跨身份**只读**,靠显式持有
 * `READ_ALL_RESOURCE` 这条权限项(默认关闭,真源同 `grants.ts` 那张授权清单)——档位与权限项是两回事:
 * 档位答「够不够得着这个面」,权限项答「这个身份有没有被允许跨身份读」。
 *
 * 第三个问题「**能看几个人的**」同样不另起一档,仍是权限项:`READ_PERSON_PREFIX` 前缀按人开洞,
 * `viewScopeOf` 把它收成 `ViewScope.delegates` 集合,由 `visibleTo` 一处判定。委托是**可撤销的权限项**
 * 不是档位 ⇒ 不给 `Principal.scope` 扩值域(与 `READ_ALL_RESOURCE` 同哲学)。
 *
 * 与 `selfdev.ts` 的 `DENY_PATHS` 同哲学:判定式只在这里写一遍。消费方(面板路由 / daemon 路由 /
 * 鉴权闸)一律读这里,不在各自文件里再抄一份 `scope === "admin"` / `legacy === true` 字面量比较——
 * 抄成多份后改代码不回流清单,「谁能访问哪个面」就无处可查。
 */

import { principalOf, type Principal } from "./principal.ts";
import type { Grants } from "./grants.ts";

/**
 * 无已验证身份时的查看主体。与落账口径同源:匿名请求写出的台账行也记 `local`
 * (见 daemon 路由的 `verifiedUser(req) ?? … ?? "local"`),所以「只看自己」对匿名 = 只看 `local` 的账,
 * 而不是「看全量」。单人实例里全部账行都归 `local`,因此面板照样可用;多人实例里匿名什么都看不到。
 */
export const ANON_USER = "local";

/** 收窄视角:面板/daemon 的只读数据面按它决定「全量」还是「只看本人」。 */
export interface ViewScope {
  /**
   * 本次请求的**身份名**:既用于收窄比较(`full` 时不参与),也用于**归因**——
   * 面板派单(问一问)建的票、写的台账账行都记这个名字。所以它必须是票面上的真名,
   * 不能因为「是管理档」就退化成 `local`,否则管理档的账就记到一个不存在的身份上。
   */
  user: string;
  /** true=管理档,或显式持有跨身份只读权限项;false=按 `user` 收敛到本人。 */
  full: boolean;
  /**
   * 被**显式委托只读**的 person id(持有 `perm:read.person:<id>` ⇒ `id` 入集合)。
   * `full` 时恒空:全量已经覆盖委托面,不必再枚举一遍。
   */
  delegates: string[];
}

/** 轴一:有没有已验证身份(票面 / 受信共享票)。与档位无关。 */
export function isPrincipal(req: object): boolean {
  return principalOf(req) !== undefined;
}

/**
 * 受信共享票(`COSPI_TOKEN` / `daemon.secret` 派生的 `legacy` 主钥匙)。
 *
 * 它是**机器/命令面**票,不是某个人的票:① 算管理档(见 `isAdmin`);② 唯一允许**自报归因**的形态
 * (具名票的归因一律以票面 `user` 为准,自报 header 不采信)。两件事都只问「是不是共享票」,不问档位。
 */
export function isSharedTicket(req: object): boolean {
  return principalOf(req)?.legacy === true;
}

/** 轴二:是不是管理档 = admin 档 ∪ 受信共享票。全量读与身份管理写的唯一门。 */
export function isAdmin(req: object): boolean {
  const p = principalOf(req);
  return p !== undefined && (p.legacy === true || p.scope === "admin");
}

/**
 * 跨身份只读**权限项**(资源 id)。它不是档位:档位答「有没有身份 × 是不是管理档」,这条答
 * 「这个非管理档身份有没有被**显式授予**跨身份只读」。真源与技能/MCP 授权同一张清单
 * (`resource_grant` 行 + `config/grants.json` 文件),所以「谁持有 / 谁给的 / 什么时候过期」在一处可查,
 * 不另建第二份清单。**默认关闭**:没有这条 grant 就只有档位判定。
 */
export const READ_ALL_RESOURCE = "perm:read.all";

/**
 * 按人委托只读的权限项前缀。一条委托 = 一行 `resource_grant`(subject → `perm:read.person:<personId>`,
 * level=read),与 `READ_ALL_RESOURCE` 共用同一张授权清单 ⇒ 「谁能看谁的票」在一处可查、可撤销、可过期。
 * 词法真源在 `grants.ts`(它拥有 `perm:` 命名空间),这里只作再导出供消费方与台架引用。
 */
export { READ_PERSON_PREFIX, OP_PERSON_PREFIX } from "./grants.ts";

/**
 * 非管理档的跨身份只读:必须**显式持有** `READ_ALL_RESOURCE`(档位再高也不经这里给;`*` 通配基线不算、
 * 过期行不算)。无身份恒 false——权限项挂在具名主体上,匿名没有主体。
 */
export function holdsReadAll(req: object, grants?: Grants): boolean {
  const p = principalOf(req);
  return p !== undefined && grants !== undefined && grants.holdsPermission(p.user, READ_ALL_RESOURCE) !== null;
}

/**
 * 两轴乘积 + 权限项 = 这个请求能看多少。只读数据面(票 / 事件 / 审计 / 投递账 / 趋势)一律按它收窄:
 * 管理档,或**显式持有跨身份只读**的非管理档 = 全量;其余(含**无身份**)只看归属本人的行,
 * 外加被显式委托只读的那几个人的行。
 *
 * `grants` 缺省 = 不查权限项(只按档位收窄),与改动前逐字同形;要启用权限项的调用点必须自己把授权面
 * 快照递进来(每请求现算、不缓存 ⇒ 撤销/过期即时生效,不给「撤了但缓存里还有效」留口子)。
 *
 * `full` 与 `delegates` 互斥,且**由 `full` 解释全量可见**:一条「主体具名 + 资源 id = `*`」的授权行
 * 经 `holdsReadAll` 命中 `*` 通配行 ⇒ `full=true`,不靠委托集合解释。两处各答一次,
 * 才不会出「持有清单查出来是空、但实际全量可见」的审计空洞。
 */
export function viewScopeOf(req: object, grants?: Grants): ViewScope {
  const p = principalOf(req);
  if (p === undefined) return { user: ANON_USER, full: false, delegates: [] };
  if (isAdmin(req) || holdsReadAll(req, grants)) return { user: p.user, full: true, delegates: [] };
  return { user: p.user, full: false, delegates: grants?.delegatedPeople(p.user) ?? [] };
}

/**
 * 一个主体(票的 `user` 或 `person`)是否落在本次视角内。**唯一的收窄判定式**——
 * 消费方一律读这里,不在各自文件里再抄一份 `scope.full || t.user === scope.user || t.person === scope.user`。
 *
 * `subject` 缺省 = 这条记录没有归属主体 ⇒ false(fail-closed:无主记录不对非管理档开放)。
 *
 * `delegates` 允许缺省(手搭的视角、旧调用点只给 `{user, full}`):缺省 = 没有任何委托 ⇒ 退化成「只看本人」。
 * 这里**不能抛**,也不能因为字段缺失就当成全量——收窄判定式挂在只读面上,抛一次就是一个 500。
 */
export function visibleTo(scope: ViewScope, subject: string | null | undefined): boolean {
  if (scope.full) return true;
  if (!subject) return false;
  return subject === scope.user || (scope.delegates ?? []).includes(subject);
}

/**
 * 委托**写**判定:调用方有没有被委托对 `personId` 的数据**动手**(与委托读 `holdsReadAll` 各答一次)。
 *
 * 只持 `perm:read.person:<id>` 只许读;必须另持 `perm:op.person:<id>` 才放开写(流转 / 审批回复 / 派单)。
 * 两条判定互不蕴含:有读没有写(只读观察员),有写没有读也成立(只管不动手看账)。
 * 委托恒落到**具体的人**——资源通配行 `*` 与 `*` 通配主体都不算(见 `Grants.holdsOperation`),
 * 所以「对所有人的票都能动手」这种通配态在这里拿不到。
 *
 * `personId` 缺省 = 这条记录没有归属主体 ⇒ false(与 `visibleTo` 同口径,fail-closed)。
 */
export function operableTo(req: object, personId: string | null | undefined, grants?: Grants): boolean {
  const p = principalOf(req);
  if (p === undefined || grants === undefined || !personId) return false;
  return grants.holdsOperation(p.user, personId) !== null;
}

/**
 * 收窄**取数**用的主体集合(本人 ∪ 委托集);`full`(或没给视角)= null = 不收窄。
 *
 * 给「SQL 里带 user/person 过滤」与「逐人下推 listTickets」这两类消费方用:它们不能先在 JS 侧取全量再筛
 * (`listTickets` 带 LIMIT 100,先取全量会让别人的票挤掉自己的),所以这里给的是集合而不是谓词。
 */
export function visibleSubjects(scope?: ViewScope): string[] | null {
  if (scope === undefined || scope.full) return null;
  return [scope.user, ...(scope.delegates ?? [])];
}

// ------------------------------------------------------------------
// 访问面档位表(轴一的执法面:一条路径要哪一档)
// ------------------------------------------------------------------

/** 访问面档位词表(与 `Principal.scope` 同词表;数字档,低=窄)。 */
export type AccessRank = "worker" | "panel" | "chat" | "admin";

/** 四档的数字档。 */
export const SCOPE_RANK: Record<AccessRank, number> = { worker: 0, panel: 1, chat: 2, admin: 3 };

/**
 * 单张访问面档位表:路径前缀 → 最低档。**表外 = `chat`**(默认档,fail-closed)。
 *
 * 新增一条管理/只读路由时只改这一处:不写进表 = 要 chat 级(不会漏成"默认谁都能碰"),
 * 写 `[x, "admin"]` = 只有管理档够得着。面板只读面(`/panel*`)给 `panel` 档——面板数据面再按
 * `viewScopeOf` 收窄,所以 panel 档默认拿到的是**本人**的面板数据;要跨身份读必须另外显式持有
 * `READ_ALL_RESOURCE`(够得着这个面 ≠ 看得全量,两问各答一次)。
 */
export const ACCESS_FACES: readonly (readonly [prefix: string, rank: AccessRank])[] = [
  ["/panel", "panel"],
  // 配置重载口:改的是**运行中**的网关配置(别名/上游/密钥),改坏一次全体执行体立刻断线。
  // 与 /admin/health 不同——health 只读且零数据,重载是写口,不给 chat/worker 级票面。
  ["/admin/reload", "admin"],
];

/**
 * 执行体工作票面(`worker`)可达的任务面白名单(不列 = 拒)。
 *
 * `worker` 不参与档位比较:它是执行体的工作票,不是"看板的眼睛",因此走白名单而不是档位阶梯。
 */
export const WORKER_FACES: readonly string[] = ["/v1/chat/completions", "/v1/models", "/v1/exec/", "/mcp-proxy/", "/v1/tickets"];

/** 路径边界匹配:`/panel` 命中 `/panel` 与 `/panel/x`,不命中 `/panelx`。 */
function faceHit(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** 一条路径的最低档(表外=chat)。判定「谁能碰这条路径」只问这一处。 */
export function rankOfPath(path: string): AccessRank {
  for (const [prefix, rank] of ACCESS_FACES) if (faceHit(path, prefix)) return rank;
  return "chat";
}

/** 执行体工作票面可达的任务面(白名单)。 */
export function workerAllowed(path: string): boolean {
  return WORKER_FACES.some((prefix) => path === prefix || path.startsWith(prefix));
}

/** 一张票面能不能碰这条路径:`worker` 走白名单(不列=拒),其余比档位阶梯。 */
export function pathAllowed(p: Principal, path: string): boolean {
  return p.scope === "worker" ? workerAllowed(path) : SCOPE_RANK[p.scope] >= SCOPE_RANK[rankOfPath(path)];
}

/**
 * 请求级档位判定:有没有身份 ∧ 档 ≥ `min`。
 *
 * **无身份一律 false**(fail-closed):档位在轴一上没有值,「没带身份」不再被当成「最高档兜底」。
 */
export function rankAtLeast(req: object, min: AccessRank): boolean {
  const p = principalOf(req);
  return p !== undefined && SCOPE_RANK[p.scope] >= SCOPE_RANK[min];
}

