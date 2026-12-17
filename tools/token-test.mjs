// issue#77 验收:身份分权(admin=全量,chat=仅本人,foreign 审计包 403)+ 票面轮换(发新→作废旧,旧票即刻拒
// =fail-closed)+ 动作入 domain_events 可审计。凭据即身份(token→principal 映射),不建账号体系。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { principalOf } from "../packages/core/src/index.ts";
import { openEngine } from "../packages/core/src/local.ts";
import { makeAuthGate } from "../packages/modelgw/src/auth.ts";
import { issueToken, maskToken, readPrincipals, revokeToken, rotateToken } from "../packages/cli/src/tokens.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

const T = mkdtempSync(join(tmpdir(), "cospi-token-test-"));
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};

// ---------- ① 发票 + 域事件入账 ----------
const admin = issueToken(T, { user: "boss", scope: "admin" });
const chat = issueToken(T, { user: "u1", scope: "chat", hard_cny: 10 });
const foreign = issueToken(T, { user: "u2", scope: "chat" });
let rot = null;
ok(admin.token.startsWith("tk_") && admin.token !== chat.token, "票面高熵唯一(tk_ 前缀)");
ok(maskToken(admin.token) !== admin.token && maskToken(admin.token).endsWith(admin.token.slice(-4)), "票面脱敏(展示不落全票)");
{
  const table = readPrincipals(T);
  ok(table[admin.token]?.scope === "admin" && table[chat.token]?.user === "u1" && table[chat.token]?.hard_cny === 10, "principals.json 登记(token→身份,带预算)");
}

// ---------- ② 身份分权:同闸按 scope 出权限 + foreign 审计包 403 ----------
{
  const engine = openEngine(T);
  engine.emit(admin.event, `user:${admin.user}`, { scope: admin.scope, by: "cli" });
  engine.emit(chat.event, `user:${chat.user}`, { scope: chat.scope, by: "cli" });
  const rows = engine.db.$client.prepare("SELECT * FROM domain_events WHERE type LIKE 'token.%'").all();
  ok(rows.length === 2 && rows.some((r) => r.type === "token.issued"), `发行/轮换动作入 domain_events 可审计(${rows.length} 行)`);

  const gate = makeAuthGate(undefined, () => readPrincipals(T), undefined);
  const mk = (tok) => new Request("http://gw.local/panel/state", { headers: { authorization: `Bearer ${tok}` } });
  const aReq = mk(admin.token);
  ok((await gate.check(aReq, new URL(aReq.url))) === null && principalOf(aReq)?.scope === "admin", "admin 票放行并挂 admin scope(全量读+审批面)");
  const cReq = mk(chat.token);
  ok((await gate.check(cReq, new URL(cReq.url))) === null && principalOf(cReq)?.scope === "chat", "chat 票放行并挂降权 scope(仅本人)");
  const fReq = new Request("http://gw.local/panel/state", { headers: { authorization: "Bearer tk_deadbeef00000000" } });
  ok((await gate.check(fReq, new URL(fReq.url)))?.status === 401, "无票即拒(fail-closed,凭据即身份)");

  // foreign 审计包 403(双层不可见的 API 层;UI 层=按 principal 不渲染)——真实 u1 票,三视角导出
  const { ticketId } = engine.submit({ text: "audit-fixture", user: "u1" });
  const panel = mountPanel(engine, { approvals: () => ({ pending: [], stuck: [] }) });
  const auditFor = async (tok) => {
    const req = new Request(`http://gw.local/panel/audit?ticket=${ticketId}&format=jsonl`, { headers: { authorization: `Bearer ${tok}` } });
    const denied = await gate.check(req, new URL(req.url));
    if (denied) return { code: denied.status, body: "" };
    const out = { code: 0, body: "" };
    const res = { writeHead: (c) => (out.code = c), end: (b) => (out.body = String(b ?? "")) };
    panel(req, res, new URL(req.url));
    return out;
  };
  const own = await auditFor(chat.token);
  const foreign403 = await auditFor(foreign.token);
  const asAdmin = await auditFor(admin.token);
  ok(own.code === 200 && asAdmin.code === 200 && foreign403.code === 403, `审计包 foreign=403(本人=${own.code} foreign=${foreign403.code} admin=${asAdmin.code})`);
  ok(own.body.includes('"kind":"ticket"'), "审计包=一票全记录(jsonl 一行一记录,可 jq/grep 复核)");
  engine.db.$client.close();
}

// ---------- ③ 轮换:发新→作废旧(旧票即刻拒),动作入账 ----------
{
  rot = rotateToken(T, "u1");
  ok(!!rot && rot.event === "token.rotated" && rot.revoked === chat.token, "轮换=发新→作废旧(命中旧票全作废)");
  const gate = makeAuthGate(undefined, () => readPrincipals(T), undefined);
  const old = new Request("http://gw.local/panel/state", { headers: { authorization: `Bearer ${chat.token}` } });
  ok((await gate.check(old, new URL(old.url)))?.status === 401, "旧票即刻拒(轮换天然 fail-closed)");
  const fresh = new Request("http://gw.local/panel/state", { headers: { authorization: `Bearer ${rot.token}` } });
  ok((await gate.check(fresh, new URL(fresh.url))) === null, "新票即刻通(时点切换零停机)");
  const engine = openEngine(T);
  engine.emit(rot.event, `user:${rot.user}`, { scope: rot.scope, revoked: rot.revoked, by: "cli" });
  ok(engine.db.$client.prepare("SELECT * FROM domain_events WHERE type='token.rotated'").all().length === 1, "轮换动作入 domain_events(含作废旧票)");
  engine.db.$client.close();
}

// ---------- ④ 作废 + 无匹配 fail-closed ----------
{
  const rv = revokeToken(T, rot.token);
  ok(!!rv && rv.event === "token.revoked", "作废=删除登记并留痕");
  ok(revokeToken(T, "nobody") === null && rotateToken(T, "nobody") === null, "无匹配凭据=拒绝动作(不静默造票)");
}

// ---------- ⑤ CLI 离线路径(cospi token issue/rotate):写 principals.json + 域事件 ----------
{
  writeFileSync(join(T, "cospi.json"), JSON.stringify({ version: 1 }));
  const cli = join(import.meta.dirname, "..", "packages", "cli", "src", "main.ts");
  const r = spawnSync(process.execPath, [cli, "token", "issue", "--user", "u3", "--scope", "admin"], { cwd: T, encoding: "utf8" });
  const table = readPrincipals(T);
  const mine = Object.entries(table).find(([, d]) => d.user === "u3");
  ok(r.status === 0 && !!mine && mine[1].scope === "admin", `cospi token issue 离线直写(${r.stdout.trim().slice(0, 28)})`);
  const r2 = spawnSync(process.execPath, [cli, "token", "rotate", "u3"], { cwd: T, encoding: "utf8" });
  const after = readPrincipals(T);
  ok(r2.status === 0 && Object.values(after).filter((d) => d.user === "u3").length === 1 && !after[mine[0]], "cospi token rotate 离线=发新作废旧");
  const engine = openEngine(T);
  ok(engine.db.$client.prepare("SELECT * FROM domain_events WHERE type LIKE 'token.%'").all().length >= 4, "CLI 动作同样入 domain_events(离线锁直写 + engine.emit)");
  engine.db.$client.close();
}

rmSync(T, { recursive: true, force: true });
if (fails) {
  console.error(`token-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("token-test: 全链路 ✓(身份分权/foreign 403/轮换 fail-closed/域事件入账/离线 CLI)");
