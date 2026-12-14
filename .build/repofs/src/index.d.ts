export interface RepoMeta {
    url: string;
    default_branch: string;
    added_ts: string;
}
export interface BranchInfo {
    branch: string;
    head: string;
    date: string;
    subject: string;
}
export interface StackResult {
    ok: boolean;
    stack: string;
    merged: string[];
    conflict?: string;
    pushed?: string;
}
export declare const ticketBranch: (ticketId: string) => string;
/**
 * git 原语层(R9):托管仓库 = <stateDir>/repos/<name> 全量 clone(兼作 but 工作区);
 * 每个 Assignment 一个 worktree + `cospi/<ticket>` 分支(物理并发);
 * 集成面两条路:git-only stack(CI/默认)或 but 桥接(land 直进主干,人逐条放行)。
 */
export declare class RepoFs {
    private readonly stateDir;
    private readonly reposDir;
    readonly worktreesDir: string;
    private readonly metaFile;
    private readonly butBin;
    constructor(stateDir: string, opts?: {
        butPath?: string;
    });
    list(): Record<string, RepoMeta>;
    private saveMeta;
    private meta;
    /** 集成/提交用的主干引用:优先 origin/<default>。 */
    private baseRef;
    add(name: string, url: string): RepoMeta;
    sync(name: string): void;
    /** 每 Assignment 一个 worktree(物理并发隔离);同 ticket 重入(崩溃续跑)复用原 worktree。 */
    worktree(name: string, ticketId: string): string;
    /** worker 跑完后收口:脏改动全部提交到工单分支(pi 自己提交过的就跳过)。 */
    commitAll(name: string, ticketId: string, message: string): string | null;
    branches(name: string): BranchInfo[];
    /**
     * git-only 集成:stack 分支按序 merge 各工单分支;冲突→abort 该条并如实报告(栈停在最后成功点)。
     * --push 才推 origin。CI/无 but 环境的默认路径。
     */
    integrate(name: string, tickets: string[], opts?: {
        push?: boolean;
    }): StackResult;
    hasBut(): boolean;
    /**
     * GitButler 桥接:逐条 `but apply` + `but merge --yes` → 直接 land 到主干并推 origin。
     * 人逐条放行语义:失败即停,已成功的不回滚(but 已推远端)。
     */
    integrateBut(name: string, tickets: string[]): StackResult;
}
