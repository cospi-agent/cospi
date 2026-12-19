// issue#162:全局实例登记表——「这台机器上有过哪些 cospi 实例」的唯一真源。
// 为什么存在:插件形态的 agent 适配器(magpie)只认一个**固定**检测锚点——agent.js 的 `dir`
// 经宿主 `pluggedPath(home, …)` 展开(~ = $HOME / %USERPROFILE%),目录里至少要有一个非 leftover
// 条目才算 Detected。而 cospi 的实例目录不固定:personal 默认 ~/.cospi,team/plain 落当前目录 /
// --dir / COSPI_HOME。锚点写死 ~/.cospi 时,建在别处的实例永远检测不到 → 锚点改指本登记表专用
// 子目录,登记必须在任意落点的 create 成功后发生,卸载/体检要成对清理(空了就把文件+目录删掉,
// 不给假阳性留锚点)。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { MANIFEST_NAME } from "./manifest.ts";

/** 登记表专用子目录(相对 home)。不能取 ~/.local/share/cospi 本身:那里另有 qs-workspace/qs-venv 用途,会永远 Detected。 */
export const REGISTRY_DIR_REL = join(".local", "share", "cospi", "instances");
export const REGISTRY_FILE = "instances.json";

export interface InstanceEntry {
  /** 实例根目录(含 cospi.json 的那一层,绝对路径)。 */
  dir: string;
  /** 建它时用的模板档位(plain/personal/team 或 --template 给的 spec)。 */
  kit: string;
  /** 展示名=目录 basename(登记表的消费方只要"这台机器上有过哪些实例",不参与鉴权)。 */
  name: string;
  /** 最后一次登记时间(ISO;重复 create 同一目录=刷新)。 */
  lastSeen: string;
}

/** 路径键:分隔符与尾斜杠归一(Windows 反斜杠要和 POSIX 认出同一个实例)。 */
const keyOf = (p: string): string => p.replace(/[\\/]+$/u, "").replaceAll("\\", "/");

/** 同一实例目录判定(登记表按 dir 幂等;Windows 路径大小写不敏感,POSIX 才严格区分)。 */
export function sameDir(a: string, b: string): boolean {
  return (process.platform === "win32" ? keyOf(a).toLowerCase() : keyOf(a)) === (process.platform === "win32" ? keyOf(b).toLowerCase() : keyOf(b));
}

/** 登记表目录:恒为 <home>/.local/share/cospi/instances——必须与 packages/magpie-plugin/agent.js 的 dir 锚点逐字同形。 */
export function registryDir(home: string = homedir()): string {
  return join(home, REGISTRY_DIR_REL);
}

/**
 * 实例标记:合法 cospi.json(version:1 + 顶层白名单数组)。
 * 两处在用:`cospi uninstall` 的安全闸(没它=不是实例,拒绝删除)、登记表读侧自愈(缺它=该实例已不存在)。
 */
export function isInstanceRoot(dir: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), "utf8")) as { version?: unknown; topLevel?: unknown };
    return m.version === 1 && Array.isArray(m.topLevel);
  } catch {
    return false;
  }
}

/** 读登记表原文(缺文件/坏 JSON=空表,不抛)。 */
function readEntries(dir: string): InstanceEntry[] {
  try {
    const raw = JSON.parse(readFileSync(join(dir, REGISTRY_FILE), "utf8")) as { instances?: unknown };
    if (!Array.isArray(raw.instances)) return [];
    return raw.instances.filter((e): e is InstanceEntry => {
      const r = e as Partial<InstanceEntry>;
      return typeof r?.dir === "string" && typeof r?.kit === "string" && typeof r?.lastSeen === "string";
    });
  } catch {
    return [];
  }
}

/** 还活着的条目(目录仍在且 cospi.json 合法)与失效条目分开:读侧自愈的判据,由写侧收口。 */
export function readRegistry(dir: string = registryDir()): { live: InstanceEntry[]; stale: InstanceEntry[] } {
  const live: InstanceEntry[] = [];
  const stale: InstanceEntry[] = [];
  for (const e of readEntries(dir)) (isInstanceRoot(e.dir) ? live : stale).push(e);
  return { live, stale };
}

/** 剪掉失效条目(目录已删/已无合法 cospi.json)与 `exclude`(=刚被卸载的那个实例)。 */
function pruneEntries(entries: readonly InstanceEntry[], exclude?: string): InstanceEntry[] {
  return entries.filter((e) => (exclude === undefined || !sameDir(e.dir, exclude)) && isInstanceRoot(e.dir));
}

/** 落盘:空表=删文件并把空目录一并删掉(锚点没了 → 宿主检测回 Missing,不给假阳性)。 */
function writeEntries(entries: readonly InstanceEntry[], dir: string): void {
  const file = join(dir, REGISTRY_FILE);
  if (entries.length === 0) {
    rmSync(file, { force: true });
    // 收口只在同层已空时做:同层不许再有别的用途(那条约束就是本目录存在的前提)。
    if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, instances: [...entries] }, null, 2) + "\n");
}

/** 登记一条实例(按 dir 幂等 upsert)。写穿时顺手剪掉失效条目:登记表只反映当前事实。 */
export function registerInstance(root: string, kit: string, dir: string = registryDir()): void {
  const rest = pruneEntries(readEntries(dir), root);
  writeEntries([...rest, { dir: root, kit, name: basename(root), lastSeen: new Date().toISOString() }], dir);
}

/** 注销一条实例(=cospi uninstall 的正门):顺带剪别处手动 rm -rf 留下的失效条目;剪空=删文件+专用子目录。 */
export function unregisterInstance(root: string, dir: string = registryDir()): { removed: number; empty: boolean } {
  const before = readEntries(dir);
  const next = pruneEntries(before, root);
  writeEntries(next, dir);
  return { removed: before.length - next.length, empty: next.length === 0 };
}

/** 只剪失效条目(=cospi doctor --prune 的读侧自愈):活着的实例一条不动。 */
export function pruneRegistry(dir: string = registryDir()): { removed: number; empty: boolean } {
  const before = readEntries(dir);
  const next = before.filter((e) => isInstanceRoot(e.dir));
  writeEntries(next, dir);
  return { removed: before.length - next.length, empty: next.length === 0 };
}
