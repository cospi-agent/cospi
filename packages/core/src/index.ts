export { drizzleFrom, migrate } from "./db.ts";
export type { SqliteDriver, SqliteStmt, SqlParam } from "./db.ts";
export { openDb } from "./sqlite-node.ts";
export { openEngine } from "./local.ts";
export { ACTION_REF_PREFIX, ACTION_REF_KEY, actionRefOf, isActionRef, resolveActionRef } from "./action.ts";
export type { ActionRefLedger, ActionRefLike, ActionRefOutcome, ActionRefService } from "./action.ts";
export { Engine, BusyError, DEFAULT_STAGE_TRANSITIONS } from "./engine.ts";
export type { EngineOpts } from "./engine.ts";
// issue#321 票面主体①的拼装/解析口:三段串 `@<instance>/<lane>/<identity>` 的唯一真源。
export { formatTrigger, parseTrigger, triggerChannel, triggerUser, replyAddress, TRIGGER_NO_INSTANCE, TRIGGER_NO_IDENTITY } from "./trigger.ts";
export type { TriggerParts } from "./trigger.ts";
export { runDecision, DECISION_POINTS, decisionSlotWarnings } from "./decision.ts";
export { DOMAINS, ROLES, ROLE_DOMAINS, LEGACY_PERMISSION_MAP, effectiveDomains } from "./perms.ts";
export type { Domain, Role } from "./perms.ts";
export { ProcessorRegistry, ProcessorScanner, capsCover, processorCatalogCount, processorRoster } from "./processor.ts";
export type { ProcessorDef, ProcessorFamily, ProcessorScanRule, ProcessorRow, ProcessorRosterRow, AgentCard } from "./processor.ts";
export { Inbox } from "./inbox.ts";
export type { InboxItem, InboxLines } from "./inbox.ts";
// 对话回合落票整改:config/chat.json 解析(纯函数;daemon/CLI 各自热读,非法=抛→400/fail-closed)。
export { parseChatConfig, type ChatConfig } from "./chatconfig.ts";
export type { DecisionMode, DecisionPoint, DecisionStep, DecisionInput, DecisionResult, DecisionProviders, DecisionPointSpec, RuleHit, SlotOutcome } from "./decision.ts";
export { WikiIndex } from "./wiki.ts";
export type { WikiHit, WikiPageRef, WikiPage } from "./wiki.ts";
export type { SubmitInput, InlineExecResult, LedgerRecord, Stage, TicketSource, TicketRow, AssignmentRow, TriggerQueueRow, RecordEventInput, DecisionLogRow } from "./engine.ts";
export { assembleAnalysis, analysisPrompt, renderAnalysisData } from "./analysis.ts";
export type { AnalysisScope, AnalysisAgg, AnalysisGroup, AnalysisData, AnalysisRefusal, AnalysisResult } from "./analysis.ts";
export { principalOf, setPrincipal, type Principal } from "./principal.ts";
// 身份/管理权限判定面(单一真源):轴一「有没有身份」与轴二「是不是管理档」两条互不相干的轴 + 一张访问面档位表。
export {
  ANON_USER,
  isPrincipal,
  isSharedTicket,
  isAdmin,
  viewScopeOf,
  visibleTo,
  visibleSubjects,
  holdsReadAll,
  operableTo,
  READ_ALL_RESOURCE,
  READ_PERSON_PREFIX,
  OP_PERSON_PREFIX,
  rankAtLeast,
  SCOPE_RANK,
  ACCESS_FACES,
  WORKER_FACES,
  rankOfPath,
  workerAllowed,
  pathAllowed,
  type AccessRank,
  type ViewScope,
} from "./access.ts";
export { decideNext, confidenceOf, sanitizeReport, type TriageState, type TriageBudget, type TriageDecision, type TriageAction } from "./triage.ts";
export { resolveEvidence, redactPii, type ResolveResult, type EvidenceRefLike } from "./l3.ts";
export { replayCompare, replayStats, candidateDue, checkPatchPaths, decaySkills, capSkills, DENY_PATHS, type ReplayOutcome, type ReplayCompareResult } from "./selfdev.ts";
export { proposeEvolution } from "./evolve.ts";
export { OtlpExporter, otlpLogsSink, type OtlpConfig, type CursorStore, type Cursor } from "./otlp.ts";
// issue#186 引用形态统一面(与 grants.ts 的 ResourceResolver 授权闸分职):登记表 + 双命名空间标记 + 键派生。
export {
  ResolverRegistry,
  defaultResolvers,
  isResolverRef,
  resolverRefPath,
  resolverKeysFromConfig,
  danglingResolverDecls,
  resolverDecls,
  pluginResolvers,
  type RefParts,
  type RefKind,
  type RefLayer,
  type ResolverEntry,
  type ResolveOutcome,
} from "./resolver.ts";
// issue#87 A7②:daemon 运行日志流可插拔出库(LogSink 契约 + fan-out 管线:统一脱敏/失败退避/丢弃计数)
export { LogSinkHub, type LogSink, type LogSinkHubOptions, type SinkStats } from "./logsink.ts";
export { resolveSecrets, hasInlineSecrets, isSensitivePath, isSensitiveFileName, isTemplateConfigPath, findSecretText, redactSecrets, payloadLeaks, payloadLeakNames, SecretVault, TEMPLATE_CONFIG_NAMES, SENSITIVE_GLOBS, RUNTIME_ARTIFACT_GLOBS, isRuntimeArtifactName, type RedactResult } from "./secrets.ts";

