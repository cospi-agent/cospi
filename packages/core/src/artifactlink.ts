/**
 * Report↔Artifact 关联面(issue#180)。
 *
 * 一产物 N deliver ⇒ N 行关联(主键含 target),**不动 `effects.once_key` 的单目标语义**
 * (`deliver:<ticketId>:<assignmentId>` 两段形状保持;曾考虑加分支,但唯一索引只在全等串上生效,
 *  且 3 条链拿这段串出断言 ⇒ 改动等于拆 #89 的幂等守卫,故落点选在关联面)。
 *
 * 三件有牙的边界:
 *  1. 幂等:同 (assignment, artifact, target) 重放 = deduped(与 effects.once_key 唯一索引同语义);
 *  2. 跨边界(auditArtifactLinks):缺省不公开 + 悬空即拒;缺内容/摘要不符 ⇒ 点名(不给 ✓);
 *  3. 到期:purge 删关联行,内容逐出**沿用 AssetStore.sweep**(不起第二套保留策略)。
 */
import { createHash } from "node:crypto";
import type { AssetStore } from "./assets.ts";
import type { Db } from "./db.ts";

/** 一条关联:引用只存 asset key + sha256(不是下载 URL,也不内联内容)。 */
export interface ArtifactLink {
  ticketId: string;
  /** 派遣面;`""` = 票级(无派遣)。 */
  assignmentId: string;
  /** asset key(逻辑路径,禁目录穿越 ⇒ AssetStore.safeKey 同形)。 */
  artifactRef: string;
  /** 投递目标 `channel:id` 之类;`""` = 不指向具体目标。 */
  target: string;
  kind?: string | null;
  sha256?: string | null;
  /** 私密 scope(`scope:<id>`);null/缺省 = 不公开 ⇒ 缺省不公开,不是缺省公开。 */
  scope?: string | null;
  ts: string;
  /** issue#289 DEC-07:投递确认时间戳;null=待投,有值=已投(幂等凭据)。 */
  sentTs?: string | null;
}

export interface AuditIssue {
  artifactRef: string;
  target: string;
  reason: "missing" | "hash-mismatch" | "scope-denied";
  detail: string;
}

