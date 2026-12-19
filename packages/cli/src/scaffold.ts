// cospi create 的仓库脚手架:生成一个「数字员工仓库」——工程化目录(package.json 装 @cospi/core、
// scripts 走 @cospi/cli 启动)+ 资产标准树(manifest 白名单)+ runtime 三区 + git(写后 commit=CAS)。
// 包管理器:交互式问(npm/pnpm/yarn/bun);非 TTY 或带 --pm 时按给定值,不安装只留下一步指引。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { ensureGwConfig } from "@cospi/modelgw";
import { ensureRuntime, writeAtomic, PathGuard } from "@cospi/core";
import { MANIFEST_NAME, TOP_LEVEL_WHITELIST, buildManifest, type CreateManifest } from "./manifest.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export const PACKAGE_MANAGERS: PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

/** issue#157(方案 B):不再写 `*→*` 通配种子(事实全开,含匿名/冒名)——create 默认 deny + **owner 白名单**一行
 *  `person:<owner> → *` use;per-person/peer 要 `cospi grant` 或邀请码显式给;撤销即收紧。无 owner=不写授权(全拒)。 */
export const ownerGrant = (owner: string) => ({
  subject: `person:${owner}`,
  resource_id: "*",
  level: "use" as const,
  note: "create 默认 owner 白名单(issue#157:默认 deny,撤销即收紧)",
});

/** issue#21(c) pre-commit 审计 hook 主体:跑 cospi audit(纯读);工具未装=引导态跳过但出声,绝不假 clean。 */
export const PRE_COMMIT_HOOK = [
  "#!/bin/sh",
  "# issue#21:授权/资源真源审计(纯读,随 @cospi/cli 交付)——悬空授权 / 暂存删资源 / 缺真源清单即拦提交。",
  'root="$(dirname "$0")/.."',
  "audit() {",
  '  out="$("$@" 2>&1)"; rc=$?',
  "  case \"$out\" in",
  '    usage:*) echo "grant-audit: SKIPPED — cospi 版本过旧(无 audit 子命令),请升级 @cospi/cli;本次提交放行但未受审计" >&2; exit 0 ;;',
  "  esac",
  '  printf "%s\\n" "$out"',
  "  exit $rc",
  "}",
  'if [ -x "$root/node_modules/.bin/cospi" ]; then audit "$root/node_modules/.bin/cospi" audit; fi',
  "if command -v cospi >/dev/null 2>&1; then audit cospi audit; fi",
  'echo "grant-audit: SKIPPED — cospi audit 未安装(引导态跳过,pm install 后提交即受审计;审计跑起来后缺清单照样报错)" >&2',
  "exit 0",
  "",
].join("\n");

/** issue#32:受管内置文件基线账(rel → 上次由 create 写入的内容 sha256)。现文件 hash 与基线不符=用户改写,升级/重复落盘一律保留(M16 hash 保护语义)。 */
export const MANAGED_RECORD = "config/managed.json";

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** issue#100 ⑥:soul.md 个性段(用户区)标记。公共段可随升级换新;标记区间归用户,重放绝不覆盖。 */
export const PERSONA_MARK_START = "<!-- cospi:persona:start -->";
export const PERSONA_MARK_END = "<!-- cospi:persona:end -->";

/** 个性段区间(标记对齐全长才认;缺标记=整文件按公共段处理,hash 保护照旧兜底)。 */
function personaSpan(text: string): { begin: number; end: number } | null {
  const begin = text.indexOf(PERSONA_MARK_START);
  if (begin < 0) return null;
  const tail = text.indexOf(PERSONA_MARK_END, begin + PERSONA_MARK_START.length);
  if (tail < 0) return null;
  return { begin, end: tail + PERSONA_MARK_END.length };
}

/** 受管 hash 归一:soul.md 的个性段内容不入 hash——改个性段≠改公共段,升级照常换公共段。 */
function normalizeManaged(rel: string, buf: Buffer): Buffer {
  if (rel !== "soul.md") return buf;
  const text = buf.toString("utf8");
  const span = personaSpan(text);
  return span ? Buffer.from(text.slice(0, span.begin) + PERSONA_MARK_START + PERSONA_MARK_END + text.slice(span.end), "utf8") : buf;
}

