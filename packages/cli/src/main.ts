#!/usr/bin/env node
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openEngine, ACCESS_FACES, WORKER_FACES, envEntries, envDeclKey, envDeclsOf, envDeclIssues, parseEnvExpiry, envExpired, parseEnvKeyName, type EnvEntryView, EventBus, Scheduler, Subscriptions, decideNext, decisionSlotWarnings, Grants, ResourceResolver, importGrantsText, normalizeGrantSubject, resolveRuntime, loadResources, openDb, OtlpExporter, otlpLogsSink, LogSinkHub, resolveSecrets, hasInlineSecrets, payloadLeaks, checkUnignoredSecrets, LocalAssetStore, putFile, DEFAULT_SWEEP, sweepAndPurge, PathGuard, WorkspaceStore, finalizeTicket, ensureRuntime, writeAtomic, createDriftGuard, listFunctions, runFunction, deployFunction, removeFunction, schema, sql, eq, and, inArray, isNotNull, like, triggerChannel, triggerUser, formatTrigger, parseRoutes, sceneBudgetOf, CATEGORY_IDS, UNCATEGORIZED, categoryOf, groupByCategory, isCategory, type ScheduleStore, type SubConfig, type OtlpConfig, type TicketRow, type RoutesConfig, type OutputConfig, parseOutputConfig, listFormatsForChannel, getFormatForChannel, DEFAULT_PLUGIN_PERMISSIONS } from "@cospi/core";
import { createGwServer, ensureGwConfig, makeAuthGate, type GwConfig, type OAuthConfig, type PrincipalDef } from "@cospi/modelgw";
import { Supervisor } from "@cospi/kernel";
import type { Engine, NodeIdentity } from "@cospi/core";
import { workerPrompt } from "./workerPrompt.ts"; // issue#134 G5:worker prompt 组装拆出(tests/output-test.mjs ③ 断真实形状)
import { mountPanel } from "@cospi/webview";
import { makePanelSkills } from "./skillspanel.ts";
import { handleMcpProxy, parseMcpServerConfig, proxyMcpEntry } from "./mcpproxy.ts";
import { activeFeeds, isOfficialFeed } from "./assetfeed.ts"; // issue#288:分发源三面的一处可查口
import { handlePasskey } from "./passkey.ts";
import { DiscoveryCache, parseOidc, PendingAuths, type OidcConfig } from "./oidc.ts";
import { handleOidc, type OidcFaceDeps } from "./oidc-login.ts";
import { Router, Triage } from "@cospi/router";
import { ChannelManager } from "@cospi/channel";
import { RepoFs } from "@cospi/repofs";
import { ExecRegistry, PluginHttpRegistry, PluginHost, collectPiExtensions, gatePiExtensionLaunch, piExtensionCatalog, listPiExtensions, installPlugin, inspectPlugin, upgradePlugin, outdatedPlugins, listMarketplace, listMarketplaceAll, listPlugins, listSources, addSource, removeSource, setDefaultSource, marketUrl, probeFeedSources, removePlugin, setEnabled, setMarketUrl, detectHostCapabilities, detectCoreVersion, hostGateReason, manifestGateReason, type ExecProvider, type MarketplacePlugin, type PluginEntry } from "@cospi/plugin";
import { ProcessorRegistry } from "@cospi/core";
import { readManifest, resolveStateDir, MANIFEST_NAME, TOP_LEVEL_WHITELIST } from "./manifest.ts"; // create 策略(manifest/白名单/根解析)归 cli:core 不点名用户目录
import { askPm, detectPm, isPm, applyManagedFiles, scaffoldRepo, planCreateTarget, askLine, askUserName, askRemote, askPortPick, probePortFree, findFreePort, portOccupant, systemUserName } from "./scaffold.ts";
import { checkDeps, cliVersion, readDaemonPid, readGwPortAt, runMigrations, runUpgrade, stopDaemon, upgradeStatus, type UpgradeReport } from "./upgrade.ts";
import { probeNode } from "./nodehealth.ts";
import { apiHostAt, apiUrlHost, assertExposureAllowed, isLoopback, readListenHostAt, resolveListenHost } from "./listen.ts";
import { cmdAcp } from "./acp.ts";
import { cmdTui } from "./tui.ts";
import {
  BUILTIN_TEMPLATES,
  addTemplateSource,
  askComma,
  askGrouped,
  askTemplate,
  installTemplate,
  listInstalledTemplates,
  listTemplateFeed,
  listTemplateFeedsAll,
  listTemplateSources,
  loadTemplate,
  planTemplate,
  probeTemplateSources,
  removeTemplate,
  removeTemplateSource,
  resolveTemplate,
  setDefaultTemplateSource,
  templateFeedUrl,
  updateTemplate,
  type TemplatePlan,
  type TemplateSelection,
} from "./template.ts";
import { dirHash, fetchSkillFiles, installSkill, loadSkillIndex, readSkillLock, readSkillSources, removeSkill, skillSecurityGates, writeSkillSources, parseSkillEnvDecls, skillEnvProblems, DEFAULT_SKILLS_URL, type SkillIndexEntry } from "./skillstore.ts";
import { exportEmployee, importEmployee } from "./employeestore.ts";
import { installEmployee, upgradeEmployee, uninstallEmployee } from "./employeelifecycle.ts";
import { createHash } from "node:crypto";
import { setPluginReloader, adminRouter, recordOtlpFlush } from "./routes.ts";
import { createDriftPropose } from "./drift-mr.ts"; // issue#38:漂移转 MR 的装配线(认仓 + 建进化票)
import { skillResourceId, skillView, skillsInventory } from "./skills.ts";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { WriteLock, withWriteLock } from "./lock.ts";
import { checkPrincipal, createPrincipalTouch, ensureMasterKey, issueToken, masterKeys, maskToken, readPrincipals, requestMode, revokeScopeForUser, revokeToken, rotateToken } from "./tokens.ts"; // issue#246/#247:主钥匙供给口 + doctor 的「谁能进来」两行读同一份真源;#261:last_used_ts 节流回写口
import { alignReposTruth, gitCommit, writeReposConfig } from "./truth.ts";
import { auditGrants } from "./audit.ts";
import { createBackup, restoreBackup } from "./backup.ts";
import { isInstanceRoot, pruneRegistry, readRegistry, registerInstance, registryDir, sameDir, unregisterInstance } from "./instances.ts"; // issue#162:全局实例登记表(任意落点的实例都要登记/注销)

const stateDir = resolveStateDir(); // P0-1:COSPI_HOME → 含 cospi.json 的最近祖先(create 建的仓库根)→ 兼容 .cospi
// 单写者闸的持锁句柄:必须声明在命令派发之前(派发是模块顶层执行的,放后面会撞 TDZ)。
let grantWriteLock: (() => void) | null = null;
const gwPath = join(stateDir, "gw.json");
const pidPath = join(stateDir, "daemon.pid");

/** issue#81:本机 daemon API 基址(CLI helper 同口径:监听解析 flag>配置>env>默认,0.0.0.0/:: 内部走环回)。 */
function daemonBase(): string {
  return `http://${apiUrlHost(readListenHostAt(stateDir, process.env.COSPI_HOST))}:${readGwPort()}`;
}

function readGwPort(): number {
  return readGwPortAt(stateDir);
}

/**
 * issue#122/#123:config/routes.json 场景表(资产版本层)。
 * 缺文件 = 未配置场景(现行为零破坏,返回 undefined);存在但坏 = 可行动中文报错 fail-closed(调用方拒启/拒派,不静默回退)。
 */
function loadRoutes(dir: string): RoutesConfig | undefined {
  const p = join(dir, "config", "routes.json");
  if (!existsSync(p)) return undefined;
  return parseRoutes(readFileSync(p, "utf8"));
}

/** issue#125/#101 §7:gw.json 里 alias 的 key 若写 `env:VAR` 引用,返回变量名(健康联动查该 env 是否已标失效)。 */
function aliasEnvRef(gwPath: string, aliasKey: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(gwPath, "utf8")) as { aliases?: Record<string, { key?: unknown }> };
    const key = raw.aliases?.[aliasKey]?.key;
    return typeof key === "string" && key.startsWith("env:") ? key.slice(4).trim() : null;
  } catch {
    return null;
  }
}

/** issue#123:gw.json aliases 的 class 档位表(alias → s/m/l/xl),供场景 class_cap 过滤与显式 alias 校验。 */
function aliasClassesOf(config: GwConfig): Record<string, string> {
  return Object.fromEntries(Object.entries(config.aliases).map(([k, v]) => [k, v.class]));
}

function gwFilePort(): number | null {
  return existsSync(gwPath) ? readGwPort() : null;
}



