import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileVersion, hasInlineSecrets, isFlatName, type Resource, type ResourceResolver } from "@cospi/core";
import { flatPluginSegment, listPlugins } from "./manager.ts";

/**
 * pi 执行期扩展的声明与派单面(issue#43/#48/#49)。
 *
 * 与插件宿主(PluginHost,跑在 daemon 进程内)是两种东西:扩展本体跑在 **pi 子进程**,
 * 由 pi 自己的加载器编译执行,拿不到 api.*。但"哪些扩展进这一票"由这里统一收口:
 *  ① 手工清单 `<stateDir>/pi-extensions.json`(人工声明/覆盖入口,issue#43);
 *  ② 插件安装元数据 `plugins.json` 条目的 `pi_extensions`(分发落位,issue#49);
 *  ③ 插件运行期 `api.piExtension(...)` 注册(装载即声明,issue#49)。
 * 三处合并去重后进入同一授权(ResourceResolver `use` 闸)与物化管线;没进这一票清单的
 * 就不会被这一票装载。
 *
 * 清单形状(`<stateDir>/pi-extensions.json`,数组;缺失/坏文件 = 一个都不装):
 *   [{ "name": "secret-scrub", "file": "pi-extensions/secret-scrub.ts",
 *      "enabled": true, "aliases": ["worker"] }]
 * - `file` 相对 state 目录解析(与 skills/ 同一落点:都在 state 树内,随 state 目录一起备份迁移);
 *   绝对路径原样用。
 * - `aliases` 缺省 = 所有 worker alias 都装;给了就只在这些 alias 上装。
 * - 名字必须过扁平合法名校验(共用 core 的 isFlatName):`/`、`\`、`..`、空名一律拒——
 *   坏条目跳过并留可读告警,不抛异常(issue#48:手滑一个笔误不该拖垮整票)。
 */
export interface PiExtensionEntry {
  name: string;
  file: string;
  enabled?: boolean;
  aliases?: string[];
}

/** 交给内核的落位引用:名字 = 落位文件名(插件声明已带命名空间前缀),file = 解析后的绝对路径。 */
export interface PiExtensionRef {
  name: string;
  file: string;
}

/** 插件声明面的扩展定义(`api.piExtension(def)` 与市场元数据共用形状)。 */
export interface PiExtensionDef {
  /** 扁平声明名(^[a-z0-9][a-z0-9._-]{0,63}$)。 */
  name: string;
  /** 源 .ts 路径(插件声明:相对插件目录或 stateDir;手工清单:相对 stateDir 或绝对)。 */
  file: string;
  /** 限定生效的 worker alias;缺省 = 全部。 */
  aliases?: string[];
  /** 计划段(planPhase)是否允许装载,默认 false。 */
  readOnlySafe?: boolean;
  /** true = 物化/装载失败时整票 fail-closed 中止(issue#49)。 */
  required?: boolean;
  /** 非敏感配置(落盘前过密钥检查,明文凭据一律拒写)。 */
  config?: Record<string, unknown>;
}

/** collect 的运行期入参(present 由 collect 现算;enabled 缺省 = 启用)。 */
export interface PiExtensionDeclInput extends PiExtensionDef {
  /** 落位名(命名空间后):插件声明 `<插件段>__<声明名>`,手工清单 = 声明名本身。 */
  qualifiedName: string;
  /** 来源:"manual"(pi-extensions.json)/ "plugin:<插件名>"。 */
  source: string;
  /** 解析后的绝对源文件路径。 */
  file: string;
  /** enabled=false 只留在诊断面,永远不进物化集;缺省 = 启用。 */
  enabled?: boolean;
}

/** 合并后的声明:带存在性(诊断面/派单面共用)。 */
export interface PiExtensionDecl extends PiExtensionDeclInput {
  /** 源文件当前是否存在(present=false 要看得见,不能静默少装)。 */
  present: boolean;
  enabled: boolean;
}

/** 三处声明合并后的完整声明集(manual > 运行期 > 安装元数据,同名覆盖)。 */
export interface PiExtensionCollection {
  decls: PiExtensionDecl[];
  /** 坏条目/覆盖/跳过的可读告警(不抛异常)。 */
  warnings: string[];
}

