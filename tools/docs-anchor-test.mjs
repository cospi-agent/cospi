#!/usr/bin/env node
// issue#188 落点 1:文档里的「链名 / 文件数 / 行号」三类派生引用必须可对账，跑一次就能复现 #181 的两类 0 命中。
//  ① 文档把测试链名写成锚点(`tools/x-test.mjs:12` / `x-test.mjs:12`)⇒ 反查 tools/ 与 ci.yml，缺任一侧 = 假引用(照名硬跑必红)。
//  ② 文档抄写扫描数(`N files scanned` / `N files, N exit`)⇒ 现场重算比对，不等 = 计数漂移(等价于「派生数别抄进文档」)。
//  ③ `test:<锚点>` 与 `docs/{,en/}<名>` / `tools/{a,b}.mjs` 清单 ⇒ 逐个反查落点;`dist/` 前缀不参与(#181:命中 dist/ ≠ 主链锚点)。
//  ④ **带行号的文件引用**(`x.ts:123` 这类)⇒ 一律红:行号随代码改动必腐 ⇒ 只写「文件路径 + 符号名」(AGENTS §6 口径纪律)。
// 「0 命中 / 已删 / never existed」这类**声明不存在**的行整行豁免——那是取证记录，不是引用。
// 与 tools/ci-test-manifest.mjs(测试↔CI 双向登记)、core/evolveperm.ts(自进化补丁里的链名判定)互补:本脚本专治「文档抄写漂移」。
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const toolsDir = join(root, "tools");
const coreSrc = join(root, "packages", "core", "src");
const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");

// 声明某物「不存在 / 已删」的行 = 取证记录，不参与 0 命中判定
const DECLARATION = /0 ?hits?|0 ?命中|已删|deleted|不存在|never existed|does not exist|not exist/i;
const docs = [
  "AGENTS.md",
  "README.md",
  "README.zh-CN.md",
  "docs/DESIGN.md",
  "docs/capability-audit.md",
  "docs/en/capability-audit.md",
  "docs/upgrade.md",
  "docs/en/upgrade.md",
  "docs/capabilities.md",
  "docs/en/capabilities.md",
  "docs/capabilities.generated.md",
  "docs/doc-code-drift.md",
  "docs/design-decisions.md",
];