/** 换新公共段时把现文件的个性段原样缝回(用户区绝不覆盖)。 */
function carryPersona(rel: string, next: Buffer, current: Buffer): Buffer {
  if (rel !== "soul.md") return next;
  const cur = current.toString("utf8");
  const nxt = next.toString("utf8");
  const curSpan = personaSpan(cur);
  const nextSpan = personaSpan(nxt);
  if (!curSpan || !nextSpan) return next;
  return Buffer.from(nxt.slice(0, nextSpan.begin) + cur.slice(curSpan.begin, curSpan.end) + nxt.slice(nextSpan.end), "utf8");
}

/** 内置模板根:源码布局(packages/cli/templates)优先,发包布局(builtin/templates,stage-builtin 暂存)兜底。 */
export function templateRoot(): string {
  for (const r of [join(import.meta.dirname, "..", "templates"), join(import.meta.dirname, "..", "builtin", "templates")]) {
    if (existsSync(r)) return r;
  }
  throw new Error("内置模板缺失(packages/cli/templates 与 builtin/templates 均不在):@cospi/cli 安装损坏,拒绝生成半套仓库");
}

/** 随包内置插件名(issue#50 模板面消费:渠道/插件选中项有内置 .ts 才走 @cospi/<名>,否则按市场条目预登记)。 */
export function builtinPluginNames(): Set<string> {
  const names = new Set<string>();
  const roots = [join(import.meta.dirname, "..", "builtin"), join(import.meta.dirname, "..", "..", "plugins")];
  for (const r of roots) {
    if (!existsSync(r)) continue;
    for (const f of readdirSync(r)) if (f.endsWith(".ts")) names.add(f.slice(0, -3));
  }
  return names;
}

/** 受管内置文件清单:开发基座模板(soul.md、AGENTS.md、skills/×3、config/mcp.json、config/routes.json)+ 随包内置插件(→ 标准树 plugins/)。 */
function builtinManagedFiles(): { rel: string; src: string }[] {
  const root = templateRoot();
  const files = [
    { rel: "soul.md", src: join(root, "soul.md") },
    { rel: "AGENTS.md", src: join(root, "AGENTS.md") },
    { rel: "skills/plugin-dev.md", src: join(root, "skills", "plugin-dev.md") },
    { rel: "skills/hook-workflow-dev.md", src: join(root, "skills", "hook-workflow-dev.md") },
    { rel: "skills/evolve-workflow.md", src: join(root, "skills", "evolve-workflow.md") },
    { rel: "config/mcp.json", src: join(root, "config", "mcp.json") },
    { rel: "config/routes.json", src: join(root, "config", "routes.json") },
    // issue#127 输出契约:工程输出偏好种子(渠道通配 "*" → 缺省 report;升级受 config/managed.json 哈希保护)。
    { rel: "config/output.json", src: join(root, "config", "output.json") },
  ];
  const builtin = join(import.meta.dirname, "..", "builtin");
  if (existsSync(builtin)) for (const f of readdirSync(builtin)) if (f.endsWith(".ts")) files.push({ rel: "plugins/" + f, src: join(builtin, f) });
  return files;
}

export interface ManagedResult {
  written: string[];
  /** 内容 hash 与在案基线不符=用户改写(或无可信基线):保留用户稿,基线不动(后续升级持续受保护)。 */
  kept: string[];
}

/** 受管文件单件处置:write=落盘换新(基线内或缺失)、keep=用户改写保留、current=已是模板内容。 */
export type ManagedAction = "write" | "keep" | "current";
export interface ManagedPlanItem {
  rel: string;
  action: ManagedAction;
}

interface Classified extends ManagedPlanItem {
  src: string;
  content: Buffer;
  hash: string;
}

/** 在案基线账(config/managed.json 的 files 面);账缺失/损坏=无可信基线(保守按用户稿处理)。 */
function readManagedRecord(home: string): Record<string, string> {
  const record: Record<string, string> = {};
  try {
    const raw: unknown = JSON.parse(readFileSync(join(home, MANAGED_RECORD), "utf8"));
    if (raw && typeof raw === "object" && "files" in raw) {
      const files: unknown = raw.files;
      if (files && typeof files === "object") for (const [k, v] of Object.entries(files)) if (typeof v === "string") record[k] = v;
    }
  } catch {
    /* 无基线/账损坏:按无可信基线保守处理——现存文件视为用户稿,不覆盖 */
  }
  return record;
}

