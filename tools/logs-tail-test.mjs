// daemon 日志只读 tail(/v1/admin/logs/tail)验收:
//   ① 返回形状与契约一致 {path:"daemon.log",lines,totalLines,nextOffset,eof,windowed};
//   ② 响应行出口脱敏生效(明文密钥与其派生形式不出进程);
//   ③ limit/offset 游标与 totalLines/eof 正确(tailText 同形,行旧→新);
//   ④ 日志文件缺失 → 200 空窗(不 500)。
// 启动方式参考 tools/auth-test.mjs(createGwServer + admin 面 + 真 HTTP)。自含、确定性,CI 常跑。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const SECRET = "sk-TESTSECRET1234567890abcdef";
const LINES = [
  "boot: daemon up",
  `probe hit key ${SECRET} in request`,
  "job done",
  "tick 4",
  "tick 5",
];

const stateDir = mkdtempSync(join(tmpdir(), "cospi-logs-tail-test-"));
const engine = new Engine(stateDir);
const server = createGwServer({
  config: { aliases: {} },
  reload: () => ({ aliases: {} }),
  recordLedger: () => {},
  auth: makeAuthGate(undefined, () => ({
    "admin-tok": { user: "root", scope: "admin" },
    "chat-tok": { user: "alice", scope: "chat" },
  })),
  admin: (req, res, url) => adminRouter(engine, undefined, req, res, url),
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (query = "", token = "admin-tok") => {
  const r = await fetch(`${base}/v1/admin/logs/tail${query}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json() };
};

writeFileSync(join(stateDir, "daemon.log"), LINES.join("\n") + "\n");

// ---- ① 形状与契约一致 ----
{
  const { status, body } = await get();
  ok(status === 200, `①GET /v1/admin/logs/tail = 200(got ${status})`);
  const keys = Object.keys(body).sort();
  ok(
    JSON.stringify(keys) === JSON.stringify(["eof", "lines", "nextOffset", "path", "totalLines", "windowed"]),
    `①响应字段恰为契约六件套(got ${keys.join(",")})`,
  );
  ok(body.path === "daemon.log", "①path 恒为 daemon.log");
  ok(Array.isArray(body.lines) && body.lines.every((l) => typeof l === "string"), "①lines 为字符串数组");
  ok(typeof body.totalLines === "number" && typeof body.nextOffset === "number", "①totalLines/nextOffset 为数字");
  ok(typeof body.eof === "boolean" && typeof body.windowed === "boolean", "①eof/windowed 为布尔");
  ok(body.totalLines === LINES.length && body.windowed === false, "①totalLines=行数、小文件 windowed=false");
}

// ---- ② 出口脱敏:明文密钥与派生形式不出进程 ----
{
  const { body } = await get("?limit=500");
  const raw = JSON.stringify(body);
  ok(!raw.includes(SECRET), "②响应不含明文密钥");
  ok(!raw.includes(Buffer.from(SECRET).toString("base64")), "②响应不含密钥 base64 派生形式");
  ok(body.lines.some((l) => l.includes("[REDACTED")), "②命中的密钥被替换为 [REDACTED:*]");
  ok(body.lines.length === LINES.length, "②脱敏只改写不删行(行数不变)");
}

// ---- ③ limit/offset 游标(tailText 同形:offset=从尾部跳过的行数,行旧→新) ----
{
  const p1 = await get("?limit=2&offset=0");
  ok(JSON.stringify(p1.body.lines) === JSON.stringify(["tick 4", "tick 5"]), `③offset=0 回最后两行(got ${JSON.stringify(p1.body.lines)})`);
  ok(p1.body.totalLines === 5 && p1.body.nextOffset === 2 && p1.body.eof === false, "③offset=0:totalLines=5、nextOffset=2、eof=false");

  const p2 = await get("?limit=2&offset=2");
  ok(p2.body.lines.length === 2 && p2.body.lines[1] === "job done" && p2.body.lines[0].includes("[REDACTED"), "③offset=2 回上一窗(脱敏行仍在原位)");
  ok(p2.body.nextOffset === 4 && p2.body.eof === false, "③offset=2:nextOffset=4、eof=false");

  const p3 = await get("?limit=2&offset=4");
  ok(JSON.stringify(p3.body.lines) === JSON.stringify(["boot: daemon up"]), `③offset=4 回首行(got ${JSON.stringify(p3.body.lines)})`);
  ok(p3.body.nextOffset === 5 && p3.body.eof === true, "③offset=4:nextOffset=5、eof=true(到头部)");
}

// ---- ④ 文件缺失 = 200 空窗 ----
{
  rmSync(join(stateDir, "daemon.log"), { force: true });
  const { status, body } = await get();
  ok(status === 200, `④日志缺失 200 空窗,不 500(got ${status})`);
  ok(body.path === "daemon.log" && Array.isArray(body.lines) && body.lines.length === 0, "④空窗 lines=[]");
  ok(body.totalLines === 0 && body.eof === true && body.windowed === false, "④totalLines=0、eof=true、windowed=false");
}

server.close();
engine.db.$client.close();
rmSync(stateDir, { recursive: true, force: true });
if (failures) {
  console.error(`logs-tail-test: ${failures} 处失败`);
  process.exit(1);
}
console.log("logs-tail-test: 全部通过");
