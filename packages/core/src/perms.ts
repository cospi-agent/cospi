/**
 * 能力名表(ext v2 与事件订阅共用,issue#11/#issue-9 同一张表,封闭):未列即拒。
 * `pi_extension`(issue#49):插件声明自带执行期扩展的注册口,**不进**默认组,必须显式声明。
 * `log_sink`(issue#87 A7②):daemon 运行日志流出库 sink 注册口,同样**不进**默认组。
 * 词表演进走 manifest_version 同款纪律:只增不改,新增词必须带版本语义说明(docs 提一句),
 * 旧插件不声明即不受影响;旧 core 读到新词=装载失败显式报错(fail-closed,绝不静默降级)。
 */
export const PERMISSIONS = ["channel", "cron", "effect", "events", "exec", "http", "knowledge", "log_sink", "pi_extension", "submit", "sync", "trigger"] as const;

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
