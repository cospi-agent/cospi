// issue#59 skill 商店:一个 Git 仓 = 一个市场(与插件市场同构;MCP 走 magpie,不在此列)。
// 不变量:安装只写 skills/ 与 config/skills.lock.json,不碰 SQLite 主状态机;绝不明文存密钥;不静默覆盖用户维护的 skill。
// sha256 = 整目录确定性哈希(按相对路径排序,relPath + \0 + fileBytes + \0 依次 hash)。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { CATEGORY_IDS, ENV_NAME_RE, findSecretText, hasInlineSecrets, isCategory, isSensitivePath, writeAtomic } from "@cospi/core";

export interface SkillIndexEntry {
  name: string;
  version: string;
  description?: string;
  path: string;
  sha256: string;
  author?: string;
  tags?: string[];
  /** issue#97 分类(封闭词表,单一真源 @cospi/core CATEGORY_IDS):安装闸必填+词表外拒;旧索引缺=拒装不猜。 */
  category?: string;
  /** 可选:skill 源仓(缺省=市场索引隐含仓;raw.githubusercontent URL 自动反推)。 */
  repo?: string;
  ref?: string;
}

export interface SkillIndex {
  name?: string;
  updated?: string;
  skills: SkillIndexEntry[];
}

export interface SkillLockEntry {
  name: string;
  version: string;
  source: string;
  sha256: string;
  installedAt: string;
  /** managed 文件清单 + 逐文件哈希:remove 只删未被用户改过的;update 检测冲突。 */
  files: Record<string, string>;
}

export type SkillLock = Record<string, SkillLockEntry>;

/** 技能索引缺省地址:`COSPI_SKILLS_URL` 覆写 = 整段缺省换掉(与 `COSPI_REPO` 语义分离,另起键)。
 *  覆写前它只在 3 个调用点当 `process.env.COSPI_SKILLS_URL ?? DEFAULT_SKILLS_URL` 用 ⇒ 缺省回落仍指官方;
 *  收进这里之后,"当前生效的技能源"只有一处真源。 */
export const DEFAULT_SKILLS_URL = (process.env.COSPI_SKILLS_URL ?? "").trim() || "https://raw.githubusercontent.com/cospi-agent/skills/main/skills.json";

/** 整目录确定性哈希:按相对路径排序,relPath + \0 + fileBytes + \0 依次 hash。 */
export function dirHash(files: Map<string, Buffer>): string {
  const h = createHash("sha256");
  for (const rel of [...files.keys()].sort()) {
    h.update(rel);
    h.update("\0");
    h.update(files.get(rel) as Buffer);
    h.update("\0");
  }
  return h.digest("hex");
}

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

export function readSkillSources(stateDir: string): Record<string, string> {
  const p = join(stateDir, "config", "skill-sources.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, string>) : { official: DEFAULT_SKILLS_URL };
}

export function writeSkillSources(stateDir: string, sources: Record<string, string>): void {
  const p = join(stateDir, "config", "skill-sources.json");
  mkdirSync(join(stateDir, "config"), { recursive: true });
  writeFileSync(p, JSON.stringify(sources, null, 2) + "\n");
}

export function readSkillLock(stateDir: string): SkillLock {
  const p = join(stateDir, "config", "skills.lock.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as SkillLock) : {};
}

function writeSkillLock(stateDir: string, lock: SkillLock): void {
  const p = join(stateDir, "config", "skills.lock.json");
  mkdirSync(join(stateDir, "config"), { recursive: true });
  writeAtomic(p, Buffer.from(JSON.stringify(lock, null, 2) + "\n"));
}

/** 拉市场索引(skills.json)。 */
export async function loadSkillIndex(url: string, timeoutMs = 10_000): Promise<SkillIndex> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`skill 市场拉取失败(超时/网络 ${timeoutMs}ms):${url}——${String(e).slice(0, 80)}`);
  }
  if (!res.ok) throw new Error(`skill 市场拉取失败(${res.status}):${url}`);
  const idx = (await res.json()) as SkillIndex;
  if (!Array.isArray(idx.skills)) throw new Error(`skill 索引坏(缺 skills 数组):${url}`);
  return idx;
}

