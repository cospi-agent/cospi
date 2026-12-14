// cospi create 的仓库脚手架:生成一个「数字员工仓库」——工程化目录(package.json 装 @cospi/core、
// scripts 走 @cospi/cli 启动)+ 资产标准树(manifest 白名单)+ runtime 三区 + git(写后 commit=CAS)。
// 包管理器:交互式问(npm/pnpm/yarn/bun);非 TTY 或带 --pm 时按给定值,不安装只留下一步指引。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, copyFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { ensureGwConfig } from "@cospi/modelgw";
import { ensureRuntime, writeAtomic, PathGuard } from "@cospi/core";
import { MANIFEST_NAME, TOP_LEVEL_WHITELIST, buildManifest, type CreateManifest } from "./manifest.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export const PACKAGE_MANAGERS: PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

export function isPm(v: string | undefined): v is PackageManager {
  return !!v && (PACKAGE_MANAGERS as string[]).includes(v);
}

/** 从 npm_config_user_agent 嗅探常用包管理器;识别不了给 npm。 */
export function detectPm(): PackageManager {
  const ua = process.env.npm_config_user_agent ?? "";
  for (const pm of PACKAGE_MANAGERS) if (ua.startsWith(pm + "/")) return pm;
  return "npm";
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
}

export interface ScaffoldResult {
  created: string[];
  next: string[];
}


/** 生成仓库本体(幂等不做:调用方先拒重复 create)。 */
export function scaffoldRepo(target: string, opts: ScaffoldOpts): ScaffoldResult {
  const home = resolve(target);
  const created: string[] = [];
  const push = (p: string): void => void created.push(p);

  mkdirSync(home, { recursive: true });
  push(".");

  // ① 工程面:package.json(装 @cospi/core)+ tsconfig;scripts 全走 @cospi/cli。
  const pkgName = basename(home).toLowerCase().replace(/[^a-z0-9._-]/g, "-") || "cospi-workspace";
  const pkg = {
    name: pkgName,
    version: "0.0.0",
    private: true,
    type: "module",
    scripts: {
      start: "cospi start",
      "start:bg": "cospi service start",
      doctor: "cospi doctor",
      submit: "cospi submit",
    },
    dependencies: { "@cospi/core": `^${opts.coreVersion}` },
    devDependencies: { "@cospi/cli": `^${opts.cliVersion ?? opts.coreVersion}` },
  };
  writeAtomic(join(home, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  push("package.json");
  writeAtomic(
    join(home, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, allowImportingTsExtensions: true, erasableSyntaxOnly: true, noEmit: true, types: ["node"] }, include: ["**/*.ts"] }, null, 2) + "\n",
  );
  push("tsconfig.json");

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
  writeFileSync(
    join(home, ".gitignore"),
    ["runtime/", "node_modules/", "workers/", "assets/", "*.secret", "daemon.pid", "daemon.secret", "cospi.db", "cospi.db-*", "sessions/", "logs/"].join("\n") + "\n",
  );
  push(".gitignore");

  // ⑤ 内置插件拷贝(随包携带)→ 标准树 plugins/。
  const builtin = join(import.meta.dirname, "..", "builtin");
  if (existsSync(builtin)) {
    const dest = join(home, "plugins");
    mkdirSync(dest, { recursive: true });
    for (const f of readdirSync(builtin)) {
      if (!f.endsWith(".ts")) continue;
      copyFileSync(join(builtin, f), join(dest, f));
      push("plugins/" + f);
    }
  }

  // ⑥ git 化:assets root 即 git 仓;写后 commit = 配置版本 CAS 起点。
  try {
    execFileSync("git", ["init", "-q"], { cwd: home });
    execFileSync("git", ["add", "-A"], { cwd: home });
    execFileSync("git", ["-c", "user.email=cospi@local", "-c", "user.name=cospi", "commit", "-q", "-m", "cospi create: 仓库初始提交"], { cwd: home });
    push(".git/");
  } catch {
    /* 无 git 时目录照常就绪 */
  }

  const next: string[] = [];
  if (opts.install) {
    try {
      execFileSync(opts.pm, ["install"], { cwd: home, stdio: "inherit" });
      next.push("@cospi/core 已安装");
    } catch {
      next.push(`依赖安装未完成——进仓库后手动:${opts.pm} install`);
    }
  } else {
    next.push(`进仓库安装依赖:${opts.pm} install(装 @cospi/core;@cospi/cli 提供 cospi 命令)`);
  }
  next.push("启动:cospi start(或 cospi service start 后台)→ cospi doctor 自检");
  return { created, next };
}
