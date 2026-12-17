import { randomUUID } from "node:crypto";
import { Agent } from "@mastra/core/agent";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ModelMessage } from "ai";
import type { Db, Engine } from "@cospi/core";
import { RouterStore, type RouterMessage } from "./store.ts";
import { createRouterTools, type ExecToolBus, type ToolAuditEntry } from "./tools.ts";

const INSTRUCTIONS = `You are cospi Router, the front desk of a personal agent system.

Rules:
- You NEVER execute work yourself. Any request to do work (write code, modify files, analyze, research) goes through submit_task; a worker runs it in the background.
- Questions about tasks/usage (status, history) → answer from task_status tool results.
- Questions about hosted projects (what a repo does, module responsibilities, "哪个项目做过 X") → wiki_search; answer from hits when the wiki covers it, only submit_task for real work.
- After submit_task, reply with the ticket id and one line about what happens next.
- Reply in the user's language (usually Chinese). Be terse. No pleasantries.`;

/** Appended only when worker-type plugins registered exec providers (remote_exec exists). */
const EXEC_RULES = `
- Cheap self-contained computation (math, data crunching, transforms, one-off scripted checks) → remote_exec (sandboxed JS, no worker). Never submit_task for those.`;

export interface ChatContext {
  session: string;
  user: string;
  channel: string;
  /** M14 委托人(identity 表解析命中时才有;派生票落 ticket.person)。同时是会话/工具面的隔离主体(§33.5)。 */
  person?: string;
  /** issue#87 A2 关联键:本回合归属的回合或触发 ID(可信调用方给,如 triage 给源队列 ID);缺省自动生成回合 ID。 */
  ref?: string;
}

export interface ChatReply {
  session: string;
  reply: string;
  tickets: string[];
  toolCalls: ToolAuditEntry[];
  /** issue#87 A2:本回合关联键——每笔网关调用按它入 usage_ledger.turn_ref,对账「调用↔回合」。 */
  turn: string;
}

export interface RouterOptions {
  engine: Engine;
  db: Db;
  /** Gateway base, e.g. http://127.0.0.1:3470/v1 — router model calls go through our own gw, metered like everything else. */
  gwBaseUrl: string;
  alias?: string;
  maxSteps?: number;
  historyLimit?: number;
  /** exec providers registered by worker-type ext plugins; remote_exec tool appears only when non-empty */
  execs?: ExecToolBus;
  /** 内部凭据(daemon.secret):Router 模型调用走自家网关,闸必开后必须携带(§49)。 */
  apiKey?: string;
}

/**
 * 长会话防膨胀:最近 keep 条逐字保留,更早的折成一条确定性摘要(角色+前 60 字)。
 * 零模型调用、零 token 成本;窗口(historyLimit)放大到 60 后 prompt 规模仍有硬上界。
 */
export function foldHistory(hist: { role: "user" | "assistant"; content: string }[], keep: number): ModelMessage[] {
  const raw = (m: { role: "user" | "assistant"; content: string }): ModelMessage => ({ role: m.role, content: m.content });
  if (hist.length <= keep) return hist.map(raw);
  const lines = hist.slice(0, hist.length - keep).map((m) => `${m.role === "user" ? "用户" : "助手"}: ${m.content.replace(/\s+/g, " ").slice(0, 60)}`);
  let digest = lines.join("\n");
  if (digest.length > 1400) digest = "…" + digest.slice(-1400); // 保近舍远
  return [{ role: "user", content: `【 conversation digest, earlier turns folded 】\n${digest}` }, ...hist.slice(-keep).map(raw)];
}

export class Router {
  private store: RouterStore;
  private opts: RouterOptions;

  constructor(opts: RouterOptions) {
    this.opts = opts;
    this.store = new RouterStore(opts.db);
  }

  history(person: string | undefined, session: string): RouterMessage[] {
    return this.store.history(person, session, this.opts.historyLimit ?? 30);
  }

  async chat(ctx: ChatContext, text: string, signal?: AbortSignal): Promise<ChatReply> {
    const alias = this.opts.alias ?? "router";
    const turn = ctx.ref ?? `trn_${randomUUID().slice(0, 8)}`;
    // issue#87 A2:可信路径自证归属——每笔网关调用的回包带 x-gw-request-id,当场把
    // 「回合/触发 ↔ 网关请求 ID」映射落账(不借自报 header;无票调用同样入键,查无账行=未关联)。
    const linkFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const gw = res.headers.get("x-gw-request-id");
      if (gw) this.opts.engine.linkTurnRef(gw, turn);
      return res;
    };
    const provider = createOpenAICompatible({
      name: "cospi-gw",
      baseURL: this.opts.gwBaseUrl,
      apiKey: this.opts.apiKey ?? "cospi-router",
      headers: {
        "x-mastrap-attribution": JSON.stringify({ user: ctx.user, channel: ctx.channel, purpose: "router" }),
      },
      fetch: linkFetch,
    });
    const audit: ToolAuditEntry[] = [];
    // wiki 目录盘点直接进 instructions:"有哪些托管项目"零 token 直答,也省掉盘点型 wiki_search。
    // 盘点按主体收窄(§33.5 对等隔离):与 wiki_search 同一可见性谓词,未认领主体只见 public。
    const inv = this.opts.engine.wiki.tree({ person: ctx.person });
    const inventory = inv.length > 0 ? `\nHosted project wikis already generated (answer directly from this list, no search needed for the mere count/roster): ${inv.map((r) => `${r.repo} (${r.pages.length} pages)`).join(", ")}.` : "";
    const agent = new Agent({
      id: "cospi-router",
      name: "cospi-router",
      instructions: (this.opts.execs && this.opts.execs.list().length > 0 ? INSTRUCTIONS + EXEC_RULES : INSTRUCTIONS) + inventory,
      model: provider(alias),
      tools: createRouterTools(this.opts.engine, ctx.user, ctx.channel, audit, this.opts.execs, ctx.person),
    });
    const messages: ModelMessage[] = [
      ...foldHistory(this.store.history(ctx.person, ctx.session, this.opts.historyLimit ?? 60), 12),
      { role: "user", content: text },
    ];
    const res = await agent.generate(messages, {
      abortSignal: signal,
      maxSteps: this.opts.maxSteps ?? 8,
      modelSettings: { temperature: 0.2, maxOutputTokens: 1024 },
    });
    this.store.append(ctx.person, ctx.session, "user", text);
    this.store.append(ctx.person, ctx.session, "assistant", res.text);
    return {
      session: ctx.session,
      reply: res.text,
      tickets: audit
        .filter((a) => a.tool === "submit_task")
        .map((a) => {
          const r: unknown = a.result;
          return r && typeof r === "object" && "ticket_id" in r && typeof r.ticket_id === "string" ? r.ticket_id : "";
        }),
      toolCalls: audit,
      turn,
    };
  }
}
