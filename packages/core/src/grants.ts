// issue#15 资源授权:catalog / grant / 组 / 懒建。「资源 × 人 × 位置」三个变量拆开:
// 资源只在 catalog 存一份(resource_catalog,稳定 id + version);授权是独立关系记录
// resource_grant(subject → resource_id, level);人与授权解耦——grant 可先指向未认领 person,
// workspace 懒建(首写才建,本模块零文件系统写入)。
// subject:`person:<id>` / `group:<@name>` / `*`(任意主体,含未认领/匿名——create 默认放行基线盖到它);
// resource_id 也可为 `*`(资源通配,issue#15 小扩展:一行放行基线盖全部资源,撤销即重新收紧)。
// 两档 level:`read` | `use`,use 满足 read,read 不满足 use。默认策略显式(ctor defaultPolicy,默认 "deny");
// subject 在检查期才解析(懒):组成员即时生效,授权条目不动。悬空即拒:dangling grant / 不在 catalog 的
// resource_id 一律 allows=false——拒绝调用,不静默(`*` 通配行恒不悬空)。
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./db.ts";
import { resourceCatalog, resourceGrant, personGroup } from "./schema.ts";
import { resourceId as catalogResourceId, type Resource } from "./catalog.ts";
import { toAssetRelative } from "./asset-dirs.ts";
import { writeAtomic } from "./paths.ts";

export type GrantLevel = "read" | "use";
export type DefaultPolicy = "deny" | "public";
export type ResourceInput = Pick<Resource, "id" | "type" | "path"> & Partial<Pick<Resource, "title" | "description" | "version">>;

export interface GrantRow {
  id: number;
  subject: string;
  resource_id: string;
  level: GrantLevel;
  created_ts: string;
  /** 过期时刻(ISO 串;null=不过期)。过期行不参与任何判定(过期即收回,不必谁去撤)。 */
  expires_ts: string | null;
  /** 授予者(审计口径:「谁给的」);真源文件里叫 `by`。 */
  granted_by: string | null;
  note: string | null;
}

export interface DanglingGrant {
  subject: string;
  resource_id: string;
  level: GrantLevel;
}

const now = (): string => new Date().toISOString();

/** level 序:use 满足 read,read 不满足 use。 */
const RANK: Record<GrantLevel, number> = { read: 1, use: 2 };

/**
 * 权限项命名空间(`perm:<名>`)。与扫描资产(skill:/workflow:/mcp:/fn:)分家:
 * 权限项**声明在代码里、不在扫描面里**,所以它恒不算悬空(同 `*` 通配行的豁免理由)。
 */
const PERMISSION_PREFIX = "perm:";

/**
 * 按人委托只读的权限项前缀(`perm:read.person:<personId>`)。与 `perm:read.all` 同属 `perm:` 命名空间:
 * 一条委托 = 一行 `resource_grant`,所以它可撤销、可过期、记授予者,且恒不算悬空(不在扫描面里)。
 */
export const READ_PERSON_PREFIX = "perm:read.person:";

/**
 * 按人委托**写**的权限项前缀(`perm:op.person:<personId>`)。与 `READ_PERSON_PREFIX` 同属 `perm:` 命名空间,
 * 但是**另一条权限项**:只持 read 只许读,必须另持 op 才能对那个人的票动手(流转 / 审批回复 / 派单)。
 * 授予范围只落到具体的人——不给「对所有人的票都能动手」的通配态(见 `holdsOperation`)。
 */
export const OP_PERSON_PREFIX = "perm:op.person:";

/** 是不是权限项(恒非悬空:`resource_catalog` 里没有它,也不该有)。 */
function isPermissionResource(resourceId: string): boolean {
  return resourceId.startsWith(PERMISSION_PREFIX);
}

/** 组名归一:统一 `@name` 前缀(`eng` ≡ `@eng`),存储与匹配同法。 */
function normalizeGroup(group: string): string {
  const name = group.trim();
  return name.startsWith("@") ? name : `@${name}`;
}

