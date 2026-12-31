// issue#22 home+runtime 整包备份:manifest 枚举两棵树(逐文件 sha256)+ SQLite 快照(VACUUM INTO)+ 凭据擦除;
// restore 先验哈希再落位(清单外的排除区成员同样拒解),落位后验分支头与 env: 引用。scratch(runtime/tmp、cache、worktrees、workers)与
// 明文生产凭据(env_kv 值、daemon.secret、内联密钥、票据 token)永不进包;耐久性口径见 core DURABILITY。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { resolveRuntime, writeAtomic, isSensitiveFileName, findSecretText, TEMPLATE_CONFIG_NAMES, type RuntimeContext } from "@cospi/core";

export interface BackupManifest {
  version: 1;
  created_ts: string;
  home: string;
  runtime: string;
  excluded: string[];
  /** 擦除的凭据面(restore 报告「需重新供给」清单)。 */
  scrubbed: string[];
  files: { path: string; sha256: string; size: number }[];
  git: { path: string; branches: Record<string, string> }[];
}

/** 凭据字段(secrets.ts 同名口径):内联值一律擦除为 env: 占位(fail-loud 到重新供给)。 */
const SECRET_FIELDS = ["key", "token", "secret", "apiKey", "app_secret", "webhook_secret"];
const SCRUBBED = "(scrubbed: backup 不含明文凭据)";
const RESTORE_ENV = "env:COSPI_RESTORE_SECRET";

/**
 * 一次性/缓存区目录名(issue#47,单一真源):这些区里的内容可由库与 worktree 重建,且可能夹带
 * 明文会话输出,因此既不进包,也不许被绕道塞回来(见 restoreBackup 的清单外成员判定)。
 * excluded(备份清单上的排除面)与打包跳过判定、恢复校验都吃这一份,免得两处各写一份漏项。
 */
// upgrade-backups/(issue#72 升级快照区)同属可重建归档:进包会让下一次备份把上一次备份打包进去(无谓膨胀),
// restore 也拒清单外成员——快照本身由 `cospi restore <path>` 单独消费。
const SCRATCH_NAMES = ["node_modules", "tmp", "cache", "worktrees", "sessions", "logs", "workers", "session", "upgrade-backups"];

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

function walkFiles(dir: string, prefix: string, out: { path: string; sha256: string; size: number }[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) walkFiles(abs, rel, out);
    else if (e.isFile()) {
      const buf = readFileSync(abs);
      out.push({ path: rel, sha256: sha256(buf), size: buf.length });
    }
    // symlink 不进清单(技能视图类软链是派生物,不背书)
  }
}

function gitBranches(dir: string): Record<string, string> {
  try {
    const out = execFileSync("git", ["for-each-ref", "refs/heads", "--format=%(refname:short)\t%(objectname)"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const branches: Record<string, string> = {};
    for (const line of out.split("\n").filter(Boolean)) {
      const [name, sha] = line.split("\t");
      if (name && sha) branches[name] = sha;
    }
    return branches;
  } catch {
    return {};
  }
}

/** 内联密钥擦除:字段名命中且值非 env: 引用 → 占位;返回被擦除的字段路径(报告用)。 */
function scrubSecrets(value: unknown, path: string, touched: string[]): unknown {
  if (Array.isArray(value)) return value.map((v, i) => scrubSecrets(v, `${path}[${i}]`, touched));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELDS.includes(k) && typeof v === "string" && v.length > 0 && !v.startsWith("env:")) {
        touched.push(`${path}.${k}`);
        out[k] = RESTORE_ENV;
      } else {
        out[k] = scrubSecrets(v, `${path}.${k}`, touched);
      }
    }
    return out;
  }
  return value;
}

function scrubJsonFile(path: string, label: string, scrubbed: string[]): void {
  if (!existsSync(path)) return;
  try {
    const touched: string[] = [];
    const next = scrubSecrets(JSON.parse(readFileSync(path, "utf8")), label, touched);
    if (touched.length) {
      writeAtomic(path, JSON.stringify(next, null, 2) + "\n");
      scrubbed.push(...touched);
    }
  } catch {
    /* 坏 JSON:原样带走,doctor 侧会报 */
  }
}

