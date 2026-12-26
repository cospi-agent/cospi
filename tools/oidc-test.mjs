#!/usr/bin/env node
// OIDC 浏览器登录与用户管理端到端测试(零外网依赖,基于真实 openid-client v6 + 本地假 OIDC IdP):
//   ① 未配 OIDC 时 status=false / login=404;POST 调 GET 端点=405
//   ② 配置 oauth.json(issuer + client_id)后 status=true
//   ③ GET /v1/auth/oidc/login → 302 跳转假 IdP(含 state + nonce + PKCE S256)并下发 cospi_oidc_tx 防 CSRF
//   ④ 完整回调校验(PKCE/nonce/JWKS RS256)→ 按域账号 preferred_username 建 person + 绑 oauth:sub + 种 cookie
//   ⑤ 持签发 cookie 调 /v1/auth/check 返回 { ok: true, user: "alice.dev" }
//   ⑥ Login CSRF 防线(缺 cospi_oidc_tx cookie 回调 → 400)与 state 防重放(二用 → 400)
//   ⑦ 篡改签名 id_token → 401;错 nonce → 401
//   ⑧ 撞名防护:另一 sub 使用相同 preferred_username=alice.dev 不得接管原 alice.dev,隔离到独立 oid-* person
//   ⑨ 角色升降权:set_role=admin 后新登录拿 admin 票;降回 user 时旧 admin cookie 立即失效(401)
//   ⑩ 已吊销身份 fail-closed:revoke oauth:sub 后再登录 → 403,绝不自动复活
import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../packages/core/src/local.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { handleOidc } from "../packages/cli/src/oidc.ts";
import { readPrincipals } from "../packages/cli/src/tokens.ts";

const home = mkdtempSync(join(tmpdir(), "cospi-oidc-"));
const engine = openEngine(home);
const localSecret = "test-local-secret-oidc";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
const authCodes = new Map();
let nextSub = "uid-10086";
let nextUsername = "alice.dev";
let faultMode = null; // null | "tamper" | "bad-nonce"

function signJwt(payload, tamper = false) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const data = `${header}.${body}`;
  let sig = createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url");
  if (tamper) sig = sig.slice(0, -4) + "AAAA";
  return `${data}.${sig}`;
}

let idpUrl = "";
const idp = createServer(async (req, res) => {
  const u = new URL(req.url, idpUrl);
  if (u.pathname === "/.well-known/openid-configuration") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      issuer: idpUrl,
      authorization_endpoint: `${idpUrl}/authorize`,
      token_endpoint: `${idpUrl}/token`,
      jwks_uri: `${idpUrl}/jwks`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
      code_challenge_methods_supported: ["S256"],
    }));
    return;
  }
  if (u.pathname === "/jwks") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [jwk] }));
    return;
  }
  if (u.pathname === "/authorize") {
    const code = `code_${Math.random().toString(36).slice(2, 10)}`;
    authCodes.set(code, {
      challenge: u.searchParams.get("code_challenge"),
      nonce: u.searchParams.get("nonce"),
      redirectUri: u.searchParams.get("redirect_uri"),
      clientId: u.searchParams.get("client_id"),
    });
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("state", u.searchParams.get("state") ?? "");
    res.writeHead(302, { location: back.toString() });
    res.end();
    return;
  }
  if (u.pathname === "/token" && req.method === "POST") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const saved = authCodes.get(params.get("code"));
    if (!saved) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }
    authCodes.delete(params.get("code"));
    const verifier = params.get("code_verifier") ?? "";
    const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
    if (expectedChallenge !== saved.challenge) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant", error_description: "pkce_mismatch" }));
      return;
    }
    const nowS = Math.floor(Date.now() / 1000);
    const mode = faultMode;
    faultMode = null;
    const idToken = signJwt({
      iss: idpUrl,
      aud: saved.clientId,
      sub: nextSub,
      nonce: mode === "bad-nonce" ? "wrong-nonce" : saved.nonce,
      preferred_username: nextUsername,
      name: `User ${nextUsername}`,
      iat: nowS,
      exp: nowS + 300,
    }, mode === "tamper");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ access_token: "at_mock", id_token: idToken, token_type: "Bearer", expires_in: 300 }));
    return;
  }
  res.writeHead(404).end();
});

