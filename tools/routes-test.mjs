// issue#122 场景路由组①验收(config/routes.json 场景表 + 解析器;自含、确定性):
//   ① 合法场景表:members/routing/class_cap/budget 解析正确;budget 可选项缺省/给定都正确;`_` 注释键忽略;
//   ② 六类坏配置 fail-closed 各一断言(报错逐条指明场景):缺 members / routing 非法 / class_cap 非法 /
//      预算负数 / 未知字段 / members 链内重名;另验非法 JSON / 缺 version / 悬空 override.explicit_alias;
//   ③ soft_cny > hard_cny 只告警不 throw:给定时照常解析 + 出告警(parseRoutes 的 warnings 与 sceneBudgetOf 同口径);
//   ④ 空配置零破坏:缺失/空白/空表 → 空表,一切走 default_alias(worker);
//   ⑤ 选链 sceneChainOf:按 class_cap 过滤候选(调用期 cap 取更严者),档帽生效没给档位表=fail-closed,
//      档位未知/超帽=不可选,场景不存在=空链;
//   ⑥ 解析顺序四级:显式 scene > 个人场景(user 名) > purpose 场景 > default;显式 alias=绕选链但归解析场景;
//      override.explicit_alias 填场景名=显式覆盖钉到该场景;显式 scene 不存在=fail-closed;
//   ⑦ sceneBudgetOf:场景 budget 优先;未配回退同名 principal(principals.json 兼容预算);都未配=不设帽;
//      soft>hard 告警不静默(兼容 principal 路径与手写对象);负数为坏数据按 0 计并告警;
//   ⑧ 模板与示例可解析:随包模板(源码/发包快照同字节,带真场景且成员只用内置 DEFAULTS alias)零行为漂移;
//      docs/routes.example.json 可被 parseRoutes 解析。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseRoutes, sceneOf, sceneChainOf, sceneBudgetOf, resolveSceneName } from "../packages/core/src/routes.ts";
import { DEFAULTS } from "../packages/modelgw/src/config.ts";

// ---------- ① 合法配置:逐字段解析 + 可选项缺省/给定 ----------
{
  const cfg = parseRoutes(JSON.stringify({
    version: 1,
    scenes: {
      ask: { members: ["ask-cheap", "worker"], routing: "order", class_cap: "s" },
      coding: { members: ["coding-strong", "worker"], routing: "order", class_cap: "l" },
      wuyiwei: { members: ["worker"], routing: "order", budget: { hard_cny: 20, soft_cny: 10 } },
    },
    override: { explicit_alias: "bypass_scene" },
  }));
  assert.equal(cfg.version, 1);
  assert.deepEqual(cfg.scenes.ask, { members: ["ask-cheap", "worker"], routing: "order", class_cap: "s" });
  assert.deepEqual(cfg.scenes.wuyiwei, { members: ["worker"], routing: "order", budget: { hard_cny: 20, soft_cny: 10 } });
  assert.equal(cfg.override?.explicit_alias, "bypass_scene");
  assert.equal(sceneOf(cfg, "coding")?.class_cap, "l");
  assert.equal(sceneOf(cfg, "nope"), undefined);
  assert.equal(sceneOf(cfg, "constructor"), undefined, "原型链属性不误命中(own-property 查询)");

  // budget 可选项:soft_cny 缺省 → 结果里不出现 soft_cny 键
  const hardOnly = parseRoutes(JSON.stringify({
    version: 1,
    scenes: { s: { members: ["worker"], routing: "order", budget: { hard_cny: 5 } } },
  }));
  assert.deepEqual(hardOnly.scenes.s.budget, { hard_cny: 5 }, "budget 只给 hard_cny 也合法");
  assert.equal("soft_cny" in hardOnly.scenes.s.budget, false, "soft_cny 缺省不进解析结果");
  assert.equal("class_cap" in hardOnly.scenes.s, false, "class_cap 缺省不进解析结果");
  assert.equal("budget" in cfg.scenes.ask, false, "budget 缺省不进解析结果");

  // `_` 开头的注释键(示例/模板口径)忽略且不进返回值
  const commented = parseRoutes(JSON.stringify({
    _说明: "注释",
    version: 1,
    scenes: { a: { _note: "x", members: ["worker"], routing: "order", budget: { _说明: "y", hard_cny: 1 } } },
    _字段说明: { members: "..." },
  }));
  assert.deepEqual(Object.keys(commented.scenes), ["a"]);
  assert.equal("_说明" in commented, false);
  assert.equal("_note" in commented.scenes.a, false);
  assert.deepEqual(commented.scenes.a.budget, { hard_cny: 1 });
  console.log("① 合法配置逐字段解析: OK");
}

