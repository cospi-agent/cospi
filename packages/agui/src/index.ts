// 草稿区唯一真源入口(issue #231 决定 1):三面向 + 测试替身都从这里重导出 ⇒ 子路径 import 与主入口拿到同一批函数。
export * from "./envelope.ts";
export * from "./mappers.ts";
export { makeDoc, makeStreamDoc, makeEnvelope, makeSessionRef, TESTKIT_WORDS, loopbackSink, makeEffectsQueue } from "./testkit.ts";
