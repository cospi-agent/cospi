// issue#150:面板「技能」tab 的 daemon 侧 provider——与 CLI `cospi skill` 同一套真源:
//  - 已装清单 = listSkillEntries 两闸(scope 档位 + resolver.can read 的 AND,与 worker 执行物化同一把 resolver;不另建第二套读侧);
//  - 市场浏览/安装/更新/卸载 = loadSkillIndex/fetchSkillFiles/skillSecurityGates/installSkill/removeSkill 同参数复用;
//  - 红线(#101 §5):只出键名与设/未设状态,值与残影一概不出;行内设值走 /panel/env(那边 admin 门 + 域事件 + 全打码)。
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { categoryOf, loadResources, principalOf, type Engine, type EnvDeclSource, type Resource, type ResourceResolver } from "@cospi/core";
import { listSkillEntries, skillResourceId, type SkillScope } from "./skills.ts";
import { DEFAULT_SKILLS_URL, fetchSkillFiles, installSkill, loadSkillIndex, parseSkillEnvDecls, readSkillLock, readSkillSources, removeSkill, skillSecurityGates } from "./skillstore.ts";
import type { PanelMarketView, PanelSkillsProvider, PanelSkillsView, PanelSkillRow } from "@cospi/webview";

export interface PanelSkillsDeps {
  /** 与 daemon/worker 同一把 resolver:可见集 = 该 principal 的 .can 结果(不恒全开、也不按角色另收窄)。 */
  resolver: ResourceResolver;
  /** 授权真源 = 同一张 resource_grant 表(daemon 注入与 daemon 同实例;缺授权编辑面=注入对象)。 */
  grants?: {
    /** 装/卸后重建资源目录——不重建则新装技能在 .can 里悬空(fail-closed)永远看不见。 */
    syncCatalog(scanned: Resource[], managedTypes?: string[]): void;
    /** 授权清单(全表):面板按 `skill:<id>` 过滤出覆盖,授权=「谁可用/不可见」的唯一真源。 */
    grants(): { subject: string; resource_id: string; level: string }[];
    grant(subject: string, resourceId: string, level: "read" | "use", note?: string): void;
    revoke(subject: string, resourceId: string): boolean;
    /** catalog 里查资源(不存在的技能不给发悬空 grant)。 */
    resource(id: string): unknown;
  };
  /** 市场索引覆写(测试/本地镜像;缺省走 CLI 同链:COSPI_SKILLS_URL > 在册源)。 */
  indexUrl?: () => string | undefined;
}

