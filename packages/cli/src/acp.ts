// issue#67:cospi acp——ACP v1 stdio 薄 channel 适配器(console/webapp 同型语义):
// 只做协议翻译与消息收发——不私调模型、不存会话历史、不做权限判定;历史/权限/脱敏/计量全走
// 本机 daemon /v1/chat 与既有治理面(channel=acp)。stdout 只输出单行 \n 分隔的 JSON-RPC 2.0;
// 日志一律 stderr。安全红线(fail-closed):仅本机回环 daemon;未配 person 降权;出口文本脱敏;
// 只消费内联 resource.text(file:// 不读取);hop_count 透传递增,超限 refusal(防环)。
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { redactSecrets } from "@cospi/core";

const PROTOCOL_VERSION = 1;

interface AcpSession {
  id: string;
  closed: boolean;
  inflight?: AbortController;
}

function hopLimit(): number {
  return Number(process.env.COSPI_MAX_HOPS ?? "3");
}

/** 仅本机回环:远端地址 fail-closed 拒绝(红线1)。 */
function daemonBase(port: number | null): string {
  const raw = process.env.COSPI_URL ?? (port ? `http://127.0.0.1:${port}` : "");
  if (!raw) throw new Error("无 daemon 地址:缺 COSPI_URL 且 gw.json 无 port");
  const u = new URL(raw);
  const h = u.hostname;
  if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "[::1]") {
    throw new Error(`cospi acp 仅允许本机回环 daemon,拒绝远端地址: ${raw}`);
  }
  return u.origin;
}

function textOf(part: unknown): string | null {
  if (typeof part !== "object" || part === null || !("type" in part)) return null;
  if (part.type === "text" && "text" in part && typeof part.text === "string") return part.text;
  if (part.type === "resource" && "resource" in part) {
    const r = part.resource;
    if (typeof r === "object" && r !== null && "text" in r && typeof r.text === "string") return r.text;
  }
  return null;
}

function uriOf(part: unknown): string {
  if (typeof part !== "object" || part === null) return "";
  if ("uri" in part && typeof part.uri === "string") return part.uri;
  if ("resource" in part) {
    const r = part.resource;
    if (typeof r === "object" && r !== null && "uri" in r && typeof r.uri === "string") return r.uri;
  }
  return "";
}

/** 内联文本抽取:仅 text 与内联 resource.text;resource_link / file:// 一律不读取(红线4)。 */
function extractText(prompt: unknown, log: (m: string) => void): string {
  if (!Array.isArray(prompt)) return "";
  const out: string[] = [];
  for (const part of prompt) {
    const t = textOf(part);
    if (t !== null) out.push(t);
    else {
      const uri = uriOf(part);
      if (uri) log(`acp: 忽略未内联资源引用(不自动读本地文件): ${uri}`);
    }
  }
  return out.join("\n");
}

