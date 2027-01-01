// issue#64:固化函数资产层(functions/<name>/,Git 为唯一真源)——清单契约、安全硬闸、
// 资源登记(fn:<name>)与执行记账。零厂商名:Runner 后端只经结构化 RunnerLike 注入。
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { Engine } from "./engine.ts";
import type { Resource } from "./catalog.ts";
import * as schema from "./schema.ts";
import { isFlatName } from "./paths.ts";
import { findSecretText, hasInlineSecrets, isSensitivePath } from "./secrets.ts";
import { formatTrigger, TRIGGER_NO_IDENTITY } from "./trigger.ts";

/** function.json 清单契约(issue#64):声明式能力白名单 + 资源上限,越界一律 fail-closed。 */
export interface FunctionManifest {
  name: string;
  version: string;
  /** 入口文件(相对 functions/<name>/,禁 .. 与绝对路径)。 */
  entry: string;
  runtime: string;
  /** 目标 Runner 名;缺省走默认 Runner。 */
  runner?: string;
  description?: string;
  inputSchema?: unknown;
  /** 出站 host 白名单(默认空=零外呼;host 或 host:port,不含 scheme/路径)。 */
  allowHosts?: string[];
  timeoutMs: number;
  maxArtifactBytes: number;
  triggers?: { cron?: string; event?: string }[];
}

export interface FnRunResult {
  ok: boolean;
  output?: string;
  logs?: string[];
  error?: string;
}

/** 平台中立 Runner 结构面(与 @cospi/plugin 的 ExecProvider 同形;core 不引包)。 */
export interface RunnerLike {
  name: string;
  capabilities?: ("ephemeral" | "deployed")[];
  health(): Promise<{ ok: boolean; detail?: string }>;
  run(input: { code: string; args?: unknown; timeoutMs?: number }): Promise<FnRunResult>;
  deploy?(fn: { name: string; version: string; entry: string; runtime: string; description?: string; inputSchema?: unknown; allowHosts?: string[]; timeoutMs: number; maxArtifactBytes: number; code: string }): Promise<{ id: string; version: string; endpoint?: string }>;
  invoke?(name: string, args: unknown, opts?: { timeoutMs?: number }): Promise<FnRunResult>;
  remove?(name: string): Promise<void>;
}

export interface FunctionAsset {
  name: string;
  dir: string;
  manifest: FunctionManifest;
  /** 入口源码(部署/ephemeral 执行负载)。 */
  code: string;
  /** 违规清单:任一非空=禁部署/禁调用(fail-closed),只读展示用。 */
  issues: string[];
}

const HOST_RE = /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/i;
const MAX_TIMEOUT_MS = 600_000;
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 单函数装载 + 安全硬闸(issue#64:明文密钥/越界/形制/上限,违规只记 issues 不抛)。 */
export function loadFunction(dir: string): FunctionAsset | null {
  const name = dir.split("/").pop() ?? dir;
  const issues: string[] = [];
  const manifestPath = join(dir, "function.json");
  if (!existsSync(manifestPath)) return null;
  const rawText = readFileSync(manifestPath, "utf8");
  let raw: Record<string, unknown> | null = null;
  try {
    raw = asRecord(JSON.parse(rawText));
  } catch {
    issues.push("function.json 不是合法 JSON");
  }
  if (!raw) return null;
  const m = raw as unknown as FunctionManifest;
  if (!isFlatName(m.name) || m.name !== name) issues.push(`清单 name 须为扁平名且与目录一致(${name})`);
  if (typeof m.version !== "string" || !m.version) issues.push("缺 version");
  if (typeof m.runtime !== "string" || !m.runtime) issues.push("缺 runtime");
  const entry = typeof m.entry === "string" ? m.entry : "";
  const entryClean = entry.split("\\").join("/");
  if (!entryClean || entryClean.includes("..") || isAbsolute(entryClean) || entryClean.startsWith("/")) issues.push(`entry 不合法(禁 .. 与绝对路径): ${entry}`);
  if (typeof m.timeoutMs !== "number" || m.timeoutMs <= 0 || m.timeoutMs > MAX_TIMEOUT_MS) issues.push(`timeoutMs 须为 1..${MAX_TIMEOUT_MS}`);
  if (typeof m.maxArtifactBytes !== "number" || m.maxArtifactBytes <= 0 || m.maxArtifactBytes > MAX_ARTIFACT_BYTES) issues.push(`maxArtifactBytes 须为 1..${MAX_ARTIFACT_BYTES}`);
  const hosts = m.allowHosts ?? [];
  if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== "string" || !HOST_RE.test(h))) issues.push("allowHosts 非法(仅 host 或 host:port,默认空=零外呼)");
  // 明文密钥面:清单文本 + 入口源码一律扫;含即拒(凭据永不进沙箱)。
  if (findSecretText(rawText).length > 0 || hasInlineSecrets(raw)) issues.push("function.json 含明文密钥(必须 env: 引用或宿主代办)");
  let code = "";
  const entryPath = entryClean ? resolve(dir, entryClean) : "";
  // issue#65:软链即违规 + 真实路径必须留在函数目录内(逃逸面收口)。
  const entrySymlink = entryClean && existsSync(entryPath) ? lstatSync(entryPath).isSymbolicLink() : false;
  const entryReal = entryClean && existsSync(entryPath) ? realpathSync(entryPath) : "";
  const rootReal = realpathSync(dir);
  if (entryClean && (!entryPath.startsWith(resolve(dir)) || !existsSync(entryPath) || entrySymlink || !(entryReal === rootReal || entryReal.startsWith(rootReal + sep)))) {
    issues.push(`entry 文件缺失/软链/越出函数目录: ${entry}`);
  } else if (entryClean) {
    code = readFileSync(entryPath, "utf8");
    if (findSecretText(code).length > 0) issues.push("入口代码含明文密钥(凭据永不进沙箱)");
    if (typeof m.maxArtifactBytes === "number" && Buffer.byteLength(code, "utf8") > m.maxArtifactBytes) issues.push("入口代码超 maxArtifactBytes(UTF-8 字节口径)");
  }
  // 目录内敏感文件名与总制品上限。
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isSymbolicLink()) {
      // issue#65:函数资产禁软链(指向目录外即逃逸面)。
      issues.push(`符号链接不入函数资产(逃逸面): ${e.name}`);
      continue;
    }
    if (!e.isFile()) continue;
    const rel = e.parentPath === dir ? e.name : `${e.parentPath.slice(dir.length + 1)}/${e.name}`;
    if (isSensitivePath(rel)) issues.push(`敏感文件不入函数资产: ${rel}`);
    if (typeof m.maxArtifactBytes === "number" && statSync(join(e.parentPath, e.name)).size > m.maxArtifactBytes) issues.push(`文件超 maxArtifactBytes: ${rel}`);
  }
  return { name, dir, manifest: m, code, issues };
}