/** 手工清单:坏条目(非对象/字段类型不对)过滤掉并告警;名字不合法的保留在名单里(坏条目要看得见)。 */
function readManifest(stateDir: string): { entries: PiExtensionEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(stateDir, "pi-extensions.json"), "utf8"));
  } catch {
    return { entries: [], warnings }; // 没配 = 一个都不装(默认关),和 skills/MCP 面同一口径
  }
  if (!Array.isArray(raw)) return { entries: [], warnings: [...warnings, "pi-extensions.json 不是数组,按空清单处理"] };
  const entries: PiExtensionEntry[] = [];
  raw.forEach((e, i) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      warnings.push(`pi-extensions.json 第 ${i + 1} 条不是对象,跳过`);
      return;
    }
    const rec = e as Record<string, unknown>;
    if (typeof rec.name !== "string" || typeof rec.file !== "string") {
      warnings.push(`pi-extensions.json 第 ${i + 1} 条缺 name/file 字段(须为字符串),跳过`);
      return;
    }
    entries.push({
      name: rec.name,
      file: rec.file,
      ...(typeof rec.enabled === "boolean" ? { enabled: rec.enabled } : {}),
      ...(Array.isArray(rec.aliases) ? { aliases: rec.aliases.filter((a): a is string => typeof a === "string") } : {}),
    });
  });
  return { entries, warnings };
}

/** 手工条目 → 绝对源路径(file 相对 state 目录解析;绝对路径原样用)。 */
function resolveEntryFile(stateDir: string, file: string): string {
  return isAbsolute(file) ? file : join(stateDir, file);
}

/** 名单 + 存在性:给 `cospi doctor` 与面板用,坏条目要看得见,不能静默少装。 */
export function listPiExtensions(stateDir: string): (PiExtensionEntry & { present: boolean; path: string })[] {
  return readManifest(stateDir).entries.map((e) => {
    const path = resolveEntryFile(stateDir, e.file);
    return { ...e, path, present: existsSync(path) };
  });
}

/**
 * 这一票要装哪些扩展(手工清单旧面,按 alias 过滤)。源文件读不出来的条目**跳过而不是报错**——
 * 清单是人的声明,不是事实;把"文件不在"变成整票失败,等于让人手滑一个笔误就废掉一票。
 * (fail-closed 在派单闸:required 扩展物化/预检不过即中止该票,见 gatePiExtensionLaunch。)
 */
export function piExtensionsFor(stateDir: string, alias: string): PiExtensionRef[] {
  const out: PiExtensionRef[] = [];
  for (const e of listPiExtensions(stateDir)) {
    if (e.enabled === false) continue;
    if (e.aliases && !e.aliases.includes(alias)) continue;
    if (!isFlatName(e.name) || !e.present) continue;
    out.push({ name: e.name, file: e.path });
  }
  return out;
}

/** 插件声明的扩展落位名(issue#49 命名空间):`<插件段>__<声明名>`,防跨插件同名覆盖。 */
export function qualifyExtName(plugin: string, name: string): string {
  return `${flatPluginSegment(plugin)}__${name}`;
}

/** 合并声明 → catalog 资源(`pi_ext:<qualified_name>`,issue#49 授权闸按此 id 判 `use`)。 */
export function piExtensionCatalog(decls: PiExtensionDecl[]): Resource[] {
  return decls.map((d) => ({
    id: d.qualifiedName, // syncCatalog 合成 `<type>:<id>` → `pi_ext:<qualified_name>`
    type: "pi_ext",
    path: d.file,
    title: d.name,
    version: fileVersion(d.file),
  }));
}

/**
 * 三处声明合并:手工清单(覆盖入口)> 插件运行期注册 > 插件安装元数据。
 * 插件面只认 enabled 且声明了 `"pi_extension"` 权限的条目(安装/装载闸,issue#49);
 * 禁用/卸载插件 → 其声明自然不再进集合(联动停用)。
 */
export function collectPiExtensions(stateDir: string, opts: { runtime?: PiExtensionDeclInput[] } = {}): PiExtensionCollection {
  const manifest = readManifest(stateDir); // 读一次:坏条目告警要进诊断面,不能静默丢
  const warnings: string[] = [...manifest.warnings];
  const byName = new Map<string, PiExtensionDecl>();

  const put = (input: PiExtensionDeclInput, enabled: boolean): void => {
    const present = existsSync(input.file);
    byName.set(input.qualifiedName, { ...input, present, enabled });
  };

  // ② 插件安装元数据(plugins.json 条目 pi_extensions;file 相对 stateDir)
  for (const p of listPlugins(stateDir)) {
    if (!p.enabled) continue;
    if (!(p.permissions ?? []).includes("pi_extension")) continue;
    for (const meta of p.pi_extensions ?? []) {
      const plugin = p.name ?? "plugin";
      if (!isFlatName(meta.name)) {
        warnings.push(`插件 ${plugin} 的 pi 扩展名不合法(${JSON.stringify(meta.name)}),跳过`);
        continue;
      }
      // issue#51:元数据 file 只认 stateDir 相对路径——`..`、反斜杠穿越与绝对路径(含盘符)一律拒。
      const clean = typeof meta.file === "string" ? meta.file.split("\\").join("/") : "";
      if (!clean || clean.includes("..") || clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) {
        warnings.push(`插件 ${plugin} 的 pi 扩展 ${meta.name} file 路径不合法(禁 ..、反斜杠穿越与绝对路径),跳过`);
        continue;
      }
      put(
        { name: meta.name, qualifiedName: qualifyExtName(plugin, meta.name), source: `plugin:${plugin}`, file: resolveEntryFile(stateDir, meta.file) },
        true,
      );
    }
  }

  // ③ 插件运行期注册(PluginHost api.piExtension;声明即启用)
  for (const d of opts.runtime ?? []) put(d, true);

  // ① 手工清单(覆盖入口:同 qualifiedName 以人工为准)
  for (const e of manifest.entries) {
    if (!isFlatName(e.name)) {
      warnings.push(`pi-extensions.json 条目名不合法(${JSON.stringify(e.name)}),跳过`);
      continue;
    }
    const file = resolveEntryFile(stateDir, e.file);
    put(
      {
        name: e.name,
        qualifiedName: e.name,
        source: "manual",
        file,
        ...(e.aliases ? { aliases: e.aliases } : {}),
      },
      e.enabled !== false,
    );
    if (!existsSync(file)) warnings.push(`pi-extensions.json 条目 ${e.name} 源文件缺失(present=false):${file}`);
  }

  return { decls: [...byName.values()], warnings };
}

