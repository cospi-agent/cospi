// OpenAPI 契约验收:
//   ① docs/openapi.json 与 packages/cli/src/openapi.ts 序列化零漂移(漂移即红,提示跑 openapi-gen);
//   ② 结构合法(openapi 3.1、info.title/version、paths 非空、components.securitySchemes);
//   ③ 覆盖:routes.ts 全部字面 "/v1/..." 与 webview/src/index.ts 全部字面 "/panel/..." 均在 spec.paths(模板等价也算),
//      且 /panel/report、/panel/drift 预置(另一切片落地前 spec 就要有);
//   ④ 行为:普通票打 /v1/admin/logs/tail = 403(admin 门);/openapi.json 分支零鉴权回 spec。
// 启动方式参考 tools/auth-test.mjs(createGwServer + admin 面 + 真 HTTP)。自含、确定性,CI 常跑。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { OPENAPI_SPEC } from "../packages/cli/src/openapi.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const ok = (cond, name) => {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

// ---- ① 漂移:docs/openapi.json 必须与模块序列化逐字一致 ----
{
  const serialized = JSON.stringify(OPENAPI_SPEC, null, 2) + "\n";
  const onDisk = readFileSync(join(root, "docs", "openapi.json"), "utf8");
  ok(onDisk === serialized, "①docs/openapi.json 与 openapi.ts 序列化零漂移(漂移请跑 node tools/openapi-gen.mjs 并入库)");
}

// ---- ② 结构合法 ----
{
  ok(typeof OPENAPI_SPEC.openapi === "string" && OPENAPI_SPEC.openapi.startsWith("3.1"), "②openapi 以 3.1 开头");
  ok(typeof OPENAPI_SPEC.info?.title === "string" && OPENAPI_SPEC.info.title.length > 0, "②info.title 存在");
  ok(typeof OPENAPI_SPEC.info?.version === "string" && OPENAPI_SPEC.info.version.length > 0, "②info.version 存在");
  ok(Object.keys(OPENAPI_SPEC.paths ?? {}).length > 0, "②paths 非空");
  ok(!!OPENAPI_SPEC.components?.securitySchemes, "②components.securitySchemes 存在");
  ok(!!OPENAPI_SPEC.components?.securitySchemes?.bearerAuth, "②securitySchemes.bearerAuth(普通票)存在");
  ok(!!OPENAPI_SPEC.components?.securitySchemes?.adminAuth, "②securitySchemes.adminAuth(admin 票语义,#77)存在");
}

// ---- ③ 覆盖:源码字面路径必须都进 spec.paths(或模板等价物) ----
const literalPaths = (file) => {
  const src = readFileSync(file, "utf8");
  const out = new Set();
  for (const m of src.matchAll(/"(\/(?:v1|panel)[^"]*)"/g)) {
    const p = m[1];
    if (p.includes("$") || p.includes("{")) continue; // 模板串不是字面路径
    out.add(p.replace(/\/$/, "") || "/");
  }
  return out;
};
const covered = (p) => {
  const keys = Object.keys(OPENAPI_SPEC.paths);
  if (keys.includes(p)) return true;
  const segs = p.split("/");
  // 模板等价:/v1/plugin/foo/bar ↔ /v1/plugin/{name}/{path};详情/前缀面也认:/v1/tokens/requests ↔ /v1/tokens/requests/{ticket}
  return keys.some((k) => {
    const ks = k.split("/");
    if (ks.length === segs.length) return ks.every((s, i) => s === segs[i] || (s.startsWith("{") && s.endsWith("}")));
    return ks.length === segs.length + 1 && k.startsWith(p + "/") && ks.at(-1).startsWith("{") && ks.at(-1).endsWith("}");
  });
};
for (const p of literalPaths(join(root, "packages/cli/src/routes.ts"))) ok(covered(p), `③routes.ts 字面 ${p} 在 spec.paths`);
for (const p of literalPaths(join(root, "packages/webview/src/index.ts"))) ok(covered(p), `③webview 字面 ${p} 在 spec.paths`);
ok(!!OPENAPI_SPEC.paths["/panel/report"] && !!OPENAPI_SPEC.paths["/panel/drift"], "③/panel/report 与 /panel/drift 预置于 spec(另一切片未落地也要有)");
ok(!!OPENAPI_SPEC.paths["/v1/plugin/{name}/{path}"], "③/v1/plugin/<name>/<path> 以模板路径 {name}/{path} 表示");

