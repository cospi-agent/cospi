export { openDb, migrate } from "./db.ts";
export { Engine, BusyError } from "./engine.ts";
export { WikiIndex } from "./wiki.ts";
export type { WikiHit, WikiPageRef, WikiPage } from "./wiki.ts";
export type { SubmitInput, LedgerRecord, Stage, TicketRow, AssignmentRow, TriggerQueueRow } from "./engine.ts";
export { principalOf, setPrincipal, type Principal } from "./principal.ts";
export { decideNext, confidenceOf, sanitizeReport, type TriageState, type TriageBudget, type TriageDecision, type TriageAction } from "./triage.ts";
export { resolveEvidence, redactPii, type ResolveResult, type EvidenceRefLike } from "./l3.ts";
export { replayCompare, replayStats, candidateDue, checkPatchPaths, decaySkills, capSkills, DENY_PATHS, type ReplayOutcome, type ReplayCompareResult } from "./selfdev.ts";
export { OtlpExporter, type OtlpConfig } from "./otlp.ts";
export { resolveSecrets, hasInlineSecrets } from "./secrets.ts";

// ---- 数据面契约(ORM 对接):schema=表真相源;表达式助手同口再出,消费方只依赖 @cospi/core ----
export * as schema from "./schema.ts";
export type { Db } from "./db.ts";
export { eq, and, or, not, sql, desc, asc, inArray, isNull, isNotNull, gte, gt, lte, lt, ne, like, between, exists, count, sum, avg, max, min } from "drizzle-orm";
export { LocalAssetStore, archivePage, putFile, DEFAULT_SWEEP } from "./assets.ts";
export type { AssetStore, AssetMeta, AssetPutInput, SweepPolicy } from "./assets.ts";
export { WorkspaceStore } from "./workspace.ts";
export type { VfsKind, CurateKind, VfsNodeRow, WorkspaceHit, PendingRow } from "./workspace.ts";
export { HooksRunner } from "./hooks.ts";
export type { HookEvent, HookHandler, HookCtx, HookEngine, HooksConfig, HookEntry } from "./hooks.ts";
export { PathGuard, TicketPaths, PathEscapeError, DirtyGateError, assertLogicalPath, writeAtomic, runtimeLayout, ensureRuntime, finalizeTicket, assetVersion, checkDirtyGate, ticketAssetStamp, buildManifest, readManifest, MANIFEST_NAME, TOP_LEVEL_WHITELIST, RESIDENT_DIRS } from "./paths.ts";
export type { Violation, PathGuardOptions, RuntimeLayout, FinalizeResult, AssetVersion, TicketTier, CreateManifest } from "./paths.ts";
export { PERMISSIONS, DEFAULT_PLUGIN_PERMISSIONS, validatePermissions, type Permission } from "./perms.ts";