// ---------- ② 六类坏配置 fail-closed 各一断言(逐条指明场景) ----------
{
  const bad = (text, re, label) => {
    assert.throws(() => parseRoutes(JSON.stringify(text)), (e) => {
      assert.match(String(e.message), /config\/routes\.json 非法/, `${label}: 报错须点名文件`);
      assert.match(String(e.message), re, `${label}: 报错须可行动并指明场景`);
      return true;
    }, label);
  };
  // 1) 缺 members
  bad({ version: 1, scenes: { ask: { routing: "order" } } }, /场景 "ask" 缺 members/, "缺 members");
  // 2) routing 非法
  bad({ version: 1, scenes: { coding: { members: ["worker"], routing: "cheapest" } } }, /场景 "coding" routing 非法.*"cheapest".*"order"/, "routing 非法");
  // 3) class_cap 非法
  bad({ version: 1, scenes: { coding: { members: ["worker"], routing: "order", class_cap: "xxl" } } }, /场景 "coding" class_cap 非法.*"xxl".*s \/ m \/ l \/ xl/, "class_cap 非法");
  // 4) 预算负数(hard / soft 各一) —— 仍 fail-closed
  bad({ version: 1, scenes: { w: { members: ["worker"], routing: "order", budget: { hard_cny: -1 } } } }, /场景 "w" budget\.hard_cny 不能为负数.*-1/, "budget.hard_cny 负数");
  bad({ version: 1, scenes: { w: { members: ["worker"], routing: "order", budget: { hard_cny: 5, soft_cny: -2 } } } }, /场景 "w" budget\.soft_cny 不能为负数.*-2/, "budget.soft_cny 负数");
  // 5) 未知字段(场景层 / 顶层 / budget 层)
  bad({ version: 1, scenes: { ask: { members: ["worker"], routing: "order", fallback: "x" } } }, /场景 "ask" 未知字段 "fallback"/, "场景未知字段");
  bad({ version: 1, scene: {}, scenes: { ask: { members: ["worker"], routing: "order" } } }, /未知顶层字段 "scene"/, "顶层未知字段");
  bad({ version: 1, scenes: { ask: { members: ["worker"], routing: "order", budget: { hard_cny: 1, soft: 1 } } } }, /场景 "ask" budget 未知字段 "soft"/, "budget 未知字段");
  // 6) members 链内重名(候选链同一跳重复)
  bad({ version: 1, scenes: { ask: { members: ["worker", "worker"], routing: "order" } } }, /场景 "ask" 成员重名:"worker"/, "members 链内重名");
  // 另:非法 JSON / 缺 version / version 非 1 / 缺 scenes / 空 members 也 fail-closed
  assert.throws(() => parseRoutes("{ broken"), /config\/routes\.json 非法:不是合法 JSON/, "非法 JSON");
  bad({ scenes: {} }, /缺 version/, "缺 version");
  bad({ version: 2, scenes: {} }, /version 只认 1/, "version 非 1");
  bad({ version: 1 }, /缺 scenes 对象/, "缺 scenes 对象");
  bad({ version: 1, scenes: { ask: { members: [], routing: "order" } } }, /场景 "ask" members 必须是非空数组/, "members 空数组");
  // override.explicit_alias 悬空引用(指向不存在的场景)= fail-closed
  bad({ version: 1, scenes: { ask: { members: ["worker"], routing: "order" } }, override: { explicit_alias: "ghost" } }, /override\.explicit_alias 悬空引用:场景 "ghost" 未在 scenes 中定义/, "override 悬空引用");
  // 对照:合法配置不抛(坏例不是误杀)
  assert.doesNotThrow(() => parseRoutes(JSON.stringify({ version: 1, scenes: { ask: { members: ["worker"], routing: "order" } } })));
  assert.doesNotThrow(() => parseRoutes(JSON.stringify({ version: 1, scenes: { ask: { members: ["worker"], routing: "order" } }, override: { explicit_alias: "ask" } })), "override 指向已定义场景合法");
  console.log("② 六类坏配置 fail-closed + 悬空 override: OK");
}

