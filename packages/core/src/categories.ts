// issue#97 分类词表单一真源:技能/插件/生成期/面板共用这份封闭一级词表(webview 亦从 @cospi/core import,不各立一份)。
// 生态仓镜像与对账:marketplace/categories.json、skills/categories.json 为镜像,各仓 tools/validate.mjs 与本文件对账(漂移=FAIL);
// cospi 侧对账与校验门实测见 tools/skill-category-test.mjs。改词表=元数据变更:同步镜像并过各仓校验门。
// 对账器按 `export const CATEGORY_IDS = <数组字面量>` 单行形提取,改写本声明时保持该形状(注释勿写同样字面)。
export const CATEGORY_IDS = ["channels", "automation", "devtools", "knowledge", "runners", "productivity"] as const;

export type Category = (typeof CATEGORY_IDS)[number];

/** 缺/词表外 category 的展示兜底桶(非词表成员;仅分组显示与过滤,安装闸另有 fail-closed)。 */
export const UNCATEGORIZED = "uncategorized";

export function isCategory(v: unknown): v is Category {
  return typeof v === "string" && (CATEGORY_IDS as readonly string[]).includes(v);
}

/** 展示归一:词表内→本身;缺/词表外→uncategorized(兜底显示不改元数据)。 */
export function categoryOf(v: unknown): string {
  return isCategory(v) ? v : UNCATEGORIZED;
}

/** 按词表顺序分组(词表顺序即展示顺序;空组不输出;兜底桶收尾)。 */
export function groupByCategory<T>(items: readonly T[], category: (item: T) => unknown): [string, T[]][] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const key = categoryOf(category(item));
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }
  const out: [string, T[]][] = [];
  for (const id of CATEGORY_IDS) {
    const list = buckets.get(id);
    if (list) out.push([id, list]);
  }
  const fallback = buckets.get(UNCATEGORIZED);
  if (fallback) out.push([UNCATEGORIZED, fallback]);
  return out;
}
