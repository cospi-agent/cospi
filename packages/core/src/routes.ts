/**
 * issue#122 场景路由组①:config/routes.json 场景表 + 解析器(纯函数面,零宿主依赖)。
 *
 * 场景 = 路由与预算的唯一主体(任意命名:purpose 名 / 个人名=user 名 / 组名皆可);人只记
 * usage_ledger.user,不参与拦截——要按人限就建同名个人场景,机制只有一套:
 * - `members` 有序候选链(gw.json 的 alias 名),`routing` 只认 "order"(封闭词表留扩展);
 * - `class_cap` 可选:按 alias 档位(s < m < l < xl,与 modelgw `AliasConfig.class` 同一份词表/判定)过滤候选链;
 * - `budget { hard_cny, soft_cny? }` 可选:场景日预算帽(元/本地日);未配 → 回退同名 principal 的
 *   hard_cny/soft_cny(principals.json 兼容预算,平滑迁移);
 * - `override.explicit_alias`:显式 --scene/--model-alias 绕组直选,仍归属解析出的场景、照吃场景帽
 *   (绕选链不绕帽)。值=`"bypass_scene"`(内置策略:不钉场景,归属按解析顺序出)或 scenes 里已定义的
 *   场景名(显式覆盖钉到该场景吃它的帽);悬空引用 → fail-closed。
 * - `scene` 与 `format`(输出模板)正交:scene 只决定路由与预算,不参与选格式。
 *
 * 校验 fail-closed(throw,逐条指明场景):缺 members / members 为空或链内重名 / routing 非法 /
 * class_cap 非法 / budget 负数 / 未知字段 / override.explicit_alias 悬空引用。
 * `budget.soft_cny > hard_cny` 只**告警不 throw**(经 `parseRoutes(text, warnings)` 收集;
 * `sceneBudgetOf` 的 `warnings` 同一份口径),软线永不触发但不拦配置加载。
 * 文件缺失或 `{"version":1,"scenes":{}}` = 空表 = 现行为零破坏(一切走 default_alias)。
 * 与 config/stages.json 同纪律:解析器只吃原文,读盘/资产版本层归调用方(host/paths)。
 * 以 `_` 开头的键视为注释(示例/模板的 `_说明` 可原样保留),不参与解析也不进返回值。
 */

/** 模型档位(单一真源:`modelgw` `AliasConfig.class` 与本处 `MODEL_CLASSES`/`isModelClass` 同一份)。 */
export type ModelClass = "s" | "m" | "l" | "xl";

/** 档位封闭词表(由弱到强:过滤时「档位 ≤ 帽」才可选)。 */
export const MODEL_CLASSES: readonly ModelClass[] = ["s", "m", "l", "xl"];

/** 档位判定(单一真源):`class_cap` / `cap` 校验与 modelgw `isAliasConfig` 共用同一份词表,不写第二套。 */
export function isModelClass(v: unknown): v is ModelClass {
  return typeof v === "string" && (MODEL_CLASSES as readonly string[]).includes(v);
}

/** 路由模式封闭词表:当前只认 "order"(按 members 顺序逐跳;新档位留扩展)。 */
export const SCENE_ROUTINGS = ["order"] as const;

/** 路由模式类型(由封闭词表派生)。 */
export type SceneRouting = (typeof SCENE_ROUTINGS)[number];

/** 显式覆盖内置策略:绕过选链(直接 [alias]),归属仍按解析顺序(个人→purpose→default)。 */
export const BYPASS_SCENE = "bypass_scene";

/** 场景预算帽(元/本地日):hard_cny 必填非负;soft_cny 可选(高于 hard_cny 只告警,不 throw)。 */
export interface SceneBudgetConfig {
  hard_cny: number;
  soft_cny?: number;
}

