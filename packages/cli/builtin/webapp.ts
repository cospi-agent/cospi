import type { ServerResponse } from "node:http";
import { principalOf } from "@cospi/plugin";
import type { ChannelCard, PluginApi } from "@cospi/plugin";

interface WebappConfig {
  /** 审计归属用户名(默认 webuser;渠道固定为 `web:<session>`) */
  user?: string;
}

const SESSION_RE = /^[\w.-]{1,64}$/;

/**
 * 默认 webapp 渠道:控制页即渠道,走的是和 QQ/飞书完全相同的标准面——
 * 入站 api.channel ingest(→ Router 对话,工单渠道 `web:<session>`,归属 webuser),
 * 出站 send() → 该 session 的 SSE 流(对话回复与 im_notify 任务报告同一通道)。
 * api.http 只为 web 提供两条自有路由(SSE 事件流 + 入站 POST),协议细节不出插件。
 *
 * SSE 帧协议:`hello`(可带当前 live 卡)/ `message`(纯文本)/ `card.replace`(live 卡更新帧,整卡替换)。
 * live 卡(issue#86 #1):仅整卡、无流式传输面——同 (target, sessionKey) 的后续卡是同一张 live 卡的
 * 更新帧(upsert);worker 报告(issue#86 #2)带 sessionKey 归属时并入该 live 卡,无归属退回独立卡。
 */
export default function setup(api: PluginApi, config: WebappConfig): void {
  const user = config.user ?? "webuser";
  const subs = new Map<string, Set<ServerResponse>>();
  const live = new Map<string, ChannelCard>(); // sessionKey(`web:<session>`)→ live 卡(issue#86 #1)

  const pub = (target: string, obj: Record<string, unknown>): void => {
    for (const res of subs.get(target) ?? []) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  const ingest = api.channel({
    name: "web",
    send: async (target, text) => {
      pub(target, { kind: "message", text });
    },
    // live 卡更新帧(issue#86 #1):同 (target, sessionKey) 后续卡=整卡替换(upsert),渲染自理。
    sendCard: async (target, card) => {
      live.set(card.sessionKey ?? `web:${target}`, card);
      pub(target, { kind: "card.replace", card });
    },
    // worker 报告并入会话 live 卡(issue#86 #2):报告也是 Event;无归属退回独立卡(不加帧,既有行为)。
    onWorkerReport: (ev) => {
      const target = ev.sessionKey.startsWith("web:") ? ev.sessionKey.slice(4) : "";
      if (!target) return;
      const cur = live.get(ev.sessionKey);
      const card: ChannelCard = {
        ...(cur ?? {}),
        kind: ev.ok ? "final" : "error",
        body: ev.ok ? ev.body || (cur?.body ?? "") : `执行出错(${ev.error?.kind ?? "turn_error"}): ${ev.error?.message ?? ev.body}`,
        sessionKey: ev.sessionKey,
        ...(ev.error ? { error: ev.error } : {}),
      };
      if (cur && JSON.stringify(cur) === JSON.stringify(card)) return; // 同帧不重发
      live.set(ev.sessionKey, card);
      pub(target, { kind: "card.replace", card });
    },
    // 会话即身份源(§33.4):面板 session → webapp provider;person 映射归中心 identity 表。
    resolveSender: (e) => ({ provider: "webapp", external_id: e.target }),
    resolveTarget: (t) => ({ kind: "dm", id: t }),
    capabilities: ["dm"],
  });

  const json = (res: ServerResponse, status: number, obj: Record<string, unknown>): true => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
    return true;
  };

  api.http({
    method: "GET",
    path: "events",
    handler: (req, res, url) => {
      const target = url.searchParams.get("session") ?? "";
      if (!SESSION_RE.test(target)) return json(res, 400, { error: "session required ([\\w.-]{1,64})" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const card = live.get(`web:${target}`);
      res.write(`data: ${JSON.stringify({ kind: "hello", target, ...(card ? { card } : {}) })}\n\n`); // 断线重连:当前 live 卡随 hello 补齐
      let set = subs.get(target);
      if (!set) subs.set(target, (set = new Set()));
      set.add(res);
      const ka = setInterval(() => res.write(": ka\n\n"), 20_000);
      req.on("close", () => {
        clearInterval(ka);
        set.delete(res);
        if (set.size === 0) subs.delete(target);
      });
      return true;
    },
  });

  api.http({
    method: "POST",
    path: "inbound",
    handler: async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let body: { session?: unknown; text?: unknown };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return json(res, 400, { error: "json body required" });
      }
      const session = typeof body.session === "string" ? body.session : "";
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!SESSION_RE.test(session) || !text) return json(res, 400, { error: "session + text required" });
      json(res, 202, { accepted: true });
      // 回复与任务报告都经 send() 落回该 session 的 SSE,这里不阻塞等 Router
      // M9:登录过具名票的浏览器以票面身份归因(验证值);未登录/legacy 维持配置声明值
      void ingest({ target: session, user: principalOf(req)?.user ?? user, text }).catch((e) => console.error("webapp ingest:", e));
      return true;
    },
  });

  api.onStop(() => {
    for (const set of subs.values()) for (const res of set) res.end();
    subs.clear();
    live.clear();
  });
  api.log(`web channel up: GET /v1/plugin/webapp/events?session=<id> · POST /v1/plugin/webapp/inbound {session,text}`);
}

export function provides(): { kind: string; adapter: string } {
  return { kind: "channel", adapter: "web" };
}
