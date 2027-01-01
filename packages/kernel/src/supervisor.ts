import { freemem } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { RepoFs, ticketBranch } from "@cospi/repofs";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { BusyError, PathGuard, resolveRuntime, type Engine } from "@cospi/core";
import { writeAgentDir, PI_EXT_CONFIG_FILE, type PiExtensionRef } from "./agentdir.ts";
import { sandboxLauncherPath, sandboxSpec, type SandboxConfig } from "./sandbox.ts";

function piCliPath(): string {
  // package exports "./rpc-entry" → dist/bundle/rpc-entry.js, the spawn target for RPC children
  return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
}

function processEnvTyped(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env));
}

/** turn 级错误 → 结构 {kind,message}(issue#86 #3):Error 对象保留类名(StreamProviderError 等),裸字符串归 turn_error。 */
export function turnError(e: unknown): { kind: string; message: string } {
  if (e instanceof Error) return { kind: e.name || e.constructor?.name || "Error", message: e.message || String(e) };
  return { kind: "turn_error", message: String(e) };
}

/** Newest pi session jsonl in the dir, i.e. the session a crashed worker left behind. */
function latestSession(sessionDir: string): string | undefined {
  if (!existsSync(sessionDir)) return undefined;
  let best: { path: string; mtime: number } | undefined;
  for (const name of readdirSync(sessionDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(sessionDir, name);
    const mtime = statSync(path).mtimeMs;
    if (!best || mtime > best.mtime) best = { path, mtime };
  }
  return best?.path;
}

export interface WorkerSpec {
  assignmentId: string;
  ticketId: string;
  /** 来源三段串 `@<instance>/<lane>/<identity>`(issue#321:取代旧 user/channel 两键)。 */
  trigger: string;
  /** 为谁做的 person id;null=无对象。授权与按人查账只看它,不看 trigger 的 identity 段。 */
  consumer: string | null;
  alias: string;
  prompt: string;
  timeoutMs: number;
  /** l1 = run inside a quicksand VM (needs sandbox config); anything else runs on host. */
  envTier?: "l0" | "l1";
  /** 托管仓库名:worker cwd 改为该仓库的 cospi/<ticket> worktree,结束后脏改动自动收口提交。 */
  repo?: string;
  /** issue#19:resolver 过滤后的技能面(src=stateDir/skills;allow=相对文件集)——per-launch 逐文件物化,不指全局目录。 */
  skills?: { src: string; allow: string[] };
  /** P0-5 计划段(ticket.dryrun ∈ plan/awaiting):写/执行工具物理不给(pi defaultTools 只读收窄)。 */
  planPhase?: boolean;
  /** issue#19:resolver 过滤后的每票最小 MCP 配置(mcpServers 映射);缺省=不注入。 */
  mcpServers?: Record<string, unknown>;
  /** issue#43:这一票要装载的 pi 执行期扩展(清单已按 alias 过滤);缺省=一个都不装。 */
  piExtensions?: PiExtensionRef[];
  /** issue#49:本票扩展的非敏感配置(qualifiedName → config)→ cospi-ext-config.json + COSPI_PI_EXT_CONFIG。 */
  /** issue#289 DEC-06:多目标投递清单(`channel:address` 形);缺省 = 不指向具体目标(target="")。 */
  targets?: string[];
  piExtConfig?: Record<string, Record<string, unknown>>;
}

/**
 * One pi RPC child process per assignment: cwd, session dir, and the
 * COSPI_ATTR attribution env are isolated per worker (DESIGN §1/§3.1).
 */
export class Supervisor {
  private engine: Engine;
  private maxSlots: number;
  private sandbox: SandboxConfig | undefined;
  private aliases: string[];
  private running = new Map<string, RpcClient>();
  private freeMem: () => number;
  private memFloor: number;
  private gwPort: number | undefined;

  constructor(
    engine: Engine,
    maxSlots = 4,
    opts: { sandbox?: SandboxConfig; aliases?: string[]; memFloorMb?: number; freeMem?: () => number; gwPort?: number } = {},
  ) {
    this.engine = engine;
    this.maxSlots = maxSlots;
    this.sandbox = opts.sandbox;
    this.aliases = opts.aliases ?? ["worker"];
    this.memFloor = (opts.memFloorMb ?? 2048) * 1048576;
    this.gwPort = opts.gwPort;
    this.freeMem = opts.freeMem ?? ((): number => freemem());
  }

  /** per-launch agent dir(issue#19 每票物化最小视图):凭据=本派遣票面(token 绑定 assignment,#31 归因随绑定);技能面逐文件物化,计划段工具面只读。 */
  private sealedAgentDir(dir: string, spec: WorkerSpec, workerToken: string): string {
    const port = this.gwPort ?? this.sandbox?.gwPort;
    if (!port) throw new Error("per-launch agent dir 需要网关端口(Supervisor opts.gwPort)");
    writeAgentDir(dir, "127.0.0.1", port, this.aliases, workerToken, {
      skillsDir: spec.skills?.src,
      skillsAllow: spec.skills?.allow,
      readOnlyTools: spec.planPhase === true,
      mcpServers: spec.mcpServers,
      piExtensions: spec.piExtensions,
      piExtConfig: spec.piExtConfig,
    });
    return dir;
  }

  get busyCount(): number {
    return this.running.size;
  }

  /** Stop every live pi child (kills its process tree) so no orphans outlive the daemon. */
  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.running.values()].map(async (client) => {
        await client.stop().catch(() => undefined);
      }),
    );
  }

  /** repofs 落点统走 PathGuard(#16 runtime 契约,#22 唯一 RuntimeContext):clone → runtime/repos/,worktree → runtime/worktrees/<ticket>。 */
  private repoFs(): RepoFs {
    const rt = resolveRuntime(this.engine.stateDir);
    return new RepoFs(new PathGuard({ home: rt.home, runtime: rt.runtime }));
  }

  /** issue#202: worker 产物采集链 — 工作区改动 ⇒ AssetStore(内容)+ report_artifact(关联), 采集/登记/过期 = core assets/capture 一条链(无第二套采集判断)。
   *  done 在 commitAll 前采集(commit 后 git porcelain 为空 ⇒ 太迟采集=空转); 错误两处分歧 = 采集当前磁盘快照(留脏给续跑/人审)。
   *  引用面缺省不公开(scope=null)+ 缺省不指向 deliver 目标(target="") ⇒ once_key/deliver 主键语义不动。 */
  private collectProducts(spec: WorkerSpec, cwd: string): void {
    this.engine.collectWorkProducts(spec.assignmentId, { cwd, prefix: `workers/${spec.ticketId}/session/${spec.assignmentId}`, targets: spec.targets });
  }

  async launch(spec: WorkerSpec): Promise<void> {
    if (this.running.size >= this.maxSlots) {
      throw new BusyError(`worker slots full (${this.maxSlots})`);
    }
    // 绑定仓库的工单:物理隔离由 worktree 承载(DESIGN §6/R9),否则普通工单目录。
    const cwd = spec.repo
      ? this.repoFs().worktree(spec.repo, spec.ticketId)
      : join(this.engine.workersDir, spec.ticketId);
    const sessionDir = join(cwd, "session");
    mkdirSync(cwd, { recursive: true });
    const resumeFrom = latestSession(sessionDir);
    if (resumeFrom) {
      this.engine.emit("assignment.resuming", `assignment:${spec.assignmentId}`, { session: resumeFrom });
    }
    const prompt = resumeFrom
      ? `上一进程在执行本任务时中断。会话已恢复，请先快速检查当前进度（如已产出/已验证的部分），然后从中断处继续完成任务，不要重复已完成的工作，最终给出完整报告。原始任务：\n\n${spec.prompt}`
      : spec.prompt;
    const attribution = JSON.stringify({
      trigger: spec.trigger,
      consumer: spec.consumer,
      purpose: "worker",
      ticket: spec.ticketId,
      assignment: spec.assignmentId,
    });

    // L1: same RpcClient protocol, transported through the quicksand launcher into a VM.
    // Session/agentdir live inside the ticket dir (9p-mounted at /work), so host-side
    // resume and archival keep working without touching the guest layout.
    const guestArgs = resumeFrom ? ["--session-dir", sessionDir, "--session", resumeFrom] : ["--session-dir", sessionDir];
    // issue#31:每派遣铸窄作用域票面(token 绑定 assignment)——归因随绑定,收口即废(finishAssignment)。
    // issue#321: 票面身份段=consumer(为谁做;null→anonymous),不再是提交者身份——use 闸与预算归因都只看 consumer。
    const workerToken = this.engine.mintWorkerToken(spec.consumer ?? "anonymous", null, spec.assignmentId);
    let client: RpcClient;
    if (spec.envTier === "l1") {
      if (!this.sandbox) throw new BusyError(`ticket ${spec.ticketId} asks for L1 sandbox but none configured (set COSPI_SANDBOX=1)`);
      // 内存预检:VM 起步 ~1.5G,宿主余量不足就排队不启动(BusyError=留在队列,语义同 slot 满)
      if (this.freeMem() < this.memFloor) {
        throw new BusyError(`host free memory ${(this.freeMem() / 1048576) | 0}MB < floor ${(this.memFloor / 1048576) | 0}MB, L1 deferred`);
      }
      writeAgentDir(join(cwd, ".agentdir"), "10.0.2.101", this.sandbox.gwPort, this.aliases, workerToken, {
        skillsDir: spec.skills?.src, // issue#19:L1 同宿主:每票物化最小技能/MCP 视图
        skillsAllow: spec.skills?.allow,
        mcpServers: spec.mcpServers,
        readOnlyTools: spec.planPhase === true, // 计划段同宿主:写/执行工具物理不给
        piExtensions: spec.piExtensions, // issue#43:VM 内同样只装清单放行的扩展
        piExtConfig: spec.piExtConfig, // issue#49:配置注入同样落 .agentdir(9p 映射 /work/.agentdir)
      });
      client = new RpcClient({
        cliPath: sandboxLauncherPath(),
        cwd,
        provider: "cospi",
        model: spec.alias,
        args: guestArgs,
        // issue#148 B路③:worker 票面给 daemon 回环 MCP 代理鉴权(mcp.json 里是 ${COSPI_MCP_TOKEN} 占位,不落明文)。
        env: { ...pickWorkerEnv(processEnvTyped()), COSPI_QS: JSON.stringify(sandboxSpec(this.sandbox, { hostTicketDir: cwd, timeoutMs: spec.timeoutMs, attribution, mcpToken: workerToken, piExtConfig: spec.piExtConfig })), COSPI_MCP_TOKEN: workerToken } as Record<string, string>,
      });
    } else {
      // issue#19/P0-5:每票 per-launch agent dir(物化最小技能/MCP 视图,计划段工具面只读)——
      // worker 不再指向全局 agent dir;执行体凭据=本派遣 worker 票面,不持 daemon.secret。
      const agentDir = this.sealedAgentDir(join(cwd, ".agentdir"), spec, workerToken);
      // issue#49:配置注入经白名单外显式单键下发(同 COSPI_ATTR,不进 pickWorkerEnv 扩面)。
      const withExtConfig = spec.piExtConfig && Object.keys(spec.piExtConfig).length > 0;
      client = new RpcClient({
        cliPath: piCliPath(),
        cwd,
        provider: "cospi",
        model: spec.alias,
        args: guestArgs,
        env: {
          ...pickWorkerEnv(processEnvTyped()),
          PI_CODING_AGENT_DIR: agentDir,
          COSPI_ATTR: attribution,
          COSPI_MCP_TOKEN: workerToken, // issue#148 B路③:回环 MCP 代理的 worker 票面(mcp.json 里是 ${COSPI_MCP_TOKEN} 占位)
          ...(withExtConfig ? { COSPI_PI_EXT_CONFIG: join(agentDir, PI_EXT_CONFIG_FILE) } : {}),
        } as Record<string, string>,
      });
    }
    this.running.set(spec.assignmentId, client);

    let tokensIn = 0;
    let tokensOut = 0;
    let finalText = "";
    let toolCalls = 0;
    const toolStarts = new Map<string, { seq: number; ts: number }>(); // toolCallId → (seq,起始时刻),sendCard toolTrace(issue#9 P2)
    let agentError: string | null = null;
    const unsubscribe = client.onEvent((event: JsonAgentSessionEvent) => {
      if (event.type === "tool_execution_start") {
        toolCalls++;
        toolStarts.set(event.toolCallId, { seq: toolCalls, ts: Date.now() });
        this.engine.emit("assignment.tool_started", `assignment:${spec.assignmentId}`, { tool: event.toolName, seq: toolCalls });
      }
      if (event.type === "tool_execution_end") {
        const s = toolStarts.get(event.toolCallId);
        toolStarts.delete(event.toolCallId);
        const durationMs = s ? Date.now() - s.ts : null; // 起点没见到=未知时长,不伪 0(结构化 toolTrace,issue#86 #4)
        const seq = s?.seq ?? ++toolCalls;
        this.engine.logTool(spec.assignmentId, seq, event.toolName, !event.isError, durationMs);
        this.engine.emit("assignment.tool_finished", `assignment:${spec.assignmentId}`, { tool: event.toolName, seq, ok: !event.isError, durationMs });
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        tokensIn += event.message.usage.input ?? 0;
        tokensOut += event.message.usage.output ?? 0;
        const texts = event.message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
        if (texts.length > 0) finalText = texts.join("\n");
        if (event.message.stopReason === "error") {
          // upstream failure surfaces as an errored assistant message, not a prompt rejection
          agentError = event.message.errorMessage ?? "assistant stopReason=error";
        }
      }
      // #135 G1 源端接流:kernel worker(pi)是唯一流式源——text_delta → 事件总线 output.delta
      // → 渠道面(ChannelManager.attachLiveOutputs)按派遣聚帧走 adapter.stream;无实时面/无源 → notify 整份投递。
      // #140:走 emitEphemeral(只过总线不落 domain_events)——一条长回答几百条 delta,逐条落库=写放大 + 刷爆审计证据面。
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta" && event.assistantMessageEvent.delta) {
        this.engine.emitEphemeral("output.delta", `assignment:${spec.assignmentId}`, {
          assignmentId: spec.assignmentId,
          ticketId: spec.ticketId,
          index: event.assistantMessageEvent.contentIndex,
          text: event.assistantMessageEvent.delta,
        });
      }
    });

    this.engine.markAssignmentStarted(spec.assignmentId, cwd, sessionDir, null);
    this.engine.emit("assignment.started", `assignment:${spec.assignmentId}`, { alias: spec.alias, cwd });

    try {
      await client.start();
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(
        () => reject(new Error(`worker timeout after ${Math.round(spec.timeoutMs / 1000)}s`)),
        spec.timeoutMs,
      );
      client.promptAndWait(prompt, undefined, spec.timeoutMs).then(() => resolve(), reject);
      try {
        await promise;
        if (agentError) {
          this.collectProducts(spec, cwd); // issue#202: 错误收口也采集(错误证据同入引用面)
          const err = turnError(agentError); // issue#86 #3:turn 错误进结果体 {kind,message},不再当"正常结束 0 字"
          this.engine.finishAssignment(spec.assignmentId, false, {
            error: err.message,
            errorKind: err.kind,
            result: finalText || undefined,
            tokensIn,
            tokensOut,
          });
        } else {
          // 成功即收口:脏改动全部提交到 cospi/<ticket> 分支;失败路径故意留脏供续跑/人工检查。
          this.collectProducts(spec, cwd); // issue#202: 先采集后 commitAll — commit 后 porcelain 为空 ⇒ 太迟采集=空转(采集面=改动面)
          if (spec.repo) {
            try {
              const oid = this.repoFs().commitAll(spec.ticketId, `cospi: ${spec.ticketId}`);
              if (oid) {
                this.engine.emit("assignment.worktree_committed", `assignment:${spec.assignmentId}`, {
                  repo: spec.repo,
                  branch: ticketBranch(spec.ticketId),
                  oid,
                });
              }
            } catch (e) {
              this.engine.emit("assignment.worktree_commit_failed", `assignment:${spec.assignmentId}`, {
                repo: spec.repo,
                error: String((e as Error).message ?? e),
              });
            }
          }
          this.engine.finishAssignment(spec.assignmentId, true, {
            result: finalText || "(no assistant text)",
            tokensIn,
            tokensOut,
            cost: 0,
          });
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      this.collectProducts(spec, cwd); // issue#202: 异常收口也采集(错误现场 = 审计依据, 不清零)
      const e = turnError(err); // issue#86 #3:类名(StreamProviderError 等)随错误进结果体
      this.engine.finishAssignment(spec.assignmentId, false, {
        error: e.message,
        errorKind: e.kind,
        result: finalText || undefined,
        tokensIn,
        tokensOut,
      });
    } finally {
      unsubscribe();
      await client.stop().catch(() => undefined);
      this.engine.emit("assignment.process_closed", `assignment:${spec.assignmentId}`, { toolCalls, tokensIn, tokensOut });
      this.running.delete(spec.assignmentId);
    }
  }
}

/** worker 环境白名单(issue#9 P3):其余一概不继承;PI_* 保留给 pi 自身配置。 */
const WORKER_ENV_ALLOW = new Set(["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "SHELL", "TERM", "USER", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]);

/**
 * 执行体环境最小供给(issue#9 P3 / issue#41):只给路径/locale/代理这类跑起来必需的东西,
 * 其余一律按掉——daemon 会把 env_kv 键值注入 process.env,全量继承等于把它们
 * 原样交给每个 worker 子进程(以及它 spawn 的任何命令)。
 *
 * 口径要认清:pi 的 RpcClient 内部 spawn 走 `{ ...process.env, ...opts.env }`,
 * 所以"只写白名单键"什么都没删——不在白名单的键必须显式给 undefined 才是真删除
 * (Node 组装子进程环境时跳过 undefined 值)。
 */
export function pickWorkerEnv(src: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = WORKER_ENV_ALLOW.has(k) || k.startsWith("PI_") ? v : undefined;
  }
  return out;
}