// ---- ④ 行为:普通票 403;/openapi.json 零鉴权 ----
const serve = async (auth) => {
  const stateDir = mkdtempSync(join(tmpdir(), "cospi-openapi-test-"));
  const engine = new Engine(stateDir);
  const s = createGwServer({
    config: { aliases: {} },
    reload: () => ({ aliases: {} }),
    recordLedger: () => {},
    ...(auth ? { auth } : {}),
    admin: (req, res, url) => adminRouter(engine, undefined, req, res, url),
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { s, engine, base: `http://127.0.0.1:${s.address().port}` };
};
{
  const auth = makeAuthGate(undefined, () => ({
    "chat-tok": { user: "alice", scope: "chat" },
    "admin-tok": { user: "root", scope: "admin" },
  }));
  const { s, engine, base } = await serve(auth);
  const denied = await fetch(base + "/v1/admin/logs/tail", { headers: { authorization: "Bearer chat-tok" } });
  ok(denied.status === 403, `④普通票调 /v1/admin/logs/tail 得 403(got ${denied.status})`);
  const admin = await fetch(base + "/v1/admin/logs/tail", { headers: { authorization: "Bearer admin-tok" } });
  ok(admin.status === 200, `④admin 票同口放行(got ${admin.status})`);
  s.close();
  engine.db.$client.close();
  rmSync(engine.stateDir, { recursive: true, force: true });
}
{
  const { s, engine, base } = await serve(undefined); // 无闸:证明端点自身零鉴权
  const r = await fetch(base + "/openapi.json");
  ok(r.status === 200, `④GET /openapi.json 零鉴权 200(got ${r.status})`);
  ok((r.headers.get("content-type") ?? "").includes("application/json"), "④/openapi.json content-type: application/json");
  ok((await r.text()) === JSON.stringify(OPENAPI_SPEC), "④/openapi.json 回 JSON.stringify(OPENAPI_SPEC) 本体");
  s.close();
  engine.db.$client.close();
  rmSync(engine.stateDir, { recursive: true, force: true });
}

// ---- ⑤ 全 operation 带合法 scope 标注(#119;x-scope 缺=红)+ spec 版本策略 ----
{
  const OPS = ["get", "post", "put", "delete", "patch"];
  const bad = [];
  for (const [p, item] of Object.entries(OPENAPI_SPEC.paths)) {
    for (const m of OPS) {
      const op = item[m];
      if (!op) continue;
      const x = op["x-scope"];
      if (typeof x !== "string" || !/^(public|(admin|panel|chat|worker)(:self)?(\|(admin|panel|chat|worker)(:self)?)*|MCP:.+)$/.test(x)) {
        bad.push(`${m.toUpperCase()} ${p}: ${x ?? "(缺)"}(缺=deny 纪律,缺标注=红)`);
      }
    }
  }
  ok(bad.length === 0, `⑤每 operation 的 x-scope 存在且词表合法(${bad.length} 处问题):${bad.slice(0, 2).join(" | ") || "0 处"}`);
  ok(/^\d+\.\d+\.\d+$/.test(OPENAPI_SPEC.info?.version ?? ""), `⑤info.version=semver 独立版本(${OPENAPI_SPEC.info?.version})`);
  ok((OPENAPI_SPEC.info?.description ?? "").includes("版本策略"), "⑤spec 版本策略入 description(独立演进/先废弃后移除)");
}

// ---- ⑥ 准入矩阵 ⇄ operation 标注逐格一致(#119:矩阵=权威,文档漂移=红) ----
{
  const mismatch = [];
  for (const row of OPENAPI_SPEC["x-scope-matrix"]?.rows ?? []) {
    if (row.public || !row.cells) continue;
    for (const opRef of row.ops ?? []) {
      const [m, p] = opRef.split(" ");
      const op = OPENAPI_SPEC.paths[p]?.[m.toLowerCase()];
      if (!op) {
        mismatch.push(`矩阵行「${row.capability}」引用不存在的 operation:${opRef}`);
        continue;
      }
      const x = String(op["x-scope"] ?? "");
      for (const [tier, cell] of Object.entries(row.cells)) {
        const inX = x.split("|").some((t) => t === tier || t.startsWith(tier + ":"));
        if (cell === "deny" && inX) mismatch.push(`${opRef}:矩阵=${cell} 但标注含 ${tier}`);
        if (cell !== "deny" && !inX) mismatch.push(`${opRef}:矩阵=${cell} 但标注缺 ${tier}`);
        if (cell === "self" && inX && !x.includes(tier + ":self")) mismatch.push(`${opRef}:矩阵=仅本人 但标注缺 ${tier}:self`);
      }
    }
  }
  ok(mismatch.length === 0, `⑥x-scope-matrix 与各 operation 标注逐格一致(${mismatch.length} 处不一致):${mismatch.slice(0, 2).join(" | ") || "0 处"}`);
}

if (failures) {
  console.error(`openapi-test: ${failures} 处失败`);
  process.exit(1);
}
console.log("openapi-test: 全部通过");