/**
 * subject 归一:裸名补 `person:` 前缀,组段统一 `@name` 前缀(`eng` ≡ `@eng` ≡ `group:eng`),`*` 原样。
 *
 * 读取面(`subjectKeys`)只按 `["*", "person:<id>", "group:@<组>"]` 三种键查行。裸名原样落库 = 这一行
 * 永远匹配不上任何读者 ⇒ 授权「写进去了但永不生效」,而且查得出那一行、查不出「为什么没生效」。
 * 所以存储与匹配共用这一份归一:裸名 `alice` 与 `person:alice` 是同一行,`@dev` 与 `group:@dev` 也是。
 */
export function normalizeGrantSubject(subject: string): string {
  const t = subject.trim();
  if (t === "*") return t;
  if (t.startsWith("group:")) return `group:${normalizeGroup(t.slice(6))}`;
  if (t.startsWith("person:")) return t;
  if (t.startsWith("@")) return `group:${normalizeGroup(t)}`;
  return `person:${t}`;
}

function toResource(r: { id: string; type: string; path: string; title: string | null; description: string | null; version: string | null }): Resource {
  return {
    id: r.id,
    type: r.type as Resource["type"],
    path: r.path,
    title: r.title ?? undefined,
    description: r.description ?? undefined,
    version: r.version ?? undefined,
  };
}

/** issue#21(a) 授权真源=版本化文件(config/grants.json,git 跟版本);SQLite 只是派生索引(启动对齐,写穿回文件+commit)。 */
export interface GrantsTruth {
  /** 真源文件路径(如 <home>/config/grants.json)。 */
  path: string;
  /** 写穿后 git 提交(资产树=git 真源);缺省=只写文件。 */
  commit?: (msg: string) => void;
}

export interface GrantsFileEntry {
  subject: string;
  resource_id: string;
  level: GrantLevel;
  /** 权限项的过期时刻(ISO 串);缺省=不过期。 */
  expires?: string;
  /** 权限项的授予者(操作者身份名)。 */
  by?: string;
  note?: string;
}

export interface GrantsFile {
  version: 1;
  grants: GrantsFileEntry[];
  groups: { person_id: string; group: string }[];
}

/** issue#21(a) 启动对齐:真源文本 → 派生索引整体重建(resource_grant/person_group 以真源为准;坏真源=抛,启动侧显式报)。
 *  issue#74 纯面:文件读取在调用侧(本地宿主),core 只吃文本——source 只进错误串。 */
export function importGrantsText(db: Db, text: string, source: string): number {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object" || !("grants" in raw) || !Array.isArray(raw.grants)) throw new Error(`grants 真源文件坏: ${source}`);
  const file = raw as { version?: unknown; grants: unknown[]; groups?: unknown };
  if (file.version !== 1) throw new Error(`grants 真源版本不识别: ${String(file.version)}`);
  const grants = new Map<string, { subject: string; resource_id: string; level: GrantLevel; expires_ts: string | null; granted_by: string | null; note: string | null }>();
  for (const g of file.grants) {
    if (!g || typeof g !== "object") throw new Error(`grants 真源条目坏: ${source}`);
    const e = g as Record<string, unknown>;
    if (typeof e.subject !== "string" || typeof e.resource_id !== "string" || (e.level !== "read" && e.level !== "use")) {
      throw new Error(`grants 真源条目坏: ${JSON.stringify(e).slice(0, 120)}`);
    }
    // 过期时刻与授予者可缺省(旧真源没有这两段,照旧有效);给了坏值=抛,不猜(fail-closed)。
    if (e.expires !== undefined && typeof e.expires !== "string") throw new Error(`grants 真源条目坏: ${JSON.stringify(e).slice(0, 120)}`);
    if (e.by !== undefined && typeof e.by !== "string") throw new Error(`grants 真源条目坏: ${JSON.stringify(e).slice(0, 120)}`);
    grants.set(`${e.subject}\u0000${e.resource_id}`, {
      subject: normalizeGrantSubject(e.subject),
      resource_id: e.resource_id,
      level: e.level,
      expires_ts: typeof e.expires === "string" ? e.expires : null,
      granted_by: typeof e.by === "string" ? e.by : null,
      note: typeof e.note === "string" ? e.note : null,
    });
  }
  const groups: { person_id: string; group_name: string }[] = [];
  if (file.groups !== undefined) {
    if (!Array.isArray(file.groups)) throw new Error(`grants 真源 groups 坏: ${source}`);
    for (const m of file.groups) {
      if (!m || typeof m !== "object") throw new Error(`grants 真源组成员坏: ${source}`);
      const e = m as Record<string, unknown>;
      if (typeof e.person_id !== "string" || typeof e.group !== "string") throw new Error(`grants 真源组成员坏: ${JSON.stringify(e).slice(0, 120)}`);
      groups.push({ person_id: e.person_id, group_name: normalizeGroup(e.group) });
    }
  }
  const t = now();
  db.$client.exec("BEGIN"); // ⚠ 不可移植点
  try {
    db.delete(resourceGrant).run();
    db.delete(personGroup).run();
    for (const g of grants.values()) db.insert(resourceGrant).values({ ...g, created_ts: t }).run();
    for (const m of groups) db.insert(personGroup).values({ ...m, created_ts: t }).run();
    db.$client.exec("COMMIT"); // ⚠ 不可移植点
  } catch (e) {
    try {
      db.$client.exec("ROLLBACK"); // ⚠ 不可移植点
    } catch { /* 已回滚 */ }
    throw e;
  }
  return grants.size + groups.length;
}