/** 索引条目 → 源仓(clone 面):repo 缺省时按 raw.githubusercontent URL 反推。 */
function entryRepo(entry: SkillIndexEntry, indexUrl: string): { repo: string; ref?: string } {
  if (entry.repo) return { repo: entry.repo, ...(entry.ref ? { ref: entry.ref } : {}) };
  const m = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\//.exec(indexUrl);
  if (m) return { repo: `https://github.com/${m[1]}/${m[2]}.git`, ref: entry.ref ?? m[3] };
  throw new Error(`skill ${entry.name}:条目缺 repo 且索引 URL 非 raw.githubusercontent 形态,无法反推源仓`);
}

/** 浅克隆源仓,读 path 子目录全部文件(拒绝符号链接/越权),返回 rel → bytes。 */
export function fetchSkillFiles(entry: SkillIndexEntry, indexUrl: string): Map<string, Buffer> {
  const { repo, ref } = entryRepo(entry, indexUrl);
  const tmp = mkdtempSync(join(tmpdir(), "cospi-skill-"));
  try {
    const dest = join(tmp, "repo");
    execFileSync("git", ["clone", "--depth", "1", ...(ref ? ["--branch", ref] : []), repo, dest], { stdio: "pipe" });
    rmSync(join(dest, ".git"), { recursive: true, force: true });
    const root = resolve(dest, entry.path);
    if (!root.startsWith(dest + sep) || !existsSync(root) || !statSync(root).isDirectory()) {
      throw new Error(`skill ${entry.name}:path 不在源仓内或不存在: ${entry.path}`);
    }
    const files = new Map<string, Buffer>();
    const walk = (rel: string): void => {
      for (const ent of readdirSync(join(root, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isSymbolicLink()) throw new Error(`skill ${entry.name}:符号链接不入包(逃逸面): ${r}`);
        if (ent.isDirectory()) {
          walk(r);
          continue;
        }
        if (!ent.isFile()) continue;
        files.set(r, readFileSync(join(root, r)));
      }
    };
    walk("");
    return files;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface SkillEnvDecl {
  /** 环境变量名(`- name: KEY` 行冒号前的段)。空串 = 形制错的声明(交给 skillEnvProblems 点名)。 */
  name: string;
  /** 该条声明其余键的原样文本(值已去引号与首尾空白;不做布尔/类型转换)。`_inline` = 整条写在 env: 同行(非块清单形)。 */
  extra: Record<string, string>;
}

/**
 * issue#149:解析 SKILL.md frontmatter 里 `env:` 打头的声明块(与 #101 插件 manifest env 节同思路;技能没有插件命名空间,键名直接写)。
 * 块清单形 = `env:` 独占一行 + 其后缩进行 `- name: KEY` / 缩进键值补全;`env:` 同行带内容一律当**形制错**交给校验面(宁可报错不静默错解析)。
 * 没有 env: 节 = 空数组(老技能零回归)。只回答「要哪些 key、各条声明了什么」;值永不进这条面。
 */
export function parseSkillEnvDecls(text: string): SkillEnvDecl[] {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1];
  if (fm === undefined) return [];
  const lines = fm.split(/\r?\n/);
  const start = lines.findIndex((l) => /^env:/u.test(l));
  if (start < 0) return [];
  const head = lines[start].slice(4).trim();
  if (head !== "") return [{ name: "", extra: { _inline: head } }];
  const out: SkillEnvDecl[] = [];
  let cur: SkillEnvDecl | null = null;
  for (const line of lines.slice(start + 1)) {
    if (!/^\s+\S/u.test(line)) break; // 首个非缩进行 = 块清单结束
    const pair = /^\s*(?:-\s+)?([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/u.exec(line);
    if (pair === null) {
      // 单行 flow mapping 形(`- {name: X, required: true}`)读不准就不静默装:读不到 = 形制错,点名报错。
      if (/^\s*-\s*\{/u.test(line)) out.push({ name: "", extra: { _inline: line.trim().slice(1).trim() } });
      continue;
    }
    const value = pair[2].trim().replace(/^["']|["']$/gu, "");
    if (pair[1] === "name" && line.includes("-")) {
      cur = { name: value, extra: {} };
      out.push(cur);
      continue;
    }
    if (cur !== null) cur.extra[pair[1]] = value;
  }
  return out;
}

/**
 * issue#149:env 声明形制校验(fail-closed;安装与 create --skills 都走这条闸):
 *  ① 变量名必须合 ENV_NAME_RE(缺 name / 写错 = 拒,静默放过等于「声明了却永远读不到」);
 *  ② 只认 name/required/secret/desc(出现 scope = 抄了插件的 private/shared 形制,技能没有插件命名空间);
 *  ③ required/secret 只认 true|false(布尔开关写错 = 拒,不猜)。
 * 返回可行动问题清单;空 = 形制合规。
 */
export function skillEnvProblems(text: string): string[] {
  const problems: string[] = [];
  for (const d of parseSkillEnvDecls(text)) {
    if (d.extra._inline !== undefined) {
      problems.push(`env 声明不是块清单形:env: 必须独占一行,声明逐条写在缩进层(- name: KEY / required: true / …);实得 "${d.extra._inline}"`);
      continue;
    }
    if (!ENV_NAME_RE.test(d.name)) problems.push(`env 声明 "${d.name || "(无名)"}" 变量名不合法(须 [A-Za-z_][A-Za-z0-9_]* 形)`);
    for (const [k, v] of Object.entries(d.extra)) {
      if (k === "name" || k === "desc") continue;
      if (k === "scope") problems.push(`env 声明 "${d.name}" 出现 scope:技能没有插件命名空间,直接写 name/required/secret/desc 就够`);
      else if (k === "required" || k === "secret") {
        if (v !== "true" && v !== "false") problems.push(`env 声明 "${d.name}" 的 ${k}: "${v}" 只认 true|false(缺省 = false,写错 = 整条读不到)`);
      } else problems.push(`env 声明 "${d.name}" 的键 "${k}" 没人会读(技能侧只认 name/required/secret/desc)`);
    }
  }
  return problems;
}

/** 五道安全硬闸(全部写盘前执行,fail-closed)。 */
export function skillSecurityGates(entry: SkillIndexEntry, files: Map<string, Buffer>): void {
  const problems: string[] = [];
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.name)) problems.push(`skill 名不合法: ${entry.name}`);
  // issue#97 分类校验门(必填+词表外拒,与 sha256 同款 fail-closed 纪律):缺/词表外一律拒装,报错点名补哪里。
  if (!entry.category) problems.push(`缺 category(fail-closed 拒装):在 skills.json 条目与 SKILL.md frontmatter 补 category(词表:${CATEGORY_IDS.join("/")})`);
  else if (!isCategory(entry.category)) problems.push(`category 不在封闭词表: ${entry.category}(词表:${CATEGORY_IDS.join("/")})`);
  for (const [rel, bytes] of files) {
    const clean = rel.split("\\").join("/");
    if (clean.includes("..") || clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) problems.push(`${rel}: 路径穿越/绝对路径`);
    if (isSensitivePath(rel)) problems.push(`${rel}: 敏感文件不入包`);
    const text = bytes.toString("utf8");
    if (findSecretText(text).length > 0) problems.push(`${rel}: 明文密钥特征`);
    // issue#149:SKILL.md 的 env 声明形制错 = 拒装(fail-closed);缺 required key 本身不拒(只给指引),坏声明才拒。
    if (rel.endsWith(".md")) for (const p of skillEnvProblems(text)) problems.push(`${rel}: env 声明——${p}`);
    if (rel.endsWith(".json")) {
    try {
      if (hasInlineSecrets(JSON.parse(text))) problems.push(`${rel}: 内联明文密钥字段`);
    } catch {
      // issue#65:损坏/带注释 JSON 走统一安全闸报错,不抛未捕获 SyntaxError。
      problems.push(`${rel}: JSON 损坏(解析失败,按安全闸拒绝)`);
    }
  }
  }
  const got = dirHash(files);
  // issue#65:sha256 缺失即违规(fail-closed:不可验证完整性不得装)。
  if (!entry.sha256) problems.push("索引条目缺 sha256(fail-closed 拒装:完整性不可验证)");
  else if (got !== entry.sha256) problems.push(`整目录 sha256 不匹配:期望 ${String(entry.sha256).slice(0, 12)}…,实得 ${got.slice(0, 12)}…`);
  if (problems.length) throw new Error(`skill ${entry.name} 安全闸拒绝(${problems.length} 处,fail-closed 零写入):\n  ${problems.join("\n  ")}`);
}

const hashFilesOnDisk = (dir: string, rels: string[]): Map<string, string> => {
  const out = new Map<string, string>();
  for (const rel of rels) {
    const p = join(dir, rel);
    out.set(rel, existsSync(p) && lstatSync(p).isFile() ? sha256(readFileSync(p)) : "");
  }
  return out;
};

/**
 * 安装/更新一个 skill(原子:校验全过才落盘)。
 * 冲突语义(不静默覆盖):目标 managed 文件被用户改过 → update 拒绝并报冲突;remove 只删未改过的。
 */
export function installSkill(stateDir: string, entry: SkillIndexEntry, files: Map<string, Buffer>, opts: { source: string; update?: boolean }): { installed: string[]; conflict: string[] } {
  skillSecurityGates(entry, files);
  const lock = readSkillLock(stateDir);
  const prev = lock[entry.name];
  const skillDir = join(stateDir, "skills", entry.name);
  const conflict: string[] = [];
  if (prev && opts.update) {
    const onDisk = hashFilesOnDisk(skillDir, Object.keys(prev.files));
    for (const [rel, h] of onDisk) if (h && h !== prev.files[rel]) conflict.push(rel);
    if (conflict.length) return { installed: [], conflict };
    if (prev.sha256 === entry.sha256) return { installed: [], conflict: [] }; // 已是最新
    for (const rel of Object.keys(prev.files)) rmSync(join(skillDir, rel), { force: true });
  } else if (prev || existsSync(skillDir)) {
    const rels = prev ? Object.keys(prev.files) : readdirSync(skillDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
    const onDisk = hashFilesOnDisk(skillDir, rels);
    for (const [rel, h] of onDisk) if (h && prev?.files?.[rel] && h !== prev.files[rel]) conflict.push(rel);
    if (!prev) conflict.push("(目录非本工具管理)");
    return { installed: [], conflict };
  }
  const hashes: Record<string, string> = {};
  for (const [rel, bytes] of files) {
    mkdirSync(join(skillDir, rel, ".."), { recursive: true });
    writeAtomic(join(skillDir, rel), bytes);
    hashes[rel] = sha256(bytes);
  }
  lock[entry.name] = {
    name: entry.name,
    version: entry.version,
    source: opts.source,
    sha256: entry.sha256 || dirHash(files),
    installedAt: new Date().toISOString(),
    files: hashes,
  };
  writeSkillLock(stateDir, lock);
  return { installed: Object.keys(hashes), conflict: [] };
}

/** 卸载:只删 lock 登记且未被用户改过的文件;改过的保留并报冲突。 */
export function removeSkill(stateDir: string, name: string): { removed: string[]; kept: string[] } {
  const lock = readSkillLock(stateDir);
  const prev = lock[name];
  if (!prev) throw new Error(`没有安装记录: ${name}`);
  const skillDir = join(stateDir, "skills", name);
  const onDisk = hashFilesOnDisk(skillDir, Object.keys(prev.files));
  const removed: string[] = [];
  const kept: string[] = [];
  for (const [rel, h] of onDisk) {
    if (h && h !== prev.files[rel]) kept.push(rel);
    else {
      rmSync(join(skillDir, rel), { force: true });
      removed.push(rel);
    }
  }
  // 目录只在清空后才删:用户自建文件在场就保留整个目录(不静默卷走)。
  if (existsSync(skillDir) && readdirSync(skillDir).length === 0) rmSync(skillDir, { recursive: true });
  delete lock[name];
  writeSkillLock(stateDir, lock);
  return { removed, kept };
}