await new Promise((r) => idp.listen(0, "127.0.0.1", r));
idpUrl = `http://127.0.0.1:${idp.address().port}`;

let currentOauth = undefined;
const gw = createGwServer({
  config: { port: 0, host: "127.0.0.1", default_alias: "worker", aliases: {} },
  reload: () => ({ port: 0, host: "127.0.0.1", default_alias: "worker", aliases: {} }),
  recordLedger: () => {},
  auth: makeAuthGate(undefined, () => readPrincipals(home), {
    config: () => currentOauth,
    identityOf: (sub, auto) => engine.oauthPerson(sub, auto),
  }, localSecret),
  admin: async (req, res, url) =>
    (await handleOidc(req, res, url, { engine, oauth: () => currentOauth })) ||
    adminRouter(engine, null, req, res, url),
});
await new Promise((r) => gw.listen(0, "127.0.0.1", r));
const gwUrl = `http://127.0.0.1:${gw.address().port}`;

function findCookie(res, prefix) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  const hit = list.find((c) => c.startsWith(prefix));
  return hit ? hit.split(";")[0] : "";
}

async function runOidcLoginFlow({ dropTxCookie = false } = {}) {
  const loginRes = await fetch(`${gwUrl}/v1/auth/oidc/login`, { redirect: "manual" });
  assert.equal(loginRes.status, 302);
  const txCookie = findCookie(loginRes, "cospi_oidc_tx=");
  assert.ok(txCookie.startsWith("cospi_oidc_tx="), "login 应下发 cospi_oidc_tx 防 CSRF cookie");
  const idpRes = await fetch(loginRes.headers.get("location"), { redirect: "manual" });
  assert.equal(idpRes.status, 302);
  const cbLoc = idpRes.headers.get("location");
  const cbRes = await fetch(cbLoc, {
    redirect: "manual",
    headers: dropTxCookie ? {} : { cookie: txCookie },
  });
  return { loginRes, txCookie, cbLoc, cbRes };
}

