<!-- 变更动机 + 改动 + 验证（验证=真实跑过的命令与结果） -->

## 关联 issue

（如 `#54`）

## 变更

-

## 文档影响（必填，二选一）

<!-- 改了 packages/*/src/** 时 CI 会硬拦（tools/docs-impact-gate.mjs）：
     必须同步改 docs/** 并写 docs:impact，或显式写 docs:none 并附理由。
     请保留实际适用的一行，去掉占位尖括号并填写真实内容。 -->

- `docs:impact`：<列出受影响的文档路径或 § 锚点，如 `docs/DESIGN.md §4.2`、`docs/capabilities.generated.md`>
<!-- - `docs:none`：<不改文档的理由，如「纯内部重构，公开接口/配置/能力面无变化」> -->

## 验证

- [ ] `pnpm typecheck`
- [ ] 相关 `tools/*-test.mjs` 全绿（新增测试已登记 ci.yml）
- [ ] 改了 `plugins/*.ts`：`node tools/stage-builtin.mjs && node tools/stage-builtin.mjs --check` 绿
- [ ] 改了命令/表结构/状态转移/插件能力/面板 Tab：`node tools/gen-capabilities.mjs && node tools/gen-capabilities.mjs --check` 绿
- [ ] `node tools/docs-anchor-test.mjs && node tools/spec-anchor-test.mjs` 绿
- [ ] 无真实凭据 / 用户目录绝对路径 / 调试残留