function fmtMs(ms: number | null): string {
  return ms === null ? "-" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function printReport(ticket: TicketRow): void {
  console.log(`\n=== report ${ticket.id} (${ticket.stage}) ===\n${ticket.report ?? ""}\n`);
}

/** principals.json:具名票表(token→{user,scope,hard_cny,soft_cny})。每次现读,改文件不重启生效。 */
function loadPrincipals(stateDir: string): Record<string, PrincipalDef> {
  try {
    return JSON.parse(readFileSync(join(stateDir, "principals.json"), "utf8")) as Record<string, PrincipalDef>;
  } catch {
    return {};
  }
}

/** oauth.json(M14 资源服务器配置):缺省=不开 OAuth 面。每次现读,热改。 */
function loadOauth(stateDir: string): OAuthConfig | undefined {
  try {
    return resolveSecrets(JSON.parse(readFileSync(join(stateDir, "oauth.json"), "utf8")) as OAuthConfig);
  } catch {
    return undefined;
  }
}

/**
 * oidc.json(issue#257 依赖方配置):与 oauth.json 各管一侧,不合并。
 * 读不进时**抛**而不是回 undefined——`env:` 引用的密钥缺失属于配置坏了,静默当「没配」会让运维以为登录面在其实不在。
 */
function loadOidc(stateDir: string): OidcConfig | undefined {
  const text = (() => {
    try {
      return readFileSync(join(stateDir, "oidc.json"), "utf8");
    } catch {
      return undefined;
    }
  })();
  return text === undefined ? undefined : parseOidc(text);
}

function panelBudgets(engine: Engine, principals: () => Record<string, PrincipalDef>) {
  const rows: { user: string; used: number; settled: number; reported_external: number; hard: number | null; soft: number | null }[] = [];
  for (const def of Object.values(principals())) {
    if (rows.some((r) => r.user === def.user)) continue;
    // issue#31(b) 两本账分列:面板口径不跨账相加(settled=实测,reported_external=外报)。
    const by = engine.dayCostByBasis(def.user);
    rows.push({
      user: def.user,
      used: Number(by.settled.toFixed(4)),
      settled: Number(by.settled.toFixed(4)),
      reported_external: Number(by.reported_external.toFixed(4)),
      hard: def.hard_cny ?? null,
      soft: def.soft_cny ?? null,
    });
  }
  return rows;
}

/** issue#87 A7②:daemon 日志流 fan-out——tee stdout/stderr 行流进 LogSinkHub(<stateDir>/daemon.log 同一条行流);
 *  口内递归写(如 sink 侧日志)只落原流不进 hub,防自环;fan-out 任何异常绝不拖垮主链。 */
function logFanout(hub: LogSinkHub): void {
  const rest: Record<"out" | "err", string> = { out: "", err: "" };
  let inguard = false;
  for (const key of ["out", "err"] as const) {
    const stream: unknown = key === "out" ? process.stdout : process.stderr;
    const w = stream as { write: (...args: unknown[]) => boolean };
    const orig = w.write.bind(stream);
    w.write = (...args: unknown[]): boolean => {
      const chunk = args[0];
      if (!inguard && (typeof chunk === "string" || chunk instanceof Uint8Array)) {
        inguard = true;
        try {
          rest[key] += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          const lines = rest[key].split("\n");
          rest[key] = lines.pop() ?? "";
          if (lines.length > 0) hub.emit(lines);
        } catch {
          /* fan-out 绝不拖垮主链 */
        } finally {
          inguard = false;
        }
      }
      return orig(...args);
    };
  }
}

async function cmdStart(flags: Record<string, string> = {}): Promise<void> {
  // ONE event plane:进程内唯一 EventBus + 唯一 Scheduler(5s tick)——hooks 订阅、插件 onEvent/every 共用。
  const bus = new EventBus();
  const scheduler = new Scheduler();
  // issue#17(b) 进程锁 + 双启动检查先于一切写(new Engine / 端口落盘 / secret):重复 start 不覆盖 secret 与端口。
  mkdirSync(stateDir, { recursive: true });
  let releaseLock: () => void;
  try {
    releaseLock = new WriteLock(join(stateDir, "write.lock")).acquire();
  } catch (e) {
    console.error(`cospi daemon 启动被拒:${String((e as Error)?.message ?? e)}`);
    process.exit(1);
  }
  const engine = openEngine(stateDir, { bus });
  // issue#87 A7②:daemon 运行日志流(<stateDir>/daemon.log 行流)fan-out 到各 LogSink;
  // 出进程前统一过脱敏收口(vault.redact 同口径),失败退避/丢弃计数归管线,单 sink 绝不拖垮 daemon。
  const logSinks = new LogSinkHub({ redact: (text) => engine.vault.redact(text).text });
  logFanout(logSinks);
  // issue#17(a) env 先于配置:密钥只存 env_kv 时冷启动必须先注入,ensureGwConfig 才解析得了 env:KEY。
  const envCount = engine.envApply();
  if (envCount > 0) console.log(`env: ${envCount} 个库内变量已注入(先于 gw 配置解析)`);
  let config: GwConfig = ensureGwConfig(gwPath);
  if (flags["gw-port"]) {
    config.port = Number(flags["gw-port"]);
    writeFileSync(gwPath, JSON.stringify(config, null, 2)); // 端口覆写落盘:submit/ls/doctor 都从 gwPath 读 base,不落盘就会打到别的 daemon
  }
  // issue#123 场景路由:config/routes.json 启动期装载(fail-closed——坏配置拒启,不静默回退默认)。
  let routes: RoutesConfig | undefined;
  try {
    routes = loadRoutes(stateDir);
  } catch (e) {
    console.error(`cospi start 配置检查失败:${String((e as Error)?.message ?? e).slice(0, 300)}`);
    process.exit(1);
  }
  // 本地/内部凭据(§49,issue#9 P0;#246):主钥匙 = COSPI_TOKEN 优先,否则本机 daemon.secret(0600)。
  // 每机 1 把、重启复用同一把 —— 旧口径每启 randomBytes(32) 重铸,手上唯一可带走的凭据就是一串重启即作废的残影。
  // 只归 CLI/面板/admin,绝不下发执行体(P0-5)。Router/ChannelManager/Triage 的自环调用也带这把(= 现行为)。
  const masterKey = ensureMasterKey(stateDir);
  // issue#31:执行体凭据按派遣现铸(token 绑定 assignment)——不再铸 daemon 级共享 worker 票面。
  const sandbox = process.env.COSPI_SANDBOX
    ? {
        venvPy: process.env.COSPI_QS_PY ?? join(homedir(), ".local/share/cospi/qs-venv/bin/python"),
        image: process.env.COSPI_QS_IMAGE ?? join(homedir(), ".local/share/cospi/qs-workspace/cospi-worker-v3"),
        workspace: process.env.COSPI_QS_WS ?? join(homedir(), ".local/share/cospi/qs-workspace"),
        gwPort: config.port,
      }
    : undefined;
  const supervisor = new Supervisor(engine, Number(process.env.COSPI_SLOTS ?? "4"), {
    sandbox,
    aliases: Object.keys(config.aliases),
    memFloorMb: Number(process.env.COSPI_MEM_FLOOR_MB ?? "2048"),
    gwPort: config.port,
  });
  // worker 型算力槽:插件经 api.exec 注册;Router 对话工具面不消费它(§2 主链:派发必经 Ticket)
  const execs = new ExecRegistry();
  // 插件自有 HTTP 路由(/v1/plugin/<plugin>/…):webapp 渠道等 webhook 型接入的入站面
  const pluginHttp = new PluginHttpRegistry();
  // M9 具名票面:token→已验证身份+scope+预算(文件改动即时生效,不用重启)。P0-5:worker 工作票面并入(scope 只到任务面)。
  const principals = (): Record<string, PrincipalDef> => ({
    ...loadPrincipals(stateDir),
    ...Object.fromEntries(engine.workerTokens().map((t): [string, PrincipalDef] => [t.token, { user: t.user, scope: "worker", assignment: t.assignment ?? undefined }])),
  });
  // P0-4/issue#19:技能/MCP 执行授权统一过 ResourceResolver;默认策略 gw.json grants.defaultPolicy(缺省 deny)。
  const grants = new Grants(engine.db, {
    defaultPolicy: config.grants?.defaultPolicy ?? "deny",
    truth: { path: join(stateDir, "config", "grants.json"), commit: (msg) => gitCommit(stateDir, msg, ["config/grants.json"]) }, // issue#21(a) 写穿:真源=版本化文件
  });
  const resolver = new ResourceResolver(grants);
  // issue#21(a) 真源对齐:config/grants.json → 派生索引整体重建(无文件=从库自举导出+入版本)。
  try {
    const truthPath = join(stateDir, "config", "grants.json");
    if (existsSync(truthPath)) {
      const n = importGrantsText(engine.db, readFileSync(truthPath, "utf8"), truthPath);
      console.log(`grants: 真源对齐 ${n} 条(${truthPath})`);
    } else {
      grants.syncTruth();
      console.log(`grants: 无真源,自举导出(${truthPath})`);
    }
  } catch (e) {
    console.error("grants 真源对齐失败(启动继续,授权以库内为准):", String((e as Error)?.message ?? e).slice(0, 160));
  }
  // issue#21(a) 托管仓库声明同理:config/repos.json → 运行时注册表(派生重建)。
  try {
    const n = alignReposTruth(stateDir);
    console.log(`repos: 真源对齐 ${n} 个注册(config/repos.json)`);
  } catch (e) {
    console.error("repos 真源对齐失败:", String((e as Error)?.message ?? e).slice(0, 160));
  }
  // issue#21(b) 资源 catalog 同步归 daemon boot(grant-audit 从此纯读,不再写库)。
  try {
    grants.syncCatalog(loadResources(stateDir).all);
  } catch (e) {
    console.error("catalog 同步失败:", String(e).slice(0, 120));
  }
  // issue#49:面板「资源」页展示已注册 pi 扩展(来源/alias/readOnlySafe/required/present,与派单物化同一真源)。
  const panelRouter = mountPanel(engine, {
    budgets: () => panelBudgets(engine, principals),
    // issue#150 面板「技能」tab:与 worker 同一把 resolver + 装/卸后重建资源目录(不重建新技能在 .can 里悬空)。
    skills: makePanelSkills({ resolver, grants }),
    // issue#153 插件页面区域:插件 api.page 声明清单(同 pluginHttp registry;iframe 渲染,默认不发 Bearer)。
    pluginPages: () => pluginHttp.listPages(),
    // issue#81:对外宣告地址上板(分享/展示用)。
    ...(config.public_url ? { publicUrl: config.public_url } : {}),
    // issue#77 审批面上板(curate→review + 破坏性四档):admin/panel 视角给数据,普通 principal 缺席=UI 不渲染。
    approvals: () => {
      const { store, close } = workspaceStore();
      try {
        return {
          pending: store.pending().map((r) => ({ id: r.id, kind: r.kind, person_id: r.person_id, path: r.path, status: r.status, created_ts: r.created_ts })),
          stuck: store.stuck().map((r) => ({ id: r.id, kind: r.kind, person_id: r.person_id, path: r.path, status: r.status, created_ts: r.created_ts })),
        };
      } finally {
        close();
      }
    },
    piExtensions: () =>
      collectPiExtensions(stateDir, { runtime: pluginHost?.piExtensions() ?? [] }).decls.map((d) => ({
        name: d.qualifiedName,
        source: d.source,
        aliases: d.aliases ?? [],
        readOnlySafe: d.readOnlySafe === true,
        required: d.required === true,
        enabled: d.enabled,
        present: d.present,
      })),
  });
  // issue#81 监听面:flag > gw.json host > COSPI_HOST > 127.0.0.1(默认零破坏);非环回=对外暴露面,必配 token 否则拒启(fail-closed)。
  const bindHost = resolveListenHost({
    ...(flags.host !== undefined ? { flag: String(flags.host) } : {}),
    ...(typeof config.host === "string" ? { config: config.host } : {}),
    ...(process.env.COSPI_HOST ? { env: process.env.COSPI_HOST } : {}),
  });
  assertExposureAllowed(bindHost, { envToken: process.env.COSPI_TOKEN !== undefined, principals: Object.keys(principals()).length });
  const apiHost = apiUrlHost(bindHost);
  if (!isLoopback(bindHost)) console.warn(`⚠ 监听 ${bindHost}:${config.port} 是对外暴露面(建议反代做 TLS 终止);鉴权/分权/审计包 403 语义保持`);
  const router = config.aliases.router
    ? new Router({
        engine, db: engine.db, gwBaseUrl: `http://${apiHost}:${config.port}/v1`, alias: "router", apiKey: masterKey,
        // issue#123 场景路由:routes.json 存在才接线(解析顺序 显式>个人场景>purpose>default_alias;空/缺省=现行为零破坏)。
        ...(routes ? { routes, aliasClasses: aliasClassesOf(config), defaultAlias: config.default_alias } : {}),
      })
    : undefined;
  const timeoutMs = Number(process.env.COSPI_WORKER_TIMEOUT_S ?? "900") * 1000;
  // 渠道即插件:kernel 只提供总线,具体协议由 plugins/*.ts 经 api.channel 注册。
  // issue#130 降级三因非静默:输出降级事件 emit output.degraded(落 domain_events 可审计 + 总线可订阅);coalesceMs 缺省 500ms。
  // issue#131 回执链:ChannelManager 直拿 engine 做引用反查+建票(入站面与事件面共用同一条闸 Engine.actionReply)。
  // #136 终稿 durable:effects 接 engine.addEffect(once_key `deliver:<ticketId>:<assignmentId>` 幂等入队,重复/重放一行)。
  const channels = new ChannelManager({ baseUrl: `http://${apiHost}:${config.port}/v1`, db: engine.db, token: masterKey, emit: (type, subject, data) => engine.emit(type, subject, data), refs: engine, effects: engine, nodeId: engine.nodeId });
  // #135 G1 源端接流:kernel worker 的 output.delta → 渠道实时面 adapter.stream(无实时面 → 报告仍走 notify 整份投递)。
  const stopLiveOutputs = channels.attachLiveOutputs((fn) => engine.onEvent(fn));
  // 资产生命周期(资产系统):boot 后稍后一扫,此后每日——归档/删除不靠人记。
  const assetStore = new LocalAssetStore(join(stateDir, "assets"));
  const sweepAssets = (): void => {
    try {
      // 关联行与内容同生命周期:只 sweep 不 purge ⇒ 30/90 天后引用面留悬挂引用(读取 403 形没有依据)。
      const r = sweepAndPurge(assetStore, engine.db, { beforeTs: new Date(Date.now() - 30 * 864e5).toISOString() });
      if (r.archived || r.deleted) console.log(`assets sweep: 归档 ${r.archived} · 删除 ${r.deleted} · 逐出悬挂关联 ${r.purged}`);
    } catch (e) {
      console.error("assets sweep:", String(e).slice(0, 120));
    }
  };
  setTimeout(sweepAssets, 30_000).unref();
  // issue#13 runtime 三区 GC:终态票(ended/failed)回收——tmp 即删;worktree 未提交改动导出 patch 进 archive 后删。
  const gcWorktrees = (): void => {
    try {
      const rt = resolveRuntime(stateDir);
      const guard = new PathGuard({ home: rt.home, runtime: rt.runtime });
      const terminal = engine.db.select({ id: schema.ticket.id, stage: schema.ticket.stage }).from(schema.ticket).where(inArray(schema.ticket.stage, ["ended", "failed"])).all();
      for (const t of terminal) {
        // issue#23/#30:归档收口 fail-closed——不自备 diffPatch(吞错=空 patch 即删的事故源),按 stage 决定 failed 留续跑。
        const r = finalizeTicket(guard, t.id, {
          stage: t.stage,
          exportPatch: (patch, ticketId) => {
            const tmpPatch = join(guard.runtime, "cache", `${ticketId}.gc.archive`);
            mkdirSync(join(guard.runtime, "cache"), { recursive: true });
            writeFileSync(tmpPatch, patch);
            try {
              putFile(assetStore, `gc/${ticketId}.archive`, tmpPatch, { ticket: ticketId, contentType: "text/plain" });
            } finally {
              rmSync(tmpPatch, { force: true });
            }
          },
        });
        if (r.kept) console.warn(`gc: ticket ${t.id} 保留:${r.reason ?? "归档失败 fail-closed"}`);
        else if (r.worktreeRemoved) console.log(`gc: ticket ${t.id} 分区回收(patch ${r.patchExported ? "已存档" : "无"})`);
      }
    } catch (e) {
      console.error("gc worktrees:", String(e).slice(0, 120));
    }
  };
  setTimeout(gcWorktrees, 45_000).unref();
  setInterval(gcWorktrees, 3_600_000).unref(); // issue#23:周期补扫(首扫后才终态的票也收)
  setInterval(sweepAssets, 86_400_000).unref();
  // issue#24 调度持久面:nextTs 走 ext_cron 持久,occurrence 流水进 trigger_queue——hooks 与插件触发在同一事件队列可审计。
  const scheduleStore: ScheduleStore = {
    nextTs: (name) => engine.db.select({ next_ts: schema.extCron.next_ts }).from(schema.extCron).where(eq(schema.extCron.name, name)).get()?.next_ts,
    persist: (name, nextIso, occurrenceId) => {
      engine.db.insert(schema.extCron).values({ name, next_ts: nextIso }).onConflictDoUpdate({ target: schema.extCron.name, set: { next_ts: nextIso } }).run();
      engine.recordEvent({ source: "cron", kind: "schedule.persist", key: occurrenceId, text: `${name} 下次 ${nextIso}` });
    },
    onOccurrence: (id, state) => {
      engine.recordEvent({ source: "cron", kind: `schedule.${state}`, key: `${id}:${state}`, text: `occurrence ${id} → ${state}` });
    },
  };
  // issue#52:节点身份(cospi.json node_id/role)——only_on 门、api.node 与跨节点信封同源。node_id 必填:缺失=拒启(fail-closed,不首启补生成——身份缺失时跨节点信封没有 from,静默补生成会把「配置坏了」藏成「能用」)。
  const manifest = readManifest(stateDir);
  const nodeId = manifest?.node_id;
  if (!nodeId) {
    console.error(`start 拒绝启动:${stateDir} 缺 ${MANIFEST_NAME} 或未配 node_id——节点身份必填,先在 cospi.json 补 node_id 再启动`);
    process.exitCode = 1;
    return;
  }
  const node: NodeIdentity = { id: nodeId, role: manifest.role === "satellite" ? "satellite" : "primary" };
  const pluginHost = PluginHost.fromConfig({ stateDir, engine, channels, execs, http: pluginHttp, bus, scheduler, journal: scheduleStore, node, logSinks });

  if (pluginHost) setPluginReloader((n) => pluginHost.reload(n)); // issue#68:热重载口接线
  engine.onReport = async (t, assignmentId) => {
    printReport(t);
    await channels.notify(t, assignmentId ?? undefined); // 抛错=effects 退避重试(中危#10)
  };
  // hooks 系统(对齐 OpenClaw internal hooks):文件夹承载 stateDir/hooks,启动+实时扫描,域事件双名派发。
  const hooksCfg = ((): SubConfig => {
    try {
      return JSON.parse(readFileSync(join(stateDir, "hooks.json"), "utf8")) as SubConfig;
    } catch {
      return {};
    }
  })();
  const hooks = new Subscriptions({ dirs: [join(stateDir, "hooks"), ...(hooksCfg.load?.extraDirs ?? [])], config: hooksCfg, engine, bus, scheduler, store: scheduleStore });
  const hookCount = hooks.load();
  hooks.watch();
  hooks.startScheduler(); // cron 由 workflow/hooks 承载:schedule 声明即定时触发(注册进共享 Scheduler 并启动之)
  // 域事件经共享 EventBus 直达订阅面(ONE bus;旧 engine.onEvent 桥删除):engine.emit → bus → hooks/ext onEvent。
  void hooks.dispatch({ type: "gateway", action: "startup", source: "domain", sessionKey: "daemon", context: { stateDir }, timestamp: new Date(), messages: [] });
  console.log(`hooks: ${hookCount} 个 hook(stateDir/hooks 文件夹承载,实时扫描热重载)`);
  // issue#158(已定 A 案):`config/mcp.json` 只当**平台自己的 MCP 资源清单**(键名=grants 的 `mcp:<键名>` 位)。
  // 给 worker 的注入面另加一道形制闸:自指向条目 + stdio `command/args` 形 + 跨机直连 + 明文 `headers.Authorization` 一律拒
  // (自引用=把 daemon 自己那扇 /v1/mcp 重新挂回 worker 工具集;stdio=worker 侧起本地子进程,等于绕过 PathGuard
  // 白名单的本地 FS/凭据面;跨机直连=绕开 daemon 回环代理的每请求鉴权;明文票=落 agentDir 0600 文件等于把个人票发到别机)。
  const mcpServersFor = (person: string | null): Record<string, unknown> | undefined => {
    try {
      const cfg: unknown = JSON.parse(readFileSync(join(stateDir, "config", "mcp.json"), "utf8"));
      if (!cfg || typeof cfg !== "object" || !("mcpServers" in cfg)) return undefined;
      const servers: unknown = cfg.mcpServers;
      if (!servers || typeof servers !== "object" || Array.isArray(servers)) return undefined;
      const out: Record<string, unknown> = {};
      const refused: string[] = [];
      for (const [k, v] of Object.entries(servers as Record<string, unknown>)) {
        if (!resolver.can(person, `mcp:${k}`, "use")) continue;
        if (k === "cospi") {
          refused.push(`${k}(自指向:daemon 自己那扇 /v1/mcp——worker 不靠 MCP 拿它,走 CLI 子命令/stdio 档位语义)`);
          continue;
        }
        // issue#148 B路③:worker 的 mcp.json 只落回环代理 url + ${COSPI_MCP_TOKEN} 占位(supervisor 注入 worker 票面 env);
        // 上游 url/headers 留 daemon 侧,代理每请求按解析出的票面再过一次 `mcp:<k>` use 闸 + 现解析 env: 凭据——凭据不落 agentDir。
        if (parseMcpServerConfig(k, v) === null) {
          refused.push(`${k}(形制不合法:只认 streamable-HTTP url 形 + env: 凭据引用;stdio/自指向/明文票/坏 url 一律拒)`);
          continue;
        }
        out[k] = proxyMcpEntry(k, config.port);
      }
      if (refused.length > 0) {
        const why = refused.join("; ");
        console.log(`MCP 注入被拒: ${why}`);
        engine.recordEvent({ source: "domain", kind: "mcp.refused", key: `person:${person ?? "anonymous"}`, text: why });
      }
      return Object.keys(out).length > 0 ? out : undefined;
    } catch {
      return undefined;
    }
  };
  engine.on("launch_worker", async (p) => {
    const assignment = engine.getAssignment(String(p.assignmentId));
    if (!assignment) return;
    const ticket = engine.getTicket(assignment.ticket_id);
    if (!ticket) return;
    if (ticket.exec_hint === "external" || ticket.exec_hint === "human") return; // 防御:外部/人执行体绝不起本地 worker
    // issue#20 执行授权:批准绑定计划哈希——清单变了旧批准即失效,不许复用(execute 时收口)。
    let plan = ticket.report ?? "";
    if (ticket.dryrun === "approved") {
      const auth = engine.planRunAuthorized(ticket.id);
      if (!auth.ok) {
        engine.voidPlanApproval(ticket.id, auth.reason);
        return; // 本派遣作废:重新人批后另派
      }
      plan = auth.plan;
    }
    // P0-4/issue#19:prompt 技能清单与内核技能视图同一收口(resolver use 闸);P0-5:计划段工具面物理只读。
    const consumer = ticket.consumer ?? null;
    const planPhase = ticket.dryrun === "plan" || ticket.dryrun === "awaiting";
    // issue#43/#49:执行期 pi 扩展——手工清单 + 插件声明(安装元数据/运行期注册)合并去重,
    // 过逐票 `pi_ext:<名>` use 闸 + 计划段 readOnlySafe 收窄;required 扩展物化/预检不过即中止该票。
    const ext = await gatePiExtensionLaunch(engine, {
      assignmentId: assignment.id,
      ticketId: ticket.id,
      stateDir,
      alias: ticket.model_alias,
      person: consumer,
      resolver,
      planPhase,
      decls: collectPiExtensions(stateDir, { runtime: pluginHost?.piExtensions() ?? [] }).decls,
      leaks: (cfg) => payloadLeaks(engine.vault, cfg),
    });
    if (!ext.ok) return; // assignment.pi_ext_failed 已发、该票已收口为失败(fail-closed,绝不裸跑)
    await supervisor.launch({
      assignmentId: assignment.id,
      ticketId: ticket.id,
      trigger: ticket.trigger,
      consumer: ticket.consumer,
      alias: ticket.model_alias,
      prompt: workerPrompt(ticket.brief, ticket.id, ticket.kind, ticket.dryrun, plan, skillsInventory(stateDir, consumer, resolver)),
      timeoutMs,
      envTier: ticket.env_tier === "l1" ? "l1" : "l0",
      repo: ticket.repo ?? undefined,
      skills: skillView(stateDir, consumer, resolver),
      mcpServers: mcpServersFor(consumer),
      piExtensions: ext.refs, // issue#43:这一票的物化集(默认空清单=一个都不装)
      piExtConfig: ext.config, // issue#49:非敏感配置注入(cospi-ext-config.json + COSPI_PI_EXT_CONFIG)
      targets: ticket.deliver_targets ? (JSON.parse(ticket.deliver_targets) as string[]) : undefined, // issue#289 DEC-06:多目标透传
      planPhase,
    });
  });

  // issue#27 启动就绪时序:插件 start 完成(或显式失败)之前不消费 effect、不进 ready——
  // 否则 pending 插件 effect 会被 no-handler 置 failed;启动加超时,失败显式留痕(注册回滚归插件宿主)。
  if (pluginHost) {
    try {
      const startTimeout = Promise.withResolvers<never>();
      const timer = setTimeout(() => startTimeout.reject(new Error("plugin start 超时")), Number(process.env.COSPI_PLUGIN_START_TIMEOUT_MS ?? "30000"));
      timer.unref();
      await Promise.race([pluginHost.start(), startTimeout.promise]);
    } catch (e) {
      console.error("plugin start 显式失败(effect 消费仍放行,失败插件的 kind 将 no-handler 留痕):", String((e as Error)?.message ?? e).slice(0, 200));
    }
  }
  // issue#49:pi 扩展登记进资源 catalog(`pi_ext:<qualified_name>`)——逐票 use 闸按此 id 判;
  // 含插件运行期注册(须在 pluginHost.start 之后),禁用/卸载/改名的残留行随全量重建收口。
  try {
    const { decls } = collectPiExtensions(stateDir, { runtime: pluginHost?.piExtensions() ?? [] });
    grants.syncCatalog([...loadResources(stateDir).all, ...piExtensionCatalog(decls)], ["skill", "workflow", "mcp", "pi_ext"]);
  } catch (e) {
    console.error("pi-ext catalog 同步失败(授权闸按 fail-closed 执法):", String(e).slice(0, 120));
  }
  const recovered = engine.recoverOnBoot();
  // 磁盘治理:终态工单会话目录留存 COSPI_GC_DAYS 天(0=关闭);会话本体已由 archive 插件入仓
  const gcN = engine.gcWorkerSessions(Number(process.env.COSPI_GC_DAYS ?? "30"));
  if (gcN > 0) console.log(`gc: 清理 ${gcN} 个超期终态工单会话目录`);
  engine.startLoop();
  // OTLP 出库(§48):有 <stateDir>/otlp.json 即启用;导出永不拖垮主链,失败下轮重试。
  try {
    const otlpCfgPath = join(stateDir, "otlp.json");
    if (existsSync(otlpCfgPath)) {
      const otlpCfg = JSON.parse(readFileSync(otlpCfgPath, "utf8")) as OtlpConfig;
      if (otlpCfg.enabled !== false && otlpCfg.endpoint) {
        const otlp = new OtlpExporter(engine, stateDir, otlpCfg);
        // issue#87 A7②:OTLP logs 兼容为内置 LogSink 之一(daemon 日志流行 → /v1/logs),与外部 sink 并存互不干扰。
        if (otlpCfg.logs !== false) {
          logSinks.register(otlpLogsSink(otlpCfg));
          console.log(`otlp: logs sink → ${otlpCfg.endpoint}/v1/logs(daemon 日志流经 LogSink 出库)`);
        }
        const interval = Math.max(10, otlpCfg.interval_s ?? 60) * 1000;
        const tick = (): void => {
          void otlp.flush().then((r) => {
            recordOtlpFlush(stateDir, r); // issue#87 A5:三流发送状态(失败计数/最近成功)落侧车,面板读出(best-effort,不改 flush 语义)
            const bad = [r.traces, r.metrics, r.logs].filter((s) => s.startsWith("error"));
            if (bad.length) console.error("otlp:", bad.join("; "));
          }).catch((e) => console.error("otlp:", String(e).slice(0, 120)));
        };
        setInterval(tick, interval).unref();
        tick();
        console.log(`otlp: exporter → ${otlpCfg.endpoint}(每 ${otlpCfg.interval_s ?? 60}s)`);
      }
    }
  } catch (e) {
    console.error("otlp: 配置读取失败,跳过导出:", String(e).slice(0, 120));
  }

  // issue#34 运行期零变更守卫:巡检/归档/清理/转 MR(#33 onPropose→proposeEvolution);COSPI_DRIFT_MODE=auto 为无人值守托管开自动清理(缺省 prompt 只提示)
  // issue#38:缺省 prompt 不再自动还原工作树(会连开发者写到一半的改动一起 reset 掉),只归档 + 提示。
  const rt = resolveRuntime(stateDir);
  const driftDir = process.env.COSPI_DRIFT_DIR ? resolve(process.env.COSPI_DRIFT_DIR) : stateDir;
  // 转 MR 必须落在「漂移处所属的那个仓」上:认不出仓就明说「只入档不建 MR」,
  // 认得出也要先建合法进化票再走四道硬闸——装配线在 drift-mr.ts(可测,CI 断言直跑)。
  const driftGuard = createDriftGuard(engine, {
    mode: process.env.COSPI_DRIFT_MODE === "auto" ? "auto" : "prompt",
    dir: driftDir,
    archiveDir: join(rt.runtime, "archive"),
    onPropose: createDriftPropose(engine, rt),
  });
  const drain = <T>(p: Promise<T> | undefined, ms: number): Promise<T | undefined> => {
    const r = Promise.withResolvers<T | undefined>();
    const timer = setTimeout(() => r.resolve(undefined), ms);
    timer.unref();
    if (!p) return Promise.resolve(undefined);
    p.then((v) => r.resolve(v), () => r.resolve(undefined));
    return r.promise;
  };
  // issue#258:登录面的两份跨请求状态——授权台账(state/nonce/PKCE 一次性)+ Discovery 缓存(按 issuer 分键)。
  const oidcDeps: OidcFaceDeps = {
    stateDir,
    engine,
    // 每请求现读 ⇒ 必须自己兜住读失败:一份坏 oidc.json 只能让登录面 503,不能让 daemon 崩。
    config: () => {
      try {
        return loadOidc(stateDir);
      } catch (e) {
        console.error(`oidc.json 读不进: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    },
    pending: new PendingAuths(),
    discovery: new DiscoveryCache(),
  };
  const server = createGwServer({
    config,
    version: cliVersion(), // issue#72:/admin/health 回报运行版本——升级试跑的版本身份探针(零模型)
    reload: () => {
      config = ensureGwConfig(gwPath);
      return config;
    },
    recordLedger: (rec) => {
      engine.recordLedger(rec);
      // issue#124 软预算:ledger 是所有模型成本的唯一收口,按场景报警(每场景每天至多一条,不拦)
      if (rec.scene && routes) {
        const b = sceneBudgetOf(routes, rec.scene, principals());
        if (typeof b.soft_cny === "number" && engine.maybeSoftSceneBudget(rec.scene, b.soft_cny)) {
          console.log(`budget: 场景 ${rec.scene} 越过软预算 ${b.soft_cny}(已用 ${engine.sceneDayCost(rec.scene).toFixed(4)})`);
        }
      }
    },
    // issue#124 场景帽执法:按场景聚合当日 settled 花费;帽=场景可选属性 budget(未配回退同名 principals 兼容预算)。
    sceneDayCost: (s) => engine.sceneDayCost(s),
    sceneBudgetOf: (s) => (routes ? sceneBudgetOf(routes, s, principals()) : undefined),
    // issue#125/#101 §7 健康联动:key 引用 env:VAR 且该 env 键已标失效(env_kv 过期/失效)→ 该候选直接跳过。
    aliasInvalid: (aliasKey) => {
      const envName = aliasEnvRef(gwPath, aliasKey);
      return !!envName && engine.envRows().some((r) => r.key === envName && r.expired);
    },
    ticketOverBudget: (t) => engine.ticketOverBudget(t),
    // issue#35:worker 用任务票面调模型时,预算归属从 token 绑定的 assignment 反查(自报 header 一律作废);
    // issue#124:拦截按场景(scene),触发人只记录不拦——归属人仅作审计归因。
    accounteeOf: (assignmentId) => {
      const a = engine.getAssignment(assignmentId);
      const t = a ? engine.getTicket(a.ticket_id) : undefined;
      return t?.consumer ? { user: t.consumer, ticket: t.id } : undefined;
    },
    // issue#41:已知凭据不进上游。任务照常读得到 .env(工具面照常可用),
    // 但密钥本身不该顺着请求体出网——命中即拒发,错误串不含原文。
    vault: engine.vault,
    // issue#246:主钥匙收成 1 个供给口(过去 COSPI_TOKEN 与 daemon.secret 各问一次,命中后还是同一个身份)。
    // #261:第 4 个参数 = last_used_ts 回写供给口。闸每请求 resolve 票面,直写就是每请求重写一次 principals.json;
    // createPrincipalTouch 给的上界是「每票每 60 秒 1 次」,窗内只查内存 Map ⇒ 热路径零 I/O,但用过仍会推进。
    auth: makeAuthGate(() => masterKeys(stateDir), principals, {
      config: () => loadOauth(stateDir),
      identityOf: (sub, auto) => engine.oauthPerson(sub, auto),
    }, createPrincipalTouch(stateDir)),
    // 注意:链里混入 async 段后不能再用裸 `||`(Promise 恒真短路掉后续路由),必须逐段 await
    admin: async (req, res, url) =>
      // issue#123:派发面共享同一份场景表(aliasClasses 每请求现算,热改 gw.json 的档位即时生效)。
      (await handleOidc(req, res, url, oidcDeps)) || (await handlePasskey(req, res, url, { engine, port: config.port })) || (await handleMcpProxy(req, res, url, { engine, resolver, stateDir })) || panelRouter(req, res, url) || (await pluginHttp.handle(req, res, url)) || adminRouter(engine, router, req, res, url, () => workspaceStore(), driftGuard, { ...(routes ? { routes } : {}), aliasClasses: aliasClassesOf(config), defaultAlias: config.default_alias }), // issue#26(a):工作区写走 daemon 命令面(单写者);issue#34 drift 面 —— 末位 = drift 守卫
  });
  server.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EADDRINUSE") {
      console.error(`cospi daemon: 端口 ${config.port} 被占用(--gw-port 可换端口),退出。`);
      process.exit(1);
    }
    throw e;
  });
  await new Promise<void>((r) => server.listen(config.port, bindHost, r));
  writeFileSync(pidPath, String(process.pid));
  // issue#36:周期巡检必须在监听就绪后真启动,否则运行期零变更守卫只是摆设(手动 scan 才生效)。
  driftGuard.start();
  console.log(`cospi daemon on ${bindHost}:${config.port}${config.public_url ? ` · public_url ${config.public_url}` : ""} · root ${stateDir} · recovered ${recovered}`);
  console.log(`auth: 主钥匙 ${masterKeys(stateDir).length} 把(0600,重启不变;CLI 自动携带,面板登录填 daemon.secret 内容)`);
  {
    const defs = principals();
    const n = Object.keys(defs).length;
    if (n > 0) console.log(`auth: principals.json ${n} 张具名票(${Object.values(defs).map((d) => `${d.user}:${d.scope ?? "chat"}${d.hard_cny ? ` ¥${d.hard_cny}/日` : ""}`).join(", ")})· 归因以票面为准`);
  }
  // M8 主动性:triage.json {enabled,rules,filter_alias,poll_ms,stall_minutes}。
  // 默认开:规则层(状态文件)+ watchdog(20min 停顿);配 filter_alias 后有廉价模型闸。
  const triageCfg = ((): { enabled?: boolean; rules?: unknown[]; filter_alias?: string; poll_ms?: number; stall_minutes?: number } => {
    try {
      return JSON.parse(readFileSync(join(stateDir, "triage.json"), "utf8")) as never;
    } catch {
      return {};
    }
  })();
  const triage = new Triage(engine, router, {
    gwBaseUrl: `http://127.0.0.1:${config.port}/v1`,
    token: masterKey,
    filterAlias: triageCfg.filter_alias,
    // issue#109:api.trigger.rule 的插件分流规则与 triage.json 同判据源(角色给面,冲突同走人裁)。
    rules: [...((triageCfg.rules ?? []) as never[]), ...(pluginHost?.triggerRules() ?? [])] as never,
    pollMs: triageCfg.poll_ms ?? 5000,
    stallMs: (triageCfg.stall_minutes ?? 20) * 60_000,
    // issue#123:filter/window 场景命中才接管静态 filter_alias/windowAlias(空配置零破坏)。
    ...(routes ? { routes, aliasClasses: aliasClassesOf(config) } : {}),
  });
  if (triageCfg.enabled !== false) {
    triage.start();
    console.log(`triage: 事件过滤 + watchdog(停顿 ${triageCfg.stall_minutes ?? 20} 分钟)${triageCfg.filter_alias ? ` · 过滤模型 ${triageCfg.filter_alias}` : " · 仅规则层"} · ${triageCfg.rules?.length ?? 0} 条规则`);
  }

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    // issue#17(d) 收口顺序:先停接单 → 停消费 → 插件/订阅关停(await)→ 最后关库——迟到的插件写不得见「数据库已关闭」。
    server.close();
    stopLiveOutputs(); // #135:先摘实时输出订阅,不再对着将关的库聚帧
    engine.stopLoop();
    triage.stop();
    driftGuard.stop(); // issue#36:周期巡检随关停摘掉(与 start 成对)
    scheduler.stop(); // 共享 Scheduler 的唯一 interval(subs.stop 只摘自己的 schedule,不动 timer)
    void (async () => {
      // issue#39:关停是一条 await 链——先等订阅面把 shutdown 事件跑完再摘订阅,
      // 再等插件 onStop(异步收尾要写库),最后才 supervisor 收口;每段都有超时兜底,坏插件不得挂死关停。
      await drain(hooks.dispatch({ type: "gateway", action: "shutdown", source: "domain", sessionKey: "daemon", context: { stateDir }, timestamp: new Date(), messages: [] }), 3000);
      hooks.stop();
      try {
        await drain(pluginHost?.stop(), 5000);
      } catch (e) {
        console.error("plugin stop:", String((e as Error)?.message ?? e).slice(0, 120));
      }
      await supervisor.shutdown().catch(() => undefined);
      rmSync(pidPath, { force: true });
      releaseLock();
      engine.db.$client.close();
      process.exit(0);
    })();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/** 执行体内环境判定(落票整改):COSPI_ATTR=Supervisor 注入的任务归因(票面 JSON),COSPI_MCP_TOKEN=worker 票面。任一在场=worker 环境。 */
function inWorkerEnv(): boolean {
  return !!(process.env.COSPI_ATTR || process.env.COSPI_MCP_TOKEN);
}

/** worker 环境下的票面归因对象(COSPI_ATTR 的 consumer;解析不出=null=fail-closed 全过滤)。自报不采信:面由 Supervisor 注入,CLI 只读不改权。 */
function workerFaceConsumer(): string | null {
  try {
    const attr = JSON.parse(process.env.COSPI_ATTR ?? "") as { consumer?: unknown } | null;
    return attr && typeof attr.consumer === "string" && attr.consumer !== "" ? attr.consumer : null;
  } catch {
    return null;
  }
}

/** daemon 凭据(§49):主钥匙(§49 供给口 `masterKeys`)的首位,与鉴权闸同源。worker 环境禁用=fail-closed(与 worker 工具面白名单「绝不下发执行体」同口径;合法落票口=POST /v1/tickets)。 */
function cliToken(): string {
  if (inWorkerEnv()) {
    console.error("worker 环境禁用 daemon 凭据(提权旁路已禁):用 worker 票调 POST /v1/tickets 落票(Bearer <worker 票面>);其余升档动作请停机走人/面板");
    process.exitCode = 1;
    return "";
  }
  return masterKeys(stateDir)[0] ?? "";
}

async function cmdChat(text: string, flags: Record<string, string>): Promise<void> {
  if (!text) {
    console.error("usage: cospi chat <message> [--session s] [--user u] [--channel c] [--scene <场景>] [--model-alias <alias>]");
    process.exitCode = 1;
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`${daemonBase()}/v1/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
    body: JSON.stringify({
      message: text,
      session: flags.session ?? "default",
      user: flags.user ?? "local",
      channel: flags.channel ?? "cli",
      // issue#123 显式覆盖(剥离转发给 daemon 解析,薄客户端不本地判权/选模):--scene / --model-alias。
      ...(flags.scene ? { scene: flags.scene } : {}),
      ...(flags["model-alias"] ? { modelAlias: flags["model-alias"] } : {}),
    }),
  });
  const body = (await res.json()) as { reply?: string; tickets?: string[]; error?: string; toolCalls?: { tool: string }[] };
  if (!res.ok) {
    console.error("chat failed:", body.error ?? res.status);
    process.exitCode = 1;
    return;
  }
  console.log(body.reply ?? "");
  if (body.tickets?.length) console.log(`(已分派任务: ${body.tickets.join(", ")})`);
  if (body.toolCalls?.length) console.log(`(工具: ${body.toolCalls.map((t) => t.tool).join(", ")})`);
}

async function cmdSubmit(text: string, flags: Record<string, string>): Promise<void> {
  const port = gwFilePort() ?? readGwPort();
  // issue#321: trigger=来源三段串 `@<instance>/<lane>/<identity>`(统一三段形,无两段形)。instance 段=本机 node_id;无节点身份时=local 哨兵(daemon 侧把 local 当「无节点身份」而非跨节点,不会 400 泛滥)。
  const trigger = formatTrigger({ instance: readManifest(stateDir)?.node_id, lane: flags.channel ?? "cli", identity: flags.user ?? "anonymous" });
  const res = await fetch(`${daemonBase()}/v1/admin/submit`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
    body: JSON.stringify({ text, trigger, alias: flags.alias, repo: flags.repo, envTier: flags.sandbox ? "l1" : undefined, execHint: flags.exec === "external" || flags.exec === "human" ? flags.exec : undefined, caps: flags.caps ? flags.caps.split(",").map((s) => s.trim()).filter(Boolean) : undefined, kind: flags.triage ? "triage" : undefined, maxCalls: flags["max-calls"] ? Number(flags["max-calls"]) : undefined, maxTokens: flags["max-tokens"] ? Number(flags["max-tokens"]) : undefined, public: flags.public !== undefined, destructive: flags.destructive, reviewOf: flags["review-of"], ...(flags.scene ? { scene: flags.scene } : {}), ...(flags["model-alias"] ? { modelAlias: flags["model-alias"] } : {}) }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    console.error("submit failed:", JSON.stringify(body));
    process.exitCode = 1;
    return;
  }
  console.log(body.assignmentId
    ? `ticket ${String(body.ticketId)} (assignment ${String(body.assignmentId)})`
    : flags.exec === "human"
      ? `ticket ${String(body.ticketId)} (human 执行:面板人回合或 triage reply 回执)`
      : `ticket ${String(body.ticketId)} (external:等 /v1/exec/poll 领取)`);
}

async function cmdTrigger(args: string[], flags: Record<string, string>): Promise<void> {
  const text = args.join(" ");
  if (!text) {
    console.error('usage: cospi trigger <text> [--kind k] [--source s] [--key k]');
    process.exitCode = 1;
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`${daemonBase()}/v1/trigger`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
    body: JSON.stringify({ text, kind: flags.kind ?? "manual", source: flags.source ?? "manual", key: flags.key }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    console.error("trigger failed:", JSON.stringify(body));
    process.exitCode = 1;
    return;
  }
  console.log(`${String(body.deduped ? "去重命中(已有同 key 事件)" : "事件入队")} ${String(body.triggerId)} · 处置见面板 Trigger 表或 cospi ls`);
}

async function cmdWiki(query: string, flags: Record<string, string>): Promise<void> {
  if (flags.acl !== undefined) {
    // 页级 ACL(issue#9 P1 单写者):daemon 在跑走 HTTP;不可达才离线直写(此时库无其他写者,语义安全)。
    const target = flags.acl;
    const slash = target.indexOf("/");
    const persons = query.trim();
    if (slash <= 0 || (!persons && persons !== "public")) {
      console.error("用法: cospi wiki --acl <repo>/<path.md> <person[,person]|public>");
      process.exitCode = 1;
      return;
    }
    const acl = persons === "public" ? ("public" as const) : persons.split(",").map((s) => s.trim()).filter(Boolean);
    if (acl !== "public" && !acl.length) {
      console.error("person 列表为空");
      process.exitCode = 1;
      return;
    }
    const port = gwFilePort() ?? readGwPort();
    const token = cliToken();
    try {
      const r = await fetch(`${daemonBase()}/v1/admin/wiki-acl`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ target, acl }),
      });
      if (r.ok) {
        console.log(`acl ${target} → ${acl === "public" ? "public" : acl.join(",")} (via daemon)`);
        return;
      }
      console.error(`daemon 拒绝: ${await r.text()}`);
      process.exitCode = 1;
      return;
    } catch {
      // daemon 不可达 → 真离线:先取独占锁再直写(issue#26(a)「网络失败」≠「没有其他写者」)
    }
    withWriteLock(join(stateDir, "write.lock"), () => {
      const engine = openEngine(stateDir);
      try {
        engine.wiki.setAcl(target.slice(0, slash), target.slice(slash + 1), acl);
        console.log(`acl ${target} → ${acl === "public" ? "public" : acl.join(",")} (offline)`);
      } finally {
        engine.db.$client.close();
      }
    });
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  if (flags.page) {
    const slash = flags.page.indexOf("/");
    if (slash <= 0) {
      console.error("用法: cospi wiki --page <repo>/<path.md>");
      process.exitCode = 1;
      return;
    }
    const res = await fetch(
      `${daemonBase()}/v1/wiki/page?repo=${encodeURIComponent(flags.page.slice(0, slash))}&path=${encodeURIComponent(flags.page.slice(slash + 1))}`,
      { headers: { authorization: `Bearer ${cliToken()}` } },
    );
    const body = (await res.json()) as { content?: string; error?: string };
    if (!res.ok) {
      console.error("wiki page failed:", body.error ?? res.status);
      process.exitCode = 1;
      return;
    }
    console.log(body.content ?? "");
    return;
  }
  if (!query) {
    console.error("用法: cospi wiki <关键词…> [--repo r]  |  cospi wiki --page <repo>/<path.md>");
    process.exitCode = 1;
    return;
  }
  const res = await fetch(
    `${daemonBase()}/v1/wiki/search?q=${encodeURIComponent(query)}${flags.repo ? `&repo=${encodeURIComponent(flags.repo)}` : ""}${flags.source ? `&source=${encodeURIComponent(flags.source)}` : ""}`,
    { headers: { authorization: `Bearer ${cliToken()}` } },
  );
  const body = (await res.json()) as { hits?: { repo: string; path: string; title: string; snippet: string }[]; error?: string };
  if (!res.ok) {
    console.error("wiki search failed:", body.error ?? res.status);
    process.exitCode = 1;
    return;
  }
  const hits = body.hits ?? [];
  if (hits.length === 0) {
    console.log("(无命中——wiki 目录为空或关键词不匹配;生成侧暂缺——后续可装插件提供)");
    return;
  }
  for (const h of hits) {
    console.log(`${h.repo}/${h.path}  ·  ${h.title}`);
    console.log(`    ${h.snippet.replace(/\s+/g, " ")}`);
  }
}

function cmdRepo(args: string[], flags: Record<string, string>): void {
  const rt = resolveRuntime(stateDir); // issue#22 唯一 RuntimeContext:不再混算 stateDir/COSPI_RUNTIME
  const rfs = new RepoFs(new PathGuard({ home: rt.home, runtime: rt.runtime }));
  const sub = args[0] ?? "ls";
  if (sub === "add") {
    const [, name, url] = args;
    if (!name || !url) {
      console.error("用法: cospi repo add <name> <git-url>");
      process.exitCode = 1;
      return;
    }
    // issue#21(a)/#26:注册变更写穿 config/repos.json(+精确路径 commit);独占锁下做(注册表单写者)。
    const m = withWriteLock(join(stateDir, "write.lock"), () => {
      const meta = rfs.add(name, url);
      writeReposConfig(stateDir);
      return meta;
    });
    console.log(`已注册 ${name} → ${m.url}(主干 ${m.default_branch};工作区 runtime/repos/${name})`);
  } else if (sub === "sync") {
    const names = args[1] ? [args[1]] : Object.keys(rfs.list());
    for (const n of names) {
      rfs.sync(n);
      console.log(`已同步 ${n}`);
    }
  } else if (sub === "branches") {
    const name = args[1];
    if (!name) {
      console.error("用法: cospi repo branches <name>");
      process.exitCode = 1;
      return;
    }
    for (const b of rfs.branches(name)) console.log(`${b.branch}  ${b.head}  ${b.date.slice(0, 19)}  ${b.subject}`);
  } else if (sub === "work") {
    const [, name, ticket] = args;
    if (!name || !ticket) {
      console.error("用法: cospi repo work <name> <ticketId>");
      process.exitCode = 1;
      return;
    }
    console.log(rfs.worktree(name, ticket));
  } else {
    const all = rfs.list();
    const names = Object.keys(all);
    if (names.length === 0) console.log("(未注册仓库:cospi repo add <name> <git-url>)");
    for (const n of names) console.log(`${n}  主干 ${all[n].default_branch}  ${all[n].url}`);
    void flags;
  }
}

function cmdIntegrate(args: string[], flags: Record<string, string>): void {
  const [name, ...tickets] = args;
  if (!name || tickets.length === 0) {
    console.error("用法: cospi integrate <repo> <tkt_a> [tkt_b…] [--push] [--but]");
    process.exitCode = 1;
    return;
  }
  // issue#40:统一走 resolveRuntime(唯一 RuntimeContext),不再手拼 stateDir/COSPI_RUNTIME——外置运行树时这里必须跟得上。
  const rt = resolveRuntime(stateDir);
  const rfs = new RepoFs(new PathGuard({ home: rt.home, runtime: rt.runtime }));
  const useBut = flags.but === "true";
  const r = useBut
    ? rfs.integrateBut(name, tickets)
    : rfs.integrate(name, tickets, { push: flags.push === "true" });
  for (const t of r.merged) console.log(`✓ ${t} → ${r.stack}`);
  if (!r.ok) {
    console.error(`✗ 停在 ${r.conflict}(栈保留在最后成功点${useBut ? ";but 已推送的不可回滚" : ",未推送可重来"})`);
    process.exitCode = 1;
    return;
  }
  if (r.pushed) console.log(`已推 ${r.pushed}`);
  else console.log(`栈分支 ${r.stack} 就绪(本地)。--push 推远端;PR: gh pr create --base <主干> --head ${r.stack}`);
}

async function cmdIdentity(args: string[]): Promise<void> {
  const op = args[0];
  if (!op || op === "list") {
    const engine = openEngine(stateDir, { readOnly: true }); // 只读命令(低危#10):不跑迁移、不占写锁
    try {
      for (const p of engine.persons()) console.log(`person   ${p.id}  role=${p.role}  ${p.display ?? ""}`);
      for (const i of engine.identities()) console.log(`identity ${i.provider}:${i.external_id} → ${i.person_id ?? "(未认领)"}${i.revoked_ts ? " [revoked]" : ""}`);
      const pend = engine.pendingIdentities();
      if (pend.length) console.log(`待认领 ${pend.length} 个:cospi identity issue <provider> <external_id> 发码`);
    } finally {
      engine.db.$client.close();
    }
    return;
  }
  const opBody = op === "issue"
    ? { op: "issue", provider: args[1], external_id: args[2] }
    : op === "bind"
      ? { op: "bind", code: args[1], person: args[2] }
      : op === "revoke"
        ? { op: "revoke", provider: args[1], external_id: args[2] }
        : op === "person"
          ? { op: "person", person: args[1], ...(args[2] ? { role: args[2] } : {}) }
          : op === "role"
            ? { op: "role", person: args[1], role: args[2] }
            : null;
  if (!opBody || (op === "issue" && (!args[1] || !args[2])) || (op === "role" && (!args[1] || !args[2]))) {
    console.error("usage: cospi identity <list|issue <provider> <ext>|bind <code> <person>|revoke <provider> <ext>|person <person-id> [role]|role <person-id> <admin|user>>");
    process.exitCode = 1;
    return;
  }
  // issue#26(a) 写口:daemon 在跑走 HTTP 命令面;真离线先取独占锁再直写(「网络失败」≠「没有其他写者」)。
  const via = await daemonWrite("/v1/admin/identity", opBody);
  if (via) {
    console.log(via.ok ? JSON.stringify(via.body) : "identity 操作被拒");
    if (!via.ok) process.exitCode = 1;
    return;
  }
  withWriteLock(join(stateDir, "write.lock"), () => {
    const engine = openEngine(stateDir);
    try {
      if (op === "issue") {
        const r = engine.claimIssue(args[1] ?? "", args[2] ?? "");
        console.log(`认领码 ${r.code}(一次性,至 ${r.expiresTs})→ 本人执行:cospi identity bind ${r.code} <person-id>(offline)`);
      } else if (op === "bind") {
        const r = engine.claimBind(args[1] ?? "", args[2] ?? "");
        console.log(r.ok ? `已绑定 → person ${args[2]}(offline)` : `绑定失败:${r.error}`);
        if (!r.ok) process.exitCode = 1;
      } else if (op === "revoke") {
        const r = engine.revokeIdentity(args[1] ?? "", args[2] ?? "");
        console.log(r.ok ? "已解绑(revoked_at 留痕;offline)" : `解绑失败:${r.error}`);
        if (!r.ok) process.exitCode = 1;
      } else if (op === "person") {
        const r = engine.ensurePerson(args[1] ?? "", undefined, args[2] ?? "user");
        console.log(r.ok ? `${r.existed ? "已有档案" : "已建档案"}:${args[1]}(role=${args[2] ?? "user"};offline)` : `建人失败:${r.error}`);
        if (!r.ok) process.exitCode = 1;
      } else {
        // 末支 = role:改角色与在线面同口径(降级当场吊掉 admin 档票面)。
        const r = engine.setPersonRole(args[1] ?? "", args[2] ?? "");
        if (!r.ok) {
          console.log(`改角色失败:${r.error}`);
          process.exitCode = 1;
        } else {
          const dropped = r.from === "admin" && (args[2] ?? "") !== "admin" ? revokeScopeForUser(stateDir, args[1] ?? "", "admin") : undefined;
          console.log(`role:${args[1]} ${r.from} → ${args[2]}${dropped && dropped.revoked.length > 0 ? `(已吊销 ${dropped.revoked.length} 把 admin 档票面)` : ""}(offline)`);
        }
      }
    } finally {
      engine.db.$client.close();
    }
  });
}

/** issue#26(a) 在线写走 daemon 命令面;不可达=undefined(调用方取独占锁离线写——「网络失败」≠「没有其他写者」)。 */
async function daemonWrite(path: string, body: unknown): Promise<{ ok: boolean; body: Record<string, unknown> } | undefined> {
  const port = gwFilePort() ?? readGwPort();
  try {
    const r = await fetch(`${daemonBase()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
      body: JSON.stringify(body),
    });
    const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) {
      console.error(`daemon 拒绝: ${String(data.error ?? r.status)}`);
      return { ok: false, body: data };
    }
    return { ok: true, body: data };
  } catch {
    return undefined;
  }
}

// issue#64:fn/runner 中立 CLI——Runner 注册面走本地 PluginHost(与 daemon 同装载面,零厂商名);
// 执行闸复用 core 的 runFunction/deployFunction/removeFunction(授权→安全→能力→记账一条链)。
/** 单写者:一程写者与 daemon 并发写同一库 ⇒ 至少 1 次丢写(后写覆盖,前写无人看见)。daemon 全程持 write.lock ⇒ 活着 = acquire() 抛错 = 拒写(fail-closed,不等锁、不静默丢写)。 */
function acquireWriteLock(): (() => void) | null {
  try {
    return new WriteLock(join(stateDir, "write.lock")).acquire();
  } catch {
    return null;
  }
}

/** plugins.json 的声明清单(#249):文件缺失或不是合法 JSON 数组都算空清单,与 `LocalPluginLoader.entries()` 同口径。 */
function declaredPlugins(): PluginEntry[] {
  try {
    return JSON.parse(readFileSync(join(stateDir, "plugins.json"), "utf8")) as PluginEntry[];
  } catch {
    return [];
  }
}

/**
 * 空 Runner 面的三种成因(#249)——各给一行可行动指引,不再抛未捕获异常。
 * ① `missing`:没有 plugins.json(或它不是合法 JSON 数组);② `unloaded`:有清单,但「启用且声明 exec 权限」
 * 的条目装载数为 0 —— 三个模板默认都不声明 exec,这是**常态**不是配置坏了;③ `silent`:装载了插件但一个
 * Runner 后端也没注册。旧文案把 ②③ 塌成「plugins.json 缺失或为空」= 与盘上事实相反(文件在、条目齐全)。
 * 「没有 exec 声明」≠「没有执行体」:派遣走 Supervisor + 按派遣现铸的 worker 票面,与 Runner 后端面无关。
 */
function runnerFaceGap(cause: "missing" | "unloaded" | "silent", file: string, declared: PluginEntry[]): string {
  if (cause === "missing") return `无 Runner 后端:缺 ${file}(Runner 后端由插件注册)→ cospi plugin install <名>,市场清单见 docs/plugin-market.md`;
  if (cause === "unloaded") {
    const withExec = declared.filter((x) => x.enabled && (x.permissions ?? DEFAULT_PLUGIN_PERMISSIONS).includes("exec"));
    return withExec.length === 0
      ? `无 Runner 后端:${file} 的 ${declared.length} 条条目没有一个「启用且声明 exec 权限」(默认模板即此态,不是配置坏了)→ 装 Runner 后端插件见 docs/plugin-market.md;执行体走 Supervisor 派遣,不受影响`
      : `无 Runner 后端:${withExec.length} 条 exec 声明一个都没进装载清单(module 路径解析不到,或 env 需求不满足)→ cospi doctor 的插件行给跳过原因`;
  }
  return "无 Runner 后端:装载了插件但没有一个注册 Runner 后端(声明 exec ≠ 提供后端;module 解析失败也落在这里)→ cospi doctor 的插件行给跳过原因";
}

/** 单写者闸:daemon 持锁 = 打印拒因并退出码 1(一程命令拒写;daemon 停机 = 正常)。opts.write 缺省 = true(写面默认取锁);只读面(list/health)显式传 false。 */
async function withRunners<T>(fn: (ctx: { engine: Engine; runners: ExecProvider[]; resolver: ResourceResolver }) => Promise<T>, opts: { write?: boolean } = { write: true }): Promise<T | undefined> {
  const release = opts.write ? acquireWriteLock() : null;
  if (opts.write && !release) {
    console.error("daemon 正在运行且持有 write.lock:一程写者拒并发写同一库(停机后再跑,或走 daemon 管理面)");
    process.exitCode = 1;
    return undefined;
  }
  const execs = new ExecRegistry();
  const engine = openEngine(stateDir);
  const file = join(stateDir, "plugins.json");
  const declared = declaredPlugins();
  // issue#65:只装载声明了 exec 权限的已启用插件(渠道/HTTP/cron 类不进 CLI 进程,避免与运行中 daemon 冲突)。
  const host = PluginHost.fromConfig({ stateDir, engine, execs, bus: engine.bus, scheduler: new Scheduler(), node: { id: "cli", role: "primary" }, only: ["exec"] });
  // issue#249:空 Runner 面 = 可用面为空,不是崩溃。打印成因 + 退出码 1,不再让栈回溯冒到顶层。
  if (!host) {
    release?.();
    engine.db.$client.close();
    console.error(runnerFaceGap(existsSync(file) ? "unloaded" : "missing", file, declared));
    process.exitCode = 1;
    return undefined;
  }
  await host.start();
  try {
    // 空面也要给退出码:脚本要分得清「跑通了但一个后端都没有」与「跑通了」,否则 0 会被当成有后端。
    if (execs.all().length === 0) {
      console.error(runnerFaceGap("silent", file, declared));
      process.exitCode = 1;
      return undefined;
    }
    const resolver = new ResourceResolver(new Grants(engine.db));
    return await fn({ engine, runners: execs.all(), resolver });
  } finally {
    release?.();
    await host.stop();
    engine.db.$client.close();
  }
}

async function cmdRunner(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  await withRunners(async ({ runners }) => {
    if (sub === "list") {
      for (const r of runners) console.log(`${r.name}\tcapabilities=${(r.capabilities ?? ["ephemeral"]).join(",")}`);
      return;
    }
    if (sub === "health") {
      for (const r of runners) {
        const h = await r.health().catch((e) => ({ ok: false, detail: String((e as Error).message ?? e) }));
        console.log(`${r.name}\t${h.ok ? "ok" : "DOWN"}\t${h.detail ?? ""}`);
      }
      return;
    }
    console.error("用法: cospi runner health|list");
    process.exitCode = 1;
  }, { write: false });
}

async function cmdFn(args: string[], flags: Record<string, string>): Promise<void> {
  const sub = args[0] ?? "list";
  const name = args[1] ?? "";
  if (sub === "list") {
    for (const a of listFunctions(stateDir)) {
      console.log(`${a.name}\t${a.manifest.version}\trunner=${a.manifest.runner ?? "默认"}\t${a.issues.length ? `⚠ ${a.issues.join(";")}` : "ok"}`);
    }
    return;
  }
  const argsJson = flags.args ? (JSON.parse(flags.args) as unknown) : undefined;
  await withRunners(async ({ engine, runners, resolver }) => {
    if (sub === "run" || sub === "invoke") {
      const r = await runFunction(engine, runners, { name, ...(argsJson !== undefined ? { args: argsJson } : {}), person: flags.person ?? null, resolver, source: flags.person ?? "cli", ...(sub === "invoke" ? { invoke: true } : {}), ...(flags.timeout ? { timeoutMs: Number(flags.timeout) } : {}), ...(flags.runner ? { runner: flags.runner } : {}) });
      console.log(r.ok ? (r.output ?? "ok") : `FAIL ${r.error}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (sub === "deploy") {
      const r = await deployFunction(engine, runners, { name, ...(flags.runner ? { runner: flags.runner } : {}), source: "cli" });
      console.log(r.ok ? `deployed ${r.id}@${r.version}${r.endpoint ? ` → ${r.endpoint}` : ""}` : `FAIL ${r.error}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (sub === "remove") {
      const r = await removeFunction(engine, runners, { name, ...(flags.runner ? { runner: flags.runner } : {}) });
      console.log(r.ok ? `removed ${name}` : `FAIL ${r.error}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    console.error("用法: cospi fn list|run <名> [--args '<json>'] [--person x]|deploy <名> [--runner r]|invoke <名> [--args '<json>']|remove <名> [--runner r]");
    process.exitCode = 1;
  });
}
function cmdLs(stage?: string): void {
  const engine = openEngine(stateDir, { readOnly: true });
  // worker 环境(执行体内环境)默认按票面收窄(落票整改+321):授权只看 consumer——只见为本同一 consumer 做的票;票面缺失/解析不出=空清单(fail-closed)。
  const worker = inWorkerEnv();
  const faceConsumer = worker ? workerFaceConsumer() : null;
  const rows = worker ? (faceConsumer === null ? [] : engine.listTickets(stage, faceConsumer).filter((t) => t.consumer === faceConsumer)) : engine.listTickets(stage);
  for (const t of rows) {
    console.log(`${t.id}  ${t.stage.padEnd(7)} ${t.model_alias.padEnd(7)} ${(t.consumer ?? "-").padEnd(10)} ${t.created_ts.slice(11, 19)}  ${t.title}`);
  }
  engine.db.$client.close();
}

function cmdShow(id: string): void {
  const engine = openEngine(stateDir, { readOnly: true });
  const v = engine.ticketShow(id);
  // worker 环境非票面票=与不存在同形(落票整改+321):不泄露他人票的存在性;票面按 COSPI_ATTR(Supervisor 注入,自报不采信),授权只看 consumer。
  const faceConsumer = inWorkerEnv() ? workerFaceConsumer() : null;
  if (v.ticket && inWorkerEnv() && (faceConsumer === null || v.ticket.consumer !== faceConsumer)) {
    console.error(`no ticket ${id}`);
    process.exitCode = 1;
    return;
  }
  if (!v.ticket) {
    console.error(`no ticket ${id}`);
    process.exitCode = 1;
    return;
  }
  const t = v.ticket;
  console.log(`ticket   ${t.id}`);
  console.log(`title    ${t.title}`);
  console.log(`stage    ${t.stage}   alias ${t.model_alias}   trigger ${t.trigger}`);
  if (t.consumer) console.log(`consumer   ${t.consumer}`);
  if (t.exec_hint === "human") console.log("exec     human    人执行:面板人回合或 triage reply 回执即交付");
  else if (t.exec_hint === "external") {
    let caps: string[] = ["model.local"];
    try {
      const parsed = t.caps ? (JSON.parse(t.caps) as unknown) : null;
      if (Array.isArray(parsed) && parsed.length) caps = parsed.map(String);
    } catch {
      /* 坏 caps 落最小集,与引擎 fail-closed 一致 */
    }
    console.log(`exec     external   caps=${caps.join(",")}   attempts=${t.exec_attempts}`);
  }
  if (t.kind === "triage") {
    console.log(`kind     triage   budget calls=${t.budget_calls ?? "-"} tokens=${t.budget_tokens ?? "-"}`);
    if (t.human) {
      try {
        for (const [i, h] of ((JSON.parse(t.human) as { question: string; answer: string | null; assumed?: boolean; options: string[] }[])).entries()) {
          console.log(`human#${i + 1}  ${h.answer ? `→ ${h.answer}${h.assumed ? "(assumed)" : ""}` : `待答: ${h.question}`}`);
        }
      } catch { /* 坏堆栈不展示 */ }
    }
    if (t.report_json) {
      try {
        const r = JSON.parse(t.report_json) as { findings?: unknown[]; pending_hypotheses?: unknown[]; assumed?: boolean };
        console.log(`report   findings=${r.findings?.length ?? 0} pending=${r.pending_hypotheses?.length ?? 0} assumed=${r.assumed === true}`);
      } catch { console.log("report   (report_json 已存但不可解析)"); }
    }
  }
  console.log("timeline");
  let prev: number | undefined;
  for (const s of v.timeline) {
    const ts = Date.parse(s.ts);
    console.log(`  ${s.ts.slice(11, 23)}  ${s.stage.padEnd(7)} ${prev === undefined ? "" : `+${fmtMs(ts - prev)}`}${s.note ? `  (${s.note})` : ""}`);
    prev = ts;
  }
  for (const a of v.assignments) {
    console.log(`assign   ${a.id} ${a.status}  in=${a.tokens_in} out=${a.tokens_out}${a.error ? `  err=${a.error}` : ""}`);
    if (a.session_dir) console.log(`         session: ${a.session_dir}`);
  }
  // 两本账分列呈现(§32.4 + issue#31):settled=经网关实测,reported_external=外部自报;未报=UNKNOWN 显式,绝不并 0。
  const usage = engine.ticketUsage(t.id);
  if (v.by_basis.length === 0) {
    console.log(usage.unknown.calls > 0
      ? `ledger   UNKNOWN(${usage.unknown.calls} 个派遣已交付但未自报用量——不计 0)`
      : "ledger   unreported(无账行——外部执行体未自报)");
  } else {
    for (const b of v.by_basis) {
      console.log(`ledger   ${b.basis.padEnd(18)} calls=${b.calls} in=${b.tokens_in} out=${b.tokens_out} cache=${b.cache_read} cost=${b.cost.toFixed(4)}`);
    }
    if (usage.unknown.calls > 0) console.log(`ledger   UNKNOWN              ${usage.unknown.calls} 个派遣已交付未自报(不并 0)`);
  }
  if (t.report) {
    console.log("--- report ---");
    console.log(t.report);
  }
  engine.db.$client.close();
}

function cmdUsage(): void {
  const engine = openEngine(stateDir, { readOnly: true });
  console.log("identity × consumer × purpose × class × transport × basis");
  for (const r of engine.usageSummary()) {
    console.log(`  ${(r.identity ?? "-").padEnd(22)} ${(r.consumer ?? "-").padEnd(10)} ${r.purpose.padEnd(13)} ${String(r.model_class).padEnd(5)} ${r.transport.padEnd(8)} ${r.basis.padEnd(18)} calls=${String(r.calls).padStart(3)} in=${String(r.tokens_in).padStart(7)} out=${String(r.tokens_out).padStart(5)} cost=${r.cost.toFixed(4)}`);
  }
  console.log("stage durations (last tickets)");
  for (const d of engine.stageDurations().slice(-14)) {
    console.log(`  ${d.ticket_id}  ${d.stage.padEnd(7)} +${fmtMs(d.ms)}`);
  }
  engine.db.$client.close();
}

/**
 * 日对账(§43 / 04 单):ledger=事实层,结算文件=结算层(公司网关积分导出
 * [{user,points}])。points÷rate 折 CNY,逐 user 出 diff;|diff|>tol 记 EXCEED 并 exit 1。
 * 阈值内=口径差忽略,不静默改账。
 */
function cmdReconcile(flags: Record<string, string>): void {
  const day = flags.day ?? new Date().toISOString().slice(0, 10);
  const file = flags.settlement;
  const rate = Number(flags.rate ?? 0); // points per CNY
  const tol = Number(flags.tol ?? 0.5);
  if (!file || !(rate > 0)) {
    console.error("用法: cospi reconcile --settlement <file.json> --rate <points/CNY> [--day YYYY-MM-DD] [--tol CNY]");
    process.exitCode = 1;
    return;
  }
  let settlement: { user: string; points: number }[];
  try {
    settlement = JSON.parse(readFileSync(file, "utf8")) as { user: string; points: number }[];
  } catch (e) {
    console.error(`结算文件读取失败: ${e}`);
    process.exitCode = 1;
    return;
  }
  const engine = openEngine(stateDir, { readOnly: true });
  try {
    const rows = engine.db
      .select({ trigger: schema.usageLedger.trigger, cost: sql<number>`SUM(${schema.usageLedger.cost})` })
      .from(schema.usageLedger)
      .where(and(like(schema.usageLedger.ts, `${day}%`), isNotNull(schema.usageLedger.trigger)))
      .groupBy(schema.usageLedger.trigger)
      .all() as unknown as { trigger: string; cost: number }[];
    // 按人查账=按 trigger 第三段(计费身份)聚合:结算文件的 user 键是裸账号名,整串 trigger 与之永不同形,故先解析再比(解析不出=不进对账,同旧 isNotNull 口径)。
    const ledger = new Map<string, number>();
    for (const r of rows) {
      const id = triggerUser(r.trigger);
      if (!id) continue;
      ledger.set(id, (ledger.get(id) ?? 0) + r.cost);
    }
    const settle = new Map<string, number>();
    for (const s of settlement) settle.set(s.user, (settle.get(s.user) ?? 0) + s.points / rate);
    const users = [...new Set([...ledger.keys(), ...settle.keys()])].sort();
    let exceeded = 0;
    console.log(`reconcile ${day} (rate=${rate} pts/CNY, tol=${tol})`);
    for (const u of users) {
      const l = ledger.get(u) ?? 0;
      const s = settle.get(u) ?? 0;
      const diff = s - l;
      const bad = Math.abs(diff) > tol;
      if (bad) exceeded++;
      console.log(`  ${bad ? "EXCEED" : "  ok  "} ${u.padEnd(10)} ledger=${l.toFixed(4)} settled=${s.toFixed(4)} diff=${diff >= 0 ? "+" : ""}${diff.toFixed(4)}`);
    }
    if (exceeded) process.exitCode = 1;
  } finally {
    engine.db.$client.close();
  }
}

/**
 * issue#134 G5: worker/人侧的输出契约查询(cospi format list|get)——与 daemon HTTP /v1/mcp 的 format_list/format_get 同一对工具。
 * 取 CLI 子命令而非另立 pi 工具集:worker 会话本就经 shell 跑 bin/cospi(triage 契约先例),子命令面 diff 更小、不新增工具管道与 scope 白名单;
 * 直读本地 stateDir(--ticket 走只读 engine,同 triage decide),按票/渠道渠道过滤口径与 daemon 面同源(core listFormatsForChannel/getFormatForChannel)。
 */
function cmdFormat(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "";
  const wantId = args[1] ?? "";
  if ((sub !== "list" && sub !== "get") || (sub === "get" && !wantId)) {
    console.error("usage: cospi format list [--ticket <id>|--channel <ch>] | cospi format get <id> [--ticket <id>|--channel <ch>]");
    process.exitCode = 1;
    return;
  }
  let config: OutputConfig;
  try {
    const configPath = join(stateDir, "config", "output.json");
    config = parseOutputConfig(existsSync(configPath) ? readFileSync(configPath, "utf8") : null);
  } catch (e) {
    console.error(String((e as Error)?.message ?? e)); // 非法偏好=不猜契约(fail-closed,与 core parseOutputConfig 同口径)
    process.exitCode = 1;
    return;
  }
  let engine: Engine | undefined;
  try {
    let channel: string | undefined = flags.channel;
    if (flags.ticket) {
      engine = openEngine(stateDir, { readOnly: true });
      const ticket = engine.getTicket(flags.ticket);
      if (!ticket) {
        console.error("无此票(--ticket 取本地票 id 查其渠道;查任意渠道用 --channel <ch>)");
        process.exitCode = 1;
        return;
      }
      channel = triggerChannel(ticket.trigger) || undefined;
    }
    if (sub === "list") {
      console.log(JSON.stringify({ channel: channel ?? null, formats: listFormatsForChannel(channel, config) }, null, 2));
    } else {
      const fmt = getFormatForChannel(wantId, channel, config);
      if (!fmt) {
        console.error(`未知输出 format:${wantId}(未注册,或被渠道 ${channel ?? "(未给)"} 的能力位/配置偏好筛掉;先跑 cospi format list 看可用清单)`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(fmt, null, 2));
    }
  } finally {
    engine?.db.$client.close();
  }
}

function cmdTriage(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "";
  if (sub === "decide") {
    const engine = openEngine(stateDir, { readOnly: true });
    const ticket = engine.getTicket(flags.ticket ?? args[1] ?? "");
    if (!ticket) {
      console.error("无此票(宿主裁决需读票面预算与台账)");
      engine.db.$client.close();
      process.exitCode = 1;
      return;
    }
    let state: Record<string, number> = {};
    try {
      state = JSON.parse(flags.json ?? "{}") as Record<string, number>;
    } catch {
      console.error("--json 需为对象");
      engine.db.$client.close();
      process.exitCode = 1;
      return;
    }
    const usage = engine.ticketUsage(ticket.id);
    const decision = decideNext(
      {
        symptoms_total: state.symptoms_total ?? 0,
        symptoms_covered: state.symptoms_covered ?? 0,
        retained: state.retained ?? 0,
        excluded: state.excluded ?? 0,
        excluded_evidenced: state.excluded_evidenced ?? 0,
        calls: usage.calls,
        tokens: usage.tokens,
      },
      { max_calls: ticket.budget_calls ?? 60, max_tokens: ticket.budget_tokens ?? 400_000 },
    );
    console.log(JSON.stringify({ ...decision, used: usage, budget: { calls: ticket.budget_calls ?? 60, tokens: ticket.budget_tokens ?? 400_000 } }));
    engine.db.$client.close();
    return;
  }
  if (sub === "ask" || sub === "reply") {
    const port = gwFilePort() ?? readGwPort();
    const token = cliToken();
    const body = sub === "ask"
      ? { ticket_id: flags.ticket, question: flags.question, options: (flags.options ?? "").split(",").map((s) => s.trim()).filter(Boolean), default_option: flags.default }
      : { ticket_id: flags.ticket, choice: flags.choice };
    void fetch(`${daemonBase()}/v1/triage/${sub}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }).then(async (r) => {
      console.log(JSON.stringify(await r.json()));
      if (!r.ok) process.exitCode = 1;
    }).catch((e: unknown) => {
      console.error("daemon 不可达:", String(e));
      process.exitCode = 1;
    });
    return;
  }
  console.error("usage: cospi triage decide --ticket <id> --json '<state>' | ask --ticket <id> --question q --options a,b [--default a] | reply --ticket <id> --choice x");
  process.exitCode = 1;
}

function cmdStop(): void {
  if (!existsSync(pidPath)) {
    console.error("no daemon.pid");
    process.exitCode = 1;
    return;
  }
  try {
    process.kill(Number(readFileSync(pidPath, "utf8")), "SIGTERM"); // Windows 下进程即被终止(等效),ESRCH 由 catch 收口
    console.log("stop signalled");
  } catch (e) {
    const gone = typeof e === "object" && e !== null && "code" in e && e.code === "ESRCH";
    console.error(gone ? "daemon 已不在(清理 pid 文件)" : "stop 失败(权限或跨会话,详见 daemon.log;Windows 可用任务管理器结束该 pid)");
    if (gone) rmSync(pidPath, { force: true });
    process.exitCode = 1;
  }
}

const [, , cmd, ...rest] = process.argv;
const flags: Record<string, string> = {};
const positional: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i];
  if (arg.startsWith("--")) {
    const key = arg.slice(2);
    const value = rest[i + 1];
    if (value !== undefined && !value.startsWith("--")) {
      flags[key] = value;
      i++;
    } else {
      flags[key] = "true";
    }
  } else {
    positional.push(arg);
  }
}

/** 进程管理(service):后台起停/状态/日志/开机自启——安装版的运维面,不让使用者自己 nohup。 */
function cmdService(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "status";
  const logPath = join(stateDir, "daemon.log");
  const spawnDaemon = (): void => {
    mkdirSync(stateDir, { recursive: true });
    const fd = openSync(logPath, "a");
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "start", ...(flags["gw-port"] ? ["--gw-port", flags["gw-port"]] : [])], {
      detached: true,
      windowsHide: true, // issue:Windows 服务化——不弹控制台窗口
      stdio: ["ignore", fd, fd],
      env: process.env,
    });
    child.unref();
    closeSync(fd);
  };
  const sleep150 = (): void => void execFileSync(process.execPath, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150)"]);
  const waitReady = (): void => {
    for (let i = 0; i < 30 && !daemonAlive(); i++) sleep150();
  };
  // issue#17(c) restart 等旧 pid 退出 + 端口释放再 spawn:连续重启不撞端口/锁。
  const waitGone = (): void => {
    for (let i = 0; i < 100 && daemonAlive(); i++) sleep150();
    const port = readGwPort();
    // 探针主机跟随监听面:绑具体网卡口时环回没有 listener,照 127.0.0.1 连会误判"端口已释放"
    const host = apiHostAt(stateDir, process.env.COSPI_HOST);
    for (let i = 0; i < 100; i++) {
      const probe = spawnSync(process.execPath, ["-e", `require("node:net").connect(${port}, ${JSON.stringify(host)}).on("connect", () => process.exit(0)).on("error", () => process.exit(1))`], { stdio: "ignore" });
      if (probe.status !== 0) break; // 连不上=端口已释放
      sleep150();
    }
  };
  switch (sub) {
    case "start": {
      const alive = daemonAlive();
      if (alive) return void console.log(`cospi daemon 已在运行(pid ${alive})`);
      spawnDaemon();
      waitReady();
      const pid = daemonAlive();
      if (pid) { console.log(`cospi daemon 已后台启动 · pid ${pid} · port ${readGwPort()} · 日志 ${logPath}`); } else { const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").slice(-5).join("\n") : "(无日志)"; console.log(`cospi daemon 启动中(尚未见 pid),稍后 \`cospi service status\` 复核;日志 ${logPath}\n--- daemon.log 尾部 ---\n${tail}`); }
      break;
    }
    case "stop":
      cmdStop();
      break;
    case "restart": {
      cmdStop();
      waitGone(); // issue#17(c):旧 pid 退出 + 端口释放再 spawn(连续 10 次 restart 无端口/pid 失败)
      spawnDaemon();
      waitReady();
      const pid = daemonAlive();
      console.log(pid ? `cospi daemon 已重启 · pid ${pid} · port ${readGwPort()}` : `cospi daemon 重启中,稍后 \`cospi service status\` 复核;日志 ${logPath}`);
      break;
    }
    case "status": {
      const alive = daemonAlive();
      console.log(alive ? `running · pid ${alive} · port ${readGwPort()} · log ${logPath}` : `stopped · 启动:\`cospi service start\` · 日志 ${logPath}`);
      break;
    }
    case "logs": {
      const n = Number(flags.n ?? "40");
      if (!existsSync(logPath)) return void console.log(`无日志:${logPath}`);
      console.log(readFileSync(logPath, "utf8").split("\n").slice(-n).join("\n"));
      break;
    }
    case "install": {
      const mainJs = fileURLToPath(import.meta.url);
      const home = homedir();
      if (process.platform === "darwin") {
        const plist = join(home, "Library", "LaunchAgents", "com.cospi.daemon.plist");
        writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.cospi.daemon</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${mainJs}</string><string>start</string></array>
  <key>WorkingDirectory</key><string>${process.cwd()}</string>
  <key>EnvironmentVariables</key><dict><key>COSPI_HOME</key><string>${resolve(stateDir)}</string>${process.env.COSPI_RUNTIME ? `<key>COSPI_RUNTIME</key><string>${resolve(process.env.COSPI_RUNTIME)}</string>` : ""}</dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${logPath}</string>
  <key>StandardErrorPath</key><string>${logPath}</string>
</dict></plist>`);
        try {
          execFileSync("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 501}`, plist]);
        } catch {
          console.log(`plist 已写 ${plist};launchctl bootstrap 未生效,可手动:launchctl load ${plist}`);
        }
        console.log(`开机自启已装(LaunchAgent):${plist}`);
      } else {
        const unitDir = join(home, ".config", "systemd", "user");
        mkdirSync(unitDir, { recursive: true });
        const unit = join(unitDir, "cospi.service");
        writeFileSync(unit, `[Unit]\nDescription=cospi daemon\n\n[Service]\nWorkingDirectory=${process.cwd()}\nEnvironment=COSPI_HOME=${resolve(stateDir)}\n${process.env.COSPI_RUNTIME ? `Environment=COSPI_RUNTIME=${resolve(process.env.COSPI_RUNTIME)}\n` : ""}ExecStart=${process.execPath} ${mainJs} start\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`);
        try {
          execFileSync("systemctl", ["--user", "daemon-reload"]);
          execFileSync("systemctl", ["--user", "enable", "--now", "cospi.service"]);
        } catch {
          console.log(`unit 已写 ${unit};systemctl 未生效,可手动:systemctl --user enable --now cospi`);
        }
        console.log(`开机自启已装(systemd user):${unit}`);
      }
      break;
    }
    case "uninstall": {
      const svc = autostartService();
      if (svc === null) console.log("本平台没有服务登记面(Windows 只有任务计划/登录启动,没有 cospi 服务名)——要清掉实例用 `cospi uninstall`");
      else if (!existsSync(svc.file)) console.log(`没有自启服务登记:${svc.file} 不在`);
      else {
        removeAutostartService(svc.file);
        console.log(`已移除 ${svc.label}:${svc.file}`);
      }
      break;
    }
    default:
      console.log("usage: cospi service start|stop|restart|status|logs [-n N]|install|uninstall");
  }
}