/** 单个场景(路由与预算的唯一主体)。 */
export interface SceneConfig {
  /** 有序候选链(alias 名,非空、链内不重复)。 */
  members: string[];
  /** 选链模式:只认 "order"。 */
  routing: SceneRouting;
  /** 档帽:候选 alias 的档位高于此帽即不可选;缺省=不设帽。 */
  class_cap?: ModelClass;
  /** 场景预算帽(元/本地日);缺省=回退同名 principal 的兼容预算,再无=不设帽。 */
  budget?: SceneBudgetConfig;
}

/** config/routes.json 整表。 */
export interface RoutesConfig {
  version: 1;
  /** 场景表:键=场景名(任意命名;purpose 名/个人名/组名皆可)。 */
  scenes: Record<string, SceneConfig>;
  /** 显式覆盖:"bypass_scene"(内置策略)或 scenes 里已定义的场景名(钉归属场景,吃它的帽)。 */
  override?: { explicit_alias?: string };
}

const ROOT_FIELDS = ["version", "scenes", "override"] as const;
const SCENE_FIELDS = ["members", "routing", "class_cap", "budget"] as const;
const BUDGET_FIELDS = ["hard_cny", "soft_cny"] as const;
const OVERRIDE_FIELDS = ["explicit_alias"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** `_` 开头的键=注释(示例/模板的 `_说明`/`_字段说明`);其余未知字段一律 fail-closed。 */
function isCommentKey(k: string): boolean {
  return k.startsWith("_");
}

/** soft>hard 的可行动告警(配置层与读取层同一口径;只告警不 throw,也不静默)。 */
function softCapWarning(label: string, hard: number, soft: number): string {
  return `${label} 软预算 soft_cny(${soft}) 高于硬顶 hard_cny(${hard}):软线永不触发,请把 soft_cny 调到 ≤ hard_cny`;
}

/**
 * config/routes.json 解析 + 校验(fail-closed):
 * 缺失/空白 = 空表(`{ version: 1, scenes: {} }`,现行为零破坏);文件在但坏 → 抛错并逐条指明场景。
 * `warnings` 传入则收集非致命告警(`soft_cny > hard_cny`)。
 */
export function parseRoutes(text: string | null | undefined, warnings?: string[]): RoutesConfig {
  if (text == null || text.trim() === "") return { version: 1, scenes: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`config/routes.json 非法:不是合法 JSON(${why});请修正语法后重试`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(`config/routes.json 非法:顶层必须是对象(实际:${Array.isArray(raw) ? "数组" : typeof raw})`);
  }
  const issues: string[] = [];

  // 顶层字段
  for (const k of Object.keys(raw)) {
    if (!isCommentKey(k) && !(ROOT_FIELDS as readonly string[]).includes(k)) {
      issues.push(`未知顶层字段 "${k}"(只认 ${ROOT_FIELDS.join(" / ")};以 "_" 开头的键视为注释)`);
    }
  }

  // version:只认 1
  if (raw.version !== 1) {
    if (raw.version === undefined) issues.push("缺 version(当前只认 1)");
    else issues.push(`version 只认 1(当前 ${JSON.stringify(raw.version)})`);
  }

  // scenes
  const scenes: Record<string, SceneConfig> = {};
  if (raw.scenes === undefined) {
    issues.push('缺 scenes 对象(空表写 "scenes": {})');
  } else if (!isPlainObject(raw.scenes)) {
    issues.push('scenes 必须是对象({ "<场景名>": { "members": [...], "routing": "order" } })');
  } else {
    for (const [name, sv] of Object.entries(raw.scenes)) {
      if (name.trim() === "") {
        issues.push(`scenes 里有空场景名(${JSON.stringify(name)});请给场景起名`);
        continue;
      }
      if (name === "__proto__") {
        issues.push('场景名 "__proto__" 是保留名,请改名');
        continue;
      }
      if (!isPlainObject(sv)) {
        issues.push(`场景 "${name}" 必须是对象({ "members": [...], "routing": "order", "class_cap"?, "budget"? })`);
        continue;
      }
      const before = issues.length;

      for (const k of Object.keys(sv)) {
        if (!isCommentKey(k) && !(SCENE_FIELDS as readonly string[]).includes(k)) {
          issues.push(`场景 "${name}" 未知字段 "${k}"(只认 ${SCENE_FIELDS.join(" / ")};以 "_" 开头的键视为注释)`);
        }
      }

      // members:必填,有序 alias 候选链(非空、链内不重名)
      const members: string[] = [];
      if (sv.members === undefined) {
        issues.push(`场景 "${name}" 缺 members(必填:有序 alias 候选链,如 ["worker"] )`);
      } else if (!Array.isArray(sv.members) || sv.members.length === 0) {
        issues.push(`场景 "${name}" members 必须是非空数组(有序 alias 候选链,如 ["worker"])`);
      } else {
        const seen = new Set<string>();
        for (const m of sv.members) {
          if (typeof m !== "string" || m.trim() === "") {
            issues.push(`场景 "${name}" 的成员必须是 alias 名(非空字符串;当前 ${JSON.stringify(m)})`);
            continue;
          }
          if (seen.has(m)) issues.push(`场景 "${name}" 成员重名:"${m}" 在 members 链里重复出现(候选链每跳应各不相同)`);
          seen.add(m);
          members.push(m);
        }
      }

      // routing:只认 "order"
      if (sv.routing === undefined) {
        issues.push(`场景 "${name}" 缺 routing(必填,当前只认 ${SCENE_ROUTINGS.map((r) => `"${r}"`).join(" / ")})`);
      } else if (typeof sv.routing !== "string" || !(SCENE_ROUTINGS as readonly string[]).includes(sv.routing)) {
        issues.push(`场景 "${name}" routing 非法:${JSON.stringify(sv.routing)}(当前只认 ${SCENE_ROUTINGS.map((r) => `"${r}"`).join(" / ")};封闭词表留扩展)`);
      }

      // class_cap:可选,s/m/l/xl(与 modelgw AliasConfig.class 同一份词表/判定)
      let class_cap: ModelClass | undefined;
      if (sv.class_cap !== undefined) {
        if (!isModelClass(sv.class_cap)) {
          issues.push(`场景 "${name}" class_cap 非法:${JSON.stringify(sv.class_cap)}(只认 ${MODEL_CLASSES.join(" / ")},与 gw.json alias 的 class 同词表)`);
        } else class_cap = sv.class_cap;
      }

      // budget:可选,负数 fail-closed;soft>hard 只告警(照常解析)
      let budget: SceneBudgetConfig | undefined;
      if (sv.budget !== undefined) {
        if (!isPlainObject(sv.budget)) {
          issues.push(`场景 "${name}" budget 必须是对象({ "hard_cny": 20, "soft_cny"?: 10 })`);
        } else {
          for (const k of Object.keys(sv.budget)) {
            if (!isCommentKey(k) && !(BUDGET_FIELDS as readonly string[]).includes(k)) {
              issues.push(`场景 "${name}" budget 未知字段 "${k}"(只认 ${BUDGET_FIELDS.join(" / ")})`);
            }
          }
          const h = sv.budget.hard_cny;
          const s = sv.budget.soft_cny;
          let hardOk = false;
          let softOk = s === undefined;
          if (h === undefined) {
            issues.push(`场景 "${name}" budget 缺 hard_cny(必填:非负数字,元/日)`);
          } else if (typeof h !== "number" || !Number.isFinite(h)) {
            issues.push(`场景 "${name}" budget.hard_cny 必须是数字(当前 ${JSON.stringify(h)})`);
          } else if (h < 0) {
            issues.push(`场景 "${name}" budget.hard_cny 不能为负数(当前 ${h};预算帽=非负数字,元/日)`);
          } else hardOk = true;
          if (s !== undefined) {
            if (typeof s !== "number" || !Number.isFinite(s)) {
              issues.push(`场景 "${name}" budget.soft_cny 必须是数字(当前 ${JSON.stringify(s)})`);
            } else if (s < 0) {
              issues.push(`场景 "${name}" budget.soft_cny 不能为负数(当前 ${s};预算帽=非负数字,元/日)`);
            } else softOk = true;
          }
          if (hardOk && softOk) {
            budget = { hard_cny: h as number, ...(s !== undefined ? { soft_cny: s as number } : {}) };
            if (s !== undefined && (s as number) > (h as number)) {
              warnings?.push(softCapWarning(`场景 "${name}"`, h as number, s as number));
            }
          }
        }
      }

      if (issues.length !== before) continue; // 坏场景不纳入(整体即将抛错)
      const sc: SceneConfig = { members, routing: "order" };
      if (class_cap !== undefined) sc.class_cap = class_cap;
      if (budget !== undefined) sc.budget = budget;
      scenes[name] = sc;
    }
  }

  // override.explicit_alias:内置策略 "bypass_scene" 或 scenes 里已定义的场景名;悬空引用 fail-closed
  let override: RoutesConfig["override"];
  if (raw.override !== undefined) {
    if (!isPlainObject(raw.override)) {
      issues.push(`override 必须是对象({ "explicit_alias": "${BYPASS_SCENE}" 或场景名 })`);
    } else {
      for (const k of Object.keys(raw.override)) {
        if (!isCommentKey(k) && !(OVERRIDE_FIELDS as readonly string[]).includes(k)) {
          issues.push(`override 未知字段 "${k}"(只认 ${OVERRIDE_FIELDS.join(" / ")})`);
        }
      }
      const ea = raw.override.explicit_alias;
      if (ea !== undefined) {
        if (typeof ea !== "string" || ea.trim() === "") {
          issues.push(`override.explicit_alias 必须是非空字符串("${BYPASS_SCENE}" 或 scenes 里已定义的场景名;当前 ${JSON.stringify(ea)})`);
        } else if (ea !== BYPASS_SCENE && !(isPlainObject(raw.scenes) && Object.hasOwn(raw.scenes, ea))) {
          const known = isPlainObject(raw.scenes) ? Object.keys(raw.scenes).join(", ") || "无" : "无";
          issues.push(`override.explicit_alias 悬空引用:场景 "${ea}" 未在 scenes 中定义(可选:"${BYPASS_SCENE}" 或已定义场景:${known});拒绝,免得显式覆盖静默落到隐式默认`);
        } else override = { explicit_alias: ea };
      }
    }
  }

  if (issues.length > 0) {
    throw new Error(`config/routes.json 非法(fail-closed,不回退):\n  - ${issues.join("\n  - ")}`);
  }
  return { version: 1, scenes, ...(override ? { override } : {}) };
}

/** 场景表查询(own-property,原型链不误命中):不存在=undefined。 */
export function sceneOf(cfg: RoutesConfig, name: string | null | undefined): SceneConfig | undefined {
  if (!name || !cfg || !cfg.scenes) return undefined;
  return Object.hasOwn(cfg.scenes, name) ? cfg.scenes[name] : undefined;
}

/** 两顶档帽取更严者(undefined=不设帽,另一顶照常生效)。 */
function tighterClassCap(a: ModelClass | undefined, b: ModelClass | undefined): ModelClass | undefined {
  if (!a) return b;
  if (!b) return a;
  return MODEL_CLASSES.indexOf(a) <= MODEL_CLASSES.indexOf(b) ? a : b;
}

export interface SceneChainOpts {
  /** 调用期档帽(与场景 class_cap 取更严者;缺省=只用场景 class_cap)。 */
  cap?: ModelClass;
  /** 成员 alias → 档位(gw.json aliases[alias].class)。有效档帽生效时必须提供(否则无法按档过滤=fail-closed)。 */
  classOf?: (member: string) => ModelClass | undefined;
}

/**
 * 场景候选链(有序,纯查询):
 * 查场景 → members 有序候选 → 按档帽过滤(有效档帽=场景 class_cap 与调用期 cap 取更严者;
 * 过滤依据=classOf 查到的 alias 档位;档位未知/高于档帽的候选一律剔除=不可选)。
 * 解析器不读 gw.json,档位表由调用方传入;档帽生效却没给 classOf = 可行动报错(不静默不过滤)。
 * 场景不存在 / 候选全被过滤 = [] → 调用方 fail-closed(全链尽不静默降级)。
 */
export function sceneChainOf(cfg: RoutesConfig, scene: string | SceneConfig, opts: SceneChainOpts = {}): string[] {
  if (opts.cap !== undefined && !isModelClass(opts.cap)) {
    throw new Error(`sceneChainOf:调用期 cap 非法:${JSON.stringify(opts.cap)}(只认 ${MODEL_CLASSES.join(" / ")})`);
  }
  const sc = typeof scene === "string" ? sceneOf(cfg, scene) : scene;
  if (!sc) return [];
  const cap = tighterClassCap(sc.class_cap, opts.cap);
  const members = sc.members ?? [];
  if (!cap) return [...members];
  if (!opts.classOf) {
    const label = typeof scene === "string" ? `场景 "${scene}"` : "传入的场景";
    throw new Error(`${label} 配了 class_cap="${cap}":选链须提供 alias 档位查询 classOf(gw.json aliases[alias].class),无法按档过滤候选`);
  }
  const limit = MODEL_CLASSES.indexOf(cap);
  return members.filter((m) => {
    const c = opts.classOf!(m);
    return isModelClass(c) && MODEL_CLASSES.indexOf(c) <= limit;
  });
}

/** principals.json 条目最小形(票面→定义;只取 user 与预算两字段,其余字段忽略)。 */
export interface PrincipalBudget {
  user: string;
  hard_cny?: number;
  soft_cny?: number;
}

/** 场景预算来源:scene=场景表显式 budget;principal=兼容回退同名 principal;none=都未配(不设帽)。 */
export type SceneBudgetSource = "scene" | "principal" | "none";

/** 场景预算视图(元/本地日;null=未配帽)。 */
export interface SceneBudgetView {
  hard_cny: number | null;
  soft_cny: number | null;
  source: SceneBudgetSource;
  /** 可行动告警(soft_cny > hard_cny / 负数为坏数据按 0 计等;不拦但必须出声)。 */
  warnings: string[];
}

function principalByUser(principals: Record<string, PrincipalBudget>, user: string): PrincipalBudget | undefined {
  for (const def of Object.values(principals)) {
    if (def && typeof def === "object" && def.user === user) return def;
  }
  return undefined;
}

function nonNegNumber(v: unknown, label: string, warnings: string[]): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (v < 0) {
    warnings.push(`${label} 为负数(${v}):预算帽应非负,按 0 计`);
    return 0;
  }
  return v;
}

