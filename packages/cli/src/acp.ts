// issue#67:cospi acp——ACP v1 stdio 薄 channel 适配器(console/webapp 同型语义):
// 只做协议翻译与消息收发——不私调模型、不存会话历史、不做权限判定;历史/权限/脱敏/计量全走
// 本机 daemon /v1/chat 与既有治理面。stdout 只输出单行 \n 分隔的 JSON-RPC 2.0;日志一律 stderr。
// 安全红线(fail-closed):仅本机回环 daemon;未配 person 降权;出口文本/错误脱敏(含 daemon.secret);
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
  /** 同会话 prompt 串行保序;取消不进队列(即刻生效)。 */
  queue: Promise<void>;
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

/** 内联文本抽取:仅 text 与内联 resource.text;resource_link / 未内联 file:// 一律不读取(红线4)。 */
function extractText(prompt: unknown, log: (m: string) => void): string {
  const parts: unknown[] = Array.isArray(prompt) ? prompt : [];
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null) continue;
    if ("type" in part && part.type === "text" && "text" in part && typeof part.text === "string") {
      out.push(part.text);
      continue;
    }
    const resource: unknown = "resource" in part ? part.resource : undefined;
    if ("type" in part && part.type === "resource" && typeof resource === "object" && resource !== null) {
      if ("text" in resource && typeof resource.text === "string") {
        out.push(resource.text);
        continue;
      }
    }
    const uri =
      "uri" in part && typeof part.uri === "string"
        ? part.uri
        : typeof resource === "object" && resource !== null && "uri" in resource && typeof resource.uri === "string"
          ? resource.uri
          : "";
    if (uri) log(`acp: 忽略未内联资源引用(不自动读本地文件): ${uri}`);
  }
  return out.join("\n");
}