// issue#101 插件 env 声明与 scope 管理(键形/引用解析/过期判定/清单聚合纯函数面;值照旧零明文出口)
export { ENV_NAME_RE, SECRET_ENV_HINT, ENV_EXPIRING_LEAD_MS, envExpired, envKeyFor, envDeclKey, envDeclKeys, parseEnvKeyName, envSpaceOf, envRefName, envKeysFor, envDeclsOf, envGet, envDeclIssues, parseEnvExpiry, envEntries } from "./envdecl.ts";
export { MAGPIE_ENV_NAMES, isMagpieEnvName, type EnvScopeKey, type EnvNeed } from "./envdecl.ts";
export type { PluginEnvDecl, EnvDeclSource, EnvRowLike, EnvEntryView } from "./envdecl.ts";

// issue#52 受控 sync 插件面数据原语(导出脱敏/幂等导入;网络协议归 marketplace 插件)
export { SyncStore, type SyncRecord, type SyncCursor, type SyncDelta, type SyncImportResult } from "./sync.ts";
export { loadFunction, listFunctions, fnResources, recordFnRun, runFunction, deployFunction, removeFunction, type FunctionManifest, type FunctionAsset, type FnRunResult, type RunnerLike, type FnAuthorizer } from "./functions.ts";

// ---- 数据面契约(ORM 对接):schema=表真相源;表达式助手同口再出,消费方只依赖 @cospi/core ----
export * as schema from "./schema.ts";
export type { Db } from "./db.ts";
export { eq, and, or, not, sql, desc, asc, inArray, isNull, isNotNull, gte, gt, lte, lt, ne, like, between, exists, count, sum, avg, max, min } from "drizzle-orm";
export { LocalAssetStore, archivePage, putFile, DEFAULT_SWEEP } from "./assets.ts";
export type { AssetStore, AssetMeta, AssetPutInput, SweepPolicy } from "./assets.ts";
export { WorkspaceStore } from "./workspace.ts";
export type { VfsKind, CurateKind, VfsNodeRow, WorkspaceHit, PendingRow } from "./workspace.ts";
export { EventBus, Scheduler, parseEvery, cronMatches, isEventSource, ROUTE_SELECTED_EVENT } from "./events.ts";
export type { SysEvent, EventSource, Schedule, OccurrenceState, OccurrenceJournal, OverlapPolicy, ScheduleStore, Subscriber, BusStats, RouteSelectedData } from "./events.ts";
export { Subscriptions } from "./subscription.ts";
export type { SubHandler, SubCtx, SubEngine, SubConfig, Subscription } from "./subscription.ts";
export { loadResources, resourceId, fileVersion } from "./catalog.ts";
export type { Resource } from "./catalog.ts";
// issue#97 分类词表单一真源(webview/插件/CLI/生成期共用;镜像对账见 marketplace/skills 仓 tools/validate.mjs)
export { CATEGORY_IDS, UNCATEGORIZED, isCategory, categoryOf, groupByCategory } from "./categories.ts";
export type { Category } from "./categories.ts";
export { Grants, ResourceResolver, importGrantsText, normalizeGrantSubject } from "./grants.ts";
export type { GrantLevel, GrantRow, DanglingGrant, DefaultPolicy, ResourceInput, ResourceAction, GrantsTruth, GrantsFile, GrantsFileEntry } from "./grants.ts";
export { resolveRuntime, DURABILITY } from "./runtime.ts";
// issue#76 四层 Storage 缝接口族(DESIGN §13):版本/部署存储 + 内容取用协议;CursorStore 在 otlp。会话状态单真源 = tool_history(DEC-28 / #317:SessionStore 退场)。
export {
  MemVersionStore,
  SqliteDeployStore,
  contentDigest,
  verifyContent,
  entriesFromArchive,
  type AssetEntry,
  type AssetVersionManifest,
  type ContentProvider,
  type VersionStore,
  type ActivationRecord,
  type DeployStore,
} from "./stores.ts";
export { Deployer, type DeployStages, type DeployInput } from "./deploy.ts";
export { DirVersionStore, GitObjectProvider, materialize } from "./localstores.ts";
export type { RuntimeContext, NodeIdentity } from "./runtime.ts";
export { WorkView, lowerResourcePath } from "./workview.ts";
export type { LowerEntry, UpperView, WorkspaceView } from "./workview.ts";
export { PathGuard, TicketPaths, PathEscapeError, CasConflictError, ArchiveError, assertLogicalPath, isFlatName, FLAT_NAME_RE, writeAtomic, writeCas, runtimeLayout, ensureRuntime, finalizeTicket, readArchive, archiveToManifest, assetManifestStamp, RESIDENT_DIRS } from "./paths.ts";
export type { Violation, PathGuardOptions, RuntimeLayout, FinalizeResult, FinalizeOptions, TicketTier, ArchiveFile } from "./paths.ts";
export { PERMISSIONS, DEFAULT_PLUGIN_PERMISSIONS, validatePermissions, type Permission } from "./perms.ts";
export { checkAssetStamp, PURE_HOST, AssetStampError, type AssetStamp, type AssetGate, type EngineHost } from "./host.ts";