export function makePanelSkills(deps: PanelSkillsDeps): PanelSkillsProvider {
  const srcOf = (stateDir: string, source?: string): { label: string; url: string | undefined } => {
    const sources = readSkillSources(stateDir);
    const named = source ?? (typeof sources._default === "string" ? sources._default : "official");
    const explicit = source ? (sources[source] ?? (/^https?:\/\//.test(source) ? source : undefined)) : undefined;
    const url = explicit ?? deps.indexUrl?.() ?? process.env.COSPI_SKILLS_URL ?? sources[named] ?? (/^https?:\/\//.test(named) ? named : undefined) ?? (source ? undefined : DEFAULT_SKILLS_URL);
    return { label: source ?? named, url };
  };
  const resync = (stateDir: string): void => {
    deps.grants?.syncCatalog(loadResources(stateDir).all);
  };

  const list = (engine: Engine, req: object): PanelSkillsView => {
    const stateDir = engine.stateDir;
    const p = principalOf(req);
    const full = !p || p.scope === "admin" || p.scope === "panel" || p.legacy === true;
    // #159:清单可见集 = 该 principal 可见集 = .can 结果;词表外票面按最低档 worker 兜底(fail-closed)。
    const callerScope: SkillScope = full ? "admin" : p!.scope === "chat" ? "chat" : "worker";
    const visible = listSkillEntries(stateDir, callerScope, p?.user ?? null, deps.resolver, "read");
    const total = loadResources(stateDir).skills.length;
    const lock = readSkillLock(stateDir);
    const byKey = new Map(engine.envRows().map((r) => [r.key, r]));
    const skillsRoot = join(stateDir, "skills");
    const installed: PanelSkillRow[] = visible.map((e) => {
      const env = parseSkillEnvDecls(readFileSync(e.path, "utf8"))
        .filter((d) => d.name !== "")
        .map((d) => {
          const row = byKey.get(d.name);
          return { key: d.name, required: d.extra.required === "true", secret: d.extra.secret === "true", set: row !== undefined && !row.expired };
        });
      const le = lock[e.name];
      return {
        name: e.name,
        description: e.description,
        category: e.category,
        scope: e.scope,
        relPath: relative(skillsRoot, e.path).split("\\").join("/"),
        version: le?.version ?? null,
        sha256: le ? String(le.sha256).slice(0, 12) : null,
        source: le?.source ?? null,
        env,
        grants: (deps.grants?.grants() ?? []).filter((g) => g.resource_id === `skill:${e.id}`).map((g) => ({ subject: g.subject, level: g.level })),
      };
    });
    const hint =
      installed.length === 0
        ? total === 0
          ? "这台机器还没装技能:切到「市场」页浏览并安装,或 CLI `cospi skill install <名>`(创建时可用 --skills 勾选)。"
          : "这台机器已装技能,但当前票面看不到(scope 档位或 grants 未放行)。"
        : undefined;
    return { generated_ts: new Date().toISOString(), installed, ...(hint !== undefined ? { hint } : {}) };
  };

  const market = async (engine: Engine, q: { search?: string; category?: string; source?: string }): Promise<PanelMarketView> => {
    const stateDir = engine.stateDir;
    const src = srcOf(stateDir, q.source);
    if (!src.url) return { source: src.label, entries: [], error: `未知名来源:${src.label}(用 cospi skill source 登记,或用 COSPI_SKILLS_URL 指一个索引)` };
    let idx;
    try {
      idx = await loadSkillIndex(src.url);
    } catch (e) {
      return { source: src.label, entries: [], error: `市场拉取失败:${String((e as Error)?.message ?? e).slice(0, 200)}` };
    }
    const search = String(q.search ?? "").trim().toLowerCase();
    const category = String(q.category ?? "").trim();
    const lock = readSkillLock(stateDir);
    const entries = idx.skills
      .filter((s) => search === "" || s.name.toLowerCase().includes(search) || (s.description ?? "").toLowerCase().includes(search))
      .filter((s) => category === "" || categoryOf(s.category) === category)
      .map((s) => {
        const le = lock[s.name];
        return {
          name: s.name,
          description: s.description ?? "",
          category: categoryOf(s.category),
          version: s.version,
          installed: le !== undefined && le.sha256 === s.sha256,
          updatable: le !== undefined && le.sha256 !== s.sha256,
        };
      });
    return { source: src.label, entries };
  };

  const act = async (engine: Engine, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> => {
    const stateDir = engine.stateDir;
    const op = typeof body.op === "string" ? body.op : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (op !== "install" && op !== "update" && op !== "remove" && op !== "grant-add" && op !== "grant-remove") return { status: 400, body: { error: "op 须为 install|update|remove|grant-add|grant-remove" } };
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name)) return { status: 400, body: { error: `技能名不合法:${name}` } };
    // issue#150 授权可视:grant-add/grant-remove 直接改 resource_grant 真源(写穿 grants.json + git 提交,同 CLI `cospi grant`)。
    // 白名单只挡坏形制:`*`(全员开放=撤销 default deny)与 `legacy:` 自报链(#155 后失效,不再经面板发权)。
    if (op === "grant-add" || op === "grant-remove") {
      if (deps.grants === undefined) return { status: 400, body: { error: "授权面未挂载(缺 grants 注入)" } };
      const rawSubject = typeof body.subject === "string" ? body.subject.trim() : "";
      if (rawSubject === "" || rawSubject === "*" || rawSubject.startsWith("legacy:")) return { status: 400, body: { error: `主体不在白名单:${rawSubject || "(空)"}` } };
      // 归一:裸名=person(`alice`→`person:alice`);`@dev`=组;`person:`/`group:` 原样(Grants 侧再统一 group 前缀)。
      const subject = rawSubject.startsWith("person:") || rawSubject.startsWith("group:") ? rawSubject : rawSubject.startsWith("@") ? `group:${rawSubject}` : `person:${rawSubject}`;
      // grant 键 = `skill:<id>`,id = skills/ 下相对路径去 .md(如 env-skill/SKILL),**不是** frontmatter 里的技能名。
      const id = skillResourceId(stateDir, name);
      if (id === undefined || deps.grants.resource(id) === undefined) return { status: 404, body: { error: `未登记技能:${name}(先安装,不给悬空 grant 发权)` } };
      if (op === "grant-add") {
        const level = body.level === "read" ? ("read" as const) : ("use" as const);
        deps.grants.grant(subject, id, level, "panel 技能tab");
        return { status: 200, body: { ok: true, message: `已给 ${subject} 发 ${level}:${name}` } };
      }
      const gone = deps.grants.revoke(subject, id);
      return { status: 200, body: gone ? { ok: true, message: `已撤销 ${subject} 对 ${name} 的授权` } : { ok: false, error: `撤销失败(可能本就没有该授权):${subject}` } };
    }
    if (op === "remove") {
      let r: { removed: string[]; kept: string[] };
      try {
        r = removeSkill(stateDir, name);
      } catch (e) {
        return { status: 200, body: { ok: false, error: String((e as Error)?.message ?? e) } };
      }
      if (r.removed.length > 0) resync(stateDir);
      if (r.removed.length === 0) {
        return { status: 200, body: { ok: false, error: r.kept.length > 0 ? `未删除(用户改过或非本工具管理):${r.kept.join(", ")}` : `未安装:${name}` } };
      }
      return { status: 200, body: { ok: true, removed: r.removed, kept: r.kept } };
    }
    const src = srcOf(stateDir, typeof body.source === "string" ? body.source : undefined);
    if (!src.url) return { status: 200, body: { ok: false, error: `未知名来源:${src.label}` } };
    let idx;
    try {
      idx = await loadSkillIndex(src.url);
    } catch (e) {
      return { status: 200, body: { ok: false, error: `市场拉取失败:${String((e as Error)?.message ?? e).slice(0, 200)}` } };
    }
    const entry = idx.skills.find((s) => s.name === name);
    if (!entry) return { status: 404, body: { error: `市场未命中:${name}` } };
    let files;
    try {
      files = fetchSkillFiles(entry, src.url);
    } catch (e) {
      return { status: 200, body: { ok: false, error: `拉取技能文件失败:${String((e as Error)?.message ?? e).slice(0, 200)}` } };
    }
    try {
      skillSecurityGates(entry, files);
    } catch (e) {
      return { status: 422, body: { ok: false, error: `安全闸拒绝:${String((e as Error)?.message ?? e).slice(0, 300)}` } };
    }
    const r = installSkill(stateDir, entry, files, { source: `${src.label}:${src.url}`, update: op === "update" });
    if (r.conflict.length > 0) return { status: 409, body: { ok: false, error: `拒绝覆盖(用户改过或非本工具管理):${r.conflict.join(", ")}` } };
    if (r.installed.length === 0) return { status: 200, body: { ok: true, installed: [], message: `${name} 已是最新(${entry.version})` } };
    resync(stateDir);
    return { status: 200, body: { ok: true, installed: r.installed } };
  };

  // issue#150:技能 env 声明并入 /panel/env 聚合面——无插件命名空间 → scope:shared(键名原样),secret 按声明打码。
  const envDecls = (engine: Engine): EnvDeclSource[] => {
    const out: EnvDeclSource[] = [];
    for (const s of loadResources(engine.stateDir).skills) {
      let text = "";
      try {
        text = readFileSync(s.path, "utf8");
      } catch {
        continue;
      }
      const env = parseSkillEnvDecls(text)
        .filter((d) => d.name !== "")
        .map((d) => ({ name: d.name, scope: "shared" as const, required: d.extra.required === "true", secret: d.extra.secret === "true", desc: d.extra.desc ?? "" }));
      if (env.length > 0) out.push({ plugin: s.id, enabled: true, env });
    }
    return out;
  };

  const isSecretKey = (engine: Engine, key: string): boolean => {
    for (const s of loadResources(engine.stateDir).skills) {
      let text = "";
      try {
        text = readFileSync(s.path, "utf8");
      } catch {
        continue;
      }
      if (parseSkillEnvDecls(text).some((d) => d.name === key && d.extra.secret === "true")) return true;
    }
    return false;
  };

  return { list, market, act, isSecretKey, envDecls };
}
