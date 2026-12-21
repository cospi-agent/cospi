/**
 * issue#176 主链解析 + 4 道闸(机判):升级期把「两条链」分开处理,零网络、零模型。
 *
 * 两条链两码事(不许打包成一条):
 *  1. 主仓直读链 = 工程内 `plugins/<name>.ts` 形态(主仓/实例自带源码)⇒ existsSync 判存在。
 *  2. 主链直读链 = `@cospi/<name>` 与裸包名形态(真包在 node_modules)⇒ createRequire 解析。
 *
 * 键(与主仓其余处同一份口径):
 *  - 主仓 checkout 查找键:`COSPI_REPO`(或别名 `COSPI_ROOT`)→ 相对 cwd,缺省 `../cospi`。
 *  - 主链键:`COSPI_MARKETPLACE_URL`(marketplace 主链键;`file:`/绝对路径 = 只当市场条目用,
 *    不参与升级链解析)+ `COSPI_NO_NPM=1`(跳 npm 链,与 npm 主链键成对;缺省不跳)。
 *
 * 0/0 语义(两条反例的落点):
 *  - 未配置主链源 = 合法空清单 ⇒ 返回 `0 installable (no local source, no network)`(显式点名,不静默)。
 *  - 配置了主链源 ⇒ 链里标 break 的条目必须「带配套迁移 + 可回滚」,缺一 ⇒ 出 gaps(拒 + 点名)。
 *  - 空 node_modules ⇒ 包名形态一律判「不可解析」,不许静默「0 可载 0 渠道」。
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 一条升级兼容链(市场仓 `upgrades/vN/chain.json` 的条目形态;主仓 43 条同形)。 */
export interface ChainEntry {
  id: string;
  /** 起算版本:"*" = 不限;`"a→b"` = 区间(匹配 from 以该段结尾)。 */
  from?: string;
  /** 目标版本:"*" = 不限。缺省 = 不限。 */
  to?: string;
  /** 破坏性:标了 ⇒ 必带 migration + rollback≠"none"。 */
  break?: boolean;
  /** 配套迁移脚本(相对链根目录);缺 = 做不了迁移 ⇒ 拒。 */
  migration?: string;
  rollback?: "auto" | "manual" | "none" | (string & {});
}

/** 一条链的解析结果(链根 + 跳过原因)。 */
export interface ChainSource {
  /** 找到的键名;null = 主仓直读链那条用缺省 `../cospi`。 */
  key: string | null;
  spec: string;
  /** 形态:main = 主仓 checkout 直读;file = 本地目录直读;git/npm = 主仓主链 resolver 形态(不外取)。 */
  kind: "main" | "file" | "git" | "npm";
  /** 可读目录 = 链根(其下 `v<to>/chain.json`);null = 本轮拿不到链 = 合法空清单。 */
  root: string | null;
  /** 显式跳过的原因;非空 = 打印出来,不许静默。 */
  skip?: string;
}

/** 一条 `plugins[].module` 的解析结果(与 ChainSource 同理:不引新 API)。 */
export interface ModuleRef {
  kind: "file" | "npm";
  /** 原始引用(相对路径或包名)。 */
  ref: string;
  /** 解析命中的根;null = 三处落点都找不到(= 必须点名)。 */
  dir: string | null;
  /** 单实例解析出的 `<name>@<version>`;null = 读不到 package.json 或没装。 */
  resolved: string | null;
}

/** 数据面:两树 sha256 枚举 + 库表/列 + grants 键(`config/mcp/**` 也算文件项)。 */
export interface StateFace {
  files: Record<string, string>;
  tables: string[];
  columns: Record<string, string[]>;
  grants: string[];
}

/** 状态面整段跳过的目录名(缓存/会话/日志/二进制/适配器/钩子 = 不是可比对的数据面)。 */
const FACE_SKIP = new Set(["mcp", "skills", "logs", "cache", "blobs", "tmp", "traces", "sessions", "bin", "bin20", "adapters", "adapters-notify", "hooks"]);