// ---------- ③ soft_cny > hard_cny:只告警不 throw ----------
{
  const warnings = [];
  const cfg = parseRoutes(JSON.stringify({
    version: 1,
    scenes: { wuyiwei: { members: ["worker"], routing: "order", budget: { hard_cny: 10, soft_cny: 15 } } },
  }), warnings);
  assert.deepEqual(cfg.scenes.wuyiwei.budget, { hard_cny: 10, soft_cny: 15 }, "soft>hard 给定值照常解析(不 throw)");
  assert.ok(warnings.length === 1, `parseRoutes 出 1 条告警(实际 ${warnings.length})`);
  assert.ok(warnings[0].includes('场景 "wuyiwei"') && warnings[0].includes("soft_cny(15)") && warnings[0].includes("hard_cny(10)"), "告警点明场景与两值");
  assert.equal(sceneBudgetOf(cfg, "wuyiwei").warnings.length, 1, "sceneBudgetOf 同口径也告警");
  // soft == hard 不告警(≤ 合法)
  const eqWarnings = [];
  parseRoutes(JSON.stringify({
    version: 1,
    scenes: { w: { members: ["worker"], routing: "order", budget: { hard_cny: 10, soft_cny: 10 } } },
  }), eqWarnings);
  assert.equal(eqWarnings.length, 0, "soft == hard 不告警");
  console.log("③ soft>hard 只告警不 throw: OK");
}

// ---------- ④ 空配置零破坏 ----------
{
  for (const [label, text] of [["缺失(null)", null], ["空白", "  \n"], ["空表", '{"version":1,"scenes":{}}']]) {
    const c = parseRoutes(text);
    assert.deepEqual(c, { version: 1, scenes: {} }, `${label} → 空表`);
    assert.deepEqual(
      resolveSceneName(c, { user: "bob", purpose: "ask" }),
      { scene: "default", level: "default", chain: ["worker"], bypass: false },
      `${label} → 现行为:一切走 default_alias`,
    );
    assert.deepEqual(
      sceneBudgetOf(c, "bob"),
      { hard_cny: null, soft_cny: null, source: "none", warnings: [] },
      `${label} → 无场景帽`,
    );
  }
  console.log("④ 空配置零破坏: OK");
}

// ---------- ⑤ 选链 sceneChainOf + class_cap 过滤 ----------
{
  const cfg = parseRoutes(JSON.stringify({
    version: 1,
    scenes: {
      ask: { members: ["ask-cheap", "worker"], routing: "order", class_cap: "s" },
      coding: { members: ["coding-strong", "worker"], routing: "order", class_cap: "l" },
      wuyiwei: { members: ["worker"], routing: "order" },
    },
  }));
  const cls = { "ask-cheap": "s", "coding-strong": "l", worker: "m", local: "s", max: "xl" };
  const classOf = (m) => cls[m];

  assert.deepEqual(sceneChainOf(cfg, "ask", { classOf }), ["ask-cheap"], "class_cap=s:档位 m 的 worker 被过滤(超帽不可选)");
  assert.deepEqual(sceneChainOf(cfg, "coding", { classOf }), ["coding-strong", "worker"], "class_cap=l:l/m 均可选,顺序不变");
  assert.deepEqual(sceneChainOf(cfg, "coding", { cap: "s", classOf }), [], "调用期 cap 与 class_cap 取更严者:s 下 l/m 全滤空");
  assert.deepEqual(sceneChainOf(cfg, "wuyiwei", { classOf }), ["worker"], "无 class_cap:整链返回");
  assert.deepEqual(sceneChainOf(cfg, "wuyiwei", { cap: "s", classOf }), [], "调用期 cap=s:worker(m) 被滤");
  assert.deepEqual(sceneChainOf(cfg, "wuyiwei", { cap: "xl", classOf }), ["worker"], "调用期 cap 放宽(无场景帽时生效)");
  assert.deepEqual(sceneChainOf(cfg, "nope", { classOf }), [], "未知场景=空链(调用方 fail-closed)");
  assert.deepEqual(sceneChainOf(cfg, "ask", { classOf: () => undefined }), [], "档位未知的候选一律不可选");
  assert.throws(() => sceneChainOf(cfg, "ask"), /场景 "ask" 配了 class_cap="s".*classOf/, "档帽生效却没给档位表=fail-closed(不静默不过滤)");
  assert.throws(() => sceneChainOf(cfg, "wuyiwei", { cap: "huge" }), /调用期 cap 非法/, "调用期 cap 非法=fail-closed");
  assert.deepEqual(sceneChainOf(cfg, sceneOf(cfg, "ask"), { classOf }), ["ask-cheap"], "scene 传对象亦可");
  console.log("⑤ 选链 class_cap 过滤: OK");
}