/** 逐件判定(hash 保护语义单一真源):计划预览与落盘都吃它,绝不见「预览说覆盖、落盘却保留」。 */
function classifyManaged(home: string, record: Record<string, string>): Classified[] {
  return builtinManagedFiles().map(({ rel, src }) => {
    const raw = readFileSync(src);
    // hash 归一(soul.md 个性段不入 hash):基线与判定同口径——用户改个性段不算改公共段。
    const hash = sha256(normalizeManaged(rel, raw));
    const dest = join(home, rel);
    if (existsSync(dest)) {
      const curBuf = readFileSync(dest);
      const cur = sha256(normalizeManaged(rel, curBuf));
      if (cur !== record[rel]) return { rel, src, content: raw, hash, action: "keep" as const }; // 用户改写(含无基线):保用户稿
      if (cur === hash) return { rel, src, content: raw, hash, action: "current" as const }; // 公共段已是模板内容(个性段差异不触发重写)
      return { rel, src, content: carryPersona(rel, raw, curBuf), hash, action: "write" as const }; // 公共段换新,个性段缝回
    }
    return { rel, src, content: raw, hash, action: "write" as const };
  });
}

/** 受管文件计划预览(零写入):升级前告诉用户「哪些换新 / 哪些因用户改写保留」。 */
export function planManagedFiles(home: string): ManagedPlanItem[] {
  return classifyManaged(home, readManagedRecord(home)).map(({ rel, action }) => ({ rel, action }));
}

/**
 * 受管内置文件落盘(create 落盘与升级重放同一入口):现内容 hash = 在案基线才可覆盖(升级换新版),
 * 否则视为用户改写一律保留;写入后基线记入 config/managed.json(基线=我们写入的内容 hash,同 M16 语义)。
 */
export function applyManagedFiles(home: string): ManagedResult {
  const record = readManagedRecord(home);
  const written: string[] = [];
  const kept: string[] = [];
  let changed = false;
  for (const it of classifyManaged(home, record)) {
    if (it.action === "keep") {
      kept.push(it.rel);
      continue;
    }
    if (it.action === "current") continue;
    writeAtomic(join(home, it.rel), it.content);
    record[it.rel] = it.hash;
    changed = true;
    written.push(it.rel);
  }
  if (changed) writeAtomic(join(home, MANAGED_RECORD), JSON.stringify({ version: 1, files: record }, null, 2) + "\n");
  return { written, kept };
}

export function isPm(v: string | undefined): v is PackageManager {
  return !!v && (PACKAGE_MANAGERS as string[]).includes(v);
}

/** 从 npm_config_user_agent 嗅探常用包管理器;识别不了给 npm。 */
export function detectPm(): PackageManager {
  const ua = process.env.npm_config_user_agent ?? "";
  for (const pm of PACKAGE_MANAGERS) if (ua.startsWith(pm + "/")) return pm;
  return "npm";
}

/** lockfile → 包管理器(装了什么锁就用什么装/升级)。 */
export const PM_LOCKFILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["package-lock.json", "npm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
];

export function detectPmByLock(dir: string): PackageManager | null {
  for (const [file, pm] of PM_LOCKFILES) if (existsSync(join(dir, file))) return pm;
  return null;
}

/** issue#73:@cospi/cli 自身的 @cospi/* 依赖(锁步闭包的传递面)——生成工程 overrides 一并钉死。 */
export function cliCospiDeps(): string[] {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
    if (!manifest || typeof manifest !== "object" || !("dependencies" in manifest)) return [];
    const deps: unknown = manifest.dependencies;
    return deps && typeof deps === "object" ? Object.keys(deps).filter((n) => n.startsWith("@cospi/")) : [];
  } catch {
    return [];
  }
}

/** 交互式问包管理器(仅 TTY);非 TTY 返回 undefined,调用方按 detectPm+不安装处理。 */
export async function askPm(): Promise<PackageManager | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined; // 非交互(脚本/CI/管道)不提问
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((r) => rl.question(`仓库包管理器? (${PACKAGE_MANAGERS.join("/")}) [${detectPm()}] `, r));
    const pick = answer.trim().toLowerCase();
    return isPm(pick) ? pick : detectPm();
  } finally {
    rl.close();
  }
}

