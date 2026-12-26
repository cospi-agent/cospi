import * as React from "react";
import {
  fetchOtlpConfig,
  fetchOtlpStatus,
  fetchSearch,
  fetchUsageCompare,
  fetchUsageRecon,
  fmtCost,
  fmtDuration,
  fmtTime,
  fmtTokens,
  saveOtlpConfig,
  STAGE_LABEL,
  type BudgetTrendRow,
  type OtlpConfigView,
  type OtlpStatusView,
  type OtlpStreamStatus,
  type ReconView,
  type SearchView,
  type Stage,
  type StageDurationRow,
  type UsageCompareView,
  type UsageFig,
} from "@/api";
import { type ViewerRequest } from "./components/detail-dialog";
import { Term } from "@/components/term";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

// ---------- issue#87 A5:OTLP 出库配置面(endpoint + 三流独立开关 + 各自游标/发送状态) ----------

const STREAM_LABEL: Record<string, string> = { traces: "traces(链路)", metrics: "metrics(指标)", logs: "logs(日志)" };

function StreamCard({ name, s }: { name: string; s: OtlpStreamStatus }): React.ReactElement {
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="flex items-center justify-between text-sm">
          <span>{STREAM_LABEL[name] ?? name}</span>
          <Badge variant={s.enabled ? "outline" : "secondary"}>{s.enabled ? "开启" : "关闭"}</Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-1 p-4 pt-0 text-xs text-muted-foreground">
        <div>
          <Term id="otlp-cursor" />:{s.cursor === null ? "—(累计口径无游标)" : s.cursor}
          {s.pending === null ? "" : ` · 待出库 ${s.pending}`}
        </div>
        <div>失败计数:{s.failures}</div>
        <div>最近成功:{s.last_success ? fmtTime(s.last_success) : "—"}</div>
        <div>最近结果:{s.result ?? "—"}</div>
        {s.last_error ? <div className="break-words text-destructive">最近失败:{s.last_error}</div> : null}
      </CardContent>
    </Card>
  );
}