export class Grants {
  private readonly db: Db;
  private readonly defaultPolicy: DefaultPolicy;
  private readonly truth: GrantsTruth | undefined;

  constructor(db: Db, opts: { defaultPolicy?: DefaultPolicy; truth?: GrantsTruth } = {}) {
    this.db = db;
    this.defaultPolicy = opts.defaultPolicy ?? "deny";
    this.truth = opts.truth;
  }

  // ---------- catalog:资源单份登记 ----------

  upsertResource(input: ResourceInput): void {
    const existing = this.db.select().from(resourceCatalog).where(eq(resourceCatalog.id, input.id)).get();
    const t = now();
    if (existing) {
      // 无变化不动行(扫描同步高频,别刷 updated_ts)
      if (
        existing.type === input.type &&
        existing.path === input.path &&
        existing.title === (input.title ?? null) &&
        existing.description === (input.description ?? null) &&
        existing.version === (input.version ?? null)
      ) {
        return;
      }
      this.db.update(resourceCatalog)
        .set({ type: input.type, path: input.path, title: input.title ?? null, description: input.description ?? null, version: input.version ?? null, updated_ts: t })
        .where(eq(resourceCatalog.id, input.id))
        .run();
    } else {
      this.db.insert(resourceCatalog).values({
        id: input.id,
        type: input.type,
        path: input.path,
        title: input.title ?? null,
        description: input.description ?? null,
        version: input.version ?? null,
        created_ts: t,
        updated_ts: t,
      }).run();
    }
  }

  /** 删资源只动 catalog 行;引用它的 grant 留着 → dangling(拒绝调用),不静默回收。 */
  removeResource(id: string): void {
    this.db.delete(resourceCatalog).where(eq(resourceCatalog.id, id)).run();
  }

  resources(): Resource[] {
    return this.db.select().from(resourceCatalog).all().map(toResource);
  }

  resource(id: string): Resource | undefined {
    const row = this.db.select().from(resourceCatalog).where(eq(resourceCatalog.id, id)).get();
    return row ? toResource(row) : undefined;
  }

  /**
   * 扫描结果登记(懒同步):upsert 在扫的、移除已消失的;授权行一律不动(资源增删不改 grant)。
   * 移除只回收 managedTypes(缺省=扫描面 skill/workflow/mcp)内的消失项——外部登记面(如插件声明的
   * pi 扩展)不在扫描清单里,不能被这里顺手删掉(删了授权即悬空)。
   */
  syncCatalog(scanned: Resource[], managedTypes: string[] = ["skill", "workflow", "mcp"]): void {
    const seen = new Set<string>();
    for (const r of scanned) {
      const id = catalogResourceId(r);
      seen.add(id);
      // DEC-30:落库形状一律收敛为仓内相对形(与 toAssetRelative 同形)——扫描侧 skills/workflows/mcp 是
      // 绝对路径、fnResources 已是相对形,在这里单向收敛,resource_catalog.path 只存一种形状。
      // processor 不走本口(注册面直插,授权走 id),是既定例外,不在此收敛。
      this.upsertResource({ ...r, id, path: toAssetRelative(r.path) });
    }
    const managed = new Set(managedTypes);
    for (const row of this.db.select({ id: resourceCatalog.id, type: resourceCatalog.type }).from(resourceCatalog).all()) {
      if (managed.has(row.type) && !seen.has(row.id)) this.removeResource(row.id);
    }
  }