/** 主仓 checkout 根:`COSPI_REPO`(别名 `COSPI_ROOT`)相对 cwd;两处都缺省 = `../cospi`。 */
export function mainRepoRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  const spec = (env.COSPI_REPO !== undefined && env.COSPI_REPO !== "" ? env.COSPI_REPO : env.COSPI_ROOT !== undefined && env.COSPI_ROOT !== "" ? env.COSPI_ROOT : join("..", "cospi")).trim();
  return spec.startsWith("~/") ? resolve(homedir(), spec.slice(2)) : resolve(cwd, spec);
}

/** 两条链的解析(零网络):主仓直读链(主仓 checkout)+ 主链直读链(主链源)。 */
export function chainSourcesOf(cwd: string, env: NodeJS.ProcessEnv): ChainSource[] {
  const out: ChainSource[] = [];
  const fixDir = join("tools", "fixtures", "marketplace", "upgrade");
  const repoKey = env.COSPI_REPO !== undefined && env.COSPI_REPO !== "" ? "COSPI_REPO" : env.COSPI_ROOT !== undefined && env.COSPI_ROOT !== "" ? "COSPI_ROOT" : null;
  if (repoKey !== null) {
    const spec = env[repoKey]!.trim();
    const root = spec.startsWith("~/") ? resolve(homedir(), spec.slice(2)) : resolve(cwd, spec);
    out.push({ key: repoKey, spec: env[repoKey]!.trim(), kind: "main", root: existsSync(root) ? join(root, fixDir) : null, skip: existsSync(root) ? undefined : `${repoKey} 指向不存在的目录 ${root}:按默认兼容直过(非静默:此处已点名)` });
  } else {
    const dflt = join(resolve(cwd, join("..", "cospi")), fixDir);
    out.push({ key: null, spec: "../cospi", kind: "main", root: existsSync(dflt) ? dflt : null, skip: existsSync(dflt) ? undefined : "COSPI_REPO/COSPI_ROOT 未配置,且 default ../cospi 里没有 " + fixDir + "/:按默认兼容直过" });
  }
  const market = env.COSPI_MARKETPLACE_URL !== undefined && env.COSPI_MARKETPLACE_URL.trim() !== "" ? env.COSPI_MARKETPLACE_URL.trim() : null;
  if (market === null) return out;
  if (market.startsWith("file://") || market.startsWith("file:")) {
    out.push({ key: "COSPI_MARKETPLACE_URL", spec: market, kind: "file", root: null, skip: "主链给了 file: 形态:按契约只当市场条目用,不参与升级链解析(不参与 = 显式跳过,不是静默)" });
  } else if (market.startsWith("git:") || market.startsWith("git+")) {
    out.push({ key: "COSPI_MARKETPLACE_URL", spec: market, kind: "git", root: null, skip: "主链给了 git: 形态:本轮不实现 clone ⇒ 显式跳空(不是 0/0 静默)" });
  } else if (env.COSPI_NO_NPM === "1") {
    out.push({ key: "COSPI_MARKETPLACE_URL", spec: market, kind: "npm", root: null, skip: "COSPI_NO_NPM=1:跳 npm 链,本轮只走本地" });
  } else {
    out.push({ key: "COSPI_MARKETPLACE_URL", spec: market, kind: "npm", root: null, skip: "裸包名形态:由主仓主链 resolver 在 create 期处理(升级链此处不参与)" });
  }
  return out;
}

