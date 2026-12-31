// issue#77 验收:身份分权(admin=全量,chat=仅本人,foreign 审计包 403)+ 票面轮换(发新→作废旧,旧票即刻拒
// =fail-closed)+ 动作入 domain_events 可审计。凭据即身份(token→principal 映射),不建账号体系。
// issue#261 追加:一人多 key 的管理面 —— list --user 按人聚合(恒脱敏)/ 单把吊销 / 单把轮换 / last_used_ts + created_by。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { principalOf } from "../packages/core/src/index.ts";
import { openEngine } from "../packages/core/src/local.ts";
import { makeAuthGate } from "../packages/modelgw/src/auth.ts";
import { createPrincipalTouch, issueToken, maskToken, readPrincipals, revokeToken, rotateToken } from "../packages/cli/src/tokens.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

const T = mkdtempSync(join(tmpdir(), "cospi-token-test-"));
const CLI = join(import.meta.dirname, "..", "packages", "cli", "src", "main.ts");
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
/** 走一次真鉴权:gate 放行 ⇒ true(带 last_used_ts 回写口的 gate 也走这条,用来验节流)。 */
const probe = async (gate, tok) => {
  const req = new Request("http://gw.local/panel/state", { headers: { authorization: `Bearer ${tok}` } });
  return (await gate.check(req, new URL(req.url))) === null;
};
/** 离线跑一条 cospi CLI(工作目录 = 给定 state 根)。 */
const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });

// ---------- ① 发票 + 域事件入账 ----------
const admin = issueToken(T, { user: "boss", scope: "admin" });
const chat = issueToken(T, { user: "u1", scope: "chat", hard_cny: 10 });
const foreign = issueToken(T, { user: "u2", scope: "chat" });
const [adminToken] = admin.tokens;
const [chatToken] = chat.tokens;
const [foreignToken] = foreign.tokens;
ok(adminToken.startsWith("tk_") && adminToken !== chatToken, "票面高熵唯一(tk_ 前缀)");
ok(maskToken(adminToken) !== adminToken && maskToken(adminToken).endsWith(adminToken.slice(-4)), "票面脱敏(展示不落全票)");
{
  const table = readPrincipals(T);
  ok(table[adminToken]?.scope === "admin" && table[chatToken]?.user === "u1" && table[chatToken]?.hard_cny === 10, "principals.json 登记(token→身份,带预算)");
}

// ---------- ② 身份分权:同闸按 scope 出权限 + foreign 审计包 403 ----------
{
  const engine = openEngine(T);
  engine.emit(admin.event, `user:${admin.user}`, { scope: admin.scope, by: "cli" });
  engine.emit(chat.event, `user:${chat.user}`, { scope: chat.scope, by: "cli" });
  const rows = engine.db.$client.prepare("SELECT * FROM domain_events WHERE type LIKE 'token.%'").all();
  ok(rows.length === 2 && rows.some((r) => r.type === "token.issued"), `发行/轮换动作入 domain_events 可审计(${rows.length} 行)`);

  const gate = makeAuthGate(() => [], () => readPrincipals(T));
  const aReq = new Request("http://gw.local/panel/state", { headers: { authorization: `Bearer ${adminToken}` } });
  ok((await gate.check(aReq, new URL(aReq.url))) === null && principalOf(aReq)?.scope === "admin", "admin 票放行并挂 admin scope(全量读+审批面)");
  const cReq = new Request("http://gw.local/panel/state", { headers: { authorization: `Bearer ${chatToken}` } });
  ok((await gate.check(cReq, new URL(cReq.url))) === null && principalOf(cReq)?.scope === "chat", "chat 票放行并挂降权 scope(仅本人)");
  const fReq = new Request("http://gw.local/panel/state", { headers: { authorization: "Bearer tk_deadbeef00000000" } });
  ok((await gate.check(fReq, new URL(fReq.url)))?.status === 401, "无票即拒(fail-closed,凭据即身份)");

  // foreign 审计包 403(双层不可见的 API 层;UI 层=按 principal 不渲染)——真实 u1 票,三视角导出
  const { ticketId } = engine.submit({ text: "audit-fixture", trigger: "@local/cli/u1", consumer: "u1" });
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
  const own = await auditFor(chatToken);
  const foreign403 = await auditFor(foreignToken);
  const asAdmin = await auditFor(adminToken);
  ok(own.code === 200 && asAdmin.code === 200 && foreign403.code === 403, `审计包 foreign=403(本人=${own.code} foreign=${foreign403.code} admin=${asAdmin.code})`);
  ok(own.body.includes('"kind":"ticket"'), "审计包=一票全记录(jsonl 一行一记录,可 jq/grep 复核)");
  engine.db.$client.close();
}

// ---------- ③ 轮换(按人口径):发新→作废旧(旧票即刻拒),动作入账 ----------
{
  const rot = rotateToken(T, "u1", { match: "user", by: "cli" });
  ok(!!rot && rot.event === "token.rotated" && rot.revoked[0] === chatToken, "轮换 --user:该人命中票全作废");
  ok(rot.tokens[0] !== chatToken && readPrincipals(T)[rot.tokens[0]]?.created_by === "cli", "轮换的新票记签发者(created_by)");
  const gate = makeAuthGate(() => [], () => readPrincipals(T));
  ok(await probe(gate, chatToken) === false, "旧票即刻拒(轮换天然 fail-closed)");
  ok(await probe(gate, rot.tokens[0]) === true, "新票即刻通(时点切换零停机)");
  const engine = openEngine(T);
  engine.emit(rot.event, `user:${rot.user}`, { scope: rot.scope, revoked: rot.revoked.map(maskToken), by: "cli" });
  ok(engine.db.$client.prepare("SELECT * FROM domain_events WHERE type='token.rotated'").all().length === 1, "轮换动作入 domain_events(含作废旧票)");
  engine.db.$client.close();
}