  // ---------- grant:独立关系记录(不复制资源、不建人) ----------

  /**
   * 同 (subject, resource_id) 只留一条:重发覆盖 level/过期/授予者,note 未给则保留。
   * `opts.expires`=ISO 过期时刻(不给=不过期),`opts.by`=授予者(审计要答得出「谁给的」)。
   */
  grant(subject: string, resourceId: string, level: GrantLevel, note?: string, opts: { expires?: string; by?: string } = {}): void {
    const s = normalizeGrantSubject(subject);
    const existing = this.db.select().from(resourceGrant).where(and(eq(resourceGrant.subject, s), eq(resourceGrant.resource_id, resourceId))).get();
    if (existing) {
      this.db.update(resourceGrant)
        .set({ level, note: note ?? existing.note, expires_ts: opts.expires ?? existing.expires_ts, granted_by: opts.by ?? existing.granted_by })
        .where(eq(resourceGrant.id, existing.id))
        .run();
    } else {
      this.db.insert(resourceGrant)
        .values({ subject: s, resource_id: resourceId, level, created_ts: now(), expires_ts: opts.expires ?? null, granted_by: opts.by ?? null, note: note ?? null })
        .run();
    }
    this.syncTruth(); // issue#21(a) 写穿:真源文件重写(+commit),SQLite 只是派生索引
  }

  revoke(subject: string, resourceId: string): boolean {
    const s = normalizeGrantSubject(subject);
    const existing = this.db.select({ id: resourceGrant.id }).from(resourceGrant).where(and(eq(resourceGrant.subject, s), eq(resourceGrant.resource_id, resourceId))).get();
    if (!existing) return false;
    this.db.delete(resourceGrant).where(eq(resourceGrant.id, existing.id)).run();
    this.syncTruth();
    return true;
  }

  grants(): GrantRow[] {
    return this.db.select().from(resourceGrant).all()
      .map((r) => ({
        id: r.id,
        subject: r.subject,
        resource_id: r.resource_id,
        level: r.level as GrantLevel,
        created_ts: r.created_ts,
        expires_ts: r.expires_ts,
        granted_by: r.granted_by,
        note: r.note,
      }));
  }

  // ---------- 组:人进组得权限、离组失权限,授权条目不动 ----------

  addMember(personId: string, group: string): void {
    const g = normalizeGroup(group);
    const existing = this.db.select({ person_id: personGroup.person_id }).from(personGroup)
      .where(and(eq(personGroup.person_id, personId), eq(personGroup.group_name, g))).get();
    if (!existing) {
      this.db.insert(personGroup).values({ person_id: personId, group_name: g, created_ts: now() }).run();
      this.syncTruth();
    }
  }

  removeMember(personId: string, group: string): boolean {
    const g = normalizeGroup(group);
    const existing = this.db.select({ person_id: personGroup.person_id }).from(personGroup)
      .where(and(eq(personGroup.person_id, personId), eq(personGroup.group_name, g))).get();
    if (!existing) return false;
    this.db.delete(personGroup).where(and(eq(personGroup.person_id, personId), eq(personGroup.group_name, g))).run();
    this.syncTruth();
    return true;
  }

  members(group: string): string[] {
    return this.db.select({ person_id: personGroup.person_id }).from(personGroup)
      .where(eq(personGroup.group_name, normalizeGroup(group))).all().map((r) => r.person_id);
  }

  // ---------- 检查期解析(懒)与两个方向检测 ----------