/** 开机自启登记面的位置(一台机器一份服务名,不是每实例一份)。Windows 没有第三档:与 service install 的写入面同口径。 */
function autostartService(): { label: string; file: string } | null {
  const home = homedir();
  if (process.platform === "darwin") return { label: "LaunchAgent", file: join(home, "Library", "LaunchAgents", "com.cospi.daemon.plist") };
  if (process.platform === "linux") return { label: "systemd unit", file: join(home, ".config", "systemd", "user", "cospi.service") };
  return null;
}

/** 拆自启登记:先退装载(launchctl bootout / systemctl disable --now)再删文件;命令不可用或未装载=只删文件,不抛。 */
function removeAutostartService(file: string): void {
  if (process.platform === "darwin") {
    try {
      execFileSync("launchctl", ["bootout", `gui/${process.getuid?.() ?? 501}`, file]);
    } catch {
      /* 未装载=本来没登记 */
    }
  } else {
    try {
      execFileSync("systemctl", ["--user", "disable", "--now", "cospi.service"]);
    } catch {
      /* 同上 */
    }
    try {
      execFileSync("systemctl", ["--user", "daemon-reload"]);
    } catch {
      /* 同上 */
    }
  }
  rmSync(file, { force: true });
}

function daemonAlive(): number | null {
  // 存活 daemon 的 pid;null=没在跑。doctor/backup/restore 共用(EPERM 语义见 upgrade.readDaemonPid)。
  return readDaemonPid(stateDir);
}