// ---- issue#34 运行期零变更守卫 + 被忽略文件面板 ----
export { createDriftGuard, enumerateIgnored, classifyIgnored, resolveIgnoredPath, checkUnignoredSecrets, IGNORED_CATEGORIES } from "./drift.ts";
export type { DriftEngine, DriftGuard, DriftGuardOptions, DriftMode, DriftPreserve, DriftArchive, DriftFileChange, DriftSnapshot, DriftScanResult, DriftPatchResult, DriftPropose, DriftProposeInput, DriftProposeResult, IgnoredFile, IgnoredCategory, IgnoredCategoryTotal, IgnoredListing, IgnoredOptions } from "./drift.ts";
// issue#122 场景路由组①:config/routes.json 场景表 + 解析器(纯函数,零宿主导入;档位词表单一真源)
export { MODEL_CLASSES, SCENE_ROUTINGS, BYPASS_SCENE, isModelClass, parseRoutes, sceneOf, sceneChainOf, sceneBudgetOf, resolveSceneName, resolveRoute } from "./routes.ts";
export type { ModelClass, SceneRouting, SceneBudgetConfig, SceneConfig, RoutesConfig, SceneChainOpts, PrincipalBudget, SceneBudgetSource, SceneBudgetView, SceneLevel, SceneQuery, SceneResolution, RouteQuery, RouteSelection } from "./routes.ts";