// ---------- issue#100 安家规矩:落点 / 端口 / 默认用户名 / git remote ----------

const interactive = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true;

/** 单行问答(仅 TTY;调用方自判 interactive();每问一次开一次 readline,同 askPm 先例)。 */
export async function askLine(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const { promise, resolve } = Promise.withResolvers<string>();
  try {
    rl.question(prompt, resolve);
    return await promise;
  } finally {
    rl.close();
  }
}

/** ④ 默认用户名(票面归属名,#77):交互问一次预填默认;非 TTY/回车=默认值。 */
export async function askUserName(def: string): Promise<string> {
  if (!interactive()) return def;
  const answer = (await askLine(`用户名(票面归属名)? [${def}] `)).trim();
  return answer || def;
}

/** ⑤ git remote:交互问一次可跳过(personal 可无 remote,team 建议填)。 */
export async function askRemote(hint: string): Promise<string | undefined> {
  if (!interactive()) return undefined;
  const answer = (await askLine(`git remote URL(${hint};内容来源/备份通道,不改版本层语义)[回车=跳过] `)).trim();
  return answer || undefined;
}

/** ① 目标已存在非空:换名 / 合并(既有文件绝不覆盖)/ 放弃——回车=放弃(绝不覆盖优先)。 */
export async function askCollision(target: string): Promise<"rename" | "merge" | "abort"> {
  for (;;) {
    const answer = (await askLine(`落点已存在且非空:${target}(绝不覆盖)——[1] 换名 [2] 合并(只补缺件) [3] 放弃 [3] `)).trim().toLowerCase();
    if (answer === "1" || answer.startsWith("换") || answer === "rename") return "rename";
    if (answer === "2" || answer.startsWith("合") || answer === "merge") return "merge";
    return "abort";
  }
}

/** ① 换名:问新落点(预填 <原落点>-2)。 */
export async function askRenameTarget(target: string): Promise<string> {
  const answer = (await askLine(`新落点? [${target}-2] `)).trim();
  return answer || `${target}-2`;
}

/** ② 端口被占:自动找空闲口(回车)或人来选口;绝不杀占用进程。 */
export async function askPortPick(port: number): Promise<"auto" | number> {
  for (;;) {
    const answer = (await askLine(`端口 ${port} 被占用——回车=自动找空闲口 / 输入空闲端口: `)).trim();
    if (!answer) return "auto";
    const n = Number(answer);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  }
}

export type CreateKind = "personal" | "team" | "plain";

export interface CreateTargetPlan {
  /** 最终落点(已 resolve)。 */
  target: string;
  /** 目标已存在非空且用户选「合并」:只补缺件,既有文件绝不覆盖。 */
  merge: boolean;
  /** 放弃(交互选择/非交互 fail-closed):调用方原样报错退出,目标目录零改动。 */
  abort?: string;
  /** 落点语义提示(如 personal 的名字不作落点)。 */
  note?: string;
}

const expandHome = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
/** 位置参数是「路径」还是「名字」:路径=显式落点;裸名的语义归模板(personal=名字、team=项目名、plain=目录名)。 */
const pathish = (p: string): boolean => isAbsolute(p) || p.includes("/") || p.includes("\\") || p.startsWith(".") || p.startsWith("~");

/**
 * ①③ 落点规则(issue#100):personal 默认 ~/.cospi(工具的家,不是工程感的 my-agent);team 默认当前目录,
 * 非空落 ./cospi-project/(可交互确认);plain 保持现状(positional ?? COSPI_HOME ?? ".")。
 * `--dir` 是唯一落点 flag;personal 的裸名=名字不作落点。目标已存在非空:换名/合并/放弃,绝不覆盖。
 */
