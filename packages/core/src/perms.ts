/**
 * 能力名表(ext v2 与事件订阅共用,issue#11/#issue-9 同一张表,封闭):未列即拒。
 * `pi_extension`(issue#49):插件声明自带执行期扩展的注册口,**不进**默认组,必须显式声明。
 * `log_sink`(issue#87 A7②):daemon 运行日志流出库 sink 注册口,同样**不进**默认组。
 * 词表演进走 manifest_version 同款纪律:只增不改,新增词必须带版本语义说明(docs 提一句),
 * 旧插件不声明即不受影响;旧 core 读到新词=装载失败显式报错(fail-closed,绝不静默降级)。
 *
 * issue#109 五词动词面:新词表=**七域**(event/trigger/ticket/executor/report/env/model)+角色模板;
 * 老词表只在 LEGACY_PERMISSION_MAP 一处残留(零迁移映射)——**新代码一律用域词**,老清单照旧有效。
 */
export const PERMISSIONS = ["channel", "cron", "effect", "events", "exec", "http", "knowledge", "log_sink", "pi_extension", "submit", "sync", "trigger"] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** issue#109 七域(五词链动词面 event/trigger/ticket/executor/report + 支撑面 env/model;api.<域> 是插件能力唯一命名)。 */
export const DOMAINS = ["event", "trigger", "ticket", "executor", "report", "env", "model"] as const;

export type Domain = (typeof DOMAINS)[number];

/** issue#109 角色(声明=给面,不自动推断):manifest `role` 字段。 */
export const ROLES = ["channel", "source", "executor", "provider", "tool"] as const;

export type Role = (typeof ROLES)[number];

/** issue#109 角色模板:角色→域集。tool=老词表全家但**无 model 域**(越权调 api.model 一律拒);
 *  env=声明即给(manifest env 节就是闸),不进模板。 */
export const ROLE_DOMAINS: Record<Role, Domain[]> = {
  channel: ["event", "report"],
  source: ["event", "ticket", "report"],
  executor: ["executor", "ticket"],
  provider: ["model"],
  tool: ["event", "trigger", "ticket", "executor", "report"],
};

/** issue#109 老权限词→域映射(零迁移:老清单照旧有效;**旧词唯一残留点=此表**,全链其余零旧词)。 */
export const LEGACY_PERMISSION_MAP: Record<string, Domain[]> = {
  channel: ["event", "report"],
  cron: ["trigger"],
  effect: ["report"],
  events: ["event"],
  exec: ["executor"],
  http: ["event"],
  knowledge: ["event", "ticket"],
  log_sink: ["report"],
  pi_extension: ["executor"],
  submit: ["ticket"],
  sync: ["event"],
  trigger: ["event", "trigger"],
};

/** 有效域集:role 模板 ∪ permissions(域词直认/老词映射)∪ env(恒给,声明即给)。 */
export function effectiveDomains(input: { role?: string; permissions?: readonly string[] }): Set<Domain> {
  const out = new Set<Domain>(["env"]);
  const role = input.role;
  if (role && Object.hasOwn(ROLE_DOMAINS, role)) for (const d of ROLE_DOMAINS[role as Role]) out.add(d);
  for (const p of input.permissions ?? []) {
    if ((DOMAINS as readonly string[]).includes(p)) out.add(p as Domain);
    else for (const d of LEGACY_PERMISSION_MAP[p] ?? []) out.add(d);
  }
  return out;
}

/** v1 三件套之四:未写 permissions 的扩展沿用这组(向后兼容)。 */
export const DEFAULT_PLUGIN_PERMISSIONS: Permission[] = ["submit", "cron", "channel", "trigger"];

/** 校验器:未知能力名直接抛(装载失败,不静默降权);老词与域词都收(新旧清单都合法)。 */
export function validatePermissions(perms: string[]): (Permission | Domain)[] {
  const out: (Permission | Domain)[] = [];
  for (const p of perms) {
    if (!(PERMISSIONS as readonly string[]).includes(p) && !(DOMAINS as readonly string[]).includes(p)) {
      throw new Error(`未知能力 "${p}"(封闭词表:${DOMAINS.join("/")};老词:${PERMISSIONS.join("/")})`);
    }
    out.push(p as Permission | Domain);
  }
  return out;
}