/** functions/ 全量扫描(坏条目只记 issues 不抛;资源登记取 issues 空的)。 */
export function listFunctions(stateDir: string): FunctionAsset[] {
  const root = join(stateDir, "functions");
  if (!existsSync(root)) return [];
  const out: FunctionAsset[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const asset = loadFunction(join(root, e.name));
    if (asset) out.push(asset);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** fn:<name> 一等资源(进 ResourceCatalog/权限闸;违规函数不登记=不可授权不可调用)。 */
export function fnResources(assets: FunctionAsset[]): Resource[] {
  return assets
    .filter((a) => a.issues.length === 0)
    .map((a) => ({ id: a.name, type: "fn", path: `functions/${a.name}/function.json`, title: a.manifest.description ?? `function ${a.name}` }));
}

/** 授权面(与 ResourceResolver.can 同形;core 不依赖 grants 具体实现)。 */
export interface FnAuthorizer {
  can(person: string | null, resource: string, action: string): boolean;
}

function pickRunner(runners: RunnerLike[], want: string | undefined, cap: "ephemeral" | "deployed"): { runner?: RunnerLike; error?: string } {
  const byName = want ? runners.find((r) => r.name === want) : undefined;
  const err = (m: string) => ({ error: m });
  if (want && !byName) return err(`runner 未注册: ${want}(可选:${runners.map((r) => r.name).join(", ")})`);
  const r = byName ?? runners.find((x) => (x.capabilities ?? ["ephemeral"]).includes(cap));
  if (!r) return err(`无可用 runner(能力 ${cap});可选:${runners.map((x) => x.name).join(", ") || "空"}`);
  if (!(r.capabilities ?? ["ephemeral"]).includes(cap)) return err(`runner ${r.name} 未声明能力 ${cap}`);
  return { runner: r };
}

function loadRunnable(stateDir: string, name: string): { asset?: FunctionAsset; error?: string } {
  const asset = listFunctions(stateDir).find((a) => a.name === name);
  if (!asset) return { error: `函数不存在: ${name}` };
  if (asset.issues.length > 0) return { error: `函数违规禁用(fail-closed): ${asset.issues.join(";")}` };
  return { asset };
}

/**
 * issue#64:fn 运行闸(ephemeral/按名调用共用)——授权(use)→ 形制/安全 → Runner 能力 → 执行 → 记账。
 * 未授权、违规、能力缺失一律 fail-closed,不落到任何 Runner。
 */
export async function runFunction(
  engine: Engine,
  runners: RunnerLike[],
  opts: { name: string; args?: unknown; person?: string | null; resolver?: FnAuthorizer; source?: string; timeoutMs?: number; invoke?: boolean; runner?: string },
): Promise<FnRunResult & { runner?: string }> {
  const source = opts.source ?? opts.person ?? "local";
  const { asset, error } = loadRunnable(engine.stateDir, opts.name);
  if (!asset) return { ok: false, error: error ?? "" };
  if (opts.resolver && !opts.resolver.can(opts.person ?? null, `fn:${opts.name}`, "use")) {
    return { ok: false, error: `fn:${opts.name} 未授权(use 闸拒绝)` };
  }
  // issue#65:显式 opts.runner(--runner) 优先于 manifest.runner(pickRunner 对指名未注册 fail-closed)。
  const { runner, error: rErr } = pickRunner(runners, opts.runner ?? asset.manifest.runner, opts.invoke ? "deployed" : "ephemeral");
  if (!runner) return { ok: false, error: rErr ?? "" };
  const t0 = Date.now();
  let result: FnRunResult;
  try {
    if (opts.invoke) {
      if (!runner.invoke) return { ok: false, error: `runner ${runner.name} 无 invoke(deployed 未实现)` };
      result = await runner.invoke(opts.name, opts.args, { timeoutMs: opts.timeoutMs ?? asset.manifest.timeoutMs });
    } else {
      result = await runner.run({ code: asset.code, args: opts.args, timeoutMs: opts.timeoutMs ?? asset.manifest.timeoutMs });
    }
  } catch (e) {
    result = { ok: false, error: String((e as Error).message ?? e) };
  }
  recordFnRun(engine, { name: opts.name, runner: runner.name, source, ok: result.ok, ms: Date.now() - t0, ...(result.error ? { error: result.error } : {}) });
  return { ...result, runner: runner.name };
}

/** issue#64:部署固化函数(安全硬闸先行;deploy 能力缺失 fail-closed)。 */
export async function deployFunction(
  engine: Engine,
  runners: RunnerLike[],
  opts: { name: string; runner?: string; source?: string },
): Promise<{ ok: boolean; id?: string; version?: string; endpoint?: string; error?: string }> {
  const { asset, error } = loadRunnable(engine.stateDir, opts.name);
  if (!asset) return { ok: false, error: error ?? "" };
  const { runner, error: rErr } = pickRunner(runners, opts.runner ?? asset.manifest.runner, "deployed");
  if (!runner?.deploy) return { ok: false, error: rErr ?? `runner 无 deploy 能力` };
  const m = asset.manifest;
  try {
    const r = await runner.deploy({ name: m.name, version: m.version, entry: m.entry, runtime: m.runtime, ...(m.description ? { description: m.description } : {}), ...(m.inputSchema !== undefined ? { inputSchema: m.inputSchema } : {}), allowHosts: m.allowHosts ?? [], timeoutMs: m.timeoutMs, maxArtifactBytes: m.maxArtifactBytes, code: asset.code });
    engine.emit("fn.deployed", `fn:${m.name}`, { runner: runner.name, version: m.version, source: opts.source ?? "local" });
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, error: String((e as Error).message ?? e) };
  }
}

/** issue#64:下线清理(可选能力;缺失即报错不装死)。 */
export async function removeFunction(engine: Engine, runners: RunnerLike[], opts: { name: string; runner?: string }): Promise<{ ok: boolean; error?: string }> {
  const { runner, error } = pickRunner(runners, opts.runner, "deployed");
  if (!runner?.remove) return { ok: false, error: error ?? `runner 无 remove 能力` };
  await runner.remove(opts.name);
  engine.emit("fn.removed", `fn:${opts.name}`, { runner: runner.name });
  return { ok: true };
}

/**
 * issue#64:执行记账回流——无论落在哪个 Runner 后端,耗时/状态/错误/来源统一进
 * usage_ledger(transport=runner)与 domain_events,复用既有面板与告警。
 */
export function recordFnRun(
  engine: Engine,
  rec: { name: string; runner: string; source: string; ok: boolean; ms: number; error?: string },
): void {
  const ts = new Date().toISOString();
  engine.db.insert(schema.usageLedger).values({
    gw_request_id: `fn:${rec.name}:${ts}:${rec.source}`,
    ts,
    // #348⑥:走 formatTrigger —— 手工拼 `@${nodeId}/runner/anonymous` 在 nodeId 空时写出 `@/runner/anonymous`,parseTrigger 回 null ⇒ 哨兵失效。formatTrigger 空 instance 落 `local`。
    trigger: formatTrigger({ instance: engine.nodeId, lane: "runner", identity: TRIGGER_NO_IDENTITY }), // issue#321: fn/runner 调用无身份⇒identity 段恒 anonymous(源名不进身份段,否则 knownUsers 泄露检测静默失效);transport 列仍记 runner
    consumer: null,
    purpose: "function",
    ticket: "",
    assignment: "",
    provider: rec.runner,
    model_id: `fn:${rec.name}`,
    model_class: "s",
    tokens_in: 0,
    tokens_out: 0,
    cache_read: 0,
    reasoning: 0,
    transport: "runner",
    status: rec.ok ? "ok" : "error",
    latency_ms: rec.ms,
    http_status: rec.ok ? 200 : 500,
    cost: 0,
  }).run();
  engine.emit(rec.ok ? "fn.executed" : "fn.failed", `fn:${rec.name}`, {
    runner: rec.runner,
    source: rec.source,
    ms: rec.ms,
    error: rec.error ?? null,
  });
}