export function OtlpPanel(): React.ReactElement {
  const [cfg, setCfg] = React.useState<OtlpConfigView | null>(null);
  const [status, setStatus] = React.useState<OtlpStatusView | null>(null);
  const [msg, setMsg] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [draft, setDraft] = React.useState({ endpoint: "", enabled: true, traces: true, metrics: true, logs: true, interval_s: 60, service_name: "cospi" });

  const load = React.useCallback(() => {
    fetchOtlpConfig()
      .then((c) => {
        setCfg(c);
        if (c.config) {
          setDraft({
            endpoint: c.config.endpoint,
            enabled: c.config.enabled,
            traces: c.config.traces,
            metrics: c.config.metrics,
            logs: c.config.logs,
            interval_s: c.config.interval_s,
            service_name: c.config.service_name,
          });
        }
      })
      .catch((e: Error) => setMsg(`配置读取失败:${e.message}`));
    fetchOtlpStatus()
      .then((s) => setStatus(s))
      .catch((e: Error) => setMsg(`状态读取失败:${e.message}`));
  }, []);
  React.useEffect(() => {
    load();
  }, [load]);

  const save = (): void => {
    setBusy(true);
    setMsg("");
    saveOtlpConfig(draft)
      .then((c) => {
        setCfg(c);
        setMsg(c.note);
        return fetchOtlpStatus();
      })
      .then((s) => setStatus(s))
      .catch((e: Error) => setMsg(`保存失败:${e.message}`))
      .finally(() => setBusy(false));
  };

  return (
    <div className="grid gap-4">
      {/* issue#113 #3:OTLP 人话 + 部署推荐(推荐语同 docs/quickstart 真相源;照抄配置一键预填)。 */}
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">OTLP 是什么 · 怎么部署</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0 text-xs text-muted-foreground">
          <div>
            <b className="text-foreground">OTLP 是什么:</b>OpenTelemetry 协议——把用量/链路/日志从 cospi 出库到观测平台的标准通道,任何支持 OTLP 的后端都能接。
          </div>
          <div>
            <b className="text-foreground">推荐部署:</b>SkyWalking(开源自托管、OTLP 原生,分钟级起)——
            <a className="text-primary underline" href="https://skywalking.apache.org/" target="_blank" rel="noreferrer">官网</a>
            ;同样适用:Jaeger(<a className="text-primary underline" href="https://www.jaegertracing.io/" target="_blank" rel="noreferrer">jaegertracing.io</a>)、
            Grafana Tempo(<a className="text-primary underline" href="https://grafana.com/oss/tempo/" target="_blank" rel="noreferrer">grafana.com/oss/tempo</a>)、
            Grafana Cloud 等任何支持 OTLP 的平台。
          </div>
          <pre className="overflow-auto rounded-md bg-muted p-2 text-xs">docker run -d --name sw-oap -p 4318:4318 -p 12800:12800 apache/skywalking-oap-server</pre>
          <div>
            <Button size="sm" variant="outline" onClick={() => setDraft((d) => ({ ...d, endpoint: "http://127.0.0.1:4318" }))}>
              照抄配置:endpoint 预填 SkyWalking 默认(http://127.0.0.1:4318)
            </Button>
          </div>
        </CardContent>
      </Card>
      <div className="grid gap-4 lg:grid-cols-3">
        {(["traces", "metrics", "logs"] as const).map((name) => (
          <StreamCard key={name} name={name} s={status?.streams[name] ?? { enabled: false, cursor: null, pending: null, result: null, failures: 0, last_success: null, last_error: null, last_ts: null }} />
        ))}
      </div>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">出库配置(otlp.json)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 p-4 pt-0">
          {!cfg?.configured ? (
            <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
              未配置(OTLP 出库关闭):填 endpoint 保存即启用;三流(traces/metrics/logs)独立开关、独立成败,失败不拖垮 daemon。
            </div>
          ) : null}
          <label className="grid gap-1 text-xs">
            <span className="text-muted-foreground">collector endpoint(不含 /v1 后缀,如 http://127.0.0.1:4318)</span>
            <input
              value={draft.endpoint}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, endpoint: e.target.value })}
              className="rounded-md border bg-background px-3 py-2 font-mono text-sm"
              placeholder="http://127.0.0.1:4318"
            />
          </label>
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <span className="text-muted-foreground">三流独立开关:</span>
            {(["traces", "metrics", "logs"] as const).map((name) => (
              <label key={name} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={draft[name]}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, [name]: e.target.checked })}
                />
                {name}
              </label>
            ))}
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={draft.enabled} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, enabled: e.target.checked })} />
              enabled(总开关)
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="flex items-center gap-1">
              <span className="text-muted-foreground">间隔(秒)</span>
              <input
                type="number"
                min={10}
                value={draft.interval_s}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, interval_s: Number(e.target.value) })}
                className="w-20 rounded-md border bg-background px-2 py-1"
              />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-muted-foreground">service_name</span>
              <input
                value={draft.service_name}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, service_name: e.target.value })}
                className="w-40 rounded-md border bg-background px-2 py-1"
              />
            </label>
            {cfg && cfg.header_keys.length > 0 ? <span className="text-muted-foreground">自定义头 {cfg.header_keys.length} 个({cfg.header_keys.join(", ")};值不回显)</span> : null}
            <Button size="sm" onClick={save} disabled={busy || !draft.endpoint.trim()}>
              保存配置
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            生效语义:daemon 启动时载入 otlp.json——保存后重启 daemon 生效(不静默假装已生效)。
          </p>
          {cfg?.parse_error ? <p className="text-xs text-destructive">otlp.json 解析失败:{cfg.parse_error}</p> : null}
          {msg ? <p className="text-xs text-primary">{msg}</p> : null}
        </CardContent>
      </Card>
    </div>
  );
}

// ---------- issue#87 B1:用量趋势对比(两等长周期,本地自然日界;两本账分列) ----------

const DIM_LABEL: Record<string, string> = { user: "人", alias: "模型别名", purpose: "用途", class: "模型类", channel: "渠道" };

const BASIS_LABEL: Record<string, string> = { settled: "settled 实测", reported_external: "reported_external 外报" };

function figCells(f: UsageFig | null): React.ReactElement {
  return (
    <>
      <TableCell className="text-right tabular-nums">{f ? f.calls : "—"}</TableCell>
      <TableCell className="text-right tabular-nums">{f ? fmtTokens(f.tokens_in + f.tokens_out) : "—"}</TableCell>
      <TableCell className="text-right tabular-nums">{f ? fmtCost(f.cost) : "—"}</TableCell>
    </>
  );
}