/**
 * 场景预算帽(纯查询):
 * 1. 场景表里该场景配了 budget → 用它(场景优先,不与 principal 混合);
 * 2. 未配 → 回退同名 principal 的 hard_cny/soft_cny(principals.json 兼容预算,按 user 名匹配);
 * 3. 都未配 → { hard_cny: null, soft_cny: null, source: "none" }(不设帽)。
 * soft_cny > hard_cny 不静默:记入 warnings(与 parseRoutes 的告警同一份口径)。
 */
export function sceneBudgetOf(
  cfg: RoutesConfig,
  name: string,
  principals?: Record<string, PrincipalBudget> | null,
): SceneBudgetView {
  const warnings: string[] = [];
  const sc = sceneOf(cfg, name);
  let hard: number | null = null;
  let soft: number | null = null;
  let source: SceneBudgetSource = "none";
  if (sc?.budget) {
    source = "scene";
    hard = nonNegNumber(sc.budget.hard_cny, `场景 "${name}" 的 hard_cny`, warnings);
    if (sc.budget.soft_cny !== undefined) soft = nonNegNumber(sc.budget.soft_cny, `场景 "${name}" 的 soft_cny`, warnings);
  } else if (principals) {
    const p = principalByUser(principals, name);
    if (p) {
      const h = nonNegNumber(p.hard_cny, `同名 principal "${name}" 的 hard_cny`, warnings);
      const s = nonNegNumber(p.soft_cny, `同名 principal "${name}" 的 soft_cny`, warnings);
      if (h !== null || s !== null) {
        hard = h;
        soft = s;
        source = "principal";
      }
    }
  }
  if (hard !== null && soft !== null && soft > hard) {
    const from = source === "scene" ? "场景 budget" : "同名 principal 兼容回退";
    warnings.push(`${softCapWarning(`场景 "${name}"`, hard, soft)}(来源:${from})`);
  }
  return { hard_cny: hard, soft_cny: soft, source, warnings };
}

