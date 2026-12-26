#!/usr/bin/env node
// PR 文档影响门禁单测:验证 packages/*/src/** 改动未动 docs/** 且无有效 docs:none 必红,
// HTML 注释占位符与空理由不得绕过,更新 docs/** 或带理由 docs:none 放行。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { evaluateDocsImpact, parseDocsDeclarations } from "./docs-impact-gate.mjs";

const root = new URL("..", import.meta.url).pathname;
const gateBin = join(root, "tools", "docs-impact-gate.mjs");

// 1. 改了 packages/*/src/**,没改 docs/**,无声明 ⇒ 必红
{
  const r = evaluateDocsImpact({ files: ["packages/core/src/engine.ts"], body: "## 变更\n- fix" });
  assert.equal(r.ok, false);
  assert.equal(r.srcHits.length, 1);
  assert.equal(r.docHits.length, 0);
}

// 2. 模板注释里的 docs:none、未替换的尖括号占位符与反引号包裹占位符 ⇒ 不得放行
{
  const templateBody = [
    "## 文档影响（必填，二选一）",
    "<!-- - `docs:none`：模板里的注释示例 -->",
    "- `docs:none`：<请填理由>",
    "`docs:none: <请填理由>`",
  ].join("\n");
  const r = evaluateDocsImpact({ files: ["packages/cli/src/main.ts"], body: templateBody });
  assert.equal(r.ok, false);
  assert.deepEqual(parseDocsDeclarations(templateBody), { impacts: [], nones: [] });
}

// 2b. packages/webview/ui/src/** 同样受门禁覆盖(面板页签真源在 App.tsx)
{
  const r = evaluateDocsImpact({ files: ["packages/webview/ui/src/App.tsx"], body: "" });
  assert.equal(r.ok, false);
  assert.equal(r.srcHits.length, 1);
}

// 3. 改了 packages/*/src/**,没改 docs/**,声明有效 docs:none 附理由 ⇒ 放行
{
  const r = evaluateDocsImpact({
    files: ["packages/modelgw/src/oauth.ts"],
    body: "- `docs:none`：纯内部 helper 提取，配置与行为零变化",
  });
  assert.equal(r.ok, true);
  assert.equal(r.nones.length, 1);
}

// 4. 改了 packages/*/src/** 且同步改了 docs/** ⇒ 放行
{
  const r = evaluateDocsImpact({
    files: ["packages/core/src/schema.ts", "docs/capabilities.generated.md"],
    body: "- `docs:impact`：docs/capabilities.generated.md",
  });
  assert.equal(r.ok, true);
  assert.equal(r.docHits.length, 1);
  assert.equal(r.impacts.length, 1);
}

// 5. 未改 packages/*/src/**(仅 tools/ 或 docs/) ⇒ 放行
{
  const r = evaluateDocsImpact({ files: ["tools/docs-anchor-test.mjs", "AGENTS.md"], body: "" });
  assert.equal(r.ok, true);
  assert.equal(r.srcHits.length, 0);
}

// 6. CLI 入口冒烟(失败退出 1,成功退出 0)
{
  let failed = false;
  try {
    execFileSync(process.execPath, [gateBin, "--files", "packages/core/src/engine.ts", "--body", ""], { stdio: "pipe" });
  } catch (e) {
    failed = e.status === 1;
  }
  assert.equal(failed, true, "CLI 缺 docs:none 时应以退出码 1 拒绝");

  const okOut = execFileSync(
    process.execPath,
    [gateBin, "--files", "packages/core/src/engine.ts", "--body", "docs:none: 内部重构"],
    { encoding: "utf8" },
  );
  assert.match(okOut, /docs-impact-gate: ok/);
}

console.log("docs-impact-test: clean(7/7 断言全绿)");
