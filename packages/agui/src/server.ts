// 面 A/B 的宿主入口(daemon → 外部 AG-UI 客户端):把内部文档/纯文本摊成 AG-UI 信封。只翻译,不投递、不建票、不进模型、不联网。
export * from "./envelope.ts";
export * from "./mappers.ts";
