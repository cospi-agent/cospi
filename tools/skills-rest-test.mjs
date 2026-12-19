// issue#148 A 路验收:跨实例 skill 只读取数面(窄门 REST:GET /v1/skills + GET /v1/skills/<id>/<path>)。
//   ① scope 档位闸 且 grants 闸(skill:<id> read,ResourceResolver):不可见不列出;revoke 即收紧;
//   ② 清单带 dirHash 式整包 sha256(接收端本地重算比对)+ files 清单;正文回文件 sha256 + 内容;
//   ③ 404 同形:不可见 / 不存在 / 文件缺失 / 路径穿越 / 符号链接 一律同一 404 体(no such skill (for this principal));
//   ④ 身份:具名票=票面 person;legacy 共享票只吃 `*` 行(默认 deny 下不可见);匿名 401(闸)。
// 自含、确定性,CI 常跑。
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Grants } from "../packages/core/src/index.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";
import { adminRouter } from "../packages/cli/src/routes.ts";
import { dirHash } from "../packages/cli/src/skillstore.ts";

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}`);
  }
};

const stateDir = mkdtempSync(join(tmpdir(), "cospi-skills-rest-"));
const engine = new Engine(stateDir);

// ---- 夹具:目录形 skill(demo/SKILL.md + refs/notes.md + 符号链接逃逸面)、单文件形(other.md)、admin 档 skill(secret) ----
mkdirSync(join(stateDir, "skills", "demo", "refs"), { recursive: true });
mkdirSync(join(stateDir, "skills", "secret"), { recursive: true });
const demoMd = "---\nname: demo\ndescription: 演示技能\ncategory: coding\n---\n# Demo\nDEMO-BODY\n";
const notesMd = "# notes\n参考笔记 NOTES-BODY\n";
writeFileSync(join(stateDir, "skills", "demo", "SKILL.md"), demoMd);
writeFileSync(join(stateDir, "skills", "demo", "refs", "notes.md"), notesMd);
try {
  symlinkSync("/etc/hosts", join(stateDir, "skills", "demo", "refs", "escape.md"));
} catch {
  /* 无符号链接权限的环境:逃逸面断言仍覆盖穿越路径 */
}
writeFileSync(join(stateDir, "skills", "other.md"), "---\nname: other\ndescription: 单文件技能\ncategory: coding\n---\n# Other\nOTHER-BODY\n");
writeFileSync(join(stateDir, "skills", "secret", "SKILL.md"), "---\nname: secret\ndescription: 管理档技能\ncategory: coding\nscope: admin\n---\n# Secret\nSECRET-BODY\n");

const gx = new Grants(engine.db);
gx.grant("person:alice", "skill:demo/SKILL", "read");
// scope 档位闸反向:即便给了 chat 票 secret 的 read grant,admin 档技能仍不可见
gx.grant("person:alice", "skill:secret/SKILL", "read");
gx.grant("person:root", "skill:demo/SKILL", "use");
gx.grant("person:root", "skill:other", "use");
gx.grant("person:root", "skill:secret/SKILL", "use");

const srv = createGwServer({
  config: { aliases: {} },
  reload: () => ({ aliases: {} }),
  recordLedger: () => {},
  auth: makeAuthGate("legacy-tok", () => ({
    "alice-tok": { user: "alice", scope: "chat" },
    "root-tok": { user: "root", scope: "admin" },
  })),
  admin: (req, res, url) => adminRouter(engine, undefined, req, res, url),
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const get = async (path, token) => {
  const r = await fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await r.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: r.status, text, body };
};
const sha = (b) => createHash("sha256").update(b).digest("hex");

try {
  // ① 匿名 401(闸)
  {
    const r = await get("/v1/skills");
    ok(r.status === 401, `①匿名 GET /v1/skills = 401(闸,got ${r.status})`);
  }
  // ② alice(chat):只见被授权的 demo/SKILL;清单字段齐全;sha256 本地重算一致(接收端口径)
  {
    const r = await get("/v1/skills", "alice-tok");
    const skills = r.body?.skills ?? [];
    ok(r.status === 200 && skills.length === 1 && skills[0].id === "demo/SKILL" && skills[0].name === "demo", `②alice 清单只见 demo/SKILL: ${JSON.stringify(skills.map((s) => s.id))}`);
    const s = skills[0] ?? {};
    ok(s.path === "demo/SKILL.md" && JSON.stringify(s.files) === JSON.stringify(["SKILL.md", "refs/notes.md"]), `②清单带 path/files(符号链接不收): ${JSON.stringify({ path: s.path, files: s.files })}`);
    const localHash = dirHash(new Map([["SKILL.md", Buffer.from(demoMd)], ["refs/notes.md", Buffer.from(notesMd)]]));
    ok(s.sha256 === localHash, `②清单 sha256 = 接收端本地 dirHash 重算(${String(s.sha256).slice(0, 12)}…)`);
  }
  // ③ 正文口:按 id(URL 编码)或 name 取;文件 sha256 + 内容
  {
    const rr = await get("/v1/skills/demo%2FSKILL/refs/notes.md", "alice-tok");
    ok(rr.status === 200 && rr.body?.content === notesMd && rr.body?.file === "refs/notes.md", `③按 skill id 取正文(refs/notes.md): ${rr.text.slice(0, 80)}`);
    ok(rr.body?.sha256 === sha(Buffer.from(notesMd)), "③回包文件 sha256 = 本地重算");
    const byName = await get("/v1/skills/demo/SKILL.md", "alice-tok");
    ok(byName.status === 200 && byName.body?.content === demoMd, "③按 skill name 取正文(SKILL.md)");
  }
  // ④ 404 同形:不可见(未授权)/不存在/缺失文件/穿越/符号链接 → 同一 404 体
  {
    const invisible = await get("/v1/skills/other/other.md", "alice-tok"); // 存在但未授权
    const missing = await get("/v1/skills/nope/SKILL.md", "alice-tok");
    const scopeHidden = await get("/v1/skills/secret%2FSKILL/SKILL.md", "alice-tok"); // 有 grant 但 scope:admin 档
    const missingFile = await get("/v1/skills/demo%2FSKILL/refs/none.md", "alice-tok");
    const traversal = await get("/v1/skills/demo%2FSKILL/..%2F..%2Fpackage.json", "alice-tok");
    const symlink = await get("/v1/skills/demo%2FSKILL/refs/escape.md", "alice-tok");
    const body = '{"error":"no such skill (for this principal)"}';
    ok(invisible.status === 404 && invisible.body?.error === "no such skill (for this principal)", `④未授权 skill 404 同形: ${invisible.text}`);
    ok(missing.status === 404 && missing.text === body, "④不存在 skill 与不可见同形(同体)");
    ok(scopeHidden.status === 404 && scopeHidden.text === body, "④scope 档位闸拒与不存在同形(有 grant 亦不可见)");
    ok(missingFile.status === 404 && missingFile.text === body, "④缺失文件同形 404");
    ok(traversal.status === 404 && traversal.text === body, "④路径穿越拒同形 404");
    ok(symlink.status === 404 && symlink.text === body, "④符号链接不入包同形 404");
  }
  // ⑤ admin(root):全量(scope 够 + grants);单文件形 skill 的 bundle sha256 重算一致
  {
    const r = await get("/v1/skills", "root-tok");
    const ids = (r.body?.skills ?? []).map((s) => s.id).sort();
    ok(r.status === 200 && JSON.stringify(ids) === JSON.stringify(["demo/SKILL", "other", "secret/SKILL"]), `⑤admin 清单全量: ${JSON.stringify(ids)}`);
    const other = (r.body?.skills ?? []).find((s) => s.id === "other");
    const local = dirHash(new Map([["other.md", readFileSync(join(stateDir, "skills", "other.md"))]]));
    ok(other?.path === "other.md" && other?.sha256 === local && JSON.stringify(other?.files) === JSON.stringify(["other.md"]), "⑤单文件形 skill 的 dirHash 口径一致(files=[other.md])");
  }
  // ⑥ legacy 共享票:person=null 只吃 `*` 行 → 默认 deny 下不可见(空清单 / 404 同形)
  {
    const r = await get("/v1/skills", "legacy-tok");
    ok(r.status === 200 && (r.body?.skills ?? []).length === 0, `⑥legacy 票默认 deny 不可见: ${JSON.stringify(r.body)}`);
    const d = await get("/v1/skills/demo/SKILL.md", "legacy-tok");
    ok(d.status === 404 && d.body?.error === "no such skill (for this principal)", "⑥legacy 票取正文 404 同形");
  }
  // ⑦ 撤销即收紧(下次请求即时生效,无缓存)
  {
    gx.revoke("person:alice", "skill:demo/SKILL");
    const r = await get("/v1/skills", "alice-tok");
    ok(r.status === 200 && (r.body?.skills ?? []).length === 0, `⑦revoke grant 后清单立即收紧: ${JSON.stringify(r.body?.skills)}`);
    const d = await get("/v1/skills/demo/SKILL.md", "alice-tok");
    ok(d.status === 404, `⑦revoke 后正文 404(收紧): got ${d.status}`);
  }
  console.log(`skills-rest-test: ${failures === 0 ? "all green" : failures + " failure(s)"}`);
} finally {
  srv.close();
  engine.db.$client.close();
  rmSync(stateDir, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
