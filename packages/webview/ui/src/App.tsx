import * as React from "react";
import { type BudgetRow,
type EventRow,
type IgnoredListing,
type LogTail,
type PanelState,
type ResourceSummary,
type TicketView,
type TriggerView,
type UsageGroup,
IGNORED_CATEGORY_LABEL,
STAGES,
STAGE_LABEL,
cleanIgnored,
downloadIgnored,
driftScan,
fetchIgnoredFiles,
fetchLogTail,
fetchState,
fmtBytes,
fmtCost,
fmtDuration,
fmtTime,
fmtTokens,
login,
subscribeDomainEvents,
subscribeRefresh,
UnauthorizedError, auditUrl } from "@/api";
import { ApprovalsPanel } from "./approvals";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

const STAGE_TONE: Record<string, string> = {
  open: "bg-muted text-muted-foreground",
  queued: "bg-warning/15 text-warning",
  working: "bg-primary/10 text-primary",
  waiting_exec: "bg-warning/15 text-warning",
  waiting_human: "bg-warning/15 text-warning",
  ready: "bg-success/15 text-success",
  failed: "bg-destructive/15 text-destructive",
  ended: "bg-muted text-muted-foreground",
};

function StatCard({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-xs font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent className="p-4 pt-0">
        <div className="text-2xl font-semibold tabular-nums">{value}</div>
        {sub ? <div className="mt-1 text-xs text-muted-foreground">{sub}</div> : null}
      </CardContent>
    </Card>
  );
}

function TicketCard({ t, onOpen }: { t: TicketView; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(t.id)}
      className="w-full rounded-lg border bg-card p-3 text-left shadow-sm transition-colors hover:bg-accent/40"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="truncate text-sm font-medium">{t.title}</div>
        <Badge variant="outline" className={cn("shrink-0", STAGE_TONE[t.stage])}>
          {STAGE_LABEL[t.stage]}
        </Badge>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        <Badge variant="secondary">{t.alias}</Badge>
        <Badge variant="secondary">{t.env_tier}</Badge>
        {t.exec_hint ? <Badge variant="outline">{t.exec_hint}</Badge> : null}
      </div>
      <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
        <span className="truncate">
          {t.user} · {t.channel}
        </span>
        <span className="tabular-nums">{fmtDuration(t.total_ms)}</span>
      </div>
      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground tabular-nums"><span>{t.usage.calls} 调用</span>
      <span>{fmtTokens(t.usage.tokens_in + t.usage.tokens_out)} tok</span>
      <span>{fmtCost(t.usage.cost)}</span><span className="ml-auto cursor-pointer underline underline-offset-2" onClick={(e) => { e.stopPropagation(); window.open(auditUrl(t.id, "json"), "_blank"); }}>审计包</span><span className="cursor-pointer underline underline-offset-2" onClick={(e) => { e.stopPropagation(); window.open(auditUrl(t.id, "jsonl"), "_blank"); }}>jsonl</span></div>
    </button>
  );
}

