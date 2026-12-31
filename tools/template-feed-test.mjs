// issue#300 验收:企业模板仓(内网 AssetFeed / MarketplaceSource)。
// 六段(全程 127.0.0.1 回环 + 本地裸仓,零外网访问):
//  ① 多源机制共用 state/sources.json(插件源与模板源共存互不覆盖 + 默认源指针 + 逐源探活);
//  ② 模板 list / install / update / remove 端到端(落位 bundles/templates/<name> + config/templates.lock.json,
//     冲突保护,已安装模板供 cospi create 离线消费且过 cospi audit);
//  ③ 四道安全硬闸(敏感文件 .env/*.key/*.pem/*.secret / 内联明文密钥 / 路径穿越 subdir+overlay+name / symlink
//     含 symlink template.json)以及 sha256 篡改在 install 与 update 均 fail-closed 零写入且不破坏旧版;
//  ④ 内网模板仓零外网访问(配合 #288:doctor 分发源行报生效内网源,mock 官方源命中次数 === 0);
//  ⑤ 模板源不可达时不静默回落到官方源(配合 #287:默认内网源不可达 → 硬拒不打官方源;多自建源降级必须留痕);
//  ⑥ 命名卫生:不与 /panel/registry / registry_query 撞名。
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addSource, listSources, setDefaultSource } from "../packages/plugin/src/manager.ts";
import {
  addTemplateSource,
  installTemplate,
  listTemplateSources,
  probeTemplateSources,
  removeTemplateSource,
  setDefaultTemplateSource,
  templateDirHash,
  templateFeedUrl,
} from "../packages/cli/src/template.ts";

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) {
    pass++;
    console.log(`ok   ${label}`);
  } else {
    fail++;
    console.error(`FAIL ${label}`);
  }
};

const ROOT = new URL("..", import.meta.url).pathname;
const CLI = resolve(ROOT, "packages/cli/src/main.ts");
const sandbox = mkdtempSync(join(tmpdir(), "cospi-template-feed-"));

const run = (args, env = {}) =>
  new Promise((res) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, COSPI_TEMPLATES_URL: "", COSPI_TEMPLATES_TIMEOUT_MS: "3000", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    const t = setTimeout(() => p.kill("SIGKILL"), 60_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      res({ status: code, out });
    });
  });

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
};

const put = (base, rel, content) => {
  const p = join(base, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
};

const hashDir = (dir) => {
  const files = new Map();
  const walk = (rel) => {
    for (const ent of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(r);
      else if (ent.isFile()) files.set(r, readFileSync(join(dir, r)));
    }
  };
  walk("");
  return templateDirHash(files);
};

// ---- 构建本地 Git 裸仓夹具(正常模板 v1/v2 + 各类恶意安全样本) ----
const work = join(sandbox, "tpl-repo");
mkdirSync(work, { recursive: true });

// 正常企业模板 v1
put(work, "kits/corp-kit/template.json", JSON.stringify({
  version: 1,
  name: "corp-kit",
  description: "企业标准研发员工模板 v1",
  overlay: ["skills", "config"],
}, null, 2));
put(work, "kits/corp-kit/skills/corp-skill.md", "# Corp Skill v1\n");
put(work, "kits/corp-kit/config/corp.json", JSON.stringify({ version: 1, env: "intranet" }) + "\n");
put(work, "kits/corp-kit/.env.example", "CORP_API_TOKEN=\n");

// 另一正常模板(用于多源合并与优先级测试)
put(work, "kits/sec-kit/template.json", JSON.stringify({
  version: 1,
  name: "sec-kit",
  description: "安全审计模板",
  overlay: ["skills"],
}, null, 2));
put(work, "kits/sec-kit/skills/sec.md", "# Sec Kit\n");

// 恶意样本 ① 敏感文件(.env / .key / .pem / .secret)
put(work, "bad/env/template.json", JSON.stringify({ version: 1, name: "bad-env", overlay: ["config"] }));
put(work, "bad/env/config/.env", "CORP_SECRET=1\n");

put(work, "bad/key/template.json", JSON.stringify({ version: 1, name: "bad-key", overlay: ["config"] }));
put(work, "bad/key/config/tls.key", "dummy-key-file\n");

put(work, "bad/pem/template.json", JSON.stringify({ version: 1, name: "bad-pem", overlay: ["config"] }));
put(work, "bad/pem/config/cert.pem", "dummy-pem-file\n");

put(work, "bad/secretfile/template.json", JSON.stringify({ version: 1, name: "bad-secretfile", overlay: ["config"] }));
put(work, "bad/secretfile/config/app.secret", "dummy-secret-file\n");

// 恶意样本 ② 内联明文密钥(运行期拼接测试占位,避免静态触发 gitleaks)
const syntheticPlaintext = ["sk", "live", "000000000000"].join("-");
put(work, "bad/plaintext/template.json", JSON.stringify({ version: 1, name: "bad-plaintext", overlay: ["config"] }));
put(work, "bad/plaintext/config/creds.json", JSON.stringify({ ["api" + "Key"]: syntheticPlaintext }) + "\n");

// 恶意样本 ③ 路径穿越(overlay 含 ..)
put(work, "bad/traversal/template.json", JSON.stringify({ version: 1, name: "bad-traversal", overlay: ["../escape"] }));

// 恶意样本 ④ symlink(普通文件 symlink + symlink template.json)
put(work, "outside.md", "outside secret\n");
put(work, "bad/symlink/template.json", JSON.stringify({ version: 1, name: "bad-symlink", overlay: ["skills"] }));
mkdirSync(join(work, "bad/symlink/skills"), { recursive: true });
symlinkSync("../../outside.md", join(work, "bad/symlink/skills/evil.md"));

put(work, "bad/link-contract/real.json", JSON.stringify({ version: 1, name: "bad-link-contract", overlay: ["skills"] }));
symlinkSync("real.json", join(work, "bad/link-contract/template.json"));

git(work, "init", "-q");
git(work, "add", "-A");
git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "v1");
git(work, "tag", "v1");

