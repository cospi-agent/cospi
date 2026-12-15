/**
 * 能力名表(ext v2 与事件订阅共用,issue#11/#issue-9 同一张表,封闭):未列即拒。
 * `pi_extension`(issue#49):插件声明自带执行期扩展的注册口,**不进**默认组,必须显式声明。
 */
export const PERMISSIONS = ["channel", "cron", "effect", "events", "exec", "http", "knowledge", "pi_extension", "submit", "sync", "trigger"] as const;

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