  /** 检查期解析 subject:person 精确 + `*` + 所在组;identity 无关(grant 键在 person id,认领只是映射)。
   *  `matching` 与 `delegatedPeople` 共用这一份解析——主体解析写两遍就会有一处漏掉组。 */
  private subjectKeys(personId: string | null): string[] {
    const groups = personId === null
      ? []
      : this.db.select({ g: personGroup.group_name }).from(personGroup).where(eq(personGroup.person_id, personId)).all()
        .map((r) => normalizeGrantSubject(`group:${r.g}`));
    return ["*", ...(personId === null ? [] : [`person:${personId}`]), ...groups];
  }

  /** 资源侧命中 = 精确 resource_id 或 `*` 通配行;null person 只吃 `*` subject(匿名基线)。 */
  private matching(personId: string | null, resourceId: string, at: string = now()): GrantRow[] {
    const subjects = this.subjectKeys(personId);
    return this.db.select().from(resourceGrant)
      .where(and(inArray(resourceGrant.resource_id, [resourceId, "*"]), inArray(resourceGrant.subject, subjects)))
      .all()
      // 过期行不算持有(过期即收回,不必谁去撤);ISO 串字典序比较,与 env_kv / action_ref 同口径。
      .filter((r) => r.expires_ts === null || r.expires_ts > at)
      .map((r) => ({
        id: r.id,
        subject: r.subject,
        resource_id: r.resource_id,
        level: r.level as GrantLevel,
        created_ts: r.created_ts,
        expires_ts: r.expires_ts,
        granted_by: r.granted_by,
        note: r.note,
      }));
  }

  /** 生效档位:null = 无权。不在 catalog(悬空)恒 null——拒绝调用,不静默。权限项不走这条判定(它走 `holdsPermission`)。 */
  levelFor(personId: string | null, resourceId: string): GrantLevel | null {
    if (!this.resource(resourceId)) return null;
    let best: GrantLevel | null = null;
    for (const g of this.matching(personId, resourceId)) {
      if (best === null || RANK[g.level] > RANK[best]) best = g.level;
    }
    // 默认策略显式:public 给任何人(含 null person)read 基线;use 仍要显式 grant。
    if (best === null && this.defaultPolicy === "public") return "read";
    return best;
  }

  allows(personId: string | null, resourceId: string, level: GrantLevel): boolean {
    const l = this.levelFor(personId, resourceId);
    return l !== null && RANK[l] >= RANK[level];
  }

  /**
   * 权限项持有判定(跨身份只读这类「能力位」走这里,不走 `allows`)。
   *
   * 三条与执行授权不同的口径:① 只认**具名** subject(person:/group: 行),`*` 通配行不算——`*` = 任意主体
   * (含匿名基线),拿它当跨身份通行证等于把「默认关闭」翻成「默认全开」;② 不吃 `defaultPolicy: "public"`
   * 的 read 基线(同理);③ 过期行不算(同 `matching`)。权限项不在扫描面里,所以它**不查 catalog**——
   * 悬空判定是为「被删掉的扫描资产」设的,对一条恒存在的权限项没有意义(见 `dangling()`)。
   */
  holdsPermission(subject: string, permissionId: string, at: string = now()): GrantLevel | null {
    let best: GrantLevel | null = null;
    for (const g of this.matching(subject, permissionId, at)) {
      if (g.subject === "*") continue;
      if (best === null || RANK[g.level] > RANK[best]) best = g.level;
    }
    return best;
  }

  /**
   * 按人委托只读:该主体**此刻在效**持有的委托对象(person id 集合)。
   *
   * 三条口径与 `holdsPermission` 同源:① 只认具名 subject(`*` 通配主体不算);② 不吃 `defaultPolicy: "public"`
   * 的 read 基线;③ 过期行不算。**资源通配行 `*` 不在这里解释**——它解锁的是「全部权限项」,由 `access.ts`
   * 的 `viewScopeOf` 经 `holdsPermission(…, READ_ALL_RESOURCE)` 答成 `full`;委托集合只答「按人」。
   * 两处各答一次,才不会出「持有清单查出来是空、但实际全量可见」的审计空洞。
   */
  delegatedPeople(personId: string | null, at: string = now()): string[] {
    const subjects = this.subjectKeys(personId).filter((s) => s !== "*");
    if (subjects.length === 0) return [];
    const rows = this.db
      .select({ resource_id: resourceGrant.resource_id, expires_ts: resourceGrant.expires_ts })
      .from(resourceGrant)
      .where(inArray(resourceGrant.subject, subjects))
      .all();
    const people = new Set<string>();
    for (const r of rows) {
      if (!r.resource_id.startsWith(READ_PERSON_PREFIX)) continue;
      if (r.expires_ts !== null && r.expires_ts <= at) continue; // 过期即收回,不必谁去撤
      const person = r.resource_id.slice(READ_PERSON_PREFIX.length);
      // 同一个人可以被「直接授 person」与「所在组」各给一条;去重后只留一个 id。
      if (person) people.add(person);
    }
    return [...people];
  }

