// issue#186 引用形态(ref)统一面验收。口径:
//   引用面 = 只管「引用是什么形态、怎么解析、怎么脱敏」;「谁能用」= grants.ts 的 ResourceResolver(授权闸)。
//   反例族(#158 根因): 同一个串被身份与路由双用 ⇒ 改 transport 写法会静默改资源 id 与 grants 键。
//   单表单源: 注入扫面 / 执行期反查 / 权限键派生 三处共用 refParts 一个判据(下面 ①②③ 都从这里取)。
import { ResolverRegistry, defaultResolvers, isResolverRef, resolverRefPath, resolverDecls, resolverKeysFromConfig, danglingResolverDecls, pluginResolvers } from "../packages/core/src/resolver.ts";
import { resolveSecrets, hasInlineSecrets } from "../packages/core/src/secrets.ts";

let fails = 0;
const ok = (cond, label) => {
  if (!cond) {
    fails++;
    console.log(`x ${label}`);
  } else console.log(`v ${label}`);
};

const H40 = "a".repeat(40);
const H64 = "b".repeat(64);
const EMPTY = new ResolverRegistry(); // 空表 = 只有内置标记,不含任何真实端点(§13:文档/表里不许写死端点)

// ① 引用形制都认得(注入扫面与执行期反查同源 => 一侧改形状另一侧不会漏)。
{
  const cfg = {
    url: "https://gists.example.com/v1",
    headers: { Authorization: "TOKEN@198.51.100.7:8443/mcp", "X-Plain": "plain-extra", "X-Extra": "Bearer token-2" },
    token: "env:RESOLVER_TEST_MISSING",
    vault: "cospienv://RESOLVER_TEST_MISSING",
    digest: `sha256:${H64}`,
    bare: H64,
    ambiguous: H40,
    listed: `mcp:${H40}`,
    withPort: "TOKEN@198.51.100.7:8443",
    noPort: "TOKEN@198.51.100.7",
    providerPath: "TOKEN@webdav:8081/notes",
  };
  const decls = resolverDecls(cfg);
  for (const one of ["TOKEN@198.51.100.7:8443/mcp", "env:RESOLVER_TEST_MISSING", `sha256:${H64}`, H64, H40, "TOKEN@198.51.100.7:8443", "TOKEN@webdav:8081/notes"]) {
    ok(decls.includes(one), `扫面抓到引用形态:${one}`);
  }
  for (const miss of ["https://gists.example.com/v1", "plain-extra", "Bearer token-2", `mcp:${H40}`, "TOKEN@198.51.100.7", "RESOLVER_TEST_MISSING"]) {
    ok(!decls.includes(miss), `普通 transport / 资源 id / 裸密钥名不入引用表:${miss}`);
  }
  // ② 同一引用在配置面/执行面/权限面 = 同一个 key(三处同源)。
  const d = defaultResolvers();
  const keys = resolverKeysFromConfig({ x: "TOKEN@198.51.100.7:8443/mcp", y: "TOKEN@198.51.100.7:9999/other" });
  ok(keys.length === 1 && keys[0] === "resolver:198.51.100.7", `同一 host 带/不带端口 ⇒ 同一个 grants 键(${JSON.stringify(keys)})`);
  const keys2 = resolverKeysFromConfig({ a: `sha256:${H64}`, b: H40 });
  ok(keys2.length === 2 && keys2.includes("resolver:sha256:") && keys2.includes("resolver:gitsha1:"), `摘要双命名空间各自成键(${JSON.stringify(keys2)})`);
  const keys3 = resolverKeysFromConfig({ u: "https://gists.example.com/v1", s: "TOKEN@198.51.100.7:8443/mcp" });
  ok(keys3.length === 1, `普通 https URL 不派生 grants 键(#152 单表单源: 键不随 transport 漂)(${JSON.stringify(keys3)})`);
  // ③ 未登记 provider 的引用: 扫描面与权限面同一句法 => 引用键反查必为 false ⇒ 拒(不给静默透传留口子)。
  ok(EMPTY.resolve("TOKEN@webdav:8081/notes").ok === false, "未登记 provider ⇒ resolve 拒(空表 = 不给静默透传)");
  ok(EMPTY.resolve("TOKEN@webdav:8081/notes").reason.includes("webdav"), "拒的 reason 点名 provider(不是只说格式不对)");
  const withHost = new ResolverRegistry(pluginResolvers("webdav", ["198.51.100.7"]));
  ok(withHost.resolve("TOKEN@198.51.100.7:8443/mcp").ok === true, "登记过的 host ⇒ 带端口写法也解析(#158: 带端口 = 同 host)");
  ok(EMPTY.resolve(H40).reason.includes("gitsha1"), "裸 40 位 hex ⇒ 歧义 ⇒ 拒并点名两个命名空间");
  ok(d.resolve(`sha256:${H64}`).ok === true && d.resolve(H40).ok === false, "sha256:<64hex> 解析;裸 40 位仍拒");
  const d2 = defaultResolvers();
  ok(danglingResolverDecls({ headers: { Authorization: "TOKEN@198.51.100.7:8443/mcp" } }, d2).length === 1, "未登记声明 ⇒ 悬空点名(不注入一份没人调的东西)");
  ok(danglingResolverDecls({ url: "https://gists.example.com/v1" }, d2).length === 0 && danglingResolverDecls({ x: "plain-extra" }, d2).length === 0, "普通串/普通 URL 不误判成引用");
  // ④ 登记面 = 单表单源(同一 host 只允许一个 provider 注册位)。
  let threw = 0;
  try {
    new ResolverRegistry([{ name: "deepwiki", kind: "provider", layer: "stream" }, { name: "deepwiki", kind: "provider", layer: "stream" }]);
    threw += 1; // 同键重写 ⇒ 不该走到这里
  } catch {}
  try {
    new ResolverRegistry([{ name: "deepwiki", kind: "provider", layer: "stream" }, { name: "deepwiki://", kind: "provider", layer: "stream" }]);
    threw += 1; // 同 host 两形态 ⇒ 不该走到这里
  } catch {}
  ok(threw === 0, `同键重写 / 同 host 第二形态 ⇒ 登记拒(防第二份清单 + 防跨 provider 劫持;成功登记数 = ${threw})`);
  // ⑤ 引用形态不算明文凭据(§49 不放水: 真密钥仍点名)。
  ok(!hasInlineSecrets({ key: `sha256:${H64}` }), "内容摘要引用不算明文凭据");
  ok(!hasInlineSecrets({ Authorization: "TOKEN@198.51.100.7:8443/mcp", key: "TOKEN@198.51.100.7:8443/mcp" }), "带凭据的跨机引用按引用处理(不走明文注入面)");
  ok(hasInlineSecrets({ apiKey: "sk-live-abcdef123456" }), "硬写的真凭据照旧点名(§49 未放水)");
  ok(resolverRefPath("TOKEN@198.51.100.7:8443/mcp") === "TOKEN", "身份段 = TOKEN(端口与路径属路由段 ⇒ 不进身份)");
  ok(resolverRefPath("TOKEN@198.51.100.7") === null && resolverRefPath("https://gists.example.com/v1") === null, "普通 transport 形态 ⇒ 身份段解析不出(不算引用)");
  process.env.RESOLVER_TEST_PRESENT = "sk-live-abc123";
  ok(resolveSecrets({ key: "cospienv://RESOLVER_TEST_PRESENT" }).key === "sk-live-abc123", "cospienv:// 与 env: 同语义(内置特例入统一表)");
  let threw2 = 0;
  try {
    resolveSecrets({ key: "cospienv://RESOLVER_TEST_NOT_SET" });
  } catch (e) {
    threw2 = String(e.message).includes("RESOLVER_TEST_NOT_SET") ? 1 : 2;
  }
  ok(threw2 === 1, "变量缺失 ⇒ throw 并点名变量(fail-closed,不带着空凭据起跑)");
  let threw3 = 0;
  try {
    resolveSecrets({ key: H40 });
  } catch {
    threw3 = 1;
  }
  ok(threw3 === 1, "命名空间不明的摘要 ⇒ 拒(不原样透传给上游)");
  process.env.RESOLVER_TEST_PRESENT = "";
}

console.log(fails === 0 ? "resolver-test: all ok" : `resolver-test: ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