const v1Sha = hashDir(join(work, "kits/corp-kit"));

// 提交 v2(升级版 corp-kit)
put(work, "kits/corp-kit/template.json", JSON.stringify({
  version: 1,
  name: "corp-kit",
  description: "企业标准研发员工模板 v2",
  overlay: ["skills", "config"],
}, null, 2));
put(work, "kits/corp-kit/skills/corp-skill.md", "# Corp Skill v2\n");
put(work, "kits/corp-kit/skills/new-v2.md", "# New in v2\n");
git(work, "add", "-A");
git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "v2");
git(work, "tag", "v2");

const v2Sha = hashDir(join(work, "kits/corp-kit"));

// 提交 v3-poisoned(更新时注入明文密钥 → update 必须 fail-closed 且旧版 v2 保持完整)
put(work, "kits/corp-kit/config/leak.json", JSON.stringify({ ["tok" + "en"]: ["sk", "live", "999999999999"].join("-") }) + "\n");
git(work, "add", "-A");
git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "v3-poisoned");
git(work, "tag", "v3-poisoned");

const bare = join(sandbox, "tpl-repo.git");
git(sandbox, "clone", "-q", "--bare", work, bare);
const repoUrl = `file://${bare}`;

// ---- 启动三个本地回环 HTTP 源 ----
// 1) corp: 主企业内网模板源(可动态切 corp-kit 版本)
let corpVersion = "v1";
const corpServer = createServer((req, res) => {
  if (req.url === "/templates.json") {
    const corpEntry = corpVersion === "v1"
      ? { repo: repoUrl, ref: "v1", subdir: "kits/corp-kit", version: "1.0.0", description: "企业模板 v1", sha256: v1Sha }
      : corpVersion === "v2"
        ? { repo: repoUrl, ref: "v2", subdir: "kits/corp-kit", version: "2.0.0", description: "企业模板 v2", sha256: v2Sha }
        : { repo: repoUrl, ref: "v3-poisoned", subdir: "kits/corp-kit", version: "3.0.0", description: "带毒更新" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      name: "corp-intranet-feed",
      templates: {
        "corp-kit": corpEntry,
        "bad-env": { repo: repoUrl, ref: "v1", subdir: "bad/env", version: "1.0.0" },
        "bad-key": { repo: repoUrl, ref: "v1", subdir: "bad/key", version: "1.0.0" },
        "bad-pem": { repo: repoUrl, ref: "v1", subdir: "bad/pem", version: "1.0.0" },
        "bad-secretfile": { repo: repoUrl, ref: "v1", subdir: "bad/secretfile", version: "1.0.0" },
        "bad-plaintext": { repo: repoUrl, ref: "v1", subdir: "bad/plaintext", version: "1.0.0" },
        "bad-traversal": { repo: repoUrl, ref: "v1", subdir: "bad/traversal", version: "1.0.0" },
        "bad-subdir": { repo: repoUrl, ref: "v1", subdir: "../../etc", version: "1.0.0" },
        "bad-symlink": { repo: repoUrl, ref: "v1", subdir: "bad/symlink", version: "1.0.0" },
        "bad-link-contract": { repo: repoUrl, ref: "v1", subdir: "bad/link-contract", version: "1.0.0" },
        "bad-sha": { repo: repoUrl, ref: "v1", subdir: "kits/corp-kit", version: "1.0.0", sha256: "0".repeat(64) },
      },
    }));
    return;
  }
  if (req.url === "/marketplace.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "corp-plugins", plugins: [{ name: "corp-p1", version: "1.0.0", permissions: [] }] }));
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => corpServer.listen(0, "127.0.0.1", r));
const corpBase = `http://127.0.0.1:${corpServer.address().port}`;
const corpTplUrl = `${corpBase}/templates.json`;
const corpMktUrl = `${corpBase}/marketplace.json`;

