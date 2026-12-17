#!/usr/bin/env node
// docs/openapi.json 生成器:从 packages/cli/src/openapi.ts(纯数据对象)序列化写入,node 直跑零依赖。
// 改 openapi.ts 后必跑本脚本并入库生成物;tools/openapi-test.mjs 比对漂移(改了 spec 不跑=红)。
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPENAPI_SPEC } from "../packages/cli/src/openapi.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "docs", "openapi.json");
writeFileSync(out, JSON.stringify(OPENAPI_SPEC, null, 2) + "\n");
console.log(`openapi-gen: 写入 docs/openapi.json(${Object.keys(OPENAPI_SPEC.paths).length} 个路径)`);