/** 派单期问题条目:required 的进阻塞面,其余记告警。 */
export interface PiExtensionIssue {
  name: string;
  source: string;
  reason: string;
  required: boolean;
}

export interface PiExtensionPlan {
  /** 物化集(qualified 落位名 + 源绝对路径)。 */
  refs: PiExtensionRef[];
  /** 每票配置注入面(qualifiedName → 非敏感 config;密钥检查不过的整条拒写)。 */
  config: Record<string, Record<string, unknown>>;
  /** 物化/校验类失败(缺文件、配置泄密等);required 的是阻塞项。 */
  failures: PiExtensionIssue[];
  /** 策略性跳过(未获 use 授权/计划段收窄/停用)的可读说明。 */
  notes: string[];
}

export interface PiExtensionPlanOpts {
  stateDir: string;
  alias: string;
  person?: string | null;
  /** `pi_ext:<qualified_name>` 的逐票 `use` 闸(与 skills/mcpServers 同一套授权)。 */
  resolver?: ResourceResolver;
  /** 计划段(dryrun plan/awaiting):只放行 readOnlySafe 扩展,其余物理不物化。 */
  planPhase?: boolean;
  decls?: PiExtensionDeclInput[];
  /** 额外密钥面检查(如引擎 vault 的 findSecretLeaks);缺省只过 hasInlineSecrets。 */
  leaks?: (config: unknown) => boolean;
}

/**
 * 逐票物化计划:声明 → (alias/启用/存在性) → `use` 闸 → 计划段收窄 → 密钥检查。
 * 授权拒绝与计划段收窄是策略性跳过(记 note,不计失败);required 扩展缺文件/校验不过
 * 进 failures(派单闸据此 fail-closed,issue#49)。
 */
export function planPiExtensions(opts: PiExtensionPlanOpts): PiExtensionPlan {
  const { decls } = opts.decls ? { decls: opts.decls } : collectPiExtensions(opts.stateDir);
  const plan: PiExtensionPlan = { refs: [], config: {}, failures: [], notes: [] };
  for (const d of decls) {
    if (d.enabled === false) {
      plan.notes.push(`${d.qualifiedName}: 已停用,不物化(${d.source})`);
      continue;
    }
    if (d.aliases && !d.aliases.includes(opts.alias)) {
      plan.notes.push(`${d.qualifiedName}: 不在目标 alias(${d.aliases.join(",")}),不物化`);
      continue;
    }
    if (!existsSync(d.file)) { // 存在性现算:不信任采集时刻的快照
      plan.failures.push({ name: d.qualifiedName, source: d.source, reason: `源文件缺失:${d.file}`, required: d.required === true });
      continue;
    }
    if (opts.resolver && !opts.resolver.can(opts.person ?? null, `pi_ext:${d.qualifiedName}`, "use")) {
      // 授权拒绝 ≠ 物化失败:required 的授权面归 grant 管理,派单期不反复报警,但绝不静默(记 note)。
      plan.notes.push(`${d.qualifiedName}: 未获 use 授权(pi_ext:${d.qualifiedName}),不物化`);
      continue;
    }
    if (opts.planPhase && d.readOnlySafe !== true) {
      plan.notes.push(`${d.qualifiedName}: 计划段只放行 readOnlySafe,不物化`);
      continue;
    }
    if (d.config !== undefined) {
      if (hasInlineSecrets(d.config) || opts.leaks?.(d.config)) {
        plan.failures.push({ name: d.qualifiedName, source: d.source, reason: "config 含明文密钥,拒绝写入 cospi-ext-config.json", required: d.required === true });
        continue;
      }
      if (Object.keys(d.config).length > 0) plan.config[d.qualifiedName] = d.config;
    }
    plan.refs.push({ name: d.qualifiedName, file: d.file });
  }
  return plan;
}

