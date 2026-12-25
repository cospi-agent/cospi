// 发布顺序单一真源(issue#70):依赖拓扑序——core 基座先行,cli 消费方永远最后。
// dry-run 预检与实发循环共用本清单,禁止各写一份;release-pipeline-test 把关顺序不变量。
export const PUBLISH_ORDER = ["core", "repofs", "plugin", "kernel", "modelgw", "channel", "agui", "router", "webview", "magpie-plugin", "cli"];