// ---------- ⑥ 解析顺序四级 + 显式 alias bypass + override 钉场景 ----------
{
  const cfg = parseRoutes(JSON.stringify({
    version: 1,
    scenes: {
      default: { members: ["worker"], routing: "order" },
      ask: { members: ["ask-cheap", "worker"], routing: "order" },
      coding: { members: ["coding-strong"], routing: "order" },
      wuyiwei: { members: ["personal-strong"], routing: "order" },
    },
    override: { explicit_alias: "bypass_scene" },
  }));
  assert.deepEqual(
    resolveSceneName(cfg, { scene: "coding", user: "wuyiwei", purpose: "ask" }),
    { scene: "coding", level: "explicit", chain: ["coding-strong"], bypass: false },
    "① 显式 scene 压过个人场景/purpose 场景",
  );
  assert.deepEqual(
    resolveSceneName(cfg, { user: "wuyiwei", purpose: "ask" }),
    { scene: "wuyiwei", level: "personal", chain: ["personal-strong"], bypass: false },
    "② 个人场景(user 名命中)压过 purpose 场景",
  );
  assert.deepEqual(
    resolveSceneName(cfg, { user: "bob", purpose: "ask" }),
    { scene: "ask", level: "purpose", chain: ["ask-cheap", "worker"], bypass: false },
    "③ purpose 场景命中",
  );
  assert.deepEqual(
    resolveSceneName(cfg, { user: "bob", purpose: "unknown-purpose" }),
    { scene: "default", level: "default", chain: ["worker"], bypass: false },
    "④ 未命中走 default 场景",
  );
  // 显式 alias:绕选链(单跳直选)但仍归属解析出的场景(照吃场景帽)
  assert.deepEqual(
    resolveSceneName(cfg, { alias: "max-9", user: "wuyiwei", purpose: "ask" }),
    { scene: "wuyiwei", level: "personal", chain: ["max-9"], bypass: true },
    "显式 alias:绕过选链([alias] 单跳),仍归个人场景",
  );
  assert.deepEqual(
    resolveSceneName(cfg, { scene: "coding", alias: "max-9" }),
    { scene: "coding", level: "explicit", chain: ["max-9"], bypass: true },
    "显式 scene+alias:场景照归显式,链=alias 直选",
  );
  // override.explicit_alias 填场景名:显式 alias 的归属场景钉到该场景(吃它的帽)
  const pinnedCfg = parseRoutes(JSON.stringify({
    version: 1,
    scenes: {
      coding: { members: ["coding-strong"], routing: "order" },
      wuyiwei: { members: ["personal-strong"], routing: "order" },
    },
    override: { explicit_alias: "coding" },
  }));
  assert.deepEqual(
    resolveSceneName(pinnedCfg, { alias: "max-9", user: "wuyiwei" }),
    { scene: "coding", level: "explicit", chain: ["max-9"], bypass: true },
    "override 钉场景:显式 alias 归钉住的场景(不再走个人场景)",
  );
  assert.deepEqual(
    resolveSceneName(pinnedCfg, { user: "wuyiwei" }),
    { scene: "wuyiwei", level: "personal", chain: ["personal-strong"], bypass: false },
    "无显式 alias 时 override 不参与(照常四级解析)",
  );
  // 显式 scene 不在表里 = fail-closed(不静默回落 default)
  assert.throws(() => resolveSceneName(cfg, { scene: "nope" }), /显式场景 "nope" 未在 config\/routes\.json 的 scenes 中定义/, "显式场景不存在=fail-closed");
  // 场景表无 default 且未命中 → default_alias 直通(调用方传 gw.json default_alias,缺省 worker)
  const noDefault = parseRoutes('{"version":1,"scenes":{"ask":{"members":["ask-cheap"],"routing":"order"}}}');
  assert.deepEqual(
    resolveSceneName(noDefault, { purpose: "zzz", defaultAlias: "local" }),
    { scene: "default", level: "default", chain: ["local"], bypass: false },
    "无 default 场景=default_alias 直通(缺省 worker,可传 gw default_alias)",
  );
  assert.deepEqual(
    resolveSceneName(noDefault, { purpose: "zzz" }),
    { scene: "default", level: "default", chain: ["worker"], bypass: false },
    "defaultAlias 缺省 worker",
  );
  // classOf 透传:解析出的链按 class_cap 过滤
  const capped = parseRoutes('{"version":1,"scenes":{"default":{"members":["worker","local"],"routing":"order","class_cap":"s"}}}');
  assert.deepEqual(
    resolveSceneName(capped, { classOf: (m) => ({ worker: "m", local: "s" })[m] }),
    { scene: "default", level: "default", chain: ["local"], bypass: false },
    "resolveSceneName 透传 classOf → 场景链按 class_cap 过滤",
  );
  console.log("⑥ 解析顺序四级 + 显式 alias bypass + override 钉场景: OK");
}

