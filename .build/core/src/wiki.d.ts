import type { DatabaseSync } from "node:sqlite";
export interface WikiHit {
    repo: string;
    path: string;
    title: string;
    snippet: string;
    score: number;
    source: string;
}
export interface WikiPageRef {
    path: string;
    title: string;
    size: number;
    mtime: string;
    source: string;
}
export interface WikiPage {
    repo: string;
    path: string;
    title: string;
    content: string;
    mtime: string;
}
/**
 * Search index over deepwiki output (.md files under <stateDir>/wiki/<repo>/).
 * FTS5 trigram tokenizer → 中文子串可查;1-2 字短词走 LIKE 退路(语料小,代价可忽略)。
 * 增量:每次查询前 stat 扫描,只有 mtime/size 变化的文件才重读重索引——无需 cron,插件写完即搜得到。
 */
export declare class WikiIndex {
    private readonly db;
    private readonly dir;
    constructor(db: DatabaseSync, wikiDir: string, opts?: {
        readOnly?: boolean;
    });
    /** Bring the index in sync with the files on disk. Cheap when nothing changed. */
    sync(): void;
    /** 页级 ACL(§33.5):"public" 或 person id JSON 数组;无行=public。写入即校验,库里不会有脏 JSON。 */
    setAcl(repo: string, path: string, acl: string[] | "public", source?: string): void;
    /**
     * 外部源落同一索引(§45):repo=源名,path=源内文档 id;无文件行,不参与磁盘清扫。
     * 入库即 FTS 可搜;acl 每次同步重写(权限变更感知靠源重发该文档)。
     */
    upsertPage(input: {
        repo: string;
        path: string;
        title: string;
        body: string;
        source: string;
        acl?: "public" | string[];
        mtime?: number;
    }): boolean;
    /** 外部源删除(delta 契约:源报 deleted 即删;ACL 行连带清理不留僵尸)。 */
    removePage(repo: string, path: string): void;
    /** 增量同步游标(§45):按源一格,重启不丢。 */
    syncCursor(source: string): string | null;
    setSyncCursor(source: string, cursor: string): void;
    private aclMap;
    /** 检索期过滤:一份索引,谓词在宿主。无 ACL 行/public=可见;数组=仅列名 person;坏值=fail-closed 不可见。 */
    private static visible;
    search(query: string, opts?: {
        repo?: string;
        limit?: number;
        person?: string;
        all?: boolean;
        source?: string;
    }): WikiHit[];
    /** 取页前鉴权用:该页对主体是否可看(all=admin 旁路)。 */
    viewable(repo: string, path: string, person: string | undefined, all?: boolean): boolean;
    tree(opts?: {
        person?: string;
        all?: boolean;
    }): {
        repo: string;
        pages: WikiPageRef[];
    }[];
    /** Read one page; null on traversal attempts or missing files. */
    page(repo: string, path: string): WikiPage | null;
    private listMd;
}
