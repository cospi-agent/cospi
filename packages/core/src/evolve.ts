/**
 * 规范进化流(issue #33):需求→票→隔离分支 cospi/evolve/<ticket>→四道硬闸→出站建变更单→原渠道回推。
 *
 * 语义:patch 写入隔离分支(repofs worktree/git 原语,复用 integrate 通道的托管仓注册表)→
 * 四道硬闸**顺序执行**(①不可自改硬拦 ②自动验收 ③可选异构互审 ④单票单变更),全过才经 outbox
 * 幂等出站(once_key 防重复建单);任一硬闸失败 ok:false 且 reason 明确,worktree/分支一并回收,
 * 不落分支残留。
 *
 * 出站面零平台名:建变更单走 `create_mr` 效果(git 托管插件消费,网络面在插件侧可注入),
 * 建成回执走 `mr_created` 效果(引擎接线补报告链接并经原渠道回推:im_notify 恰好一次,
 * 群聊产出隔离随渠道 notify 执法)。本文件不发任何网络请求。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { Engine, TicketRow } from "./engine.ts";
import { triggerChannel, triggerUser } from "./trigger.ts";
import * as schema from "./schema.ts";
import { checkPatchPaths } from "./selfdev.ts";
import { findSecretText, isSensitivePath } from "./secrets.ts";
import { PathGuard, archiveToManifest, assetManifestStamp } from "./paths.ts";
import { checkAssetStamp } from "./host.ts";
import { contentDigest } from "./stores.ts";
import { unresolvedChains } from "./evolveperm.ts";
import type { VersionStore } from "./stores.ts";

/** 验收链的解析根:状态面 + 本次 worktree + 主仓 checkout(相对 cwd 的 `../cospi`;`COSPI_REPO`/`COSPI_ROOT` 可指到别处)。 */
function chainRootsOf(stateDir: string, wt: string, cwd: string, env: NodeJS.ProcessEnv): string[] {
  const key = env.COSPI_REPO ?? env.COSPI_ROOT;
  return Array.from(new Set([stateDir, wt, join(cwd, key && key.trim() ? key.trim() : "../cospi")]));
}

/** 合法「0 命中/空链」名单(<stateDir>/evolve.json → repos.<repo>.chains;缺省 = 空 ⇒ 0 命中一律拦)。 */
function chainAllow(stateDir: string, repo: string): string[] {
  const root = readJsonRecord(join(stateDir, "evolve.json"));
  const repos = root ? asRecord(root.repos) : null;
  const repoCfg = repos ? asRecord(repos[repo]) : null;
  return asStrList(repoCfg?.chains) ?? [];
}

/**
 * issue#61:把隔离分支推到托管仓 origin(非强推;token 走 env:/credential helper,绝不进命令行/日志)。
 * 失败只记语义不清分支:create_mr 消费端会在重试时补推(崩溃续跑语义不变)。
 */
