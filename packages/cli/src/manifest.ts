// ---------- 标准目录 manifest(cospi create) ----------
// create 策略模块(issue#14):core 不点名用户目录——MANIFEST/白名单/create 形制归 cli。
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { NodeIdentity } from "@cospi/core";

export const MANIFEST_NAME = "cospi.json";

/** 顶层白名单写死:create 只生成这些,别的不进树。 */
// 顶层白名单 = 模板可叠面 + create 脚手架面(两处共用同一真源,不在 template.ts 重抄)。
// `tests/` 与 `bundles/` = 数字员工工程形态(§11-⑧ 已定);`functions/` = 固化函数代码面(§13-1 四子面之一,
// 与 `VERSIONED_DIRS` 对账 ⇒ 不再出现「已在版本层但不在顶层面」的可寻址/授权脱节)。
export const TOP_LEVEL_WHITELIST = ["hooks", "skills", "workflows", "config", "workspaces", "plugins", "functions", "tests", "bundles"] as const;

export interface CreateManifest {
  version: 1;
  createdAt: string;
  topLevel: string[];
  runtime: string;
  /** issue#52 节点身份:稳定短 ID(生成一次后不变);多机同步/主从协同的信封 from。 */
  node_id?: string;
  /** issue#52 节点角色:primary=常驻主节点(缺省)/ satellite=便携从节点(手改;插件 only_on 门据此互斥)。 */
  role?: "primary" | "satellite";
}

/** 稳定短节点 ID(8 hex;首建/首启生成后不变)。 */
export function newNodeId(): string {
  return randomBytes(4).toString("hex");
}

export function buildManifest(runtimeRel: string): CreateManifest {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    topLevel: [...TOP_LEVEL_WHITELIST],
    runtime: runtimeRel,
    node_id: newNodeId(),
    role: "primary",
  };
}

/**
 * issue#52 / issue#321:读取节点身份。**缺 `node_id` 直接抛,不补生成** ——
 * 静默补生成会把「这台机器没有节点身份」伪装成「有」:跨节点信封的 `from` 与 trigger 第一段都读它,
 * 补出来的 id 每次可能不同,而 `@local/…` 会被判成跨节点。配置坏了就该报「配置坏了」。
 * role 尊重现值(便携节点手改 satellite),缺省 primary。
 */
export function ensureNodeIdentity(home: string): NodeIdentity {
  const m = readManifest(home);
  if (!m) throw new Error(`节点身份无处安放:${home} 没有 ${MANIFEST_NAME}`);
  if (!m.node_id) throw new Error(`节点身份缺失:${MANIFEST_NAME} 没有 node_id —— 必填,不自动补生成`);
  return { id: m.node_id, role: m.role === "satellite" ? "satellite" : "primary" };
}

export function readManifest(home: string): CreateManifest | null {
  const p = join(home, MANIFEST_NAME);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as CreateManifest;
}

/**
 * P0-1 运行根对齐:state 根解析 = COSPI_HOME(绝对覆写)→ cwd 最近祖先里的 cospi.json(create 标记的仓库根)
 * → 兼容回退 <cwd>/.cospi。cospi create 建在哪,cospi start/doctor 就跑在哪——同一棵树,绝不错位。
 */
export function resolveStateDir(cwd: string = process.cwd(), env: { COSPI_HOME?: string } = process.env): string {
  if (env.COSPI_HOME) return resolve(env.COSPI_HOME);
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, MANIFEST_NAME))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(cwd, ".cospi");
}
