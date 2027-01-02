// tools/onboard-test.mjs — 渠道内置引导响应测试。
import assert from "node:assert/strict";
import { isGreeting, onboardText, fallbackText } from "../packages/router/src/onboard.ts";

let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  pass++;
  console.log(`  ✓ ${msg}`);
}

console.log("=== isGreeting ===");
ok(!isGreeting("你好"), "你好 → not greeting (日常问候走模型)");
ok(!isGreeting("hi"), "hi → not greeting (日常问候走模型)");
ok(!isGreeting("hello"), "hello → not greeting (日常问候走模型)");
ok(isGreeting("help"), "help → greeting");
ok(isGreeting("帮助"), "帮助 → greeting");
ok(isGreeting("？"), "？ → greeting");
ok(isGreeting("?" ), "? → greeting");
ok(isGreeting("你能做什么"), "你能做什么 → greeting");
ok(isGreeting("who are you"), "who are you → greeting");
ok(!isGreeting("帮我写一个函数"), "帮我写一个函数 → not greeting");
ok(!isGreeting("今天天气怎么样"), "今天天气 → not greeting");
ok(!isGreeting(""), "空串 → not greeting");

console.log("=== onboardText ===");
const text = onboardText({ userName: "testuser" });
ok(text.includes("testuser"), "包含用户名");
ok(text.includes("数字员工底座"), "包含定位");
ok(text.includes("任务管理"), "包含功能列表");
ok(text.includes("用量审计"), "包含审计");
ok(text.includes("员工管理"), "包含员工");
ok(text.includes("怎么用"), "包含使用指南");

console.log("=== fallbackText ===");
const fb = fallbackText("model unavailable");
ok(fb.includes("模型暂时不可用"), "包含错误提示");
ok(fb.includes("model unavailable"), "包含原始错误");
ok(fb.includes("数字员工底座"), "包含引导内容");

const fb2 = fallbackText();
ok(fb2.includes("模型暂时不可用"), "无参数也包含提示");
ok(!fb2.includes("undefined"), "无 undefined");

console.log(`\n${pass} passed`);