/** 读 `<root>/v<to>/chain.json`(数组 = 链);拿不到 = null;读不动/形制不对 = 空链 + 点名。 */
export function readChainFile(root: string, to: string): { chain: ChainEntry[]; note: string } | null {
  const file = join(root, `v${to}`, "chain.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { chain?: unknown } | unknown[];
    const arr = Array.isArray(parsed) ? parsed : (parsed.chain ?? null);
    if (arr === null) return { chain: [], note: `${file} 没有 chain 数组:按默认兼容直过(不猜内容)` };
    if (!Array.isArray(arr)) return { chain: [], note: `${file} 的 chain 不是数组:按默认兼容直过` };
    const ok = arr.filter((x): x is ChainEntry => !!x && typeof x === "object" && typeof x.id === "string");
    if (ok.length !== arr.length) return { chain: [], note: `${file} 有缺 id 的条目:整份按默认兼容直过(不猜 id)` };
    return { chain: ok, note: "" };
  } catch (e) {
    return { chain: [], note: `${file} 读不动(${(e as Error).message}):按默认兼容直过` };
  }
}

/**
 * 链判(主路径):扫覆盖 (from,to] 且标 break 的链条目 ⇒ 必带 migration(文件在 <root>/upgrade/ 下存在)
 * 且 rollback≠"none"。`applied` 只让「链里声明的迁移」在账本已记号时跳过(防重放),不拿账本反推要跑哪条。
 */
export function chainGates(chain: ChainEntry[], from: string | null, to: string, dir: string | null, applied: readonly string[] = []): string[] {
  if (!from || chain.length === 0) return [];
  const gaps: string[] = [];
  for (const e of chain) {
    if (e.to !== undefined && e.to !== "*" && e.to !== to && !e.to.endsWith(`→${to}`)) continue;
    if (e.from === "*→*" || from === "*") {
      gaps.push(`链 ${e.id}:from 段 ${e.from ?? "*"} 整段全开 ⇒ 无法判是否破坏,按破坏性处理(标 break 未带配套迁移)`);
      continue;
    }
    if (e.from !== undefined && e.from !== "*" && e.from !== from && !e.from.endsWith(`→${from}`)) continue;
    if (e.break !== true) continue;
    if (e.migration === undefined || e.migration === "") {
      gaps.push(`链 ${e.id}:标 break 未带配套迁移(缺迁移 = 做不了迁移 ⇒ 拒本升级)`);
      continue;
    }
    if (applied.includes(e.migration)) continue;
    if (dir === null || !existsSync(join(dir, e.migration))) {
      gaps.push(`链 ${e.id}:配套迁移 ${e.migration} 缺(做不了迁移 ⇒ 拒本升级)`);
      continue;
    }
    if (e.rollback === "none") gaps.push(`链 ${e.id}:迁移 ${e.migration} 标 rollback:"none"(无回滚方案 ⇒ 拒本升级)`);
  }
  return gaps;
}

/**
 * 主链 resolver + 单实例检查:`plugins[].module` 与 `plugins[].deps` 的两种形态都要判可解析。
 * 空 node_modules ⇒ 包名形态一律 `resolved:null`(反例②:0 可载 0 渠道必须点名是谁拦的)。
 * `roots` = 解析根(通常 [stateDir, projectRoot, 主仓 checkout 根])。
 */