export async function cmdAcp(flags: Record<string, string>, stateDir: string, port: number | null): Promise<void> {
  const log = (m: string): void => void process.stderr.write(`${m}\n`);
  let base: string;
  try {
    base = daemonBase(port);
  } catch (e) {
    log(`acp: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    return;
  }
  // §49 凭据:COSPI_TOKEN 优先,否则本机 daemon.secret(与 CLI 同源);缺失按空串(鉴权闸 401 面上可见)。
  let token = process.env.COSPI_TOKEN ?? "";
  if (!token) {
    try {
      token = readFileSync(join(stateDir, "daemon.secret"), "utf8").trim();
    } catch {
      /* 无本地凭据 */
    }
  }
  const pkg: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
  const agentVersion = typeof pkg === "object" && pkg !== null && "version" in pkg && typeof pkg.version === "string" ? pkg.version : "0";
  // 主体隔离(红线2):person/user/channel 只来自启动配置;客户端消息里的一切自报身份一概不采信,
  // 未配 person 即降权(daemon 端只看 public)。
  const user = flags.user ?? (process.env.COSPI_ACP_USER || "acp");
  const channel = flags.channel ?? (process.env.COSPI_ACP_CHANNEL || "acp");
  const person = flags.person ?? (process.env.COSPI_ACP_PERSON || undefined);

  const send = (msg: unknown): void => void process.stdout.write(`${JSON.stringify(msg)}\n`);
  const reply = (id: unknown, result: unknown): void => send({ jsonrpc: "2.0", id, result });
  // 出口脱敏(红线3):错误消息同样过脱敏(已知凭据=token,兜底特征规则拦 sk-/ghp_ 等)。
  const replyErr = (id: unknown, code: number, message: string): void =>
    send({ jsonrpc: "2.0", id, error: { code, message: redactSecrets(message, [token]).text } });

  const sessions = new Map<string, AcpSession>();
  /** JSON-RPC 请求 id → 会话($/cancel_request 按 id 定位在途 prompt)。 */
  const reqSession = new Map<string, AcpSession>();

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
      const raw: unknown = await res.json().catch(() => ({}));
      const daemonError = typeof raw === "object" && raw !== null && "error" in raw && typeof raw.error === "string" ? raw.error : undefined;
      if (!res.ok) throw new Error(daemonError ?? `chat ${res.status}`);
      const replyText = typeof raw === "object" && raw !== null && "reply" in raw && typeof raw.reply === "string" ? raw.reply : "";
      // 出口脱敏(红线3):回复文本打码后才回客户端。
      const safe = redactSecrets(replyText, [token]).text;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: s.id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: safe } } } });
    } finally {
      s.inflight = undefined;
    }
  };

  /** 真实取消:①中止在途 HTTP;②通知 daemon 取消关联在途工单(daemon 侧同步中断,不只断客户端连接)。 */
  const cancelSession = (s: AcpSession | undefined): void => {
    if (!s?.inflight) return;
    s.inflight.abort();
    void fetch(`${base}/v1/chat/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ session: s.id, user }),
    }).catch((e) => log(`acp: cancel 通知失败: ${String(e).slice(0, 80)}`));
  };

  const runPrompt = (id: unknown, s: AcpSession, params: Record<string, unknown> | undefined): Promise<void> =>
    (async () => {
      if (id !== undefined) reqSession.set(String(id), s);
      try {
        // 防环(红线4):hop_count 透传并递增(非法值一并 fail-closed),超限 refusal,不打 daemon。
        const cospi: unknown = params?.cospi;
        const nestedHop: unknown = typeof cospi === "object" && cospi !== null && "hop_count" in cospi ? cospi.hop_count : undefined;
        const rawHop: unknown = params?.hop_count ?? nestedHop;
        const hopOk = rawHop === undefined || (typeof rawHop === "number" && Number.isInteger(rawHop) && rawHop >= 0);
        const hop = (typeof rawHop === "number" ? rawHop : 0) + 1;
        if (!hopOk || hop > Number(process.env.COSPI_MAX_HOPS ?? "3")) {
          reply(id, { stopReason: "refusal" });
          return;
        }
        const text = extractText(params?.prompt, log);
        if (!text) {
          replyErr(id, -32602, "prompt 无可消费文本(仅接受 text 与内联 resource.text)");
          return;
        }
        try {
          await chatOnce(s, text, hop);
          reply(id, { stopReason: "end_turn" });
        } catch (e) {
          // fetch 中止是取消语义的唯一正常出口(fail-closed:其余错误如实上报)
          const aborted = typeof e === "object" && e !== null && "name" in e && e.name === "AbortError";
          if (aborted) reply(id, { stopReason: "cancelled" });
          else replyErr(id, -32603, e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (id !== undefined) reqSession.delete(String(id));
      }
    })();

  const onLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> } | undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) msg = parsed;
    } catch {
      log("acp: 忽略坏 JSON 行(stdout 保持零杂音)");
      return;
    }
    const { id, method, params } = msg ?? {};
    try {
      switch (method) {
        case "initialize": {
          const asked = Number(params?.protocolVersion ?? 1);
          reply(id, {
            protocolVersion: PROTOCOL_VERSION, // 版本协商:1→1、99→1(答复面恒为 v1)
            agentInfo: { name: "cospi", version: agentVersion },
            agentCapabilities: { loadSession: false, promptCapabilities: { embeddedContext: true }, sessionCapabilities: { close: true } },
          });
          log(`acp: initialize(客户端协议 ${asked} → 应答 1)`);
          break;
        }
        case "session/new": {
          const s: AcpSession = { id: randomUUID(), closed: false, queue: Promise.resolve() };
          sessions.set(s.id, s);
          reply(id, { sessionId: s.id });
          break;
        }
        case "session/prompt": {
          const s = sessions.get(String(params?.sessionId ?? ""));
          if (!s || s.closed) {
            replyErr(id, -32602, s ? "session closed" : "unknown session");
            break;
          }
          s.queue = s.queue.then(() => runPrompt(id, s, params)); // 不阻塞读循环:取消消息必须即刻可达
          break;
        }
        case "session/cancel": {
          // ACP 通知:{sessionId} —— 取消该会话在途 prompt。
          cancelSession(typeof params?.sessionId === "string" ? sessions.get(params.sessionId) : undefined);
          if (id !== undefined) reply(id, {});
          break;
        }
        case "$/cancel_request": {
          // JSON-RPC 2.0 标准取消:{id} —— 按请求 id 定位在途 prompt。
          cancelSession(params?.id === undefined ? undefined : reqSession.get(String(params.id)));
          if (id !== undefined) reply(id, {});
          break;
        }
        case "session/close": {
          const s = sessions.get(String(params?.sessionId ?? ""));
          if (!s) {
            replyErr(id, -32602, "unknown session");
            break;
          }
          cancelSession(s); // 取消该会话在途工作
          s.closed = true;
          sessions.delete(s.id); // 清理本地会话句柄;进程不退出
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
  rl.on("line", onLine);
}