export async function cmdAcp(flags: Record<string, string>, stateDir: string, port: number | null): Promise<void> {
  const log = (m: string): void => void process.stderr.write(`${m}\n`);
  const base = daemonBase(port);
  const token = process.env.COSPI_TOKEN ?? readFileSync(join(stateDir, "daemon.secret"), "utf8").trim();
  // 主体隔离(红线2):person 仅允许显式配置;缺省不带 person(降权走公开面),客户端参数无从伪造。
  const user = flags.user ?? process.env.COSPI_ACP_USER ?? "acp";
  const channel = flags.channel ?? process.env.COSPI_ACP_CHANNEL ?? "acp";
  const person = flags.person ?? process.env.COSPI_ACP_PERSON;
  const version = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version?: string };

  const send = (msg: unknown): void => void process.stdout.write(`${JSON.stringify(msg)}\n`);
  const reply = (id: unknown, result: unknown): void => send({ jsonrpc: "2.0", id, result });
  const replyErr = (id: unknown, code: number, message: string): void =>
    send({ jsonrpc: "2.0", id, error: { code, message: redactSecrets(message).text } });
  const notify = (method: string, params: unknown): void => send({ jsonrpc: "2.0", method, params });

  const sessions = new Map<string, AcpSession>();

  const chatOnce = async (s: AcpSession, message: string, hop: number): Promise<void> => {
    const ctrl = new AbortController();
    s.inflight = ctrl;
    try {
      const res = await fetch(`${base}/v1/chat`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ message, session: s.id, user, channel, ...(person ? { person } : {}), hop_count: hop, origin_node: "acp" }),
        signal: ctrl.signal,
      });
      const body = (await res.json().catch(() => ({}))) as { reply?: string; error?: string };
      if (!res.ok) throw new Error(body.error ?? `chat ${res.status}`);
      // 出口脱敏(红线3):回复文本打码后才回客户端。
      const safe = redactSecrets(String(body.reply ?? "")).text;
      notify("session/update", { sessionId: s.id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: safe } } });
    } finally {
      s.inflight = undefined;
    }
  };

  // 每消息独立派发(不阻塞读循环):prompt 在途时 cancel/close 照常进入。
  const handle = async (msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> }): Promise<void> => {
    const { id, method, params } = msg;
    try {
      switch (method) {
        case "initialize": {
          const asked = Number(params?.protocolVersion ?? 1);
          reply(id, {
            protocolVersion: PROTOCOL_VERSION, // 版本协商:1→1、99→1(答复面恒为 v1)
            agentInfo: { name: "cospi", version: version.version ?? "0" },
            agentCapabilities: { loadSession: false, promptCapabilities: { embeddedContext: true }, sessionCapabilities: { close: true } },
          });
          log(`acp: initialize(客户端协议 ${asked} → 应答 1)`);
          break;
        }
        case "session/new": {
          const s: AcpSession = { id: randomUUID(), closed: false };
          sessions.set(s.id, s);
          reply(id, { sessionId: s.id });
          break;
        }
        case "session/prompt": {
          const s = sessions.get(String(params?.sessionId ?? ""));
          if (!s || s.closed) {
            replyErr(id, -32602, "unknown session");
            break;
          }
          // 防环(红线4):hop_count 透传并递增,超限 refusal。
          const cospiMeta = params?.cospi;
          const hopBase = typeof params?.hop_count === "number" ? params.hop_count : (typeof cospiMeta === "object" && cospiMeta !== null && "hop_count" in cospiMeta && typeof cospiMeta.hop_count === "number" ? cospiMeta.hop_count : 0);
          const hop = Number(hopBase) + 1;
          if (hop > hopLimit()) {
            reply(id, { stopReason: "refusal" });
            break;
          }
          const text = extractText(params?.prompt, log);
          if (!text) {
            replyErr(id, -32602, "prompt 无可消费文本(仅接受 text 与内联 resource.text)");
            break;
          }
          try {
            await chatOnce(s, text, hop);
            reply(id, { stopReason: "end_turn" });
          } catch (e) {
            const aborted = typeof e === "object" && e !== null && "name" in e && e.name === "AbortError";
            if (aborted) reply(id, { stopReason: "cancelled" });
            else replyErr(id, -32603, e instanceof Error ? e.message : String(e));
          }
          break;
        }
        case "session/cancel":
        case "$/cancel_request": {
          const target = typeof params?.sessionId === "string" ? sessions.get(params.sessionId) : [...sessions.values()].find((x) => x.inflight);
          if (target?.inflight) {
            // 真实取消:本地中断 + 通知 daemon 取消关联在途工作(不只是断客户端连接)。
            target.inflight.abort();
            void fetch(`${base}/v1/chat/cancel`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify({ session: target.id, user }),
            }).catch((e) => log(`acp: cancel 通知失败: ${String(e).slice(0, 80)}`));
          }
          if (id !== undefined) reply(id, {});
          break;
        }
        case "session/close": {
          const s = sessions.get(String(params?.sessionId ?? ""));
          if (!s) {
            replyErr(id, -32602, "unknown session");
            break;
          }
          s.inflight?.abort();
          s.closed = true; // 句柄关闭但进程不退出
          reply(id, {});
          break;
        }
        default:
          if (id !== undefined) replyErr(id, -32601, `method not found: ${String(method)}`);
      }
    } catch (e) {
      if (id !== undefined) replyErr(id, -32603, e instanceof Error ? e.message : String(e));
      else log(`acp: ${String(e).slice(0, 120)}`);
    }
  };

  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      log("acp: 忽略坏 JSON 行(stdout 保持零杂音)");
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) {
      log("acp: 忽略非对象 JSON 行");
      continue;
    }
    const msg = parsed as { id?: unknown; method?: unknown; params?: Record<string, unknown> }; // JSON-RPC 信封(wire 型)
    void handle(msg);
  }
}
