#!/usr/bin/env node
// PR 文档影响门禁:
// diff 命中 packages/*/src/** 但未命中 docs/** 且 PR 正文未声明有效 docs:none(附理由) ⇒ fail-closed 退出 1。
// 用法:
//   node tools/docs-impact-gate.mjs --files "a,b" --body-file /tmp/pr-body.md
//   PR_BODY=... CHANGED_FILES="a\nb" node tools/docs-impact-gate.mjs
//   PR_BODY=... node tools/docs-impact-gate.mjs --base origin/main --head HEAD
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SRC_RE = /^packages\/(?:[^/]+\/src|webview\/ui\/src)\//;
const DOCS_RE = /^docs\//;

/** 剥掉 HTML 注释(防止模板里的注释示例误判为已填写)。 */
export function stripHtmlComments(text) {
  return String(text ?? "").replace(/<!--[\s\S]*?-->/g, "");
}

/** 从 PR 正文提取 `docs:impact` / `docs:none` 的有效声明(排除空值与未替换的 `<...>` 占位符)。 */
export function parseDocsDeclarations(rawBody) {
  const cleaned = stripHtmlComments(rawBody);
  const impacts = [];
  const nones = [];
  for (const line of cleaned.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*]\s*)?`?docs:(impact|none)`?\s*[:：]\s*(.+?)\s*$/i);
    if (!m) continue;
    const kind = m[1].toLowerCase();
    const detail = m[2].trim().replace(/^`+|`+$/g, "").trim();
    if (!detail || /^<[^>]+>$/.test(detail)) continue;
    if (kind === "impact") impacts.push(detail);
    else nones.push(detail);
  }
  return { impacts, nones };
}

/** 纯函数判定:给定变更文件清单与 PR 正文,返回 { ok, reason, srcHits, docHits, impacts, nones }。 */
export function evaluateDocsImpact({ files, body }) {
  const normalized = (files ?? []).map((f) => String(f).trim()).filter(Boolean);
  const srcHits = normalized.filter((f) => SRC_RE.test(f));
  const docHits = normalized.filter((f) => DOCS_RE.test(f));
  const { impacts, nones } = parseDocsDeclarations(body ?? "");

  if (srcHits.length === 0) {
    return { ok: true, reason: "diff 未命中 packages/*/src/**,跳过文档影响拦截", srcHits, docHits, impacts, nones };
  }
  if (docHits.length > 0) {
    return {
      ok: true,
      reason: `diff 命中 packages/*/src/**(${srcHits.length}) 且已同步更新 docs/**(${docHits.length})${impacts.length ? ` · docs:impact=${impacts.join("; ")}` : ""}`,
      srcHits,
      docHits,
      impacts,
      nones,
    };
  }
  if (nones.length > 0) {
    return {
      ok: true,
      reason: `diff 命中 packages/*/src/**(${srcHits.length}),已声明 docs:none(${nones.join("; ")})`,
      srcHits,
      docHits,
      impacts,
      nones,
    };
  }
  return {
    ok: false,
    reason: `diff 命中 packages/*/src/**(${srcHits.slice(0, 5).join(", ")}${srcHits.length > 5 ? " 等" : ""}) 但未命中 docs/**,且 PR 描述缺少带理由的 docs:none 声明`,
    srcHits,
    docHits,
    impacts,
    nones,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--body" || a === "--body-file" || a === "--files" || a === "--base" || a === "--head") {
      opts[a.slice(2)] = argv[++i] ?? "";
    }
  }
  return opts;
}

function readChangedFiles(opts) {
  if (opts.files !== undefined) {
    return opts.files.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (process.env.CHANGED_FILES !== undefined) {
    return process.env.CHANGED_FILES.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  if (opts.base) {
    const head = opts.head || "HEAD";
    const out = execFileSync("git", ["diff", "--name-only", `${opts.base}...${head}`], { encoding: "utf8" });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  // 默认比较 merge commit 的第一父提交(GitHub PR checkout 形态)
  const out = execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" });
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function readBody(opts) {
  if (opts["body-file"]) return readFileSync(opts["body-file"], "utf8");
  if (opts.body !== undefined) return opts.body;
  return process.env.PR_BODY ?? "";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const opts = parseCliArgs(process.argv.slice(2));
  const files = readChangedFiles(opts);
  const body = readBody(opts);
  const res = evaluateDocsImpact({ files, body });
  if (!res.ok) {
    console.error(`docs-impact-gate: ✗ ${res.reason}`);
    console.error("  处理方式二选一:");
    console.error("    1) 同步更新 docs/**(含必要的 `node tools/gen-capabilities.mjs`),并在 PR 描述填写 `- `docs:impact`：<路径或 § 锚点>`");
    console.error("    2) 确认无文档影响时,在 PR 描述填写 `- `docs:none`：<具体理由>`");
    process.exit(1);
  }
  console.log(`docs-impact-gate: ok (${res.reason})`);
}