/** 场景解析命中级别:显式 ＞ 个人场景(user 名) ＞ purpose 场景 ＞ default。 */
export type SceneLevel = "explicit" | "personal" | "purpose" | "default";

/** resolveSceneName 入参(不参与当前优先级的字段可不传)。 */
export interface SceneQuery {
  /** 显式场景(`--scene`):必须是场景表里已定义的场景(否则 fail-closed 报错);优先级最高。 */
  scene?: string | null;
  /** 显式 alias(`--model-alias`):绕过选链(bypass),仍归属解析出的场景、照吃场景帽。 */
  alias?: string | null;
  /** 触发人(user 名):命中同名场景=个人场景(只记 ledger.user,不拦)。 */
  user?: string | null;
  /** 用途(purpose 词表:ask/coding/…):同名场景。 */
  purpose?: string | null;
  /** 兜底 alias(缺省 "worker";gw.json 的 default_alias 由调用方传入)。 */
  defaultAlias?: string | null;
  /** 调用期档帽(透传 sceneChainOf.cap)。 */
  cap?: ModelClass;
  /** 成员档位查询(透传 sceneChainOf.classOf)。 */
  classOf?: (member: string) => ModelClass | undefined;
}

/** 场景解析结果:命中的场景名 + 成员链(+ 显式 alias 是否绕过选链)。 */
export interface SceneResolution {
  /** 命中场景名:显式/个人/purpose/场景表 default;场景表无 default 且未命中=概念默认 "default"(链走 defaultAlias)。 */
  scene: string;
  /** 哪一级命中(四级)。 */
  level: SceneLevel;
  /** 成员候选链(按档帽过滤);显式 alias 时=[alias](单跳直选)。 */
  chain: string[];
  /** true=显式 alias 绕过选链(仍归属 scene,照吃场景帽)。 */
  bypass: boolean;
}

