// issue#58 可自动化联调切片(可选集成测试,不阻塞默认 CI):
//  ① 假 OIDC issuer:本地 RSA 密钥签发 id_token(RS256)→ verifyJwt 资源服务器路径(通/篡改/错 iss/过期/未知 alg);
//  ② GitHub webhook HMAC:X-Hub-Signature-256 签名过 github-sync 真路由(有效 200 / 篡改 401 / 未配 secret 跳过);
//  ③ OTLP 出库:本地接收端收 traces/metrics/logs 三流,带鉴权头与 identity/purpose 属性(lane 随 trace 面)。
// 真实外部服务(真 IdP / 真 GitHub / 真 collector 容器)联调记录见 docs/integration-log.md。
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Engine, OtlpExporter, SecretVault, openDb } from "../packages/core/src/index.ts";
import { verifyJwt } from "../packages/modelgw/src/oauth.ts";
import { PluginHost, PluginHttpRegistry } from "../packages/plugin/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const root = mkdtempSync(join(tmpdir(), "cospi-ext-int-"));
const repo = resolve(import.meta.dirname, "..");
const b64u = (buf) => Buffer.from(buf).toString("base64url");

// ---- ① 假 OIDC issuer(RS256) ----
{
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pub = publicKey.export({ type: "spki", format: "pem" }).toString();
  const sign = (claims) => {
    const h = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const p = b64u(JSON.stringify(claims));
    const data = `${h}.${p}`;
    const sig = createSign("RSA-SHA256").update(data).sign(privateKey);
    return `${data}.${b64u(sig)}`;
  };
  const cfg = { issuer: "https://idp.test/", audience: "cospi", public_key_pem: pub };
  const claims = { iss: "https://idp.test/", aud: "cospi", sub: "alice", exp: Math.floor(Date.now() / 1000) + 300 };
  const idToken = sign(claims);
  // 与生产同形:auth.ts 先剥 "Bearer " 前缀再交 verifyJwt。
  ok(verifyJwt(idToken, cfg)?.sub === "alice", "假 IdP 签发 id_token(RS256)过 verifyJwt(sub 映射)");
  const tampered = idToken.slice(0, -4) + (idToken.endsWith("AAAA") ? "BBBB" : "AAAA");
  ok(verifyJwt(tampered, cfg) === null, "签名被篡改 → null(验签 fail-closed)");
  ok(verifyJwt(sign({ ...claims, iss: "https://evil.test/" }), cfg) === null, "iss 不符 → null");
  ok(verifyJwt(sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 3600 }), cfg) === null, "exp 过期 → null");
  ok(verifyJwt(`${b64u(JSON.stringify({ alg: "none" }))}.${b64u(JSON.stringify(claims))}.x`, cfg) === null, "alg=none → null");
  const hs = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  ok(verifyJwt(`${hs}.${b64u(JSON.stringify(claims))}.x`, cfg) === null, "HS256 走 RS256 配置(无 secret)→ null");
}