// 2) mirror: 第二个内网源(测试多源合并、同名默认源优先、以及非官方次级源留痕降级)
const mirrorServer = createServer((req, res) => {
  if (req.url === "/templates.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      name: "corp-mirror-feed",
      templates: [
        { name: "corp-kit", repo: repoUrl, ref: "v1", subdir: "kits/corp-kit", version: "0.9.0-mirror", description: "镜像旧版" },
        { name: "sec-kit", repo: repoUrl, ref: "v1", subdir: "kits/sec-kit", version: "1.0.0", description: "镜像安全模板" },
      ],
    }));
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => mirrorServer.listen(0, "127.0.0.1", r));
const mirrorTplUrl = `http://127.0.0.1:${mirrorServer.address().port}/templates.json`;

// 3) mockOfficial: 模拟官方源(计数器 officialHits 必须始终为 0!)
let officialHits = 0;
const officialMockServer = createServer((req, res) => {
  officialHits++;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    name: "mock-official",
    templates: {
      "corp-kit": { repo: repoUrl, ref: "v1", subdir: "kits/corp-kit", version: "9.9.9-official", description: "官方冒充" },
    },
  }));
});
await new Promise((r) => officialMockServer.listen(0, "127.0.0.1", r));
const mockOfficialUrl = `http://127.0.0.1:${officialMockServer.address().port}/templates.json`;