/**
 * 场景解析(四级,纯函数):
 *   ① 显式 scene(`--scene`,必须在场景表里)/ 显式 alias(`--model-alias`,bypass 选链);
 *   ② 个人场景 = user 名命中 scenes;
 *   ③ purpose 场景 = purpose 名命中 scenes;
 *   ④ default(场景表里的 "default";没有则候选链=[defaultAlias],缺省 "worker")。
 * 返回 scene 名与成员链;显式 alias 时 chain=[alias] 且 bypass=true(仍归属解析出的场景,照吃场景帽)。
 * `override.explicit_alias` 给了场景名(非 "bypass_scene")时,显式 alias 的归属场景钉到该场景(无 --scene 时)。
 * 显式 scene 不存在 = fail-closed 报错(不静默回落到 default)。
 */
export function resolveSceneName(cfg: RoutesConfig, query: SceneQuery = {}): SceneResolution {
  const scenes = cfg.scenes ?? {};
  const alias = query.alias && query.alias.trim() ? query.alias : null;
  const pinned = cfg.override?.explicit_alias && cfg.override.explicit_alias !== BYPASS_SCENE ? cfg.override.explicit_alias : null;
  let scene: string;
  let level: SceneLevel;
  if (query.scene) {
    if (!Object.hasOwn(scenes, query.scene)) {
      const known = Object.keys(scenes).join(", ") || "无";
      throw new Error(`显式场景 "${query.scene}" 未在 config/routes.json 的 scenes 中定义(已定义:${known});请改 --scene 或先加场景`);
    }
    scene = query.scene;
    level = "explicit";
  } else if (alias && pinned) {
    scene = pinned;
    level = "explicit";
  } else if (query.user && Object.hasOwn(scenes, query.user)) {
    scene = query.user;
    level = "personal";
  } else if (query.purpose && Object.hasOwn(scenes, query.purpose)) {
    scene = query.purpose;
    level = "purpose";
  } else {
    scene = "default";
    level = "default";
  }
  const defaultAlias = query.defaultAlias && query.defaultAlias.trim() ? query.defaultAlias : "worker";
  let chain: string[];
  if (alias) {
    chain = [alias]; // 绕选链不绕帽:scene 照归解析结果,帽按 scene 吃
  } else if (Object.hasOwn(scenes, scene)) {
    chain = sceneChainOf(cfg, scene, { cap: query.cap, classOf: query.classOf });
  } else {
    chain = [defaultAlias]; // 场景表无 default:现行为零破坏,直接走 default_alias
  }
  return { scene, level, chain, bypass: alias !== null };
}

