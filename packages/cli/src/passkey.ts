// issue#161:本地 passkey(WebAuthn)登录——只支持 http://localhost:<port>(RP ID=localhost;Chrome 下 127.0.0.1 不能用于 WebAuthn)。
// 端点:POST /v1/auth/passkey/register/options|verify(admin/legacy 门:匿名不能注册、非 admin 不能替他人注册)
//       POST /v1/auth/passkey/login/options|verify(匿名豁免:成功即发与 /v1/auth/* 同形票 + HttpOnly cookie)
//       GET/DELETE /v1/admin/passkeys(admin:凭据清单/吊销)
// 纪律:challenge 一次性 + 短 TTL(注册 5min / 登录 2min)+ 绑定 origin;Origin 头校验拒非 localhost;重放/伪 origin/counter 回退 → 401。
// 凭据只存公钥(@simplewebauthn/server 14.2.1 pin,绝不存私钥)。
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { principalOf, type Engine } from "@cospi/core";
import { issueToken } from "./tokens.ts";

export const PASSKEY_RP_ID = "localhost";
export const passkeyOrigin = (port: number): string => `http://localhost:${port}`;

type RegResp = Parameters<typeof verifyRegistrationResponse>[0]["response"];
type AuthResp = Parameters<typeof verifyAuthenticationResponse>[0]["response"];
type CredForVerify = Parameters<typeof verifyAuthenticationResponse>[0]["credential"];

export interface PasskeyDeps {
  engine: Engine;
  port: number;
  /** 测试缝:缺省用真 @simplewebauthn/server 的校验函数。 */
  verifyRegistration?: typeof verifyRegistrationResponse;
  verifyAuthentication?: typeof verifyAuthenticationResponse;
}

interface CredRow {
  credential_id: string;
  person: string;
  public_key: string;
  counter: number;
  transports: string;
  created_ts: string;
  last_used_ts: string | null;
  revoked_ts: string | null;
}
interface Pending {
  kind: "register" | "login";
  challenge: string;
  person?: string;
  origin: string;
  exp: number;
}

const pending = new Map<string, Pending>();
const REG_TTL_MS = 5 * 60_000;
const LOGIN_TTL_MS = 2 * 60_000;

interface SqlClient {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[]; run(...args: unknown[]): { changes?: number } };
}

function sqlOf(engine: Engine): SqlClient {
  // drizzle 的 node:sqlite 驱动对象在公开类型里只露 Db 的查询面;底层 $client 是同一连接(execute/exec 兼用)。
  const db = engine.db as unknown as { $client: SqlClient };
  return db.$client;
}

function ensureTable(db: SqlClient): void {
  db.exec(`CREATE TABLE IF NOT EXISTS passkey_credential(
    credential_id TEXT PRIMARY KEY,
    person        TEXT NOT NULL,
    public_key    TEXT NOT NULL,
    counter       INTEGER NOT NULL DEFAULT 0,
    transports    TEXT NOT NULL DEFAULT '[]',
    created_ts    TEXT NOT NULL,
    last_used_ts  TEXT,
    revoked_ts    TEXT
  )`);
}

function rowsOf(db: SqlClient, sql: string, ...args: unknown[]): CredRow[] {
  return db.prepare(sql).all(...args) as CredRow[];
}

function parseTransports(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const b64url = (buf: Uint8Array): string => Buffer.from(buf).toString("base64url");

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extra });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > 64_000) return null;
    chunks.push(b);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function sweep(now: number): void {
  for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
}

function clientDataJsonOf(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || !("response" in response)) return undefined;
  const inner = response.response;
  if (!inner || typeof inner !== "object" || !("clientDataJSON" in inner)) return undefined;
  return typeof inner.clientDataJSON === "string" ? inner.clientDataJSON : undefined;
}

/** 从 clientDataJSON 取 challenge(一次性消费:无论后续验证成败都不复用);校验 kind/origin/TTL。 */
function takeChallenge(response: unknown, kind: Pending["kind"], origin: string): Pending | null {
  const cdj = clientDataJsonOf(response);
  if (cdj === undefined || cdj === "") return null;
  let challenge = "";
  let cdOrigin = "";
  try {
    const obj: unknown = JSON.parse(Buffer.from(cdj, "base64url").toString("utf8"));
    if (!obj || typeof obj !== "object" || !("challenge" in obj)) return null;
    if (typeof obj.challenge !== "string" || obj.challenge === "") return null;
    challenge = obj.challenge;
    if ("origin" in obj && typeof obj.origin === "string") cdOrigin = obj.origin;
  } catch {
    return null;
  }
  if (cdOrigin !== "" && cdOrigin !== origin) return null;
  const hit = pending.get(challenge);
  if (!hit || hit.kind !== kind || hit.exp < Date.now() || hit.origin !== origin) return null;
  pending.delete(challenge);
  return hit;
}