try {
  // ① 未配置 OIDC + POST 方法拒 405
  const st0 = await fetch(`${gwUrl}/v1/auth/oidc/status`).then((r) => r.json());
  assert.equal(st0.enabled, false);
  const login0 = await fetch(`${gwUrl}/v1/auth/oidc/login`, { redirect: "manual" });
  assert.equal(login0.status, 404);
  const postRes = await fetch(`${gwUrl}/v1/auth/oidc/status`, {
    method: "POST",
    headers: { authorization: `Bearer ${localSecret}` },
  });
  assert.equal(postRes.status, 405);

  // ② 启用 OIDC 配置
  currentOauth = {
    issuer: idpUrl,
    client_id: "cospi-demo-client",
    client_secret: "demo-secret",
    display_name: "测试企业 IAM",
  };
  const st1 = await fetch(`${gwUrl}/v1/auth/oidc/status`).then((r) => r.json());
  assert.equal(st1.enabled, true);
  assert.equal(st1.display_name, "测试企业 IAM");

  // ③④⑤ 完整 OIDC 登录流 + cookie 鉴权
  const { txCookie, cbLoc, cbRes } = await runOidcLoginFlow();
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("location"), "/panel");
  const cookieHeader = findCookie(cbRes, "cospi_token=");
  assert.match(cookieHeader, /^cospi_token=tk_[0-9a-f]+$/);

  const checkRes = await fetch(`${gwUrl}/v1/auth/check`, { headers: { cookie: cookieHeader } }).then((r) => r.json());
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.user, "alice.dev");

  // ⑥a Login CSRF 防线:缺事务 cookie 回调 → 400
  const csrfRes = await runOidcLoginFlow({ dropTxCookie: true });
  assert.equal(csrfRes.cbRes.status, 400);

  // ⑥b 重放同一 state 回调 → 400
  const replayRes = await fetch(cbLoc, { redirect: "manual", headers: { cookie: txCookie } });
  assert.equal(replayRes.status, 400);

  // ⑦ 篡改签名 / 错 nonce → 401
  faultMode = "tamper";
  assert.equal((await runOidcLoginFlow()).cbRes.status, 401);
  faultMode = "bad-nonce";
  assert.equal((await runOidcLoginFlow()).cbRes.status, 401);

  // ⑧ 撞名防护:另一 sub 声称同域账号 alice.dev 不得接管原 alice.dev
  nextSub = "uid-impostor-999";
  nextUsername = "alice.dev";
  const collFlow = await runOidcLoginFlow();
  assert.equal(collFlow.cbRes.status, 302);
  const collCookie = findCookie(collFlow.cbRes, "cospi_token=");
  const collCheck = await fetch(`${gwUrl}/v1/auth/check`, { headers: { cookie: collCookie } }).then((r) => r.json());
  assert.equal(collCheck.ok, true);
  assert.notEqual(collCheck.user, "alice.dev", "不同 sub 撞名不得接管已有 OIDC 绑定人");
  assert.match(collCheck.user, /^oid-/);

  // ⑨ 角色升降权:升级为 admin 拿 admin 票,降回 user 后原 admin cookie 立即 401
  nextSub = "uid-10086";
  nextUsername = "alice.dev";
  const upRes = await fetch(`${gwUrl}/v1/admin/identity`, {
    method: "POST",
    headers: { authorization: `Bearer ${localSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ op: "set_role", person: "alice.dev", role: "admin" }),
  }).then((r) => r.json());
  assert.equal(upRes.ok, true);

  const adminFlow = await runOidcLoginFlow();
  assert.equal(adminFlow.cbRes.status, 302);
  const adminCookie = findCookie(adminFlow.cbRes, "cospi_token=");
  const listAsAdmin = await fetch(`${gwUrl}/v1/admin/identity`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ op: "list" }),
  });
  assert.equal(listAsAdmin.status, 200);

  const downRes = await fetch(`${gwUrl}/v1/admin/identity`, {
    method: "POST",
    headers: { authorization: `Bearer ${localSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ op: "set_role", person: "alice.dev", role: "user" }),
  }).then((r) => r.json());
  assert.equal(downRes.ok, true);
  assert.ok(downRes.revoked_admin_tokens >= 1, "降为 user 应立即吊销原 admin 票面");

  const staleAdmin = await fetch(`${gwUrl}/v1/admin/identity`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ op: "list" }),
  });
  assert.equal(staleAdmin.status, 401, "降权后旧 admin cookie 必须立刻失效");

  // ⑩ 吊销 oauth:sub 后再登 → 403(绝不自动复活)
  const revRes = await fetch(`${gwUrl}/v1/admin/identity`, {
    method: "POST",
    headers: { authorization: `Bearer ${localSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ op: "revoke", provider: "oauth", external_id: "uid-10086" }),
  }).then((r) => r.json());
  assert.equal(revRes.ok, true);

  const revLogin = await runOidcLoginFlow();
  assert.equal(revLogin.cbRes.status, 403, "已吊销 OIDC 身份必须 403 拒登");

  console.log("oidc-test: clean(12/12 场景全绿:Discovery/JWKS/PKCE/nonce/CSRF防线/state防重放/篡改401/撞名隔离/升降权即刻吊销/吊销403)");
} finally {
  gw.close();
  idp.close();
  engine.db.$client.close();
  rmSync(home, { recursive: true, force: true });
}
