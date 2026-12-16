// issue#74 本地宿主组件面契约(按需组合):纯域核心只认这组缝,不认磁盘/Git。
// 本地全量实现 createLocalFace 在 paths.ts(本地面),由装配侧(openEngine)选择;纯域/云端传 PURE_HOST
// → 相关本地行为整体降级(零磁盘、无 Git 脏门)。能力不裁剪:变更追溯/版本隔离由 #76 契约层承接。

/** 票面资产打点(issue#13):资产 commit + dirty 标记 + 三态。 */
export interface AssetStamp {
  assetSha: string;
  assetDirty: boolean;
  assetState: "clean" | "dirty" | "unknown";
}

export interface AssetGate {
  /** 资产版本打点:本地=git HEAD sha + dirty 三态;纯域/云端=版本对象摘要(#76)。 */
  stamp(): AssetStamp;
  /** 脏门(issue#13):dirty/unknown + 不可逆/自进化 → fail-closed;normal 票打标放行。 */
  check(tier: "normal" | "irreversible" | "selfdev", stamp: AssetStamp): void;
}

/** 本地宿主能力面:Engine 的磁盘/Git 行为全部走这组缝(未注入=纯域模式,见 PURE_HOST)。 */
export interface EngineHost {
  /** 票面资产打点 + 脏门。 */
  asset: AssetGate;
  /** 状态目录与工作目录保证(本地=mkdir)。 */
  ensureDirs(stateDir: string): void;
  /** 工程 .env 文本(凭据名单扫描面;本地=fs 读)。 */
  envTexts(): string[];
  /** 会话目录文件 mtime(热度/停滞判定;本地=fs 扫盘)。 */
  sessionMtimes(dir: string): number[];
  /** 会话目录回收(磁盘治理):返回是否真的删了。 */
  removeDir(dir: string): boolean;
  /** ExecRegistry 名册原文(`<stateDir>/executors.json`;null=缺失=空名册)。 */
  executorsJson(): string | null;
  /** 审批模板注册表原文(`<stateDir>/approval-templates.json`;null=缺失)。 */
  approvalTemplatesJson(): string | null;
}

/** 纯域模式:零磁盘、无 Git 脏门——票面资产记 `(pure)`,名册/模板按缺失处理,会话热度恒冷。 */
export const PURE_HOST: EngineHost = {
  asset: {
    stamp: () => ({ assetSha: "(pure)", assetDirty: false, assetState: "unknown" }),
    check: () => {},
  },
  ensureDirs: () => {},
  envTexts: () => [],
  sessionMtimes: () => [],
  removeDir: () => false,
  executorsJson: () => null,
  approvalTemplatesJson: () => null,
};