export function resolveModuleRefs(refs: readonly string[], roots: readonly string[]): ModuleRef[] {
  const out: ModuleRef[] = [];
  for (const raw of refs) {
    const ref = raw.trim();
    if (ref === "") continue;
    const bare = ref.replace(/^plugins\//, "").replace(/\.ts$/, "");
    const name = bare.replace(/^@[^/]+\//, "").replace(/\.ts$/, "");
    if (ref.startsWith("plugins/") || ref.startsWith("./") || ref.startsWith("/") || ref.includes("://")) {
      let dir: string | null = null;
      for (const r of roots) {
        for (const cand of [join(r, ref), join(r, ".cospi", "plugins", `${name}.ts`), join(r, ".cospi", "plugins", `${name}.js`), join(r, "plugins", `${name}.ts`), join(r, "plugins", `${name}.js`)]) {
          if (existsSync(cand)) {
            dir = dirname(cand);
            break;
          }
        }
        if (dir !== null) break;
      }
      out.push({ kind: "file", ref, dir, resolved: dir === null ? null : ref });
      continue;
    }
    let resolved: string | null = null;
    for (const r of roots) {
      try {
        const req = createRequire(join(r, "noop.js"));
        const pkg = req.resolve(`${ref}/package.json`);
        const json = JSON.parse(readFileSync(pkg, "utf8")) as { name?: string; version?: string };
        resolved = `${json.name ?? ref}@${json.version ?? "?"}`;
        break;
      } catch {
        /* 下一个解析根;全空 ⇒ resolved 保持 null ⇒ 调用方必须点名(不许静默) */
      }
    }
    out.push({ kind: "npm", ref, dir: null, resolved });
  }
  return out;
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** 采当前数据面:`.cospi` 与 `.cospi/config/mcp` 两树 + 库表/列 + grants 键。 */
export function stateFace(home: string): StateFace {
  const files: Record<string, string> = {};
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (depth > 3 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      const rel = prefix === "" ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) {
        if (FACE_SKIP.has(e.name)) continue;
        walk(abs, rel, depth + 1);
        continue;
      }
      try {
        if (statSync(abs).isFile()) files[rel] = hashFile(abs);
      } catch {
        /* 数不到(软链/临时文件)就不比:只比两侧都数得到的部分 */
      }
    }
  };
  walk(join(home, ".cospi"), "", 0);
  walk(join(home, ".cospi", "config", "mcp"), "config/mcp", 0);

  const tables: string[] = [];
  const columns: Record<string, string[]> = {};
  const grants: string[] = [];
  const dbPath = join(home, ".cospi", "cospi.db");
  if (existsSync(dbPath)) {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        for (const r of db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as Record<string, unknown>[]) {
          const t = String(r["name"]);
          tables.push(t);
          columns[t] = (db.prepare(`PRAGMA table_info(${t})`).all() as Record<string, unknown>[]).map((c) => String(c["name"]));
        }
        for (const r of db.prepare("select kind, scope from grants where enabled = 1").all() as Record<string, unknown>[]) {
          grants.push(`${String(r["kind"])}:${String(r["scope"])}`);
        }
      } finally {
        try {
          db.close();
        } catch {
          /* 已关闭 */
        }
      }
    } catch {
      /* 库打不开(被别的进程占着 / 不是 SQLite 文件):面比对本轮不作数,由调用方点名而不是静默 */
    }
  }
  return { files: files, tables: tables.sort(), columns: columns, grants: grants.sort() };
}

/**
 * 比对当前数据面与目标数据面:目标面里有、当前面里没有(或内容不一致)= 升级会抹掉的东西,逐个点名。
 * `exempt`(`managedResources.plugins.exempt`)里的项跳过不点名 = 契约声明它不该在目标面里存在。
 */
export function compareStateFace(current: StateFace, want: StateFace, exempt: readonly string[] = []): string[] {
  const gaps: string[] = [];
  for (const [rel, hash] of Object.entries(want.files)) {
    if (exempt.includes(rel)) continue;
    if (current.files[rel] === undefined) gaps.push(`文件 ${rel}(缺失,内容摘要 ${hash.slice(0, 8)}…)`);
    else if (current.files[rel] !== hash) gaps.push(`文件 ${rel}(内容与目标面不一致)`);
  }
  for (const t of want.tables) {
    if (exempt.includes(t)) continue;
    if (!current.tables.includes(t)) gaps.push(`库表 ${t}(缺失)`);
  }
  for (const [table, cols] of Object.entries(want.columns)) {
    if (exempt.includes(table) || !current.tables.includes(table)) continue;
    for (const c of cols) if (!current.columns[table]?.includes(c)) gaps.push(`库字段 ${table}.${c}(缺失)`);
  }
  for (const g of want.grants) if (!current.grants.includes(g)) gaps.push(`授权键 ${g}(缺失)`);
  return gaps;
}