const sha = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** 关联入列(主键 assignment+artifact+target):已存在同主键 ⇒ deduped(重放不重铸)。 */
export function putArtifactLink(db: Db, link: ArtifactLink): { inserted: boolean; deduped: boolean } {
  const hit = db.$client
    .prepare("SELECT 1 FROM report_artifact WHERE assignment_id = ? AND artifact_ref = ? AND target = ?")
    .get(link.assignmentId, link.artifactRef, link.target);
  if (hit) return { inserted: false, deduped: true };
  db.$client
    .prepare(
      "INSERT INTO report_artifact (assignment_id, artifact_ref, target, ticket_id, kind, sha256, scope, ts) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run(link.assignmentId, link.artifactRef, link.target, link.ticketId, link.kind ?? null, link.sha256 ?? null, link.scope ?? null, link.ts);
  return { inserted: true, deduped: false };
}

/** 按票/派遣/目标/引用查关联(纯查,不带权限判断 ⇒ 权限面在 auditArtifactLinks 或调用方)。 */
export function listArtifactLinks(
  db: Db,
  where: { ticketId?: string; assignmentId?: string; target?: string; artifactRef?: string } = {},
): ArtifactLink[] {
  const rows = db.$client
    .prepare(
      "SELECT assignment_id, artifact_ref, target, ticket_id, kind, sha256, scope, ts, sent_ts FROM report_artifact" +
        " WHERE (? IS NULL OR ticket_id = ?) AND (? IS NULL OR assignment_id = ?) AND (? IS NULL OR target = ?) AND (? IS NULL OR artifact_ref = ?)",
    )
    .all(
      where.ticketId ?? null, where.ticketId ?? null,
      where.assignmentId ?? null, where.assignmentId ?? null,
      where.target ?? null, where.target ?? null,
      where.artifactRef ?? null, where.artifactRef ?? null,
    ) as { assignment_id: string; artifact_ref: string; target: string; ticket_id: string; kind: string | null; sha256: string | null; scope: string | null; ts: string; sent_ts: string | null }[];
  return rows.map((r) => ({
    ticketId: r.ticket_id,
    assignmentId: r.assignment_id,
    artifactRef: r.artifact_ref,
    target: r.target,
    kind: r.kind,
    sha256: r.sha256,
    scope: r.scope,
    ts: r.ts,
    sentTs: r.sent_ts,
  }));
}

/**
 * 读取/审计一批关联引用。
 * @param opts.strict 缺文件/摘要不符是否升级成 rejected(缺省 true = fail-closed;false 只点名不挡)
 * @param opts.authorize 权限面注入(缺省全放行 ⇒ **权限由调用方给**,本模块不猜 grants 形制)
 */
export function auditArtifactLinks(
  store: AssetStore,
  links: ArtifactLink[],
  opts: { strict?: boolean; authorize?: (link: ArtifactLink) => boolean } = {},
): { readable: ArtifactLink[]; issues: AuditIssue[]; rejected: AuditIssue[] } {
  const strict = opts.strict ?? true;
  const readable: ArtifactLink[] = [];
  const issues: AuditIssue[] = [];
  const rejected: AuditIssue[] = [];
  for (const l of links) {
    if (opts.authorize && !opts.authorize(l)) {
      const issue: AuditIssue = { artifactRef: l.artifactRef, target: l.target, reason: "scope-denied", detail: `grant 查不到(scope=${l.scope ?? "null"},target=${l.target}):按默认 deny 拒读` };
      issues.push(issue);
      if (strict) rejected.push(issue);
      continue;
    }
    const got = store.get(l.artifactRef);
    if (!got) {
      const issue: AuditIssue = { artifactRef: l.artifactRef, target: l.target, reason: "missing", detail: `引用落空:资产面没有 ${l.artifactRef}` };
      issues.push(issue);
      if (strict) rejected.push(issue);
      continue;
    }
    if (l.sha256 && sha(got.data) !== l.sha256) {
      const issue: AuditIssue = { artifactRef: l.artifactRef, target: l.target, reason: "hash-mismatch", detail: `摘要不符:登记 ${l.sha256} ≠ 实际 ${sha(got.data)}(引用不可信,拒作依据)` };
      issues.push(issue);
      if (strict) rejected.push(issue);
      continue;
    }
    readable.push(l);
  }
  return { readable, issues, rejected };
}

/** issue#289 DEC-07:投递确认——给指定(票,派遣,目标)的关联行落 sent_ts。返回更新行数(0=行不存在或已确认)。 */
export function markArtifactSent(db: Db, opts: { ticketId: string; assignmentId: string; target: string; ts?: string }): number {
  const ts = opts.ts ?? new Date().toISOString();
  const r = db.$client
    .prepare("UPDATE report_artifact SET sent_ts = ? WHERE ticket_id = ? AND assignment_id = ? AND target = ? AND sent_ts IS NULL")
    .run(ts, opts.ticketId, opts.assignmentId, opts.target);
  return Number((r as { changes: number }).changes);
}
/** 关联行逐出(报告过期 ⇒ 关联行删,内容交给 AssetStore.sweep)。返回删掉行数。 */
export function purgeArtifactLinks(db: Db, opts: { beforeTs?: string; ticketIds?: string[] } = {}): number {
  const ids = opts.ticketIds ?? [];
  // 空条件 = 全表删,不给这个口子(调用方必须至少给 beforeTs 或 ticketIds 之一)。
  if (!opts.beforeTs && ids.length === 0) return 0;
  const rows = db.$client
    .prepare("SELECT COUNT(*) AS c FROM report_artifact WHERE (? IS NULL OR ts < ?)" + (ids.length ? ` AND ticket_id IN (${ids.map(() => "?").join(",")})` : ""))
    .get(opts.beforeTs ?? null, opts.beforeTs ?? null, ...ids) as { c: number } | undefined;
  const before = rows?.c ?? 0;
  if (before === 0) return 0;
  db.$client
    .prepare("DELETE FROM report_artifact WHERE (? IS NULL OR ts < ?)" + (ids.length ? ` AND ticket_id IN (${ids.map(() => "?").join(",")})` : ""))
    .run(opts.beforeTs ?? null, opts.beforeTs ?? null, ...ids);
  return before;
}