function BudgetBars({ budgets }: { budgets: BudgetRow[] }) {
  if (!budgets.length) return null;
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-xs font-medium text-muted-foreground">预算水位(按人)</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-2 p-4 pt-0 sm:grid-cols-2 lg:grid-cols-4">
        {budgets.map((b) => {
          const cap = b.hard ?? b.soft ?? 0;
          const pct = cap > 0 ? Math.min(100, (b.used / cap) * 100) : 0;
          return (
            <div key={b.user}>
              <div className="flex justify-between text-xs">
                <span>{b.user}</span>
                <span className="tabular-nums text-muted-foreground">
                  {fmtCost(b.used)}
                  {cap > 0 ? ` / ${fmtCost(cap)}` : ""}
                </span>
              </div>
              <div className="mt-1 h-1.5 rounded-full bg-muted">
                <div
                  className={cn("h-full rounded-full", pct >= 90 ? "bg-destructive" : pct >= 70 ? "bg-warning" : "bg-success")}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

function EventsTable({ rows }: { rows: EventRow[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-40">时刻</TableHead>
          <TableHead className="w-56">类型</TableHead>
          <TableHead>主体</TableHead>
          <TableHead>数据</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((e) => (
          <TableRow key={e.id}>
            <TableCell className="tabular-nums text-xs text-muted-foreground">{fmtTime(e.ts)}</TableCell>
            <TableCell>
              <Badge variant="outline">{e.type}</Badge>
            </TableCell>
            <TableCell className="text-xs">{e.subject ?? "—"}</TableCell>
            <TableCell className="max-w-96 truncate font-mono text-xs text-muted-foreground">{JSON.stringify(e.data)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function TriggersTable({ rows }: { rows: TriggerView[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-40">时刻</TableHead>
          <TableHead>来源/类型</TableHead>
          <TableHead>状态</TableHead>
          <TableHead>裁决</TableHead>
          <TableHead>票</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((t) => (
          <TableRow key={t.id}>
            <TableCell className="tabular-nums text-xs text-muted-foreground">{fmtTime(t.ts)}</TableCell>
            <TableCell className="text-xs">
              {t.source}/{t.kind}
            </TableCell>
            <TableCell>
              <Badge variant={t.status === "routed" ? "default" : t.status === "failed" ? "destructive" : "secondary"}>{t.status}</Badge>
            </TableCell>
            <TableCell className="max-w-64 truncate text-xs text-muted-foreground">{t.verdict ?? "—"}</TableCell>
            <TableCell className="text-xs">{t.ticket_id ?? "—"}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function UsageTable({ rows }: { rows: UsageGroup[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>人/渠道</TableHead>
          <TableHead>用途</TableHead>
          <TableHead>模型类</TableHead>
          <TableHead>口径</TableHead>
          <TableHead className="text-right">调用</TableHead>
          <TableHead className="text-right">tokens</TableHead>
          <TableHead className="text-right">成本</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((u, i) => (
          <TableRow key={`${u.user}-${u.channel}-${u.purpose}-${i}`}>
            <TableCell className="text-xs">
              {u.user} · {u.channel}
            </TableCell>
            <TableCell className="text-xs">{u.purpose}</TableCell>
            <TableCell className="text-xs">{u.model_class ?? "—"}</TableCell>
            <TableCell>
              <Badge variant="outline">{u.basis}</Badge>
            </TableCell>
            <TableCell className="text-right tabular-nums">{u.calls}</TableCell>
            <TableCell className="text-right tabular-nums">{fmtTokens(u.tokens_in + u.tokens_out)}</TableCell>
            <TableCell className="text-right tabular-nums">{fmtCost(u.cost)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ResourcePanel({ summary }: { summary: ResourceSummary }) {
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="资源总数" value={summary.total} />
        <StatCard label="已分配(有 grant 覆盖)" value={summary.assigned} />
        <StatCard label="未分配" value={summary.unassigned.length} sub="进了 catalog 但无任何 grant 覆盖" />
      </div>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-xs font-medium text-muted-foreground">未分配资源(无任何 grant 覆盖,含组 / *)</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          {summary.unassigned.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {summary.unassigned.map((id) => (
                <Badge key={id} variant="secondary" className="font-mono">{id}</Badge>
              ))}
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">无</div>
          )}
        </CardContent>
      </Card>
      {summary.piExtensions.length > 0 ? (
        <Card>
          <CardHeader className="p-4 pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">pi 执行期扩展(声明面;逐票过 pi_ext:&lt;名&gt; use 闸后物化)</CardTitle>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名字</TableHead>
                  <TableHead>来源</TableHead>
                  <TableHead>alias</TableHead>
                  <TableHead>标志</TableHead>
                  <TableHead>状态</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {summary.piExtensions.map((x) => (
                  <TableRow key={`${x.source}-${x.name}`}>
                    <TableCell className="font-mono text-xs">{x.name}</TableCell>
                    <TableCell className="text-xs">{x.source}</TableCell>
                    <TableCell className="text-xs">{x.aliases.length ? x.aliases.join(",") : "*"}</TableCell>
                    <TableCell className="text-xs">
                      {[x.readOnlySafe ? "readOnlySafe" : "", x.required ? "required" : "", x.enabled ? "" : "已停用"].filter(Boolean).join(" · ") || "-"}
                    </TableCell>
                    <TableCell>
                      <Badge variant={x.present ? "secondary" : "destructive"}>{x.present ? "present" : "present=false"}</Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}
      {summary.dangling.length > 0 ? (
        <Card>
          <CardHeader className="p-4 pb-2">
            <CardTitle className="text-xs font-medium text-destructive">悬空 grant(指向已删资源——调用拒绝,不静默)</CardTitle>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>subject</TableHead>
                  <TableHead>资源</TableHead>
                  <TableHead>档位</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {summary.dangling.map((d, i) => (
                  <TableRow key={`${d.subject}-${d.resource_id}-${i}`}>
                    <TableCell className="font-mono text-xs">{d.subject}</TableCell>
                    <TableCell className="font-mono text-xs">{d.resource_id}</TableCell>
                    <TableCell>
                      <Badge variant="destructive">{d.level}</Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function EnvPanel() {
  const [rows, setRows] = React.useState<{ key: string; hint: string; updated_ts: string }[]>([]);
  const [key, setKey] = React.useState("");
  const [value, setValue] = React.useState("");
  const [msg, setMsg] = React.useState("");
  const refresh = React.useCallback(() => {
    fetch("/v1/admin/env").then((r) => r.json()).then((b: { rows?: { key: string; hint: string; updated_ts: string }[] }) => setRows(b.rows ?? [])).catch(() => setRows([]));
  }, []);
  React.useEffect(() => {
    refresh();
  }, [refresh]);
  const write = async (): Promise<void> => {
    const r = await fetch("/v1/admin/env", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, value }) });
    setMsg(r.ok ? "已写入并生效(值只设不回显)" : `失败:${r.status} ${await r.text()}`);
    setValue("");
    refresh();
  };
  const rm = async (k: string): Promise<void> => {
    await fetch(`/v1/admin/env?key=${encodeURIComponent(k)}`, { method: "DELETE" });
    refresh();
  };
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">运行环境变量（只能设、不能读——列表只给残影）</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 p-4 pt-0">
        <div className="flex flex-wrap items-center gap-2">
          <input value={key} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKey(e.target.value)} placeholder="KEY（如 GITHUB_TOKEN）" className="h-9 rounded-md border bg-background px-3 text-sm" />
          <input value={value} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setValue(e.target.value)} type="password" placeholder="值（不回显）" className="h-9 rounded-md border bg-background px-3 text-sm" />
          <Button size="sm" onClick={() => void write()}>写入并生效</Button>
          {msg ? <span className="text-xs text-muted-foreground">{msg}</span> : null}
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>KEY</TableHead>
              <TableHead>残影</TableHead>
              <TableHead>更新</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.key}>
                <TableCell className="font-mono text-xs">{r.key}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{r.hint}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{fmtTime(r.updated_ts)}</TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="sm" onClick={() => void rm(r.key)}>删除</Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

interface MarketPlugin {
  name: string;
  version?: string;
  description?: string;
  permissions: string[];
  author?: string;
}

interface InstalledPlugin {
  module: string;
  name?: string;
  enabled?: boolean;
  permissions?: string[];
  source?: { kind: string; ref: string; version?: string };
  installed: boolean;
}

interface PluginAdmin {
  market_url: string;
  market_is_default: boolean;
  market: MarketPlugin[];
  market_error?: string;
  installed: InstalledPlugin[];
}

function PluginsPanel() {
  const [data, setData] = React.useState<PluginAdmin | null>(null);
  const [draft, setDraft] = React.useState("");
  const [msg, setMsg] = React.useState("");
  const refresh = React.useCallback(() => {
    fetch("/v1/admin/plugin")
      .then((r) => r.json())
      .then((b: PluginAdmin) => {
        setData(b);
        setDraft("");
      })
      .catch(() => setData(null));
  }, []);
  React.useEffect(() => {
    refresh();
  }, [refresh]);
  const post = async (body: Record<string, unknown>, okMsg: string): Promise<void> => {
    const r = await fetch("/v1/admin/plugin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = (await r.json().catch(() => ({}))) as { error?: string };
    setMsg(r.ok ? okMsg : `失败:${r.status} ${out.error ?? ""}`);
    refresh();
  };
  const installedNames = new Set((data?.installed ?? []).map((p) => p.name ?? ""));
  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">商店地址{data?.market_is_default ? "（内置官方市场）" : "（已切换）"}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 p-4 pt-0">
          <div className="font-mono text-xs text-muted-foreground">{data?.market_url ?? "…"}</div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={draft}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(e.target.value)}
              placeholder="新商店地址（marketplace.json URL）"
              className="h-9 w-96 rounded-md border bg-background px-3 text-sm"
            />
            <Button size="sm" onClick={() => void post({ op: "market", url: draft }, `商店已切换 → ${draft}`)}>切换</Button>
            <Button size="sm" variant="outline" onClick={() => void post({ op: "market", url: "default" }, "已回到内置官方市场")}>恢复默认</Button>
            {msg ? <span className="text-xs text-muted-foreground">{msg}</span> : null}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">市场插件</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 p-4 pt-0">
          {data?.market_error ? <div className="text-xs text-destructive">商店不可达:{data.market_error}</div> : null}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>插件</TableHead>
                <TableHead>版本</TableHead>
                <TableHead>说明</TableHead>
                <TableHead>权限</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.market ?? []).map((p) => (
                <TableRow key={p.name}>
                  <TableCell className="font-mono text-xs">
                    {p.name}
                    {p.author ? <span className="ml-1 text-muted-foreground">by {p.author}</span> : null}
                  </TableCell>
                  <TableCell className="text-xs tabular-nums">{p.version ?? "-"}</TableCell>
                  <TableCell className="max-w-md text-xs text-muted-foreground">{p.description ?? ""}</TableCell>
                  <TableCell className="text-xs">{(p.permissions ?? []).join(", ") || "-"}</TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" onClick={() => void post({ op: "install", name: p.name }, `已安装 ${p.name}（重启 daemon 生效）`)}>
                      {installedNames.has(p.name) ? "更新" : "安装"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!data?.market.length && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-xs text-muted-foreground">（空）</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">已装插件（启停/卸载后重启 daemon 生效）</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>插件</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>权限</TableHead>
                <TableHead>来源</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.installed ?? []).map((p) => (
                <TableRow key={p.module}>
                  <TableCell className="font-mono text-xs">{p.name ?? p.module}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{p.enabled ? (p.installed ? "启用" : "启用·文件缺失") : "停用"}</Badge>
                  </TableCell>
                  <TableCell className="text-xs">{(p.permissions ?? []).join(", ") || "-"}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {p.source ? `${p.source.kind}${p.source.version ? `@${p.source.version}` : ""}` : "builtin"}
                  </TableCell>
                  <TableCell className="space-x-1 text-right">
                    <Button size="sm" variant="ghost" onClick={() => void post({ op: p.enabled ? "disable" : "enable", name: p.name }, p.enabled ? `已停用 ${p.name}` : `已启用 ${p.name}`)}>
                      {p.enabled ? "停用" : "启用"}
                    </Button>
                    <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void post({ op: "remove", name: p.name }, `已卸载 ${p.name}`)}>
                      卸载
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!data?.installed.length && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-xs text-muted-foreground">（无插件）</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

/** issue#34「运行文件」:被忽略文件分类面板(磁盘总占用/日志尾行/安全清理)+ drift 提示条(域事件驱动)。 */
function RunsPanel() {
  const [listing, setListing] = React.useState<IgnoredListing | null>(null);
  const [msg, setMsg] = React.useState("");
  const [tail, setTail] = React.useState<LogTail | null>(null);
  const [drift, setDrift] = React.useState<{ ticket: string; files: { path: string; status: string }[]; diff: string; truncated: boolean } | null>(null);

  const refresh = React.useCallback(() => {
    fetchIgnoredFiles().then(setListing).catch((e: Error) => setMsg(`清单不可达:${e.message}`));
  }, []);
  React.useEffect(() => {
    refresh();
  }, [refresh]);

  // drift 提示条:asset.drift 域事件驱动(SSE 具名 domain 帧)
  React.useEffect(
    () =>
      subscribeDomainEvents((e: EventRow) => {
        if (e.type !== "asset.drift") return;
        const d = e.data as { ticket?: string; files?: { path: string; status: string }[]; diff?: string; truncated?: boolean };
        if (Array.isArray(d.files)) setDrift({ ticket: d.ticket ?? "", files: d.files, diff: d.diff ?? "", truncated: !!d.truncated });
      }),
    [],
  );

  const cleanPaths = async (paths: string[], note: string): Promise<void> => {
    const r = await cleanIgnored(paths).catch((e: Error) => {
      setMsg(`清理失败:${e.message}`);
      return null;
    });
    if (!r) return;
    setMsg(`${note}:已清理 ${r.deleted.length} 项,释放 ${fmtBytes(r.freed_bytes)}${r.rejected.length ? `;拒绝 ${r.rejected.length} 项` : ""}`);
    refresh();
  };

  const cleanSafe = async (): Promise<void> => {
    const safe = (listing?.files ?? []).filter((f) => f.deletable).map((f) => f.path);
    if (!safe.length) {
      setMsg("没有安全可删项(仅 cache/、已终态 tmp/、过期日志、孤立无主可删)");
      return;
    }
    await cleanPaths(safe, "一键清理");
  };

  const runDriftScan = async (): Promise<void> => {
    const r = await driftScan().catch((e: Error) => {
      setMsg(`巡检失败:${e.message}`);
      return null;
    });
    if (!r) return;
    setMsg(r.notice);
    setDrift(r.snapshot ? { ticket: r.snapshot.ticket, files: r.snapshot.files, diff: r.snapshot.diff, truncated: r.snapshot.truncated } : null);
    refresh();
  };

  const showTail = async (path: string, offset = 0): Promise<void> => {
    const t = await fetchLogTail(path, 200, offset).catch((e: Error) => {
      setMsg(`尾行读取失败:${e.message}`);
      return null;
    });
    if (!t) return;
    setTail(offset > 0 && tail ? { ...t, lines: [...t.lines, ...tail.lines] } : t);
  };

  return (
    <div className="grid gap-4">
      {drift ? (
        <Card className="border-warning/40 bg-warning/5">
          <CardHeader className="p-4 pb-2">
            <CardTitle className="text-sm">工程目录漂移:检测到 {drift.files.length} 个文件变更({drift.ticket})</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2 p-4 pt-0">
            <div className="flex flex-wrap gap-1">
              {drift.files.slice(0, 20).map((f) => (
                <Badge key={f.path} variant="outline" className="font-mono text-xs">
                  {f.status} {f.path}
                </Badge>
              ))}
              {drift.files.length > 20 ? <Badge variant="outline">… 等 {drift.files.length} 项</Badge> : null}
            </div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-xs">
              {drift.diff}
              {drift.truncated ? "\n…(diff 摘要截断)" : ""}
            </pre>
            <div>
              <Button size="sm" variant="ghost" onClick={() => setDrift(null)}>知道了</Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">分类磁盘总占用(被忽略文件)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 p-4 pt-0">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => void runDriftScan()}>漂移巡检</Button>
            <Button size="sm" variant="outline" onClick={() => void cleanSafe()}>安全项一键清理</Button>
            <Button size="sm" variant="ghost" onClick={refresh}>刷新</Button>
            {msg ? <span className="text-xs text-muted-foreground">{msg}</span> : null}
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>分类</TableHead>
                <TableHead>文件数</TableHead>
                <TableHead className="text-right">磁盘占用</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(listing?.categories ?? []).map((c) => (
                <TableRow key={c.category}>
                  <TableCell>{IGNORED_CATEGORY_LABEL[c.category]}</TableCell>
                  <TableCell className="tabular-nums text-xs">{c.count}</TableCell>
                  <TableCell className="text-right tabular-nums text-xs">{fmtBytes(c.bytes)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <div className="text-xs text-muted-foreground">
            合计 {fmtBytes(listing?.totalBytes ?? 0)}
            {listing?.truncated ? "(枚举触顶截断)" : ""}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">被忽略文件(敏感红线仅元信息;仅安全项可清理)</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>路径</TableHead>
                <TableHead>分类</TableHead>
                <TableHead>大小</TableHead>
                <TableHead>修改</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(listing?.files ?? []).map((f) => (
                <TableRow key={f.path}>
                  <TableCell className="max-w-md truncate font-mono text-xs">
                    {f.path}
                    {f.sensitive ? <Badge variant="destructive" className="ml-2">敏感·仅元信息</Badge> : null}
                  </TableCell>
                  <TableCell className="text-xs">{IGNORED_CATEGORY_LABEL[f.category]}</TableCell>
                  <TableCell className="tabular-nums text-xs">{fmtBytes(f.size)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{fmtTime(f.mtime)}</TableCell>
                  <TableCell className="space-x-1 text-right">
                    {f.sensitive ? null : (
                      <>
                        <Button size="sm" variant="ghost" onClick={() => void showTail(f.path)}>尾行</Button>
                        {f.category === "artifacts" ? (
                          <Button size="sm" variant="ghost" onClick={() => downloadIgnored(f.path)}>下载</Button>
                        ) : null}
                      </>
                    )}
                    {f.deletable ? (
                      <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void cleanPaths([f.path], f.path)}>清理</Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
              {!listing?.files.length && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-xs text-muted-foreground">（无被忽略文件）</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {tail ? (
        <Card>
          <CardHeader className="p-4 pb-2">
            <CardTitle className="text-sm">
              日志尾行:{tail.path}(窗口内 {tail.totalLines} 行{tail.windowed ? ",仅尾部窗口" : ""})
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2 p-4 pt-0">
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-xs">{tail.lines.join("\n") || "(空)"}</pre>
            <div className="flex gap-2">
              {!tail.eof ? (
                <Button size="sm" variant="outline" onClick={() => void showTail(tail.path, tail.nextOffset)}>加载更早</Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={() => setTail(null)}>关闭</Button>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

export function App() {
  const [state, setState] = React.useState<PanelState | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [needLogin, setNeedLogin] = React.useState(false);
  const [token, setToken] = React.useState("");
  const [selected, setSelected] = React.useState<string | null>(null);

  const refresh = React.useCallback(() => {
    fetchState()
      .then((s) => {
        setState(s);
        setNeedLogin(false);
      })
      .catch((e) => {
        if (e instanceof UnauthorizedError) setNeedLogin(true);
        else setError(String(e));
      });
  }, []);

  React.useEffect(() => {
    refresh();
    return subscribeRefresh(refresh);
  }, [refresh]);

  // 详情单独取(带 detail 字段),不让整板重渲染跟着抖
  const [detail, setDetail] = React.useState<PanelState | null>(null);
  React.useEffect(() => {
    if (!selected) return;
    fetchState(selected).then(setDetail).catch(() => setDetail(null));
  }, [selected]);

  if (needLogin) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Card className="w-96">
          <CardHeader>
            <CardTitle>面板登录</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-muted-foreground">粘贴 daemon.secret 内容换 httpOnly cookie(同机部署时在 stateDir 下,0600)。</p>
            <input
              type="password"
              value={token}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setToken(e.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
              placeholder="daemon.secret"
            />
            <Button className="w-full" onClick={() => void login(token).then((ok) => (ok ? refresh() : setError("登录失败:token 不对"))).catch((e) => setError(`登录失败:${String(e)}`))}>
              登录
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }
  if (error) return <div className="p-8 text-sm text-destructive">面板数据不可达:{error}</div>;
  if (!state) return <div className="p-8 text-sm text-muted-foreground">加载中…</div>;

  const byStage = new Map<string, TicketView[]>();
  for (const t of state.tickets) {
    const list = byStage.get(t.stage);
    if (list) list.push(t);
    else byStage.set(t.stage, [t]);
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4">
        <div>
          <h1 className="text-lg font-semibold">cospi 任务看板</h1>
          <p className="text-xs text-muted-foreground">刷新于 {fmtTime(state.generated_ts)}</p>
        </div>
        <Button variant="outline" size="sm" onClick={refresh}>
          刷新
        </Button>
      </header>

      <div className="grid gap-4 p-6 sm:grid-cols-2 lg:grid-cols-5">
        <StatCard label="总票数" value={state.stats.tickets} />
        <StatCard label="进行中" value={state.stats.active} />
        <StatCard label="今日完成" value={state.stats.done_today} />
        <StatCard label="失败" value={state.stats.failed} />
        <StatCard
          label="调用/成本"
          value={state.stats.calls}
          sub={`成本 ${fmtCost(state.stats.cost)}${state.stats.cost_external > 0 ? `(外部自报 ${fmtCost(state.stats.cost_external)} 分列)` : ""}`}
        />
      </div>

      <div className="px-6">
        <BudgetBars budgets={state.budgets} />
      </div>

      <Tabs defaultValue="board" className="p-6">
        <TabsList><TabsTrigger value="board">看板</TabsTrigger>
        <TabsTrigger value="env">环境变量</TabsTrigger>
        <TabsTrigger value="events">事件</TabsTrigger>
        <TabsTrigger value="triggers">触发</TabsTrigger>
        <TabsTrigger value="usage">用量</TabsTrigger>
        <TabsTrigger value="plugins">插件</TabsTrigger>
        <TabsTrigger value="resources">资源</TabsTrigger>
        <TabsTrigger value="runs">运行文件</TabsTrigger>{state?.approvals ? <TabsTrigger value="approvals">审批</TabsTrigger> : null}</TabsList>

        <TabsContent value="board" className="mt-4">
          <ScrollArea className="w-full whitespace-nowrap">
            <div className="flex gap-4 pb-4">
              {STAGES.map((s) => {
                const list = byStage.get(s) ?? [];
                return (
                  <div key={s} className="w-72 shrink-0">
                    <div className="mb-2 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className={cn("h-2 w-2 rounded-full", STAGE_TONE[s])} />
                        <span className="text-sm font-medium">{STAGE_LABEL[s]}</span>
                      </div>
                      <Badge variant="secondary">{list.length}</Badge>
                    </div>
                    <div className="grid gap-2">
                      {list.map((t) => (
                        <TicketCard key={t.id} t={t} onOpen={setSelected} />
                      ))}
                      {!list.length && <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">空</div>}
                    </div>
                  </div>
                );
              })}
            </div>
          </ScrollArea>
        </TabsContent>

        <TabsContent value="events" className="mt-4">
          <EventsTable rows={state.recentEvents} />
        </TabsContent>
        <TabsContent value="triggers" className="mt-4">
          <TriggersTable rows={state.triggers} />
        </TabsContent>
        <TabsContent value="usage" className="mt-4">
          <UsageTable rows={state.usageSummary} />
        </TabsContent>
        <TabsContent value="env" className="mt-4">
          <EnvPanel />
        </TabsContent>
        <TabsContent value="plugins" className="mt-4">
          <PluginsPanel />
        </TabsContent>
        <TabsContent value="resources" className="mt-4">
          <ResourcePanel summary={state.resources} />
        </TabsContent>
        <TabsContent value="runs" className="mt-4"><RunsPanel /></TabsContent>
                <TabsContent value="approvals" className="mt-4">
                  {state?.approvals ? <ApprovalsPanel pending={state.approvals.pending} stuck={state.approvals.stuck} onDone={refresh} /> : null}
                </TabsContent>
      </Tabs>

      <Sheet open={!!selected} onOpenChange={(open: boolean) => !open && setSelected(null)}>
        <SheetContent side="right" className="overflow-y-auto">
          {detail?.detail ? (
            <>
              <SheetHeader>
                <SheetTitle>{detail.detail.ticket?.title ?? selected}</SheetTitle>
                <SheetDescription>
                  {detail.detail.ticket?.id} · {detail.detail.ticket ? STAGE_LABEL[detail.detail.ticket.stage] : ""} · {detail.detail.ticket?.user} · {detail.detail.ticket?.channel}
                </SheetDescription>
              </SheetHeader>
              <div className="space-y-4 px-6 pb-6">
                <div>
                  <h3 className="mb-2 text-sm font-medium">阶段用时</h3>
                  <div className="flex flex-wrap gap-2">
                    {detail.detail.timeline.map((tl, i) => (
                      <Badge key={`${tl.ts}-${i}`} variant="outline">
                        {STAGE_LABEL[tl.stage]} {fmtTime(tl.ts).slice(-8)}
                        {tl.note ? ` · ${tl.note}` : ""}
                      </Badge>
                    ))}
                  </div>
                </div>
                <Separator />
                <div><h3 className="mb-2 text-sm font-medium">报告</h3><pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-xs">{detail.detail.ticket?.report ?? "(无)"}</pre></div>
                                <Separator />
                                <div>
                                  <h3 className="mb-2 text-sm font-medium">台账(ledger 关联;两本账分列)</h3>
                                  <Table>
                                    <TableHeader>
                                      <TableRow>
                                        <TableHead>basis</TableHead>
                                        <TableHead>调用</TableHead>
                                        <TableHead>tokens</TableHead>
                                        <TableHead className="text-right">成本</TableHead>
                                      </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                      {detail.detail.by_basis.map((b) => (
                                        <TableRow key={b.basis}>
                                          <TableCell>{b.basis}</TableCell>
                                          <TableCell>{b.calls}</TableCell>
                                          <TableCell className="tabular-nums">{fmtTokens(b.tokens_in + b.tokens_out)}</TableCell>
                                          <TableCell className="text-right tabular-nums">{fmtCost(b.cost)}</TableCell>
                                        </TableRow>
                                      ))}
                                    </TableBody>
                                  </Table>
                                </div>
                <Separator />
                <div>
                  <h3 className="mb-2 text-sm font-medium">执行体</h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>状态</TableHead>
                        <TableHead>tokens</TableHead>
                        <TableHead className="text-right">成本</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.detail.assignments.map((a) => (
                        <TableRow key={a.id}>
                          <TableCell>
                            <Badge variant={a.status === "done" ? "outline" : a.status === "failed" ? "destructive" : "secondary"}>{a.status}</Badge>
                          </TableCell>
                          <TableCell className="tabular-nums text-xs">{fmtTokens(a.tokens_in + a.tokens_out)}</TableCell>
                          <TableCell className="text-right tabular-nums text-xs">{fmtCost(a.cost)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Separator />
                <div>
                  <h3 className="mb-2 text-sm font-medium">用量口径</h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>口径</TableHead>
                        <TableHead className="text-right">调用</TableHead>
                        <TableHead className="text-right">成本</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.detail.by_basis.map((b) => (
                        <TableRow key={b.basis}>
                          <TableCell>
                            <Badge variant="outline">{b.basis}</Badge>
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">{b.calls}</TableCell>
                          <TableCell className="text-right tabular-nums text-xs">{fmtCost(b.cost)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </>
          ) : (
            <div className="p-6 text-sm text-muted-foreground">加载详情…</div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
