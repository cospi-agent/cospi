/**
 * 资产目录词表(issue#285 唯一真源)。
 *
 * 为什么要有这个文件:`resource_catalog.path` 历史上混了**三种形状** ——
 *   · `loadResources()` 扫描侧 skills/workflows 的 `Resource.path` 存**绝对路径**(skills.ts 靠它直读文件,扫描侧保留绝对形);
 *   · `fnResources()` 存**仓内相对**(`functions/<name>/function.json`);
 *   · `processor.ts` 存**裸 family 名**(`def.family`,既非路径也非目录;既定例外,授权走 id,不收敛)。
 * #285 让 `ResourceResolver.idForPath()` 用本函数把三形归一到同一键(兼容层);#319(DEC-30)进一步让
 * **落库侧** `Grants.syncCatalog` 单向收敛为仓内相对形 ⇒ `resource_catalog.path` 只存一种形状(processor 例外),
 * 「扫到了没登记」与「登记了查不到」从此可诊断。
 * 在 #285 之前,`idForPath()` 把目录名写成字面量 `(skills|workflows|config)`,`functions/` 与 `pi-extensions/`
 * 里的资产会被登记进 catalog 却在授权面归不了位 ⇒ `canPath()` 恒 false 且与「未授权」同形,运维翻 `grants.json` 查不出缺什么。
 *
 * ⇒ 不变量:**登记面 ⊆ 授权面**。新增资产目录只改本词表一处;
 *   `tools/toplevel-guard-test.mjs` 的 D3 断言「被扫描/登记的形态 ⊆ 本词表」,漏登记 = CI 判红。
 *
 * 与 `paths.ts` 的 `VERSIONED_DIRS` **不是一个维度**:那个是「回滚面」(进不进 AssetVersionManifest),
 * 本词表是「授权面」(路径能不能归位到资源 id)。`plugins`/`tests`/`bundles` 在版本层但**不放
 * 需授权资产**,`config` 反之两边都在。两个维度混着写会造出恒真断言。
 */

/** 放「需授权资产」的顶层目录:`loadResources()` 扫描面与插件侧登记面的并集。 */
export const ASSET_DIRS = ["skills", "workflows", "config", "functions", "pi-extensions"] as const;

/**
 * 路径 → 授权面相对形:反斜杠归一 + 剥掉到**最后一个**已知资产目录为止的前缀。
 *
 * 三种形状在这里收敛成同一个键:
 *   `/Users/x/state/functions/deploy/function.json` → `functions/deploy/function.json`
 *   `functions/deploy/function.json`                → `functions/deploy/function.json`
 *   `acp`(processor 的 family 名,不含目录)      → `acp`(原样返回,交给等值比较)
 *
 * 取**最左**命中:与改造前的 `(?:^|\/)(…dirs)\/(.+)$` 逐字等价(那条式子无 `g` 锚,
 * 从最左可匹配处起,`(.+)$` 贪婪吃到行尾)。剥前缀也只在**确实命中词表**时发生,
 * 不做「取最后一个 `/` 之后」这类猜测 —— 后者会把 `config/mcp.json` 削成 `mcp.json`,
 * 与 catalog 里登记的 `config/mcp.json` 对不上。
 */
export function toAssetRelative(path: string): string {
  const norm = path.split("\\").join("/").replace(/^\/+/, "");
  let at = -1;
  for (const dir of ASSET_DIRS) {
    const found = norm.indexOf(`${dir}/`);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  return at < 0 ? norm : norm.slice(at);
}