export async function planCreateTarget(opts: { kind: CreateKind; dir?: string; name?: string; env?: { COSPI_HOME?: string } }): Promise<CreateTargetPlan> {
  const env = opts.env ?? process.env;
  let target: string;
  let note: string | undefined;
  if (opts.dir) target = resolve(expandHome(opts.dir));
  else if (opts.name && pathish(opts.name)) target = resolve(expandHome(opts.name));
  else if (opts.kind === "personal") {
    if (opts.name) note = `名字「${opts.name}」不作落点(personal 的家固定 ~/.cospi;要改落点用 --dir)`;
    target = env.COSPI_HOME ? resolve(env.COSPI_HOME) : join(homedir(), ".cospi");
  } else if (opts.kind === "team") {
    if (opts.name) target = resolve(expandHome(opts.name));
    else if (env.COSPI_HOME) target = resolve(env.COSPI_HOME);
    else if (readdirSync(process.cwd()).length === 0) target = process.cwd(); // team 默认落当前目录(空目录直落)
    else if (interactive()) {
      // 当前目录非空:默认落 ./cospi-project/ 子目录,交互可确认/改落点。
      const answer = (await askLine("当前目录非空,落点? [./cospi-project] ")).trim();
      target = resolve(answer || join(".", "cospi-project"));
    } else target = resolve(join(".", "cospi-project"));
  } else target = resolve(opts.name ?? env.COSPI_HOME ?? ".");

  for (;;) {
    if (!existsSync(target)) return { target, merge: false, ...(note ? { note } : {}) };
    if (statSync(target).isFile()) throw new Error(`cospi create: 落点是文件不是目录: ${target}`);
    if (readdirSync(target).length === 0) return { target, merge: false, ...(note ? { note } : {}) }; // 空目录直落(无可覆盖)
    if (!interactive()) return { target, merge: false, abort: `目标已存在且非空:${target}——绝不覆盖。换落点(--dir <path> / 位置参数)、清空目录,或交互式创建(换名/合并/放弃)`, ...(note ? { note } : {}) };
    const act = await askCollision(target);
    if (act === "merge") return { target, merge: true, ...(note ? { note } : {}) };
    if (act === "abort") return { target, merge: false, abort: `已放弃创建(目标目录原样未动):${target}`, ...(note ? { note } : {}) };
    target = resolve(expandHome(await askRenameTarget(target))); // 换名 → 重验新落点
  }
}

/** ② 端口占用探测(127.0.0.1,与 gw.json 缺省绑定同口径):true=空闲。 */
export function probePortFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const srv = createServer();
  srv.once("error", () => resolve(false));
  srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  return promise;
}

/** ② 从 from 起向上找空闲口(最多 200 个)。 */
export async function findFreePort(from: number): Promise<number> {
  for (let p = Math.max(1, from); p < Math.max(1, from) + 200; p++) if (await probePortFree(p)) return p;
  throw new Error(`端口占用探测:${from} 起连续 200 口全被占——请手工指定 --port`);
}

/** ② 占用者探测(尽力而为:lsof + ps;识别是否 cospi 进程)。只提示,绝不杀进程。 */
export function portOccupant(port: number): { pid: number | null; command: string | null; cospi: boolean } | null {
  let out: string;
  try {
    out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null; // 无 lsof/查不到=降级「占用者未知」,照样提示换口不杀进程
  }
  let pid: number | null = null;
  let cmd: string | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("p") && pid === null) pid = Number(line.slice(1)) || null;
    else if (line.startsWith("c") && cmd === null) cmd = line.slice(1);
  }
  if (pid === null && cmd === null) return null;
  let full = cmd;
  if (pid !== null) {
    try {
      full = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || cmd;
    } catch {
      /* 拿不到命令行就用 lsof 的 COMMAND */
    }
  }
  return { pid, command: full, cospi: /cospi/i.test(full ?? "") };
}

/** ④ 系统用户名(personal/plain 默认):userInfo → env → local(容器/受限环境不炸)。 */
export function systemUserName(): string {
  try {
    return userInfo().username || process.env.USER || process.env.USERNAME || "local";
  } catch {
    return process.env.USER || process.env.USERNAME || "local";
  }
}