  /**
   * 按人委托写:该主体**此刻在效**持有对某个人的写委托吗(写档判定,与 `delegatedPeople` 的读档分开)。
   *
   * 只认 `level === "use"` 的行:`perm:op.person:<id>` 这条权限项答的就是「动得了手吗」,`read` 档答的是
   * 「看得了账」(走 `READ_PERSON_PREFIX`)。缺这道阈值,`grant add person:x perm:op.person:alice --level read`
   * 造出来的行照样解锁写 ⇒ 「读与写两条判定各答一次」成了一句空话。
   *
   * 比 `holdsPermission` 更严:① 只认具名 subject(`*` 通配主体不算);② **不吃资源通配行 `*`**——
   * `*` 解锁的是「全部权限项」,在这里等于给「对所有人的票都能动手」开一个可授予的通配态,
   * 与「委托只落到具体的人」矛盾,所以整条排除;③ 过期行不算(同 `delegatedPeople`)。
   */
  holdsOperation(subject: string, personId: string, at: string = now()): boolean {
    const resourceId = `${OP_PERSON_PREFIX}${personId}`;
    return this.matching(subject, resourceId, at).some((g) => g.subject !== "*" && g.resource_id === resourceId && g.level === "use");
  }

  /** 悬空 grant:resource_id 已不在 catalog(删资源后的引用完整性)。`*` 通配行与 `perm:` 权限项恒不悬空(都不在扫描面里)。 */
  dangling(): DanglingGrant[] {
    const ids = new Set(this.db.select({ id: resourceCatalog.id }).from(resourceCatalog).all().map((r) => r.id));
    return this.grants().filter((g) => g.resource_id !== "*" && !isPermissionResource(g.resource_id) && !ids.has(g.resource_id)).map(({ subject, resource_id, level }) => ({ subject, resource_id, level }));
  }

  /** 未分配:catalog 里没有被任何 grant 覆盖的资源(有任何 subject 行即算覆盖,含组 / `*`;资源通配 `*` 行盖全部)。 */
  unassigned(): Resource[] {
    const rows = this.db.select({ r: resourceGrant.resource_id }).from(resourceGrant).all().map((x) => x.r);
    if (rows.some((r) => r === "*")) return []; // 资源通配行=全部已分配(撤销即重新浮出)
    const covered = new Set(rows);
    return this.resources().filter((r) => !covered.has(r.id));
  }

  /** 覆盖判定:精确 resource_id 或资源通配 `*` 行即算覆盖。 */
  covered(resourceId: string): boolean {
    return this.db.select({ id: resourceGrant.id }).from(resourceGrant)
      .where(inArray(resourceGrant.resource_id, [resourceId, "*"])).get() !== undefined;
  }

  /** 全量组成员(真源导出用)。 */
  allMembers(): { person_id: string; group_name: string }[] {
    return this.db.select({ person_id: personGroup.person_id, group_name: personGroup.group_name }).from(personGroup).all();
  }