/** 整包备份(home+runtime);调用方须先确认 daemon 停止(快照=停止写入口径)。 */
export function createBackup(home: string, out: string): BackupManifest {
  const rt: RuntimeContext = resolveRuntime(home);
  const stage = mkdtempSync(join(tmpdir(), "cospi-backup-"));
  const scrubbed: string[] = [];
  const excluded = [
    "node_modules/",
    "daemon.secret",
    "*.secret",
    "daemon.pid",
    "daemon.log",
    "write.lock",
    "cospi.db*",
    ...SCRATCH_NAMES.map((n) => `${n}/`), // 一次性残件区(会话树与日志在此,可能带真凭据)
    ".env*", // issue#42:.env 全家桶不进包;模板类只在含真凭据特征时拒
    ".npmrc",
    ".netrc",
    ".pypirc",
    "*.pem",
    "*.key",
  ];
  try {
    // 密钥面按文件名收口到 secrets.ts 唯一真源(.env 全家桶/私钥/原始库…)。模板三件按名放行,
    // 但内容真含凭据特征照样不入包——被排除的 .env* 会进 restore 的重新供给清单(见下)。
    const secretSkip = (src: string): boolean => {
      const name = basename(src);
      if (isSensitiveFileName(name)) return true;
      if (!TEMPLATE_CONFIG_NAMES.includes(name)) return false;
      try {
        return findSecretText(readFileSync(src, "utf8")).length > 0;
      } catch {
        return false; // 目录或读不到:交给下面的 isFile 判定
      }
    };
    // 一次性/常驻缓存面(核心 DURABILITY 口径:丢了可重建,不进包):tmp、cache、worktrees 与
    // 会话、日志残件。会话树与日志里可能带真凭据,一旦跟着备份外流就是密钥第二次扩散,所以只按
    // 名单排除这几处,不许把整棵 runtime 树一起放过(那样克隆仓副本与 wiki 索引会静默丢失)。
    const scratch = (name: string): boolean => SCRATCH_NAMES.includes(name);
    // ① home 树:runtime 子树整棵跳过(它作为 runtime/ 成员单收,不双收)。
    //    assets/ 是 LocalAssetStore 持久化产物面(Supervisor 采集的交付产物 key 前缀为 workers/<ticket>/session/<asg>/...),
    //    不能按目录名 workers/session 误杀;顶层 home/workers/ 过程目录仍由 scratch 排除,secretSkip 照旧全树执法。
    const assetsRoot = join(home, "assets");
    const inAssets = (src: string): boolean => src === assetsRoot || src.startsWith(assetsRoot + sep);
    const homeSkip = (src: string): boolean => {
      const name = basename(src);
      if (src === rt.runtime) return true;
      if (rt.runtime.startsWith(home + sep) && src.startsWith(rt.runtime + sep)) return true;
      if (!inAssets(src) && scratch(name)) return true;
      if (name === "daemon.pid" || name === "daemon.log" || name === "write.lock") return true;
      return secretSkip(src);
    };
    // ② runtime 树:持久面(wiki 索引、克隆仓副本)必须带走,只跳一次性/缓存区。
    const runtimeSkip = (src: string): boolean => {
      const name = basename(src);
      if (src === rt.runtime) return false; // 根目录本身不许排除,否则整棵 runtime 树都进不了包
      if (scratch(name)) return true;
      if (name === "daemon.pid" || name === "daemon.log" || name === "write.lock") return true;
      return secretSkip(src);
    };
    mkdirSync(join(stage, "home"), { recursive: true });
    cpSync(home, join(stage, "home"), { recursive: true, force: true, filter: (src) => !homeSkip(src) });
    mkdirSync(join(stage, "runtime"), { recursive: true });
    if (existsSync(rt.runtime)) cpSync(rt.runtime, join(stage, "runtime"), { recursive: true, force: true, filter: (src) => !runtimeSkip(src) });
    // 被排除的 .env* 要在 restore 报告里点名:备份里没有它们,恢复后必须回原工程重新供给,
    // 否则用户面对的是「配置引用解不开」而不是「这里少一个文件」(issue#42)。
    for (const root of [home, rt.runtime]) {
      if (!existsSync(root)) continue;
      for (const name of readdirSync(root)) {
        if (/^\.env(\..+)?$/.test(name) && !TEMPLATE_CONFIG_NAMES.includes(name)) {
          scrubbed.push(`${relative(home, root) || "."}/${name}(env 文件不进包,恢复后需重新供给)`);
        }
      }
    }

    // SQLite 快照(VACUUM INTO=一致快照)+ 凭据擦除:env_kv 值、worker/认领票面不进包。
    const liveDb = join(home, "cospi.db");
    if (existsSync(liveDb)) {
      const snap = join(stage, "home", "cospi.db");
      const raw = new DatabaseSync(liveDb);
      raw.exec(`VACUUM INTO '${snap.replaceAll("'", "''")}'`);
      raw.close();
      const db = new DatabaseSync(snap);
      db.exec(`UPDATE env_kv SET value='${SCRUBBED.replaceAll("'", "''")}'`);
      db.exec("DELETE FROM worker_token");
      db.exec("DELETE FROM claim_code");
      db.close();
      scrubbed.push("env_kv.*", "worker_token.*", "claim_code.*");
    }

    // 配置面内联密钥擦除(gw/oauth/plugins);principals 的 token 键换成可辨占位(人/额度配置保留)。
    scrubJsonFile(join(stage, "home", "gw.json"), "gw.json", scrubbed);
    scrubJsonFile(join(stage, "home", "oauth.json"), "oauth.json", scrubbed);
    scrubJsonFile(join(stage, "home", "plugins.json"), "plugins.json", scrubbed);
    const principalsPath = join(stage, "home", "principals.json");
    if (existsSync(principalsPath)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(principalsPath, "utf8"));
        const entries = raw && typeof raw === "object" ? Object.entries(raw as Record<string, unknown>) : [];
        const next: Record<string, unknown> = {};
        for (const [token, def] of entries) {
          const user = def && typeof def === "object" ? (def as Record<string, unknown>).user : undefined;
          next[`restored-${typeof user === "string" ? user : "token"}-${randomBytes(3).toString("hex")}`] = def;
          scrubbed.push(`principals.json token(${typeof user === "string" ? user : "?"}, 原 token 前缀 ${token.slice(0, 4)}…)`);
        }
        if (entries.length) writeAtomic(principalsPath, JSON.stringify(next, null, 2) + "\n");
      } catch {
        /* 坏 JSON:原样带走 */
      }
    }

    const files: { path: string; sha256: string; size: number }[] = [];
    walkFiles(join(stage, "home"), "home", files);
    walkFiles(join(stage, "runtime"), "runtime", files);
    // 新建工程可能一个托管仓都没有:repos 目录缺席不是错误,只是没有分支头要验。
    const git: BackupManifest["git"] = [];
    const reposStage = join(stage, "runtime", "repos");
    const repoDirs = existsSync(reposStage)
      ? readdirSync(reposStage, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => join(reposStage, e.name))
      : [];
    for (const dir of [join(stage, "home"), ...repoDirs]) {
      if (!existsSync(join(dir, ".git"))) continue;
      git.push({ path: relative(stage, dir).split("\\").join("/"), branches: gitBranches(dir) });
    }
    const manifest: BackupManifest = {
      version: 1,
      created_ts: new Date().toISOString(),
      home: "home",
      runtime: "runtime",
      excluded,
      scrubbed: [...new Set(scrubbed)],
      files,
      git,
    };
    writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    execFileSync("tar", ["-czf", out, "-C", stage, "manifest.json", "home", "runtime"], { stdio: ["ignore", "pipe", "pipe"] });
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export interface RestoreReport {
  files: number;
  branchesOk: number;
  branchesBad: string[];
  /** 需重新供给的凭据(env: 引用 + 被擦除面)。 */
  reprovision: string[];
  legacy: boolean;
}

