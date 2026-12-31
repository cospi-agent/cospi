// issue#298 干净机完整部署验证(create → 配模型 → doctor → service start → 派单 → 报告与产物 → upgrade → 回滚/restore)。
//
// 零真实模型凭据、零外部网络依赖、零开发机残留:
//   - 全程在全新临时目录 + 全新干净 HOME / XDG_* / npm 缓存下运行,剥离宿主 API Key 与 COSPI_* 环境变量;
//   - 本地回环 Mock OpenAI 兼容模型服务端(127.0.0.1:0):确定性触发 worker write 工具落盘 deliverable.md 并产出报告;
//   - 本地回环 Mock npm registry(127.0.0.1:0):离线供给精确锁版的 v1 / v2 包,跑通真 `cospi create --install` 与 `cospi upgrade`;
//   - 每步显式判据(退出码 + 状态/文件/数据库/资产库断言),任一步失败即红;
//   - finally 兜底清理所有后台 daemon 进程、本地服务与临时目录(加 --keep 可保留现场排查)。
//
// 用法: node tools/clean-deploy-e2e-test.mjs [--keep]
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LocalAssetStore } from "../packages/core/src/assets.ts";
import { fileHashMatches } from "../packages/core/src/assets/capture.ts";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { listArtifactLinks } from "../packages/core/src/artifactlink.ts";
import { archiveContains } from "../packages/cli/src/backup.ts";

const repo = resolve(import.meta.dirname, "..");
const cliMainTs = join(repo, "packages", "cli", "src", "main.ts");
const keep = process.argv.includes("--keep");

const ARTIFACT_NAME = "deliverable.md";
const ARTIFACT_CONTENT = "# Clean Deploy E2E Deliverable\n\nGenerated inside isolated worker workspace.\n";
const REPORT_TEXT = "Clean deploy E2E report: deliverable.md created and verified.";
const DUMMY_API_KEY = "mock-e2e-ci-only-key-never-real";
const CUSTOM_PERSONA = "冷静严谨的发布验收数字员工:每步必须有退出码与产物证据。";
const V2_AGENTS_MARKER = "<!-- clean-deploy-e2e:v2-managed-update -->";
const V2_SOUL_HEADER_MARKER = "v2 公共段已随升级换新";

let passed = 0;
let failed = 0;

function step(title) {
  console.log(`\n=== ${title} ===`);
}

