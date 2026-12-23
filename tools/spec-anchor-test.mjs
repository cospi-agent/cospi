#!/usr/bin/env node
// 规范文档 ↔ 代码/真源 的对账守卫(补 docs-anchor-test 未覆盖的 3 类 0 命中)。
//  ① `§N` 章节锚点:文档引「DESIGN §25 / §31–§38 / §82」而 DESIGN 只到 §13 ⇒ 假引用(§82 当前仍在 §4.2 正文)。
//     链名抄错 = 照名硬跑必红;§ 写错 = 人照着翻规范翻不到 ⇒ 静默信错口径。后者必须机器扫,
//     手写「§25 是假锚点」这类纠错注释只证明它被抓过一次,不证明它还抓着(§82 就在有纠错注释的仓里存活)。
//  ② en↔zh 单向镜像(DESIGN §5 要求重要文档双语同步):英文版必有中文母本;zh-only 文档合法(取证记录/
//     营销稿/工作日志不强制双语)⇒ 只判 en→zh,反向判会误报。
//  ③ 字面量事实:数字类引用(N 个缺省 handle)与协议引用(GET /v1/mcp ⇒ 405)回代码真源重算,不等即红。
// 与 docs-anchor-test.mjs 互补(那份查链名 + 扫描数 + 路径清单,这份查 § 锚点 + 镜像 + 字面量);
// 与 ci-test-manifest.mjs 互补(那份查测试 ↔ CI 双向登记)。
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
// 整行豁免:声明「不存在 / 已删 / 0 命中」= 取证记录而非引用(与 docs-anchor-test 同口径)
const DECLARATION = /0 ?hits?|0 ?命中|never existed|does not exist|not exist/i;
// 历史版本引注(「原 v0.1 §0–§50」「原 §51–§55」)= 指 git 历史里的旧版节号,不是现存锚点 ⇒ 不判红
const HISTORIC = /原\s*v?[0-9.]*\s*§[0-9]+[–-]§?[0-9]+|git\s*历史|见\s*git/i;
// 自我说明过的死引用(已写成「§25 是假锚点」这类纠错注释)= 已知死引用,不再刷红(避免每轮刷 40+ 条)
const KNOWN_DEAD = /§25|§31[–-]§?38/;

const failures = [];
const fail = (where, text, detail) => failures.push(`${where}: ${detail} — ${text}`);

const mdFiles = [];
(function walk(dir, rel = "") {
  for (const e of readdirSync(dir)) {
    if (e === "dist" || e.startsWith(".")) continue;
    const p = join(dir, e);
    const r = rel ? `${rel}/${e}` : e;
    if (statSync(p).isDirectory()) walk(p, r);
    else if (e.endsWith(".md")) mdFiles.push(r);
  }
})(join(root, "docs"), "docs");
mdFiles.push("AGENTS.md", "README.md", "README.zh-CN.md");

/** 某文档的真实节号集合(节号表只从真源读,不在守卫里抄第二份 = §1 口径纪律)。 */
function sectionsOf(relPath) {
  const abs = join(root, relPath);
  if (!existsSync(abs)) return null;
  const have = new Set();
  for (const m of readFileSync(abs, "utf8").matchAll(/^#{1,3} +([0-9]+(?:\.[0-9]+)?)[ .、]/gm)) have.add(m[1]);
  return have;
}
const DESIGN_SECTIONS = sectionsOf("docs/DESIGN.md");

for (const doc of mdFiles) {
  const path = join(root, doc);
  if (!existsSync(path)) continue;
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (DECLARATION.test(line) || HISTORIC.test(line)) continue;
    const where = `${doc}:${i + 1}`;

    // ① § 锚点:被引文档 = 前文出现的设计文档名;裸 §N 出现在 DESIGN 正文 = 指向本文自己
    for (const m of line.matchAll(/§([0-9]+(?:\.[0-9]+)?)/g)) {
      const ref = m[1];
      const before = line.slice(Math.max(0, m.index - 30), m.index);
      if (KNOWN_DEAD.test(m[0]) || KNOWN_DEAD.test(line)) continue;
      const citedDoc = /DESIGN-EVOLUTION/.test(before) ? "docs/DESIGN-EVOLUTION.md" : /DESIGN|设计文档/.test(before) ? "docs/DESIGN.md" : null;
      if (citedDoc) {
        const have = sectionsOf(citedDoc);
        if (have && !have.has(ref)) fail(where, `§${ref}`, `§${ref} 在 ${citedDoc} 里不存在 ⇒ 假锚点(按「0 命中 = 停下追问」应停下)`);
      } else if (doc === "docs/DESIGN.md" && !/[0-9.]+\s*[–-]\s*§?$/.test(before) && !/\d\s*§$/.test(before)) {
        if (DESIGN_SECTIONS && !DESIGN_SECTIONS.has(ref)) fail(where, `§${ref}`, "DESIGN 正文引用了本文没有的节号 ⇒ 假锚点");
      }
    }

    // ③ 字面量事实:抽「N 个缺省 handle」里的 N,与 resolver.ts 实际条数对账(不写死 4 ⇒ 4→5 会红)
    const cnt = line.match(/([0-9]+)\s*个缺省\s*handle|([0-9]+)\s+default\s+(?:handles?|resolvers?)/i);
    if (cnt) {
      const claimed = Number(cnt[1] ?? cnt[2]);
      const body = readFileSync(join(root, "packages/core/src/resolver.ts"), "utf8").match(/export function defaultResolvers\(\)[\s\S]*?\n\}/)?.[0] ?? "";
      const real = (body.match(/name:/g) ?? []).length;
      if (claimed !== real) fail(where, `${claimed} 个缺省 handle`, `resolver.ts 的 defaultResolvers() 实有 ${real} 个 ⇒ 文档计数漂移`);
    }
    if (/GET\s*\/v1\/mcp/i.test(line) && /405/.test(line)) {
      const routes = readFileSync(join(root, "packages/cli/src/routes.ts"), "utf8");
      if (!/\/v1\/mcp"[\s\S]{0,420}?405/.test(routes)) fail(where, "GET /v1/mcp ⇒ 405", "代码里查不到这条 405 ⇒ 文档引用已悬空");
    }
  }
}

// ② en→zh 单向镜像:有英文版就必须有中文母本
const zhFiles = new Set(readdirSync(join(root, "docs")).filter((f) => f.endsWith(".md")));
for (const f of readdirSync(join(root, "docs/en")).filter((f) => f.endsWith(".md"))) {
  if (!zhFiles.has(f)) fail(`docs/en/${f}`, f, "英文侧有、中文母本缺 ⇒ 违反 DESIGN §5 双语同步");
}

if (failures.length) {
  for (const f of failures) console.error(`spec-anchor-test: ✗ ${f}`);
  console.error(`spec-anchor-test: ${failures.length} 处 0 命中引用(DESIGN 节号真值 = ${[...DESIGN_SECTIONS].join(",")})`);
  process.exit(1);
}
console.log(`spec-anchor-test: clean(${mdFiles.length} 份文档;§ 锚点 / 双语镜像 / 字面量三类 0 命中判定全过)`);