export interface ScaffoldOpts {
  pm: PackageManager;
  /** issue#157(方案 B):create 的 owner 票面名 → 默认 owner 白名单 grant(`person:<owner> → *` use);缺省=默认全拒。 */
  owner?: string;
  /** 生成后立刻 <pm> install 装 @cospi/core;非 TTY 默认 false。 */
  install: boolean;
  /** 依赖版本范围,如 "0.2.0"。 */
  coreVersion: string;
  cliVersion?: string;
  /** issue#50:Starter Kit 叠加文件(rel → 内容,已过模板安全闸)——先于 git 初始 commit 落盘(初始提交一致性)。 */
  overlay?: { rel: string; content: Buffer }[];
  /** issue#50:interactive pi 扩展推荐面(仅本地 TUI,绝不注入 headless worker)→ package.json 推荐项。 */
  recommendations?: { piExtensions: { name: string; source: string; note?: string }[] };
  /** issue#100 ②:gw.json 端口(调用方已做占用探测;缺省=模型网关缺省 3470)。 */
  port?: number;
  /** issue#100 ⑤:git remote URL(内容来源/备份通道,#76 Git 属开发域,不改版本层语义)。 */
  remote?: string;
  /** issue#100 ①:目标已存在非空且用户选「合并」——只补缺件,既有文件绝不覆盖。 */
  keepExisting?: boolean;
}

export interface ScaffoldResult {
  created: string[];
  /** 合并模式下保留的既有文件(绝不覆盖,如实报告)。 */
  kept: string[];
  next: string[];
}


/** issue#28:devDeps 必须显式带 typescript/@types/node 才能过 typecheck;issue#73:写精确版本(宿主解析优先)。 */
function toolchainVersion(name: string, fallback: string): string {
  try {
    const req = createRequire(import.meta.url);
    const raw: unknown = JSON.parse(readFileSync(req.resolve(`${name}/package.json`), "utf8"));
    if (raw && typeof raw === "object" && "version" in raw && typeof raw.version === "string") return raw.version;
  } catch {
    /* 发布包里解析不到宿主工具链 → 落到已测过的精确版本(issue#73 不留范围符) */
  }
  return fallback;
}

