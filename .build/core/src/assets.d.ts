/**
 * 资产面(资产系统):AI 临时产出、导出物、网页归档统一落此。S3 形接口——
 * key=逻辑路径(任意层级),bytes+元数据同店;默认本地文件后端,S3 后端可按同接口替换。
 */
export interface AssetMeta {
    key: string;
    size: number;
    content_type: string;
    created_ts: string;
    /** 过期即删(sweep 执行);null=跟随默认保留策略 */
    expires_ts: string | null;
    /** 已归档(冷存 archive/ 检索仍可 get) */
    archived: boolean;
    ticket: string | null;
}
export interface AssetPutInput {
    contentType?: string;
    expiresTs?: string | null;
    ticket?: string | null;
}
export interface AssetStore {
    put(key: string, data: Buffer | string, meta?: AssetPutInput): AssetMeta;
    get(key: string): {
        meta: AssetMeta;
        data: Buffer;
    } | null;
    head(key: string): AssetMeta | null;
    list(prefix?: string): AssetMeta[];
    delete(key: string): boolean;
}
/** 保留策略(天):活跃→(archiveAfter)→冷存→(deleteAfter)→删。expires_ts 显式过期优先于一切。 */
export interface SweepPolicy {
    archiveAfterDays: number;
    deleteAfterDays: number;
}
export declare const DEFAULT_SWEEP: SweepPolicy;
export declare class LocalAssetStore implements AssetStore {
    private readonly objects;
    private readonly metaDir;
    private readonly archive;
    constructor(root: string);
    private metaPath;
    private dataPath;
    put(key: string, data: Buffer | string, meta?: AssetPutInput): AssetMeta;
    head(key: string): AssetMeta | null;
    get(key: string): {
        meta: AssetMeta;
        data: Buffer;
    } | null;
    list(prefix?: string): AssetMeta[];
    delete(key: string): boolean;
    /** 定期归档/删除:expires_ts 过期即删;活跃超 archiveAfter 进冷存;冷存超 deleteAfter 删。 */
    sweep(policy?: SweepPolicy, now?: number): {
        archived: number;
        deleted: number;
    };
}
/** 网页/文件归档为资产(资产系统入口之一):内容+类型+票归属一步落库。 */
export declare function archivePage(store: AssetStore, key: string, html: string, opts?: {
    ticket?: string;
    expiresTs?: string;
}): AssetMeta;
/** 文件资产化(AI 临时产出捕获):读本地文件进店,meta 记来源票。 */
export declare function putFile(store: AssetStore, key: string, filePath: string, opts?: {
    ticket?: string;
    contentType?: string;
    expiresTs?: string;
}): AssetMeta;