export function ComparePanel(): React.ReactElement {
  const [days, setDays] = React.useState(7);
  const [data, setData] = React.useState<UsageCompareView | null>(null);
  const [msg, setMsg] = React.useState("");
  const load = React.useCallback((d: number) => {
    setMsg("");
    fetchUsageCompare(d)
      .then((v) => setData(v))
      .catch((e: Error) => setMsg(`对比读取失败:${e.message}`));
  }, []);
  React.useEffect(() => {
    load(days);
  }, [days, load]);

  // 逐日序列(本期):按天合两本账为分列两行/天;条形=各账成本占窗口峰值比例(基础图表,不做 BI 引擎)。
  const dayTotals = new Map<string, Map<string, UsageFig>>();
  for (const r of data?.cur.byDay ?? []) {
    let m = dayTotals.get(r.day);
    if (!m) {
      m = new Map();
      dayTotals.set(r.day, m);
    }
    m.set(r.basis, r);
  }
  const maxCost = Math.max(0.0001, ...(data?.cur.byDay ?? []).map((r) => r.cost));
  const dayList = [...dayTotals.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {[7, 14, 30].map((d) => (
          <Button key={d} size="sm" variant={d === days ? "default" : "outline"} onClick={() => setDays(d)}>
            近 {d} 天对前 {d} 天
          </Button>
        ))}
        {data ? <span className="text-xs text-muted-foreground">本期 {data.cur.start} ~ {data.cur.end} · 上期 {data.prev.start} ~ {data.prev.end}(本地自然日界)</span> : null}
        {msg ? <span className="text-xs text-destructive">{msg}</span> : null}
      </div>
      {data ? (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>口径</TableHead>
                <TableHead className="text-right">本期调用</TableHead>
                <TableHead className="text-right">本期成本</TableHead>
                <TableHead className="text-right">上期调用</TableHead>
                <TableHead className="text-right">上期成本</TableHead>
                <TableHead className="text-right">变化(成本)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {[...new Set([...data.cur.total.map((r) => r.basis), ...data.prev.total.map((r) => r.basis)])].sort().map((basis) => {
                const c = data.cur.total.find((r) => r.basis === basis) ?? null;
                const p = data.prev.total.find((r) => r.basis === basis) ?? null;
                const d = data.delta.find((r) => r.basis === basis);
                return (
                  <TableRow key={basis}>
                    <TableCell>{BASIS_LABEL[basis] ?? basis}</TableCell>
                    <TableCell className="text-right tabular-nums">{c?.calls ?? 0}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtCost(c?.cost ?? 0)}</TableCell>
                    <TableCell className="text-right tabular-nums">{p?.calls ?? 0}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtCost(p?.cost ?? 0)}</TableCell>
                    <TableCell className="text-right tabular-nums">{d ? `${d.cost >= 0 ? "+" : ""}${fmtCost(d.cost)}` : "—"}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          <Card>
            <CardHeader className="p-4 pb-2">
              <CardTitle className="text-sm">本期逐日趋势(分列,不混算)</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-2 p-4 pt-0">
              {dayList.length === 0 ? <div className="text-xs text-muted-foreground">本期没有台账行。</div> : null}
              {dayList.map(([day, m]) => (
                <div key={day} className="grid grid-cols-[7rem_1fr] items-center gap-2 text-xs">
                  <span className="tabular-nums text-muted-foreground">{day}</span>
                  <div className="grid gap-1">
                    {[...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([basis, f]) => (
                      <div key={basis} className="flex items-center gap-2">
                        <span className="w-24 shrink-0 text-muted-foreground">{BASIS_LABEL[basis] ?? basis}</span>
                        <div className="h-3 rounded bg-primary/20" style={{ width: `${Math.max(2, (f.cost / maxCost) * 100)}%` }} />
                        <span className="shrink-0 tabular-nums">{fmtCost(f.cost)} · {f.calls} 调用</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
          {Object.entries(data.dims).map(([dim, rows]) => (
            <Card key={dim}>
              <CardHeader className="p-4 pb-2">
                <CardTitle className="text-sm">分维对比 · {DIM_LABEL[dim] ?? dim}</CardTitle>
              </CardHeader>
              <CardContent className="p-4 pt-0">
                {rows.length === 0 ? (
                  <div className="text-xs text-muted-foreground">两期都没有台账行。</div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{DIM_LABEL[dim] ?? dim}</TableHead>
                        <TableHead>口径</TableHead>
                        <TableHead className="text-right">本期成本</TableHead>
                        <TableHead className="text-right">上期成本</TableHead>
                        <TableHead className="text-right">变化</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((r, i) => (
                        <TableRow key={`${r.key}-${r.basis}-${i}`}>
                          <TableCell className="max-w-48 truncate">{r.key}</TableCell>
                          <TableCell>{BASIS_LABEL[r.basis] ?? r.basis}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtCost(r.cur.cost)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtCost(r.prev.cost)}</TableCell>
                          <TableCell className="text-right tabular-nums">{`${r.delta.cost >= 0 ? "+" : ""}${fmtCost(r.delta.cost)}`}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          ))}
        </>
      ) : null}
    </div>
  );
}

// ---------- issue#87 B2:两本账对账视图(settled vs reported_external 逐日,差额可见不混算) ----------

export function ReconPanel({ onOpenViewer }: { onOpenViewer: (v: ViewerRequest) => void }): React.ReactElement {
  const [days, setDays] = React.useState(7);
  const [data, setData] = React.useState<ReconView | null>(null);
  const [msg, setMsg] = React.useState("");
  const load = React.useCallback((d: number) => {
    setMsg("");
    fetchUsageRecon(d)
      .then((v) => setData(v))
      .catch((e: Error) => setMsg(`对账读取失败:${e.message}`));
  }, []);
  React.useEffect(() => {
    load(days);
  }, [days, load]);

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {[7, 14, 30].map((d) => (
          <Button key={d} size="sm" variant={d === days ? "default" : "outline"} onClick={() => setDays(d)}>
            近 {d} 天
          </Button>
        ))}
        {data ? <span className="text-xs text-muted-foreground">逐日对账 {data.start} ~ {data.end}(本地自然日界)</span> : null}
        {msg ? <span className="text-xs text-destructive">{msg}</span> : null}
      </div>
      {data ? (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>日(本地)</TableHead>
                <TableHead className="text-right">settled 调用</TableHead>
                <TableHead className="text-right">settled 成本</TableHead>
                <TableHead className="text-right">外报 调用</TableHead>
                <TableHead className="text-right">外报 成本</TableHead>
                <TableHead className="text-right">差额(settled − 外报)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.rows.map((r) => (
                <TableRow key={r.day}>
                  <TableCell className="tabular-nums">{r.day}</TableCell>
                  {figCells(r.settled)}
                  {figCells(r.reported_external)}
                  <TableCell className="text-right tabular-nums">{(r.settled ?? r.reported_external) ? `${r.diff >= 0 ? "+" : ""}${fmtCost(r.diff)}` : "—"}</TableCell>
                </TableRow>
              ))}
              <TableRow>
                <TableCell className="font-medium">合计</TableCell>
                {figCells(data.totals.settled)}
                {figCells(data.totals.reported_external)}
                <TableCell className="text-right tabular-nums">{`${data.totals.diff >= 0 ? "+" : ""}${fmtCost(data.totals.diff)}`}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
          <p className="text-xs text-muted-foreground">
            两本账分列不混算:settled=网关实测(预算执法只认这本),reported_external=外部执行体自报;差额只作对照展示,不回写不改账。
          </p>
          <Card>
            <CardHeader className="p-4 pb-2">
              <CardTitle className="text-sm">
                <Term id="recon-diff" /> 差额事件(超阈值留痕,禁止静默改账)
              </CardTitle>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              {data.recon_diffs.length === 0 ? (
                <div className="text-xs text-muted-foreground">窗口内没有 recon.diff 事件:差额都在阈值内,或还没跑过对账。</div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>时刻</TableHead>
                      <TableHead>主体</TableHead>
                      <TableHead>数据</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.recon_diffs.map((e) => (
                      <TableRow key={e.id}>
                        <TableCell className="tabular-nums text-xs text-muted-foreground">{fmtTime(e.ts)}</TableCell>
                        <TableCell className="max-w-48 truncate text-xs">{e.subject ?? "—"}</TableCell>
                        <TableCell>
                          <button
                            type="button"
                            className="max-w-96 cursor-pointer truncate text-left font-mono text-xs text-muted-foreground hover:underline"
                            title="点击在查看器打开全文"
                            onClick={() => onOpenViewer({ kind: "event-data", title: `recon.diff #${e.id}`, text: JSON.stringify(e.data, null, 2) })}
                          >
                            {JSON.stringify(e.data)}
                          </button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}

// ---------- issue#241 成本走势 + 逐 stage 耗时(数据源 = /panel/state 快照的两列,不另开每 5 秒轮询的读面) ----------

/**
 * 近 7 日成本走势(PanelState.budgetTrend:人 × 本地日,含今日 7 格):条形=该人该日成本占窗口峰值的比例。
 * 与上面的逐日对账表不重复——那张看两本账对不对得上,这张看钱花在谁身上。
 */
export function CostTrendCard({ rows }: { rows: BudgetTrendRow[] }): React.ReactElement {
  const days = [...new Set(rows.map((r) => r.day))].sort();
  const peak = Math.max(0.0001, ...rows.map((r) => r.cost));
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">近 7 日成本走势(人 × 本地日)</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-2 p-4 pt-0">
        {days.length === 0 ? <div className="text-xs text-muted-foreground">窗口内没有台账行:近 7 日没有花费,或账都记在窗口之外。</div> : null}
        {days.map((day) => {
          const cells = rows.filter((r) => r.day === day).sort((a, b) => b.cost - a.cost);
          return (
            <div key={day} className="grid grid-cols-[7rem_1fr] items-start gap-2 text-xs">
              <span className="tabular-nums text-muted-foreground">{day}</span>
              <div className="grid gap-1">
                {cells.slice(0, 4).map((c) => (
                  <div key={`${day} ${c.user}`} className="flex items-center gap-2">
                    <span className="w-24 shrink-0 truncate text-muted-foreground" title={c.user}>
                      {c.user}
                    </span>
                    <div className="h-3 rounded bg-primary/20" style={{ width: `${Math.max(2, (c.cost / peak) * 100)}%` }} />
                    <span className="shrink-0 tabular-nums">
                      {fmtCost(c.cost)} · {c.calls} 调用
                    </span>
                  </div>
                ))}
                {cells.length > 4 ? (
                  <div className="text-xs text-muted-foreground">
                    本日内还有 {cells.length - 4} 人低于前列(合计 {fmtCost(cells.slice(4).reduce((n, c) => n + c.cost, 0))})。
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

/**
 * 逐 stage 耗时(PanelState.stageDurations:每票每段一条 {ticket_id, stage, ms}):按 stage 聚合出「哪一步最吃时间」,
 * 并给出该 stage 最慢的一段(带票锚点,点开那张票看全链)。ms=与上一段时刻的差值,首段没有可减的上一段 ⇒ 不进统计。
 */
export function StageTimeCard({ rows, onOpen }: { rows: StageDurationRow[]; onOpen: (id: string) => void }): React.ReactElement {
  const byStage = new Map<Stage, { n: number; total: number; slowest: { ticket: string; ms: number } }>();
  for (const r of rows) {
    if (r.ms === null) continue;
    const cur = byStage.get(r.stage) ?? { n: 0, total: 0, slowest: { ticket: r.ticket_id, ms: r.ms } };
    cur.n += 1;
    cur.total += r.ms;
    if (cur.slowest.ms < r.ms) cur.slowest = { ticket: r.ticket_id, ms: r.ms };
    byStage.set(r.stage, cur);
  }
  const list = [...byStage.entries()].sort((a, b) => b[1].total - a[1].total);
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">
          逐 <Term id="stage" /> 耗时(跨票聚合)
        </CardTitle>
      </CardHeader>
      <CardContent className="p-4 pt-0">
        {list.length === 0 ? (
          <div className="text-xs text-muted-foreground">还没有阶段耗时记录:没有票跳过阶段,或阶段历史已被回收。</div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>阶段</TableHead>
                <TableHead className="text-right">段数</TableHead>
                <TableHead className="text-right">合计</TableHead>
                <TableHead className="text-right">平均</TableHead>
                <TableHead>最慢一段(点开那张票)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map(([stage, s]) => (
                <TableRow key={stage}>
                  <TableCell>{STAGE_LABEL[stage] ?? stage}</TableCell>
                  <TableCell className="text-right tabular-nums">{s.n}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtDuration(s.total)}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtDuration(Math.round(s.total / s.n))}</TableCell>
                  <TableCell>
                    <button
                      type="button"
                      className="max-w-72 cursor-pointer truncate text-left font-mono text-xs text-muted-foreground hover:underline"
                      title="点开这张票看全链"
                      onClick={() => onOpen(s.slowest.ticket)}
                    >
                      {s.slowest.ticket} · {fmtDuration(s.slowest.ms)}
                    </button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

// ---------- issue#87 C3:全局搜索(票/事件/日志跨面;搜 id 直达,搜关键词命中三面) ----------

export function SearchSheet({
  query,
  onClose,
  onOpenTicket,
  onOpenViewer,
  goTab,
}: {
  query: string;
  onClose: () => void;
  onOpenTicket: (id: string) => void;
  onOpenViewer: (v: ViewerRequest) => void;
  goTab: (t: string) => void;
}): React.ReactElement {
  const [res, setRes] = React.useState<SearchView | null>(null);
  const [msg, setMsg] = React.useState("");
  // 搜 id 直达:精确命中票 id / 事件 id 时自动带去对应面(票详情 / 事件行),不让人再点一层。
  const directedRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!query) return;
    setRes(null);
    setMsg("");
    fetchSearch(query)
      .then((v) => {
        setRes(v);
        const d = v.direct;
        if (d && directedRef.current !== query) {
          directedRef.current = query;
          if (d.kind === "ticket") {
            onClose();
            onOpenTicket(d.id);
          } else {
            onClose();
            goTab("events");
            const e = v.events.find((x) => String(x.id) === d.id);
            if (e) onOpenViewer({ kind: "event-data", title: `事件 #${e.id} · ${e.type}`, text: JSON.stringify(e.data, null, 2) });
          }
        }
      })
      .catch((e: Error) => setMsg(`搜索失败:${e.message}`));
  }, [query, onClose, onOpenTicket, onOpenViewer, goTab]);

  return (
    <Sheet open={!!query} onOpenChange={(open: boolean) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle>全局搜索 · {query}</SheetTitle>
          <SheetDescription>
            票 / 事件 / 日志跨面检索;点结果直达对应面(票详情 / 事件行 / 日志行)。
          </SheetDescription>
        </SheetHeader>
        <div className="grid gap-4 px-6 pb-6">
          {msg ? <p className="text-xs text-destructive">{msg}</p> : null}
          {!res ? (
            msg ? null : <p className="text-xs text-muted-foreground">搜索中…</p>
          ) : (
            <>
              <section>
                <h3 className="mb-2 text-sm font-medium">票({res.tickets.length})</h3>
                {res.tickets.length === 0 ? (
                  <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">没有命中。</div>
                ) : (
                  <div className="grid gap-1">
                    {res.tickets.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="flex items-center gap-2 rounded-md border bg-card p-2 text-left text-xs hover:bg-accent/40"
                        onClick={() => {
                          onClose();
                          onOpenTicket(t.id);
                        }}
                      >
                        <span className="font-mono">{t.id}</span>
                        <span className="min-w-0 flex-1 truncate">{t.title}</span>
                        <Badge variant="outline">{t.stage}</Badge>
                      </button>
                    ))}
                  </div>
                )}
              </section>
              <section>
                <h3 className="mb-2 text-sm font-medium">事件({res.events.length})</h3>
                {res.events.length === 0 ? (
                  <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">没有命中。</div>
                ) : (
                  <div className="grid gap-1">
                    {res.events.map((e) => (
                      <button
                        key={e.id}
                        type="button"
                        className="flex items-center gap-2 rounded-md border bg-card p-2 text-left text-xs hover:bg-accent/40"
                        title="点击在查看器打开事件行全文"
                        onClick={() => {
                          onClose();
                          goTab("events");
                          onOpenViewer({ kind: "event-data", title: `事件 #${e.id} · ${e.type}`, text: JSON.stringify(e.data, null, 2) });
                        }}
                      >
                        <span className="shrink-0 tabular-nums text-muted-foreground">{fmtTime(e.ts)}</span>
                        <span className="shrink-0 font-mono">{e.type}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{e.subject ?? "—"} · {JSON.stringify(e.data)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
              <section>
                <h3 className="mb-2 text-sm font-medium">日志({res.logs.lines.length})</h3>
                {res.logs.lines.length === 0 ? (
                  <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
                    没有命中{res.logs.windowed ? "(daemon.log 超尾窗,仅检索尾部 4MiB)" : ""}。
                  </div>
                ) : (
                  <div className="grid gap-1">
                    {res.logs.lines.map((l) => (
                      <button
                        key={l.line}
                        type="button"
                        className="rounded-md border bg-card p-2 text-left font-mono text-xs hover:bg-accent/40"
                        title="点击在查看器打开日志行全文"
                        onClick={() => {
                          onClose();
                          goTab("logs");
                          onOpenViewer({ kind: "log-line", title: `日志行 #${l.line}`, text: l.text });
                        }}
                      >
                        <span className="mr-2 text-muted-foreground">#{l.line}</span>
                        <span className="break-words">{l.text}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
