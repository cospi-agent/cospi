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

export type GrantLevel = "read" | "use";
export type DefaultPolicy = "deny" | "public";
export type ResourceInput = Pick<Resource, "id" | "type" | "path"> & Partial<Pick<Resource, "title" | "description" | "version">>;

export interface GrantRow {
  id: number;
  subject: string;
  resource_id: string;
  level: GrantLevel;
  created_ts: string;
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

/** 组名归一:统一 `@name` 前缀(`eng` ≡ `@eng`),存储与匹配同法。 */
function normalizeGroup(group: string): string {
  const name = group.trim();
  return name.startsWith("@") ? name : `@${name}`;
}

/** subject 归一:组段统一 `@name`;person:* 原样。 */
function normalizeSubject(subject: string): string {
  return subject.startsWith("group:") ? `group:${normalizeGroup(subject.slice(6))}` : subject;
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

export class Grants {
  private readonly db: Db;
  private readonly defaultPolicy: DefaultPolicy;

  constructor(db: Db, opts: { defaultPolicy?: DefaultPolicy } = {}) {
    this.db = db;
    this.defaultPolicy = opts.defaultPolicy ?? "deny";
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

  /** 扫描结果登记(懒同步):upsert 在扫的、移除已消失的;授权行一律不动(资源增删不改 grant)。 */
  syncCatalog(scanned: Resource[]): void {
    const seen = new Set<string>();
    for (const r of scanned) {
      const id = catalogResourceId(r);
      seen.add(id);
      this.upsertResource({ ...r, id });
    }
    for (const row of this.db.select({ id: resourceCatalog.id }).from(resourceCatalog).all()) {
      if (!seen.has(row.id)) this.removeResource(row.id);
    }
  }

  // ---------- grant:独立关系记录(不复制资源、不建人) ----------

  /** 同 (subject, resource_id) 只留一条:重发覆盖 level,note 未给则保留。 */
  grant(subject: string, resourceId: string, level: GrantLevel, note?: string): void {
    const s = normalizeSubject(subject);
    const existing = this.db.select().from(resourceGrant).where(and(eq(resourceGrant.subject, s), eq(resourceGrant.resource_id, resourceId))).get();
    if (existing) {
      this.db.update(resourceGrant).set({ level, note: note ?? existing.note }).where(eq(resourceGrant.id, existing.id)).run();
    } else {
      this.db.insert(resourceGrant).values({ subject: s, resource_id: resourceId, level, created_ts: now(), note: note ?? null }).run();
    }
  }

  revoke(subject: string, resourceId: string): boolean {
    const s = normalizeSubject(subject);
    const existing = this.db.select({ id: resourceGrant.id }).from(resourceGrant).where(and(eq(resourceGrant.subject, s), eq(resourceGrant.resource_id, resourceId))).get();
    if (!existing) return false;
    this.db.delete(resourceGrant).where(eq(resourceGrant.id, existing.id)).run();
    return true;
  }

  grants(): GrantRow[] {
    return this.db.select().from(resourceGrant).all()
      .map((r) => ({ id: r.id, subject: r.subject, resource_id: r.resource_id, level: r.level as GrantLevel, created_ts: r.created_ts, note: r.note }));
  }

  // ---------- 组:人进组得权限、离组失权限,授权条目不动 ----------

  addMember(personId: string, group: string): void {
    const g = normalizeGroup(group);
    const existing = this.db.select({ person_id: personGroup.person_id }).from(personGroup)
      .where(and(eq(personGroup.person_id, personId), eq(personGroup.group_name, g))).get();
    if (!existing) this.db.insert(personGroup).values({ person_id: personId, group_name: g, created_ts: now() }).run();
  }

  removeMember(personId: string, group: string): boolean {
    const g = normalizeGroup(group);
    const existing = this.db.select({ person_id: personGroup.person_id }).from(personGroup)
      .where(and(eq(personGroup.person_id, personId), eq(personGroup.group_name, g))).get();
    if (!existing) return false;
    this.db.delete(personGroup).where(and(eq(personGroup.person_id, personId), eq(personGroup.group_name, g))).run();
    return true;
  }

  members(group: string): string[] {
    return this.db.select({ person_id: personGroup.person_id }).from(personGroup)
      .where(eq(personGroup.group_name, normalizeGroup(group))).all().map((r) => r.person_id);
  }

  // ---------- 检查期解析(懒)与两个方向检测 ----------

  /** 检查期解析 subject:person 精确 + `*` + 所在组;identity 无关(grant 键在 person id,认领只是映射)。
   *  资源侧命中 = 精确 resource_id 或 `*` 通配行;null person 只吃 `*` subject(匿名基线)。 */
  private matching(personId: string | null, resourceId: string): GrantRow[] {
    const groups = personId === null
      ? []
      : this.db.select({ g: personGroup.group_name }).from(personGroup).where(eq(personGroup.person_id, personId)).all()
        .map((r) => normalizeSubject(`group:${r.g}`));
    const subjects = ["*", ...(personId === null ? [] : [`person:${personId}`]), ...groups];
    return this.db.select().from(resourceGrant)
      .where(and(inArray(resourceGrant.resource_id, [resourceId, "*"]), inArray(resourceGrant.subject, subjects)))
      .all()
      .map((r) => ({ id: r.id, subject: r.subject, resource_id: r.resource_id, level: r.level as GrantLevel, created_ts: r.created_ts, note: r.note }));
  }

  /** 生效档位:null = 无权。不在 catalog(悬空)恒 null——拒绝调用,不静默。 */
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

  /** 悬空 grant:resource_id 已不在 catalog(删资源后的引用完整性)。`*` 通配行恒不悬空。 */
  dangling(): DanglingGrant[] {
    const ids = new Set(this.db.select({ id: resourceCatalog.id }).from(resourceCatalog).all().map((r) => r.id));
    return this.grants().filter((g) => g.resource_id !== "*" && !ids.has(g.resource_id)).map(({ subject, resource_id, level }) => ({ subject, resource_id, level }));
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
}
