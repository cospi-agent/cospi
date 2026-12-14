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

export { LocalAssetStore, archivePage, putFile, DEFAULT_SWEEP } from "./assets.ts";
export type { AssetStore, AssetMeta, AssetPutInput, SweepPolicy } from "./assets.ts";
export { HooksRunner } from "./hooks.ts";
export type { HookEvent, HookHandler, HookCtx, HookEngine, HooksConfig, HookEntry } from "./hooks.ts";
export { PathGuard, TicketPaths, PathEscapeError, DirtyGateError, assertLogicalPath, writeAtomic, runtimeLayout, ensureRuntime, finalizeTicket, assetVersion, checkDirtyGate, ticketAssetStamp, buildManifest, readManifest, MANIFEST_NAME, TOP_LEVEL_WHITELIST, RESIDENT_DIRS } from "./paths.ts";
export type { Violation, PathGuardOptions, RuntimeLayout, FinalizeResult, AssetVersion, TicketTier, CreateManifest } from "./paths.ts";
export { PERMISSIONS, DEFAULT_EXT_PERMISSIONS, validatePermissions, type Permission } from "./perms.ts";