// ---------- ⑦ sceneBudgetOf:场景优先 / 兼容回退 / 告警 ----------
{
  const cfg = parseRoutes(JSON.stringify({
    version: 1,
    scenes: {
      wuyiwei: { members: ["worker"], routing: "order", budget: { hard_cny: 20, soft_cny: 10 } },
      ask: { members: ["ask-cheap"], routing: "order" },
    },
  }));
  const principals = {
    tk_a: { user: "bob", scope: "chat", hard_cny: 30, soft_cny: 20 },
    tk_b: { user: "carol", scope: "chat", hard_cny: 8, soft_cny: 12 }, // 坏数据:soft > hard
    tk_c: { user: "dave", scope: "chat" },
    tk_d: { user: "erin", scope: "chat", hard_cny: -5 },
  };
  // 场景配了 budget → 场景优先(不与 principal 混合)
  assert.deepEqual(
    sceneBudgetOf(cfg, "wuyiwei", { tk_w: { user: "wuyiwei", hard_cny: 999, soft_cny: 1 } }),
    { hard_cny: 20, soft_cny: 10, source: "scene", warnings: [] },
    "场景 budget 优先于同名 principal",
  );
  // 场景未配 budget → 回退同名 principal 的 hard_cny/soft_cny(principals.json 兼容预算)
  assert.deepEqual(
    sceneBudgetOf(cfg, "bob", principals),
    { hard_cny: 30, soft_cny: 20, source: "principal", warnings: [] },
    "无 budget 回退同名 principal(兼容迁移)",
  );
  assert.deepEqual(
    sceneBudgetOf(cfg, "ask", { tk_a: { user: "ask", hard_cny: 3 } }),
    { hard_cny: 3, soft_cny: null, source: "principal", warnings: [] },
    "场景存在但未配 budget → 照回退同名 principal(soft 缺省=null)",
  );
  // 都未配 → 不设帽(不拦)
  assert.deepEqual(
    sceneBudgetOf(cfg, "dave", principals),
    { hard_cny: null, soft_cny: null, source: "none", warnings: [] },
    "无场景 budget 且同名 principal 无预算=不设帽",
  );
  assert.deepEqual(
    sceneBudgetOf(cfg, "ask"),
    { hard_cny: null, soft_cny: null, source: "none", warnings: [] },
    "无 principals 入参=不设帽",
  );
  // soft > hard 告警不静默(兼容 principal 路径未被 parseRoutes 校验)
  const bad = sceneBudgetOf(cfg, "carol", principals);
  assert.equal(bad.source, "principal");
  assert.equal(bad.hard_cny, 8);
  assert.equal(bad.soft_cny, 12);
  assert.ok(bad.warnings.some((w) => w.includes("soft_cny(12)") && w.includes("hard_cny(8)")), "soft>hard 告警点名两值与场景");
  // 负数为坏数据:按 0 计 + 告警(fail-closed 方向:0 帽=任何花费都超)
  const neg = sceneBudgetOf(cfg, "erin", principals);
  assert.equal(neg.hard_cny, 0, "负数按 0 计");
  assert.equal(neg.source, "principal");
  assert.ok(neg.warnings.some((w) => w.includes("为负数(-5)")), "负数告警");
  // 手写场景对象(绕过 parseRoutes)soft>hard 同样告警
  const manual = { version: 1, scenes: { x: { members: ["worker"], routing: "order", budget: { hard_cny: 5, soft_cny: 9 } } } };
  const m = sceneBudgetOf(manual, "x");
  assert.equal(m.source, "scene");
  assert.ok(m.warnings.some((w) => w.includes("soft_cny(9)") && w.includes("hard_cny(5)")), "手写对象 soft>hard 同样告警");
  console.log("⑦ sceneBudgetOf 场景帽 + 兼容回退 + 告警: OK");
}