/**
 * 预检子进程环境白名单(issue#51 P1):daemon 会把 env_kv 注入 process.env,预检面绝不继承——
 * 第三方 required 扩展的顶层代码在预检期读不到任何密钥(与 Supervisor pickWorkerEnv 同一条红线)。
 */
const PREFLIGHT_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "NODE_PATH", "SystemRoot", "ComSpec"] as const;

/**
 * 装载预检(required 扩展,issue#49 fail-closed):子进程里真 import 一次——语法坏/装载抛错/
 * 无 default 导出都算不过。子进程隔离:扩展顶层代码绝不在 daemon 进程内执行;环境按白名单
 * 最小下发(issue#51),脚本能稳定校验标准 TS 扩展入口(node 类型剥离装载)。
 * 返回错误串;null = 通过。
 */
export async function preflightPiExtension(file: string): Promise<string | null> {
  const script = `import(${JSON.stringify(pathToFileURL(file).href)}).then(
    (m) => { if (typeof m.default !== "function") { console.error("no default export (want ExtensionFactory)"); process.exit(2); } },
    (e) => { console.error(String((e && e.message) || e)); process.exit(1); },
  );`;
  const env: Record<string, string> = {};
  for (const k of PREFLIGHT_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  const r = spawnSync(process.execPath, ["-e", script], { timeout: 20_000, encoding: "utf8", env });
  if (r.status === 0) return null;
  return (r.stderr || r.stdout || `预检失败(exit ${r.status})`).trim().split("\n").slice(-1)[0] ?? `预检失败(exit ${r.status})`;
}

/** 派单闸消费的引擎面(结构型,Engine 满足)。 */
export interface PiExtLaunchEngine {
  emit(type: string, subject: string, data?: unknown): void;
  finishAssignment(assignmentId: string, ok: boolean, data?: { error?: string }): void;
}

export interface PiExtLaunchOpts extends PiExtensionPlanOpts {
  assignmentId: string;
  ticketId: string;
}

/**
 * 派单前置闸(issue#49):plan → required 扩展装载预检 → fail-closed。
 * required 扩展物化/预检不过:发 `assignment.pi_ext_failed` 并中止该票(绝不静默降级裸跑);
 * 非 required 失败:发 `assignment.pi_ext_warning` 告警,不阻塞普通工单。
 */
export async function gatePiExtensionLaunch(
  engine: PiExtLaunchEngine,
  opts: PiExtLaunchOpts,
): Promise<{ ok: boolean; refs: PiExtensionRef[]; config: Record<string, Record<string, unknown>> }> {
  const decls = opts.decls ?? collectPiExtensions(opts.stateDir).decls;
  const plan = planPiExtensions({ ...opts, decls });
  const preflightFails: PiExtensionIssue[] = [];
  for (const ref of plan.refs) {
    // 预检只跑 required 扩展(每票子进程成本有界);非 required 失败在预检期不设卡。
    const decl = decls.find((d) => d.qualifiedName === ref.name);
    if (!decl || decl.required !== true) continue;
    const err = await preflightPiExtension(ref.file);
    if (err) preflightFails.push({ name: ref.name, source: decl.source, reason: `装载预检失败:${err}`, required: true });
  }
  const refs = plan.refs.filter((r) => !preflightFails.some((f) => f.name === r.name));
  for (const f of preflightFails) delete plan.config[f.name];
  const failures = [...plan.failures, ...preflightFails];
  const subject = `assignment:${opts.assignmentId}`;

  for (const n of plan.notes) console.log(`pi-ext: ${n}`);
  const soft = failures.filter((f) => !f.required);
  if (soft.length > 0) {
    engine.emit("assignment.pi_ext_warning", subject, {
      ticket: opts.ticketId,
      failed: soft.map((f) => ({ name: f.name, source: f.source, reason: f.reason })),
    });
    for (const f of soft) console.warn(`pi-ext: ${f.name}(${f.source}) 失败不阻塞:${f.reason}`);
  }
  const blocking = failures.filter((f) => f.required);
  if (blocking.length > 0) {
    const error = `required pi extension failed: ${blocking.map((f) => `${f.name}(${f.reason})`).join("; ")}`;
    engine.emit("assignment.pi_ext_failed", subject, {
      ticket: opts.ticketId,
      failed: blocking.map((f) => ({ name: f.name, source: f.source, reason: f.reason })),
    });
    engine.finishAssignment(opts.assignmentId, false, { error });
    return { ok: false, refs: [], config: {} };
  }
  return { ok: true, refs, config: plan.config };
}
