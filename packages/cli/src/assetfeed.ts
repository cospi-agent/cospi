/**
 * 分发源(资产喂给面)判定面 —— 插件市场 / 技能 / 模板三面的「当前生效源」一处可查(issue#288)。
 *
 * 为什么单独一处:三面各有一个内置缺省源地址,过去要翻 `plugin/src/manager.ts` + `cli/src/skillstore.ts`
 * + `cli/src/template.ts` 三处才知道「这台机器现在到底在从哪拉资产」。内网部署的验收口径是
 * 「一字节官方源都不访问」,但没有一处可查口就无从确认 —— 配了内网源却仍在打官方源时**没人报错**,
 * 因为缺省回落是静默的(`marketUrl()` 的 `?? DEFAULT_MARKETPLACE_URL`、`readSources()` 缺省注入的 `official` 源)。
 *
 * 三个键与 `COSPI_REPO`/`COSPI_ROOT` 语义分离:那两个答「主仓 checkout 直读链的根在哪」,
 * 这三个答「分发物从哪个 feed 拉」。混用会撞上「主仓直读 vs 主链」的二分语义 ⇒ 另起键,不复用旧键。
 */

/** 官方 feed 域名。覆写键已设却仍命中这里 = 覆写**没生效**,不是「配好了」。 */
export const OFFICIAL_FEED_HOSTS = ["raw.githubusercontent.com", "github.com"] as const;

export function isOfficialFeed(url: string): boolean {
  return OFFICIAL_FEED_HOSTS.some((h) => url.includes(h));
}

/** 一条分发源读数:面名 + 覆写键 + 当前生效 URL + 该键是否已覆写。 */
export interface FeedFace {
  face: string;
  envKey: string;
  url: string;
  overridden: boolean;
}

/**
 * 三面当前生效源(只读,零网络)。
 * `overridden` 与 `isOfficialFeed` 的**合取**才是「意外回落」:键设了但解析结果仍指官方域名
 * ⇒ 说明覆写没接上(键名写错 / 该面另有硬编码缺省),此时必须点名而不是安静地打官方源。
 */
export function activeFeeds(marketplaceUrl: string, skillsUrl: string, templatesUrl: string, env: NodeJS.ProcessEnv = process.env): FeedFace[] {
  const one = (face: string, envKey: string, url: string): FeedFace => ({ face, envKey, url, overridden: !!env[envKey]?.trim() });
  return [one("市场", "COSPI_MARKETPLACE_URL", marketplaceUrl), one("技能", "COSPI_SKILLS_URL", skillsUrl), one("模板", "COSPI_TEMPLATES_URL", templatesUrl)];
}