const listDir = (dir) => readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile());

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const testFiles = listDir(toolsDir).filter((f) => f.endsWith("-test.mjs"));
const toolsFiles = listDir(toolsDir);
const coreFiles = walk(coreSrc);
// 生成物锚点真源(docs/capabilities.generated.md 的 `<a id="..."></a>` 或 `{#id}` 节锚点)
const generatedPath = join(root, "docs", "capabilities.generated.md");
const generatedText = existsSync(generatedPath) ? readFileSync(generatedPath, "utf8") : "";
const generatedAnchors = new Set([
  ...[...generatedText.matchAll(/<a\s+id="([a-z0-9-]+)"><\/a>/g)].map((m) => m[1]),
  ...[...generatedText.matchAll(/\{#([a-z0-9-]+)\}/g)].map((m) => m[1]),
]);
// CI 实际执行的 tools/*.mjs 台架(含 *-test.mjs 与 l3-replay.mjs 等可执行规格)
const ciExecTools = new Set(
  [...ci.matchAll(/node tools\/([A-Za-z0-9_.-]+\.mjs)/g)]
    .map((m) => m[1])
    .filter((f) => existsSync(join(toolsDir, f))),
);
const isExecSpecAnchor = (anchor) => {
  const norm = anchor.replace(/^docs\//, "");
  if (generatedAnchors.has(norm)) return true;
  if (norm.startsWith("capabilities.generated.md#")) return generatedAnchors.has(norm.slice("capabilities.generated.md#".length));
  if (norm.startsWith("capabilities.generated#")) return generatedAnchors.has(norm.slice("capabilities.generated#".length));
  const bare = norm.replace(/^tools\//, "");
  return ciExecTools.has(bare) || ciExecTools.has(`${bare}-test.mjs`) || ciExecTools.has(`${bare}.mjs`);
};
// ④ 用:能落到真文件的「路径:行号」引用才判红(符号串里的 `deliver:x:0` 这类键形制不参与,避免假红)
const repoFiles = [...walk(join(root, "packages")), ...walk(join(root, "plugins")), ...walk(join(root, "tools"))];
const failures = [];
const fail = (where, text, detail) => failures.push(`${where}: ${detail} — ${text}`);

/** `docs/{,en/}upgrade.md` → docs/upgrade.md + docs/en/upgrade.md;`*` 通配形返回空(散文，不作依据)。 */
function expandBrace(spec) {
  if (spec.includes("*")) return [];
  const m = spec.match(/^(.*?)\{([^}]*)\}(.*)$/);
  if (!m) return [spec];
  return m[2].split(",").filter((p) => p !== "" && !p.includes("*")).map((part) => `${m[1]}${part}${m[3]}`);
}

const stripLineRef = (spec) => (spec.includes(":") ? spec.slice(0, spec.lastIndexOf(":")).replace(/:+$/, "") : spec);

for (const doc of docs) {
  const docPath = join(root, doc);
  if (!existsSync(docPath)) {
    fail(doc, "整份文档", "列在扫描面里但磁盘上没有(扫描面自身失真=假绿，改脚本或补文件)");
    continue;
  }
  const lines = readFileSync(docPath, "utf8").split(/\r?\n/);
  let inCapSectionA = false;
  let prevRowHadAnchor = false;
  const isCapDoc = doc === "docs/capabilities.md" || doc === "docs/en/capabilities.md";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const where = `${doc}:${i + 1}`;
    if (isCapDoc) {
      if (/^##\s+A\./.test(line)) {
        inCapSectionA = true;
        prevRowHadAnchor = false;
      } else if (/^##\s+/.test(line)) {
        inCapSectionA = false;
        prevRowHadAnchor = false;
      } else if (!line.startsWith("|")) {
        prevRowHadAnchor = false;
      } else if (inCapSectionA) {
        // ⑥ capabilities.md §A 的每一条已实现能力必须指向 CI 测试台架或生成物锚点(不受 DECLARATION 提前跳过影响)
        const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
        const isHeaderOrSep = cells.length < 3 || /^[-:\s]+$/.test(cells[0]) || /^(能力|Capability)$/i.test(cells[0]);
        if (!isHeaderOrSep) {
          const evidence = cells[cells.length - 1];
          const hasTestRef =
            /[A-Za-z0-9_.-]+-test\.mjs/.test(evidence) ||
            (ciExecTools.has("l3-replay.mjs") && /\bl3-replay\.mjs\b/.test(evidence)) ||
            /`(?:test|spec):[A-Za-z0-9_./#-]+`/.test(evidence) ||
            /capabilities\.generated(?:\.md)?#[A-Za-z0-9_-]+/.test(evidence);
          const inheritsPrev = prevRowHadAnchor && /^(?:同上|same\b)/i.test(evidence);
          if (!hasTestRef && !inheritsPrev) {
            fail(where, cells[0], "能力矩阵 §A 条目缺少可执行规格锚点(须指向 CI 登记的 *-test.mjs / l3-replay.mjs / `spec:` 或 `capabilities.generated.md#<id>`)");
            prevRowHadAnchor = false;
          } else {
            prevRowHadAnchor = true;
          }
        }
      }
    }
    if (DECLARATION.test(line)) continue;

    // ① 测试链名引用
    for (const m of line.matchAll(/(?:^|[^A-Za-z0-9_./-])((?:[A-Za-z0-9_.-]+\/)?([A-Za-z0-9_.-]+)-test\.mjs)/g)) {
      const bare = m[2] + "-test.mjs";
      if (!toolsFiles.includes(bare)) fail(where, m[1], "文档引用的测试链名在 tools/ 里不存在(0 命中 = 假引用)");
      else if (!ci.includes(`tools/${bare}`)) fail(where, m[1], "该链已不在 CI 清单(清单真源 = ci.yml)");
    }

    // ② 逗号清单形(docs/{,en/}x、tools/{a,b}.mjs)
    for (const m of line.matchAll(/`([A-Za-z0-9_.-]+)\/\{([A-Za-z0-9_.*/,-]*)\}`/g)) {
      const dir = m[1];
      if (dir !== "docs" && dir !== "tools") continue; // dist/ 等构建产物不参与
      for (const one of expandBrace(`${dir}/{${m[2]}}`)) {
        const rel = stripLineRef(one);
        if (!existsSync(join(root, rel))) fail(where, one, `清单里的 ${rel} 在 ${dir}/ 下不存在(0 命中 = 假引用)`);
      }
    }

    // ③ 单个 docs/ tools/ 落点引用(含行号尾缀)
    for (const m of line.matchAll(/(?:^|[\s(（`])(docs|tools)\/([A-Za-z0-9_.-]+\.(?:md|mjs))(?=[\s:：，。;；)）`]|$)/g)) {
      const rel = `${m[1]}/${m[2]}`;
      if (!existsSync(join(root, rel))) fail(where, rel, `引用 ${rel} = 0 命中(主仓无此落点)`);
    }

    // ④ 带行号的文件引用 = 必腐形态,直接判红(改法:删行号,写「路径 + 符号名」)
    for (const m of line.matchAll(/`([A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z]{1,5}):([0-9]+(?:[-/][0-9]+)*)`/g)) {
      const path = m[1];
      const hits = repoFiles.filter((f) => f === join(root, path) || f.endsWith(`/${path}`));
      if (hits.length) fail(where, m[0], "写死了行号(行号随代码漂移 ⇒ 只写「文件路径 + 符号名」;要指位置就写 `x.ts` 的 `符号名`)");
    }

    // ⑤ 计数漂移
    for (const m of line.matchAll(/(\d+) files scanned/g)) {
      const got = coreSrc ? walk(coreSrc).length : 0;
      if (Number(m[1]) !== got) fail(where, m[0], `抄写的扫描数与当下不符(真值 = ${got}:改文案或删数，别钉死)`);
    }
    for (const m of line.matchAll(/(\d+) files?(?:,|\s*,)\s*\1 exit/g)) {
      const got = testFiles.length;
      if (Number(m[1]) !== got) fail(where, m[0], `抄写的链数与当下不符(真值 = ${got})`);
    }
    for (const m of line.matchAll(/`(?:test|spec):([A-Za-z0-9_./#-]+)`/g)) {
      const anchor = m[1];
      if (!isExecSpecAnchor(anchor)) {
        fail(where, m[0], "0 命中可执行规格锚点:必须命中 CI 登记的 tools/*.mjs 测试或 docs/capabilities.generated.md 节锚点");
      }
    }
    for (const m of line.matchAll(/capabilities\.generated(?:\.md)?#([A-Za-z0-9_-]+)/g)) {
      if (!generatedAnchors.has(m[1])) {
        fail(where, m[0], `生成物锚点 #${m[1]} 在 docs/capabilities.generated.md 中不存在(真值 = ${[...generatedAnchors].join(",")})`);
      }
    }
  }
}

if (failures.length) {
  for (const f of failures) console.log(f);
  console.error(`docs-anchor-test: ${failures.length} 处漂移(0 命中引用 / 行号引用 / 计数漂移)`);
  process.exit(1);
}
console.log(`docs-anchor-test: clean(${docs.length} 份文档;真值:core/src ${coreFiles.length} 文件、tools 测试链 ${testFiles.length} 条)`);