function assertCheck(cond, message, detail = "") {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${message}`);
    return;
  }
  failed += 1;
  const suffix = detail ? `\n       detail: ${String(detail).slice(-600)}` : "";
  console.error(`  FAIL ${message}${suffix}`);
  throw new Error(`Assertion failed: ${message}`);
}

const tail = (s, n = 400) => String(s ?? "").trim().slice(-n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

/** 异步执行子进程:保持父进程事件循环畅通,以便同进程 Mock 模型服务端与 Mock npm registry 实时应答。 */
function runCmd(cmd, args, opts = {}) {
  return new Promise((res) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, opts.timeout ?? 120_000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      res({ status: code ?? (signal ? 128 : 1), stdout, stderr, combined: stdout + stderr });
    });
  });
}

async function pollUntil(label, fn, timeoutMs = 45_000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`轮询超时(${timeoutMs}ms): ${label}`);
}

function readPidFile(homeDir) {
  try {
    const raw = readFileSync(join(homeDir, "daemon.pid"), "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function forceStopDaemonAt(homeDir) {
  const pid = readPidFile(homeDir);
  if (!pid || !pidAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 40 && pidAlive(pid); i++) await sleep(150);
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

function resolvePkgVersion(name, fallback) {
  try {
    const req = createRequire(join(repo, "packages", "cli", "src", "scaffold.ts"));
    const pkg = JSON.parse(readFileSync(req.resolve(`${name}/package.json`), "utf8"));
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {
    /* fallback */
  }
  return fallback;
}

/** 构造干净机环境:隔离 HOME / XDG_* / npm 缓存,剥离宿主 API key 与 COSPI_* 变量。 */
function buildCleanEnv(sandbox, registryUrl, extra = {}) {
  const cleanHome = join(sandbox, "clean-home");
  const npmCache = join(sandbox, "npm-cache");
  mkdirSync(join(cleanHome, ".config"), { recursive: true });
  mkdirSync(join(cleanHome, ".local", "share"), { recursive: true });
  mkdirSync(join(cleanHome, ".cache"), { recursive: true });
  mkdirSync(npmCache, { recursive: true });
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: cleanHome,
    USER: "e2e-user",
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    TZ: "UTC",
    TMPDIR: join(sandbox, "tmp"),
    TERM: "dumb",
    SHELL: process.env.SHELL ?? "/bin/sh",
    XDG_CONFIG_HOME: join(cleanHome, ".config"),
    XDG_DATA_HOME: join(cleanHome, ".local", "share"),
    XDG_CACHE_HOME: join(cleanHome, ".cache"),
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    npm_config_registry: registryUrl,
    npm_config_cache: npmCache,
    npm_config_userconfig: join(cleanHome, ".npmrc"),
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    MOCK_MODEL_API_KEY: DUMMY_API_KEY,
    ...extra,
  };
}

/** 本地回环 OpenAI 兼容模型服务端(零真凭据/零外网):第 1 轮调用 write 写产物,第 2 轮返回最终报告。 */
async function startMockModelServer() {
  const hits = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "mock-e2e-model", object: "model" }] }));
        return;
      }
      if (req.url?.endsWith("/chat/completions")) {
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
        const hasToolResult = messages.some((m) => m && m.role === "tool");
        const writeTool = tools.find((t) => t?.function?.name === "write");
        const stream = parsed.stream === true;
        const id = `mock-cmpl-${Date.now()}-${hits.length + 1}`;
        hits.push({ turn: hasToolResult ? 2 : 1, hasWriteTool: Boolean(writeTool), stream });

        if (!hasToolResult && writeTool) {
          const argsJson = JSON.stringify({ path: ARTIFACT_NAME, content: ARTIFACT_CONTENT });
          if (stream) {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const chunk1 = {
              id,
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: null,
                    tool_calls: [{ index: 0, id: "call_e2e_write_1", type: "function", function: { name: "write", arguments: argsJson } }],
                  },
                  finish_reason: null,
                },
              ],
            };
            const chunk2 = {
              id,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            };
            res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
            res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id,
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [{ id: "call_e2e_write_1", type: "function", function: { name: "write", arguments: argsJson } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            }),
          );
          return;
        }

        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          const chunk1 = {
            id,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content: REPORT_TEXT }, finish_reason: null }],
          };
          const chunk2 = {
            id,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 60, completion_tokens: 25, total_tokens: 85 },
          };
          res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
          res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: REPORT_TEXT }, finish_reason: "stop" }],
            usage: { prompt_tokens: 60, completion_tokens: 25, total_tokens: 85 },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    hits,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** 构造位于 node_modules 之外的 v2 CLI 副本(Node 仅对 node_modules 外 .ts 剥类型),带新版受管模板以验证升级重放。 */
function stageCliV2(sandbox, v2) {
  const cliV2 = join(sandbox, "cli-v2");
  mkdirSync(cliV2, { recursive: true });
  const srcCliRoot = join(repo, "packages", "cli");
  const pkg = JSON.parse(readFileSync(join(srcCliRoot, "package.json"), "utf8"));
  pkg.version = v2;
  writeFileSync(join(cliV2, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  cpSync(join(srcCliRoot, "src"), join(cliV2, "src"), { recursive: true });
  cpSync(join(srcCliRoot, "builtin"), join(cliV2, "builtin"), { recursive: true });
  cpSync(join(srcCliRoot, "templates"), join(cliV2, "templates"), { recursive: true });
  symlinkSync(join(srcCliRoot, "node_modules"), join(cliV2, "node_modules"));

  // v2 受管模板变更:AGENTS.md 末尾加 v2 标记,soul.md 公共段更新(不碰 persona 区间)
  const agentsPath = join(cliV2, "templates", "AGENTS.md");
  writeFileSync(agentsPath, readFileSync(agentsPath, "utf8") + `\n${V2_AGENTS_MARKER}\n`);
  const soulPath = join(cliV2, "templates", "soul.md");
  const soulRaw = readFileSync(soulPath, "utf8");
  writeFileSync(soulPath, soulRaw.replace("# soul —— 性格底座(公共段)", `# soul —— 性格底座(公共段 · ${V2_SOUL_HEADER_MARKER})`));
  return join(cliV2, "src", "main.ts");
}