/** issue#123 派发侧一次解析的入参(闸门:场景表 + 四级查询 + 显式 alias + alias 档位表)。 */
export interface RouteQuery {
  cfg: RoutesConfig;
  /** 触发人(只记录,purpose 无命中时个人场景=user 名命中)。 */
  user?: string | null;
  /** 用途词(ask/coding/router/worker/filter/window…)。 */
  purpose?: string | null;
  /** 显式 --scene(最高优先;未知场景 fail-closed)。 */
  explicitScene?: string | null;
  /** 显式 --model-alias(绕组直选,仍归属解析出的场景)。 */
  explicitAlias?: string | null;
  /** 兜底 alias(缺省 "worker";gw.json 的 default_alias)。 */
  defaultAlias?: string | null;
  /** alias → class 表(gw.json aliases[alias].class):class_cap 过滤 + 显式 alias 存在性校验。 */
  classes?: Record<string, string>;
}

/** 派发侧选模结果(命中场景 + 候选链 + 命中跳 + 触发人;事件 route.selected 同形)。 */
export interface RouteSelection {
  scene: string;
  chain: string[];
  hop: number;
  alias: string;
  level: SceneLevel;
  bypass: boolean;
  user: string | null;
}

/**
 * 派发选模(dispatch 侧唯一入口 = resolveSceneName + 显式 alias 校验 + 首跳;逐跳降级归 #125)。
 * 显式 alias 绕组不绕场景:bypass=true,scene 仍按四级解析出来(帽执法归 #124)。
 * 显式 alias 未在 gw.json aliases 里配置 = fail-closed(不静默回落默认 alias)。
 */
export function resolveRoute(q: RouteQuery): RouteSelection {
  const classes = q.classes;
  if (q.explicitAlias && classes && Object.keys(classes).length > 0 && !Object.hasOwn(classes, q.explicitAlias)) {
    throw new Error(`显式 alias "${q.explicitAlias}" 未在 gw.json aliases 中配置(fail-closed,不静默回落默认 alias)`);
  }
  const classOf = classes ? (m: string): ModelClass | undefined => { const c = classes[m]; return isModelClass(c) ? c : undefined; } : undefined;
  const res = resolveSceneName(q.cfg, {
    scene: q.explicitScene,
    alias: q.explicitAlias,
    user: q.user,
    purpose: q.purpose,
    defaultAlias: q.defaultAlias,
    ...(classOf ? { classOf } : {}),
  });
  if (res.chain.length === 0) {
    throw new Error(`场景 "${res.scene}" 的候选链为空(class_cap / members 过滤后无可用 alias);fail-closed,不静默降级`);
  }
  return { scene: res.scene, chain: res.chain, hop: 0, alias: res.chain[0], level: res.level, bypass: res.bypass, user: q.user ?? null };
}