// issue#127/#129 输出契约(OutputDoc/Zod 单一真源 + 内置报表类 format 注册表 + applyDelta reducer + 帧折叠)
export {
  z,
  OUTPUT_PROTOCOL_VERSION,
  OUTPUT_FORMAT_ID_RE,
  OutputFieldSchema,
  TextBlockSchema,
  TableBlockSchema,
  KeyValueBlockSchema,
  ToolTraceBlockSchema,
  FourLineSchema,
  FourLineBlockSchema,
  ApprovalBlockSchema,
  FormBlockSchema,
  DividerBlockSchema,
  OutputBlockSchema,
  OutputErrorSchema,
  OutputDocSchema,
  OutputRefSchema,
  ReportDocSchema,
  ApprovalDocSchema,
  BriefDocSchema,
  BUILTIN_OUTPUT_FORMATS,
  OutputFormatRegistry,
  formatRegistry,
  qualifyFormatId,
  outputFormatList,
  outputFormatGet,
  renderOutputFormatsJson,
  renderOutputFormatsMd,
  OutputDeltaSchema,
  applyDelta,
  OutputFrameSchema,
  initialOutputFoldState,
  foldOutputFrame,
  foldOutputFrames,
  streamDoc,
  OutputDocToText,
  ChannelCapabilitiesSchema,
  formatsForCapabilities,
  channelSupportsFormat,
  canStreamOutput,
  deliverOutput,
  recordFinalOutput,
  observeFinalFrames,
  abortableOutputFrames,
  OutputFrameQueue,
  outputRetryAfterMs,
  OutputSnapshotCoalescer,
  OutputConfigSchema,
  DEFAULT_OUTPUT_CONFIG,
  parseOutputConfig,
  resolveChannelOutput,
} from "./output.ts";
// issue#134 G5:按渠道过滤的 format 目录读接口(工具面共用:渠道偏好→能力位两步收窄)。
export { listFormatsForChannel, getFormatForChannel } from "./outputCatalog.ts";
export type {
  OutputField,
  FourLine,
  OutputBlock,
  OutputBlockType,
  OutputErrorBody,
  OutputContext,
  ChatTurnContext,
  OutputDoc,
  OutputRef,
  OutputFormatSpec,
  OutputDelta,
  OutputFrame,
  OutputFoldState,
  OutputFrameOutcome,
  OutputFoldResult,
  ChannelCapabilities,
  OutputChannel,
  DeliverResult,
  OutputEffectQueue,
  OutputDurableClose,
  DurableFinalResult,
  AbortableFrameStream,
  SnapshotCoalescerOptions,
  OutputConfig,
} from "./output.ts";

// Report↔Artifact 关联面(issue#180):一产物 N deliver = N 行(主键含 target);once_key 单目标语义不动。
export { putArtifactLink, listArtifactLinks, auditArtifactLinks, purgeArtifactLinks, markArtifactSent } from "./artifactlink.ts";

// #292 员工依赖解析:能力集合 → 引用集 + 版本/兼容性校验;登记进 resource_catalog(不新建第二个装配真源)。
export { resolveEmployeeDependencies, classifyRef } from "./assembly.ts";
export type { CapabilitySet, DependencyConflict, ResolvedDependency, DependencyResult, ResolveOpts } from "./assembly.ts";
export { listWorkProducts, recordWorkProducts, readWorkProducts, sweepAndPurge, fileExists, fileHashMatches, assetRef, DEFAULT_CAPTURE_LIMITS } from "./assets/capture.ts";
export type { ArtifactLink, AuditIssue } from "./artifactlink.ts";