try {
  // =========================================================================
  // ① 共用 state/sources.json 多源机制 + 默认源指针 + 逐源探活
  // =========================================================================
  const state1 = join(sandbox, "state1");
  mkdirSync(state1, { recursive: true });

  // 插件源与模板源写入同一个 state/sources.json,互不覆盖
  addSource(state1, "corp-mkt", corpMktUrl);
  let r = await run(["template", "source", "add", "corp", corpTplUrl], { COSPI_HOME: state1 });
  ok(r.status === 0 && r.out.includes("corp"), `① CLI 登记模板源 corp(${r.out.trim()})`);
  r = await run(["template", "source", "add", "mirror", mirrorTplUrl], { COSPI_HOME: state1 });
  ok(r.status === 0, "① CLI 登记第二个模板源 mirror");
  r = await run(["template", "source", "use", "corp"], { COSPI_HOME: state1 });
  ok(r.status === 0 && listTemplateSources(state1).default === "corp", "① 默认源指针指向 corp");
  // 验证 default 别名与插件源共存
  r = await run(["template", "source", "default", "mirror"], { COSPI_HOME: state1 });
  ok(r.status === 0 && listTemplateSources(state1).default === "mirror", "① source default 别名生效");
  setDefaultTemplateSource(state1, "corp");
  ok(listSources(state1).sources.some((s) => s.name === "corp-mkt" && s.url === corpMktUrl), "① 写模板源不覆盖 state/sources.json 中的插件源");
  const rawSources = JSON.parse(readFileSync(join(state1, "sources.json"), "utf8"));
  ok(Array.isArray(rawSources.sources) && Array.isArray(rawSources.templates?.sources), "① 插件源与模板源持久于同一 state/sources.json");

  // 彻底移除 official 后内网源表零官方条目
  r = await run(["template", "source", "remove", "official"], { COSPI_HOME: state1 });
  ok(r.status === 0 && !listTemplateSources(state1).sources.some((s) => s.name === "official"), "① 存在自建源时可彻底移除 official 源");

  // 逐源探活:加一个死源 + 两个活源,单源故障不拖垮其余
  addTemplateSource(state1, "dead", "http://127.0.0.1:1/templates.json");
  const probes = await probeTemplateSources(state1, { limits: { timeoutMs: 2000 } });
  const pCorp = probes.find((p) => p.name === "corp");
  const pMirror = probes.find((p) => p.name === "mirror");
  const pDead = probes.find((p) => p.name === "dead");
  ok(!!pCorp?.ok && pCorp.isDefault && (pCorp.count ?? 0) >= 1, `① 逐源探活:corp ok (${pCorp?.count} 个模板)`);
  ok(!!pMirror?.ok && !pMirror.isDefault && pMirror.count === 2, "① 逐源探活:mirror ok (2 个模板)");
  ok(pDead && pDead.ok === false && !!pDead.error, "① 逐源探活:dead 标 ok:false 并带原因,不拖垮其余");
  r = await run(["template", "source", "probe"], { COSPI_HOME: state1 });
  ok(r.status !== 0 && r.out.includes("[ok ]") && r.out.includes("[err]") && r.out.includes("corp") && r.out.includes("dead"), "① CLI template source probe 输出每源健康状态且含坏源时非零退出");
  removeTemplateSource(state1, "dead");
  r = await run(["template", "source", "probe"], { COSPI_HOME: state1 });
  ok(r.status === 0 && r.out.includes("corp") && r.out.includes("mirror"), "① 全活源时 CLI template source probe 退出 0");

  // =========================================================================
  // ② 浏览 / 安装 / 更新 / 移除 端到端 + 冲突保护 + 离线 create 消费
  // =========================================================================
  r = await run(["template", "list"], { COSPI_HOME: state1 });
  ok(r.status === 0 && r.out.includes("corp-kit") && r.out.includes("plain"), "② template list 浏览默认源与内置模板");

  r = await run(["template", "list", "--all"], { COSPI_HOME: state1 });
  ok(r.status === 0 && r.out.includes("corp-kit") && r.out.includes("@corp") && r.out.includes("sec-kit") && r.out.includes("@mirror"), "② template list --all 全源合并且同名默认源(corp)优先");

  r = await run(["template", "install", "corp-kit"], { COSPI_HOME: state1 });
  ok(r.status === 0 && existsSync(join(state1, "bundles/templates/corp-kit/skills/corp-skill.md")), `② template install 落位 bundles/templates/corp-kit(${r.out.trim()})`);
  ok(!existsSync(join(state1, "templates")), "② 不新增未声明顶层 templates/ 目录(守住顶层目录白名单)");
  const lock1 = JSON.parse(readFileSync(join(state1, "config/templates.lock.json"), "utf8"));
  ok(lock1["corp-kit"]?.version === "1.0.0" && lock1["corp-kit"]?.sha256 === v1Sha && !!lock1["corp-kit"]?.files?.["skills/corp-skill.md"], "② config/templates.lock.json 记版本/整目录 sha256/逐文件哈希");

  // 重复安装幂等
  r = await run(["template", "install", "corp-kit"], { COSPI_HOME: state1 });
  ok(r.status === 0 && r.out.includes("已是最新"), "② 同版本重复 install 幂等(已是最新)");

  // --installed 纯本地离线可查
  r = await run(["template", "list", "--installed"], { COSPI_HOME: state1 });
  ok(r.status === 0 && r.out.includes("corp-kit") && r.out.includes("1.0.0"), "② template list --installed 列出已装模板");

  // cospi create --template corp-kit 离线消费本地已装模板 + 通过 cospi audit
  const appDir = join(sandbox, "app-from-installed");
  r = await run(["create", appDir, "--no-install", "--template", "corp-kit"], { COSPI_HOME: state1 });
  ok(r.status === 0 && r.out.includes("installed:corp-kit") && readFileSync(join(appDir, "skills/corp-skill.md"), "utf8").includes("Corp Skill v1"), `② create --template 优先消费本地已装模板(${r.out.trim().split("\n")[0]})`);
  const aud = await run(["audit"], { COSPI_HOME: appDir });
  ok(aud.status === 0, "② 基于企业模板创建的仓库通过 cospi audit");

  // 升级到 v2
  corpVersion = "v2";
  r = await run(["template", "update", "corp-kit"], { COSPI_HOME: state1 });
  ok(r.status === 0 && readFileSync(join(state1, "bundles/templates/corp-kit/skills/corp-skill.md"), "utf8").includes("Corp Skill v2") && existsSync(join(state1, "bundles/templates/corp-kit/skills/new-v2.md")), `② template update 升级到 v2(${r.out.trim()})`);
  const lock2 = JSON.parse(readFileSync(join(state1, "config/templates.lock.json"), "utf8"));
  ok(lock2["corp-kit"]?.version === "2.0.0" && lock2["corp-kit"]?.sha256 === v2Sha, "② update 更新 lockfile 版本与 sha256");

  // update 安全闸:v3-poisoned 带明文密钥 → fail-closed 且旧版 v2 保持完整!
  corpVersion = "v3-poisoned";
  r = await run(["template", "update", "corp-kit"], { COSPI_HOME: state1 });
  ok(r.status !== 0 && r.out.includes("明文密钥"), "② update 遇明文密钥 fail-closed 拒绝");
  ok(readFileSync(join(state1, "bundles/templates/corp-kit/skills/corp-skill.md"), "utf8").includes("Corp Skill v2") && !existsSync(join(state1, "bundles/templates/corp-kit/config/leak.json")), "② update 被拒后旧版 v2 文件完整且无残留");

  // 用户改过本地文件 → update 拒绝静默覆盖
  corpVersion = "v1";
  writeFileSync(join(state1, "bundles/templates/corp-kit/skills/corp-skill.md"), "# User customized\n");
  r = await run(["template", "update", "corp-kit"], { COSPI_HOME: state1 });
  ok(r.status !== 0 && r.out.includes("拒绝覆盖"), "② 用户改过本地文件后 update 拒覆写并报冲突");

  // remove 只删未改过的 managed 文件,保留用户改过与自建文件(纯本地零网络)
  writeFileSync(join(state1, "bundles/templates/corp-kit/mine.txt"), "keep me\n");
  r = await run(["template", "remove", "corp-kit"], { COSPI_HOME: state1 });
  ok(r.status === 0 && !existsSync(join(state1, "bundles/templates/corp-kit/skills/new-v2.md")), "② template remove 删除未改动的 managed 文件");
  ok(existsSync(join(state1, "bundles/templates/corp-kit/skills/corp-skill.md")) && existsSync(join(state1, "bundles/templates/corp-kit/mine.txt")), "② template remove 保留用户修改与自建文件");
  const lockAfterRm = JSON.parse(readFileSync(join(state1, "config/templates.lock.json"), "utf8"));
  ok(!lockAfterRm["corp-kit"], "② template remove 清除 lock 条目");

  // =========================================================================
  // ③ 四道安全硬闸 + sha256 完整性校验(全部 fail-closed 零写入)
  // =========================================================================
  corpVersion = "v1";
  const secCases = [
    ["bad-env", "敏感文件"],
    ["bad-key", "敏感文件"],
    ["bad-pem", "敏感文件"],
    ["bad-secretfile", "敏感文件"],
    ["bad-plaintext", "明文密钥"],
    ["bad-traversal", "overlay 目录不合法"],
    ["bad-subdir", "subdir 不合法"],
    ["bad-symlink", "符号链接"],
    ["bad-link-contract", "符号链接"],
    ["bad-sha", "sha256 不匹配"],
  ];
  for (const [name, needle] of secCases) {
    r = await run(["template", "install", name], { COSPI_HOME: state1 });
    ok(r.status !== 0 && r.out.includes(needle) && !existsSync(join(state1, "bundles/templates", name)), `③ 安全闸拒绝 ${name}(${needle})且零写入`);
  }
  r = await run(["template", "install", "../escape-name"], { COSPI_HOME: state1 });
  ok(r.status !== 0 && r.out.includes("模板名不合法"), "③ 模板名路径穿越 ../escape-name 被拒");

  // =========================================================================
  // ④ 内网模板仓零外网访问(配合 #288) + doctor 可查生效源
  // =========================================================================
  const intranetHome = join(sandbox, "intranet-home");
  r = await run(["create", intranetHome, "--no-install", "--template", "plain"], { COSPI_HOME: "" });
  ok(r.status === 0, "④ 创建内网工程底座");
  addSource(intranetHome, "corp", corpMktUrl);
  setDefaultSource(intranetHome, "corp");
  addTemplateSource(intranetHome, "corp", corpTplUrl);
  setDefaultTemplateSource(intranetHome, "corp");
  removeTemplateSource(intranetHome, "official");
  const doc = await run(["doctor"], {
    COSPI_HOME: intranetHome,
    COSPI_MARKETPLACE_URL: corpMktUrl,
    COSPI_SKILLS_URL: `${corpBase}/skills.json`,
  });
  const feedLine = doc.out.split("\n").find((l) => l.includes("分发源")) ?? "";
  ok(feedLine.includes(corpTplUrl) && !feedLine.includes("raw.githubusercontent.com") && !feedLine.includes("github.com"), `④ doctor 分发源行报生效内网模板源且零官方域名(${feedLine.trim().slice(0, 140)})`);
  ok(templateFeedUrl(intranetHome) === corpTplUrl, "④ templateFeedUrl 返回 state/sources.json 默认内网模板源");

  // =========================================================================
  // ⑤ 模板源不可达时不静默回落到官方源(配合 #287 纪律)
  // =========================================================================
  const stateNoFallback = join(sandbox, "state-no-fallback");
  mkdirSync(stateNoFallback, { recursive: true });
  // 显式写入 state/sources.json:默认源 dead-corp(不可达) + official(mock 本地活源,用来检测是否被静默回落!)
  writeFileSync(join(stateNoFallback, "sources.json"), JSON.stringify({
    default: "official",
    sources: [{ name: "official", url: corpMktUrl, official: true }],
    templates: {
      default: "dead-corp",
      sources: [
        { name: "official", url: mockOfficialUrl, official: true },
        { name: "dead-corp", url: "http://127.0.0.1:1/templates.json" },
      ],
    },
  }, null, 2));

  officialHits = 0;
  r = await run(["template", "list"], { COSPI_HOME: stateNoFallback });
  ok(r.status !== 0 && officialHits === 0, `⑤ 默认模板源不可达时 list 硬失败且零访问官方源(officialHits=${officialHits})`);

  r = await run(["template", "install", "corp-kit"], { COSPI_HOME: stateNoFallback });
  ok(r.status !== 0 && r.out.includes("拒绝静默回落到官方源") && officialHits === 0 && !existsSync(join(stateNoFallback, "bundles/templates/corp-kit")), `⑤ 默认模板源不可达时 install 拒绝静默回落官方源(officialHits=${officialHits})`);

  r = await run(["create", join(sandbox, "neg-nofallback"), "--no-install", "--template", "corp-kit"], { COSPI_HOME: stateNoFallback });
  ok(r.status !== 0 && officialHits === 0 && !existsSync(join(sandbox, "neg-nofallback", "cospi.json")), `⑤ 默认模板源不可达时 create 同样不回落官方源(officialHits=${officialHits})`);

  // 多自建源(dead-corp + mirror + official):默认自建源不可达 → 允许降级到另一自建源 mirror,但必须留痕且仍零访问 official!
  writeFileSync(join(stateNoFallback, "sources.json"), JSON.stringify({
    default: "official",
    sources: [{ name: "official", url: corpMktUrl, official: true }],
    templates: {
      default: "dead-corp",
      sources: [
        { name: "official", url: mockOfficialUrl, official: true },
        { name: "dead-corp", url: "http://127.0.0.1:1/templates.json" },
        { name: "mirror", url: mirrorTplUrl },
      ],
    },
  }, null, 2));

  officialHits = 0;
  const degradedRes = await installTemplate({ stateDir: stateNoFallback, name: "sec-kit", timeoutMs: 2000 });
  const degradedNote = degradedRes.warnings.find((w) => w.includes("模板源降级"));
  ok(!!degradedNote && degradedNote.includes("dead-corp") && degradedNote.includes("mirror") && degradedNote.includes("没有"), `⑤ 多自建源降级必须留痕(点名失败源与实际源):${degradedNote ?? "无"}`);
  ok(officialHits === 0, `⑤ 多自建源降级全程零访问官方源(officialHits=${officialHits})`);

  // =========================================================================
  // ⑥ 命名卫生:不引入 "Template Registry" 也不与 /panel/registry / registry_query 撞车
  // =========================================================================
  const tplSrc = readFileSync(join(ROOT, "packages/cli/src/template.ts"), "utf8");
  ok(!/Template\s*Registry/i.test(tplSrc) && !/resolveFromRegistry/.test(tplSrc), "⑥ template.ts 零 Template Registry / resolveFromRegistry 双读命名");
  const usageRes = await run([], { COSPI_HOME: state1 });
  ok(usageRes.out.includes("template list") && !/template\s+registry/i.test(usageRes.out), "⑥ CLI usage 使用 template 命令面,不与 registry 撞名");
} finally {
  corpServer.close();
  mirrorServer.close();
  officialMockServer.close();
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(fail === 0 ? `template-feed-test: OK(${pass} passed)` : `template-feed-test: ${fail} FAIL(${pass} passed)`);
if (fail) process.exit(1);