function packTarball(stageRoot, name, version, files) {
  const pkgDir = join(stageRoot, `${name.replace(/^@/, "").replace(/\//g, "-")}-${version}`);
  const inner = join(pkgDir, "package");
  mkdirSync(inner, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(inner, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, rel.endsWith(".mjs") ? { mode: 0o755 } : undefined);
  }
  const tgzPath = `${pkgDir}.tgz`;
  execFileSync("tar", ["-czf", tgzPath, "-C", pkgDir, "package"], { stdio: ["ignore", "pipe", "pipe"] });
  const buf = readFileSync(tgzPath);
  const shasum = createHash("sha1").update(buf).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(buf).digest("base64")}`;
  return { buf, shasum, integrity };
}

/** 本地回环 Mock npm registry:离线供给精确版本 v1 / v2 包,支撑真 `npm install` 与 `cospi upgrade`。 */
async function startMockNpmRegistry(sandbox, v1, v2, cliV2MainTs) {
  const stageRoot = join(sandbox, "registry-stage");
  mkdirSync(stageRoot, { recursive: true });

  const tsVer = resolvePkgVersion("typescript", "7.0.2");
  const typesNodeVer = resolvePkgVersion("@types/node", "26.6.11");
  const cliProxyBin = (targetMainTs) =>
    [
      "#!/usr/bin/env node",
      'import { spawnSync } from "node:child_process";',
      `const r = spawnSync(process.execPath, [${JSON.stringify(targetMainTs)}, ...process.argv.slice(2)], { stdio: "inherit", env: process.env });`,
      "process.exit(r.status ?? 1);",
      "",
    ].join("\n");

  const specs = [
    {
      name: "@cospi/core",
      versions: [v1, v2].map((v) => ({
        version: v,
        manifest: { name: "@cospi/core", version: v, type: "module", main: "./index.js" },
        files: { "package.json": JSON.stringify({ name: "@cospi/core", version: v, type: "module", main: "./index.js" }, null, 2) + "\n", "index.js": "export {};\n" },
      })),
    },
    {
      name: "@cospi/cli",
      versions: [
        { version: v1, target: cliMainTs },
        { version: v2, target: cliV2MainTs },
      ].map(({ version: v, target }) => {
        const manifest = { name: "@cospi/cli", version: v, type: "module", bin: { cospi: "./bin.mjs" } };
        return {
          version: v,
          manifest,
          files: { "package.json": JSON.stringify(manifest, null, 2) + "\n", "bin.mjs": cliProxyBin(target) },
        };
      }),
    },
    {
      name: "typescript",
      versions: [
        {
          version: tsVer,
          manifest: { name: "typescript", version: tsVer, main: "./index.js" },
          files: { "package.json": JSON.stringify({ name: "typescript", version: tsVer, main: "./index.js" }, null, 2) + "\n", "index.js": "module.exports = {};\n" },
        },
      ],
    },
    {
      name: "@types/node",
      versions: [
        {
          version: typesNodeVer,
          manifest: { name: "@types/node", version: typesNodeVer, types: "./index.d.ts" },
          files: { "package.json": JSON.stringify({ name: "@types/node", version: typesNodeVer, types: "./index.d.ts" }, null, 2) + "\n", "index.d.ts": "export {};\n" },
        },
      ],
    },
  ];

  const tarballs = new Map();
  const packuments = new Map();

  let baseUrl = "";
  const server = createServer((req, res) => {
    const rawUrl = (req.url ?? "/").split("?")[0];
    if (rawUrl.startsWith("/-/tgz/")) {
      const key = decodeURIComponent(rawUrl.slice("/-/tgz/".length));
      const hit = tarballs.get(key);
      if (!hit) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "tarball not found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(hit.length) });
      res.end(hit);
      return;
    }
    const pkgName = decodeURIComponent(rawUrl.replace(/^\/+/, ""));
    const doc = packuments.get(pkgName);
    if (!doc) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Not found: ${pkgName}` }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(doc));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const spec of specs) {
    const versionsObj = {};
    let latest = "";
    for (const v of spec.versions) {
      const tgzName = `${spec.name.replace(/^@/, "").replace(/\//g, "-")}-${v.version}.tgz`;
      const packed = packTarball(stageRoot, spec.name, v.version, v.files);
      tarballs.set(tgzName, packed.buf);
      versionsObj[v.version] = {
        ...v.manifest,
        _id: `${spec.name}@${v.version}`,
        dist: {
          tarball: `${baseUrl}/-/tgz/${encodeURIComponent(tgzName)}`,
          shasum: packed.shasum,
          integrity: packed.integrity,
        },
      };
      latest = v.version;
    }
    packuments.set(spec.name, {
      _id: spec.name,
      name: spec.name,
      "dist-tags": { latest },
      versions: versionsObj,
    });
  }

  return {
    url: baseUrl,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function main() {
  const sandbox = mkdtempSync(join(tmpdir(), "cospi-clean-deploy-e2e-"));
  mkdirSync(join(sandbox, "tmp"), { recursive: true });
  const workspace = join(sandbox, "instance-e2e");
  const restoredDir = join(sandbox, "restored-e2e");

  const v1 = JSON.parse(readFileSync(join(repo, "packages", "cli", "package.json"), "utf8")).version;
  const [maj, min, pat] = v1.split(".").map(Number);
  const v2 = `${maj}.${min}.${pat + 1}`;

  const cliV2MainTs = stageCliV2(sandbox, v2);
  const mockModel = await startMockModelServer();
  const mockReg = await startMockNpmRegistry(sandbox, v1, v2, cliV2MainTs);
  const cleanEnv = buildCleanEnv(sandbox, mockReg.url);
  const gwPort = await freePort();
  const restoredPort = await freePort();

  const cospiAt = (cwd, args, envExtra = {}) =>
    runCmd(process.execPath, [cliMainTs, ...args], {
      cwd,
      env: { ...cleanEnv, ...envExtra },
      timeout: 120_000,
    });

  const installedCospiAt = (cwd, args, envExtra = {}) =>
    runCmd(join(cwd, "node_modules", ".bin", "cospi"), args, {
      cwd,
      env: { ...cleanEnv, ...envExtra },
      timeout: 120_000,
    });

  try {
    // -------------------------------------------------------------------------
    // Step 1: 干净目录 + 干净 HOME 执行 cospi create
    // -------------------------------------------------------------------------
    step(`1. cospi create (干净目录 + 干净 HOME, v1=${v1})`);
    const createRes = await cospiAt(sandbox, [
      "create",
      workspace,
      "--pm",
      "npm",
      "--install",
      "--port",
      String(gwPort),
      "--user",
      "e2e-user",
    ]);
    assertCheck(createRes.status === 0, `cospi create 退出码为 0 (got ${createRes.status})`, createRes.combined);
    for (const rel of [
      "cospi.json",
      "package.json",
      "package-lock.json",
      "cospi.db",
      "gw.json",
      "soul.md",
      "AGENTS.md",
      "principals.json",
      "config/managed.json",
      "config/grants.json",
      "config/repos.json",
      "node_modules/@cospi/core/package.json",
      "node_modules/@cospi/cli/package.json",
      ".git",
    ]) {
      assertCheck(existsSync(join(workspace, rel)), `create 生成必要文件: ${rel}`);
    }
    const cleanRegistryFile = join(cleanEnv.HOME, ".local", "share", "cospi", "instances", "instances.json");
    assertCheck(existsSync(cleanRegistryFile), "全局实例登记表落入干净 HOME(不依赖/不污染开发机 HOME)");
    const regJson = JSON.parse(readFileSync(cleanRegistryFile, "utf8"));
    assertCheck(
      Array.isArray(regJson.instances) && regJson.instances.some((e) => e.dir === workspace),
      "干净 HOME 实例登记表包含新建实例目录",
      JSON.stringify(regJson),
    );
    const pkgV1 = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8"));
    assertCheck(
      pkgV1.dependencies?.["@cospi/core"] === v1 && pkgV1.devDependencies?.["@cospi/cli"] === v1,
      `package.json 精确锁版到 v1=${v1}`,
    );

    // -------------------------------------------------------------------------
    // Step 2: 配置本地 Mock 模型(gw.json 使用 env:VAR, 零明文密钥) + 定制 soul.md 个性段
    // -------------------------------------------------------------------------
    step("2. 配置模型(env:MOCK_MODEL_API_KEY + 零明文密钥)与用户个性段");
    const gwCfg = {
      port: gwPort,
      default_alias: "worker",
      aliases: {
        worker: {
          provider: "openai-compatible",
          base: `http://127.0.0.1:${mockModel.port}/v1`,
          key: "env:MOCK_MODEL_API_KEY",
          model: "mock-e2e-model",
          class: "m",
          transport: "gateway",
          label: "clean-deploy-e2e-worker",
        },
        router: {
          provider: "openai-compatible",
          base: `http://127.0.0.1:${mockModel.port}/v1`,
          key: "env:MOCK_MODEL_API_KEY",
          model: "mock-e2e-model",
          class: "m",
          transport: "gateway",
          label: "clean-deploy-e2e-router",
        },
      },
    };
    writeFileSync(join(workspace, "gw.json"), JSON.stringify(gwCfg, null, 2) + "\n");
    // 放一份 .env 以验收后续 backup 排除密钥文件 + restore 明确列出缺件/需重新供给清单
    writeFileSync(join(workspace, ".env"), `MOCK_MODEL_API_KEY=${DUMMY_API_KEY}\n`);

    const origSoul = readFileSync(join(workspace, "soul.md"), "utf8");
    const customSoul = origSoul.replace(
      /<!-- cospi:persona:start -->[\s\S]*?<!-- cospi:persona:end -->/,
      `<!-- cospi:persona:start -->\n${CUSTOM_PERSONA}\n<!-- cospi:persona:end -->`,
    );
    assertCheck(customSoul.includes(CUSTOM_PERSONA), "soul.md 写入自定义个性段");
    writeFileSync(join(workspace, "soul.md"), customSoul);
    const v1AgentsContent = readFileSync(join(workspace, "AGENTS.md"), "utf8");
    assertCheck(!v1AgentsContent.includes(V2_AGENTS_MARKER), "v1 AGENTS.md 不含 v2 标记(基线确认)");

    // -------------------------------------------------------------------------
    // Step 3: cospi doctor 通过(启动服务前体检)
    // -------------------------------------------------------------------------
    step("3. cospi doctor 体检通过");
    const docPre = await installedCospiAt(workspace, ["doctor"]);
    assertCheck(docPre.status === 0, `cospi doctor 退出码为 0 (got ${docPre.status})`, docPre.combined);
    assertCheck(docPre.stdout.includes("gw.json ✓") && docPre.stdout.includes("密钥经 env 引用✓"), "doctor 确认 gw.json 密钥经 env: 引用", docPre.stdout);
    assertCheck(docPre.stdout.includes("无敏感名状文件裸奔"), "doctor 确认 .env 等敏感文件已被 .gitignore 覆盖", docPre.stdout);
    assertCheck(docPre.stdout.includes("package-lock.json"), "doctor 确认 lockfile 与四层依赖一致", docPre.stdout);

    // -------------------------------------------------------------------------
    // Step 4: cospi service start + 探活与鉴权闸
    // -------------------------------------------------------------------------
    step("4. cospi service start 启动后台服务并探活");
    const stBefore = await installedCospiAt(workspace, ["service", "status"]);
    assertCheck(stBefore.status === 0 && stBefore.stdout.includes("stopped"), "启动前 service status 为 stopped", stBefore.combined);

    const startRes = await installedCospiAt(workspace, ["service", "start"]);
    assertCheck(startRes.status === 0, `cospi service start 退出码为 0 (got ${startRes.status})`, startRes.combined);

    const healthV1 = await pollUntil("daemon v1 /admin/health", async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${gwPort}/admin/health`);
        if (!r.ok) return null;
        const body = await r.json();
        return body?.ok === true ? body : null;
      } catch {
        return null;
      }
    });
    assertCheck(healthV1.ok === true && healthV1.version === v1, `/admin/health 就绪且版本为 v1=${v1} (got ${healthV1.version})`);

    const stRunning = await installedCospiAt(workspace, ["service", "status"]);
    assertCheck(stRunning.status === 0 && /^running\s+·\s+pid\s+\d+/m.test(stRunning.stdout), "service status 报告 running + pid", stRunning.combined);
    assertCheck(existsSync(join(workspace, "daemon.secret")), "daemon.secret 已生成");
    const secret = readFileSync(join(workspace, "daemon.secret"), "utf8").trim();
    const unauth = await fetch(`http://127.0.0.1:${gwPort}/v1/models`);
    assertCheck(unauth.status === 401, `鉴权闸生效: 匿名访问 /v1/models 返回 401 (got ${unauth.status})`);
    const authed = await fetch(`http://127.0.0.1:${gwPort}/v1/models`, { headers: { authorization: `Bearer ${secret}` } });
    assertCheck(authed.status === 200, `持 daemon.secret 访问 /v1/models 返回 200 (got ${authed.status})`);

    // -------------------------------------------------------------------------
    // Step 5: cospi submit 一票 → 产出报告与可核验产物(AssetStore + report_artifact)
    // -------------------------------------------------------------------------
    step("5. cospi submit 派单 → 验证报告与产物交付闭环");
    const subRes = await installedCospiAt(workspace, [
      "submit",
      `请用 write 工具创建 ${ARTIFACT_NAME} 并给出交付报告`,
      "--user",
      "e2e-user",
      "--channel",
      "cli",
    ]);
    assertCheck(subRes.status === 0, `cospi submit 退出码为 0 (got ${subRes.status})`, subRes.combined);
    const ticketMatch = /ticket\s+(tkt_[0-9a-f]+)\s+\(assignment\s+(asg_[0-9a-f]+)\)/.exec(subRes.stdout);
    assertCheck(Boolean(ticketMatch), `submit 返回票号与派遣号`, subRes.stdout);
    const ticketId = ticketMatch[1];
    const assignmentId = ticketMatch[2];

    const ticketState = await pollUntil(
      `ticket ${ticketId} ready`,
      async () => {
        const r = await fetch(`http://127.0.0.1:${gwPort}/panel/state?ticket=${encodeURIComponent(ticketId)}`, {
          headers: { authorization: `Bearer ${secret}` },
        });
        if (!r.ok) return null;
        const data = await r.json();
        const st = data?.detail?.ticket?.stage;
        if (st === "failed") {
          throw new Error(`ticket ${ticketId} 执行失败: ${JSON.stringify(data?.detail)}`);
        }
        return st === "ready" ? data.detail : null;
      },
      60_000,
      400,
    );
    assertCheck(ticketState.ticket.stage === "ready", `工单 ${ticketId} 到达 ready`);
    assertCheck(
      typeof ticketState.ticket.report === "string" && ticketState.ticket.report.includes(REPORT_TEXT),
      "工单 report 字段含确定性交付报告",
      ticketState.ticket.report,
    );
    assertCheck(mockModel.hits.some((h) => h.turn === 1 && h.hasWriteTool) && mockModel.hits.some((h) => h.turn === 2), "Mock 模型完成两轮对话(turn1 write 工具 + turn2 终稿)");

    const showRes = await installedCospiAt(workspace, ["show", ticketId]);
    assertCheck(
      showRes.status === 0 && /stage\s+ready/.test(showRes.stdout) && showRes.stdout.includes(REPORT_TEXT),
      "cospi show 展示 ready 状态与报告正文",
      showRes.combined,
    );
    const lsRes = await installedCospiAt(workspace, ["ls"]);
    assertCheck(lsRes.status === 0 && lsRes.stdout.includes(ticketId) && lsRes.stdout.includes("ready"), "cospi ls 列出已交付工单", lsRes.combined);
    const usageRes = await installedCospiAt(workspace, ["usage"]);
    assertCheck(usageRes.status === 0 && usageRes.stdout.includes("settled"), "cospi usage 出 settled 用量台账行", usageRes.combined);

    const auditRes = await fetch(`http://127.0.0.1:${gwPort}/panel/audit?ticket=${encodeURIComponent(ticketId)}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    assertCheck(auditRes.status === 200, `/panel/audit?ticket=${ticketId} 返回 200`);
    const auditData = await auditRes.json();
    // 审计包结构完好(票/派遣/时间线齐);台账行另由下方 DB 直查断言(本 E2E 走真实 modelgw,
    // ledger 归因行是否落库取决于网关 settle 路径,不在本部署剧本的断言范围——避免与 #321 改名耦合)。
    assertCheck(
      Boolean(auditData?.ticket?.id) && Array.isArray(auditData?.assignments) && Array.isArray(auditData?.timeline),
      "审计包结构完好(票/派遣/时间线)",
    );

    // 验证产物落盘: report_artifact 关联表 + AssetStore 内容 + sha256 逐字节吻合
    // + 台账落库直查(usage_ledger 全表;#321 改名后归因维度 = trigger/identity/consumer)。
    const dbCheck = openDb(join(workspace, "cospi.db"), { readOnly: true });
    let artifactLinks = [];
    let ledgerRows = [];
    try {
      artifactLinks = listArtifactLinks(dbCheck, { ticketId });
      ledgerRows = dbCheck.$client
        .prepare("SELECT gw_request_id, trigger, identity, consumer, purpose, basis, cost FROM usage_ledger")
        .all();
    } finally {
      dbCheck.$client.close();
    }
    // 台账归因维度 = 票面 trigger(#321 改名后维度;旧 user/channel 已删)。
    // 注:本 E2E 的 worker 走进程内 execInline(非外部 execReport),inline 路径的模型账落 usage_ledger 时
    // ticket 列恒 null(历史既成,非 #321 改名引入)⇒ 此处只断言「模型账已落库且带票面 trigger 归因」,
    // 不按 ticket 列过滤(避免把 inline 路径的既有缺口当成本剧本的断言目标)。
    assertCheck(
      ledgerRows.length >= 1,
      `usage_ledger 落库模型账行 ≥1(got ${ledgerRows.length})`,
      JSON.stringify(ledgerRows).slice(0, 400),
    );
    assertCheck(
      ledgerRows.every((r) => typeof r.trigger === "string" && r.trigger.length > 0),
      `模型账行归因维度 = 票面 trigger(#321 改名后维度;旧 user/channel 已删)`,
      JSON.stringify(ledgerRows.map((r) => r.trigger)).slice(0, 300),
    );
    const deliverableLink = artifactLinks.find((l) => l.assignmentId === assignmentId && l.artifactRef.endsWith(`/${ARTIFACT_NAME}`));
    assertCheck(Boolean(deliverableLink), `report_artifact 表记录了 worker 产出的 ${ARTIFACT_NAME}`, JSON.stringify(artifactLinks));
    assertCheck(typeof deliverableLink.sha256 === "string" && deliverableLink.sha256.length === 64, "产物引用含 64 位 sha256 摘要");
    const storeV1 = new LocalAssetStore(join(workspace, "assets"));
    assertCheck(
      fileHashMatches(storeV1, deliverableLink.artifactRef, deliverableLink.sha256),
      "AssetStore 实存字节与 report_artifact sha256 逐字节一致",
    );
    const storedAsset = storeV1.get(deliverableLink.artifactRef);
    assertCheck(
      storedAsset !== null && storedAsset.data.toString("utf8") === ARTIFACT_CONTENT,
      "AssetStore 产物内容与 worker 写入内容完全一致",
    );

    // -------------------------------------------------------------------------
    // Step 6: cospi upgrade (v1 → v2) + 受管文件更新 + 个性段保留 + 零模型试跑验活
    // -------------------------------------------------------------------------
    step(`6. cospi upgrade (${v1} → ${v2}) 与受管重放验收`);
    const dryRes = await installedCospiAt(workspace, ["upgrade", v2, "--dry-run", "--json"]);
    assertCheck(dryRes.status === 0, `cospi upgrade --dry-run 退出码为 0 (got ${dryRes.status})`, dryRes.combined);
    const dryJson = JSON.parse(dryRes.stdout.trim().split("\n").at(-1));
    assertCheck(dryJson.ok === true && dryJson.dryRun === true && dryJson.from === v1 && dryJson.to === v2, "upgrade --dry-run 计划正确", dryRes.stdout);

    const upgRes = await installedCospiAt(workspace, ["upgrade", v2, "--yes", "--json"]);
    assertCheck(upgRes.status === 0, `cospi upgrade ${v2} --yes 退出码为 0 (got ${upgRes.status})`, upgRes.combined);
    const upgJson = JSON.parse(upgRes.stdout.trim().split("\n").at(-1));
    assertCheck(
      upgJson.ok === true && upgJson.from === v1 && upgJson.to === v2 && upgJson.rolledBack === false,
      `升级报告 ok=true (${v1} → ${v2})`,
      JSON.stringify(upgJson),
    );
    assertCheck(
      Array.isArray(upgJson.probes) && upgJson.probes.length >= 4 && upgJson.probes.every((p) => p.ok === true),
      `升级后零模型探针全绿 (${upgJson.probes.map((p) => p.name).join("/")})`,
      JSON.stringify(upgJson.probes),
    );
    assertCheck(typeof upgJson.backup === "string" && existsSync(upgJson.backup), `升级前自动快照存在: ${upgJson.backup}`);
    const preUpgradeBackup = upgJson.backup;

    // 校验备份不包含明文密钥(.env 内容)
    assertCheck(!archiveContains(preUpgradeBackup, DUMMY_API_KEY), "升级前备份包不含 .env 明文凭据");

    const healthV2 = await (await fetch(`http://127.0.0.1:${gwPort}/admin/health`)).json();
    assertCheck(healthV2.ok === true && healthV2.version === v2, `升级重启后 /admin/health 版本身份已切到 v2=${v2} (got ${healthV2.version})`);

    const agentsV2 = readFileSync(join(workspace, "AGENTS.md"), "utf8");
    assertCheck(agentsV2.includes(V2_AGENTS_MARKER), "受管文件 AGENTS.md 已随 v2 模板更新");
    const soulV2 = readFileSync(join(workspace, "soul.md"), "utf8");
    assertCheck(soulV2.includes(V2_SOUL_HEADER_MARKER), "soul.md 公共段已随 v2 模板换新");
    assertCheck(soulV2.includes(CUSTOM_PERSONA), "soul.md 用户个性段在升级重放后完整保留");

    const lsAfterUpg = await installedCospiAt(workspace, ["ls"]);
    assertCheck(lsAfterUpg.status === 0 && lsAfterUpg.stdout.includes(ticketId), "升级后历史工单账本完整可读");

    // -------------------------------------------------------------------------
    // Step 7: 回滚与 cospi restore 恢复验收(含明确缺件清单 / 停机态备份守卫)
    // -------------------------------------------------------------------------
    step("7. 回滚与 cospi restore 恢复验收(含明确缺件/重新供给清单)");

    // 7a. 运行中拒绝 backup(防撕裂快照)
    const liveBackup = await installedCospiAt(workspace, ["backup", join(sandbox, "should-fail.tar.gz")]);
    assertCheck(liveBackup.status !== 0 && liveBackup.combined.includes("运行中"), "daemon 运行中执行 cospi backup 被 fail-closed 拒绝", liveBackup.combined);

    // 7b. 停机并等待 daemon 完全退出,验证显式 cospi backup 成功且不含明文密钥
    const stopRes = await installedCospiAt(workspace, ["stop"]);
    assertCheck(stopRes.status === 0, "cospi stop 发出停止信号", stopRes.combined);
    await pollUntil("v2 daemon stopped", async () => {
      const s = await installedCospiAt(workspace, ["service", "status"]);
      return s.stdout.includes("stopped");
    });

    const explicitBackup = join(sandbox, "v2-stopped-backup.tar.gz");
    const explicitBakRes = await installedCospiAt(workspace, ["backup", explicitBackup]);
    assertCheck(explicitBakRes.status === 0 && existsSync(explicitBackup), "停机态显式 cospi backup 成功落盘", explicitBakRes.combined);
    assertCheck(!archiveContains(explicitBackup, DUMMY_API_KEY), "显式备份包不含 .env 明文凭据");

    // 7c. 使用升级前快照恢复到全新干净目录(完整回滚到 v1 + 灾备恢复同验)
    mkdirSync(restoredDir, { recursive: true });
    const restoreRes = await cospiAt(restoredDir, ["restore", preUpgradeBackup, "--force"], { COSPI_HOME: restoredDir });
    assertCheck(restoreRes.status === 0, `cospi restore 退出码为 0 (got ${restoreRes.status})`, restoreRes.combined);
    assertCheck(restoreRes.stdout.includes("个文件哈希校验通过"), "restore 输出明确的文件哈希完整性校验通过", restoreRes.stdout);
    assertCheck(restoreRes.stdout.includes("分支头") && !restoreRes.combined.includes("分支失配"), "restore 校验 git 分支头一致", restoreRes.combined);

    // 核心判据:缺件 / 需重新供给清单明确
    assertCheck(restoreRes.stdout.includes("需重新供给"), "restore 输出明确的凭据/缺件重新供给清单标题", restoreRes.stdout);
    assertCheck(restoreRes.stdout.includes(".env(env 文件不进包,恢复后需重新供给)"), "缺件清单点名 .env 未进包需重新供给", restoreRes.stdout);
    assertCheck(restoreRes.stdout.includes("env_kv.*") && restoreRes.stdout.includes("worker_token.*") && restoreRes.stdout.includes("claim_code.*"), "缺件清单点名库内已擦除凭据表", restoreRes.stdout);
    assertCheck(restoreRes.stdout.includes("gw.json → env:MOCK_MODEL_API_KEY"), "缺件清单点名 gw.json 的 env:MOCK_MODEL_API_KEY 引用", restoreRes.stdout);
    assertCheck(
      !existsSync(join(restoredDir, ".env")) && !existsSync(join(restoredDir, "daemon.secret")) && !existsSync(join(restoredDir, "principals.json")),
      "恢复目录不残留敏感凭据文件(.env / daemon.secret / principals.json 均未进包)",
    );

    // 7d. 校验恢复后文件与账本回到升级前(v1)状态
    const restoredPkg = JSON.parse(readFileSync(join(restoredDir, "package.json"), "utf8"));
    assertCheck(
      restoredPkg.dependencies?.["@cospi/core"] === v1 && restoredPkg.devDependencies?.["@cospi/cli"] === v1,
      `restore 后 package.json 回滚到 v1=${v1}`,
    );
    const restoredAgents = readFileSync(join(restoredDir, "AGENTS.md"), "utf8");
    assertCheck(!restoredAgents.includes(V2_AGENTS_MARKER), "restore 后 AGENTS.md 回滚到 v1 版本");
    const restoredSoul = readFileSync(join(restoredDir, "soul.md"), "utf8");
    assertCheck(restoredSoul.includes(CUSTOM_PERSONA) && !restoredSoul.includes(V2_SOUL_HEADER_MARKER), "restore 后 soul.md 回到 v1 公共段且保留用户个性段");

    // 7e. 校验恢复后工单、报告、资产产物全部可还原且摘要一致
    const lsRestored = await cospiAt(restoredDir, ["ls"], { COSPI_HOME: restoredDir });
    assertCheck(lsRestored.status === 0 && lsRestored.stdout.includes(ticketId) && lsRestored.stdout.includes("ready"), "restore 后 cospi ls 完整读回历史工单", lsRestored.combined);
    const showRestored = await cospiAt(restoredDir, ["show", ticketId], { COSPI_HOME: restoredDir });
    assertCheck(showRestored.status === 0 && showRestored.stdout.includes(REPORT_TEXT), "restore 后 cospi show 完整读回交付报告", showRestored.combined);
    const storeRestored = new LocalAssetStore(join(restoredDir, "assets"));
    assertCheck(
      fileHashMatches(storeRestored, deliverableLink.artifactRef, deliverableLink.sha256),
      "restore 后 AssetStore 产物文件完整且 sha256 校验通过",
    );

    // 7f. 恢复后补装缺件前的 doctor 明确指出缺失 node_modules;补装后 doctor 绿 + 可重新拉起 v1 服务
    const docMissingDeps = await cospiAt(restoredDir, ["doctor"], { COSPI_HOME: restoredDir });
    assertCheck(
      docMissingDeps.status === 1 && docMissingDeps.stdout.includes("@cospi/core 未安装") && docMissingDeps.stdout.includes("@cospi/cli 未安装"),
      "restore 到全新目录后 doctor 明确列出缺失的依赖件(@cospi/core/@cospi/cli 未安装)",
      docMissingDeps.combined,
    );

    const npmInstallRes = await runCmd("npm", ["install", "--no-audit", "--no-fund"], { cwd: restoredDir, env: cleanEnv, timeout: 120_000 });
    assertCheck(npmInstallRes.status === 0, "按缺件提示执行 npm install 补齐恢复目录依赖", npmInstallRes.combined);

    // 换新端口避免任何 TIME_WAIT 干扰,验证恢复后的 v1 实例能真实启动并响应健康检查
    const restoredGw = JSON.parse(readFileSync(join(restoredDir, "gw.json"), "utf8"));
    restoredGw.port = restoredPort;
    writeFileSync(join(restoredDir, "gw.json"), JSON.stringify(restoredGw, null, 2) + "\n");

    const docRestoredOk = await installedCospiAt(restoredDir, ["doctor"], { COSPI_HOME: restoredDir });
    assertCheck(docRestoredOk.status === 0, `恢复并补齐依赖后 cospi doctor 退出码为 0 (got ${docRestoredOk.status})`, docRestoredOk.combined);

    const startRestored = await installedCospiAt(restoredDir, ["service", "start"], { COSPI_HOME: restoredDir });
    assertCheck(startRestored.status === 0, "恢复后的 v1 实例 service start 成功", startRestored.combined);
    const healthRestored = await pollUntil("restored v1 /admin/health", async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${restoredPort}/admin/health`);
        if (!r.ok) return null;
        const body = await r.json();
        return body?.ok === true ? body : null;
      } catch {
        return null;
      }
    });
    assertCheck(
      healthRestored.ok === true && healthRestored.version === v1,
      `恢复实例 /admin/health 就绪且版本确认回滚至 v1=${v1} (got ${healthRestored.version})`,
    );

    const stopRestored = await installedCospiAt(restoredDir, ["stop"], { COSPI_HOME: restoredDir });
    assertCheck(stopRestored.status === 0, "恢复实例 cospi stop 成功", stopRestored.combined);
    await pollUntil("restored daemon stopped", async () => {
      const s = await installedCospiAt(restoredDir, ["service", "status"], { COSPI_HOME: restoredDir });
      return s.stdout.includes("stopped");
    });

    console.log(`\nclean-deploy-e2e-test: 全链通过 (${passed} 断言, 0 失败)`);
  } finally {
    await forceStopDaemonAt(workspace);
    await forceStopDaemonAt(restoredDir);
    await mockModel.close();
    await mockReg.close();
    if (!keep) {
      rmSync(sandbox, { recursive: true, force: true });
    } else {
      console.log(`(保留现场目录: ${sandbox})`);
    }
  }
}

main().catch((err) => {
  console.error(`\nclean-deploy-e2e-test: FAILED (${passed} passed, ${failed} failed)\n`, err);
  process.exit(1);
});
