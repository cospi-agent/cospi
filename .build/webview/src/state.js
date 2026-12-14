import { toEvent } from "./events.js";
const ACTIVE_STAGES = ["open", "queued", "working"];
const REPORT_PREVIEW = 240;
/** Local calendar day boundary (ms since epoch) for "today" counters. */
function startOfToday() {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function isSameDay(iso, sinceMs) {
    const t = Date.parse(iso);
    return Number.isFinite(t) && t >= sinceMs;
}
export function buildState(engine, ticketId, budgets = [], scope) {
    const full = scope?.full ?? true;
    // §33.6 泄漏面:chat/降权主体只见本人票;跨 user 聚合(用量/趋势/事件)对其关闭——panel/admin/legacy 全量。
    const tickets = full
        ? engine.listTickets()
        : engine.listTickets(undefined, scope.user); // 过滤下推 SQL(低危#10):不再被别人的 100 条挤掉
    const listed = new Set(tickets.map((t) => t.id));
    const allDurations = engine.stageDurations();
    const stageDurations = allDurations.filter((r) => listed.has(r.ticket_id));
    const stepsByTicket = new Map();
    for (const r of allDurations) {
        if (!listed.has(r.ticket_id))
            continue;
        const list = stepsByTicket.get(r.ticket_id);
        if (list)
            list.push({ stage: r.stage, ms: r.ms });
        else
            stepsByTicket.set(r.ticket_id, [{ stage: r.stage, ms: r.ms }]);
    }
    const usageByTicket = new Map();
    const usageRows = engine.db
        .prepare(`SELECT ticket, COUNT(*) AS calls, COALESCE(SUM(tokens_in),0) AS tokens_in,
        COALESCE(SUM(tokens_out),0) AS tokens_out, COALESCE(SUM(cost),0) AS cost
       FROM usage_ledger WHERE ticket IS NOT NULL GROUP BY ticket`)
        .all();
    for (const r of usageRows) {
        usageByTicket.set(r.ticket, { calls: r.calls, tokens_in: r.tokens_in, tokens_out: r.tokens_out, cost: r.cost });
    }
    const views = tickets.map((t) => {
        const steps = stepsByTicket.get(t.id) ?? [];
        let total = 0;
        let sawSpan = false;
        for (const s of steps) {
            if (s.ms !== null) {
                total += s.ms;
                sawSpan = true;
            }
        }
        const report = t.report ?? "";
        return {
            id: t.id,
            stage: t.stage,
            title: t.title,
            user: t.user,
            channel: t.channel,
            alias: t.model_alias,
            env_tier: t.env_tier,
            exec_hint: t.exec_hint,
            created_ts: t.created_ts,
            updated_ts: t.updated_ts,
            report_preview: report.length > REPORT_PREVIEW ? `${report.slice(0, REPORT_PREVIEW)}…` : report,
            report_length: report.length,
            total_ms: sawSpan ? total : null,
            steps,
            usage: usageByTicket.get(t.id) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 },
        };
    });
    const usageSummary0 = engine.usageSummary();
    const usageSummary = full ? usageSummary0 : usageSummary0.filter((g) => g.user === scope.user);
    const today = startOfToday();
    let calls = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let cost = 0;
    let costExternal = 0;
    for (const g of usageSummary) {
        calls += g.calls;
        tokensIn += g.tokens_in;
        tokensOut += g.tokens_out;
        cost += g.cost;
        if (g.basis === "reported_external")
            costExternal += g.cost;
    }
    const recentRows = engine.db
        .prepare("SELECT id, ts, type, subject, data FROM domain_events ORDER BY id DESC LIMIT 50")
        .all().filter((r) => full || (r.subject !== null && r.subject.startsWith("ticket:") && listed.has(r.subject.slice(7))));
    let detail;
    if (ticketId !== undefined && ticketId !== "") {
        const show = engine.ticketShow(ticketId);
        const ownerOk = full || (show.ticket !== null && show.ticket !== undefined && (show.ticket.user === scope.user || show.ticket.person === scope.user));
        if (show.ticket && ownerOk)
            detail = { ...show, ticket: show.ticket };
    }
    // 近 7 日(含今日)逐日成本;本地日界,与水位同一时间语义
    const trendAll = engine.budgetTrend(new Date(today - 6 * 86_400_000).toISOString());
    const trend = full ? trendAll : trendAll.filter((r) => r.user === scope.user);
    return {
        generated_ts: new Date().toISOString(),
        stats: {
            tickets: views.length,
            active: views.filter((t) => ACTIVE_STAGES.includes(t.stage)).length,
            done_today: views.filter((t) => (t.stage === "ready" || t.stage === "ended") && isSameDay(t.updated_ts, today)).length,
            failed: views.filter((t) => t.stage === "failed" && isSameDay(t.updated_ts, today)).length,
            calls,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            cost,
            cost_external: costExternal,
        },
        tickets: views,
        stageDurations,
        usageSummary,
        recentEvents: recentRows.reverse().map(toEvent),
        budgets: full ? budgets : budgets.filter((b) => b.user === scope.user),
        budgetTrend: trend,
        ...(full ? { triggers: engine.listTriggers(20).map(({ id, ts, source, kind, status, verdict_by, verdict, ticket_id }) => ({ id, ts, source, kind, status, verdict_by, verdict, ticket_id })) } : { triggers: [] }),
        ...(detail ? { detail } : {}),
    };
}