/**
 * 离线直写的独占锁包装(issue#40,与 cmdEnv/cmdIdentity 同口径):取锁 → 写完 → 才放锁。
 * 同步版 withWriteLock 不够用——插件装载面(插件文件 + plugins.json/sources.json)的写入是异步的,
 * 同步包装会在写完成前归还锁,等于没有单写者。锁被活着的主人持有时 acquire 抛错=拒写(fail-closed)。
 */
async function offlineWrite<T>(fn: () => Promise<T> | T): Promise<T> {
  const release = new WriteLock(join(stateDir, "write.lock")).acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}

/** issue#12 工作区 CLI 面:curate 提审 → review 批准/拒绝;pending 列队。直连 state 库(WAL 多进程安全)。 */
function workspaceStore(): { store: WorkspaceStore; close: () => void } {
  const engine = openEngine(stateDir);
  const store = new WorkspaceStore(engine.db, {
    wiki: engine.wiki,
    guard: new PathGuard({ home: stateDir, runtime: resolveRuntime(stateDir).runtime }), // issue#40:外置 COSPI_RUNTIME 时写边界跟着 RuntimeContext 走
    commitAssets: (m, paths) => {
      // issue#26(c):只 stage 本次批准的精确路径(绝不 git add -A);记录 expected HEAD,HEAD 被移动=拒(可重试)。
      const headBefore = execFileSync("git", ["-C", stateDir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      execFileSync("git", ["-C", stateDir, "add", "--", ...paths]);
      const headNow = execFileSync("git", ["-C", stateDir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (headNow !== headBefore) {
        execFileSync("git", ["-C", stateDir, "reset", "-q", "--", ...paths]);
        throw new Error(`git HEAD 已移动(${headBefore.slice(0, 12)} → ${headNow.slice(0, 12)}),本次落地拒绝(可重试)`);
      }
      const dirty = execFileSync("git", ["-C", stateDir, "status", "--porcelain", "--", ...paths], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (dirty) execFileSync("git", ["-C", stateDir, "-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", m, "--", ...paths]);
    },
  });
  return { store, close: () => engine.db.$client.close() };
}

async function cmdCurate(args: string[], flags: Record<string, string>): Promise<void> {
  if (args[0] === "list" || args[0] === "pending") return cmdPending();
  const kind = flags.kind === "knowledge" ? "knowledge" : "memory";
  const path = flags.path ?? "";
  const content = flags.content ?? (flags.file ? readFileSync(flags.file, "utf8") : "");
  if (!path || !content) {
    console.log("usage: cospi curate --kind memory|knowledge --path <逻辑路径> (--file <内容文件> | --content <内容>) [--person <id>] | list");
    process.exitCode = 1;
    return;
  }
  // issue#26(a):daemon 在跑=写走命令面;真离线先取独占锁再直写(状态机落地可重试,见 cospi pending)。
  const via = await daemonWrite("/v1/admin/workspace/curate", { kind, path, content, summary: flags.summary, tags: flags.tags, person: flags.person });
  if (via) {
    const id = String(via.body.id ?? "");
    console.log(via.ok ? `curate → pending ${id}(${kind} ${path});审批:cospi review ${id} approve|reject` : "curate 被拒");
    if (!via.ok) process.exitCode = 1;
    return;
  }
  const id = withWriteLock(join(stateDir, "write.lock"), () => {
    const { store, close } = workspaceStore();
    try {
      return store.curate(flags.person, { kind, path, content, summary: flags.summary, tags: flags.tags });
    } finally {
      close();
    }
  });
  console.log(`curate → pending ${id}(${kind} ${path};offline);审批:cospi review ${id} approve|reject`);
}

async function cmdReview(args: string[], flags: Record<string, string>): Promise<void> {
  const [id, decision] = args;
  if (!id || (decision !== "approve" && decision !== "reject")) {
    console.log("usage: cospi review <pendingId> approve|reject [--by <谁>]");
    process.exitCode = 1;
    return;
  }
  const via = await daemonWrite("/v1/admin/workspace/review", { id, decision, by: flags.by ?? "admin" });
  if (via) {
    console.log(via.ok ? `review ${id}: ${decision === "approve" ? "批准,已落地" : "拒绝,不落地"}` : `review ${id}: 被拒`);
    if (!via.ok) process.exitCode = 1;
    return;
  }
  const ok = withWriteLock(join(stateDir, "write.lock"), () => {
    const { store, close } = workspaceStore();
    try {
      return store.review(id, decision, flags.by ?? "admin");
    } finally {
      close();
    }
  });
  console.log(ok ? `review ${id}: ${decision === "approve" ? "批准,已落地" : "拒绝,不落地"}(offline)` : `review ${id}: 不可审(已拒/查无;卡壳状态见 cospi pending)`);
  if (!ok) process.exitCode = 1;
}

/** 一次票面动作的摘要行(#261):新发/作废各几把(恒脱敏)+ 该人还剩几把。CLI 两条写面(在线 daemon 命令面 / 离线锁直写)共用。 */
function tokenActionLine(event: string, user: string, tokens: string[], revoked: string[], remaining: number): string {
  const bits: string[] = [`${event}: ${user}`];
  if (tokens.length) bits.push(`新发 ${tokens.length} 把(${tokens.join(" ")})`);
  if (revoked.length) bits.push(`作废 ${revoked.length} 把(${revoked.join(" ")})`);
  bits.push(`该人还剩 ${remaining} 把`);
  return bits.join("  ");
}

/** issue#77 凭据即身份:cospi token list|issue|rotate|revoke —— 票面发新/轮换/作废(principals.json)。
 *  轮换=发新→作废旧(时点切换零停机,旧票即刻拒=fail-closed);动作入 domain_events 可审计。
 *  写走 daemon 命令面(单写者);真离线先取独占锁再直写并入账(同 curate 纪律)。
 *  issue#261 一人多 key:list 按人聚合(--user 过滤);rotate/revoke 的「按把」与「按人」显式分开 ——
 *  --key 只动那一把,--user 动该人全部。位置参数 `<用户|旧票>` 已废:同一个串两义就是本次要修的洞。 */
async function cmdToken(args: string[], flags: Record<string, string>): Promise<void> {
  const [sub, who] = args;
  const usage = "usage: cospi token list [--user <名>] | issue --user <名> [--scope admin|panel|chat|worker] [--hard <N>] [--soft <N>] [--ttl <小时,<=720>] | rotate --key <票面>|--user <名> | revoke --key <票面>|--user <名>";
  if (sub === "list") {
    const rows = Object.entries(readPrincipals(stateDir)).filter(([, d]) => flags.user === undefined || d.user === flags.user);
    if (!rows.length) return void console.log(flags.user !== undefined ? `token: ${flags.user} 名下无票` : "token: 空(principals.json 无票)");
    // 按人聚合(#261):一人多把时同一人的行连排,人级给「共几把 / 几把已过期」,行级给「上次用过 / 签发于 / 谁签的」。
    const byUser = new Map<string, [string, PrincipalDef][]>();
    for (const [t, d] of rows) {
      const keys = byUser.get(d.user);
      if (keys) keys.push([t, d]);
      else byUser.set(d.user, [[t, d]]);
    }
    const now = new Date().toISOString();
    for (const [user, keys] of byUser) {
      const dead = keys.filter(([, d]) => d.expires_ts !== undefined && d.expires_ts <= now).length;
      console.log(`${user}: ${keys.length} 把${dead > 0 ? `(${dead} 把已过期)` : ""}`);
      for (const [t, d] of keys) {
        console.log(`  ${maskToken(t)}  ${(d.scope ?? "chat").padEnd(7)}  用后 ${d.last_used_ts ?? "从未"}  签发 ${d.created_ts ?? "-"}${d.created_by ? `(by ${d.created_by})` : ""}${d.hard_cny !== undefined ? `  hard=${d.hard_cny}` : ""}${d.expires_ts ? `  exp ${d.expires_ts}` : ""}`);
      }
    }
    return;
  }
  if (sub !== "issue" && sub !== "rotate" && sub !== "revoke") {
    console.log(usage);
    process.exitCode = 1;
    return;
  }
  // 定位口径必须显式(#261):--key 只动那一把,--user 动该人全部。位置参数与「两个都不给/都给」一律拒,
  // 因为旧口径正是「一个串两义 + 只删命中的第一把」⇒ 传人名时静默漏吊。
  if (sub !== "issue" && (who !== undefined || (flags.key === undefined) === (flags.user === undefined))) {
    console.log(`token ${sub}: 必须显式给定位口径 —— --key <票面> 只动那一把,--user <名> 动该人全部(位置参数已废:一个串两义就是本次要修的洞)`);
    console.log(usage);
    process.exitCode = 1;
    return;
  }
  const scope = (flags.scope ?? "chat") as "admin" | "panel" | "chat" | "worker";
  const match: "key" | "user" = sub !== "issue" && flags.user !== undefined ? "user" : "key";
  const target = sub === "issue" ? (who ?? flags.user ?? "") : (flags.key ?? flags.user ?? "");
  if (!target) {
    console.log(usage);
    process.exitCode = 1;
    return;
  }
  // --ttl <小时>:0.1667=10 分钟会话档,720=30 天持久档;不给=不过期(现状)。与 Set-Cookie 的 Max-Age 同源(cookieMaxAgeSeconds)。
  const ttlHours = flags.ttl !== undefined ? Number(flags.ttl) : undefined;
  if (ttlHours !== undefined && (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 720)) {
    console.error(`token ${sub}: --ttl 只许 0 < 小时 <= 720(30 天),收到 ${flags.ttl}`);
    process.exitCode = 1;
    return;
  }
  const budget = { ...(flags.hard !== undefined ? { hard_cny: Number(flags.hard) } : {}), ...(flags.soft !== undefined ? { soft_cny: Number(flags.soft) } : {}) };
  const body = { action: sub, who: target, scope, ...(sub === "issue" ? {} : { match }), ...budget, ...(ttlHours !== undefined ? { ttl_hours: ttlHours } : {}) };
  const via = await daemonWrite("/v1/admin/tokens", body);
  if (via) {
    // daemon 回包里的 revoked 已是掩码(daemon 侧脱敏),这里不再二次掩码。
    const out = via.body as { event?: string; user?: string; tokens?: string[]; revoked?: string[]; remaining?: number; error?: string };
    console.log(via.ok ? tokenActionLine(out.event ?? sub, out.user ?? target, out.tokens ?? [], out.revoked ?? [], out.remaining ?? -1) : `token ${sub}: 被 daemon 拒(${out.error ?? "未知"})`);
    if (!via.ok) process.exitCode = 1;
    return;
  }
  // issue#263 签发即校验:票面 user 必须对得上成员档案(person 表为空 = 单人实例,不受影响)。
  // 按把定位(--key <票面>)时 target 不是人名,不参与这条判定。
  if (sub === "issue" || match === "user") {
    const eng = openEngine(stateDir);
    try {
      const bad = checkPrincipal(eng.persons(), target, scope);
      if (!bad.ok) {
        console.error(`token ${sub}: ${bad.error}`);
        process.exitCode = 1;
        return;
      }
    } finally {
      eng.db.$client.close();
    }
  }
  const action = withWriteLock(join(stateDir, "write.lock"), () => {
    const out =
      sub === "issue"
        ? issueToken(stateDir, { user: target, scope, created_by: "local", ...budget, ...(ttlHours !== undefined ? { ttlHours } : {}) })
        : sub === "rotate"
          ? rotateToken(stateDir, target, { match, by: "local" })
          : revokeToken(stateDir, target, { match });
    if (!out) return null;
    const engine = openEngine(stateDir);
    try {
      // 域事件载荷恒脱敏(#261):作废票面只留掩码,加 remaining 让审计能分辨「这个人还剩几把」。
      engine.emit(out.event, `user:${out.user}`, { scope: out.scope, revoked: out.revoked.map(maskToken), remaining: out.remaining, by: "cli" });
    } finally {
      engine.db.$client.close();
    }
    return out;
  });
  if (!action) {
    console.log(`token ${sub}: 无匹配凭据(${target})——本次口径「${match === "key" ? "按把" : "按人"}」下查无此票;口径给错了就换另一个(--key 只动那一把,--user 动该人全部)`);
    process.exitCode = 1;
  }
  else console.log(`${tokenActionLine(action.event, action.user, action.tokens.map(maskToken), action.revoked.map(maskToken), action.remaining)}(offline)——旧票即刻拒(fail-closed)`);
}

function cmdPending(): void { const { store, close } = workspaceStore();
try {
  const rows = store.pending();
  const stuck = store.stuck();
  if (!rows.length && !stuck.length) return void console.log("pending: 空");
  for (const r of rows) console.log(`  ${r.id}  ${r.kind.padEnd(9)} ${r.person_id}  ${r.path}  (${r.created_ts})`);
  for (const r of stuck) console.log(`  ${r.id}  ${r.status.padEnd(9)} ${r.person_id}  ${r.path}  [落地卡壳(issue#26 状态机可重试):cospi review ${r.id} approve]`);
} finally {
  close();
} }

/** hooks 体检(issue#11):悬空订阅清单——订阅了但从不触发的事件(拼写错 / 已退役名)。 */
function cmdHooks(args: string[]): void {
  const hooks = new Subscriptions({ dirs: [join(stateDir, "hooks")], config: {} });
  hooks.load();
  if (args[0] === "doctor") {
    const dangling = hooks.doctor();
    if (!dangling.length) {
      console.log(`hooks doctor: ${hooks.list().length} 个 hook,无悬空订阅`);
      return;
    }
    console.log(`hooks doctor: ${dangling.length} 条悬空订阅(订阅了但从不触发):`);
    for (const d of dangling) console.log(`  ${d.name} · ${d.event}`);
    process.exitCode = 1;
    return;
  }
  console.log("usage: cospi hooks doctor");
}

/**
 * issue#162:实例卸载正门。安全闸=目标必须是**实例根**(含合法 cospi.json),否则整段拒绝(防误删别的目录)。
 * 四步成对:① 停该实例 daemon(若在跑)→ ② 拆自启登记(只拆指向本实例的那份)→ ③ 删实例目录 →
 * ④ 注销登记表条目(剪空则连登记表文件+专用子目录一起删,让 magpie 那侧的检测回到 Missing)。
 */
async function cmdUninstall(args: string[], flags: Record<string, string>): Promise<void> {
  const expandHome = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
  const target = resolve(expandHome(args[0] ?? resolveStateDir()));
  if (!isInstanceRoot(target)) {
    console.error(`cospi uninstall: 拒绝删除 ${target}——不是 cospi 实例目录(缺合法 ${MANIFEST_NAME}),目录原样未动`);
    console.error("  安全闸按实例标记判定:在实例里直接跑 `cospi uninstall`(不带路径)取当前实例;卸载别的实例写全路径。");
    process.exitCode = 1;
    return;
  }
  const pid = readDaemonPid(target);
  const svc = autostartService();
  // 自启登记一台机器只有一份:只有服务体里写着本实例的落点(WorkingDirectory/COSPI_HOME)才算「这实例的」。
  const slashed = target.split("\\").join("/");
  const pointsHere = svc !== null && existsSync(svc.file) && (() => {
    try {
      const text = readFileSync(svc.file, "utf8");
      return text.includes(target) || text.includes(slashed);
    } catch {
      return false;
    }
  })();
  const mine = readRegistry().live.filter((e) => sameDir(e.dir, target));
  console.log(`cospi uninstall — 目标 ${target}`);
  console.log(`  daemon     ${pid === null ? "未运行" : `运行中(pid ${pid})——先停再删`}`);
  console.log(`  自启服务   ${svc === null ? "本平台无服务登记面(Windows:只删目录)" : !existsSync(svc.file) ? `未登记(${svc.file} 不在)` : pointsHere ? `${svc.label}:要拆(${svc.file})` : `${svc.label}:登记指向别的落点——不动(${svc.file})`}`);
  console.log(`  登记表     ${mine.length ? `${mine.length} 条指向本实例——要注销` : "无本实例条目"}`);
  if (flags["dry-run"] !== undefined) {
    console.log("cospi uninstall — --dry-run:以上清单未动任何东西。");
    return;
  }
  if (flags.yes === undefined) {
    if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
      console.error("cospi uninstall: 非交互环境拒绝删除——确认无误后加 --yes 重跑(要预览用 --dry-run)");
      process.exitCode = 1;
      return;
    }
    const answer = (await askLine("  ↑ 以上四项将被删除,不可逆。继续? [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      console.log("cospi uninstall: 已放弃(实例目录与登记表原样未动)");
      return;
    }
  }
  try {
    const stopped = await stopDaemon(target);
    if (stopped !== null) console.log(`  ① 已停 daemon(pid ${stopped})`);
    if (pointsHere && svc !== null) {
      removeAutostartService(svc.file);
      console.log(`  ② 已拆自启登记:${svc.file}`);
    }
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    console.log("  ③ 已删实例目录");
    const r = unregisterInstance(target);
    console.log(`  ④ 登记表:注销 ${r.removed} 条${r.empty ? ";表已空 → 登记表文件与专用子目录一并删掉(magpie 检测回 Missing)" : ""}`);
  } catch (e) {
    console.error(`cospi uninstall: 卸载未完成——${String((e as Error)?.message ?? e)}`);
    process.exitCode = 1;
  }
}

/** 接入/升级自检:只读报告 state 目录/配置/进程/库状态——迁移与接入的第一道验证。 */
async function cmdDoctor(flags: Record<string, string> = {}): Promise<void> {
  // issue#79 node 解析真相(只读,零修复,先于 state 闸——新机排 PATH 正是没库时):
  // 多命中/幽灵 stub/版本不足三病态逐条给病症与修法。
  const nh = probeNode();
  console.log(`cospi doctor — node: ${nh.version} @ ${nh.execPath}`);
  console.log(`  engines        ${nh.enginesOk ? `✓ ${nh.engines}` : `✗ 低于 ${nh.engines}`}`);
  if (nh.hits.length > 1) console.log(`  多命中         ⚠ ${nh.hits.length} 个(首个=赢家): ${nh.hits.join(" → ")}`);
  for (const g of nh.ghost) console.log(`  幽灵 stub      ✗ ${g} —— WindowsApps 应用执行别名 stub`);
  for (const i of nh.issues) console.log(`  ⚠ ${i}`);
  if (!nh.issues.length) console.log("  解析面         ✓ 单一命中/无幽灵 stub");
  if (!nh.enginesOk) process.exitCode = 1;
  // issue#162:全局实例登记表(跨实例面的地基,也是插件适配器的检测锚点)。失效条目=目录已删或已无 cospi.json。
  const registry = readRegistry(registryDir());
  if (registry.live.length) console.log(`  实例登记       ✓ ${registry.live.length} 个在档: ${registry.live.map((e) => e.dir).join(" · ")}`);
  if (registry.stale.length) {
    const pruned = flags["prune"] !== undefined ? pruneRegistry(registryDir()) : null;
    console.log(`  实例登记       ${pruned === null ? `⚠ ${registry.stale.length} 条失效(目录已删/无 ${MANIFEST_NAME})——加 --prune 剪枝` : `已剪掉 ${pruned.removed} 条失效条目${pruned.empty ? "(表已空:连登记表文件+专用子目录一并删掉)" : ""}`}`);
  }
  if (!existsSync(join(stateDir, "cospi.db"))) {
    console.log(`doctor: ${join(stateDir, "cospi.db")} 不存在——先 \`cospi start\` 建库(迁移在 daemon 启动时执行),再回来体检。`);
    process.exit(1);
  }
  const engine = openEngine(stateDir, { readOnly: true }); // 只读自检(低危#10):迁移归 daemon 启动,doctor 不再旁路写
  try {
    const alive = daemonAlive();
    const row = (label: string, v: string) => console.log(`  ${label.padEnd(13)} ${v}`);
    console.log(`cospi doctor — root: ${stateDir}`);
    // issue#79 node 解析真相(只读,零修复):多命中/幽灵 stub/版本不足三病态逐条给病症与修法
    const nh = probeNode();
    row("node", `${nh.version} @ ${nh.execPath}`);
    row("  engines", nh.enginesOk ? `✓ ${nh.engines}` : `✗ 低于 ${nh.engines}(issue#79)`);
    if (nh.hits.length > 1) row("  多命中", `⚠ ${nh.hits.length} 个: ${nh.hits.join(" → ")}`);
    for (const g of nh.ghost) row("  幽灵 stub", `✗ ${g}(WindowsApps 应用执行别名)`);
    for (const i of nh.issues) console.log(`  ⚠ ${i}`);
    if (!nh.enginesOk) process.exitCode = 1;
    // #348①:DEC-33 旧库 fail-closed 闸 —— 旧形制库(user/person/channel/on_behalf_of 列还在 ticket 上)不认,报「需重建」。
    // migrate() 用 CREATE TABLE IF NOT EXISTS,对既有库不生效;旧库不会自动迁移(DEC-33:旧库不认)。
    {
      const cols = (engine.db.$client.prepare("PRAGMA table_info(ticket)").all() as { name: string }[]).map((c) => c.name);
      const old = ["user", "person", "channel", "on_behalf_of"].filter((c) => cols.includes(c));
      if (old.length) {
        row("schema", `✗ 库版本过旧,需重建 —— ticket 表仍有 DEC-33 退场列: ${old.join(", ")}(旧库不认,不自动迁移;删库重建或手动迁移)`);
        process.exitCode = 1;
      } else {
        row("schema", "只读可查 ✓(迁移归 daemon 启动,doctor 不动库)");
      }
    }
    row("daemon", alive ? `running (pid ${alive}, port ${readGwPort()})` : "stopped");
    let gwNote = "";
    if (existsSync(gwPath)) {
      try {
        gwNote = hasInlineSecrets(JSON.parse(readFileSync(gwPath, "utf8"))) ? " ⚠ 含明文密钥,建议 env:VAR" : " 密钥经 env 引用✓";
      } catch {
        gwNote = " (解析失败)";
      }
    }
    row("gateway", existsSync(gwPath) ? `gw.json ✓ (port ${readGwPort()})${gwNote}` : "缺 gw.json → cp docs/gw.example.json .cospi/gw.json");
    // issue#246:这一行答的是「现在谁能进来」= 闸门事实,不再逐行打印四个凭据文件的存在性。
    // 旧文案在 daemon.secret 在位时打印「principals.json 未配置(开放模式)」= 与事实相反:主钥匙在位 ⇒ 闸门照样要票面,匿名 401。
    {
      const keys: string[] = [];
      if (process.env.COSPI_TOKEN !== undefined) keys.push("COSPI_TOKEN");
      if (existsSync(join(stateDir, "daemon.secret"))) keys.push("daemon.secret");
      const now = new Date().toISOString();
      const people = [...new Set(Object.values(readPrincipals(stateDir)).map((d) => `${d.user}${d.scope ? `(${d.scope})` : "(chat)"}${d.expires_ts && d.expires_ts <= now ? " 已过期" : ""}`))];
      row("auth", keys.length || people.length
        ? `要票面:主钥匙 ${keys.join("+") || "无"}${people.length ? ` · 具名票 ${people.join(", ")}` : ""}`
        : "开放模式:无任何凭据源 ⇒ 匿名放行(单人实例请留 daemon.secret 在位)");
      row("oauth", existsSync(join(stateDir, "oauth.json")) ? "oauth.json ✓" : "未配置");
      // issuer 尾斜杠差异会让验签与 Discovery 双双失败,所以把归一后的值原样回显出来。
      try {
        const oidc = loadOidc(stateDir);
        row("oidc", oidc
          ? `oidc.json ✓ issuer=${oidc.issuer || "(空)"}${oidc.static_metadata ? " · 静态元数据(不出网)" : ""}`
          : "未配置");
      } catch (e) {
        row("oidc", `⚠ oidc.json 读不进:${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // issue#243:清单一致性出口 —— 敏感名状文件躺在工作树且没被 .gitignore 覆盖(#242 的引导态/CI 漏面)。
    // 清单真源在 @cospi/core 的 SENSITIVE_GLOBS;这里只诊断,不改工作树。
    {
      const bare = checkUnignoredSecrets(stateDir);
      row("secret-files", bare.length ? `⚠ ${bare.length} 个敏感名状文件未被 .gitignore 覆盖: ${bare.join(", ")}` : "✓ 无敏感名状文件裸奔");
    }
    // issue#247:票面自助申请流的档位是**算出来的**(读 config/token-policy.json,缺省 admin=self / 其余=approval,
    // 名单只剩 1 个主体时恒 self)。过去要翻 tokens.ts + routes.ts + templates/kits/*/ 三处才能确认缺省是对的 ⇒ 一行给答案。
    {
      const roster = readPrincipals(stateDir);
      const modes = [...new Set(Object.values(roster).map((d) => `${d.user}:${requestMode(stateDir, d.user, d.scope ?? "chat")}`))];
      row("token 申请", modes.length ? modes.join(" ") : `default:self(名单里没有第二个主体 ⇒ 无人可批,申请流与 cospi token issue 等价)`);
    }
    // issue#248:访问面档位表 = 一张表 + 一个函数(access.ts 的 ACCESS_FACES / WORKER_FACES)。表外一律 chat 档。
    row("access", `worker 白名单 ${WORKER_FACES.join(" ")};档位表 ${ACCESS_FACES.map(([p, r]) => `${p}=${r}`).join(" ")};表外=chat`);
    row("approval", existsSync(join(stateDir, "approval-templates.json")) ? "approval-templates.json ✓" : "未配置(create_approval 会拒单)");
    // issue#107 空槽位降级显式警告:缺判断层(filter_alias)=级联缩短+成本警告,不静默。
    {
      let filledOne = false;
      try {
        const cfg: unknown = JSON.parse(readFileSync(join(stateDir, "triage.json"), "utf8"));
        filledOne = !!(cfg && typeof cfg === "object" && "filter_alias" in cfg && typeof cfg.filter_alias === "string" && cfg.filter_alias);
      } catch { /* 无 triage.json=仅规则层(判断层空缺) */ }
      const warnings = decisionSlotWarnings({ system_one: filledOne });
      row("decision", warnings.length ? "⚠ 槽位空缺(见下)" : "✓ 槽位齐(system_one 判断层在位)");
      for (const w of warnings) console.log(`      ⚠ ${w}`);
    }
    const extEntries = declaredPlugins();
    const exts = extEntries.filter((e) => e.enabled).map((e) => e.name ?? "?");
    row("plugins", exts.length ? exts.join(", ") : "none enabled");
    // issue#249:Runner 后端面 = 声明 exec 权限的启用插件;默认模板一个都不声明 ⇒ 这条面本来就是空的。
    // 空面不等于「没有执行体」(派遣走 Supervisor 派遣 + 按派遣现铸的 worker 票面),在自检里就说清,别等踩雷时炸栈回溯。
    const runnerBackends = extEntries.filter((e) => e.enabled && (e.permissions ?? DEFAULT_PLUGIN_PERMISSIONS).includes("exec")).map((e) => e.name ?? e.module);
    row("  runner 后端", runnerBackends.length ? runnerBackends.join(", ") : "无 exec 权限插件 ⇒ Runner 后端面为空(runner health|list 与 fn 面不可用);执行体走 Supervisor 派遣,不受影响");
    // issue#288:分发源三面(插件市场 / 技能 / 模板)的当前生效源。内网部署的验收口径是「一字节官方源都不访问」,
    // 但缺省值散在三处 ⇒ 没有一处可查口就答不出「这台机器现在在从哪拉资产」。覆写键设了却仍解析到官方域名
    // = 覆写没生效(键名写错 / 该面另有硬编码缺省),必须点名 —— 缺省回落是静默的,不点名就没人知道在打官方源。
    {
      const feeds = activeFeeds(marketUrl(stateDir), DEFAULT_SKILLS_URL, templateFeedUrl(stateDir));
      row("分发源", feeds.map((f) => `${f.face}=${f.overridden ? "覆写" : "缺省"}:${f.url}`).join(" "));
      for (const f of feeds) if (f.overridden && isOfficialFeed(f.url)) console.log(`      ⚠ ${f.face}面已设 ${f.envKey},但生效源仍指官方域名 ⇒ 覆写没生效(会静默回落官方源)`);
    }
    // issue#121 过期插件行(对齐 skills 的 update 体验):对照市场元数据;市场不可达=跳过+告警不崩(magpie 语义)。
    try {
      const { rows: stale } = await outdatedPlugins({ stateDir, limits: { timeoutMs: 5000 } });
      row("过期插件", stale.length ? `${stale.length} 个(${stale.map((r) => r.name).join(",")};cospi plugin outdated / upgrade)` : "✓ 无");
    } catch {
      row("过期插件", "检查跳过(升级面异常,告警不崩)");
    }
    // issue#75 宿主需求声明检查:与装载同一判定(hostGateReason),此处只诊断不装载——不满足=装载会显式跳过+告警。
    const provides = detectHostCapabilities();
    row("  provides_host", `${provides.join(",") || "无"}(检测得出;core ${detectCoreVersion()})`);
    for (const e of extEntries.filter((x) => x.enabled)) {
      const reason = hostGateReason(e, provides, detectCoreVersion()) ?? manifestGateReason(e);
      if (reason) row(`  ${e.name ?? e.module}`, `✗ 装载将跳过(${reason})`);
    }
    // issue#101 全插件 env 缺口一节:required 缺失(含过期,读取视同缺失)=装载将跳过+告警——可行动报错写明缺哪个。
    {
      const gaps: string[] = [];
      for (const e of extEntries.filter((x) => x.enabled)) {
        for (const i of envDeclIssues(e.env)) gaps.push(`${e.name ?? e.module}: ${i}`);
        for (const d of e.env ?? []) {
          const keys = envDeclsOf(e.name ?? e.module, [d]);
          if (keys.length === 0) { gaps.push(`${e.name ?? e.module}: env 声明 "${d.name}" 的键名不在可读面(写在他插件命名空间里 ⇒ 谁也读不到)`); continue; }
          for (const { key } of keys) if (d.required === true && !engine.envValue(key)) gaps.push(`${key}(${d.desc})——cospi env set ${key} <值>`);
        }
      }
      row("env 缺口", gaps.length ? `${gaps.length} 项(装载将跳过+告警,跳过≠失败)` : "✓ 无(全插件 env 需求已满足)");
      for (const g of gaps) console.log(`      ⚠ ${g}`);
    }
    // issue#149:技能侧 env 声明体检(与插件 env 缺口同口径):形制错点名;缺 required key 给 cospi env set 指引。
    {
      const skillGaps: string[] = [];
      const skillTexts: string[] = [];
      for (const s of loadResources(stateDir).skills) {
        const text = readFileSync(s.path, "utf8");
        skillTexts.push(text);
        for (const p of skillEnvProblems(text)) skillGaps.push(`${s.id}: env 声明——${p}`);
      }
      skillGaps.push(...skillEnvGaps(skillTexts, (key) => engine.envValue(key)));
      row("技能 env 需求", skillGaps.length ? `${skillGaps.length} 项(缺了技能跑不通;详见下)` : "✓ 无(技能没声明 env 需求,或都已满足)");
      for (const g of skillGaps) console.log(`      ⚠ ${g}`);
    }
    // issue#48/#49:pi 执行期扩展诊断——手工清单 + 插件声明合并展示(坏条目只告警,不炸体检)。
    {
      const piAll = listPiExtensions(stateDir);
      const { decls: piDecls, warnings: piWarn } = collectPiExtensions(stateDir);
      if (piAll.length === 0 && piDecls.length === 0) {
        row("pi-extensions", "未配置(默认零装载)");
      } else {
        const enabled = piAll.filter((e) => e.enabled !== false).length;
        const missing = piAll.filter((e) => !e.present);
        row("pi-extensions", `${piAll.length} 条清单(启用 ${enabled})${missing.length ? ` ⚠ ${missing.length} 条源文件缺失(present=false): ${missing.map((m) => m.name).join(", ")}` : " ✓"}`);
        for (const d of piDecls) {
          const flags = [
            d.aliases?.length ? `alias=${d.aliases.join(",")}` : "alias=*",
            d.readOnlySafe ? "readOnlySafe" : "plan段不装",
            d.required ? "required" : "",
            d.enabled ? "" : "已停用",
            d.present ? "present" : "present=false",
          ].filter(Boolean).join(" · ");
          console.log(`      ${d.qualifiedName.padEnd(24)} [${d.source}] ${flags}`);
        }
        for (const w of piWarn) console.log(`      ⚠ ${w}`);
      }
    }
    try {
      const c = engine.db
        .select({
          t: sql<number>`(SELECT COUNT(*) FROM ${schema.ticket})`,
          active: sql<number>`(SELECT COUNT(*) FROM ${schema.ticket} WHERE ${schema.ticket.stage} NOT IN ('ready','failed','ended'))`,
          l: sql<number>`(SELECT COUNT(*) FROM ${schema.usageLedger})`,
          w: sql<number>`(SELECT COUNT(*) FROM ${schema.wikiMeta})`,
        })
        .from(sql`(SELECT 1)`)
        .get() as { t: number; active: number; l: number; w: number };
      row("tickets", `${c.t} total (${c.active} active)`);
      row("ledger/wiki", `${c.l} rows / ${c.w} pages`);
    } catch {
      // 诊断面必须全量容错:老库/手工库缺表只报状态,不炸体检(迁移归 daemon 首启自动补)。
      row("tickets", "schema 未迁移完整(daemon 首启自动补;doctor 只读不动库)");
    }
    row("skills", existsSync(join(stateDir, "skills")) ? "skills/ ✓" : "none");
    // issue#73:依赖四层一致(声明 / lockfile / node_modules)+ 第三方树 invalid|extraneous;不一致=fail-closed。
    {
      const deps = checkDeps(stateDir);
      row("deps", `${deps.pm} · lockfile ${deps.lockfile ?? "缺 ✗"} · @cospi/* ${deps.rows.filter((r) => r.name.startsWith("@cospi/")).map((r) => `${r.name.replace("@cospi/", "")}=${r.installed ?? "-"}`).join(" ") || "none"}`);
      for (const i of deps.issues) console.log(`      ${i.level === "error" ? "✗" : "⚠"} ${i.text}`);
      if (deps.issues.some((i) => i.level === "error")) process.exitCode = 1; // fail-closed:锁步/lockfile/invalid|extraneous 树问题都报错(issue#73)
    }
    // issue#151:stdio 门面退场——老工程 config/mcp.json 的 stdio/自指向残影给可行动提示(升级场景)。
    // issue#60:MCP 首选 magpie(Library→MCP);外部客户端接入走 daemon HTTP POST /v1/mcp(片段 docs/mcp.example.json)。
    {
      const mcpPath = join(stateDir, "config", "mcp.json");
      if (existsSync(mcpPath)) {
        const txt = readFileSync(mcpPath, "utf8");
        let legacy: string[] = [];
        try {
          const cfg = JSON.parse(txt) as { mcpServers?: Record<string, unknown> };
          legacy = Object.entries(cfg.mcpServers ?? {})
            .filter(([k, v]) => k === "cospi" || (v !== null && typeof v === "object" && ("command" in v || "args" in v)))
            .map(([k]) => k);
        } catch {
          legacy = ["(坏 JSON)"];
        }
        if (legacy.length || /COSPI_MCP_USER/.test(txt)) {
          row("mcp", `config/mcp.json ⚠ 含已退场的 stdio 门面残影${legacy.length ? "(" + legacy.join(",") + ")" : ""}——删掉这些条目;MCP 唯一面=daemon HTTP /v1/mcp,客户端片段抄 docs/mcp.example.json`);
        } else {
          row("mcp", "config/mcp.json ✓(平台 MCP 资源清单;外部客户端接入走 HTTP /v1/mcp,片段 docs/mcp.example.json)");
        }
      } else {
        row("mcp", "未配置(MCP 接入首选 magpie Library→MCP;片段 docs/mcp.example.json)");
      }
    }
    row("otlp", existsSync(join(stateDir, "otlp.json")) ? "otlp.json ✓(出库启用)" : "未配置(OTLP 出库关闭)");
    console.log("\n就绪判据:doctor 无缺项 + `cospi ls` 列得出工单。迁移/升级详见 docs/upgrade.md");
  } finally {
    engine.db.$client.close();
  }
}

/** 数据迁移:state 目录=唯一数据单元;daemon 停止时打包,防撕裂快照。 */
function cmdBackup(file?: string): void {
  const alive = daemonAlive();
  if (alive) {
    console.error(`daemon 运行中(pid ${alive}):先 \`cospi stop\` 再备份`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(stateDir)) {
    console.error(`state 目录不存在: ${stateDir}(先启动一次生成,或确认 COSPI_HOME)`);
    process.exitCode = 1;
    return;
  }
  const out = file ?? `cospi-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`;
  // issue#22:manifest 枚举 home+runtime(逐文件哈希),SQLite 快照 + 凭据擦除;独占锁下取快照。
  const manifest = withWriteLock(join(stateDir, "write.lock"), () => createBackup(stateDir, out));
  console.log(`backup → ${out}(${manifest.files.length} 个文件,home+runtime 整包;凭据面已擦除 ${manifest.scrubbed.length} 类,restore 时报告重新供给清单)`);
}

function cmdRestore(file: string, force: boolean): void {
  const alive = daemonAlive();
  if (alive) {
    console.error(`daemon 运行中(pid ${alive}):先 \`cospi stop\` 再还原`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(file)) {
    console.error(`备份不存在: ${file}`);
    process.exitCode = 1;
    return;
  }
  try {
    // issue#22:先验哈希再落位(不匹配拒落位);落位后验分支头与 env: 引用,报告需重新供给的凭据。
    const r = withWriteLock(join(stateDir, "write.lock"), () => restoreBackup(stateDir, file, force));
    if (r.legacy) {
      console.log(`restore → ${stateDir}(旧格式整包);跑 \`cospi doctor\` 自检`);
      return;
    }
    console.log(`restore → ${stateDir}(${r.files} 个文件哈希校验通过;分支头 ${r.branchesOk} 个一致${r.branchesBad.length ? ` / ${r.branchesBad.length} 失配` : ""})`);
    for (const b of r.branchesBad) console.error(`  分支失配: ${b}`);
    if (r.reprovision.length) {
      console.log("凭据已擦除(backup 不含明文生产凭据),需重新供给:");
      for (const s of r.reprovision) console.log(`  · ${s}`);
    }
    console.log("跑 `cospi doctor` 自检");
    if (r.branchesBad.length) process.exitCode = 1;
  } catch (e) {
    console.error(String((e as Error)?.message ?? e));
    process.exitCode = 1;
  }
}

/**
 * 插件/市场源写操作的统一出口(issue#40):daemon 在跑 → 写走 /v1/admin/plugin 命令面(daemon 侧单写者);
 * 没有 daemon → 先取 write.lock 再离线直写,写完才归还(「网络失败」≠「没有其他写者」,锁拿不到就拒写)。
 * plugins.json / sources.json / 插件文件同时被 daemon 装载面读取,所以运行期绝不许绕过命令面直改。
 * @param op 给 daemon 命令面的 body(CLI 与 daemon 同一实现,只是执行位置不同)
 * @param offline 离线分支:独占锁下直写并给出要打印的行
 */
async function pluginWrite(op: Record<string, unknown>, offline: () => Promise<{ lines: string[]; failed?: boolean }>): Promise<void> {
  const alive = daemonAlive();
  if (alive === null) {
    const r = await offlineWrite(offline);
    for (const l of r.lines) console.log(l);
    if (r.failed) process.exitCode = 1;
    return;
  }
  const via = await daemonWrite("/v1/admin/plugin", op);
  if (via === undefined) {
    console.error(`daemon 不可达(pid ${alive}):拒绝绕过命令面直改。先 \`cospi service restart\` 恢复,或 \`cospi stop\` 后再试`);
    process.exitCode = 1;
    return;
  }
  if (!via.ok) {
    console.error(`daemon 拒绝: ${String(via.body.error ?? "未知拒绝")}`);
    process.exitCode = 1;
  } else {
    console.log(`via daemon: ${JSON.stringify(via.body)}`);
  }
}

/** 插件管理:插件住 <stateDir>/plugins/ 随 state 迁移;安装源=本地文件/目录 或在册市场(多源并存:官方内置 + 自建,`cospi plugin source` 管理,--from 可给源名或 URL)。 */
async function cmdPlugin(args: string[], flags: Record<string, string>): Promise<void> {
  const sub = args[0] ?? "";
  const from = flags.from;
  try {
    if (sub === "list") {
      const rows = listPlugins(stateDir);
      if (!rows.length) {
        console.log("(无插件;安装: cospi plugin install <本地.ts|目录|市场名>;商店: cospi plugin market)");
        return;
      }
      for (const p of rows) {
        const src = p.source ? `${p.source.kind}${p.source.version ? `@${p.source.version}` : ""} · ${p.source.ref}` : "builtin";
        // issue#49:声明了配套 pi 扩展的插件在清单面可见(禁用后其扩展不再进物化集合)。
        const exts = p.pi_extensions?.length ? ` · pi-ext: ${p.pi_extensions.map((x) => x.name).join(",")}` : "";
        console.log(`  ${p.enabled ? "[on ]" : "[off]"} ${(p.name ?? p.module).padEnd(16)} ${((p.permissions ?? []).join(",") || "-").padEnd(20)} ${src}${exts}${p.installed ? "" : " (文件缺失)"}`);
      }
      return;
    }
    if (sub === "market") {
      if (flags.reset !== undefined || args[1] === "default") {
        await pluginWrite({ op: "market", url: null }, async () => ({ lines: [`market → ${setMarketUrl(stateDir, null)}(已回到内置官方市场)`] }));
        return;
      }
      if (args[1]) {
        const url = args[1];
        await pluginWrite({ op: "market", url }, async () => ({ lines: [`market → ${setMarketUrl(stateDir, url)}(state/market.json)`] }));
        return;
      }
      if (flags.all !== undefined) {
        const all = await listMarketplaceAll({ stateDir, limits: { timeoutMs: 5000 } });
        for (const s of all.sources) console.log(`  ${s.ok ? "[ok ]" : "[err]"} ${s.name.padEnd(12)} ${s.url}${s.ok ? "" : ` — ${s.error ?? ""}`}`);
        console.log(`共 ${all.plugins.length} 件(同名默认源优先):`);
        const installed = new Set(listPlugins(stateDir).map((p) => p.name));
        // issue#97:按分类分组 + --category/--search 过滤(缺 category=未分类兜底)。
        printMarketGroups(marketRows(all.plugins as (MarketPluginRow & { source: string })[], flags), (p) => `${installed.has(p.name) ? "[已装]" : "[   ]"} ${(p.name ?? "").padEnd(16)} ${(p.version ?? "-").padEnd(8)} @${p.source} ${p.description ?? ""}`);
        return;
      }
      const m = await listMarketplace({ stateDir, from });
      console.log(`market: ${m.url}${m.isDefault ? " (内置官方市场)" : " (state/market.json 切换)"}`);
      const installed = new Set(listPlugins(stateDir).map((p) => p.name));
      // issue#97:按分类分组 + --category/--search 过滤(缺 category=未分类兜底)。
      printMarketGroups(marketRows(m.plugins as MarketPluginRow[], flags), (p) => `${installed.has(p.name) ? "[已装]" : "[   ]"} ${(p.name ?? "").padEnd(16)} ${(p.version ?? "-").padEnd(8)} ${p.description ?? ""}`);
      return;
    }
    if (sub === "source") {
      const op = args[1] ?? "";
      if (op === "add") {
        const name = args[2];
        const url = args[3];
        if (!name || !url) throw new Error("用法: cospi plugin source add <名> <marketplace.json URL>");
        await pluginWrite({ op: "source-add", name, url }, async () => ({ lines: [`source + ${addSource(stateDir, name, url).name} → ${url}`] }));
        return;
      }
      if (op === "remove") {
        const name = args[2] ?? "";
        await pluginWrite({ op: "source-remove", name }, async () => {
          const gone = removeSource(stateDir, name);
          return { lines: [gone ? `source - ${name}` : `没有源: ${name}`], failed: !gone };
        });
        return;
      }
      if (op === "use" || op === "default") {
        const name = args[2] ?? "";
        await pluginWrite({ op: "source-use", name }, async () => {
          setDefaultSource(stateDir, name);
          return { lines: [`默认源 → ${name}`] };
        });
        return;
      }
      if (op === "probe") {
        const results = await probeFeedSources(stateDir, "plugin", { from, limits: { timeoutMs: 5000 } });
        for (const r of results) {
          console.log(`  ${r.ok ? "[ok ]" : "[err]"} ${r.isDefault ? "[默认]" : "[    ]"} ${r.name.padEnd(12)} ${r.url}  ${r.ok ? `(${r.count ?? 0} 个插件, ${r.latencyMs}ms)` : `— ${r.error ?? ""}`}`);
        }
        if (results.some((r) => !r.ok)) process.exitCode = 1;
        return;
      }
      const cfg = listSources(stateDir);
      for (const s of cfg.sources) {
        console.log(`  ${s.name === cfg.default ? "[默认]" : "[    ]"} ${s.name.padEnd(12)} ${s.url}${s.official ? " (内置)" : ""}`);
      }
      return;
    }
    if (sub === "install") {
      const spec = args[1];
      if (!spec) throw new Error("用法: cospi plugin install <本地.ts|本地目录|市场插件名> [--from <marketplace.json URL>](市场名缺省走当前商店)");
      await pluginWrite({ op: "install", name: spec, from }, async () => {
        const lines: string[] = [];
        for (const r of await installPlugin({ stateDir, spec, from })) {
          for (const w of r.warnings) lines.push(`  · ${w}`);
          lines.push(`installed ${r.entry.name} → ${r.path}`);
          lines.push(`  permissions: ${(r.entry.permissions ?? []).join(",") || "(无——按需在 plugins.json 补)"};重启 daemon 生效`);
        }
        return { lines };
      });
      return;
    }
    if (sub === "upgrade") {
      const name = args[1];
      if (!name) throw new Error("用法: cospi plugin upgrade <名> [--from <市场|URL>] [--force --yes](降级=人批) [--no-reload]");
      await pluginWrite({ op: "upgrade", name, from }, async () => {
        const lines: string[] = [];
        // issue#121 三保:配置保留(managed.json 纪律)/快照回滚(坏包自动回滚旧版)/热重载单例(daemon reload 不双投递)。
        const result = await upgradePlugin({
          stateDir, name, from,
          allowDowngrade: flags.force === "true" && flags.yes === "true", // 高→降级拒:--force + 人批(--yes)才许
          reload: flags["no-reload"] === "true" ? undefined : async () => {
            const via = await daemonWrite("/v1/plugin/reload", { name });
            return !!(via && via.ok && via.body.ok);
          },
          onUpgraded: (info) => {
            // issue#121 版本留痕:plugin.upgraded from→to 域事件(未建库不炸升级)。
            try {
              const engine = openEngine(stateDir);
              try {
                engine.emit("plugin.upgraded", `plugin:${info.name}`, { from: info.from, to: info.to });
              } finally {
                engine.db.$client.close();
              }
            } catch { /* 未建库:不留痕不炸 */ }
          },
        });
        for (const w of result.warnings) lines.push(`  · ${w}`);
        lines.push(`${result.action} ${result.name}: ${result.from ?? "无版本号"} → ${result.to ?? "无版本号"}`);
        return { lines };
      });
      return;
    }
    if (sub === "outdated") {
      const { rows, warnings } = await outdatedPlugins({ stateDir, from, limits: { timeoutMs: 8000 } });
      for (const w of warnings) console.log(`  · ${w}`);
      if (!rows.length) { console.log("全部最新(或无可比条目)"); return; }
      for (const r of rows) console.log(`  ${r.name.padEnd(16)} ${r.current ?? "-"} → ${r.latest ?? "-"}  [${r.action}]  ${r.summary ?? ""}`);
      console.log(`${rows.length} 个可升级:cospi plugin upgrade <名>`);
      return;
    }
    if (sub === "reload") {
    const name = args[1] ?? "";
    if (!name) { console.error("用法: cospi plugin reload <名>"); process.exitCode = 1; return; }
    const via = await daemonWrite("/v1/plugin/reload", { name });
    if (via && via.ok) console.log(`reload → ${name}(${via.body.ok ? "已重载" : "失败,旧实例已恢复"})`);
    else { console.error("reload 失败(需 daemon 运行)"); process.exitCode = 1; }
    return;
  }
  if (sub === "remove") {
      const name = args[1] ?? "";
      await pluginWrite({ op: "remove", name }, async () => {
        const r = removePlugin(stateDir, name);
        return { lines: [r.removed ? `removed ${name}${r.fileRemoved ? "(文件已删)" : ""};重启 daemon 生效` : `没有插件: ${name}`], failed: !r.removed };
      });
      return;
    }
    if (sub === "enable" || sub === "disable") {
      const name = args[1] ?? "";
      await pluginWrite({ op: sub, name }, async () => {
        const done = setEnabled(stateDir, name, sub === "enable");
        return { lines: [done ? `${sub}d ${name};重启 daemon 生效` : `没有插件: ${name}`], failed: !done };
      });
      return;
    }
    if (sub === "inspect") {
      const spec = args[1];
      if (!spec) throw new Error("用法: cospi plugin inspect <本地.ts|市场插件名> [--from <marketplace.json URL>]");
      const m = await inspectPlugin({ spec, from, stateDir });
      console.log(`  name        ${m.name}`);
      if (m.version) console.log(`  version     ${m.version}`);
      if (m.description) console.log(`  description ${m.description}`);
      console.log(`  permissions ${m.permissions.join(",") || "-"}(授予清单;装载时硬闸执法)`);
      console.log(`  source      ${m.source}`);
      // issue#75 宿主需求声明与能力面:声明(requires_host/min_core_version)+ 检测结果一起展示(对齐 Chrome 装载时的权限展示)。
      console.log(`  provides_host ${detectHostCapabilities().join(",") || "无"}(检测得出);core ${detectCoreVersion()}`);
      let declared: PluginEntry | undefined;
      try {
        declared = (JSON.parse(readFileSync(join(stateDir, "plugins.json"), "utf8")) as PluginEntry[]).find((e) => (e.name ?? e.module) === m.name || e.module === spec);
      } catch {
        /* 无清单 */
      }
      // 声明优先取本地登记(已安装);未安装时取市场/文件元数据(inspectPlugin 同一口径)。
      const decl = { module: spec, name: m.name, requires_host: declared?.requires_host ?? m.requires_host, min_core_version: declared?.min_core_version ?? m.min_core_version, manifest_version: declared?.manifest_version ?? m.manifest_version, env: declared?.env ?? m.env };
      const gate = hostGateReason(decl, detectHostCapabilities(), detectCoreVersion()) ?? manifestGateReason(decl);
      console.log(`  requires_host ${decl.requires_host?.join(",") ?? "-"}   min_core_version ${decl.min_core_version ?? "-"}   manifest_version ${decl.manifest_version ?? 0}   transport ${m.transport ?? "-"}`);
      console.log(`  host gate     ${gate ? `✗ 装载将跳过:${gate}` : "✓ 放行"}`);
      // issue#101 env 需求清单:声明(名字/作用域/必填/secret/描述)+ 缺项与 set 指引(值零明文)。
      const envDecls = decl.env ?? [];
      if (envDecls.length) {
        const tags = (d: { scope?: string; required?: boolean; secret?: boolean }): string =>
          [d.scope ?? "private", d.required ? "必填" : "", d.secret ? "secret" : ""].filter(Boolean).join(" ");
        console.log(`  env         ${envDecls.length} 个声明(必填 ${envDecls.filter((d) => d.required === true).length});无声明插件=无要求:`);
        const withDb = existsSync(join(stateDir, "cospi.db"));
        const engine = withDb ? openEngine(stateDir, { readOnly: true }) : undefined;
        try {
          for (const d of envDecls) {
            const keys = envDeclsOf(m.name, [d]);
            const key = keys[0]?.key ?? `${d.name}(读不到)`;
            const state = !engine ? "(未建库,供给状态未知)" : keys.length === 0 ? "✗ 读不到(写在他插件命名空间里)" : engine.envValue(key) ? "已设置" : d.required === true ? `✗ 未设置(required,装载将跳过)——cospi env set ${key} <值>` : `✗ 未设置——cospi env set ${key} <值>`;
            console.log(`    · ${key.padEnd(28)} ${tags(d).padEnd(18)} ${d.desc || "(缺 desc)"}  ${state}`);
          }
        } finally {
          engine?.db.$client.close();
        }
        for (const i of envDeclIssues(envDecls)) console.log(`    ⚠ ${i}`);
      } else {
        console.log("  env         (无声明=无要求)");
      }
      // issue#49:安装前展示该插件会注入哪些 pi 扩展(落位 stateDir/pi-extensions/<插件段>/,随启用/卸载联动)。
      if (m.pi_extensions.length) {
        console.log(`  pi-ext      ${m.pi_extensions.length} 个(安装时落位 pi-extensions/,需 permissions 含 pi_extension):`);
        for (const x of m.pi_extensions) console.log(`    · ${x.name}${x.file ? ` ← ${x.file}` : ""}${x.sha256 ? " (sha256 校验)" : " (无 sha256,未做完整性校验)"}`);
      } else {
        console.log("  pi-ext      (无)");
      }
      return;
    }
    console.log("usage: cospi plugin <list|market [url|--reset] [--category <词>] [--search <词>]|install <spec> [--from url]|upgrade <name> [--force --yes]|outdated|remove <name>|enable <name>|disable <name>|inspect <spec> [--from url]>");
    process.exitCode = sub ? 1 : 0;
  } catch (e) {
    console.error("plugin:", String((e as Error)?.message ?? e));
    process.exitCode = 1;
  }
}

/** issue#21(b) 审计入口随包交付(cospi audit = pre-commit 主体):纯读 manifest + git 暂存清单交叉核对,不建库不写 catalog。 */
function cmdAudit(): void {
  const r = auditGrants(stateDir);
  for (const p of r.problems) console.log(p);
  if (r.problems.length > 0) {
    console.error(`grant-audit: ${r.problems.length} problem(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(`grant-audit: clean (${r.resources} resources, ${r.grants} grants)`);
}

/** issue#72:升级确认闸(TTY 才问;--yes/--dry-run/非交互由 UpgradeOpts 直跑)。 */
async function askUpgradeConfirm(): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((r) => rl.question("继续升级? [y/N] ", r));
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/** issue#72 升级重放面(内部契约:cospi upgrade 以**新装 CLI** 调用):受管文件落盘 + 版本迁移,单行 JSON。 */
async function cmdManagedReplay(): Promise<void> {
  const cliRoot = join(import.meta.dirname, "..");
  const managed = applyManagedFiles(stateDir);
  const migrations = await runMigrations(cliRoot, stateDir, cliVersion());
  console.log(JSON.stringify({ ...managed, migrations, cliVersion: cliVersion() }));
}

/** issue#72:cospi upgrade [target] 六步流水线;`upgrade status` 只读体检;--json 机器可读(版本前后/回滚/耗时/告警)。 */
async function cmdUpgrade(args: string[], flags: Record<string, string>): Promise<void> {
  const asJson = flags.json !== undefined;
  if (args[0] === "status") {
    const st = upgradeStatus(stateDir);
    if (asJson) {
      console.log(JSON.stringify(st));
    } else {
      console.log(`cospi upgrade status — root: ${st.home}(${st.pm}${st.deps.lockfile ? `, ${st.deps.lockfile}` : ", 无 lockfile ✗"})`);
      for (const p of st.packages) console.log(`  ${p.name.padEnd(28)} 声明 ${p.spec.padEnd(12)} 实装 ${(p.installed ?? "-").padEnd(10)} 最新 ${p.latest ?? "unknown"}`);
      console.log(`  锁步: ${st.lockstep ? "一致 ✓" : "不齐 ✗(cospi upgrade 对齐)"}`);
      if (st.managed.update.length) console.log(`  受管文件待更新: ${st.managed.update.join(", ")}`);
      if (st.managed.kept.length) console.log(`  受管文件(用户改写,升级保留): ${st.managed.kept.join(", ")}`);
      if (st.migrations.applied.length) console.log(`  已应用迁移: ${st.migrations.applied.join(", ")}`);
      for (const w of st.warnings) console.log(`  ⚠ ${w}`);
    }
    if (!st.lockstep || st.deps.issues.some((i) => i.level === "error")) process.exitCode = 1;
    return;
  }
  const tui = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const report = await runUpgrade({
    home: stateDir,
    ...(args[0] ? { target: args[0] } : {}),
    dryRun: flags["dry-run"] !== undefined,
    yes: flags.yes !== undefined,
    restart: flags["no-restart"] === undefined,
    backup: flags["no-backup"] === undefined,
    skipPlugins: flags["skip-plugins"] !== undefined,
    ...(flags.yes === undefined && flags["dry-run"] === undefined && tui ? { confirm: askUpgradeConfirm } : {}),
  });
  if (asJson) {
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  printUpgradeReport(report);
  if (!report.ok) process.exitCode = 1;
}

/** 人读报告:计划 → 各步结果 → 回滚摘要。 */
function printUpgradeReport(r: UpgradeReport): void {
  console.log(`cospi upgrade — ${r.home}(${r.pm})`);
  if (r.packages.length === 0) {
    console.error(`upgrade 失败:${r.error ?? "预检未过"}`);
    return;
  }
  for (const p of r.packages) console.log(`  ${p.name.padEnd(28)} ${p.from} → ${p.to}`);
  if (r.managed.update.length) console.log(`  受管文件换新: ${r.managed.update.join(", ")}`);
  if (r.managed.kept.length) console.log(`  受管文件保留(用户改写): ${r.managed.kept.join(", ")}`);
  if (r.dryRun) {
    console.log("  --dry-run:仅计划,未写入、未启停 daemon");
    return;
  }
  if (r.backup) console.log(`  升级前快照: ${r.backup}`);
  for (const p of r.probes) console.log(`  ${p.ok ? "✓" : "✗"} ${p.name}: ${p.detail}`);
  if (r.migrations.applied.length) console.log(`  迁移: ${r.migrations.applied.join(", ")}${r.migrations.irreversible ? "(含不可逆)" : ""}`);
  for (const w of r.warnings) console.log(`  ⚠ ${w}`);
  if (r.ok) {
    console.log(`升级完成 → ${r.to}(${(r.durationMs / 1000).toFixed(1)}s;daemon ${r.daemon.restarted ? "已重启并验活" : "未运行"})`);
    return;
  }
  if (r.rolledBack) {
    console.error(`upgrade 失败:${r.error}`);
    console.error(`已自动回滚到 ${r.from}(${r.rollbackProbes.map((p) => `${p.name}:${p.ok ? "ok" : "✗"}`).join(" ")})——命令仍以非零退出码返回`);
    return;
  }
  console.error(`upgrade 失败:${r.error}`);
  console.error(`回滚未完成${r.backup ? `:cospi restore ${r.backup} --force` : "(无快照:重装旧版 + cospi restore 最近备份)"}`);
}

/** issue#112 owner 设备信任(零 token 体验):cospi panel [pair] —— 打印/直接开带一次性短命票的魔法链接;
 *  pair=6 位配对码(手机/无键盘)。票一次性+短命+不落日志明文;兑换成功=长效设备票(cookie 本体=票面,可吊销)。 */
async function cmdPanel(args: string[], flags: Record<string, string>): Promise<void> {
  let base = daemonBase();
  try {
    const gw: unknown = JSON.parse(readFileSync(gwPath, "utf8"));
    const pub = gw && typeof gw === "object" && "public_url" in gw ? gw.public_url : undefined;
    if (typeof pub === "string" && pub) base = pub.replace(/\/$/, "");
  } catch { /* 无 public_url=监听面地址 */ }
  const engine = openEngine(stateDir);
  try {
    const user = flags.user ?? "local";
    const scope = flags.scope ?? "admin";
    if (args[0] === "pair") {
      const t = engine.loginTicketIssue("pair", user, scope);
      const secs = Math.max(1, Math.round((Date.parse(t.expiresTs) - Date.now()) / 1000));
      console.log(`配对码:${t.code}(${secs} 秒内有效,一次性;在面板登录卡输入即完成配对)`);
      console.log(`面板:${base}/panel`);
      return;
    }
    const t = engine.loginTicketIssue("magic", user, scope);
    const url = `${base}/panel#ticket=${t.code}`;
    console.log(`魔法链接(一次性,2 分钟内有效,票即焚):${url}`);
    if (flags.open !== "false") {
      try {
        execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore" });
      } catch {
        console.log("(无桌面环境:手动打开上面的链接即可)");
      }
    }
  } finally {
    engine.db.$client.close();
  }
}

/** issue#110 agent 发现(magpie 模式):`cospi processor scan`——CLI 触发扫描=唯一执行点(core/daemon 永不扫描,requires_host);
 *  插件声明的扫描规则逐条执行,发现的处理器登记进 resource_catalog(type=processor,授权走 resource_grant)。 */
async function cmdProcessorScan(): Promise<void> {
  // 单写者:registerAll 写 resource_catalog,与 daemon 并发 = 丢写 ⇒ daemon 持锁时拒写退出(fail-closed)。
  const release = acquireWriteLock();
  if (!release) {
    console.error("daemon 正在运行且持有 write.lock:processor scan 拒并发写 resource_catalog(停机后再跑)");
    process.exitCode = 1;
    return;
  }
  const engine = openEngine(stateDir);
  const host = PluginHost.fromConfig({ stateDir, engine, bus: engine.bus, scheduler: new Scheduler() });
  try {
    if (host) await host.start();
    const registry = new ProcessorRegistry(engine.db);
    const results = host ? await host.processorScanner.run() : [];
    let total = 0;
    for (const r of results) {
      const n = registry.registerAll(r.found, { plugin: r.rule });
      total += n;
      console.log(`scan ${r.rule}: 发现 ${r.found.length} 个,登记 ${n}`);
    }
    console.log(`processor scan: ${results.length} 条规则,共登记 ${total} 个处理器(catalog type=processor;core 零扫描)`);
  } finally {
    release();
    await host?.stop();
    engine.db.$client.close();
  }
}

// 裸 cospi = 交互默认命令(TTY 进 TUI;非 TTY 保持用法输出,管道语义不变)。
switch (cmd ?? (process.stdin.isTTY ? "tui" : "")) {
  case "processor":
    if (positional[0] === "scan") await cmdProcessorScan();
    else console.error("usage: cospi processor scan(扫描插件声明的 agent 发现规则并登记处理器)");
    break;
  case "token":
    await cmdToken(positional, flags);
    break;
  case "panel":
    await cmdPanel(positional, flags);
    break;
  case "create":
  case "init": // 旧名兼容:唯一创建入口是 create(收窄),init 只是别名。
    await cmdCreate(flags, positional);
    break;
  case "start":
    await cmdStart(flags);
    break;
  case "stop":
    cmdStop();
    break;
  case "submit":
    await cmdSubmit(positional.join(" "), flags);
    break;
  case "chat":
    await cmdChat(positional.join(" "), flags);
    break;
  case "trigger":
    await cmdTrigger(positional, flags);
    break;
  case "triage":
    cmdTriage(positional, flags);
    break;
  case "ls":
    cmdLs(flags.stage);
    break;
  case "show":
    cmdShow(positional[0] ?? "");
    break;
  case "usage":
    cmdUsage();
    break;
  case "env":
    await cmdEnv(positional, flags);
    break;
  case "assets":
    cmdAssets(positional, flags);
    break;
  case "wiki":
    await cmdWiki(positional.join(" "), flags);
    break;
  case "format":
    cmdFormat(positional, flags);
    break;
  case "repo":
    cmdRepo(positional, flags);
    break;
  case "integrate":
    cmdIntegrate(positional, flags);
    break;
  case "acp":
    await cmdAcp(flags, stateDir, gwFilePort() ?? readGwPort());
    break;
  case "tui":
    await cmdTui({ base: process.env.COSPI_URL ?? daemonBase(), token: cliToken(), user: flags.user ?? "tui", channel: flags.channel ?? "tui", once: flags.once !== undefined, ...(flags.send !== undefined ? { send: flags.send } : {}), ...(flags.scene ? { scene: flags.scene } : {}), ...(flags["model-alias"] ? { modelAlias: flags["model-alias"] } : {}) });
    break;
  case "fn":
    await cmdFn(positional, flags);
    break;
  case "runner":
    await cmdRunner(positional);
    break;
  case "identity":
    await cmdIdentity(positional);
    break;
  case "reconcile":
    cmdReconcile(flags);
    break;
  case "uninstall":
    await cmdUninstall(positional, flags);
    break;
  case "service":
    cmdService(positional, flags);
    break;
  case "curate":
    await cmdCurate(positional, flags);
    break;
  case "review":
    await cmdReview(positional, flags);
    break;
  case "pending":
    cmdPending();
    break;
  case "hooks":
    cmdHooks(positional);
    break;
  case "doctor":
    await cmdDoctor(flags);
    break;
  case "upgrade":
    await cmdUpgrade(positional, flags);
    break;
  case "managed-replay":
    await cmdManagedReplay();
    break;
  case "audit":
    cmdAudit();
    break;
  case "backup":
    cmdBackup(positional[0]);
    break;
  case "restore":
    cmdRestore(positional[0] ?? "", flags.force !== undefined);
    break;
  case "plugin":
    await cmdPlugin(positional, flags);
    break;
  case "skill":
    await cmdSkill(positional, flags);
    break;
  case "template":
    await cmdTemplate(positional, flags);
    break;
  case "employee":
    await cmdEmployee(positional, flags);
    break;
  case "grant":
    await cmdGrant(positional, flags);
    break;
  default:
    console.log("usage: cospi create [dir] [--template plain|personal|team|<spec>] [--channels a,b] [--market-plugins a,b|category:<词>|none] [--pi-ext a,b|none] [--skills a,b|category:<词>|none] [--pm npm|pnpm|yarn|bun] [--install] [--dir <path>] [--port N] [--user <名>] [--remote <url>]|init|start|stop|uninstall [dir] [--yes|--dry-run]|service start|stop|restart|status|logs|install|uninstall|doctor|upgrade [target] [--dry-run|--yes|--no-restart|--no-backup|--skip-plugins|--json]|upgrade status|managed-replay|grant [list]|add <subject> <resource> [--level read|use]|remove <subject> <resource>|skill share <n> --to <subject>|unshare <n> --to <subject>|token list [--user <名>]|issue --user <名> [--scope admin|panel|chat|worker]|rotate --key <票面>|--user <名>|revoke --key <票面>|--user <名>|audit|hooks doctor|curate|review|pending|backup [file]|restore <file> [--force]|submit [--exec external|human] [--caps a,b] [--destructive g]|chat|trigger|ls|show|usage|format list|format get|env <ls|set <插件名>:<KEY> [--expires <TTL|ISO>]|rm>|reconcile --settlement f --rate r|wiki|repo|integrate|plugin list|install|remove|enable|disable|inspect|reload <名>|market [--all]|source [add|remove|use|probe]|skill market|inspect <n>|install <n>|update <n>|remove <n>|list|source [add|remove|use]|template list [--all|--installed|--from 源]|install <n>|update <n>|remove <n>|source [list|add|remove|use|default|probe]|runner health|list|fn list|run|deploy|invoke|remove|acp(ACP v1 stdio 通道)|identity list");
    process.exitCode = cmd ? 1 : 0;
}

// issue#97 浏览/安装面分类化(技能/插件市场共用;词表单一真源 @cospi/core CATEGORY_IDS):
// --category 词表外拒(可行动报错)、--search 名称/描述匹配、输出按词表分组(缺 category=未分类兜底)。
type Categorized = { name: string; description?: string; category?: string };
/** marketplace 条目 category(JSON 透传;@cospi/plugin 公开类型未声明,这里窄化读取)。 */
type MarketPluginRow = MarketplacePlugin & { category?: string };
/** --category / category: 值归一:uncategorized/未分类=缺 category 兜底桶;其余按词表。 */
function categoryTokenOf(raw: string): string {
  const t = raw.trim();
  return (t.toLowerCase() === "uncategorized" || t === "未分类" ? UNCATEGORIZED : t);
}
function categoryFilterOf(flags: Record<string, string>): string | undefined {
  const raw = flags.category?.trim();
  if (!raw) return undefined;
  const key = categoryTokenOf(raw);
  if (isCategory(key) || key === UNCATEGORIZED) return key;
  throw new Error(`--category 词表外: ${raw}(词表:${CATEGORY_IDS.join("/")};缺 category 兜底桶: uncategorized/未分类)`);
}
function marketRows<T extends Categorized>(rows: readonly T[], flags: Record<string, string>): T[] {
  const cat = categoryFilterOf(flags);
  const q = flags.search?.trim().toLowerCase();
  return rows.filter((r) => {
    if (cat && categoryOf(r.category) !== cat) return false;
    return !q || `${r.name} ${r.description ?? ""}`.toLowerCase().includes(q);
  });
}
function printMarketGroups<T extends Categorized>(rows: readonly T[], line: (r: T) => string): void {
  if (!rows.length) {
    console.log("(无匹配)");
    return;
  }
  for (const [cat, list] of groupByCategory(rows, (r) => r.category)) {
    console.log(`${cat === UNCATEGORIZED ? "未分类(uncategorized)" : cat}(${list.length}):`);
    for (const r of list) console.log(`  ${line(r)}`);
  }
}

/**
 * issue#149:把 SKILL.md 的 env 声明汇成「缺哪个 key + 去哪填」一行面——只出键名+标记+指引,值与残影一律不回显(#101 §5 同红线)。
 * known = 「该 key 现在有没有值」的读取口(undefined = 读不到 state 库,只给指引、不冒充判断)。
 */
function skillEnvGaps(texts: readonly string[], known: ((key: string) => string | undefined) | undefined): string[] {
  const decls = new Map<string, { required: boolean; secret: boolean }>();
  for (const text of texts) {
    for (const d of parseSkillEnvDecls(text)) {
      if (d.name !== "" && !decls.has(d.name)) decls.set(d.name, { required: d.extra.required === "true", secret: d.extra.secret === "true" });
    }
  }
  return [...decls].map(([name, d]) => {
    const mark = `${d.required ? "必填" : "选填"}${d.secret ? " secret" : ""}`;
    const state = known === undefined ? "供给状态未知(读不到 state 库)" : known(name) === undefined ? "未设置" : "已设置";
    return `${name}(${mark}) ${state}${state === "未设置" ? ` → cospi env set ${name} <值>` : ""}`;
  });
}

/** CLI 单命令面的 known 来源:自建只读 Engine 读完就关(daemon 不在跑才走这条离线面)。 */
function skillEnvGapsOffline(stateDir: string, texts: readonly string[]): string[] {
  if (!existsSync(join(stateDir, "cospi.db"))) return skillEnvGaps(texts, undefined);
  const engine = openEngine(stateDir, { readOnly: true });
  try {
    return skillEnvGaps(texts, (key) => engine.envValue(key));
  } finally {
    engine.db.$client.close();
  }
}

/** issue#59:skill 商店(一个 Git 仓=一个市场;只落盘由 Agent 按 SKILL.md 使用,绝不执行脚本)。 */
async function cmdSkill(args: string[], flags: Record<string, string>): Promise<void> {
  const sub = args[0] ?? "";
  const name = args[1] ?? "";
  const sources = readSkillSources(stateDir);
  // 来源解析:--from 显式 > COSPI_SKILLS_URL(本地镜像/测试) > 默认源 > 直接 URL。
  const from = flags.from;
  const named = from ?? (typeof sources._default === "string" ? sources._default : "official");
  const indexUrl = from
    ? (sources[from] ?? (/^https?:\/\//.test(from) ? from : undefined))
    : (process.env.COSPI_SKILLS_URL ?? sources[named] ?? (/^https?:\/\//.test(named) ? named : undefined));
  const needIndex = ["market", "inspect", "install", "update"].includes(sub);
  if (needIndex && !indexUrl) {
    console.error(`未知名来源: ${from}(可选:${Object.keys(sources).filter((k) => k !== "_default").join(", ")})`);
    process.exitCode = 1;
    return;
  }
  if (sub === "source") {
    const op = args[1] ?? "";
    if (op === "add") {
      const [, , nm, url] = args;
      if (!nm || !url) throw new Error("用法: cospi skill source add <名> <skills.json URL>");
      sources[nm] = url;
      writeSkillSources(stateDir, sources);
      console.log(`source + ${nm} → ${url}`);
    } else if (op === "remove") {
      delete sources[args[2]];
      writeSkillSources(stateDir, sources);
      console.log(`source - ${args[2]}`);
    } else if (op === "use") {
      if (!sources[args[2]]) throw new Error(`未知名来源: ${args[2]}`);
      sources._default = args[2];
      writeSkillSources(stateDir, sources);
      console.log(`default source = ${args[2]}`);
    } else {
      for (const [n, u] of Object.entries(sources)) console.log(`${n}\t${u}`);
    }
    return;
  }
  if (sub === "list") {
    const lock = readSkillLock(stateDir);
    for (const [n, e] of Object.entries(lock)) console.log(`${n}  ${e.version}  source=${e.source}  files=${Object.keys(e.files).length}  installedAt=${e.installedAt}`);
    return;
  }
  if (sub === "remove") {
    const r = removeSkill(stateDir, name);
    console.log(`remove → ${name}(删 ${r.removed.length} 个 managed 文件${r.kept.length ? `,保留改过的:${r.kept.join(", ")}` : ""})`);
    return;
  }
  // issue#146:分享入口——`cospi skill share <名> --to <person:alice|@dev|group:dev|*> [--level read|use]` / unshare。
  if (sub === "share" || sub === "unshare") {
    const to = flags.to ?? args[2] ?? "";
    if (!name || !to) {
      console.error(`用法: cospi skill ${sub} <name> --to <person:alice|@dev|group:dev|*> [--level read|use]`);
      process.exitCode = 1;
      return;
    }
    const id = skillResourceId(stateDir, name);
    if (id === undefined) {
      console.error(`未安装技能:${name}(先 cospi skill install <名>)`);
      process.exitCode = 1;
      return;
    }
    const subject = normalizeGrantSubject(to);
    withGrants((g) => {
      if (sub === "share") {
        const level = flags.level === "read" ? "read" : "use";
        g.grant(subject, id, level, "cli skill share");
        console.log(`share → ${name}(${id})给 ${subject} [${level}]`);
      } else {
        const gone = g.revoke(subject, id);
        if (!gone) {
          console.error(`没有这条授权:${subject} → ${id}`);
          process.exitCode = 1;
          return;
        }
        console.log(`unshare → 收回 ${subject} 对 ${name} 的授权`);
      }
    });
    return;
  }
  const idx = await loadSkillIndex(indexUrl!);
  const entry = idx.skills.find((s) => s.name === name);
  if (!entry && sub !== "market") {
    console.error(`skill 未命中: ${name}(可选:${idx.skills.map((s) => s.name).join(", ")})`);
    process.exitCode = 1;
    return;
  }
  if (sub === "market") {
    // issue#97:按分类分组 + --category/--search 过滤(缺 category=未分类兜底;安装闸另有必填硬闸)。
    printMarketGroups(marketRows(idx.skills, flags), (s) => `${s.name}  ${s.version}  ${s.description ?? ""}`);
    return;
  }
  if (sub === "inspect") {
    const files = fetchSkillFiles(entry as SkillIndexEntry, indexUrl!);
    console.log(`skill ${entry!.name}@${entry!.version}  source=${named}  sha256=${entry!.sha256}`);
    console.log(`files: ${[...files.keys()].join(", ")}`);
    // issue#149:检视要能看见「这技能要哪些 key」(只键名+状态;缺 key 给 cospi env set 指引,不拦检视)。
    for (const g of skillEnvGapsOffline(stateDir, [...files.entries()].filter(([rel]) => rel.endsWith(".md")).map(([, b]) => b.toString("utf8")))) console.log(`env 需求: ${g}`);
    const md = files.get("SKILL.md");
    if (md) console.log(md.toString("utf8"));
    return;
  }
  if (sub === "install" || sub === "update") {
    const files = fetchSkillFiles(entry as SkillIndexEntry, indexUrl!);
    // issue#149:安装/重跑都列出 env 需求(键名+状态+指引,值不回显);缺 required key 不拦安装,只给 cospi env set 指引。
    const envGaps = skillEnvGapsOffline(stateDir, [...files.entries()].filter(([rel]) => rel.endsWith(".md")).map(([, b]) => b.toString("utf8")));
    const printEnvGaps = (): void => {
      for (const g of envGaps) console.log(`  env 需求: ${g}`);
    };
    const r = installSkill(stateDir, entry as SkillIndexEntry, files, { source: `${named}:${indexUrl}`, update: sub === "update" });
    if (r.conflict.length) {
      console.error(`拒绝覆盖(用户改过或非本工具管理): ${r.conflict.join(", ")}`);
      printEnvGaps();
      process.exitCode = 1;
      return;
    }
    if (r.installed.length === 0) {
      console.log(`${entry!.name} 已是最新(${entry!.version})`);
      printEnvGaps();
      return;
    }
    console.log(`${sub} → skills/${entry!.name}(${r.installed.length} 个文件,lock 已写;SHA ${String(dirHash(files)).slice(0, 12)}…)`);
    printEnvGaps();
    return;
  }
  console.error("用法: cospi skill market [--category <词>] [--search <词>]|inspect <n>|install <n>|update <n>|remove <n>|list|source [add|remove|use] [--from 源]|share <n> --to <subject> [--level read|use]|unshare <n> --to <subject>");
  process.exitCode = 1;
}

/** issue#300:企业模板仓(AssetFeed / MarketplaceSource)——共用 state/sources.json 多源机制,过四道安全闸落位 bundles/templates/<名>。 */
async function cmdTemplate(args: string[], flags: Record<string, string>): Promise<void> {
  const sub = args[0] ?? "";
  const from = flags.from;
  try {
    if (sub === "source") {
      const op = args[1] ?? "list";
      if (op === "add") {
        const name = args[2];
        const url = args[3];
        if (!name || !url) throw new Error("用法: cospi template source add <名> <templates.json URL>");
        mkdirSync(stateDir, { recursive: true });
        await offlineWrite(() => {
          const added = addTemplateSource(stateDir, name, url);
          console.log(`template source + ${added.name} → ${added.url}`);
        });
        return;
      }
      if (op === "remove" || op === "rm") {
        const name = args[2] ?? "";
        if (!name) throw new Error("用法: cospi template source remove <名>");
        mkdirSync(stateDir, { recursive: true });
        const gone = await offlineWrite(() => removeTemplateSource(stateDir, name));
        if (gone) console.log(`template source - ${name}`);
        else {
          console.error(`没有模板源: ${name}`);
          process.exitCode = 1;
        }
        return;
      }
      if (op === "use" || op === "default") {
        const name = args[2] ?? "";
        if (!name) throw new Error("用法: cospi template source use <名>");
        mkdirSync(stateDir, { recursive: true });
        await offlineWrite(() => {
          setDefaultTemplateSource(stateDir, name);
          console.log(`默认模板源 → ${name}`);
        });
        return;
      }
      if (op === "probe") {
        const results = await probeTemplateSources(stateDir, { from });
        for (const r of results) {
          console.log(`  ${r.ok ? "[ok ]" : "[err]"} ${r.isDefault ? "[默认]" : "[    ]"} ${r.name.padEnd(12)} ${r.url}  ${r.ok ? `(${r.count ?? 0} 个模板, ${r.latencyMs}ms)` : `— ${r.error ?? ""}`}`);
        }
        if (results.some((r) => !r.ok)) process.exitCode = 1;
        return;
      }
      const cfg = listTemplateSources(stateDir);
      for (const s of cfg.sources) {
        console.log(`  ${s.name === cfg.default ? "[默认]" : "[    ]"} ${s.name.padEnd(12)} ${s.url}${s.official ? " (内置)" : ""}`);
      }
      return;
    }

    if (sub === "list") {
      const installed = listInstalledTemplates(stateDir);
      const installedMap = new Map(installed.map((t) => [t.name, t]));
      if (flags.installed !== undefined) {
        if (!installed.length) {
          console.log("(未安装模板;运行 cospi template install <名>)");
          return;
        }
        for (const t of installed) {
          console.log(`  [已装] ${t.name.padEnd(18)} ${t.version.padEnd(10)} source=${t.source}  files=${Object.keys(t.files).length}${t.exists ? "" : " (文件缺失)"}`);
        }
        return;
      }
      if (flags.all !== undefined) {
        const all = await listTemplateFeedsAll({ stateDir });
        for (const s of all.sources) {
          console.log(`  ${s.ok ? "[ok ]" : "[err]"} ${s.isDefault ? "[默认]" : "[    ]"} ${s.name.padEnd(12)} ${s.url}${s.ok ? "" : ` — ${s.error ?? ""}`}`);
        }
        console.log(`内置模板: ${BUILTIN_TEMPLATES.join(", ")}`);
        console.log(`分发源模板(共 ${all.templates.length} 件,同名默认源优先):`);
        for (const t of all.templates) {
          const mark = installedMap.has(t.name) ? "[已装]" : "[    ]";
          console.log(`  ${mark} ${t.name.padEnd(18)} ${(t.version ?? "-").padEnd(10)} @${t.source}  ${t.description ?? ""}`);
        }
        if (all.sources.some((s) => !s.ok)) process.exitCode = 1;
        return;
      }
      const feed = await listTemplateFeed({ stateDir, from });
      console.log(`template feed: ${feed.source} (${feed.url})`);
      console.log(`内置模板: ${BUILTIN_TEMPLATES.join(", ")}`);
      if (!feed.templates.length) {
        console.log("(当前模板源无条目)");
      } else {
        for (const t of feed.templates) {
          const mark = installedMap.has(t.name) ? "[已装]" : "[    ]";
          console.log(`  ${mark} ${t.name.padEnd(18)} ${(t.version ?? "-").padEnd(10)} ${t.description ?? ""}`);
        }
      }
      const extraInstalled = installed.filter((i) => !feed.templates.some((t) => t.name === i.name));
      if (extraInstalled.length) {
        console.log("已安装(非当前源):");
        for (const t of extraInstalled) {
          console.log(`  [已装] ${t.name.padEnd(18)} ${t.version.padEnd(10)} source=${t.source}`);
        }
      }
      return;
    }

    if (sub === "install" || sub === "update") {
      const name = args[1] ?? "";
      if (!name) throw new Error(`用法: cospi template ${sub} <名> [--from <源|URL>]${sub === "update" ? " [--force]" : ""}`);
      mkdirSync(stateDir, { recursive: true });
      const r = await offlineWrite(() =>
        sub === "update"
          ? updateTemplate({ stateDir, name, from, force: flags.force !== undefined })
          : installTemplate({ stateDir, name, from }),
      );
      for (const w of r.warnings) console.log(`  ⚠ ${w}`);
      if (r.conflict.length) {
        console.error(`拒绝覆盖(用户改过或非本工具管理): ${r.conflict.join(", ")}`);
        process.exitCode = 1;
        return;
      }
      if (r.upToDate) {
        console.log(`${r.name} 已是最新(${r.version})`);
        return;
      }
      console.log(`${sub} → bundles/templates/${r.name}@${r.version} (${r.installed.length} 个文件, source=${r.source}, SHA ${r.sha256.slice(0, 12)}…)`);
      return;
    }

    if (sub === "remove" || sub === "rm") {
      const name = args[1] ?? "";
      if (!name) throw new Error("用法: cospi template remove <名>");
      mkdirSync(stateDir, { recursive: true });
      const r = await offlineWrite(() => removeTemplate(stateDir, name));
      console.log(`remove → ${name}(删 ${r.removed.length} 个 managed 文件${r.kept.length ? `,保留改过的:${r.kept.join(", ")}` : ""})`);
      return;
    }

    console.error("用法: cospi template list [--all|--installed|--from 源]|install <名> [--from 源]|update <名> [--from 源] [--force]|remove <名>|source [list|add <名> <url>|remove <名>|use <名>|default <名>|probe [--from 源]]");
    process.exitCode = 1;
  } catch (e) {
    console.error(String((e as Error)?.message ?? e));
    process.exitCode = 1;
  }
}

/** issue#146:CLI 授权面 = 同一 Grants 真源(config/grants.json 写穿 + git 提交),与 daemon/面板同一写链。
 *
 * 单写者闸:取用前先整表重导真源 + 重建 resource_catalog ⇒ 与 daemon 并发写同一库 = 至少 1 次丢写(后写
 * 覆盖,前写无人看见)。daemon 全程持 write.lock ⇒ 拿不到锁 = 场上还有别的写者 = 拒写(fail-closed,与
 * fn/runner/processor scan 同口径)。`grant list` 也走这条:它名义上是读,但重导真源本身就是写库。
 * 每次取用重新取锁、写完即还(一条命令只取用一次)⇒ 锁在写入期间在场,不留「探测后释放」的窗口。 */
function withGrants<T>(fn: (g: Grants) => T): T | undefined {
  if (!grantWriteLock) {
    try {
      grantWriteLock = new WriteLock(join(stateDir, "write.lock")).acquire();
    } catch {
      console.error("daemon 正在运行且持有 write.lock:授权面拒并发写同一库(停机后再跑,或走 daemon 管理面)");
      process.exitCode = 1;
      return undefined;
    }
  }
  const engine = openEngine(stateDir);
  try {
    const truthPath = join(stateDir, "config", "grants.json");
    const g = new Grants(engine.db, { truth: { path: truthPath, commit: (msg) => gitCommit(stateDir, msg, ["config/grants.json"]) } });
    if (existsSync(truthPath)) importGrantsText(engine.db, readFileSync(truthPath, "utf8"), truthPath);
    else g.syncTruth();
    g.syncCatalog(loadResources(stateDir).all);
    return fn(g);
  } finally {
    grantWriteLock?.();
    grantWriteLock = null;
    engine.db.$client.close();
  }
}

/**
 * 授权面走 daemon 管理面(daemon 活着时唯一写链)。回包三态,不分野路子:
 *  - ok      = daemon 已答(含"没有这条 grant"这类业务否定,不是"没落")
 *  - refused = daemon 拒了(403/400/404 等)⇒ 没有另一个写者能绕道改,所以**不**回退离线写
 *  - unreachable = 连不上(含 2s 超时)⇒ 不等于"没有另一个写者"(与 withWriteLock 同口径)⇒ 回退离线直写
 * 为什么要有这一面:write.lock 只拦住 daemon ↔ 一程写者的竞争,它不判"库里该有什么"。
 * 此前 daemon 读面只读派生索引、不重导真源 ⇒ 改完 config/grants.json 不生效也无声可查;
 * 现在 daemon 单线程事件循环内先整表重导真源再动那一行,两个形态都是单写者。
 */
async function grantViaDaemon(body: Record<string, unknown>): Promise<{ kind: "ok" | "refused" | "unreachable"; data?: Record<string, unknown>; error?: string }> {
  try {
    const res = await fetch(`${daemonBase()}/v1/admin/grants`, {
      method: "POST",
      signal: AbortSignal.timeout(2000),
      headers: { "content-type": "application/json", authorization: `Bearer ${cliToken()}` },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) return { kind: "refused", error: String(data.error ?? `HTTP ${res.status}`) };
    return { kind: "ok", data };
  } catch (e) {
    return { kind: "unreachable", error: String((e as Error)?.message ?? e) };
  }
}

/** 一行授权的行形(daemon 回包与 withGrants 直读共用,所以形状得一致)。 */
type GrantRowView = { subject: string; resource_id: string; level: string; note: string | null };

/** 一条链打印:生效面是什么就答什么;与真源不一致时必标出来(否则"显示已收回"这类静默漂移看不见)。 */
function printGrantRows(rows: GrantRowView[], drift: boolean): void {
  if (rows.length === 0) {
    console.log("(无 grant;默认策略 deny——除显式授权外没人能用)");
    return;
  }
  for (const r of rows) console.log(`${r.subject}\t→\t${r.resource_id}\t[${r.level}]${r.note ? `  ${r.note}` : ""}`);
  if (drift) console.error("⚠ 上面是**生效面**的内容,与真源 config/grants.json 不一致 ⇒ 真源改动未被采用(daemon 只按上一份索引判定);重启 daemon 或走 daemon 管理面才会生效。");
}

/** #291/#351 员工管理——list/show/export/import/install/upgrade/uninstall。 */
async function cmdEmployee(args: string[], flags: Record<string, string>): Promise<void> {
  const sub = args[0];
  const stateDir = resolveStateDir();

  // list: 扫描 employee/ 目录下所有 manifest
  if (sub === "list" || !sub) {
    const empDir = join(stateDir, "employee");
    if (!existsSync(empDir)) { console.log("(无已安装员工)"); return; }
    const ids = readdirSync(empDir).filter((d: string) => existsSync(join(empDir, d, "template.json")));
    if (!ids.length) { console.log("(无已安装员工)"); return; }
    for (const id of ids) {
      try {
        const m = JSON.parse(readFileSync(join(empDir, id, "template.json"), "utf8"));
        const caps = Array.isArray(m.capabilities) ? m.capabilities.length : 0;
        console.log(`  ${id}  v${m.version ?? "?"}  ${m.name ?? id}  caps=${caps}`);
      } catch { console.log(`  ${id}  (manifest 解析失败)`); }
    }
    return;
  }

  // show: 读单个员工 manifest 并打印详情
  if (sub === "show") {
    const id = args[1];
    if (!id) { console.error("usage: cospi employee show <id>"); process.exitCode = 1; return; }
    const mp = join(stateDir, "employee", id, "template.json");
    if (!existsSync(mp)) { console.error(`员工 ${id} 不存在`); process.exitCode = 1; return; }
    const m = JSON.parse(readFileSync(mp, "utf8"));
    console.log(JSON.stringify(m, null, 2));
    return;
  }

  if (sub === "export") {
    const id = args[1];
    const out = flags.out;
    if (!id || !out) { console.error("usage: cospi employee export <id> --out <file>"); process.exitCode = 1; return; }
    const r = exportEmployee(stateDir, id, { out });
    if (!r.ok) { console.error(`导出失败:${r.error}`); process.exitCode = 1; return; }
    console.log(`导出成功:${r.file}(${r.fileCount} 个文件)`);
  } else if (sub === "import") {
    const file = args[1];
    if (!file) { console.error("usage: cospi employee import <file> [--employee-id <id>]"); process.exitCode = 1; return; }
    const r = importEmployee(stateDir, file, { employeeId: flags["employee-id"] });
    if (!r.ok) { console.error(`导入失败:${r.error}`); if (r.conflict?.length) console.error(`冲突文件:${r.conflict.join(",")}`); process.exitCode = 1; return; }
    console.log(`导入成功:${r.installed?.length ?? 0} 个文件装入`);
    if (r.conflict?.length) console.log(`冲突(未覆盖):${r.conflict.join(",")}`);
  } else if (sub === "install") {
    const id = args[1];
    if (!id) { console.error("usage: cospi employee install <id>"); process.exitCode = 1; return; }
    // install 从本地 manifest 读取（与 import 不同：import 从包文件装，install 从已有 manifest 落地资源）
    const mp = join(stateDir, "employee", id, "template.json");
    if (!existsSync(mp)) { console.error(`员工 ${id} 无 Manifest，请先 import 或手动创建 employee/${id}/template.json`); process.exitCode = 1; return; }
    const manifest = JSON.parse(readFileSync(mp, "utf8"));
    const r = installEmployee(stateDir, id, manifest);
    if (!r.ok) { console.error(`安装失败:${r.error}`); process.exitCode = 1; return; }
    console.log(`安装成功:${r.files?.length ?? 0} 个资源文件落地`);
  } else if (sub === "upgrade") {
    const id = args[1];
    if (!id) { console.error("usage: cospi employee upgrade <id>"); process.exitCode = 1; return; }
    const mp = join(stateDir, "employee", id, "template.json");
    if (!existsSync(mp)) { console.error(`员工 ${id} 不存在`); process.exitCode = 1; return; }
    // upgrade 读当前 manifest 作为 newManifest（实际升级应读新版本源，此处简化为重新落地）
    const manifest = JSON.parse(readFileSync(mp, "utf8"));
    const r = upgradeEmployee(stateDir, id, manifest);
    if (!r.ok) { console.error(`升级失败:${r.error}`); process.exitCode = 1; return; }
    console.log(`升级成功`);
  } else if (sub === "uninstall") {
    const id = args[1];
    if (!id) { console.error("usage: cospi employee uninstall <id> [--yes]"); process.exitCode = 1; return; }
    if (!flags.yes && process.stdin.isTTY) { console.error("需要 --yes 确认卸载"); process.exitCode = 1; return; }
    const r = uninstallEmployee(stateDir, id);
    if (!r.ok) { console.error(`卸载失败:${r.error}`); process.exitCode = 1; return; }
    console.log(`卸载成功:删除 ${r.deleted?.length ?? 0} 项,保留共享资源 ${r.kept?.length ?? 0} 项`);
  } else {
    console.error("usage: cospi employee [list|show <id>|export <id> --out <file>|import <file>|install <id>|upgrade <id>|uninstall <id> --yes]");
    process.exitCode = 1;
  }
}

/** issue#146:分享入口——`cospi grant [list]|add <subject> <resource> [--level read|use] [--note …]|remove <subject> <resource>`。 */
async function cmdGrant(args: string[], flags: Record<string, string>): Promise<void> {
  const sub = args[0] ?? "list";
  if (sub === "list") {
    // 只读的 list 不取 write.lock:它不写库 ⇒ 取锁会把"daemon 在跑"拖成"daemon 停机才能看"。
    if (daemonAlive() !== null) {
      const r = await grantViaDaemon({ action: "list" });
      if (r.kind === "refused") {
        console.error(`daemon 拒了:${r.error}`);
        process.exitCode = 1;
        return;
      }
      if (r.kind === "ok") {
        printGrantRows(((r.data?.grants ?? []) as GrantRowView[]), r.data?.drift === true);
        if (r.data?.drift === true) process.exitCode = 1; // 不一致本身就是要人处理的故障,不是"看一眼就过"
        return;
      }
    }
    withGrants((g) => {
      printGrantRows(g.grants(), false);
    });
    return;
  }
  if (sub === "add" || sub === "remove" || sub === "rm" || sub === "revoke") {
    const subjectRaw = args[1] ?? "";
    const resource = args[2] ?? "";
    if (!subjectRaw || !resource) {
      console.error(`用法: cospi grant ${sub === "add" ? "add" : "remove"} <subject> <resource-id> [--level read|use] [--note 说明]`);
      process.exitCode = 1;
      return;
    }
    const subject = normalizeGrantSubject(subjectRaw);
    const level = flags.level === "read" ? "read" : "use";
    // daemon 活着 = 只有它能改(daemon 全程持 write.lock ⇒ 一程写者拒并发写)⇒ 改动经它的应用内写面落库。
    // 不可达才回到 withGrants(自取独占锁 + 先重导真源);403/404 等"daemon 明确拒"一律不回退。
    if (daemonAlive() !== null) {
      const r = await grantViaDaemon(
        sub === "add"
          ? { action: "add", subject, resource_id: resource, level, note: flags.note ?? "cli grant" }
          : { action: "remove", subject, resource_id: resource },
      );
      if (r.kind !== "unreachable") {
        if (r.kind === "refused") {
          console.error(`daemon 拒了:${r.error}`);
          process.exitCode = 1;
          return;
        }
        console.log(sub === "add" ? `grant + ${subject} → ${resource} [${level}](daemon)` : `grant - ${subject} → ${resource}(daemon)`);
        return;
      }
      console.error(`daemon 不可达(${r.error}),回退离线直写:先取 write.lock 再写`);
    }
    withGrants((g) => {
      if (sub === "add") {
        if (g.resource(resource) === undefined) {
          console.error(`未登记资源:${resource}(先装/建资源并同步 catalog,不给悬空 grant)`);
          process.exitCode = 1;
          return;
        }
        g.grant(subject, resource, level, flags.note ?? "cli grant");
        console.log(`grant + ${subject} → ${resource} [${level}]`);
        return;
      }
      const gone = g.revoke(subject, resource);
      if (!gone) {
        console.error(`没有这条 grant:${subject} → ${resource}`);
        process.exitCode = 1;
        return;
      }
      console.log(`grant - ${subject} → ${resource}`);
    });
    return;
  }
  console.error("用法: cospi grant [list]|add <subject> <resource> [--level read|use] [--note 说明]|remove <subject> <resource>");
  process.exitCode = 1;
}

function cmdAssets(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "ls";
  const store = new LocalAssetStore(join(stateDir, "assets"));
  if (sub === "ls") {
    for (const m of store.list(args[1] ?? "")) {
      console.log(`${m.archived ? "A" : " "} ${m.key}  ${m.size}B  ${m.content_type}  ${m.created_ts}${m.expires_ts ? " → " + m.expires_ts : ""}${m.ticket ? "  [" + m.ticket + "]" : ""}`);
    }
    return;
  }
  if (sub === "put") {
    const key = args[1] ?? "";
    const file = args[2] ?? "";
    if (!key || !file) {
      console.error("用法: cospi assets put <key> <file> [--ticket tkt_x] [--type mime] [--expires ISO]");
      process.exitCode = 1;
      return;
    }
    const m = putFile(store, key, file, { ticket: flags.ticket, contentType: flags.type, expiresTs: flags.expires });
    console.log(`put ${m.key} (${m.size}B ${m.content_type})`);
    return;
  }
  if (sub === "get") {
    const r = store.get(args[1] ?? "");
    if (!r) {
      console.error("无此资产");
      process.exitCode = 1;
      return;
    }
    if (args[2]) {
      writeFileSync(args[2], r.data);
      console.log(`${args[1]} → ${args[2]} (${r.meta.size}B)`);
    } else {
      process.stdout.write(r.data);
    }
    return;
  }
  if (sub === "rm") {
    console.log(store.delete(args[1] ?? "") ? `rm ${args[1]}` : "无此资产");
    return;
  }
  if (sub === "sweep") {
    const policy = {
      archiveAfterDays: Number(flags["archive-days"] ?? DEFAULT_SWEEP.archiveAfterDays),
      deleteAfterDays: Number(flags["delete-days"] ?? DEFAULT_SWEEP.deleteAfterDays),
    };
    const r = store.sweep(policy);
    console.log(`sweep: 归档 ${r.archived} · 删除 ${r.deleted}`);
    return;
  }
  console.error("用法: cospi assets <ls [prefix]|put <key> <file>|get <key> [out]|rm <key>|sweep [--archive-days N] [--delete-days N]>");
  process.exitCode = 1;
}

async function cmdEnv(args: string[], flags: Record<string, string>): Promise<void> {
  // 运行环境变量:值只能设不能读(ls 只给残影,secret 全打码)。issue#101:scope 形 `<插件名>:<KEY>`
  // (private 收口,插件经 api.env 读自己 scope)、`--expires` 过期(过期即失效,读取视同缺失)、ls 按 scope 分组;
  // 旧全局形照读+迁移提示。HTTP 优先(单写者),daemon 不在才离线直写。
  const sub = args[0] ?? "ls";
  const headers = { "content-type": "application/json", authorization: `Bearer ${cliToken()}` };
  let expires: string | undefined;
  if (flags.expires) {
    try {
      expires = parseEnvExpiry(flags.expires); // TTL(30s/15m/2h/7d/1w)或绝对时间(ISO)
      if (envExpired(expires)) throw new Error(`--expires 已过期(${expires}),没有意义:要失效就 cospi env rm,要供给就给未来时刻`);
    } catch (e) {
      console.error(String((e as Error)?.message ?? e));
      process.exitCode = 1;
      return;
    }
  }
  const secretOf = (key: string): boolean => {
    for (const e of listPlugins(stateDir)) {
      for (const d of e.env ?? []) {
        if (envDeclsOf(e.name ?? e.module, [d]).some((k: { key: string }) => k.key === key)) return d.secret === true;
      }
    }
    return false;
  };
  const print = (entries: EnvEntryView[]): void => {
    // 按 scope 分组(聚合面已排序):private 按插件 → shared → legacy(旧全局形照读,迁移提示在组头)。
    let group = "";
    const gaps: EnvEntryView[] = [];
    for (const e of entries) {
      const label = e.scope === "private" ? `[private · ${e.plugin ?? "?"}]` : e.scope === "shared" ? "[shared 共享(显式声明才可读)]" : "[legacy 全局(旧形照读,建议迁移 <插件名>:<KEY> 或声明 shared)]";
      if (label !== group) {
        console.log(group ? `\n${label}` : label);
        group = label;
      }
      const state = !e.set ? "未设置" : e.expired ? "已过期(读取视同缺失)" : e.expires_ts ? `过期 ${e.expires_ts}` : "—";
      console.log(`${e.key.padEnd(28)} ${(e.hint ?? "—").padEnd(16)} ${e.required ? "必填" : "    "} ${e.secret ? "secret" : "      "} ${state}${e.desc ? `  ${e.desc}` : ""}`);
      if (e.required && (!e.set || e.expired)) gaps.push(e);
    }
    if (gaps.length) {
      console.log("\n[缺项(required 缺失/过期=装载将跳过+告警)]");
      for (const e of gaps) console.log(`  ${e.key}(${e.desc ?? ""}) → cospi env set ${e.key} <值>`);
    }
    if (!entries.length) console.log("(没有登记的运行环境变量,也没有插件 env 声明)");
  };
  try {
    if (sub === "ls") {
      const r = await fetch(`${daemonBase()}/panel/env`, { headers });
      const body = (await r.json()) as { entries?: EnvEntryView[]; error?: string };
      if (!r.ok) {
        console.error(`env ls 失败:${body.error ?? r.status}`);
        process.exitCode = 1;
        return;
      }
      print(body.entries ?? []);
      return;
    }
    if (sub === "set") {
      const key = args[1] ?? "";
      const value = flags.value ?? args.slice(2).join(" ");
      if (!key || !value) {
        console.error("用法: cospi env set <插件名>:<KEY> <value> [--expires <TTL|ISO>](或 --value v)");
        process.exitCode = 1;
        return;
      }
      const parsed = parseEnvKeyName(key);
      if (!parsed) {
        console.error(`key 须为 <插件名>:<KEY>(scope 形)或旧全局形 [A-Za-z_][A-Za-z0-9_]*:${key}`);
        process.exitCode = 1;
        return;
      }
      if (!parsed.plugin) console.log(`提示:${key} 是旧全局形,照读不误;插件 env 建议迁移到 <插件名>:<KEY>(private 收口)或在 manifest 声明 shared`);
      const r = await fetch(`${daemonBase()}/panel/env`, { method: "POST", headers, body: JSON.stringify({ key, value, ...(expires ? { expires } : {}) }) });
      const body = (await r.json()) as { ok?: boolean; hint?: string; error?: string };
      if (!r.ok || !body.ok) {
        console.error(`env set 失败:${body.error ?? r.status}`);
        process.exitCode = 1;
        return;
      }
      console.log(`${key} = ${body.hint} (已生效${expires ? `·过期 ${expires}` : ""})`);
      return;
    }
    if (sub === "rm") {
      const r = await fetch(`${daemonBase()}/panel/env?key=${encodeURIComponent(args[1] ?? "")}`, { method: "DELETE", headers });
      console.log(r.ok ? `rm ${args[1]}` : `env rm 失败:${r.status}`);
      return;
    }
    console.error("用法: cospi env <ls|set <插件名>:<KEY> <value> [--expires <TTL|ISO>]|rm <KEY>>(值只能设不能读)");
    process.exitCode = 1;
  } catch {
    // issue#26(a) 真离线:先取独占锁再直写(「网络失败」≠「没有其他写者」);ls 只读不锁。
    if (sub === "ls") {
      const engine = openEngine(stateDir, { readOnly: true });
      try {
        const decls = listPlugins(stateDir).map((p) => ({ plugin: p.name ?? p.module, enabled: p.enabled, env: p.env }));
        print(envEntries(engine.envRows(), decls));
      } finally {
        engine.db.$client.close();
      }
      return;
    }
    withWriteLock(join(stateDir, "write.lock"), () => {
      const engine = openEngine(stateDir);
      try {
        if (sub === "set" && args[1]) {
          const value = flags.value ?? args.slice(2).join(" ");
          console.log(`${args[1]} = ${engine.envSet(args[1], value, { operator: "cli", ...(expires ? { expires } : {}), ...(secretOf(args[1]) ? { secret: true } : {}) }).hint} (已生效·offline${expires ? `·过期 ${expires}` : ""})`);
        } else if (sub === "rm" && args[1]) {
          engine.envDelete(args[1]);
          console.log(`rm ${args[1]} (offline)`);
        } else {
          console.error("用法: cospi env <ls|set <插件名>:<KEY> <value> [--expires <TTL|ISO>]|rm <KEY>>");
          process.exitCode = 1;
        }
      } finally {
        engine.db.$client.close();
      }
    });
  }
}

/** cospi create:唯一的仓库创建入口——问包管理器 → 生成工程(依赖 @cospi/core,scripts 走 @cospi/cli)→ 资产标准树 + runtime 三区 + git。 */
async function cmdCreate(flags: Record<string, string>, positional: string[]): Promise<void> {
  // issue#100 安家规矩:模板短名决定落点/默认用户名语义(personal=工具的家 ~/.cospi、team=项目、plain=现状),
  // 先定模板再定落点;--dir 是唯一落点 flag,路径形态位置参数=显式落点(personal 裸名=名字不作落点)。
  const templateSpec = flags.template ?? (await askTemplate()) ?? "plain";
  const trimmedSpec = templateSpec.trim();
  const targetPlan = await planCreateTarget({
    kind: trimmedSpec === "personal" ? "personal" : trimmedSpec === "team" ? "team" : "plain",
    ...(flags.dir !== undefined ? { dir: flags.dir } : {}),
    ...(positional[0] !== undefined ? { name: positional[0] } : {}),
  });
  if (targetPlan.abort) {
    console.error(`cospi create: ${targetPlan.abort}`);
    process.exit(1);
  }
  const target = targetPlan.target;
  if (targetPlan.note) console.log(`  提示:${targetPlan.note}`);
  // 缺 cospi.json fail-closed 不变:已初始化的树拒绝重复 create。
  if (readManifest(target)) {
    console.error(`cospi create: ${target} 已初始化(${MANIFEST_NAME} 在),拒绝重复创建`);
    process.exit(1);
  }
  const req = createRequire(import.meta.url);
  const coreVersion = (JSON.parse(readFileSync(join(dirname(req.resolve("@cospi/core")), "..", "package.json"), "utf8")) as { version: string }).version;
  const cliVersion = (JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string }).version;
  // 包管理器:--pm 指定;TTY 问一句;非 TTY(detectPm)默认不安装——脚本/CI 可 --install。
  const pm = isPm(flags.pm) ? flags.pm : ((await askPm()) ?? detectPm());
  const install = flags.install !== undefined ? true : flags["no-install"] !== undefined ? false : process.stdin.isTTY === true;
  // ④ 默认用户名(issue#100,票面归属名,#77):分模板默认(personal/plain=系统用户名、team=admin);--user/交互可改。
  //    名字是归属、token 是凭据——admin 名与 admin token 语义不冲突。
  const userName = flags.user ?? (await askUserName(trimmedSpec === "team" ? "admin" : systemUserName()));
  // ② 端口(issue#100):--port 可选缺省 3470;创建时占用探测——被占=提示换空口(自动找/人选),
  //    端口开着但非 cospi 给探测进程提示,绝不擅自杀进程;结果写 gw.json。
  const wantPort = flags.port !== undefined ? Number(flags.port) : 3470;
  if (!Number.isInteger(wantPort) || wantPort < 1 || wantPort > 65535) {
    console.error(`cospi create: --port 不合法(${flags.port})——1-65535 整数`);
    process.exit(1);
  }
  let port = wantPort;
  if (!(await probePortFree(port))) {
    const occ = portOccupant(port);
    console.log(`  端口 ${port} 被占用:${occ ? `${occ.cospi ? "疑似 cospi 进程" : "非 cospi 进程"} pid ${occ.pid ?? "?"}${occ.command ? `(${occ.command.slice(0, 80)})` : ""}` : "占用者未知(本机无 lsof)"}——绝不擅自杀进程,请自行处置`);
    const picked = process.stdin.isTTY && process.stdout.isTTY ? await askPortPick(port) : "auto";
    const base = picked === "auto" ? port + 1 : picked;
    port = (await probePortFree(base)) ? base : await findFreePort(base + 1);
    console.log(`  端口改用 ${port}(已探测空闲;要指定就 --port <N>)——写入 gw.json`);
  }
  // ⑤ git remote(issue#100):交互问一次可跳过(personal 可无、team 建议填),--remote 给非交互;
  //    remote 只是内容来源/备份通道(#76 Git 属开发域),不改版本层语义。
  let remote: string | undefined;
  if (flags.remote !== undefined) {
    remote = flags.remote.trim();
    if (!remote || remote === "true") {
      console.error("cospi create: --remote 需要 git URL(非交互);不想设 remote 就去掉该 flag");
      process.exit(1);
    }
  } else {
    remote = await askRemote(trimmedSpec === "team" ? "team 建议填" : "personal 可无");
  }
  // issue#50:Starter Kit——先解析/加载/过模板安全闸(任一不过=拒绝且零写入);TTY 可选,
  // 非 TTY 全参数确定性落盘(--template/--channels/--market-plugins/--pi-ext)。
  const splitList = (v: string): string[] => v.split(",").map((s) => s.trim()).filter(Boolean);
  const parseSel = (v: string): TemplateSelection => (v === "none" ? "none" : splitList(v));
  // issue#97 生成期分类面:条目分类元数据取市场索引(技能=skills.json,插件=marketplace.json;词表单一真源 @cospi/core)。
  // 仅在 category: 过滤或交互翻页需要时拉取;拉不到且带 category: 过滤=可行动报错(fail-closed),交互展示降级未分类单页。
  const catCache = new Map<"skills" | "plugins", Map<string, string>>();
  const catMap = async (kind: "skills" | "plugins", required: boolean): Promise<Map<string, string>> => {
    const hit = catCache.get(kind);
    if (hit) return hit;
    let map = new Map<string, string>();
    try {
      if (kind === "skills") {
        const idx = await loadSkillIndex(DEFAULT_SKILLS_URL, 5000);
        map = new Map(idx.skills.map((s) => [s.name, categoryOf(s.category)]));
      } else {
        const m = await listMarketplace({ stateDir, from: process.env.COSPI_MARKETPLACE_URL, limits: { timeoutMs: 5000 } });
        map = new Map((m.plugins as MarketPluginRow[]).map((p) => [p.name, categoryOf(p.category)]));
      }
    } catch (e) {
      if (required) throw new Error(`市场索引拉取失败,无法解析 category: 过滤(拉到索引才能按分类选)——${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
    catCache.set(kind, map);
    return map;
  };
  // category:<词> 展开=契约可选项中同分类者(词表外拒;选项总数不变,只提可达性)。
  const expandSel = async (v: string, kind: "skills" | "plugins", choices: readonly { name: string }[], label: string): Promise<TemplateSelection> => {
    if (v === "none") return "none";
    const toks = splitList(v);
    const cats = toks.some((t) => t.startsWith("category:")) ? await catMap(kind, true) : new Map<string, string>();
    const out: string[] = [];
    for (const tok of toks) {
      const m = /^category:(.+)$/.exec(tok);
      if (!m) {
        out.push(tok);
        continue;
      }
      const want = categoryTokenOf(m[1]);
      if (!isCategory(want) && want !== UNCATEGORIZED) throw new Error(`--${label} category: 词表外: ${m[1]}(词表:${CATEGORY_IDS.join("/")})`);
      const names = choices.filter((c) => (cats.get(c.name) ?? UNCATEGORIZED) === want).map((c) => c.name);
      if (!names.length) throw new Error(`--${label} category:${m[1]} 未命中契约可选项(可选:${choices.map((c) => c.name).join(", ") || "无"})`);
      out.push(...names);
    }
    return out;
  };
  // 交互按分类翻页:非 TTY/无选项不问;分类元数据拉不到=未分类单页降级(展示面不 fail)。
  const askGroupedCats = async (label: string, kind: "skills" | "plugins", choices: readonly { name: string; default?: boolean }[]): Promise<TemplateSelection | undefined> => {
    if (!process.stdin.isTTY || !process.stdout.isTTY || choices.length === 0) return undefined;
    return askGrouped(label, groupByCategory(choices, (c) => catCache.get(kind)?.get(c.name)).map(([title, items]) => ({ title, items })));
  };
  const src = await resolveTemplate(templateSpec, { stateDir });
  let plan: TemplatePlan;
  try {
    const loaded = loadTemplate(src.root);
    const pickNames = (xs?: readonly (string | { name: string })[]): string => (xs ?? []).map((x) => (typeof x === "string" ? x : x.name)).join(",");
    const chAns = flags.channels !== undefined ? splitList(flags.channels) : await askComma("渠道", pickNames(loaded.contract.channelChoices));
    const marketChoices = loaded.contract.marketPlugins ?? [];
    const skillChoices = loaded.contract.skillChoices ?? [];
    plan = planTemplate(loaded, {
      channels: chAns === "none" ? [] : chAns ?? [],
      marketPlugins: flags["market-plugins"] !== undefined ? await expandSel(flags["market-plugins"], "plugins", marketChoices, "market-plugins") : await askGroupedCats("推荐市场插件", "plugins", marketChoices),
      piExt: flags["pi-ext"] !== undefined ? parseSel(flags["pi-ext"]) : await askComma("pi 扩展", pickNames(loaded.contract.piExtensions)),
      skills: flags.skills !== undefined ? await expandSel(flags.skills, "skills", skillChoices, "skills") : await askGroupedCats("skill(拉市场安装)", "skills", skillChoices),
    });
  } finally {
    src.cleanup?.();
  }
  // issue#59:选中 skill 走 skillstore 同一管线(拉源 → 四道闸 → 整目录哈希 → managed 落盘+lock)。
  // 先验后写(fail-closed 零写入),并入 overlay 一起进 git 初始提交(初始提交一致性)。
  const skillOverlay = new Map<string, Buffer>();
  if (plan.skills.length > 0) {
    const skillsUrl = DEFAULT_SKILLS_URL;
    const idx = await loadSkillIndex(skillsUrl);
    const lock: Record<string, unknown> = {};
    for (const n of plan.skills) {
      const e = idx.skills.find((s) => s.name === n);
      if (!e) throw new Error(`--skills 未命中市场:${n}(可选:${idx.skills.map((s) => s.name).join(", ")})`);
      const files = fetchSkillFiles(e, skillsUrl);
      // issue#149:--skills 与 skill install 走同一条安全闸(坏 env 声明=拒装);这里一拒就整次 create 拒绝,不写半套技能树。
      try {
        skillSecurityGates(e, files);
      } catch (e2) {
        console.error(`cospi create: --skills ${n} 拒绝安装(fail-closed,零写入):${String((e2 as Error)?.message ?? e2)}`);
        process.exitCode = 1;
        return;
      }
      const hashes: Record<string, string> = {};
      for (const [rel, bytes] of files) {
        skillOverlay.set(`skills/${n}/${rel}`, bytes);
        hashes[rel] = createHash("sha256").update(bytes).digest("hex");
      }
      lock[n] = { name: n, version: e.version, source: `create:${skillsUrl}`, sha256: e.sha256 || dirHash(files), installedAt: new Date().toISOString(), files: hashes };
    }
    skillOverlay.set("config/skills.lock.json", Buffer.from(JSON.stringify(lock, null, 2) + "\n"));
  }
  const { next, kept } = scaffoldRepo(target, {
    pm,
    install,
    owner: userName,
    coreVersion,
    cliVersion,
    overlay: [...plan.writes, ...skillOverlay].map(([rel, content]) => ({ rel, content })),
    recommendations: { piExtensions: plan.interactiveExt.map((x) => ({ name: x.name, source: x.source, ...(x.note ? { note: x.note } : {}) })) },
    port,
    ...(remote !== undefined ? { remote } : {}),
    ...(targetPlan.merge ? { keepExisting: true } : {}),
  });
  // 真源即种子:config/grants.json(含模板收紧的组隔离基线)全量对齐 DB 派生索引——不再另写常量。
  // issue#162:任意落点都要登记(登记表=跨实例/跨机面的地基,也是插件适配器的检测锚点);缺登记=magpie 永远 Missing。
  registerInstance(target, trimmedSpec);
  const seedDb = openDb(join(target, "cospi.db"));
  importGrantsText(seedDb, readFileSync(join(target, "config", "grants.json"), "utf8"), "config/grants.json");
  seedDb.$client.close();
  // ④ 票面归属(issue#100):默认名即 principal 票面名(#77)——名=归属、token=凭据,二者不冲突。
  const seeded = issueToken(target, { user: userName, scope: "admin", created_by: "local" });
  console.log(`cospi create → ${target}(${pm} 工程,依赖 @cospi/core@${coreVersion} 精确锁版;模板:${src.label})`);
  console.log(`  运行根:${target}(cospi start/doctor 从含 cospi.json 的树解析,子目录内亦同根)`);
  console.log(`  标准树:${MANIFEST_NAME} + 顶层[${TOP_LEVEL_WHITELIST.join(", ")}] + runtime 三区(不进 git)`);
  console.log(`  端口:${port}(gw.json;--port 可改,创建时已过占用探测)`);
  console.log(`  票面:归属 ${userName} ${maskToken(seeded.tokens[0]!)}(principals.json;名=归属、token=凭据(#77);轮换:cospi token rotate --user ${userName})`);
  if (kept.length) console.log(`  合并保留(绝不覆盖,${kept.length} 件):${kept.slice(0, 8).join(", ")}${kept.length > 8 ? " …" : ""}`);
  for (const n of next) console.log(`  · ${n}`);
  // issue#66:可选技能面可见(交互提示与非交互输出都列出来;--skills 按名勾选)。
  if (plan.contract.skillChoices?.length) console.log(`  · 可选技能(--skills 勾选): ${plan.contract.skillChoices.map((s) => s.name).join("/")}`);
  // issue#75 生成期渠道过滤:宿主能力不满足的条目不生成并点名原因(跳过≠失败;长连接=需外部桥接)。
  for (const s of plan.skipped) console.log(`  · 未生成 ${s.name}: ${s.reason}`);
  console.log(`  进仓库:cd ${target} && ${pm} install && cospi start`);
}
