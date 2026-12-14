/**
 * 插件管理(§48):插件**留在本地**——用户插件住 `<stateDir>/plugins/`,随 state 目录一起备份/迁移;
 * 仓库里的 `extensions/` 只是内置参照。安装源两态:本地目录(文件/目录批量)或插件市场(JSON registry)。
 *
 * 市场契约(marketplace.json):
 *   { "name": "...", "plugins": [ { name, version?, description?, permissions: string[],
 *       entry?: "<url>", file?: "<相对 registry 的路径>", sha256?: "<hex>", author? } ] }
 * 安装=拉文件进 plugins/ + 登记 extensions.json(带 source 溯源);重装同名=升级覆盖(幂等)。
 * 信任模型:插件=受信代码(进程内无沙箱);市场只解决**分发**,permissions 是授予清单(装载时硬闸再执法)。
 */
export interface PluginSource {
    kind: "local" | "marketplace";
    /** 本地路径或市场 URL(溯源/升级用) */
    ref: string;
    version?: string;
}
export interface PluginEntry {
    module: string;
    name: string;
    enabled: boolean;
    permissions: string[];
    config?: unknown;
    requires?: string[];
    /** 管理器附加的溯源字段(ExtensionHost 忽略) */
    source?: PluginSource;
}
export interface MarketplacePlugin {
    name: string;
    version?: string;
    description?: string;
    permissions: string[];
    entry?: string;
    file?: string;
    sha256?: string;
    author?: string;
}
export interface MarketplaceIndex {
    name?: string;
    plugins: MarketplacePlugin[];
}
export declare function listPlugins(stateDir: string): (PluginEntry & {
    installed: boolean;
})[];
export declare function setEnabled(stateDir: string, name: string, enabled: boolean): boolean;
/** 卸载:登记移除;文件只删 `<stateDir>/plugins/` 下的(仓库内置插件的文件永不动)。 */
export declare function removePlugin(stateDir: string, name: string): {
    removed: boolean;
    fileRemoved: boolean;
};
export interface InstallResult {
    entry: PluginEntry;
    path: string;
    warnings: string[];
}
/**
 * 安装:spec=本地 .ts 文件 / 本地目录(批量) / 市场插件名(配 from=marketplace.json URL)。
 * 市场条目带 sha256 时校验;重装同名=升级覆盖。
 */
export declare function installPlugin(opts: {
    stateDir: string;
    spec: string;
    from?: string;
}): Promise<InstallResult[]>;
/** 只看不装:市场条目或本地文件的元信息(权限/版本/来源)。 */
export declare function inspectPlugin(opts: {
    spec: string;
    from?: string;
}): Promise<{
    name: string;
    version?: string;
    description?: string;
    permissions: string[];
    source: string;
}>;