  /** issue#21(a) 写穿:库改 → 真源文件重写(+git commit);也作启动自举(无文件时从库导出)。 */
  syncTruth(): void {
    if (!this.truth) return;
    const data: GrantsFile = {
      version: 1,
      grants: this.grants().map(({ subject, resource_id, level, expires_ts, granted_by, note }) => ({
        subject,
        resource_id,
        level,
        ...(expires_ts ? { expires: expires_ts } : {}),
        ...(granted_by ? { by: granted_by } : {}),
        ...(note ? { note } : {}),
      })),
      groups: this.allMembers().map((m) => ({ person_id: m.person_id, group: m.group_name })),
    };
    writeAtomic(this.truth.path, JSON.stringify(data, null, 2) + "\n");
    this.truth.commit?.(`grants: 授权真源更新(${data.grants.length} 条授权/${data.groups.length} 组成员)`);
  }
}

export type ResourceAction = "read" | "use";

/**
 * issue#19 执行授权唯一闸:ResourceResolver(principal, resource_id, action)——技能注入、MCP 连接/调用、
 * workflow 启动等一切执行入口都从这里判;UI 过滤不代替执行期硬闸。read≠use:只读可读,不可执行。
 * 覆盖(override)路径同走本闸:路径先归位到其遮蔽/派生的资源 id(如 resources/skill:x),再按 id 判,
 * 不得靠换路径旁路。
 */
export class ResourceResolver {
  private readonly grants: Grants;

  constructor(grants: Grants) {
    this.grants = grants;
  }

  /** 资源级判定:null person 只吃 `*` 基线;未知/悬空资源一律 false(fail-closed)。 */
  can(principal: string | null, resourceId: string, action: ResourceAction): boolean {
    return this.grants.allows(principal, resourceId, action === "use" ? "use" : "read");
  }

  /** 批量过滤(执行面物化用):留下=有权,顺序不变。 */
  filter(principal: string | null, resourceIds: string[], action: ResourceAction): string[] {
    return resourceIds.filter((id) => this.can(principal, id, action));
  }

  /**
   * 路径 → 资源 id。三形同判(issue#285):catalog 的 `path` 一列混了绝对路径(skills/workflows)、
   * 仓内相对(`functions/<name>/function.json`)与裸 family 名(processor)三种形状,
   * 两侧都先过 `toAssetRelative()` 收敛成同一个相对形再比,不再靠「目录名在不在字面量里」判。
   */
  idForPath(logicalPath: string): string | undefined {
    const norm = toAssetRelative(logicalPath);
    const derived = norm.match(/^resources\/(.+?)(?:\.md)?$/);
    if (derived?.[1] !== undefined) return derived[1];
    for (const r of this.grants.resources()) {
      if (toAssetRelative(r.path) === norm) return r.id;
    }
    return undefined;
  }

  /**
   * 路径闸(override 不许旁路):先归位到资源 id 再判;归不了位 = 未知资源,fail-closed。
   * 布尔面保留给「只要一个是/否」的调用方;要区分「未授权」与「形态未登记」用 `pathDecision()`。
   */
  canPath(principal: string | null, logicalPath: string, action: ResourceAction): boolean {
    return this.pathDecision(principal, logicalPath, action).ok === true;
  }

  /**
   * 路径闸的**可区分**结论:`denied` = 资源存在且已登记,只是这个 principal 没权;
   * `unregistered` = 路径归不了位(形态未登记 / catalog 无条目)。
   * 两者必须可分辨 —— 前者该去翻 `grants.json`,后者翻 `grants.json` 永远是什么都查不到,
   * 于是「装了、用不了、不知道为什么」变成不可诊断状态。
   */
  pathDecision(principal: string | null, logicalPath: string, action: ResourceAction): PathDecision {
    const id = this.idForPath(logicalPath);
    if (id === undefined) return { ok: false, reason: "unregistered" };
    return this.can(principal, id, action)
      ? { ok: true, resourceId: id }
      : { ok: false, reason: "denied", resourceId: id };
  }
}

/**
 * 路径闸结论(issue#285):`unregistered` 与 `denied` 不可混为一谈。
 * `denied` 按 principal 判(换个人可能就有权),`unregistered` 与 principal 无关(这条路径
 * 在授权面上根本不存在)—— 所以后者才是「白名单漏登记」的信号,前者是「该给谁授权」的信号。
 */
export type PathDeny = "unregistered" | "denied";

export type PathDecision = { ok: true; resourceId: string } | { ok: false; reason: PathDeny; resourceId?: string };
