// 面 B/C 的入侧入口(AG-UI 客户端/远端适配器 → 内部):把 AG-UI 事件/信封翻回 ingest/submit 形制。
// 网络在适配器自己注入的 `fetch` 里,本包从不碰(§13 口径 2:无 fetch、无 SDK)。
export * from "./envelope.ts";
export * from "./mappers.ts";
