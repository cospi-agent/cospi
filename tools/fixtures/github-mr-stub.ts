import type { PluginApi } from "@cospi/plugin";

/**
 * 测试专用桩插件(issue #63):create_mr 出站消费面的 GitHub 形桩——evolve-test 用它当
 * 「fake 平台」接缝(git-mr 已迁 marketplace,主仓不依赖发布插件做核心测试)。不进发布产物。
 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface StubMrConfig {
  repo: string;
  base?: string;
  token?: string;
  fetch?: FetchLike;
}

export default function setup(api: PluginApi, cfg: StubMrConfig): void {
  const doFetch: FetchLike = cfg.fetch ?? ((u, i) => fetch(u, i));
  const owner = cfg.repo.split("/")[0] ?? "";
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
    const findExisting = async (): Promise<string> => {
      const res = await doFetch(`https://api.github.com/repos/${cfg.repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all`, { headers: headers({}) });
      if (!res.ok) return "";
      const arr: unknown = await res.json();
      if (!Array.isArray(arr)) return "";
      for (const item of arr) {
        const head = item && typeof item === "object" && "head" in item ? (item.head as Record<string, unknown>) : undefined;
        const ref = head?.ref;
        const url = item && typeof item === "object" && "html_url" in item ? (item.html_url as unknown) : undefined;
        if (ref === branch && typeof url === "string") return url;
      }
      return "";
    };
    let url = await findExisting();
    if (!url) {
      const res = await doFetch(`https://api.github.com/repos/${cfg.repo}/pulls`, {
        method: "POST",
        headers: headers({ "content-type": "application/json" }),
        body: JSON.stringify({ title, head: branch, base: cfg.base ?? "main", body: description }),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 422) {
        url = await findExisting();
      } else if (!res.ok) {
        throw new Error(`create MR ${res.status}`);
      } else {
        const created: unknown = await res.json();
        const u = created && typeof created === "object" && "html_url" in created ? (created.html_url as unknown) : undefined;
        if (typeof u === "string") url = u;
      }
    }
    if (!url) throw new Error("create MR: 未取到变更单链接");
    api.effect({ kind: "mr_created", payload: { ticketId, url }, once: `mr_created:${ticketId}` });
    api.log(`变更单已建: ${url}`);
  });
}
