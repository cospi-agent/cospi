import type { PluginApi } from "@cospi/plugin";

/**
 * Git 托管变更单(MR/PR)内置插件(issue #33 进化流出站面)。
 *
 * - 出站:create_mr 效果(核心经 outbox 入队,once_key 防重复建单)→ 托管平台 API 建 MR;
 *   重放不重复建(先查 head 分支已有单即归并复用;并发撞 422 也归并到既有单)。
 *   失败抛回效果队列,退避重试复用原行——回写失败重试不重复生效。
 * - 描述固定五段(核心装配、本插件原样落 body):需求来源(ticket/发起人/渠道)、变更摘要、
 *   自动验收结果(命令+通过率)、风险与回滚命令、互审意见(如有)。
 * - 建成回执:mr_created 效果(once 键)→ 核心补报告链接并经原渠道回推(im_notify 恰好一次,
 *   群聊产出只回发起人的隔离随渠道 notify 执法)。
 * - 网络面可注入:cfg.fetch 缺省 globalThis.fetch——测试零网络。
 *
 * 平台 API 只在本插件出现;core 零平台名。
 */

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface MrConfig {
  /** 托管平台仓库 slug(owner/name)。 */
  repo: string;
  /** 目标分支,缺省 main。 */
  base?: string;
  /** 平台访问凭据(只在本插件内拼 header)。 */
  token?: string;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

export default function setup(api: PluginApi, cfg: MrConfig): void {
  if (!cfg?.repo || !/^[^\s/]+\/[^\s/]+$/.test(cfg.repo)) throw new Error("github-mr: repo 必填(owner/name)");
  const targetBase = cfg.base ?? "main";
  const owner = cfg.repo.split("/")[0] ?? "";
  const doFetch: FetchLike = cfg.fetch ?? ((u, i) => fetch(u, i)); // DI 边界:注入面/全局面同形
  const headers = (extra: Record<string, string>): Record<string, string> => ({
    accept: "application/vnd.github+json",
    ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
    ...extra,
  });

  api.onEffect("create_mr", async (p) => {
    const ticketId = typeof p.ticketId === "string" ? p.ticketId : "";
    const branch = typeof p.branch === "string" ? p.branch : "";
    const title = typeof p.title === "string" ? p.title : "";
    const description = typeof p.description === "string" ? p.description : "";
    if (!ticketId || !branch) throw new Error("create_mr: 缺 ticketId/branch(fail-fast)");

    // 幂等锚:head 分支已有单 → 归并复用,绝不重复建单(handler 重执行也安全)。
    const findExisting = async (): Promise<string> => {
      const res = await doFetch(
        `https://api.github.com/repos/${cfg.repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all`,
        { headers: headers({}) },
      );
      if (!res.ok) return "";
      const arr: unknown = await res.json();
      if (!Array.isArray(arr)) return "";
      for (const item of arr) {
        if (item && typeof item === "object" && "html_url" in item && "head" in item) {
          const head: unknown = item.head;
          const ref = head && typeof head === "object" && "ref" in head ? head.ref : undefined;
          if (ref === branch && typeof item.html_url === "string") return item.html_url;
        }
      }
      return "";
    };

    let url = await findExisting();
    if (!url) {
      const res = await doFetch(`https://api.github.com/repos/${cfg.repo}/pulls`, {
        method: "POST",
        headers: headers({ "content-type": "application/json" }),
        body: JSON.stringify({ title, head: branch, base: targetBase, body: description }),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 422) {
        // 并发/重放撞既有单:归并到既有单,不重复建。
        url = await findExisting();
      } else if (!res.ok) {
        throw new Error(`create MR ${res.status}`); // 抛回效果队列:退避重试复用原行
      } else {
        const created: unknown = await res.json();
        if (created && typeof created === "object" && "html_url" in created && typeof created.html_url === "string") {
          url = created.html_url;
        }
      }
    }
    if (!url) throw new Error("create MR: 未取到变更单链接");

    // 建成回执:核心补报告链接,经原渠道回推(im_notify 恰好一次,群聊产出隔离)。
    api.effect({ kind: "mr_created", payload: { ticketId, url }, once: `mr_created:${ticketId}` });
    api.log(`变更单已建: ${url}`);
  });
}
