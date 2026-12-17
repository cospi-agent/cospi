// cospi create 的仓库脚手架:生成一个「数字员工仓库」——工程化目录(package.json 装 @cospi/core、
// scripts 走 @cospi/cli 启动)+ 资产标准树(manifest 白名单)+ runtime 三区 + git(写后 commit=CAS)。
// 包管理器:交互式问(npm/pnpm/yarn/bun);非 TTY 或带 --pm 时按给定值,不安装只留下一步指引。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { ensureGwConfig } from "@cospi/modelgw";
import { ensureRuntime, writeAtomic, PathGuard } from "@cospi/core";
import { MANIFEST_NAME, TOP_LEVEL_WHITELIST, buildManifest, type CreateManifest } from "./manifest.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export const PACKAGE_MANAGERS: PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

/** issue#21(a) create 种子放行基线(真源=config/grants.json;DB 派生索引同常量):`*`→`*` use,撤销即按 grants 收紧。 */
export const SEED_GRANT = { subject: "*", resource_id: "*", level: "use", note: "create 默认放行基线(撤销即按 grants 收紧)" } as const;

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

/** 受管内置文件清单:开发基座模板(AGENTS.md、skills/×3、config/mcp.json)+ 随包内置插件(→ 标准树 plugins/)。 */
function builtinManagedFiles(): { rel: string; src: string }[] {
  const root = templateRoot();
  const files = [
    { rel: "AGENTS.md", src: join(root, "AGENTS.md") },
    { rel: "skills/plugin-dev.md", src: join(root, "skills", "plugin-dev.md") },
    { rel: "skills/hook-workflow-dev.md", src: join(root, "skills", "hook-workflow-dev.md") },
    { rel: "skills/evolve-workflow.md", src: join(root, "skills", "evolve-workflow.md") },
    { rel: "config/mcp.json", src: join(root, "config", "mcp.json") },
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
    const content = readFileSync(src);
    const hash = sha256(content);
    const dest = join(home, rel);
    if (existsSync(dest)) {
      const cur = sha256(readFileSync(dest));
      if (cur !== record[rel]) return { rel, src, content, hash, action: "keep" as const }; // 用户改写(含无基线):保用户稿
      if (cur === hash) return { rel, src, content, hash, action: "current" as const }; // 已是模板内容,无需重写
    }
    return { rel, src, content, hash, action: "write" as const };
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

export interface ScaffoldOpts {
  pm: PackageManager;
  /** 生成后立刻 <pm> install 装 @cospi/core;非 TTY 默认 false。 */
  install: boolean;
  /** 依赖版本范围,如 "0.2.0"。 */
  coreVersion: string;
  cliVersion?: string;
  /** issue#50:Starter Kit 叠加文件(rel → 内容,已过模板安全闸)——先于 git 初始 commit 落盘(初始提交一致性)。 */
  overlay?: { rel: string; content: Buffer }[];
  /** issue#50:interactive pi 扩展推荐面(仅本地 TUI,绝不注入 headless worker)→ package.json 推荐项。 */
  recommendations?: { piExtensions: { name: string; source: string; note?: string }[] };
}

export interface ScaffoldResult {
  created: string[];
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
  const push = (p: string): void => void created.push(p);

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
      // issue#32:config/mcp.json 指向 node_modules/@cospi/mcp(相对工程根解析),须随工程安装才能起 MCP 门面。
      "@cospi/mcp": cospiVersion,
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
  writeAtomic(join(home, ".npmrc"), "save-exact=true\n");
  push(".npmrc");
  // issue#50:interactive pi 扩展推荐项(记在 package.json,不进 pi-extensions.json——TUI 扩展绝不注入无头 worker)。
  if (opts.recommendations?.piExtensions.length) {
    pkg.cospiRecommendations = {
      piExtensions: opts.recommendations.piExtensions.map((x) => ({ name: x.name, source: x.source, ...(x.note ? { note: x.note } : {}) })),
    };
  }
  writeAtomic(join(home, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  push("package.json");
  writeAtomic(
    join(home, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, allowImportingTsExtensions: true, erasableSyntaxOnly: true, noEmit: true, skipLibCheck: true, types: ["node"] }, include: ["*.ts", "hooks/**/*.ts", "workflows/**/*.ts", "config/**/*.ts"] }, null, 2) + "\n",
  );
  push("tsconfig.json");
  // issue#28:类型检查锚点——include 需至少一个输入,否则 tsc TS18003(空工程 typecheck 不过)。include 只收人写源码面
  // (plugins/=随包内置的 daemon 运行时件、workers|assets|workspaces/=执行产出,同仓库根 tsconfig 不查内置插件的先例)。
  writeAtomic(join(home, "env.d.ts"), '/// <reference types="node" />\n');
  push("env.d.ts");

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
  writeAtomic(join(home, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + "\n");
  push(MANIFEST_NAME);
  ensureGwConfig(join(home, "gw.json"));
  push("gw.json");
  // issue#21(a) 真源文件(版本化):授权与托管仓库声明入 config/,SQLite 只作派生索引(启动对齐)。
  mkdirSync(join(home, "config"), { recursive: true });
  writeAtomic(join(home, "config", "grants.json"), JSON.stringify({ version: 1, grants: [SEED_GRANT], groups: [] }, null, 2) + "\n");
  push("config/grants.json");
  writeAtomic(join(home, "config", "repos.json"), JSON.stringify({ version: 1, repos: {} }, null, 2) + "\n");
  push("config/repos.json");
  // issue#21(c) 审计 hook 随包交付:pre-commit 跑 cospi audit(纯读)——悬空授权 / 暂存删资源 / 缺真源清单即拦提交。
  mkdirSync(join(home, ".githooks"), { recursive: true });
  writeAtomic(join(home, ".githooks", "pre-commit"), PRE_COMMIT_HOOK);
  chmodSync(join(home, ".githooks", "pre-commit"), 0o755);
  push(".githooks/pre-commit");
  writeFileSync(
    join(home, ".gitignore"),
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
  push(".gitignore");
  // issue#79 版本锚:内容=engines(>=23.6)所在大版本——fnm/mise/Volta 全认,零新概念;
  // mise 用户 `mise use node` 直接读锚。不自造 node 路径配置项(PATH 收口哲学)。
  writeAtomic(join(home, ".node-version"), "23\n");
  push(".node-version");

  // ⑤ 内置开发基座落盘(issue#32:AGENTS.md + skills/×3 + config/mcp.json)+ 内置插件(随包携带)→ 标准树。
  //    受管文件内容 hash 记账(config/managed.json):升级/重复落盘不覆盖用户改过的受管文件(同 M16 语义)。
  for (const rel of applyManagedFiles(home).written) push(rel);

  // ⑤.5 issue#50:Starter Kit 叠加(安全闸已在 template.ts 全数拦过)——先于 git 初始提交落盘,
  //     产物直接通过 cospi audit(初始提交一致性);模板可能收紧 config/grants.json 覆盖上面的种子基线。
  for (const f of opts.overlay ?? []) {
    writeAtomic(join(home, f.rel), f.content);
    push(f.rel);
  }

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

  // ⑦ git 化:assets root 即 git 仓;写后 commit = 配置版本 CAS 起点。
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

  const next: string[] = [];
  if (installed) {
    next.push(`@cospi/* 已装并锁版(${lockName} 已入初始提交)`);
  } else {
    next.push(`进仓库安装依赖:${opts.pm} install(装 @cospi/* 并生成 ${lockName}——请连 lockfile 一起提交,勿删)`);
  }
  next.push("启动:cospi start(或 cospi service start 后台)→ cospi doctor 自检");
  return { created, next };
}
