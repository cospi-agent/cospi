// issue#97 分类词表单一真源 = @cospi/core 的 categories.ts(词表/兜底/分组只从这一份来,面板绝不自立第二份)。
// UI 打包走不了 @cospi/core 入口(入口带 node:sqlite 等 node 依赖,浏览器构建进不来),直取同一份词表源文件;
// 服务端聚合面(webview/src/state.ts)经 @cospi/core 入口 import 同一词表,categoryOf 归一后下发,三视图同词表同归类。
export { UNCATEGORIZED, groupByCategory } from "../../../core/src/categories";