/** 整包恢复:先验哈希(不落地)→ 落位 → 验分支头/引用;哈希不过=拒落位(fail-closed)。 */
export function restoreBackup(home: string, file: string, force: boolean): RestoreReport {
  const rt: RuntimeContext = resolveRuntime(home);
  const members = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).split("\n").filter(Boolean);
  if (members.some((m) => m.startsWith("/") || m.split("/").includes(".."))) {
    throw new Error("restore: 备包含路径穿越成员,拒绝解包");
  }
  const stage = mkdtempSync(join(tmpdir(), "cospi-restore-"));
  try {
    execFileSync("tar", ["-xzf", file, "-C", stage], { stdio: ["ignore", "pipe", "pipe"] });
    const manifestPath = join(stage, "manifest.json");
    if (!existsSync(manifestPath)) {
      // 旧格式(<basename>/ 整包)兼容:目录名必须与当前 state 同名,解到父级。
      const top = (members[0] ?? "").split("/")[0];
      if (top !== basename(home)) {
        throw new Error(`restore: 旧格式备份顶层 "${top}/" 与当前 state 目录名 "${basename(home)}" 不一致(见 docs/upgrade.md §2)`);
      }
      if (existsSync(join(home, "cospi.db")) && !force) throw new Error(`state 目录已有数据(${home}):--force 覆盖`);
      execFileSync("tar", ["-xzf", file, "-C", join(home, ".."), "--no-absolute-names"], { stdio: ["ignore", "pipe", "pipe"] });
      return { files: 0, branchesOk: 0, branchesBad: [], reprovision: [], legacy: true };
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
    if (manifest.version !== 1) throw new Error(`backup manifest 版本不识别: ${String(manifest.version)}`);
    // ① 哈希校验(不落地):逐文件对清单,不匹配即拒。
    const bad: string[] = [];
    for (const f of manifest.files) {
      const abs = join(stage, f.path);
      if (!existsSync(abs)) {
        bad.push(`${f.path}(缺失)`);
        continue;
      }
      const buf = readFileSync(abs);
      if (buf.length !== f.size || sha256(buf) !== f.sha256) bad.push(`${f.path}(哈希不符)`);
    }
    if (bad.length) throw new Error(`restore: 备份完整性校验失败(${bad.slice(0, 5).join(", ")}${bad.length > 5 ? ` 等 ${bad.length} 个` : ""}),拒绝落位`);
    // issue#47:清单外、又落在排除区里的成员 = 拒解。只验"清单上有的"给不了任何保证:
    // 往 workers/<ticket>/session 里塞一份没登记的东西就绕过校验,而那正是会话输出(可能带明文凭据)
    // 的落点。判定与打包侧同一真源(SCRATCH_NAMES),所以合法备份里的技能视图软链一类不受影响。
    const declared = new Set(manifest.files.map((f) => f.path));
    const undeclared = members.filter((m) => {
      if (m.endsWith("/") || m === "manifest.json" || declared.has(m)) return false;
      const dirs = m.split("/").slice(0, -1);
      return dirs.some((d) => SCRATCH_NAMES.includes(d));
    });
    if (undeclared.length) {
      throw new Error(`restore: 备含未登记的排除区成员(${undeclared.slice(0, 5).join(", ")}${undeclared.length > 5 ? ` 等 ${undeclared.length} 个` : ""}),拒绝落位`);
    }
    if (existsSync(join(home, "cospi.db")) && !force) throw new Error(`state 目录已有数据(${home}):--force 覆盖,或先 mv 走做快照`);
    // ② 落位:home → stateDir,runtime → runtime 根。
    mkdirSync(home, { recursive: true });
    mkdirSync(rt.runtime, { recursive: true, mode: 0o700 });
    cpSync(join(stage, "home"), home, { recursive: true, force: true });
    cpSync(join(stage, "runtime"), rt.runtime, { recursive: true, force: true });
    // ③ 引用/分支/哈希校验:worktree 元数据随迁移 prune;分支头逐一对照清单。
    const branchesBad: string[] = [];
    let branchesOk = 0;
    for (const g of manifest.git) {
      const live = g.path === "home" ? home : join(rt.runtime, relative("runtime", g.path));
      try {
        execFileSync("git", ["worktree", "prune"], { cwd: live, stdio: ["ignore", "pipe", "pipe"] });
      } catch {
        /* 非 git / 无 worktree */
      }
      const liveBranches = gitBranches(live);
      for (const [name, sha] of Object.entries(g.branches)) {
        if (liveBranches[name] === sha) branchesOk++;
        else branchesBad.push(`${g.path}#${name}(期望 ${sha.slice(0, 12)},实际 ${liveBranches[name]?.slice(0, 12) ?? "缺失"})`);
      }
    }
    // ④ env: 引用盘点:被擦除的凭据面 = 需重新供给(引用解析 fail-loud,不静默空跑)。
    const reprovision = [...new Set(manifest.scrubbed)];
    for (const rel of ["gw.json", "oauth.json", "plugins.json"]) {
      const abs = join(home, rel);
      if (!existsSync(abs)) continue;
      const refs = readFileSync(abs, "utf8").match(/env:[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
      for (const ref of new Set(refs)) reprovision.push(`${rel} → ${ref}(cospi env set ${ref.slice(4)} …)`);
    }
    return { files: manifest.files.length, branchesOk, branchesBad, reprovision, legacy: false };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** 备份产物里不该有明文凭据(测试/自检用):全字节搜。 */
export function archiveContains(file: string, needle: string): boolean {
  const buf = execFileSync("tar", ["-xzOf", file], { maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  return buf.includes(needle);
}