/** 面板/端点的 Origin 头校验:缺头放行(非浏览器),有头必须是本机 localhost origin。 */
function originAllowed(req: IncomingMessage, expected: string): boolean {
  const o = req.headers.origin;
  return o === undefined || o === expected;
}

function isAdmin(req: IncomingMessage): boolean {
  const p = principalOf(req);
  return p !== undefined && (p.scope === "admin" || p.legacy === true);
}

/** 入口:命中 passkey 端点返回 true(已接管),否则 false。 */
export async function handlePasskey(req: IncomingMessage, res: ServerResponse, url: URL, deps: PasskeyDeps): Promise<boolean> {
  const p = url.pathname;
  const isReg = p === "/v1/auth/passkey/register/options" || p === "/v1/auth/passkey/register/verify";
  const isLogin = p === "/v1/auth/passkey/login/options" || p === "/v1/auth/passkey/login/verify";
  const isAdminList = p === "/v1/admin/passkeys";
  if (!isReg && !isLogin && !isAdminList) return false;
  const expectedOrigin = passkeyOrigin(deps.port);
  const db = sqlOf(deps.engine);
  ensureTable(db);
  if (!originAllowed(req, expectedOrigin)) {
    json(res, 403, { error: `origin 拒:passkey 只支持 ${expectedOrigin}(127.0.0.1/IP 不可用)` });
    return true;
  }
  sweep(Date.now());

  if (isAdminList) {
    if (!isAdmin(req)) {
      json(res, 403, { error: "admin required" });
      return true;
    }
    if (req.method === "GET") {
      const rows = rowsOf(db, "SELECT credential_id, person, public_key, counter, transports, created_ts, last_used_ts, revoked_ts FROM passkey_credential ORDER BY created_ts").map((r) => ({
        credential_id: r.credential_id,
        person: r.person,
        counter: r.counter,
        transports: parseTransports(r.transports),
        created_ts: r.created_ts,
        last_used_ts: r.last_used_ts,
        revoked_ts: r.revoked_ts,
      }));
      json(res, 200, { passkeys: rows });
      return true;
    }
    if (req.method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (!id) {
        json(res, 400, { error: "id required" });
        return true;
      }
      const r = db.prepare("UPDATE passkey_credential SET revoked_ts=? WHERE credential_id=? AND revoked_ts IS NULL").run(new Date().toISOString(), id);
      if (Number(r?.changes ?? 0) === 0) {
        json(res, 404, { error: "no such active passkey" });
        return true;
      }
      json(res, 200, { ok: true });
      return true;
    }
    json(res, 405, { error: "method not allowed" }, { allow: "GET, DELETE" });
    return true;
  }

  // 注册面只给 admin/legacy:匿名不能注册,非 admin 不能替他人注册。
  if (isReg && !isAdmin(req)) {
    json(res, 403, { error: "admin required(passkey 注册仅 admin)" });
    return true;
  }
  if (req.method !== "POST") {
    json(res, 405, { error: "POST required" });
    return true;
  }
  const body = await readJsonBody(req);
  if (!body) {
    json(res, 400, { error: "invalid JSON body" });
    return true;
  }

  try {
    if (p === "/v1/auth/passkey/register/options") {
      const person = typeof body.person === "string" ? body.person.trim() : "";
      if (!person) {
        json(res, 400, { error: "person required" });
        return true;
      }
      const existing = rowsOf(db, "SELECT credential_id, person, public_key, counter, transports, created_ts, last_used_ts, revoked_ts FROM passkey_credential WHERE person=? AND revoked_ts IS NULL", person);
      const options = await generateRegistrationOptions({
        rpName: "cospi",
        rpID: PASSKEY_RP_ID,
        userName: person,
        userID: new Uint8Array(createHash("sha256").update(person).digest()),
        attestationType: "none",
        excludeCredentials: existing.map((r) => ({ id: r.credential_id, transports: parseTransports(r.transports) })),
      });
      pending.set(options.challenge, { kind: "register", challenge: options.challenge, person, origin: expectedOrigin, exp: Date.now() + REG_TTL_MS });
      json(res, 200, options);
      return true;
    }
    if (p === "/v1/auth/passkey/register/verify") {
      const response = body.response as RegResp | undefined;
      const ch = takeChallenge(response, "register", expectedOrigin);
      if (!ch || ch.person === undefined) {
        json(res, 401, { error: "invalid, expired or replayed challenge" });
        return true;
      }
      const verify = deps.verifyRegistration ?? verifyRegistrationResponse;
      const result = await verify({
        response: response as RegResp,
        expectedChallenge: ch.challenge,
        expectedOrigin: ch.origin,
        expectedRPID: PASSKEY_RP_ID,
        requireUserVerification: false,
      });
      if (!result.verified) {
        json(res, 401, { error: "registration verification failed" });
        return true;
      }
      const cred = result.registrationInfo.credential;
      db.prepare(
        `INSERT INTO passkey_credential(credential_id,person,public_key,counter,transports,created_ts,last_used_ts,revoked_ts)
         VALUES(?,?,?,?,?,?,NULL,NULL)
         ON CONFLICT(credential_id) DO UPDATE SET person=excluded.person, public_key=excluded.public_key, counter=excluded.counter, transports=excluded.transports, revoked_ts=NULL`,
      ).run(cred.id, ch.person, b64url(cred.publicKey), cred.counter ?? 0, JSON.stringify(cred.transports ?? []), new Date().toISOString());
      deps.engine.emit("passkey.registered", `person:${ch.person}`, { credentialId: cred.id.slice(0, 8) });
      json(res, 200, { ok: true, person: ch.person, credentialId: cred.id });
      return true;
    }
    if (p === "/v1/auth/passkey/login/options") {
      const person = typeof body.person === "string" ? body.person.trim() : "";
      const creds = person === ""
        ? rowsOf(db, "SELECT credential_id, person, public_key, counter, transports, created_ts, last_used_ts, revoked_ts FROM passkey_credential WHERE revoked_ts IS NULL")
        : rowsOf(db, "SELECT credential_id, person, public_key, counter, transports, created_ts, last_used_ts, revoked_ts FROM passkey_credential WHERE person=? AND revoked_ts IS NULL", person);
      if (person !== "" && creds.length === 0) {
        json(res, 401, { error: "no passkey registered for this person" });
        return true;
      }
      const options = await generateAuthenticationOptions({
        rpID: PASSKEY_RP_ID,
        allowCredentials: creds.map((r) => ({ id: r.credential_id, transports: parseTransports(r.transports) })),
        userVerification: "preferred",
      });
      pending.set(options.challenge, { kind: "login", challenge: options.challenge, origin: expectedOrigin, exp: Date.now() + LOGIN_TTL_MS });
      json(res, 200, options);
      return true;
    }
    // /v1/auth/passkey/login/verify
    const response = body.response as (AuthResp & { id?: string }) | undefined;
    const ch = takeChallenge(response, "login", expectedOrigin);
    if (!ch) {
      json(res, 401, { error: "invalid, expired or replayed challenge" });
      return true;
    }
    const credId = typeof response?.id === "string" ? response.id : "";
    const row = rowsOf(db, "SELECT credential_id, person, public_key, counter, transports, created_ts, last_used_ts, revoked_ts FROM passkey_credential WHERE credential_id=?", credId)[0];
    if (!row || row.revoked_ts) {
      json(res, 401, { error: "unknown or revoked passkey" });
      return true;
    }
    const verify = deps.verifyAuthentication ?? verifyAuthenticationResponse;
    const result = await verify({
      response: response as AuthResp,
      expectedChallenge: ch.challenge,
      expectedOrigin: ch.origin,
      expectedRPID: PASSKEY_RP_ID,
      credential: { id: row.credential_id, publicKey: new Uint8Array(Buffer.from(row.public_key, "base64url")), counter: row.counter, transports: parseTransports(row.transports) } as CredForVerify,
      requireUserVerification: false,
    });
    const info = result?.authenticationInfo;
    if (!result?.verified || !info) {
      json(res, 401, { error: "authentication verification failed" });
      return true;
    }
    // counter 回退/重放:已有非零计数且新计数不大于已存 → 401(克隆/重放迹象)。
    if (row.counter > 0 && info.newCounter <= row.counter) {
      json(res, 401, { error: "counter rollback detected" });
      return true;
    }
    db.prepare("UPDATE passkey_credential SET counter=?, last_used_ts=? WHERE credential_id=?").run(info.newCounter, new Date().toISOString(), credId);
    const tk = issueToken(deps.engine.stateDir, { user: row.person, scope: "chat", label: "passkey 登录" });
    deps.engine.emit(tk.event, `user:${tk.user}`, { scope: tk.scope, by: "passkey" });
    deps.engine.emit("passkey.login", `person:${row.person}`, { credentialId: credId.slice(0, 8) });
    res.setHeader("set-cookie", `cospi_token=${encodeURIComponent(tk.token)}; Path=/; HttpOnly; SameSite=Strict`);
    json(res, 200, { ok: true, user: row.person, scope: "chat" });
    return true;
  } catch (e) {
    json(res, 401, { error: `passkey verification failed: ${String((e as Error)?.message ?? e).slice(0, 120)}` });
    return true;
  }
}
