/**
 * GitHub 专用适配别名(issue #61):实现收口在 ./git-mr.ts(多 provider:GitHub/GitHub Enterprise/
 * GitLab/Gitea/纯 Git,按 remote 自动识别)。本文件仅为旧配置(module: github-mr)保兼容——
 * 与 git-mr 同时启用会撞 create_mr 全局效果的唯一处理器(直接抛错),二选一。
 */
export { default } from "./git-mr.ts";
export type { GitMrConfig as GitHubMrConfig } from "./git-mr.ts";