// ---- ② GitHub webhook HMAC(过 github-sync 真路由) ----
{
  const s2 = join(root, "s2");
  const p2 = join(root, "p2");
  mkdirSync(s2, { recursive: true });
  mkdirSync(p2, { recursive: true });
  writeFileSync(join(s2, "plugins.json"), JSON.stringify([
    { module: join(p2, "github-sync.ts"), name: "github-sync", enabled: true, permissions: ["http"], config: { webhook_secret: "s3cr3t" } },
    { module: join(p2, "github-sync-open.ts"), name: "github-sync-open", enabled: true, permissions: ["http"], config: {} },
  ]));
  // 只测验签面:同一桩插件,两个条目(webhook_secret 有/无)——github-sync 已迁 marketplace(#63),主仓走 tools/ 专用桩。
  const gsrc = readFileSync(join(repo, "tools", "fixtures", "webhook-hmac-stub.ts"), "utf8");
  writeFileSync(join(p2, "github-sync.ts"), gsrc);
  writeFileSync(join(p2, "github-sync-open.ts"), gsrc);
  const httpReg = new PluginHttpRegistry();
  // 真 Engine:github-sync setup 会挂 onEvent/every/submit(桩 engine 缺 API 直接 load failed)。
  const engine = new Engine(s2);
  const host = PluginHost.fromConfig({ stateDir: s2, engine, http: httpReg, node: { id: "int", role: "primary" } });
  await host.start();
  // 路由 handler 抛错也要给 500 收口——否则请求悬挂,测试死等(真实 daemon 的路由面同此约定)。
  const srv = createServer((req, res) => void httpReg.handle(req, res, new URL(req.url ?? "/", "http://127.0.0.1")).catch(() => res.writeHead(500).end()));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (path, body, sig) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(sig ? { "x-hub-signature-256": sig } : {}) },
      body,
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
  const payload = JSON.stringify({ action: "opened", issue: null });
  const hmac = (secret, body) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const good = await post("/v1/plugin/github-sync/webhook", payload, hmac("s3cr3t", payload));
  ok(!!good && good.status === 200, `HMAC 有效签名 → 200(${good?.status})`);
  const bad = await post("/v1/plugin/github-sync/webhook", payload, hmac("wrong-secret", payload));
  ok(!!bad && bad.status === 401, `HMAC 错误签名 → 401 fail-closed(${bad?.status})`);
  const none = await post("/v1/plugin/github-sync/webhook", payload);
  ok(!!none && none.status === 401, "未带签名 → 401");
  const open = await post("/v1/plugin/github-sync-open/webhook", payload);
  ok(!!open && open.status === 200, "未配 webhook_secret → 跳过验签(仅测试/内网姿势)");
  srv.close();
  await host.stop();
}

// ---- ③ OTLP 出库:本地接收端三流 + 鉴权头 + 属性 ----
{
  const state = join(root, "s3");
  mkdirSync(state, { recursive: true });
  const got = [];
  const sink = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      got.push({ path: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  const engine = new Engine(state);
  const r = engine.submit({ text: "otlp 联调票", trigger: "@local/cli/alice" });
  const { assignment, usageLedger } = await import("../packages/core/src/schema.ts");
  const aid = engine.db.select().from(assignment).all()[0].id;
  engine.finishAssignment(aid, true, { result: "done", cost: 0.01 });
  // 台账行是 metrics 的聚合面(identity/consumer/purpose 属性就在这;lane 随 trace 面);不记账=metrics 空。
  engine.recordLedger({ gw_request_id: "gw-int", ts: new Date().toISOString(), trigger: "@local/cli/alice", identity: "alice", consumer: null, purpose: "worker", ticket: r.ticketId, assignment: aid, provider: "p", model_id: "m", model_class: "l", tokens_in: 1, tokens_out: 2, transport: "gateway", status: "ok", latency_ms: 5, http_status: 200, cost: 0.01 });
  void usageLedger;
  const exporter = new OtlpExporter(engine, state, {
    endpoint: `http://127.0.0.1:${sink.address().port}`,
    headers: { authorization: "Bearer otlp-token" },
    service_name: "cospi-int",
    traces: true,
    metrics: true,
    logs: true,
  });
  const res = await exporter.flush();
  sink.close();
  ok(/^sent /.test(res.traces) && /^sent /.test(res.metrics) && /^sent /.test(res.logs), `三流 flush(${JSON.stringify(res)})`);
  const paths = got.map((g) => g.path);
  ok(paths.includes("/v1/traces") && paths.includes("/v1/metrics") && paths.includes("/v1/logs"), `到达接收端(${paths.join(",")})`);
  ok(got.every((g) => g.auth === "Bearer otlp-token"), "鉴权头原样带上");
  const trace = got.find((g) => g.path === "/v1/traces");
  const metrics = got.find((g) => g.path === "/v1/metrics");
  ok(!!trace && /ticket|tkt_/.test(trace.body) && /cospi\.lane/.test(trace.body) && /cli/.test(trace.body), "trace 面含工单 span + lane 属性(cospi.lane=cli)");
  ok(!!metrics && /alice/.test(metrics.body) && /purpose/.test(metrics.body) && /worker/.test(metrics.body), "metrics 数据点属性含 identity/purpose(alice/worker)");
  void r;
}

rmSync(root, { recursive: true, force: true });
if (fails) {
  console.error(`external-integration-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("external-integration-test: 假 OIDC/HMAC webhook/OTLP 三切片 ✓(真实外部服务见 docs/integration-log.md)");
