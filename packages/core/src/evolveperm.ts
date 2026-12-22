/**
 * 自进化验收链完整性(#177 主链①② / #178 A2 / #184 Validator 同一纪律)。
 *
 * 被引用的验收链名必须在**解析根**里查得到:0 命中 = 假锚点(摘要里标 ✓、实际跑不起来)。
 * 前车之鉴(#176):`l3-replay-test.mjs` 已删(`dc53183`)、`test:unit` 从来不存在,却都被写成
 * 「跑 X 链 ⇒ 全绿」的验收依据;而实存的那条叫 `l3-replay.mjs`。所以「跑不起来的链名」= 空链,
 * 不作实现依据,也不许被记成「已验收」(= 静默吞)。
 *
 * 与 `packages/cli/src/marketresolve.ts` 的分工(两码事,别混打包):那边解析**主链从哪来**
 * (`mainRepoRoot`/`chainSourcesOf`/`chainGates`),这边判定**被点名的链名查不查得到**。
 * 纯函数、零网络、零具体来源名(`concept-audit.mjs` 扫 `packages/core/src` 的 BANNED 词表)。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** 解析根 = 可能在某处存在该链名的目录(状态面 / worktree / 主仓 checkout)。 */
export type ChainRoots = readonly string[];

/** 白名单逃生口三件:缺任一件 ⇒ 降级提案制(#177 主链②)。 */
export interface EvolveWhitelist {
  /** 只有字面量 `"whitelist"` 才算开了逃生口;其余(含缺省)= 提案制。 */
  perm?: string;
  /** 件①可回滚:该档升级链 id(缺 = 不可回滚)。 */
  chain?: string;
  /** 件①配套:升级期是否跑两树 sha256 面比对(未标 = 按「没有快照比对」算)。 */
  snapshot?: boolean;
  /** 件③可复验:回放链名(相对仓根;0 命中 = 按「不可复验」算,不给 ✓)。 */
  replay?: string;
  /** 合法的「0 命中/空链」名单:这些不是链名,不点名。缺省 = 空 ⇒ 任何 0 命中引用都算未验证。 */
  chains?: string[];
}

/**
 * 三类可核引用:①带目录限定的脚本路径 ②`file:` 本地链 id ③`l2:`/`l3:` 主链 id。
 * 裸词(`test:unit`)与不带目录限定的裸文件名**故意不匹配**:那种写法定位不到真仓、
 * 也最容易数错(#179 A1/A2 把这类记为假锚点),不在判定范围内。
 */
const CHAIN_ID = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:mjs|sh)|file:[^\s,;)】]+|l[23]:[A-Za-z0-9_-]+/g;

/** 反查扫描面:只在可能有链/脚本的目录里找,别把整仓读进内存。 */
const SCAN_DIRS = ["tools", ".github/workflows"];
const MAX_FILES = 4000;

function walk(dir: string, out: string[]): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= MAX_FILES) return out;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name.startsWith(".") && e.name !== ".github") continue;
      walk(p, out);
    } else {
      out.push(p);
    }
  }
  return out;
}

/** 去掉 `file:` 前缀与主机段,还原成可 stat 的路径;还原不出 = 不可核。 */
function toFile(name: string): string | null {
  if (!name.startsWith("file:")) return name;
  const p = name.slice("file:".length).replace(/^\/\/+/, "").replace(/\\/g, "/");
  const seg = p.indexOf("/");
  return seg < 0 ? null : p.slice(seg + 1);
}

/** 文本里出现过这个链名 = 它是被当真链引用过的,不是编造的。 */
function namedIn(root: string, name: string): boolean {
  for (const dir of SCAN_DIRS) {
    for (const f of walk(join(root, dir), [])) {
      let text;
      try {
        if (statSync(f).size > (4 << 20)) continue;
        text = readFileSync(f, "utf8");
      } catch {
        continue;
      }
      if (text.includes(name)) return true;
    }
  }
  return false;
}

/**
 * 一个引用能不能核验:
 *  - 脚本路径 → 任一解析根里存在即可(主仓自验直读允许相对 cwd,零网络);
 *  - `file:` 本地链 → 还原成路径后逐根探;
 *  - `l2:`/`l3:` 主链 id → 主仓**没有 id 登记表**(§4.2 只登记模块),所以判「源码里引用过没有」,
 *    0 命中 = 编造的 id(例:`l3:chatui`/`l3:docs-bridge` 两仓 0 命中)。
 */
export function chainResolvable(name: string, roots: ChainRoots): boolean {
  if (/^l[23]:/.test(name)) return roots.some((r) => namedIn(r, name));
  const f = toFile(name);
  if (!f) return false;
  if (roots.some((r) => existsSync(join(r, f)))) return true;
  const base = f.split("/").pop() ?? "";
  return roots.some((r) => existsSync(join(r, "tools", base)));
}

/** 抽取被引用的验收链名(摘要构造与硬闸②共用同一口径,防两侧口径漂)。 */
export function chainNames(text: string): string[] {
  return Array.from(new Set(text.match(CHAIN_ID) ?? []));
}

/**
 * 0 命中/未验证引用(= 未验证、不作依据)。
 * `allow` 缺省空 ⇒ fail-closed:写不出「真仓存在且 0 引用」锚点的引用一律拦下并点名。
 */
export function unresolvedChains(text: string, roots: ChainRoots, allow: readonly string[] = []): string[] {
  return chainNames(text).filter(
    (n) => !chainResolvable(n, roots) && !allow.some((a) => a === n || (a.endsWith("/*") && n.startsWith(a.slice(0, -2)))),
  );
}

/** 白名单三件齐不齐(只数件数,不信自评;回放链 0 命中同样算不齐)。 */
export function whitelistComplete(cfg: EvolveWhitelist | null | undefined, roots: ChainRoots): boolean {
  if (!cfg || cfg.perm !== "whitelist") return false;
  if (!cfg.chain?.trim() || cfg.snapshot !== true) return false;
  const replay = cfg.replay?.trim();
  if (!replay) return false;
  const script = replay.replace(/^node\s+/, "").split(" ")[0] ?? "";
  return chainResolvable(script, roots) || chainResolvable(join("tools", script.split("/").pop() ?? ""), roots);
}
