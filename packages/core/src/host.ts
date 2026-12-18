// issue#74 本地宿主组件面契约(按需组合):纯域模式(PURE_HOST)不落盘、无本地门;
// 本地全量实现 createLocalFace 在 paths.ts(本地面),由装配侧选择(local.ts / openEngine)。
// issue#76 新口径:票面版本戳=manifest digest(内容可核验)——旧 assetVersion() HEAD sha + dirty 三态废弃,不并存。

export interface AssetStamp {
  /** 票面版本戳 = manifest digest(内容寻址;版本永远可核验,dirty 也能出版本 → 永远可回滚)。 */
  digest: string;
  /** 读不出的条目(显式标记,不静默):高风险档据此 fail-closed(issue#13 旧脏门的接任者)。 */
  unverified: string[];
}

export interface AssetGate {
  /** 票面资产打点:本地=声明面+执行面的 manifest digest;纯域/云端=部署版本对象摘要。 */
  stamp(): AssetStamp;
  /** 门:不可核验(unverified 非空/版本戳缺失)在不可逆/自进化档 fail-closed;普通票打标继续。 */
  check(tier: "normal" | "irreversible" | "selfdev", stamp: AssetStamp): { runnable: boolean; flagged: boolean };
}

/** 不可核验票面资产(高风险档拦截)。 */
export class AssetStampError extends Error {}

export function checkAssetStamp(tier: "normal" | "irreversible" | "selfdev", stamp: AssetStamp): { runnable: boolean; flagged: boolean } {
  const flagged = stamp.unverified.length > 0 || !stamp.digest;
  if (tier !== "normal" && flagged) {
    throw new AssetStampError(`不可核验票面资产(${stamp.unverified.length} 项读不出${stamp.digest ? "" : ",版本戳缺失"}):${stamp.unverified.slice(0, 3).join(",")}`);
  }
  return { runnable: true, flagged };
}

/** issue#74 本地宿主组件面(按需组合):`createLocalFace(stateDir)`=本地全量;`PURE_HOST`=纯域模式(零磁盘、无门)。 */
export interface EngineHost {
  asset: AssetGate;
  /** 状态目录与工作目录保证(本地=mkdir)。 */
  ensureDirs(stateDir: string): void;
  /** 工程 .env 文本(凭据名单扫描面;本地=fs)。 */
  envTexts(): string[];
  /** 会话目录文件 mtime(热度/停滞判定;本地=fs 扫盘)。 */
  sessionMtimes(dir: string): number[];
  /** 会话目录回收(磁盘治理;返回是否真删了)。 */
  removeDir(dir: string): boolean;
  /** ExecRegistry 名册原文(`executors.json`;缺失=null=空名册=闸门关闭)。 */
  executorsJson(): string | null;
  /** 审批模板注册表原文(`approval-templates.json`;缺失=null)。 */
  approvalTemplatesJson(): string | null;
  /** issue#104 阶段允许转移表原文(`config/stages.json`,资产版本层;缺失=null=出厂默认)。 */
  stagesJson(): string | null;
  /** issue#105 外部状态映射表原文(`config/sync-map.json`,资产版本层;缺失=null=出厂默认)。 */
  syncMapJson(): string | null;
}

export const PURE_HOST: EngineHost = {
  asset: {
    stamp: () => ({ digest: "(pure)", unverified: [] }),
    check: () => ({ runnable: true, flagged: false }),
  },
  ensureDirs: () => {},
  envTexts: () => [],
  sessionMtimes: () => [],
  removeDir: () => false,
  executorsJson: () => null,
  approvalTemplatesJson: () => null,
  stagesJson: () => null,
  syncMapJson: () => null,
};