function pushBranch(repoDir: string, branch: string): { pushed: boolean; head_exists: boolean; error?: string } {
  const r = spawnSync("git", ["-C", repoDir, "push", "origin", branch], {
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.status === 0) return { pushed: true, head_exists: true };
  return { pushed: false, head_exists: false, error: String(r.stderr || r.stdout || "push failed").trim().slice(0, 200) };
}

/** git 调用统一带固定身份(与 repofs 同口径,不依赖宿主 global config)。 */
function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=cospi", "-c", "user.email=cospi@cospi.local", ...args],
    { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function gitOk(dir: string, ...args: string[]): boolean {
  try {
    git(dir, ...args);
    return true;
  } catch {
    return false;
  }
}

/** unknown 异常/载荷→可读文本(instanceof 收窄,不打形状补丁)。 */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** JSON 边界收窄:记录形(对象且非数组)→ Record;不符=null。 */
function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** JSON 边界收窄:非空字符串→string;不符=null。 */
function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** JSON 边界收窄:字符串数组(非空)→ string[];不符=null。 */
function asStrList(v: unknown): string[] | null {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") ? (v as string[]) : null;
}

/** 读 JSON 文件并收窄到记录形;缺失/坏=null(调用方各自定夺,不静默吞语义)。 */
function readJsonRecord(file: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** 验收命令(闸②):name=摘要名,cmd=目标仓内执行的 shell 命令;skipMissing=缺审计脚本时记跳过(目标仓无此审计)。 */
interface Check {
  name: string;
  cmd: string;
  skipMissing?: boolean;
}

interface CheckResult extends Check {
  ok: boolean;
  note: string;
}

/**
 * 默认验收套件(自动验收):概念审计、授权审计、插件装载/权限检查——目标仓自带审计脚本,
 * 自定义命令经 <stateDir>/evolve.json 追加(支持目标仓自定义命令)。
 */
const DEFAULT_CHECKS: Check[] = [
  { name: "concept-audit", cmd: "node tools/concept-audit.mjs", skipMissing: true },
  { name: "grant-audit", cmd: "node tools/grant-audit.mjs", skipMissing: true },
  { name: "plugin-check", cmd: "node tools/plugin-v2-test.mjs", skipMissing: true },
];

/** 目标仓自定义验收命令(<stateDir>/evolve.json → repos.<repo>.acceptance;随 state 迁移)。 */
function customChecks(stateDir: string, repo: string): Check[] {
  const root = readJsonRecord(join(stateDir, "evolve.json"));
  const repos = root ? asRecord(root.repos) : null;
  const repoCfg = repos ? asRecord(repos[repo]) : null;
  const list = repoCfg?.acceptance;
  if (!Array.isArray(list)) return [];
  const out: Check[] = [];
  for (const raw of list) {
    const item = asRecord(raw);
    const cmd = item ? asStr(item.cmd) : null;
    if (cmd) out.push({ name: asStr(item?.name) ?? cmd, cmd });
  }
  return out;
}

/** 逐条执行验收命令(cwd=worktree);输出尾部进摘要。 */
function runChecks(cwd: string, checks: Check[]): CheckResult[] {
  return checks.map((c) => {
    const script = c.cmd.replace(/^node\s+/, "").split(" ")[0] ?? "";
    if (c.skipMissing && !existsSync(join(cwd, script))) {
      return { ...c, ok: true, note: "跳过(目标仓无此审计脚本)" };
    }
    const r = spawnSync(c.cmd, { shell: true, cwd, encoding: "utf8", timeout: 120_000 });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    const tail = out ? out.split("\n").slice(-3).join(" / ").slice(0, 240) : "";
    if (r.error) return { ...c, ok: false, note: `执行失败:${errText(r.error)}` };
    return { ...c, ok: r.status === 0, note: r.status === 0 ? "通过" : `exit ${r.status}${tail ? `: ${tail}` : ""}` };
  });
}

function summaryLine(results: CheckResult[]): string {
  const passed = results.filter((r) => r.ok).length;
  const body = results.map((r) => `${r.name}(\`${r.cmd}\`):${r.ok ? "✓" : "✗"} ${r.note}`).join("; ");
  return `${body} —— 通过率 ${passed}/${results.length}`;
}

/**
 * 互审策略(§37 review_policy):write_aliases 与 review_aliases 必须非空且不相交(字段缺失=fail-closed)。
 * 返回 null=未启用互审;{ invalid }=策略不合规;否则收窄后的别名集。
 */
function readReviewPolicy(stateDir: string): { write: string[]; review: string[] } | { invalid: string } | null {
  const p = join(stateDir, "review_policy.json");
  if (!existsSync(p)) return null;
  const raw = readJsonRecord(p);
  if (!raw) return { invalid: "review_policy.json 不可解析" };
  const write = asStrList(raw.write_aliases);
  const review = asStrList(raw.review_aliases);
  if (!write || !review) return { invalid: "write_aliases/review_aliases 必须为非空字符串数组" };
  if (write.some((a) => review.includes(a))) return { invalid: "write_aliases 与 review_aliases 必须不相交" };
  return { write, review };
}

export function proposeEvolution(engine: Engine, opts: { ticket: string; title: string; patch: string; summary: string; risk: string; rollback: string; versions?: VersionStore; baseline?: string }): { ok: true; branch: string; assets?: string } | { ok: false; reason: string } {
  const ticketId = opts.ticket;
  const branch = `cospi/evolve/${ticketId}`;
  const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  // 票面资产版本闸(issue#13):自进化只接受可核验的 clean——dirty/unknown 一律 fail-closed。
  try {
    // issue#76 新口径:自进化档要求票面版本戳可核验(manifest digest;读不出 fail-closed)。
    checkAssetStamp("selfdev", assetManifestStamp(engine.stateDir));
  } catch (e) {
    return fail(`资产版本闸:${errText(e)}`);
  }

  const t = engine.getTicket(ticketId) as TicketRow | undefined;
  if (!t) return fail(`票不存在: ${ticketId}`);
  if (!t.repo) return fail("票未绑定托管仓库(repo)");
  const repoName = t.repo;
  const guard = new PathGuard({ home: engine.stateDir });
  const repoDir = join(guard.runtimePath("repos"), repoName);
  if (!existsSync(repoDir)) return fail(`托管仓库未注册: ${repoName}(repos 通道)`);
  const wt = guard.workspacePath(ticketId);

  const request = createHash("sha256")
    .update(JSON.stringify([opts.title, opts.patch, opts.summary, opts.risk, opts.rollback]))
    .digest("hex")
    .slice(0, 16);

  // 幂等重放:同票出站单已在队=同一逻辑变更,同请求直接同答案(不二次建单);异请求=单票单变更,拒。
  const onceKey = `evolve:mr:${ticketId}`;
  const queued = engine.db.select({ payload: schema.effects.payload }).from(schema.effects)
    .where(eq(schema.effects.once_key, onceKey)).limit(1).get();
  if (queued) {
    let prev: string | null = null;
    try {
      const parsed: unknown = JSON.parse(queued.payload);
      const rec = asRecord(parsed);
      prev = rec ? asStr(rec.request) : null;
    } catch {
      /* 载荷不可解析=按异请求处理 */
    }
    if (prev !== null && prev === request) return { ok: true, branch };
    return fail("硬闸④单票单变更:同票已有不同变更在途(一票一分支一提交)");
  }

  // 集成通道基线:托管仓注册表(repos.json)的默认分支,origin/<def> 优先(与 repofs 同口径)。
  let defBranch = "HEAD";
  const reg = readJsonRecord(guard.runtimePath("repos.json"));
  const regEntry = reg ? asRecord(reg[repoName]) : null;
  const declared = regEntry ? asStr(regEntry.default_branch) : null;
  if (declared) defBranch = declared;
  const base = gitOk(repoDir, "rev-parse", "--verify", `refs/remotes/origin/${defBranch}`) ? `origin/${defBranch}` : defBranch;

  // patch 写入隔离分支 cospi/evolve/<ticket>(repofs worktree/git 原语);任一硬闸失败即整链回收。
  const cleanup = (): void => {
    gitOk(repoDir, "worktree", "remove", "--force", wt);
    rmSync(wt, { recursive: true, force: true });
    gitOk(repoDir, "worktree", "prune");
    gitOk(repoDir, "branch", "-D", branch);
  };
  const failAndClean = (reason: string): { ok: false; reason: string } => {
    cleanup();
    return fail(reason);
  };

  let committed = false;
  try {
    gitOk(repoDir, "worktree", "prune");
    if (gitOk(repoDir, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)) {
      // 崩溃续跑:分支已在——只允许「单提交」形态继续(单票单变更),补建 worktree 继续走闸。
      const ahead = git(repoDir, "rev-list", "--count", `${base}..${branch}`);
      if (ahead !== "1") return failAndClean(`硬闸④单票单变更:分支已存在且非单提交(${ahead} 条)`);
      if (!existsSync(wt) || !gitOk(wt, "rev-parse", "--is-inside-work-tree")) git(repoDir, "worktree", "add", wt, branch);
      committed = true;
    } else {
      mkdirSync(join(wt, ".."), { recursive: true });
      git(repoDir, "worktree", "add", "-b", branch, wt, base);
      if (!opts.patch.trim()) return failAndClean("patch 为空");
      const r = spawnSync("git", ["apply", "--whitespace=nowarn"], { cwd: wt, input: opts.patch, encoding: "utf8", timeout: 60_000 });
      if (r.status !== 0) {
        return failAndClean(`patch 无法应用:${(r.stderr ?? "").split("\n").filter(Boolean).slice(-1)[0] ?? "git apply 失败"}`);
      }
    }
  } catch (e) {
    return failAndClean(`隔离分支落点失败:${errText(e)}`);
  }
  try {
    // 变更全集入 index(新文件也进 diff 口径),四道硬闸以 worktree↔基线的真实差异为准。
    gitOk(wt, "add", "-A");

    // ① 不可自改硬拦(#29 安全文件清单/职责自检):命中受保护路径即 fail-closed。
    const changed = git(wt, "diff", "--name-only", base).split("\n").filter(Boolean);
    if (changed.length === 0) return failAndClean("patch 无有效变更");
    const g1 = checkPatchPaths(changed);
    if (!g1.ok) return failAndClean(`硬闸①不可自改硬拦:命中受保护路径 ${g1.violations.join(", ")}(fail-closed)`);

    // ①b 密钥硬拦(issue#42):补丁里不许带敏感文件(.env 系列/私钥/原始库…)或明文凭据特征。
    //     只给规则名与文件路径,补丁原文与命中值一律不回显。
    const secretFiles = changed.filter((p) => isSensitivePath(p));
    const secretHits = findSecretText(opts.patch);
    if (secretFiles.length || secretHits.length) {
      return failAndClean(
        `硬闸①b 密钥面 fail-closed:${secretFiles.length ? `敏感文件 ${secretFiles.slice(0, 3).join(", ")}` : ""}${secretFiles.length && secretHits.length ? " / " : ""}${secretHits.length ? `明文凭据特征 ${secretHits.join(", ")}` : ""}`,
      );
    }

    // ② 自动验收:默认审计套件 + 目标仓自定义命令;结果摘要进返回值(失败 reason)与 MR 描述。
    // 先做链名完整性判定:被引用的主链名若在**解析根**里 0 命中 = 假锚点(#177 禁静默吞 / #178 验收 A2)。
    const checks = [...DEFAULT_CHECKS, ...customChecks(engine.stateDir, repoName)];
    const cited = unresolvedChains(
      [opts.summary, opts.rollback, ...checks.map((c) => `${c.name} ${c.cmd}`)].join("\n"),
      chainRootsOf(engine.stateDir, wt, process.cwd(), process.env),
      chainAllow(engine.stateDir, repoName),
    );
    if (cited.length) return failAndClean(`硬闸②链名 0 命中(未验证、不作依据):${cited.join(", ")}`);
    const results = runChecks(wt, checks);
    const summary = summaryLine(results);
    if (results.some((r) => !r.ok)) return failAndClean(`硬闸②自动验收未过:${summary}`);

    // ③ 可选异构互审:支持派生 reviewOf 票,强制不同 model_alias(写者≠审者,派生走引擎硬闸,技术不可绕过)。
    const reviews = engine.db.select().from(schema.ticket).where(eq(schema.ticket.review_of, ticketId)).all() as TicketRow[];
    const policy = readReviewPolicy(engine.stateDir);
    if (policy && "invalid" in policy) return failAndClean(`硬闸③互审:${policy.invalid}(fail-closed)`);
    if (policy && reviews.length === 0) {
      const reviewer = policy.review.find((a) => a !== t.model_alias);
      if (!reviewer) return failAndClean("硬闸③互审:无与写者异构的审者(写者≠审者)");
      try {
        const rv = engine.submit({
          text: `互审:${opts.title}`, alias: reviewer, reviewOf: ticketId,
          execHint: "external", trigger: t.trigger ?? undefined, consumer: t.consumer ?? undefined,
        });
        const row = engine.getTicket(rv.ticketId);
        if (row) reviews.push(row);
      } catch (e) {
        return failAndClean(`硬闸③互审:派生 reviewOf 票被拒——${errText(e)}`);
      }
    }
    const sameAlias = reviews.find((r) => r.model_alias === t.model_alias);
    if (sameAlias) return failAndClean(`硬闸③互审:reviewOf 票 ${sameAlias.id} 与写者同 model_alias(写者≠审者,不可绕过)`);

    // ④ 单票单变更:一票一分支一提交,单条 revert 可回滚。
    if (!committed) {
      git(wt, "commit", "-m", `cospi: ${opts.title}\n\nticket: ${ticketId}`);
      committed = true;
    }
    const ahead = git(repoDir, "rev-list", "--count", `${base}..${branch}`);
    if (ahead !== "1") return failAndClean(`硬闸④单票单变更:分支提交数 ${ahead}≠1(一票一分支一提交)`);
    const shortSha = git(repoDir, "rev-parse", "--short", branch);

    // issue#76 契约回填:产出补丁 → 版本层(blobs + manifest,父=基线版本)——「基线版本 → 产出提交/补丁 → 评审合入」
    // 的版本追溯面;MR/评审合入侧拿 assets digest 即可 fetch(digest) → verify(hash) → materialize 复核内容。
    let assets: string | undefined;
    if (opts.versions) {
      const files = changed.map((p) => {
        const buf = readFileSync(join(wt, ...p.split("/")));
        return { path: p, size: buf.byteLength, sha256: contentDigest(buf), data: buf };
      });
      assets = archiveToManifest(opts.versions, { diff: opts.patch, files }, { author: t.model_alias, reason: opts.title, ...(opts.baseline ? { parent: opts.baseline } : {}) });
    }

    // MR 描述固定五段:需求来源/变更摘要/自动验收结果/风险与回滚/互审意见(如有)。
    const reviewLines = reviews.length
      ? reviews.map((r) => `- ${r.id}(${r.model_alias}):${r.report?.trim() || "意见待回"}`).join("\n")
      : "(无)";
    const description = [
      "## 需求来源",
      `- ticket: ${ticketId} / 发起人: ${triggerUser(t.trigger) ?? ""} / 渠道: ${triggerChannel(t.trigger) ?? ""}`,
      "## 变更摘要",
      opts.summary,
      "## 自动验收结果",
      results.map((r) => `- ${r.name}(\`${r.cmd}\`): ${r.ok ? "✓" : "✗"} ${r.note}`).join("\n"),
      `- 通过率: ${results.filter((r) => r.ok).length}/${results.length}`,
      "## 风险与回滚",
      `- 风险: ${opts.risk}`,
      `- 回滚命令: ${opts.rollback};单条回滚: \`git revert ${shortSha}\``,
      "## 互审意见",
      reviewLines,
    ].join("\n");

    // issue#61:硬闸全过后先推送隔离分支到 origin(四道闸的产物必须真出站,否则消费端必撞缺 head 422)。
    const pushState = pushBranch(repoDir, branch);
    // outbox 幂等出站:once_key 防重复建单,崩溃重放/重试复用原行;push_state 供消费端判 head/补推。
    engine.addEffect("create_mr", {
      ticketId, title: opts.title, branch, repo: repoName, base,
      description, request, user: triggerUser(t.trigger), channel: triggerChannel(t.trigger), ts: new Date().toISOString(),
      push_state: pushState,
      ...(assets ? { assets } : {}),
    }, onceKey);
    return { ok: true, branch, ...(assets ? { assets } : {}) };
  } catch (e) {
    return failAndClean(`进化流执行异常:${errText(e)}`);
  }
}