// ---------- ④ 作废(按把口径)+ 无匹配 fail-closed ----------
{
  const rv = revokeToken(T, rotateToken(T, "u2", { match: "user" }).tokens[0], { match: "key" });
  ok(!!rv && rv.event === "token.revoked" && rv.remaining === 0, "作废=删除登记并留痕(该人已无票可登)");
  ok(revokeToken(T, "nobody", { match: "user" }) === null && rotateToken(T, "nobody", { match: "key" }) === null, "无匹配凭据=拒绝动作(不静默造票)");
}

// ---------- ⑤ 一人多 key(#261):按人列表 / 单把轮换 / 单把吊销 / last_used_ts + created_by ----------
{
  const M = mkdtempSync(join(tmpdir(), "cospi-token-multi-"));
  writeFileSync(join(M, "cospi.json"), JSON.stringify({ version: 1 }));
  for (const scope of ["chat", "chat"]) cli(M, "token", "issue", "--user", "alice", "--scope", scope);
  const issued = cli(M, "token", "issue", "--user", "alice", "--scope", "admin");
  const alice = Object.entries(readPrincipals(M)).filter(([, d]) => d.user === "alice");
  const keys = alice.map(([t]) => t);
  ok(issued.status === 0 && keys.length === 3, `一人 3 把 key 并存(离线 issue 三次 ⇒ ${keys.length} 把)`);

  // 验收 1:list --user 列出该人全部 3 把,且恒脱敏(输出面里不许出现完整票面串)
  const listed = cli(M, "token", "list", "--user", "alice");
  ok(
    listed.status === 0 && keys.every((t) => listed.stdout.includes(maskToken(t))) && !keys.some((t) => listed.stdout.includes(t)),
    `list --user 列出该人 3 把且恒脱敏(${listed.stdout.trim().split("\n")[0]})`,
  );
  const nobody = cli(M, "token", "list", "--user", "nobody");
  ok(nobody.status === 0 && nobody.stdout.includes("名下无票"), "list --user 只给该人(不是全量列表的别名)");

  // 验收 3:单把轮换 —— 只打死被轮换那一把,其余 2 把必须仍可用(旧口径把 3 把一起打死)
  const rotated = cli(M, "token", "rotate", "--key", keys[0]);
  const gate = makeAuthGate(() => [], () => readPrincipals(M));
  const alive = [];
  for (const t of keys) if (await probe(gate, t)) alive.push(t);
  const replacement = Object.keys(readPrincipals(M)).filter((t) => !keys.includes(t));
  ok(
    rotated.status === 0 && alive.length === 2 && !alive.includes(keys[0]) && replacement.length === 1,
    `单把轮换后其余 2 把仍可用(放行 ${alive.length}/3 探针,新发 ${replacement.length} 把)`,
  );

  // 验收 2:revoke --key 只掉那一把,且明确说出还剩几把(= 不再静默漏吊)
  const one = cli(M, "token", "revoke", "--key", keys[1]);
  const afterOne = readPrincipals(M);
  ok(one.status === 0 && !(keys[1] in afterOne) && Object.keys(afterOne).length === 2, `revoke --key 只作废那一把(剩 ${Object.keys(afterOne).length} 把)`);
  ok(one.stdout.includes("还剩 2 把"), `按把作废后回显「还剩几把」(${one.stdout.trim().slice(0, 54)})`);

  // 验收 4:last_used_ts 在鉴权命中后推进(节流窗内不再写盘);created_by 答得出谁签发的
  const touched = makeAuthGate(() => [], () => readPrincipals(M), undefined, createPrincipalTouch(M));
  const used = keys[2];
  const before = readPrincipals(M)[used].last_used_ts;
  ok((await probe(touched, used)) === true, "带节流回写口的闸照常放行(热路径不因回写而变慢/变拒)");
  const advanced = readPrincipals(M)[used].last_used_ts;
  await probe(touched, used);
  const throttled = readPrincipals(M)[used].last_used_ts;
  ok(before === undefined && !!advanced, `last_used_ts 鉴权后推进(未用过 → ${advanced})`);
  ok(throttled === advanced, "节流窗内第二次命中不再写盘(每票每 60 秒至多 1 次)");
  ok(Object.values(readPrincipals(M)).every((d) => d.created_by === "local"), `created_by 答得出谁签发的(${readPrincipals(M)[used].created_by})`);

  // 按人吊销 = 全吊(不留活口);位置参数已废 ⇒ 口径不给就拒做
  const byUser = cli(M, "token", "revoke", "--user", "alice");
  ok(byUser.status === 0 && Object.keys(readPrincipals(M)).length === 0, "revoke --user 该人全吊(不留静默漏掉的那把)");
  const vague = cli(M, "token", "revoke", "alice");
  ok(vague.status === 1 && vague.stdout.includes("必须显式给定位口径"), "位置参数已废:口径不给就拒做,不猜");
  rmSync(M, { recursive: true, force: true });
}

rmSync(T, { recursive: true, force: true });
if (fails) {
  console.error(`token-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("token-test: 全链路 ✓(身份分权/foreign 403/轮换 fail-closed/域事件入账/离线 CLI/一人多 key 管理面)");