// ---------- ⑧ 随包模板与示例可解析(单一真源防漂移)+ 模板真场景零行为漂移 ----------
{
  const tplSrc = readFileSync(new URL("../packages/cli/templates/config/routes.json", import.meta.url), "utf8");
  const tplBuiltin = readFileSync(new URL("../packages/cli/builtin/templates/config/routes.json", import.meta.url), "utf8");
  assert.ok(Buffer.from(tplSrc).equals(Buffer.from(tplBuiltin)), "源码模板与发包快照 builtin/templates/config/routes.json 字节一致");
  const tpl = parseRoutes(tplSrc);
  const names = Object.keys(tpl.scenes);
  assert.ok(names.length >= 1, "模板带真场景(非空表;cospi create 生成的工程里坏配置校验走得到)");
  assert.ok(sceneOf(tpl, "default") && sceneOf(tpl, "ask"), "模板含 default/ask 入门场景");
  // 模板成员只用内置 DEFAULTS 的 alias(不造 ask-cheap 这类未配置 alias 的悬空链)
  const classes = Object.fromEntries(Object.entries(DEFAULTS.aliases).map(([k, v]) => [k, v.class]));
  for (const n of names) {
    for (const m of tpl.scenes[n].members) assert.ok(Object.hasOwn(DEFAULTS.aliases, m), `模板场景 "${n}" 的成员 "${m}" 须是内置 DEFAULTS alias`);
  }
  // 模板零行为漂移:default 场景首选=default_alias(worker);purpose=ask 也首选 worker;class_cap 过滤后仍含 worker
  const tplDefault = resolveSceneName(tpl, { classOf: (m) => classes[m] });
  assert.equal(tplDefault.scene, "default");
  assert.equal(tplDefault.chain[0], DEFAULTS.default_alias, "模板 default 场景首选 = gw.json default_alias(零行为漂移)");
  const tplAsk = resolveSceneName(tpl, { purpose: "ask", classOf: (m) => classes[m] });
  assert.equal(tplAsk.scene, "ask");
  assert.equal(tplAsk.chain[0], DEFAULTS.default_alias, "模板 ask 场景首选 = default_alias");
  const tplFallback = resolveSceneName(tpl, { purpose: "zzz", classOf: (m) => classes[m] });
  assert.equal(tplFallback.scene, "default");
  // 示例可解析
  const ex = parseRoutes(readFileSync(new URL("../docs/routes.example.json", import.meta.url), "utf8"));
  assert.ok(sceneOf(ex, "ask") && sceneOf(ex, "coding") && sceneOf(ex, "wuyiwei"), "docs/routes.example.json 含 ask/coding/wuyiwei 场景");
  assert.equal(ex.scenes.wuyiwei.budget.hard_cny, 20, "示例场景帽可解析");
  assert.equal(ex.override?.explicit_alias, "bypass_scene", "示例 override 可解析");
  console.log("⑧ 模板/示例可解析 + 模板真场景零行为漂移: OK");
}

console.log("routes-test: OK");
