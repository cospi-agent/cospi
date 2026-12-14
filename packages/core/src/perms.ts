/** 能力名表(ext v2 与 hooks 共用,issue#11/#issue-9 同一张表,封闭):未列即拒。 */
export const PERMISSIONS = ["channel", "cron", "effect", "events", "exec", "http", "knowledge", "submit", "trigger"] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** v1 三件套之四:未写 permissions 的扩展沿用这组(向后兼容)。 */
export const DEFAULT_PLUGIN_PERMISSIONS: Permission[] = ["submit", "cron", "channel", "trigger"];

/** 校验器:未知能力名直接抛(装载失败,不静默降权)。 */
export function validatePermissions(perms: string[]): Permission[] {
  const out: Permission[] = [];
  for (const p of perms) {
    if (!(PERMISSIONS as readonly string[]).includes(p)) {
      throw new Error(`未知能力 "${p}"(封闭词表:${PERMISSIONS.join("/")})`);
    }
    out.push(p as Permission);
  }
  return out;
}
