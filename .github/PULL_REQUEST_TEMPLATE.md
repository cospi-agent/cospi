<!-- 变更动机 + 改动 + 验证（验证=真实跑过的命令与结果） -->

## 关联 issue

（如 `#54`）

## 变更

-

## 验证

- [ ] `npx tsc --noEmit`
- [ ] 相关 `tools/*-test.mjs` 全绿（新增测试已登记 ci.yml）
- [ ] 改了 `plugins/*.ts`：`node tools/stage-builtin.mjs && node tools/stage-builtin.mjs --check` 绿
- [ ] 无真实凭据 / 用户目录绝对路径 / 调试残留