/** 生成仓库本体(整树幂等不做:调用方先拒重复 create;受管内置文件单独可重放,见 applyManagedFiles)。 */
export function scaffoldRepo(target: string, opts: ScaffoldOpts): ScaffoldResult {
  const home = resolve(target);
  const created: string[] = [];
  const kept: string[] = [];
  const push = (p: string): void => void created.push(p);
  /** issue#100 ①:keepExisting=只补缺件——既有文件绝不覆盖(「合并」语义),如实计入 kept。 */
  const write = (rel: string, content: string | Buffer): void => {
    if (opts.keepExisting && existsSync(join(home, rel))) {
      kept.push(rel);
      return;
    }
    writeAtomic(join(home, rel), content);
    push(rel);
  };

  mkdirSync(home, { recursive: true });
  push(".");

  // ① 工程面:package.json(装 @cospi/core)+ tsconfig;scripts 全走 @cospi/cli。
  const pkgName = basename(home).toLowerCase().replace(/[^a-z0-9._-]/g, "-") || "cospi-workspace";
  const cospiVersion = opts.cliVersion ?? opts.coreVersion;
  const pkg: Record<string, unknown> = {
    name: pkgName,
    version: "0.0.0",
    private: true,
    type: "module",
    // issue#79:node 下限与 .node-version 锚同源(>=23.6;锚=engines 所在大版本)。
    engines: { node: ">=23.6" },
    scripts: {
      start: "cospi start",
      "start:bg": "cospi service start",
      doctor: "cospi doctor",
      submit: "cospi submit",
      typecheck: "tsc -p tsconfig.json",
    },
    dependencies: { "@cospi/core": opts.coreVersion },
    devDependencies: {
      "@cospi/cli": cospiVersion,
      // issue#28:tsconfig types:["node"] 需要这两个显式在场,生成工程 pm install 后即可 typecheck。
      // issue#73:@cospi/* 与工具链一律精确版本(不留 ^/~),同一次建仓装出同一棵依赖树。
      typescript: toolchainVersion("typescript", "7.0.2"),
      "@types/node": toolchainVersion("@types/node", "26.6.11"),
    },
  };
  // issue#73:overrides(yarn=resolutions)把整棵 @cospi/* 锁步闭包(声明面 + cli 传递面)钉到同一精确版本。
  const pinNames = new Set([...cliCospiDeps(), ...(Object.keys(pkg.dependencies as Record<string, string>)), ...Object.keys(pkg.devDependencies as Record<string, string>)].filter((n) => n.startsWith("@cospi/")));
  pkg[opts.pm === "yarn" ? "resolutions" : "overrides"] = Object.fromEntries([...pinNames].map((n) => [n, cospiVersion]));
  // issue#73:save-exact=true —— 用户后续 `npm i <pkg>` 也不引入范围符(yarn 忽略此文件,无害)。
  write(".npmrc", "save-exact=true\n");
  // issue#50:interactive pi 扩展推荐项(记在 package.json,不进 pi-extensions.json——TUI 扩展绝不注入无头 worker)。
  if (opts.recommendations?.piExtensions.length) {
    pkg.cospiRecommendations = {
      piExtensions: opts.recommendations.piExtensions.map((x) => ({ name: x.name, source: x.source, ...(x.note ? { note: x.note } : {}) })),
    };
  }
  write("package.json", JSON.stringify(pkg, null, 2) + "\n");
  write(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, allowImportingTsExtensions: true, erasableSyntaxOnly: true, noEmit: true, skipLibCheck: true, types: ["node"] }, include: ["*.ts", "hooks/**/*.ts", "workflows/**/*.ts", "config/**/*.ts"] }, null, 2) + "\n",
  );
  // issue#28:类型检查锚点——include 需至少一个输入,否则 tsc TS18003(空工程 typecheck 不过)。include 只收人写源码面
  // (plugins/=随包内置的 daemon 运行时件、workers|assets|workspaces/=执行产出,同仓库根 tsconfig 不查内置插件的先例)。
  write("env.d.ts", '/// <reference types="node" />\n');

  // ② 资产标准树(manifest 白名单)+ 兼容目录。
  for (const d of TOP_LEVEL_WHITELIST) {
    mkdirSync(join(home, d), { recursive: true });
    push(d + "/");
  }
  mkdirSync(join(home, "workspaces", "_shared"), { recursive: true });
  for (const d of ["assets", "workers"]) {
    mkdirSync(join(home, d), { recursive: true });
    push(d + "/");
  }

  // ③ runtime 三区(不进 git)。
  const runtimeRoot = process.env.COSPI_RUNTIME ?? join(home, "runtime");
  const guard = new PathGuard({ home, runtime: runtimeRoot });
  ensureRuntime(guard);
  push("runtime/");

  // ④ manifest + gw 模板 + gitignore(密钥不进 git)。
  const manifest: CreateManifest = buildManifest("runtime");
  write(MANIFEST_NAME, JSON.stringify(manifest, null, 2) + "\n");
  // issue#100 ②:gw.json 落选定端口(占用探测在调用方;结果必须落在 gw.json,起服务即用)。
  if (!(opts.keepExisting && existsSync(join(home, "gw.json")))) {
    ensureGwConfig(join(home, "gw.json"));
    if (opts.port !== undefined) {
      const raw = JSON.parse(readFileSync(join(home, "gw.json"), "utf8")) as Record<string, unknown>;
      raw.port = opts.port; // 只改 port 字段,别把 resolveSecrets 后的密钥写回盘
      writeAtomic(join(home, "gw.json"), JSON.stringify(raw, null, 2) + "\n");
    }
    push("gw.json");
  } else kept.push("gw.json");
  // issue#21(a) 真源文件(版本化):授权与托管仓库声明入 config/,SQLite 只作派生索引(启动对齐)。
  mkdirSync(join(home, "config"), { recursive: true });
  write("config/grants.json", JSON.stringify({ version: 1, grants: opts.owner ? [ownerGrant(opts.owner)] : [], groups: [] }, null, 2) + "\n");
  write("config/repos.json", JSON.stringify({ version: 1, repos: {} }, null, 2) + "\n");
  // issue#21(c) 审计 hook 随包交付:pre-commit 跑 cospi audit(纯读)——悬空授权 / 暂存删资源 / 缺真源清单即拦提交。
  mkdirSync(join(home, ".githooks"), { recursive: true });
  if (!(opts.keepExisting && existsSync(join(home, ".githooks", "pre-commit")))) {
    writeAtomic(join(home, ".githooks", "pre-commit"), PRE_COMMIT_HOOK);
    chmodSync(join(home, ".githooks", "pre-commit"), 0o755);
    push(".githooks/pre-commit");
  } else kept.push(".githooks/pre-commit");
  write(
    ".gitignore",
    // issue#42:密钥形态一律不进 git。.env 全家桶默认忽略,模板三件反向放行(文件名可入库,内容仍由 cospi audit 扫密钥特征)。
    [
      "runtime/",
      "node_modules/",
      "workers/",
      "assets/",
      "sessions/",
      "logs/",
      "cospi.db",
      "cospi.db-*",
      "daemon.secret",
      "*.secret",
      "daemon.pid",
      ".env",
      ".env.*",
      "!.env.example",
      "!.env.sample",
      "!.env.template",
      "*.pem",
      "*.key",
      ".npmrc",
      ".netrc",
      ".pypirc",
    ].join("\n") + "\n",
  );
  // issue#79 版本锚:内容=engines(>=23.6)所在大版本——fnm/mise/Volta 全认,零新概念;
  // mise 用户 `mise use node` 直接读锚。不自造 node 路径配置项(PATH 收口哲学)。
  write(".node-version", "23\n");

  // ⑤ 内置开发基座落盘(issue#32/issue#100 ⑥:soul.md + AGENTS.md + skills/×3 + config/mcp.json)+ 内置插件(随包携带)→ 标准树。
  //    受管文件内容 hash 记账(config/managed.json):升级/重复落盘不覆盖用户改过的受管文件(同 M16 语义)。
  for (const rel of applyManagedFiles(home).written) push(rel);

  // ⑤.5 issue#50:Starter Kit 叠加(安全闸已在 template.ts 全数拦过)——先于 git 初始提交落盘,
  //     产物直接通过 cospi audit(初始提交一致性);模板可能收紧 config/grants.json 覆盖上面的种子基线。
  for (const f of opts.overlay ?? []) write(f.rel, f.content);

  // ⑥ issue#73:安装先于 git 初始提交——lockfile 与精确版本声明一起进初始 commit,
  //    整棵传递依赖树从此可复现(.gitignore 不忽略 lockfile,勿删;升级只走 cospi upgrade)。
  const lockName = PM_LOCKFILES.find(([, p]) => p === opts.pm)?.[0] ?? "package-lock.json";
  let installed = false;
  if (opts.install) {
    try {
      execFileSync(opts.pm, ["install"], { cwd: home, stdio: "inherit" });
      installed = true;
      push(lockName);
    } catch {
      /* 装不上不毁建仓:下面给手动指引;lockfile 缺失由 cospi doctor 报 */
    }
  }

  // ⑦ git 化:assets root 即 git 仓;写后 commit = 配置版本 CAS 起点。合并进既有仓=沿用,绝不代用户提交。
  if (existsSync(join(home, ".git"))) {
    kept.push(".git/");
  } else {
    try {
      execFileSync("git", ["init", "-q"], { cwd: home });
      execFileSync("git", ["add", "-A"], { cwd: home });
      execFileSync("git", ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", "cospi create: 仓库初始提交"], { cwd: home });
      push(".git/");
      try {
        execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: home }); // issue#21(c) 初始提交后启用审计 hook(先提交后启用,避免自锁)
      } catch {
        console.log("  提示:启用审计 hook —— git config core.hooksPath .githooks");
      }
    } catch {
      /* 无 git 时目录照常就绪 */
    }
  }
  const next: string[] = [];
  // issue#100 ⑤:git remote 只是内容来源/备份通道(#76 Git 属开发域),不改版本层语义;首推可选。
  if (opts.remote) {
    try {
      execFileSync("git", ["remote", "add", "origin", opts.remote], { cwd: home, stdio: "pipe" });
      next.push(`git remote origin → ${opts.remote}(首推可选:git push -u origin HEAD)`);
    } catch {
      next.push(`git remote 未挂上(手工:git remote add origin ${opts.remote})`);
    }
  }
  if (installed) {
    next.push(`@cospi/* 已装并锁版(${lockName} 已入初始提交)`);
  } else {
    next.push(`进仓库安装依赖:${opts.pm} install(装 @cospi/* 并生成 ${lockName}——请连 lockfile 一起提交,勿删)`);
  }
  next.push("启动:cospi start(或 cospi service start 后台)→ cospi doctor 自检");
  return { created, kept, next };
}
