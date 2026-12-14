/**
 * Bridges IM channels (registered by extension plugins) with the Router chat endpoint.
 * Inbound: plugin ingest -> POST /v1/chat (session = "<adapter>:<target>") -> reply back on the same thread.
 * Outbound: engine report for a ticket whose channel is "<adapter>:<target>" -> adapter.send
 * (deduped via the im_notify claim; a failed send releases the claim so a later event retries).
 * No adapters are built in: each transport is a self-contained extension (extensions/*.ts).
 */
export class ChannelManager {
    adapters = new Map();
    baseUrl;
    token; // 内部凭据(daemon.secret):/v1/chat 闸必开,ingest 必须携带(issue#9 P0)
    db;
    constructor(opts) {
        this.baseUrl = opts.baseUrl;
        this.db = opts.db;
        this.token = opts.token;
        // im_notify v3(中危#10):PK=(ticket_id,assignment_id)——dry-run 重跑=新派遣=第二份报告照发;同派遣重试不重发。
        try {
            const cols = this.db.prepare("PRAGMA table_info(im_notify)").all();
            if (cols.length && !cols.some((c) => c.name === "assignment_id"))
                this.db.exec("DROP TABLE im_notify");
        }
        catch { /* 表不存在 */ }
        this.db.exec(`CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, sent_ts TEXT, claim_ts TEXT, PRIMARY KEY(ticket_id, assignment_id))`);
        this.db.exec(`CREATE TABLE IF NOT EXISTS tool_history(assignment_id TEXT NOT NULL, seq INTEGER NOT NULL, tool TEXT NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER, ts TEXT NOT NULL)`);
    }
    register(adapter) {
        this.adapters.set(adapter.name, adapter);
    }
    /** Inbound IM message -> Router chat -> answer back to the same chat. identity=插件 resolveSender 的翻译结果。 */
    async ingest(adapterName, target, user, text, identity) {
        const adapter = this.adapters.get(adapterName);
        if (!adapter)
            return;
        const channel = `${adapterName}:${target}`;
        let reply;
        try {
            const res = await fetch(`${this.baseUrl}/chat`, {
                method: "POST",
                headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
                body: JSON.stringify({ message: text, session: channel, user, channel, ...(identity ? { identity } : {}) }),
            });
            const data = (await res.json());
            const errText = typeof data.error === "string" ? data.error : data.error ? JSON.stringify(data.error) : undefined;
            reply = data.reply ?? errText ?? `(网关无响应 ${res.status})`;
        }
        catch (e) {
            reply = `(对话通道故障: ${String(e)})`;
        }
        await adapter.send(target, reply).catch((e) => console.error(`channel ${adapterName} send:`, e));
    }
    /**
     * Task ticket progressed/finished on an IM surface (channel = "<adapter>:<target>").
     * At-least-once via im_notify claim: sent_ts NULL=在途占位,2 分钟未确认按崩溃遗留回收重发(宁重勿丢);
     * failed sends release the claim so a later event retries. 有 sendCard 发卡,否则纯文本零回归。
     * §33.5 输出侧隔离:群(kind=group)且非 public 票只发一句状态摘要,全文留在面板。
     */
    async notify(ticket, assignmentId = "-") {
        const sep = ticket.channel.indexOf(":");
        if (sep <= 0)
            return;
        const adapterName = ticket.channel.slice(0, sep);
        const adapter = this.adapters.get(adapterName);
        if (!adapter)
            return;
        const target = ticket.channel.slice(sep + 1);
        const kind = adapter.resolveTarget?.(target)?.kind ?? "dm";
        const redacted = kind === "group" && ticket.visibility !== "public";
        const text = redacted
            ? `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title} —已完成;完整报告见面板,群内公开需标 public`
            : `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title}\n${ticket.report ?? ""}`.trim();
        // 幂等=每(票,派遣)一次:同派遣重试不重发;sent_ts NULL=上次失败,交由 effects 退避重试节奏再试。
        const claim = this.db
            .prepare("INSERT OR IGNORE INTO im_notify(ticket_id,assignment_id,sent_ts,claim_ts) VALUES(?,?,NULL,?)")
            .run(ticket.id, assignmentId, new Date().toISOString());
        if (Number(claim.changes) === 0) {
            const row = this.db.prepare("SELECT sent_ts FROM im_notify WHERE ticket_id=? AND assignment_id=?").get(ticket.id, assignmentId);
            if (row?.sent_ts)
                return; // 已送达
        }
        const confirm = () => {
            this.db.prepare("UPDATE im_notify SET sent_ts=? WHERE ticket_id=? AND assignment_id=?").run(new Date().toISOString(), ticket.id, assignmentId);
        };
        try {
            if (adapter.sendCard) {
                const card = this.cardOf(ticket);
                if (redacted) {
                    // 群隔离(中危#10):progressLines 带 stage note(错误全文/人批问题)、toolTrace 带工具名——整卡降级单行摘要。
                    card.body = `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title} —已完成;完整报告见面板,群内公开需标 public`;
                    card.progressLines = [];
                    card.toolTrace = [];
                }
                await adapter.sendCard(target, card);
            }
            else {
                await adapter.send(target, text);
            }
            confirm();
        }
        catch (e) {
            this.db.prepare("DELETE FROM im_notify WHERE ticket_id=? AND assignment_id=?").run(ticket.id, assignmentId); // release
            throw e; // 抛给 effects 队列:退避重试(中危#10)——终态票报告不再永久丢失
        }
    }
    /** 卡片装配(issue#9 P2):stage.changed 要素齐备后这里零补查地拼 progressLines/toolTrace。 */
    cardOf(t) {
        const terminal = t.stage === "ready" || t.stage === "ended" || t.stage === "failed";
        const stages = this.db.prepare("SELECT stage, note FROM stage_history WHERE ticket_id=? ORDER BY rowid DESC LIMIT 5").all(t.id);
        const tools = this.db
            .prepare("SELECT tool, ok, duration_ms FROM tool_history WHERE assignment_id IN (SELECT id FROM assignment WHERE ticket_id=?) ORDER BY seq DESC LIMIT 8")
            .all(t.id);
        return {
            kind: t.stage === "failed" ? "error" : terminal ? "final" : "progress",
            body: t.report || t.brief || t.title,
            progressLines: stages.reverse().map((s) => `${s.stage}${s.note ? ": " + s.note : ""}`),
            toolTrace: tools.reverse().map((x) => `${x.ok ? "✓" : "✗"} ${x.tool} ${x.duration_ms}ms`),
            footer: `${t.id} · ${t.stage}${t.user ? " · " + t.user : ""}`,
        };
    }
}
