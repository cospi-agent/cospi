import * as React from "react";
import { type AgentRow,
type AskResult,
type BudgetRow,
type DeliverRow,
type DetailLoader,
type EnvEntryView,
type EnvView,
type EventRow,
type HistoryEntry,
type HistoryResult,
type IgnoredListing,
type LogTail,
type PanelState,
type RegistryView,
type ReportView,
type ResourceSummary,
type Stage,
type TicketUsage,
type TicketUsageView,
type PanelProfile,
type StageDurationRow,
type TicketView,
type TreeView,
type TriggerView,
type UsageGroup,
IGNORED_CATEGORY_LABEL,
STAGES,
STAGE_LABEL,
agentLifecycle,
auditTextUrl,
auditUrl,
cleanIgnored,
createDetailLoader,
downloadIgnored,
fetchDeliver,
driftScan,
filterBoardTickets,
buildFileTree,
countFiles,
flattenTree,
fetchEnvView,
fetchEventsPage,
fetchHistory,
fetchIgnoredFiles,
fetchLogTail,
fetchRegistry,
fetchState,
fetchTree,
fmtBytes,
fmtCost,
fmtDuration,
fmtTime,
fmtTokens,
login,
exchangeLogin,
pairLogin,
claimInvite,
passkeyRegisterOptions,
passkeyRegisterVerify,
passkeyLoginOptions,
passkeyLoginVerify,
fetchLoginView,
localLogin,
fetchDevices,
fetchRoster,
createPerson,
setPersonRole,
issueClaim,
bindIdentity,
unbindIdentity,
PERSON_ROLES,
type IdentityRoster,
type PersonRole,
type PanelLoginView,
fetchPluginPages,
type PanelPluginPage,
revokeDevice,
fetchInvites,
issueInvite,
fetchReadAll,
grantReadAll,
revokeReadAll,
fetchDelegations,
grantDelegation,
revokeDelegation,
type DelegationTier,
type DeviceRow,
type InviteRow,
type ReadAllHolder,
type DelegationRow,
rmEnv,
setEnv,
submit,
subscribeDomainEvents,
subscribeRefresh,
fetchSkills,
fetchSkillMarket,
skillAction,
type PanelMarketView,
type PanelSkillsView,
UnauthorizedError } from "@/api";
import { UNCATEGORIZED, groupByCategory } from "@/categories";
import { ApprovalsPanel } from "./approvals";
import { DetailDialog, type ViewerRequest } from "@/components/detail-dialog";
import { BASIS_TERM_ID, STAGE_TERM_ID, Term } from "@/components/term";
import { Markdown } from "@/components/markdown";
import { LogsTab } from "./logs";
import { ComparePanel, CostTrendCard, OtlpPanel, ReconPanel, SearchSheet, StageTimeCard } from "./obs";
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

/** issue#84:每 Tab 头部一句「这是什么、什么时候看」(空态也说明为什么空)。 */
function TabIntro({ children }: { children: React.ReactNode }): React.ReactElement {
  return <p className="mb-3 text-xs text-muted-foreground">{children}</p>;
}

/** issue#87 B2 修:票卡用量两本账分列不混算(#31);三态显示(未报/明确零/未执行),不再一律「0 调用 0 tok」。 */
function UsageChips({ usage }: { usage: TicketUsageView }): React.ReactElement {
  if (usage.state === "none") return <span className="shrink-0">未执行(无账)</span>;
  if (usage.state === "unreported") {
    return (
      <span className="shrink-0">
        未报账{usage.unreported_calls > 0 ? `(已交付 ${usage.unreported_calls} 未报)` : ""}
      </span>
    );
  }
  const fig = (label: string, f: TicketUsage): React.ReactElement => (
    <span className="shrink-0">
      {label} {f.calls} 调用 · {fmtTokens(f.tokens_in + f.tokens_out)} tok · {fmtCost(f.cost)}
    </span>
  );
  return (
    <>
      {usage.settled ? fig("实测", usage.settled) : null}
      {usage.reported_external ? fig("外报", usage.reported_external) : null}
      {usage.state === "zero" ? <span className="shrink-0">(明确零:账行已报 0)</span> : null}
    </>
  );
}

/** issue#97:分类分组标题(词表单一真源 @cospi/core categories;未分类兜底桶显示「未分类」,挂「分类」术语)。 */
function CategoryHeading({ cat, count }: { cat: string; count: number }): React.ReactElement {
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <Term id="category">{cat === UNCATEGORIZED ? "未分类" : cat}</Term>
      <span className="text-muted-foreground">({count})</span>
    </span>
  );
}

/** issue#97:表格行按分类分组(词表顺序、兜底收尾;分组标题行 + 组内行,三视图共用同一分组器)。 */
function groupedTableRows<T>(items: readonly T[], category: (item: T) => unknown, colSpan: number, row: (item: T) => React.ReactNode): React.ReactNode[] {
  return groupByCategory(items, category).map(([cat, list]) => (
    <React.Fragment key={cat}>
      <TableRow>
        <TableCell colSpan={colSpan} className="bg-muted/40 py-1.5 text-xs">
          <CategoryHeading cat={cat} count={list.length} />
        </TableCell>
      </TableRow>
      {list.map(row)}
    </React.Fragment>
  ));
}

/** issue#97:资源 id 徽章云按分类分组(词表顺序、兜底收尾;空 = 「无」)。
 *  issue#113 #4:声明面有人话时显示 title + 悬停 description,id 降为副文本(info 缺席=裸 id 兜底)。 */
function GroupedIdBadges({ ids, category, info }: {
  ids: readonly string[];
  category: (id: string) => unknown;
  info?: (id: string) => { title?: string | null; description?: string | null } | undefined;
}): React.ReactElement {
  const groups = groupByCategory(ids, category);
  return (
    <div className="grid gap-3">
      {groups.map(([cat, list]) => (
        <div key={cat}>
          <div className="mb-1 text-xs text-muted-foreground">
            <CategoryHeading cat={cat} count={list.length} />
          </div>
          <div className="flex flex-wrap gap-1">
            {list.map((id) => {
              const meta = info?.(id);
              const title = meta?.title?.trim() || id;
              return (
                <Badge key={id} variant="secondary" className="max-w-full cursor-help truncate" title={meta?.description ?? undefined}>
                  {title}
                  {title !== id ? <span className="ml-1 font-mono text-[10px] text-muted-foreground">{id}</span> : null}
                </Badge>
              );
            })}
          </div>
        </div>
      ))}
      {!groups.length && <div className="text-xs text-muted-foreground">无</div>}
    </div>
  );
}

function StatCard({ label, value, sub }: { label: React.ReactNode; value: React.ReactNode; sub?: React.ReactNode }) {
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

function TicketCard({ t, onOpen, onOpenViewer }: { t: TicketView; onOpen: (id: string) => void; onOpenViewer: (v: ViewerRequest) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(t.id)}
      className="w-full rounded-lg border bg-card p-3 text-left shadow-sm transition-colors hover:bg-accent/40"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 truncate text-sm font-medium">{t.title}</div>
        <Badge variant="outline" className={cn("shrink-0", STAGE_TONE[t.stage])}>
          <Term id={STAGE_TERM_ID[t.stage] ?? t.stage} />
        </Badge>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        <Badge variant="secondary" className="max-w-full truncate">{t.alias}</Badge>
        <Badge variant="secondary" className="shrink-0">{t.env_tier}</Badge>
        {t.exec_hint ? <Badge variant="outline" className="max-w-full truncate">{t.exec_hint}</Badge> : null}
        {t.blocked_reason ? (
          <Badge variant="destructive" className="shrink-0" title={t.blocked_reason}>
            <Term id="blocked" />
          </Badge>
        ) : null}
      </div>
      {t.report_preview ? (
        <div
          role="button"
          tabIndex={0}
          title="点击在查看器打开报告全文"
          className="mt-2 cursor-pointer break-words text-xs text-muted-foreground hover:underline"
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            onOpenViewer({ kind: "report", ticket: t.id, title: `报告 · ${t.title}` });
          }}
          onKeyDown={(e: React.KeyboardEvent) => {
            if (e.key === "Enter") {
              e.stopPropagation();
              onOpenViewer({ kind: "report", ticket: t.id, title: `报告 · ${t.title}` });
            }
          }}
        >
          {t.report_preview}
        </div>
      ) : null}
      <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {t.user} · {t.channel}
        </span>
        <span className="shrink-0 tabular-nums">{fmtDuration(t.total_ms)}</span>
      </div>
      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
        <UsageChips usage={t.usage} />
        <span
          role="button"
          tabIndex={0}
          className="ml-auto shrink-0 cursor-pointer underline underline-offset-2"
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            window.open(auditUrl(t.id, "json"), "_blank");
          }}
          onKeyDown={(e: React.KeyboardEvent) => {
            if (e.key === "Enter") {
              e.stopPropagation();
              window.open(auditUrl(t.id, "json"), "_blank");
            }
          }}
        >
          审计包
        </span>
        <span
          role="button"
          tabIndex={0}
          className="shrink-0 cursor-pointer underline underline-offset-2"
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            window.open(auditUrl(t.id, "jsonl"), "_blank");
          }}
          onKeyDown={(e: React.KeyboardEvent) => {
            if (e.key === "Enter") {
              e.stopPropagation();
              window.open(auditUrl(t.id, "jsonl"), "_blank");
            }
          }}
        >
          jsonl
        </span>
      </div>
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
      <CardContent className="grid gap-3 p-4 pt-0 sm:grid-cols-2 lg:grid-cols-4">
        {budgets.map((b) => {
          const cap = b.hard ?? b.soft ?? 0;
          const pct = cap > 0 ? Math.min(100, (b.used / cap) * 100) : 0;
          return (
            <div key={b.user}>
              <div className="flex justify-between gap-2 text-xs">
                <span className="min-w-0 truncate">{b.user}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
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

function EventsTable({ rows, onOpenViewer }: { rows: EventRow[]; onOpenViewer: (v: ViewerRequest) => void }) {
  const [older, setOlder] = React.useState<EventRow[]>([]);
  const [eof, setEof] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState("");
  // 新→旧排布:快照(升序)反转在前,「加载更多」补的更旧页(desc)续在后。
  const display = [...rows].reverse().concat(older);
  const cursor = display.length ? Math.min(...display.map((e) => e.id)) : Number.MAX_SAFE_INTEGER;
  const loadMore = (): void => {
    setBusy(true);
    fetchEventsPage(cursor, 100)
      .then((p) => {
        setOlder((o) => [...o, ...p.events]);
        setEof(p.eof);
        setMsg("");
      })
      .catch((e: Error) => setMsg(`加载失败:${e.message}`))
      .finally(() => setBusy(false));
  };
  return (
    <div className="grid gap-2">
      {display.length === 0 ? (
        <div className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">
          还没有事件:事件只追加留痕,提交第一单后这里会记下每一步。
        </div>
      ) : (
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
            {display.map((e) => (
              <TableRow key={e.id}>
                <TableCell className="tabular-nums text-xs text-muted-foreground">{fmtTime(e.ts)}</TableCell>
                <TableCell>
                  <Badge variant="outline" className="max-w-full truncate">{e.type}</Badge>
                </TableCell>
                <TableCell className="max-w-48 min-w-0 truncate text-xs">{e.subject ?? "—"}</TableCell>
                <TableCell className="max-w-96 truncate font-mono text-xs text-muted-foreground">
                  <button
                    type="button"
                    title="点击在查看器打开数据全文"
                    className="block w-full truncate text-left hover:underline"
                    onClick={() => onOpenViewer({ kind: "event-data", title: `事件数据 · ${e.type} · ${fmtTime(e.ts)}`, text: JSON.stringify(e.data, null, 2) })}
                  >
                    {JSON.stringify(e.data)}
                  </button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <div className="flex items-center gap-2">
        {!eof ? (
          <Button size="sm" variant="outline" onClick={loadMore} disabled={busy}>
            {busy ? "加载中…" : "加载更多"}
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">已到事件尽头({display.length} 条)</span>
        )}
        {msg ? <span className="text-xs text-destructive">{msg}</span> : null}
      </div>
    </div>
  );
}

function TriggersTable({ rows, onOpenViewer }: { rows: TriggerView[]; onOpenViewer: (v: ViewerRequest) => void }) {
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
            <TableCell className="max-w-48 min-w-0 truncate text-xs">
              {t.source}/{t.kind}
            </TableCell>
            <TableCell>
              <Badge variant={t.status === "routed" ? "default" : t.status === "failed" ? "destructive" : "secondary"}>{t.status}</Badge>
            </TableCell>
            <TableCell className="max-w-64 truncate text-xs text-muted-foreground">
              {t.verdict ? (
                <button
                  type="button"
                  title="点击在查看器打开裁决全文"
                  className="block w-full truncate text-left hover:underline"
                  onClick={() => onOpenViewer({ kind: "trigger-verdict", title: `触发裁决 · ${t.source}/${t.kind}`, text: `${t.verdict_by ? `${t.verdict_by}: ` : ""}${t.verdict}` })}
                >
                  {t.verdict}
                </button>
              ) : (
                "—"
              )}
            </TableCell>
            <TableCell className="max-w-40 min-w-0 truncate text-xs">{t.ticket_id ?? "—"}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function UsageTable({ rows, userFilter }: { rows: UsageGroup[]; userFilter?: string[] | null }) {
  const visible = userFilter?.length ? rows.filter((u) => userFilter.includes(u.user)) : rows;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>人/渠道</TableHead>
          <TableHead>用途</TableHead>
          <TableHead>模型类</TableHead>
          <TableHead>
            <Term id="basis" />
          </TableHead>
          <TableHead className="text-right">调用</TableHead>
          <TableHead className="text-right">tokens</TableHead>
          <TableHead className="text-right">成本</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {visible.map((u, i) => (
          <TableRow key={`${u.user}-${u.channel}-${u.purpose}-${i}`}>
            <TableCell className="max-w-48 min-w-0 truncate text-xs">
              {u.user} · {u.channel}
            </TableCell>
            <TableCell className="max-w-32 min-w-0 truncate text-xs">{u.purpose}</TableCell>
            <TableCell className="max-w-32 min-w-0 truncate text-xs">{u.model_class ?? "—"}</TableCell>
            <TableCell>
              {BASIS_TERM_ID[u.basis] ? (
                <Term id={BASIS_TERM_ID[u.basis]} />
              ) : (
                <Badge variant="outline">{u.basis}</Badge>
              )}
            </TableCell>
            <TableCell className="shrink-0 text-right tabular-nums">{u.calls}</TableCell>
            <TableCell className="shrink-0 text-right tabular-nums">{fmtTokens(u.tokens_in + u.tokens_out)}</TableCell>
            <TableCell className="shrink-0 text-right tabular-nums">{fmtCost(u.cost)}</TableCell>
          </TableRow>
        ))}
        {!visible.length && (
          <TableRow>
            <TableCell colSpan={7} className="text-center text-xs text-muted-foreground">
              {userFilter?.length ? "过滤下没有用量行(清掉过滤看全部)" : "还没有用量:模型调用记账后这里按口径分列。"}
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}

function ResourcePanel({ summary }: { summary: ResourceSummary }) {
  const catById = new Map(summary.resources.map((r) => [r.id, r.category]));
  const byId = new Map(summary.resources.map((r) => [r.id, r]));
  const info = (id: string): { title: string | null; description: string | null } | undefined => byId.get(id);
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="资源总数" value={summary.total} />
        <StatCard label="已分配(有 grant 覆盖)" value={summary.assigned} />
        <StatCard label="未分配" value={summary.unassigned.length} sub="进了 catalog 但无任何 grant 覆盖" />
      </div>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-xs font-medium text-muted-foreground">资源目录(按分类分组;声明缺/词表外=「未分类」兜底)</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <GroupedIdBadges ids={summary.resources.map((r) => r.id)} category={(id) => catById.get(id)} info={info} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-xs font-medium text-muted-foreground">未分配资源(无任何 grant 覆盖,含组 / *)</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <GroupedIdBadges ids={summary.unassigned} category={(id) => catById.get(id)} info={info} />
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
                    <TableCell className="max-w-48 min-w-0 truncate font-mono text-xs">{x.name}</TableCell>
                    <TableCell className="max-w-48 min-w-0 truncate text-xs">{x.source}</TableCell>
                    <TableCell className="max-w-48 min-w-0 truncate text-xs">{x.aliases.length ? x.aliases.join(",") : "*"}</TableCell>
                    <TableCell className="max-w-48 min-w-0 truncate text-xs">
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
                    <TableCell className="max-w-48 min-w-0 truncate font-mono text-xs">{d.subject}</TableCell>
                    <TableCell className="max-w-48 min-w-0 truncate font-mono text-xs">{d.resource_id}</TableCell>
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

/** issue#153 插件页面区域:列出插件声明的页面(api.page),按需 iframe 渲染(sandbox;不带 Authorization —— 默认不发 Bearer)。 */
function PluginPagesPanel(): React.ReactElement {
  const [pages, setPages] = React.useState<PanelPluginPage[]>([]);
  const [active, setActive] = React.useState<string>("");
  React.useEffect(() => {
    fetchPluginPages().then(setPages).catch(() => setPages([]));
  }, []);
  const cur = pages.find((p) => p.path === active);
  return (
    <div className="grid gap-3">
      {pages.length === 0 ? (
        <p className="text-xs text-muted-foreground">没有已声明的插件页面(插件在 setup 里调 api.page 声明 name/title/path/html 即在此出现)。</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {pages.map((p) => (
            <Button key={p.path} size="sm" variant={active === p.path ? "default" : "outline"} onClick={() => setActive(p.path)}>
              {p.title}
            </Button>
          ))}
        </div>
      )}
      {cur ? (
        <div className="rounded-md border">
          <div className="border-b px-3 py-1 text-xs text-muted-foreground">{cur.plugin} · {cur.path}</div>
          <iframe title={cur.title} src={cur.path} sandbox="allow-scripts allow-forms" className="h-[70vh] w-full rounded-b-md border-0 bg-background" />
        </div>
      ) : pages.length > 0 ? (
        <p className="text-xs text-muted-foreground">选一个页面查看。</p>
      ) : null}
    </div>
  );
}

/** issue#150 面板「技能」tab:已装清单(含 env 需求:只键名+设/未设,行内设值走 /panel/env)+ 市场浏览/安装更新。 */
function SkillPanel(): React.ReactElement {
  const [view, setView] = React.useState<PanelSkillsView | null>(null);
  const [market, setMarket] = React.useState<PanelMarketView | null>(null);
  const [search, setSearch] = React.useState("");
  const [category, setCategory] = React.useState("");
  const [msg, setMsg] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [inputs, setInputs] = React.useState<Record<string, string>>({});
  const [grantSubj, setGrantSubj] = React.useState<Record<string, string>>({});
  const refresh = React.useCallback(() => {
    fetchSkills().then(setView).catch(() => setView(null));
  }, []);
  const loadMarket = React.useCallback(() => {
    fetchSkillMarket({ search: search.trim() || undefined, category: category || undefined }).then(setMarket).catch(() => setMarket(null));
  }, [search, category]);
  React.useEffect(() => {
    refresh();
  }, [refresh]);
  React.useEffect(() => {
    loadMarket();
  }, [loadMarket]);
  const setKey = async (key: string): Promise<void> => {
    const v = inputs[key] ?? "";
    if (!v) return;
    const r = await setEnv(key, v);
    setMsg(r.ok ? `已写入 ${key}（值只设不回显）` : `失败：${r.error ?? "需要 admin 权限"}`);
    setInputs((p) => ({ ...p, [key]: "" }));
    refresh();
  };
  const grantAct = async (op: "grant-add" | "grant-remove", name: string): Promise<void> => {
    const subject = (grantSubj[name] ?? "").trim();
    if (!subject) {
      setMsg("先填授权对象（person 名或 @组名）");
      return;
    }
    setBusy(true);
    try {
      const r = await skillAction({ op, name, subject });
      setMsg(r.ok === false ? `失败：${r.error ?? ""}` : (r.message ?? `${op === "grant-add" ? "已授权" : "已撤权"} ${subject} → ${name}`));
      refresh();
    } catch (e) {
      setMsg(`失败：${String((e as Error)?.message ?? e)}`);
    } finally {
      setBusy(false);
    }
  };

  const act = async (op: "install" | "update" | "remove", name: string): Promise<void> => {
    setBusy(true);
    try {
      const r = await skillAction({ op, name });
      setMsg(r.ok === false ? `失败：${r.error ?? ""}` : (r.message ?? `${op === "remove" ? "已移除" : op === "update" ? "已更新" : "已安装"} ${name}`));
      refresh();
      loadMarket();
    } catch (e) {
      setMsg(`失败：${String((e as Error)?.message ?? e)}`);
    } finally {
      setBusy(false);
    }
  };
  const installed = view?.installed ?? [];
  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">已装技能（{installed.length}）</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 p-4 pt-0">
          {view?.hint ? <p className="text-xs text-muted-foreground">{view.hint}</p> : null}
          {installed.map((s) => (
            <div key={s.name} className="grid gap-1 rounded-md border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{s.name}</span>
                <Badge variant="secondary">{s.category}</Badge>
                {s.scope ? <Badge variant="outline">scope: {s.scope}</Badge> : null}
                <span className="text-xs text-muted-foreground">
                  {s.version ? `v${s.version}` : ""} {s.sha256 ? `sha ${s.sha256}` : ""} {s.source ? `· ${s.source}` : ""}
                </span>
                <span className="ml-auto text-xs text-muted-foreground">{s.relPath}</span>
              </div>
              {s.description ? <div className="text-xs text-muted-foreground">{s.description}</div> : null}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted-foreground">授权：{s.grants.length === 0 ? "无显式 grant（读取按默认策略）" : s.grants.map((g) => `${g.subject}(${g.level})`).join("、")}</span>
                <input value={grantSubj[s.name] ?? ""} onChange={(ev: React.ChangeEvent<HTMLInputElement>) => setGrantSubj((p) => ({ ...p, [s.name]: ev.target.value }))} placeholder="对象（alice / @dev）" className="h-7 w-40 rounded-md border bg-background px-2 text-xs" />
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void grantAct("grant-add", s.name)}>授权</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void grantAct("grant-remove", s.name)}>撤权</Button>
              </div>
              {s.env.length === 0 ? (
                <div className="text-xs text-muted-foreground">无需环境变量</div>
              ) : (
                <div className="grid gap-1">
                  {s.env.map((e) => (
                    <div key={e.key} className="flex flex-wrap items-center gap-2 text-xs">
                      <code>{e.key}</code>
                      {e.required ? <Badge variant="outline">必填</Badge> : null}
                      {e.secret ? <Badge variant="outline">secret</Badge> : null}
                      {e.set ? (
                        <span className="text-success">已设</span>
                      ) : (
                        <>
                          <span className="text-warning">未设</span>
                          <input
                            value={inputs[e.key] ?? ""}
                            onChange={(ev: React.ChangeEvent<HTMLInputElement>) => setInputs((p) => ({ ...p, [e.key]: ev.target.value }))}
                            type="password"
                            placeholder="值（不回显）"
                            className="h-7 rounded-md border bg-background px-2 text-xs"
                          />
                          <Button size="sm" variant="outline" onClick={() => void setKey(e.key)}>设置</Button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">技能市场{market?.source ? `（来源：${market.source}）` : ""}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          <div className="flex flex-wrap items-center gap-2">
            <input value={search} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearch(e.target.value)} placeholder="搜索名称/描述" className="h-9 rounded-md border bg-background px-3 text-sm" />
            <select value={category} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setCategory(e.target.value)} className="h-9 rounded-md border bg-background px-2 text-sm">
              <option value="">全部分类</option>
              <option value="channels">channels</option>
              <option value="automation">automation</option>
              <option value="devtools">devtools</option>
              <option value="knowledge">knowledge</option>
              <option value="runners">runners</option>
              <option value="productivity">productivity</option>
              <option value="uncategorized">uncategorized</option>
            </select>
            {msg ? <span className="min-w-0 truncate text-xs text-muted-foreground">{msg}</span> : null}
          </div>
          {market?.error ? <p className="text-xs text-warning">{market.error}</p> : null}
          {market !== null && market.entries.length === 0 && !market.error ? <p className="text-xs text-muted-foreground">没有匹配的技能。</p> : null}
          {market && market.entries.length > 0 ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>技能</TableHead>
                  <TableHead>分类</TableHead>
                  <TableHead>版本</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {market.entries.map((m) => (
                  <TableRow key={m.name}>
                    <TableCell>
                      <div className="text-sm font-medium">{m.name}</div>
                      <div className="text-xs text-muted-foreground">{m.description}</div>
                    </TableCell>
                    <TableCell>{m.category}</TableCell>
                    <TableCell>{m.version}</TableCell>
                    <TableCell className="text-right">
                      {m.installed ? (
                        <span className="text-xs text-muted-foreground">已装</span>
                      ) : m.updatable ? (
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void act("update", m.name)}>更新</Button>
                      ) : (
                        <Button size="sm" disabled={busy} onClick={() => void act("install", m.name)}>安装</Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function EnvPanel() {
  const [view, setView] = React.useState<EnvView | null>(null);
  const [key, setKey] = React.useState("");
  const [value, setValue] = React.useState("");
  const [expires, setExpires] = React.useState("");
  const [msg, setMsg] = React.useState("");
  const refresh = React.useCallback(() => {
    fetchEnvView().then(setView).catch(() => setView(null));
  }, []);
  React.useEffect(() => {
    refresh();
  }, [refresh]);
  const write = async (): Promise<void> => {
    const r = await setEnv(key.trim(), value, expires.trim() || undefined);
    setMsg(r.ok ? `已写入并生效 ${r.hint ?? ""}（值只设不回显，secret 永不回显）` : `失败：${r.error ?? ""}`);
    setValue("");
    refresh();
  };
  const rm = async (k: string): Promise<void> => {
    await rmEnv(k);
    refresh();
  };
  // issue#101 按 scope 分组（排序已由聚合面给出：private 按插件 → shared → legacy），组头即作用域。
  const groups: { label: string; rows: EnvEntryView[] }[] = [];
  for (const e of view?.entries ?? []) {
    const label = e.scope === "private" ? `private · ${e.plugin ?? ""}` : e.scope === "shared" ? "shared 共享（显式声明才可读）" : "legacy 全局（旧形照读，建议迁移 <插件名>:<KEY>）";
    const last = groups.at(-1);
    if (last && last.label === label) last.rows.push(e);
    else groups.push({ label, rows: [e] });
  }
  const status = (e: EnvEntryView): string => (!e.set ? "未设置" : e.expired ? "已过期（读取视同缺失）" : e.remaining_ms != null ? `剩余 ${fmtDuration(e.remaining_ms)}` : "—");
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">运行环境变量（可看可设：值只设不读，secret 全打码，其余只给残影；过期即失效）</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 p-4 pt-0">
        <div className="flex flex-wrap items-center gap-2">
          <input value={key} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKey(e.target.value)} placeholder="KEY（scope 形 <插件名>:<KEY> 或旧全局形）" className="h-9 rounded-md border bg-background px-3 text-sm" />
          <input value={value} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setValue(e.target.value)} type="password" placeholder="值（不回显；填新值=更新/轮换）" className="h-9 rounded-md border bg-background px-3 text-sm" />
          <input value={expires} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setExpires(e.target.value)} placeholder="过期（TTL 7d/24h/30m 或 ISO，可空）" className="h-9 w-56 rounded-md border bg-background px-3 text-sm" />
          <Button size="sm" onClick={() => void write()}>写入并生效</Button>
          {msg ? <span className="min-w-0 truncate text-xs text-muted-foreground">{msg}</span> : null}
        </div>
        {groups.map((g) => (
          <div key={g.label} className="grid gap-1">
            <div className="text-xs font-medium text-muted-foreground">{g.label}</div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>KEY</TableHead>
                  <TableHead>残影</TableHead>
                  <TableHead>必填</TableHead>
                  <TableHead>说明</TableHead>
                  <TableHead>过期</TableHead>
                  <TableHead>更新</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {g.rows.map((r, i) => (
                  <TableRow key={`${r.key}#${i}`}>
                    <TableCell className="max-w-64 min-w-0 truncate font-mono text-xs">
                      {r.key}
                      {!r.set ? <Badge variant="outline" className="ml-1 shrink-0">缺</Badge> : null}
                      {r.secret ? <Badge variant="secondary" className="ml-1 shrink-0">secret</Badge> : null}
                    </TableCell>
                    <TableCell className="max-w-40 min-w-0 truncate font-mono text-xs text-muted-foreground">{r.hint ?? "—"}</TableCell>
                    <TableCell className="shrink-0 text-xs text-muted-foreground">{r.required ? "必填" : "—"}</TableCell>
                    <TableCell className="max-w-52 min-w-0 truncate text-xs text-muted-foreground">{r.desc ?? "—"}</TableCell>
                    <TableCell className={`shrink-0 text-xs ${r.expired || (!r.set && r.required) ? "text-destructive" : "text-muted-foreground"}`}>{status(r)}</TableCell>
                    <TableCell className="shrink-0 text-xs text-muted-foreground">{fmtTime(r.updated_ts)}</TableCell>
                    <TableCell className="text-right">
                      <Button variant="ghost" size="sm" onClick={() => { setKey(r.key); setValue(""); }}>设置</Button>
                      {r.set ? <Button variant="ghost" size="sm" onClick={() => void rm(r.key)}>删除</Button> : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ))}
        {!groups.length && (
          <div className="text-xs text-muted-foreground">（没有登记的运行环境变量，也没有插件 env 声明）</div>
        )}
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
  /** issue#97:声明面分类(plugins.json 同名字段经 /v1/admin/plugin 透传;缺/词表外落「未分类」兜底桶)。 */
  category?: string;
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

function PluginsPanel({ onShowRegistry }: { onShowRegistry: (plugin: string) => void }) {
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
          <div className="break-all font-mono text-xs text-muted-foreground">{data?.market_url ?? "…"}</div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={draft}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(e.target.value)}
              placeholder="新商店地址（marketplace.json URL）"
              className="h-9 w-96 max-w-full rounded-md border bg-background px-3 text-sm"
            />
            <Button size="sm" onClick={() => void post({ op: "market", url: draft }, `商店已切换 → ${draft}`)}>切换</Button>
            <Button size="sm" variant="outline" onClick={() => void post({ op: "market", url: "default" }, "已回到内置官方市场")}>恢复默认</Button>
            {msg ? <span className="min-w-0 truncate text-xs text-muted-foreground">{msg}</span> : null}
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
                  <TableCell className="max-w-48 min-w-0 font-mono text-xs">
                    <span className="block truncate">{p.name}</span>
                    {p.author ? <span className="block truncate text-muted-foreground">by {p.author}</span> : null}
                  </TableCell>
                  <TableCell className="shrink-0 text-xs tabular-nums">{p.version ?? "-"}</TableCell>
                  <TableCell className="max-w-md min-w-0 truncate text-xs text-muted-foreground">{p.description ?? ""}</TableCell>
                  <TableCell className="max-w-32 min-w-0 truncate text-xs">{(p.permissions ?? []).join(", ") || "-"}</TableCell>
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
              {groupedTableRows(data?.installed ?? [], (p) => p.category, 5, (p) => (
                <TableRow key={p.module}>
                  <TableCell className="max-w-48 min-w-0 truncate font-mono text-xs">{p.name ?? p.module}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{p.enabled ? (p.installed ? "启用" : "启用·文件缺失") : "停用"}</Badge>
                  </TableCell>
                  <TableCell className="max-w-32 min-w-0 truncate text-xs">{(p.permissions ?? []).join(", ") || "-"}</TableCell>
                  <TableCell className="max-w-32 min-w-0 truncate text-xs text-muted-foreground">
                    {p.source ? `${p.source.kind}${p.source.version ? `@${p.source.version}` : ""}` : "builtin"}
                  </TableCell>
                  <TableCell className="space-x-1 text-right">
                    <Button size="sm" variant="ghost" onClick={() => onShowRegistry(p.name ?? p.module)}>注册</Button>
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

/** 投递状态词面(与 api.ts DeliverRow.state 同源;「未投」= 无投递效果,「在途」= 队列行未收口,×N>1 = 重复投递)。 */
const DELIVER_STATE_LABEL: Record<DeliverRow["state"], string> = {
  delivered: "已投",
  inflight: "在途",
  failed: "投递失败",
  none: "未投",
};

/** issue#236「投递账」分节:一条产物投了哪些目标、哪些没投、投了几次,一行一投递记录(×N=尝试次数,>1 即重投)。
 * 数据源 = /panel/audit?format=json(与 auditBundle 同源;三类行各 ≤500 条服务端 clamp)。点开票详情时拉一次,不在 5 秒轮询里。 */
function DeliverLedger({ ticket }: { ticket: string }) {
  const [rows, setRows] = React.useState<DeliverRow[] | null>(null);
  const [msg, setMsg] = React.useState("");
  React.useEffect(() => {
    let alive = true;
    setRows(null);
    setMsg("");
    fetchDeliver(ticket).then(
      (r) => {
        if (alive) setRows(r);
      },
      (e: Error) => {
        if (alive) {
          setRows([]);
          setMsg(e.message);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [ticket]);
  if (rows === null) return <div className="text-xs text-muted-foreground">投递账加载中…</div>;
  if (msg) return <div className="text-xs text-destructive">投递账读取失败:{msg}</div>;
  if (!rows.length) return <div className="text-xs text-muted-foreground">无投递记录:本票没有产物关联,或产物未指向投递目标。</div>;
  const n = (s: DeliverRow["state"]) => rows.filter((r) => r.state === s).length;
  return (
    <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">
        {rows.length} 条投递:已投 {n("delivered")} · 未投 {n("none")} · 在途 {n("inflight")}
        {rows.some((r) => r.attempts > 1) ? ` · 重复投递 ${rows.filter((r) => r.attempts > 1).length}(×N=尝试次数)` : ""}
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>产物</TableHead>
            <TableHead>目标</TableHead>
            <TableHead>投递</TableHead>
            <TableHead className="text-right">im 回执</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.slice(0, 20).map((r, i) => (
            <TableRow key={`${r.artifact}|${r.target}|${i}`}>
              <TableCell className="max-w-56 truncate font-mono text-xs" title={r.assignment ? `派遣 ${r.assignment}` : "票级关联(无派遣)"}>
                {r.artifact}
              </TableCell>
              <TableCell className="shrink-0 text-xs">{r.target || "(无具体目标)"}</TableCell>
              <TableCell className="shrink-0">
                <Badge variant={r.state === "delivered" ? "outline" : r.state === "failed" ? "destructive" : "secondary"}>
                  {DELIVER_STATE_LABEL[r.state]}
                  {r.attempts > 1 ? ` ×${r.attempts}` : ""}
                </Badge>
              </TableCell>
              <TableCell className="shrink-0 text-right text-xs">{r.notify === "sent" ? "已发" : r.notify === "claim" ? "占位(在途)" : "无回执"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {rows.length > 20 ? <p className="text-xs text-muted-foreground">仅显示前 20 行(共 {rows.length} 行);全量见「审计行」或导出审计包。</p> : null}
    </div>
  );
}

/** issue#84「审计行」截断点:审计包行列表(jsonl 一行一记录),截断行点开看全文;超窗「查看全部」走查看器。 */
function AuditRows({ ticket, onOpenViewer }: { ticket: string; onOpenViewer: (v: ViewerRequest) => void }) {
  const [lines, setLines] = React.useState<string[] | null>(null);
  const [msg, setMsg] = React.useState("");
  React.useEffect(() => {
    let alive = true;
    fetch(auditTextUrl(ticket))
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`audit ${r.status}`))))
      .then((t) => {
        if (alive) setLines(t.split("\n").filter(Boolean));
      })
      .catch((e: Error) => {
        if (alive) {
          setLines([]);
          setMsg(e.message);
        }
      });
    return () => {
      alive = false;
    };
  }, [ticket]);
  if (lines === null) return <div className="text-xs text-muted-foreground">审计行加载中…</div>;
  return (
    <div className="grid gap-2">
      {msg ? <div className="text-xs text-destructive">审计包读取失败:{msg}</div> : null}
      {lines.slice(0, 20).map((line, i) => (
        <button
          key={i}
          type="button"
          title="点击在查看器打开该审计行全文"
          className="block w-full truncate rounded-md bg-muted px-2 py-1 text-left font-mono text-xs hover:underline"
          onClick={() => onOpenViewer({ kind: "audit-line", title: `审计行 · ${ticket} #${i + 1}`, text: line })}
        >
          {line}
        </button>
      ))}
      {!lines.length && !msg ? <div className="text-xs text-muted-foreground">审计包为空。</div> : null}
      {lines.length > 20 ? (
        <div>
          <Button size="sm" variant="outline" onClick={() => onOpenViewer({ kind: "audit", ticket, title: `审计包 · ${ticket}` })}>
            查看全部 {lines.length} 行
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** issue#34「运行文件」:被忽略文件分类面板(磁盘总占用/日志尾行/安全清理)+ drift 提示条(域事件驱动)。 */
function RunsPanel({ onOpenViewer }: { onOpenViewer: (v: ViewerRequest) => void }) {
  const [listing, setListing] = React.useState<IgnoredListing | null>(null);
  const [msg, setMsg] = React.useState("");
  const [tail, setTail] = React.useState<LogTail | null>(null);
  const [drift, setDrift] = React.useState<{ ticket: string; files: { path: string; status: string }[]; diff: string; truncated: boolean } | null>(null);
  // issue#113 #5 文件树:目录折叠成树(node_modules 默认一行,点开看子项;展开状态记忆);slice 语义=顶层条目数。
  const tree = React.useMemo(() => buildFileTree(listing?.files ?? []), [listing]);
  const fileByPath = React.useMemo(() => new Map((listing?.files ?? []).map((f) => [f.path, f])), [listing]);
  const [openDirs, setOpenDirs] = React.useState<Set<string>>(new Set());
  const [showAllTop, setShowAllTop] = React.useState(false);
  const toggleDir = (path: string): void => {
    setOpenDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  const treeRows = flattenTree(showAllTop ? tree : tree.slice(0, 20), openDirs);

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
            <p className="mt-1 text-xs text-muted-foreground">
              <Term id="drift" /> = 工程目录运行期被改(详见术语表);<Term id="drift-scan" /> 发现后在这里提示,补丁已保底、改动不会丢。
            </p>
          </CardHeader>
          <CardContent className="grid gap-2 p-4 pt-0">
            <div className="flex flex-wrap gap-1">
              {drift.files.slice(0, 20).map((f) => (
                <Badge key={f.path} variant="outline" className="max-w-full truncate font-mono text-xs">
                  {f.status} {f.path}
                </Badge>
              ))}
              {drift.files.length > 20 ? (
                <Button size="sm" variant="outline" onClick={() => onOpenViewer({ kind: "drift-files", ticket: drift.ticket, title: `漂移文件清单 · ${drift.ticket}` })}>
                  查看全部 {drift.files.length} 项
                </Button>
              ) : null}
            </div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">
              {drift.diff}
              {drift.truncated ? "\n…(diff 摘要截断,点「查看全量 diff」取全文)" : ""}
            </pre>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => onOpenViewer({ kind: "drift-diff", ticket: drift.ticket, title: `漂移 diff · ${drift.ticket}` })}>
                查看全量 diff
              </Button>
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
            {msg ? <span className="min-w-0 truncate text-xs text-muted-foreground">{msg}</span> : null}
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
                  <TableCell className="min-w-0 truncate">{IGNORED_CATEGORY_LABEL[c.category]}</TableCell>
                  <TableCell className="shrink-0 tabular-nums text-xs">{c.count}</TableCell>
                  <TableCell className="shrink-0 text-right tabular-nums text-xs">{fmtBytes(c.bytes)}</TableCell>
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
              {treeRows.map(({ node, depth }) => {
                const f = node.dir ? undefined : fileByPath.get(node.path);
                return node.dir ? (
                  <TableRow key={node.path} className="cursor-pointer" onClick={() => toggleDir(node.path)}>
                    <TableCell className="max-w-md min-w-0 truncate font-mono text-xs" style={{ paddingLeft: 8 + depth * 16 }}>
                      {openDirs.has(node.path) ? "▾" : "▸"} {node.name}/
                      <Badge variant="secondary" className="ml-2">{countFiles(node)} 个文件</Badge>
                    </TableCell>
                    <TableCell className="min-w-0 truncate text-xs text-muted-foreground">目录</TableCell>
                    <TableCell className="shrink-0 text-xs text-muted-foreground">—</TableCell>
                    <TableCell className="shrink-0 text-xs text-muted-foreground">—</TableCell>
                    <TableCell className="text-right text-xs text-muted-foreground">点击展开/折叠</TableCell>
                  </TableRow>
                ) : (
                  <TableRow key={node.path}>
                    <TableCell className="max-w-md min-w-0 truncate font-mono text-xs" style={{ paddingLeft: 8 + depth * 16 }}>
                      {node.name}
                      {f?.sensitive ? <Badge variant="destructive" className="ml-2">敏感·仅元信息</Badge> : null}
                    </TableCell>
                    <TableCell className="min-w-0 truncate text-xs">{f ? IGNORED_CATEGORY_LABEL[f.category] : ""}</TableCell>
                    <TableCell className="shrink-0 tabular-nums text-xs">{f ? fmtBytes(f.size) : ""}</TableCell>
                    <TableCell className="shrink-0 text-xs text-muted-foreground">{f ? fmtTime(f.mtime) : ""}</TableCell>
                    <TableCell className="space-x-1 text-right">
                      {f && !f.sensitive ? (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => void showTail(f.path)}>尾行</Button>
                          {f.category === "artifacts" ? (
                            <Button size="sm" variant="ghost" onClick={() => downloadIgnored(f.path)}>下载</Button>
                          ) : null}
                        </>
                      ) : null}
                      {f?.deletable ? (
                        <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void cleanPaths([f.path], f.path)}>清理</Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
              {!listing?.files.length && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-xs text-muted-foreground">（无被忽略文件）</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {tree.length > 20 ? (
            <Button size="sm" variant="outline" className="mt-3" onClick={() => setShowAllTop((v) => !v)}>
              {showAllTop ? "收起" : `查看全部 ${tree.length} 项(顶层条目)`}
            </Button>
          ) : null}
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
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{tail.lines.join("\n") || "(空)"}</pre>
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

/** issue#84 §6 终态回溯:历史检索(库内票行 ∪ GC 归档;按票 id/时间/状态找,终态票被 GC 回收仍可看归档)。 */
function HistoryPanel({ stage, onOpen, onOpenViewer }: { stage: string; onOpen: (id: string) => void; onOpenViewer: (v: ViewerRequest) => void }) {
  const [q, setQ] = React.useState({ ticket: "", stage, since: "", until: "" });
  const [res, setRes] = React.useState<HistoryResult | null>(null);
  const [msg, setMsg] = React.useState("");
  const run = React.useCallback((query: { ticket: string; stage: string; since: string; until: string }) => {
    fetchHistory({
      ...(query.ticket ? { ticket: query.ticket } : {}),
      ...(query.stage ? { stage: query.stage } : {}),
      ...(query.since ? { since: `${query.since}T00:00:00.000Z` } : {}),
      ...(query.until ? { until: `${query.until}T23:59:59.999Z` } : {}),
      limit: 200,
    })
      .then((r) => {
        setRes(r);
        setMsg("");
      })
      .catch((e: Error) => setMsg(`检索失败:${e.message}`));
  }, []);
  React.useEffect(() => {
    setQ((prev) => ({ ...prev, stage }));
    void run({ ...q, stage });
    // 焦点区联动:stage 过滤态直达(输入框其余值随行)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-xs text-muted-foreground">
          票 id(可截断)
          <input value={q.ticket} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQ({ ...q, ticket: e.target.value })} placeholder="如 tkt_" className="h-9 w-44 rounded-md border bg-background px-3 text-sm" />
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          状态
          <select value={q.stage} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setQ({ ...q, stage: e.target.value })} className="h-9 rounded-md border bg-background px-2 text-sm">
            <option value="">全部</option>
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {STAGE_LABEL[s]}({s})
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          起始日
          <input type="date" value={q.since} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQ({ ...q, since: e.target.value })} className="h-9 rounded-md border bg-background px-2 text-sm" />
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          截止日
          <input type="date" value={q.until} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQ({ ...q, until: e.target.value })} className="h-9 rounded-md border bg-background px-2 text-sm" />
        </label>
        <Button size="sm" onClick={() => void run(q)}>检索</Button>
        {msg ? <span className="text-xs text-destructive">{msg}</span> : null}
      </div>
      {res ? (
        <>
          <div className="text-xs text-muted-foreground">命中 {res.total} 条(显示 {res.entries.length} 条;库内票行与 GC 归档并集,归档只在被回收后仍是唯一回溯面)</div>
          {res.entries.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>票 id</TableHead>
                  <TableHead>标题</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>人/渠道</TableHead>
                  <TableHead>创建</TableHead>
                  <TableHead>更新</TableHead>
                  <TableHead>来源</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {res.entries.map((e: HistoryEntry) => (
                  <TableRow key={`${e.source}-${e.id}`}>
                    <TableCell className="max-w-44 min-w-0 truncate font-mono text-xs">{e.id}</TableCell>
                    <TableCell className="max-w-56 min-w-0 truncate text-xs">{e.title ?? "(票行不在,仅归档)"}</TableCell>
                    <TableCell>
                      {e.stage ? (
                        <Badge variant="outline" className={cn("max-w-full truncate", STAGE_TONE[e.stage])}>
                          <Term id={STAGE_TERM_ID[e.stage] ?? e.stage} />
                        </Badge>
                      ) : (
                        <Badge variant="secondary">已回收</Badge>
                      )}
                    </TableCell>
                    <TableCell className="max-w-40 min-w-0 truncate text-xs">{e.user ? `${e.user} · ${e.channel ?? ""}` : "—"}</TableCell>
                    <TableCell className="shrink-0 text-xs text-muted-foreground">{fmtTime(e.created_ts)}</TableCell>
                    <TableCell className="shrink-0 text-xs text-muted-foreground">{fmtTime(e.updated_ts)}</TableCell>
                    <TableCell>
                      <Badge variant={e.archived ? "secondary" : "outline"}>{e.archived ? "库+归档" : "库"}</Badge>
                    </TableCell>
                    <TableCell className="space-x-1 text-right">
                      {e.source === "db" ? (
                        <Button size="sm" variant="ghost" onClick={() => onOpen(e.id)}>详情</Button>
                      ) : null}
                      {e.archived ? (
                        <Button size="sm" variant="ghost" onClick={() => onOpenViewer({ kind: "history-archive", ticket: e.id, title: `归档 · ${e.id}` })}>归档</Button>
                      ) : null}
                      <a className="text-xs underline underline-offset-2" href={auditUrl(e.id, "jsonl")}>审计包</a>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <div className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">没有命中:换票 id 片段/放宽时间/状态再试;库里没有的票,只要 GC 归档还在就能回溯。</div>
          )}
        </>
      ) : (
        <div className="text-xs text-muted-foreground">检索中…</div>
      )}
    </div>
  );
}

/** issue#84 §7 注册面盘点:cron/trigger/hook/channel 四类只读聚合;与 plugins Tab 双向互链。 */
function RegistryPanel({ pluginFilter, clearFilter, goTab }: { pluginFilter: string | null; clearFilter: () => void; goTab: (t: string) => void }) {
  const [view, setView] = React.useState<RegistryView | null>(null);
  const [msg, setMsg] = React.useState("");
  const refresh = React.useCallback(() => {
    fetchRegistry()
      .then(setView)
      .catch((e: Error) => setMsg(`注册面不可达:${e.message}`));
  }, []);
  React.useEffect(() => {
    refresh();
  }, [refresh]);
  const mine = (name: string | null | undefined): boolean => !pluginFilter || name === pluginFilter;
  return (
    <div className="grid gap-4">
      {pluginFilter ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>只看插件:{pluginFilter} 的注册项(触发来源不按插件归属,恒全量)</span>
          <Button size="sm" variant="ghost" onClick={clearFilter}>看全部</Button>
        </div>
      ) : null}
      {msg ? <div className="text-xs text-destructive">{msg}</div> : null}

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">调度(cron):api.every 与 hook schedule 同一调度器、同一持久面</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>schedule id</TableHead>
                <TableHead>来源</TableHead>
                <TableHead>周期</TableHead>
                <TableHead>下次触发</TableHead>
                <TableHead>插件</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groupedTableRows((view?.cron ?? []).filter((c) => mine(c.plugin) || (pluginFilter && c.source === "hook" && c.name === pluginFilter)), (c) => c.category, 5, (c) => (
                <TableRow key={c.name}>
                  <TableCell className="max-w-56 min-w-0 truncate font-mono text-xs">{c.name}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{c.source === "plugin" ? "plugin api.every" : c.source === "hook" ? "hook schedule" : "scheduler"}</Badge>
                  </TableCell>
                  <TableCell className="shrink-0 text-xs tabular-nums">{c.schedule ?? (c.every_s != null ? `@every ${c.every_s}s` : "—")}</TableCell>
                  <TableCell className="shrink-0 text-xs text-muted-foreground">{fmtTime(c.next_ts)}</TableCell>
                  <TableCell className="max-w-40 min-w-0 truncate text-xs">
                    {c.plugin ? (
                      <button type="button" className="hover:underline" onClick={() => goTab("plugins")}>{c.plugin}</button>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {!view?.cron.length && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-xs text-muted-foreground">没有登记的调度:api.every / hook schedule 声明后才会出现在这里。</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">触发(trigger):来源/类型与入队裁决分布</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>来源/类型</TableHead>
                <TableHead>入队计数(按裁决)</TableHead>
                <TableHead>最近裁决</TableHead>
                <TableHead>最近时刻</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groupedTableRows(view?.triggers ?? [], (t) => t.category, 4, (t) => (
                <TableRow key={`${t.source}/${t.kind}`}>
                  <TableCell className="max-w-56 min-w-0 truncate font-mono text-xs">{t.source}/{t.kind}</TableCell>
                  <TableCell className="max-w-56 min-w-0 truncate text-xs">
                    {Object.entries(t.counts).map(([k, n]) => `${k}×${n}`).join(" · ") || "—"}
                  </TableCell>
                  <TableCell className="max-w-56 min-w-0 truncate text-xs text-muted-foreground">
                    {t.last_verdict ? `${t.last_verdict_by ?? "?"}: ${t.last_verdict}` : "—"}
                  </TableCell>
                  <TableCell className="shrink-0 text-xs text-muted-foreground">{fmtTime(t.last_ts)}</TableCell>
                </TableRow>
              ))}
              {!view?.triggers.length && (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-xs text-muted-foreground">没有入队记录:插件 api.trigger / 渠道入站进队列后这里留下来源与裁决。</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">订阅(hook/onEvent):谁在听什么事件、命名空间与是否活跃</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>名字</TableHead>
                <TableHead>来源</TableHead>
                <TableHead>监听事件</TableHead>
                <TableHead>schedule</TableHead>
                <TableHead>权限(命名空间)</TableHead>
                <TableHead>状态</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groupedTableRows((view?.hooks ?? []).filter((h) => mine(h.source === "plugin" ? h.name : h.name)), (h) => h.category, 6, (h) => (
                <TableRow key={`${h.source}-${h.name}`}>
                  <TableCell className="max-w-48 min-w-0 truncate font-mono text-xs">
                    {h.source === "plugin" ? (
                      <button type="button" className="hover:underline" onClick={() => goTab("plugins")}>{h.name}</button>
                    ) : (
                      h.name
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">{h.source === "plugin" ? "plugin onEvent" : "hook"}</Badge>
                  </TableCell>
                  <TableCell className="max-w-56 min-w-0 truncate text-xs">{h.events.join(", ") || "—"}</TableCell>
                  <TableCell className="shrink-0 text-xs tabular-nums">{h.schedule ?? "—"}</TableCell>
                  <TableCell className="max-w-48 min-w-0 truncate text-xs">{h.permissions.join(", ") || "(无能力)"}</TableCell>
                  <TableCell>
                    <Badge variant={h.active ? "secondary" : "destructive"}>{h.active ? "活跃" : "未装载"}</Badge>
                  </TableCell>
                </TableRow>
              ))}
              {!view?.hooks.length && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-xs text-muted-foreground">没有订阅:hooks/&lt;名&gt;/HOOK.md 或插件 events 权限声明后出现在这里。</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">渠道(channel):适配器与 transport 派生值</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>名字</TableHead>
                <TableHead>模块</TableHead>
                <TableHead>transport(派生)</TableHead>
                <TableHead>权限</TableHead>
                <TableHead>状态</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groupedTableRows((view?.channels ?? []).filter((c) => mine(c.name)), (c) => c.category, 5, (c) => (
                <TableRow key={c.name}>
                  <TableCell className="max-w-40 min-w-0 truncate font-mono text-xs">
                    <button type="button" className="hover:underline" onClick={() => goTab("plugins")}>{c.name}</button>
                  </TableCell>
                  <TableCell className="max-w-56 min-w-0 truncate font-mono text-xs">{c.module}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{c.transport === "remote" ? "remote(远端适配)" : "local(本地适配)"}</Badge>
                  </TableCell>
                  <TableCell className="max-w-40 min-w-0 truncate text-xs">{c.permissions.join(", ") || "—"}</TableCell>
                  <TableCell>
                    <Badge variant={c.enabled ? "secondary" : "destructive"}>{c.enabled ? "启用" : "停用"}</Badge>
                  </TableCell>
                </TableRow>
              ))}
              {!view?.channels.length && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-xs text-muted-foreground">没有渠道插件:声明 channel 权限的插件在这里登记(transport 由模块引用派生)。</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

/** issue#84 首用引导:零票数据时的三步引导卡(各带深链按钮切到对应 Tab)。 */
/** issue#96 问一问:问题建票(purpose=analysis,归属提问者)→ 执行链按提问者可见面查数据面 → 结论挂票下回贴
 *  (与 #87 全链视图同源:谁问的/基于什么数据/花多少 token 可审计;越权诉求=结构化拒绝+可行动原因)。 */
function AskCard({ onOpenTicket, onChanged }: { onOpenTicket: (id: string) => void; onChanged: () => void }): React.ReactElement {
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState("");
  const [result, setResult] = React.useState<AskResult | null>(null);
  const ask = (e: React.FormEvent): void => {
    e.preventDefault();
    const q = text.trim();
    if (!q || busy) return;
    setBusy(true);
    setMsg("");
    submit(q)
      .then((r) => {
        setResult(r);
        onChanged(); // 新票上板
      })
      .catch((err: unknown) => setMsg(err instanceof UnauthorizedError ? "登录已过期,请重新登录" : String(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="px-6 pb-2">
      <Card>
        <CardContent className="p-4">
          <form className="flex flex-wrap items-center gap-2" onSubmit={ask}>
            <span className="shrink-0 text-sm font-medium">
              <Term id="ask" />
            </span>
            <input
              value={text}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setText(e.target.value)}
              className="min-w-64 flex-1 rounded-md border bg-background px-3 py-1.5 text-sm"
              placeholder="问数据面:如「这周 token 花哪了」(按你的可见面作答)"
              aria-label="问一问"
            />
            <Button size="sm" type="submit" disabled={busy || !text.trim()}>
              {busy ? "分析中…" : "提问"}
            </Button>
          </form>
          {msg ? <p className="mt-2 text-xs text-destructive">{msg}</p> : null}
          {result ? (
            <div className="mt-3 rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium">
                  <Term id="analysis" />
                </span>
                <Badge variant={result.refused ? "secondary" : "outline"}>
                  {result.refused ? "已拒绝(越权诉求)" : result.stage === "failed" ? "失败" : "已回贴"}
                </Badge>
                <span className="text-muted-foreground">票 {result.ticket_id}</span>
                <Button size="sm" variant="ghost" onClick={() => onOpenTicket(result.ticket_id)}>
                  打开票详情
                </Button>
              </div>
              <Markdown text={result.conclusion || "(无)"} className="mt-2 max-h-64 overflow-auto rounded-md border p-3" />
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

/** issue#113 #8 员工档案:soul.md(性格)/AGENTS.md(运行约束)只读上墙,统一渲染器富文本;改文件刷新即见。 */
/** issue#112 身份管理面(admin):已信任设备(查/吊销)+ 受邀邀请(生成一次性认领码)。 */
/** issue#161:本地 passkey(WebAuthn)浏览器侧——仅 http://localhost 可用;不支持时返回可行动提示文本。 */
function passkeyUnavailableReason(): string | null {
  if (typeof window === "undefined") return "无浏览器环境";
  if (window.location.hostname !== "localhost") return `passkey 只支持 http://localhost:${window.location.port || "3470"}(不能用 IP/127.0.0.1)`;
  if (typeof window.PublicKeyCredential !== "function" || !window.isSecureContext) return "当前浏览器不支持 WebAuthn";
  return null;
}

/** 浏览器侧 WebAuthn create/get → JSON(用 native 的 parse*OptionsFromJSON / toJSON;缺=明确报错不静默)。 */
async function passkeyCreateCredential(options: Record<string, unknown>): Promise<unknown> {
  const pkc = window.PublicKeyCredential as unknown as { parseCreationOptionsFromJSON?: (o: unknown) => PublicKeyCredentialCreationOptions };
  if (typeof pkc.parseCreationOptionsFromJSON !== "function") throw new Error("浏览器不支持 parseCreationOptionsFromJSON(请用新版 Chrome/Safari)");
  const cred = (await navigator.credentials.create({ publicKey: pkc.parseCreationOptionsFromJSON(options) })) as PublicKeyCredential | null;
  if (!cred) throw new Error("注册被取消");
  const json = (cred as unknown as { toJSON?: () => unknown }).toJSON;
  if (typeof json !== "function") throw new Error("浏览器不支持 credential.toJSON()");
  return json.call(cred);
}

async function passkeyGetCredential(options: Record<string, unknown>): Promise<unknown> {
  const pkc = window.PublicKeyCredential as unknown as { parseRequestOptionsFromJSON?: (o: unknown) => PublicKeyCredentialRequestOptions };
  if (typeof pkc.parseRequestOptionsFromJSON !== "function") throw new Error("浏览器不支持 parseRequestOptionsFromJSON(请用新版 Chrome/Safari)");
  const cred = (await navigator.credentials.get({ publicKey: pkc.parseRequestOptionsFromJSON(options) })) as PublicKeyCredential | null;
  if (!cred) throw new Error("登录被取消");
  const json = (cred as unknown as { toJSON?: () => unknown }).toJSON;
  if (typeof json !== "function") throw new Error("浏览器不支持 credential.toJSON()");
  return json.call(cred);
}

function IdentityPanel(): React.ReactElement {
  const [devices, setDevices] = React.useState<DeviceRow[]>([]);
  const [invites, setInvites] = React.useState<InviteRow[]>([]);
  // 两条权限面都「查不到 ≠ 没有」:非管理档查 /v1/admin/permissions 得 403,查 /v1/delegations 只回自己名下的。
  // 把 403 画成「(没人持有)」= 把「你查不到」冒充成「确实没有」,所以各留一个「这条面查不到」的标记,不静默当空集。
  const [holders, setHolders] = React.useState<ReadAllHolder[]>([]);
  const [delegations, setDelegations] = React.useState<DelegationRow[]>([]);
  const [readAllHidden, setReadAllHidden] = React.useState(false);
  const [delegHidden, setDelegHidden] = React.useState(false);
  const [grantTo, setGrantTo] = React.useState("");
  const [grantDays, setGrantDays] = React.useState("");
  const [delegateTo, setDelegateTo] = React.useState("");
  const [delegateFor, setDelegateFor] = React.useState("");
  const [delegateDays, setDelegateDays] = React.useState("");
  const [delegateTier, setDelegateTier] = React.useState<DelegationTier>("read");
  const [ext, setExt] = React.useState("");
  const [msg, setMsg] = React.useState("");
  const [issued, setIssued] = React.useState("");
  const [pkPerson, setPkPerson] = React.useState("");
  const reload = React.useCallback(() => {
    fetchDevices().then(setDevices).catch((e: unknown) => setMsg(String(e)));
    fetchInvites().then(setInvites).catch(() => undefined);
    fetchReadAll().then(setHolders).catch(() => setReadAllHidden(true));
    fetchDelegations().then(setDelegations).catch(() => setDelegHidden(true));
  }, []);
  React.useEffect(() => {
    reload();
  }, [reload]);
  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">Passkey（仅本机 http://localhost）</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          {passkeyUnavailableReason() !== null ? (
            <p className="text-xs text-warning">{passkeyUnavailableReason()}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <input value={pkPerson} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPkPerson(e.target.value)} placeholder="绑定到 person（如 alice）" className="h-9 w-56 rounded-md border bg-background px-3 text-sm" />
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void (async () => {
                    const person = pkPerson.trim();
                    if (!person) {
                      setMsg("先填要绑定的 person");
                      return;
                    }
                    try {
                      const options = await passkeyRegisterOptions(person);
                      const response = await passkeyCreateCredential(options);
                      const r = await passkeyRegisterVerify(person, response);
                      setMsg(r.ok ? `passkey 已绑定 ${person}` : (r.error ?? "passkey 注册失败"));
                    } catch (e) {
                      setMsg(String((e as Error)?.message ?? e));
                    }
                  })()
                }
              >
                注册 passkey
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">已信任设备(票面=cookie 本体;吊销即 401)</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>票面</TableHead>
                <TableHead>用户</TableHead>
                <TableHead>scope</TableHead>
                <TableHead>设备</TableHead>
                <TableHead>发放</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {devices.map((d) => (
                <TableRow key={d.token}>
                  <TableCell className="font-mono text-xs">{d.token}</TableCell>
                  <TableCell className="text-xs">{d.user}</TableCell>
                  <TableCell className="text-xs">{d.scope}</TableCell>
                  <TableCell className="text-xs">{d.label ?? "—"}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{d.created_ts ? fmtTime(d.created_ts) : "—"}</TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void revokeDevice(d.token).then(reload).catch((e: unknown) => setMsg(String(e)))}>
                      吊销
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!devices.length && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-xs text-muted-foreground">(无已信任设备)</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">受邀邀请(认领码一次性+10 分钟;重发废旧)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          <div className="flex flex-wrap gap-2">
            <input
              value={ext}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setExt(e.target.value)}
              className="min-w-48 rounded-md border bg-background px-3 py-1.5 text-sm"
              placeholder="受邀者标识"
              aria-label="受邀者标识"
            />
            <Button
              size="sm"
              disabled={!ext.trim()}
              onClick={() =>
                void issueInvite(ext.trim())
                  .then((i) => {
                    setIssued(`${window.location.origin}${i.link}`);
                    setExt("");
                    reload();
                  })
                  .catch((e: unknown) => setMsg(String(e)))
              }
            >
              生成邀请
            </Button>
          </div>
          {issued ? (
            <p className="text-xs">
              邀请链接(发给对方):
              <code className="rounded bg-muted px-1">{issued}</code>
            </p>
          ) : null}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>受邀者</TableHead>
                <TableHead>认领码</TableHead>
                <TableHead>过期</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invites.map((v) => (
                <TableRow key={v.code}>
                  <TableCell className="text-xs">{v.external_id}</TableCell>
                  <TableCell className="font-mono text-xs">{v.code}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{fmtTime(v.expires_ts)}</TableCell>
                </TableRow>
              ))}
              {!invites.length && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-xs text-muted-foreground">(无在效邀请)</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {msg ? <p className="text-xs text-destructive">{msg}</p> : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">跨身份只读(read.all;默认关闭)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          <p className="text-xs text-muted-foreground">
            非管理档身份默认只看得到自己的数据。在这里授予后,该身份可<strong>只读</strong>他人的票 / 事件 / 审计 / 台账;
            撤销或到期即时收回(到期不必谁来撤)。这里只放只读权限,不给写权限。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={grantTo}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setGrantTo(e.target.value)}
              placeholder="授予给谁(person,如 alice)"
              className="h-9 w-48 rounded-md border bg-background px-3 text-sm"
            />
            <input
              value={grantDays}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setGrantDays(e.target.value)}
              placeholder="有效天数(留空=不过期)"
              className="h-9 w-40 rounded-md border bg-background px-3 text-sm"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!grantTo.trim()}
              onClick={() =>
                void (async () => {
                  const who = grantTo.trim();
                  const days = Number.parseInt(grantDays.trim(), 10);
                  const expires = Number.isFinite(days) && days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined;
                  try {
                    await grantReadAll(who, expires);
                    setMsg(`已授予 ${who}:${expires ? `到 ${fmtTime(expires)}` : "不过期"}`);
                    setGrantTo("");
                    setGrantDays("");
                    reload();
                  } catch (e) {
                    setMsg(String((e as Error)?.message ?? e));
                  }
                })()
              }
            >
              授予
            </Button>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>持有者</TableHead>
                <TableHead>档位</TableHead>
                <TableHead>谁给的</TableHead>
                <TableHead>授予时间</TableHead>
                <TableHead>过期</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {holders.map((h) => (
                <TableRow key={h.subject}>
                  <TableCell className="font-mono text-xs">{h.subject}</TableCell>
                  <TableCell className="text-xs">{h.active ? h.level : `${h.level}(已过期)`}</TableCell>
                  <TableCell className="text-xs">{h.granted_by ?? "—"}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{fmtTime(h.granted_ts)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{h.expires_ts ? fmtTime(h.expires_ts) : "不过期"}</TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void revokeReadAll(h.subject).then(reload).catch((e: unknown) => setMsg(String(e)))}>
                      收回
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!holders.length && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-xs text-muted-foreground">{readAllHidden ? "这条面只归管理档查(403)——要放开某个人,用下面「谁可管我」" : "(没人持有 — 跨身份读默认关闭)"}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">谁可管我(按人委托只读;默认关闭)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          <p className="text-xs text-muted-foreground">
            把某个人的数据<strong>只读</strong>放开给某个具名身份(个人助理、托管执行体都算一个身份)。一条委托只管一个人,
            到期或收回即时失效,不必谁来撤;「数据属于谁」留空 = 放开我自己的,填别人的名字要管理档。
            要放开全部找管理档要 read.all —— 这里给不了写权限,也不能把自己委托给自己读。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={delegateTo}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDelegateTo(e.target.value)}
              placeholder="读者(person,如 assistant)"
              className="h-9 w-48 rounded-md border bg-background px-3 text-sm"
            />
            <input
              value={delegateFor}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDelegateFor(e.target.value)}
              placeholder="数据属于谁(留空=我自己)"
              className="h-9 w-44 rounded-md border bg-background px-3 text-sm"
            />
            <input
              value={delegateDays}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDelegateDays(e.target.value)}
              placeholder="有效天数(留空=不过期)"
              className="h-9 w-40 rounded-md border bg-background px-3 text-sm"
            />
            <select
              value={delegateTier}
              onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setDelegateTier(e.target.value as DelegationTier)}
              className="h-9 w-32 rounded-md border bg-background px-3 text-sm"
            >
              <option value="read">只读(看我的票)</option>
              <option value="use">可动手(流转/回执)</option>
            </select>
            <Button
              size="sm"
              variant="outline"
              disabled={!delegateTo.trim()}
              onClick={() =>
                void (async () => {
                  const who = delegateTo.trim();
                  const owner = delegateFor.trim() || undefined;
                  const days = Number.parseInt(delegateDays.trim(), 10);
                  const expires = Number.isFinite(days) && days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined;
                  try {
                    await grantDelegation(who, owner, expires, delegateTier);
                    setMsg(`已放开 ${owner ?? "我自己"} 的数据给 ${who}(${delegateTier === "use" ? "可动手" : "只读"}):${expires ? `到 ${fmtTime(expires)}` : "不过期"}`);
                    setDelegateTo("");
                    setDelegateFor("");
                    setDelegateDays("");
                    setDelegateTier("read");
                    reload();
                  } catch (e) {
                    setMsg(String((e as Error)?.message ?? e));
                  }
                })()
              }
            >
              放开
            </Button>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>读者</TableHead>
                <TableHead>数据属于谁</TableHead>
                <TableHead>档位</TableHead>
                <TableHead>谁给的</TableHead>
                <TableHead>授予时间</TableHead>
                <TableHead>过期</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {delegations.map((d) => (
                <TableRow key={`${d.subject}@${d.person}`}>
                  <TableCell className="font-mono text-xs">{d.subject}</TableCell>
                  <TableCell className="font-mono text-xs">{d.person}</TableCell>
                  <TableCell className="text-xs">{d.active ? d.level : `${d.level}(已过期)`}</TableCell>
                  <TableCell className="text-xs">{d.granted_by ?? "—"}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{fmtTime(d.granted_ts)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{d.expires_ts ? fmtTime(d.expires_ts) : "不过期"}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive"
                      onClick={() => void revokeDelegation(d.subject, d.person).then(reload).catch((e: unknown) => setMsg(String(e)))}
                    >
                      收回
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!delegations.length && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-xs text-muted-foreground">{delegHidden ? "这条面查不到(403):没有可收窄的数据,或这条面不归你查" : "(没放开过 — 别人读不到我的票)"}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * issue#260 成员管理面:成员名册 / 已绑定身份 / 待认领清单,三条都只走 `POST /v1/admin/identity` 已有的 op。
 * 面板不判权限也不筛数据:`op:"list"` 给什么就画什么(非管理档整面 403,把后端 `error` 原样回显,不静默当空集)。
 * 成员档案真源=`person` 表,`identity` 表只做绑定 ⇒ 这里只搬运后端给的结果。
 */
function MembersPanel(): React.ReactElement {
  const [roster, setRoster] = React.useState<IdentityRoster | null>(null);
  const [err, setErr] = React.useState("");
  const [hint, setHint] = React.useState("");
  const [person, setPerson] = React.useState("");
  const [display, setDisplay] = React.useState("");
  const [newRole, setNewRole] = React.useState<PersonRole>("user");
  const [bindCode, setBindCode] = React.useState("");
  const [bindTo, setBindTo] = React.useState("");
  const fail = (e: unknown) => setErr(String((e as Error)?.message ?? e));
  const reload = React.useCallback(() => {
    fetchRoster().then(
      (r) => {
        setRoster(r);
        setErr("");
      },
      (e: unknown) => setErr(String((e as Error)?.message ?? e)),
    );
  }, []);
  React.useEffect(() => {
    reload();
  }, [reload]);
  const persons = roster?.persons ?? [];
  const bound = (roster?.identities ?? []).filter((i) => i.person_id !== null);
  const pending = roster?.pending ?? [];
  const note = (err || hint) !== "" ? (
    <p className={err ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{err || hint}</p>
  ) : null;
  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">成员名册(角色只有 admin|user 两档)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          <p className="text-xs text-muted-foreground">
            成员档案的单一真源就是这张名册,不是票面。改角色同时改这个人的票面档位:从 admin 降下来时后端当场吊销他名下 admin 档票面,掉了哪几把写在这行下面。
            「建人」只建档、不发身份;身份要绑到人才读得到数据。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input value={person} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPerson(e.target.value)} placeholder="新建成员 id(如 alice)" className="h-9 w-44 rounded-md border bg-background px-3 text-sm" aria-label="新建成员 id" />
            <input value={display} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDisplay(e.target.value)} placeholder="显示名(留空=同 id)" className="h-9 w-40 rounded-md border bg-background px-3 text-sm" aria-label="显示名" />
            <select value={newRole} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setNewRole(e.target.value as PersonRole)} className="h-9 w-24 rounded-md border bg-background px-3 text-sm" aria-label="新成员角色">
              {PERSON_ROLES.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
            <Button
              size="sm"
              disabled={!person.trim()}
              onClick={() =>
                void (async () => {
                  const id = person.trim();
                  try {
                    const r = await createPerson(id, newRole, display.trim() || undefined);
                    setHint(r.existed ? `${id} 的档案本来就在(这次没新建)` : `已建 ${id}(${newRole})`);
                    setPerson("");
                    setDisplay("");
                    reload();
                  } catch (e) {
                    fail(e);
                  }
                })()
              }
            >
              建人
            </Button>
            <Button size="sm" variant="outline" onClick={reload}>刷新</Button>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>成员</TableHead>
                <TableHead>显示名</TableHead>
                <TableHead>角色</TableHead>
                <TableHead className="text-right">改角色</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {persons.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="font-mono text-xs">{p.id}</TableCell>
                  <TableCell className="text-xs">{p.display ?? "—"}</TableCell>
                  <TableCell className="text-xs">{p.role}</TableCell>
                  <TableCell className="text-right">
                    <select
                      value={p.role}
                      onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
                        const role = e.target.value;
                        void (async () => {
                          try {
                            const r = await setPersonRole(p.id, role);
                            setHint(r.revoked.length ? `${p.id}:${role},同时吊销 ${r.revoked.length} 把 admin 档票面` : `${p.id}:${role}`);
                            reload();
                          } catch (e2) {
                            fail(e2);
                          }
                        })();
                      }}
                      className="h-7 rounded-md border bg-background px-2 text-xs"
                      aria-label={`${p.id} 的角色`}
                    >
                      {PERSON_ROLES.map((r) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                  </TableCell>
                </TableRow>
              ))}
              {!persons.length && (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-xs text-muted-foreground">{roster === null ? "(查不到名册)" : "(名册为空)"}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">已绑定身份(身份 → 成员;解绑置 revoked_ts,不删行)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          <p className="text-xs text-muted-foreground">
            一条身份 = 一个外部账号指纹(provider + external_id)。解绑后这条身份再进来认不出人,按 fail-closed 拒,不自动复活。
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>provider</TableHead>
                <TableHead>外部身份</TableHead>
                <TableHead>绑给谁</TableHead>
                <TableHead>认领时间</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {bound.map((i) => (
                <TableRow key={`${i.provider}@${i.external_id}`}>
                  <TableCell className="font-mono text-xs">{i.provider}</TableCell>
                  <TableCell className="font-mono text-xs">{i.external_id}</TableCell>
                  <TableCell className="font-mono text-xs">{i.person_id}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{fmtTime(i.claimed_ts)}</TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void unbindIdentity(i.provider, i.external_id).then(reload).catch(fail)}>
                      解绑
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!bound.length && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-xs text-muted-foreground">(没有已绑定的身份)</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">待认领清单(认得出账号但不知道对应谁;发认领码 / 直接绑给某人)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0">
          <p className="text-xs text-muted-foreground">
            挂在这里的身份谁都读不到数据。发一条认领码(一次性 + 10 分钟,重发即废旧码)让对方自己认领,或直接绑给已有成员;
            绑给别人的身份要管理档,否则后端 403。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input value={bindCode} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setBindCode(e.target.value)} placeholder="认领码(10 分钟一次性)" className="h-9 w-52 rounded-md border bg-background px-3 text-sm" aria-label="认领码" />
            <input value={bindTo} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setBindTo(e.target.value)} placeholder="绑给谁(成员 id)" className="h-9 w-40 rounded-md border bg-background px-3 text-sm" aria-label="绑给谁" />
            <Button
              size="sm"
              disabled={!bindCode.trim() || !bindTo.trim()}
              onClick={() =>
                void (async () => {
                  try {
                    await bindIdentity(bindCode.trim(), bindTo.trim());
                    setHint(`已绑给 ${bindTo.trim()}`);
                    setBindCode("");
                    setBindTo("");
                    reload();
                  } catch (e) {
                    fail(e);
                  }
                })()
              }
            >
              绑身份
            </Button>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>provider</TableHead>
                <TableHead>外部身份</TableHead>
                <TableHead>备注</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pending.map((p) => (
                <TableRow key={`${p.provider}@${p.external_id}`}>
                  <TableCell className="font-mono text-xs">{p.provider}</TableCell>
                  <TableCell className="font-mono text-xs">{p.external_id}</TableCell>
                  <TableCell className="text-xs">{p.note ?? "—"}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void (async () => {
                          try {
                            const r = await issueClaim(p.provider, p.external_id);
                            setHint(`认领码 ${r.code}(到 ${fmtTime(r.expiresTs)} 过期,重发即废旧码)`);
                            reload();
                          } catch (e) {
                            fail(e);
                          }
                        })()
                      }
                    >
                      发认领码
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!pending.length && (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-xs text-muted-foreground">(没有在等认领的身份)</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {note}
        </CardContent>
      </Card>
    </div>
  );
}

/** issue#117 子 agent 管理区(herdr):名称/family/三态徽标 + 花费·预算帽 + 成功率 + 启停/退役;
 *  退役确认防误点,动作后整板刷新(与 #113 员工档案同块)。 */
const AGENT_TRIAGE_TONE: Record<AgentRow["triage"], string> = {
  working: "bg-primary/10 text-primary",
  stuck: "bg-destructive/15 text-destructive",
  idle: "bg-muted text-muted-foreground",
  paused: "bg-warning/15 text-warning",
  retired: "bg-muted text-muted-foreground",
};

const AGENT_TRIAGE_LABEL: Record<AgentRow["triage"], string> = {
  working: "干活中",
  stuck: "失联",
  idle: "空闲",
  paused: "已暂停",
  retired: "已退役",
};

function AgentsCard({ agents, onChanged }: { agents: AgentRow[]; onChanged: () => void }): React.ReactElement | null {
  const [msg, setMsg] = React.useState("");
  if (!agents.length) return null;
  const act = (a: AgentRow, action: "pause" | "resume" | "retire") => {
    if (action === "retire" && !window.confirm(`退役「${a.card?.name ?? a.id}」?摘牌后不再接新票,手上的活会迁回队列重派。`)) return;
    setMsg("");
    agentLifecycle(a.id, action)
      .then((r) => {
        if (!r.ok) setMsg(`${a.id}:${r.error ?? "操作没生效"}`);
        onChanged();
      })
      .catch((e: unknown) => setMsg(String(e)));
  };
  return (
    <div className="px-6 pb-4">
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">子 agent(干活状态 · 启停/退役)</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>员工</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>花费 / 预算帽</TableHead>
                <TableHead>成功率</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {agents.map((a) => (
                <TableRow key={a.id}>
                  <TableCell>
                    <div className="text-sm font-medium">{a.card?.name ?? a.id}</div>
                    <div className="text-xs text-muted-foreground">{a.id} · {a.family} · 能力 {a.provides.join("/") || "—"}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className={AGENT_TRIAGE_TONE[a.triage]}>{AGENT_TRIAGE_LABEL[a.triage]}</Badge>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {a.detail}{a.lastSeen ? ` · 最近露面 ${fmtTime(a.lastSeen)}` : ""}
                    </div>
                  </TableCell>
                  <TableCell className="text-xs">
                    {fmtCost(a.spend)}
                    {a.budgetCap !== null ? ` / 帽 ${fmtCost(a.budgetCap)}(用了 ${Math.round((a.budgetUse ?? 0) * 100)}%)` : " / 未设预算帽"}
                  </TableCell>
                  <TableCell className="text-xs">
                    {a.stats.done + a.stats.failed > 0
                      ? `${Math.round(a.stats.successRate * 100)}%(跑了 ${a.stats.done + a.stats.failed} 单)`
                      : "还没跑过单"}
                  </TableCell>
                  <TableCell className="text-right">
                    {a.state === "enabled" ? (
                      <Button size="sm" variant="ghost" onClick={() => act(a, "pause")}>暂停</Button>
                    ) : null}
                    {a.state === "paused" ? (
                      <Button size="sm" variant="ghost" onClick={() => act(a, "resume")}>恢复</Button>
                    ) : null}
                    {a.state !== "retired" ? (
                      <Button size="sm" variant="ghost" className="text-destructive" onClick={() => act(a, "retire")}>退役</Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {msg ? <p className="mt-2 text-xs text-destructive">{msg}</p> : null}
        </CardContent>
      </Card>
    </div>
  );
}

function ProfileCard({ profile }: { profile: PanelProfile | undefined }): React.ReactElement | null {
  const [showAll, setShowAll] = React.useState(false);
  if (!profile || (!profile.soul && !profile.agents)) return null;
  return (
    <div className="px-6 pb-4">
      <Card>
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">员工档案(soul.md 性格 / AGENTS.md 运行约束,只读)</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 p-4 pt-0">
          {profile.soul ? (
            <div>
              <div className="mb-1 text-xs font-medium text-muted-foreground">soul.md · 性格</div>
              <Markdown text={profile.soul} className="max-h-48 overflow-auto rounded-md border p-3" />
            </div>
          ) : null}
          {profile.agents ? (
            <div>
              <div className="mb-1 flex items-center gap-2 text-xs font-medium text-muted-foreground">
                AGENTS.md · 运行约束
                <Button size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)}>{showAll ? "收起全文" : "展开全文"}</Button>
              </div>
              <Markdown text={profile.agents} className={showAll ? "max-h-96 overflow-auto rounded-md border p-3" : "max-h-32 overflow-hidden rounded-md border p-3"} />
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function GuideCard({ goTab }: { goTab: (t: string) => void }): React.ReactElement {
  const steps: { title: string; body: React.ReactNode; tab: string; cta: string }[] = [
    {
      title: "① 提交第一单",
      body: <>用 CLI 提交或直接对渠道说话,进来就是 <Term id="event" /> → <Term id="trigger" /> → <Term id="ticket" /></>,
      tab: "events",
      cta: "去看事件",
    },
    {
      title: "② 看板看进度",
      body: <>工单在 <Term id="stage" /> 八态列里流转,点卡片看详情与报告</>,
      tab: "board",
      cta: "去看看板",
    },
    {
      title: "③ 用量看账",
      body: <>模型调用按 <Term id="basis" /> 两本账记 <Term id="ledger" />,成本与预算水位都在用量页</>,
      tab: "usage",
      cta: "去看用量",
    },
  ];
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">三步上手(还没有任何工单)</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 p-4 pt-0 sm:grid-cols-3">
        {steps.map((s) => (
          <div key={s.title} className="rounded-lg border p-3">
            <div className="text-sm font-medium">{s.title}</div>
            <div className="mt-1 text-xs text-muted-foreground">{s.body}</div>
            <Button size="sm" variant="outline" className="mt-2" onClick={() => goTab(s.tab)}>
              {s.cta}
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/** issue#94 报告正文:排障票按宿主证据校验后的结果分「有证据结论 / 待验证假设」(缺证据结论已降级,
 *  不按原文显示 confirmed),原文单列供独立复核;解析失败显示未结构化,普通票维持原文。 */
function ReportBody({ rv }: { rv: ReportView }): React.ReactElement {
  if (rv.mode === "verified") {
    return (
      <div className="space-y-3">
        <div>
          <h4 className="mb-1 text-xs font-medium">有证据结论({rv.findings.length})</h4>
          <div className="grid gap-1">
            {rv.findings.map((f, i) => (
              <div key={`${f.claim}-${i}`} className="rounded-md border p-2 text-xs">
                <div className="flex flex-wrap items-center gap-1">
                  <span>{f.claim}</span>
                  {f.status ? <Badge variant="outline">{f.status}</Badge> : null}
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {f.evidence.map((e) => (
                    <Badge key={`${e.type}:${e.ref}`} variant="secondary" className="font-mono">
                      {e.type}:{e.ref}
                    </Badge>
                  ))}
                </div>
              </div>
            ))}
            {!rv.findings.length ? <p className="text-xs text-muted-foreground">(无)</p> : null}
          </div>
        </div>
        <div>
          <h4 className="mb-1 text-xs font-medium">待验证假设({rv.pending.length})</h4>
          <div className="grid gap-1">
            {rv.pending.map((p, i) => (
              <div key={`${p.claim}-${i}`} className="rounded-md border border-dashed p-2 text-xs">
                <span>{p.claim}</span>
                {p.missing ? <span className="text-muted-foreground">({p.missing})</span> : null}
              </div>
            ))}
            {!rv.pending.length ? <p className="text-xs text-muted-foreground">(无)</p> : null}
          </div>
        </div>
        <div>
          <h4 className="mb-1 text-xs font-medium">原文(校验前模型输出,供独立复核)</h4>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{rv.raw || "(无)"}</pre>
        </div>
      </div>
    );
  }
  if (rv.mode === "unstructured") {
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">报告未结构化(非结构化 JSON),以下为原文:</p>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{rv.raw || "(无)"}</pre>
      </div>
    );
  }
  return <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{rv.raw || "(无)"}</pre>;
}

/**
 * issue#241 票树(父子链):锚点票所在的整棵树,按层深缩进画(父恒在子前)。
 * 每行给该票 stage + 两本账成本 + 总耗时;点一行跳那张票。独立票(无父无子)不占版面。
 */
function TicketTreeCard({ tree, onOpen }: { tree: TreeView | null; onOpen: (id: string) => void }): React.ReactElement | null {
  if (tree === null || tree.members.length < 2) return null;
  return (
    <>
      <div>
        <h3 className="mb-2 text-sm font-medium">
          <Term id="ticket-tree" />(父子链)
        </h3>
        <p className="mb-2 text-xs text-muted-foreground">
          根票 {tree.root}
          {tree.truncated ? "(成员超上限,已截断展示)" : ""};缩进=层深,成本与耗时按每张票自己的账算,不并树级总账。
        </p>
        <div className="grid gap-1">
          {tree.members.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => onOpen(m.id)}
              className="flex items-center gap-2 rounded-md border bg-card px-2 py-1.5 text-left text-xs hover:bg-accent/40"
              style={{ marginLeft: `${m.depth * 1.25}rem` }}
            >
              <Badge variant={m.stage === "failed" ? "destructive" : "outline"} className="shrink-0">
                <Term id={STAGE_TERM_ID[m.stage] ?? m.stage} />
              </Badge>
              <span className="min-w-0 truncate">{m.title}</span>
              <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                {fmtCost(m.cost)}
                {m.cost_external > 0 ? `(外报 ${fmtCost(m.cost_external)} 分列)` : ""} · {fmtDuration(m.total_ms)}
              </span>
            </button>
          ))}
        </div>
      </div>
      <Separator />
    </>
  );
}

export function App() {
  const [state, setState] = React.useState<PanelState | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [needLogin, setNeedLogin] = React.useState(false);
  // issue#260 登录面清单:登录页该列哪些登录入口由后端答(GET /panel/login),面板不自己判,也不猜 oidc.json 在不在。
  const [loginView, setLoginView] = React.useState<PanelLoginView | null>(null);
  const [token, setToken] = React.useState("");
  const [selected, setSelected] = React.useState<string | null>(null);
  const [viewer, setViewer] = React.useState<ViewerRequest | null>(null);
  const [tab, setTab] = React.useState("board");
  const [boardFilter, setBoardFilter] = React.useState<Stage[] | null>(null);
  // issue#104 Blocked 独立维度:「只看卡住」看板行级筛选(与票卡「卡住」角标同源 t.blocked_reason)。
  const [blockedOnly, setBlockedOnly] = React.useState(false);
  const [usageFilter, setUsageFilter] = React.useState<string[] | null>(null);
  const [historyStage, setHistoryStage] = React.useState("");
  const [registryPlugin, setRegistryPlugin] = React.useState<string | null>(null);
  // issue#87 C3:全局搜索(搜索框 → 搜索面;搜 id 直达票详情/事件行)。
  const [searchInput, setSearchInput] = React.useState("");
  const [searchQuery, setSearchQuery] = React.useState("");

  // issue#92 票详情:详情恒属当前选中票——切票/关闭立即清旧值按票重拉,迟到响应作废,
  // 整板刷新带当前票重拉(抽屉打开中 执行中→就绪 随看板同步出报告,不再留旧快照)。
  const [detail, setDetail] = React.useState<PanelState | null>(null);
  const selectedRef = React.useRef<string | null>(null);
  selectedRef.current = selected;
  const loaderRef = React.useRef<DetailLoader | null>(null);
  loaderRef.current ??= createDetailLoader(fetchState, (s) => setDetail(s));
  React.useEffect(() => {
    loaderRef.current?.select(selected);
  }, [selected]);

  // issue#241 票树(父子链):点开某张票时拉一次整棵树,不在 5 秒轮询/SSE 刷新里重复扫(避开 429 退让与全表扫)。
  const [tree, setTree] = React.useState<TreeView | null>(null);
  React.useEffect(() => {
    if (!selected) {
      setTree(null);
      return;
    }
    let mine = true;
    fetchTree(selected).then(
      (t) => {
        if (mine) setTree(t);
      },
      () => {
        if (mine) setTree(null);
      },
    );
    return () => {
      mine = false;
    };
  }, [selected]);

  const refresh = React.useCallback(() => {
    fetchState(selectedRef.current ?? undefined)
      .then((s) => {
        setState(s);
        setNeedLogin(false);
        loaderRef.current?.refreshed(s);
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

  // 登录面清单只在登录页打开时问一次:它答的是「这台部署开了哪些门」,不随 5 秒轮询重复问。
  React.useEffect(() => {
    if (!needLogin) return;
    let mine = true;
    fetchLoginView().then(
      (v) => {
        if (mine) setLoginView(v);
      },
      () => {
        if (mine) setLoginView(null);
      },
    );
    return () => {
      mine = false;
    };
  }, [needLogin]);

  // issue#112 魔法链接/受邀认领:URL hash 一次性票 → 兑换即焚(hash 立即清洗,票不留痕在地址栏/历史)。
  const [claimCode, setClaimCode] = React.useState("");
  const [claimPerson, setClaimPerson] = React.useState("");
  const [pairCode, setPairCode] = React.useState("");
  const [authMsg, setAuthMsg] = React.useState("");
  React.useEffect(() => {
    const hash = window.location.hash;
    const ticket = /[#&]ticket=([^&]+)/.exec(hash)?.[1];
    const claim = /[#&]claim=([^&]+)/.exec(hash)?.[1];
    if (!ticket && !claim) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.search); // URL 票已清洗(即焚)
    if (ticket) {
      exchangeLogin(decodeURIComponent(ticket))
        .then((r) => (r.ok ? refresh() : setAuthMsg(r.error ?? "兑换失败")))
        .catch((e: unknown) => setAuthMsg(String(e)));
    } else if (claim) {
      setClaimCode(decodeURIComponent(claim));
    }
  }, [refresh]);

  if (needLogin) {
    const next = `${window.location.pathname}${window.location.search}`;
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Card className="w-96">
          <CardHeader>
            <CardTitle>面板登录</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {/* 登录页列出的每条门都由探针回包里的布尔驱动:UI 不判「这台部署有没有这条门」(那要读部署形状),只渲染后端答的内容。 */}
            {loginView?.local ? (
              <div className="grid gap-2 border-b pb-3">
                <p className="text-xs text-muted-foreground">本机免登录:这台部署有可用的免登录门,点一下就用本机那把会话票换 cookie(不必再抄 daemon.secret)。</p>
                <Button
                  className="w-full"
                  onClick={() =>
                    void (async () => {
                      try {
                        const r = await localLogin();
                        if (r.ok) refresh();
                        else setAuthMsg(r.error ?? "免登录失败");
                      } catch (e) {
                        setAuthMsg(String((e as Error)?.message ?? e));
                      }
                    })()
                  }
                >
                  用本机身份登录
                </Button>
              </div>
            ) : null}
            {loginView !== null && loginView.oidc && loginView.oidc_url ? (
              <div className="grid gap-2 border-b pb-3">
                <p className="text-xs text-muted-foreground">企业身份(OIDC):跳 IdP 认证,回来自动换成 cospi 自己的会话票。</p>
                <Button className="w-full" asChild>
                  <a href={`${loginView.oidc_url}?next=${encodeURIComponent(next)}`}>用企业身份登录</a>
                </Button>
              </div>
            ) : null}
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
            <div className="grid gap-2 border-t pt-3">
              <p className="text-xs text-muted-foreground">Passkey 登录（仅本机 http://localhost）</p>
              {passkeyUnavailableReason() !== null ? (
                <p className="text-xs text-warning">{passkeyUnavailableReason()}</p>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void (async () => {
                      try {
                        const options = await passkeyLoginOptions();
                        const response = await passkeyGetCredential(options);
                        const r = await passkeyLoginVerify(response);
                        if (r.ok) refresh();
                        else setAuthMsg(r.error ?? "passkey 登录失败");
                      } catch (e) {
                        setAuthMsg(String((e as Error)?.message ?? e));
                      }
                    })()
                  }
                >
                  用 passkey 登录
                </Button>
              )}
            </div>
            <div className="grid gap-2 border-t pt-3">
              <div className="flex gap-2">
                <input
                  value={pairCode}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPairCode(e.target.value)}
                  className="min-w-0 flex-1 rounded-md border bg-background px-3 py-1.5 text-sm"
                  placeholder="配对码(cospi panel pair)"
                  aria-label="配对码"
                />
                <Button size="sm" variant="outline" onClick={() => void pairLogin(pairCode).then((r) => (r.ok ? refresh() : setAuthMsg(r.error ?? "配对失败"))).catch((e: unknown) => setAuthMsg(String(e)))}>
                  配对登录
                </Button>
              </div>
              {claimCode ? (
                <div className="flex gap-2">
                  <input
                    value={claimPerson}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setClaimPerson(e.target.value)}
                    className="min-w-0 flex-1 rounded-md border bg-background px-3 py-1.5 text-sm"
                    placeholder="认领人 id(小写字母开头)"
                    aria-label="认领人"
                  />
                  <Button size="sm" variant="outline" onClick={() => void claimInvite(claimCode, claimPerson.trim()).then((r) => (r.ok ? refresh() : setAuthMsg(r.error ?? "认领失败"))).catch((e: unknown) => setAuthMsg(String(e)))}>
                    认领并登录
                  </Button>
                </div>
              ) : null}
              {authMsg ? <p className="text-xs text-destructive">{authMsg}</p> : null}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }
  if (error) return <div className="p-8 text-sm text-destructive">面板数据不可达:{error}</div>;
  if (!state) return <div className="p-8 text-sm text-muted-foreground">加载中…</div>;

  const byStage = new Map<string, TicketView[]>();
  for (const t of filterBoardTickets(state.tickets, blockedOnly)) {
    const list = byStage.get(t.stage);
    if (list) list.push(t);
    else byStage.set(t.stage, [t]);
  }

  // issue#84 焦点区四盏灯:数字来自 /panel/state(PanelState/TicketView),点击直达对应 Tab 过滤态。
  // issue#93:与页头统计同口径(全表聚合),不随 100 行列表窗口缩水。
  const activeCount = state.stats.active;
  const failedCount = state.stats.failed_total;
  const pendingApprovals = state.approvals?.pending.length ?? 0;
  const budgetAnomalies = state.budgets.filter((b) => {
    const cap = b.hard ?? b.soft ?? 0;
    return cap > 0 && b.used >= cap * 0.9;
  });
  const lights: { key: string; label: string; count: number; dot: string; onClick: () => void }[] = [
    {
      key: "active",
      label: "进行中",
      count: activeCount,
      dot: "bg-primary",
      onClick: () => {
        setTab("board");
        setBoardFilter(["open", "queued", "working"]);
      },
    },
    {
      key: "failed",
      label: "失败",
      count: failedCount,
      dot: "bg-destructive",
      onClick: () => {
        // issue#84 §6:失败灯直达终态过滤态(历史检索按 failed 过滤;终态票 GC 后仍可从归档回溯)。
        setTab("history");
        setHistoryStage("failed");
      },
    },
    {
      key: "approvals",
      label: "待审批",
      count: pendingApprovals,
      dot: "bg-warning",
      onClick: () => {
        if (state.approvals) setTab("approvals");
      },
    },
    {
      key: "budget",
      label: "预算异常",
      count: budgetAnomalies.length,
      dot: "bg-destructive",
      onClick: () => {
        setTab("usage");
        setUsageFilter(budgetAnomalies.map((b) => b.user));
      },
    },
  ];

  const shownStages = boardFilter ? STAGES.filter((s) => boardFilter.includes(s)) : STAGES;
  const dt = detail?.detail;

  return (
    <div className="min-h-screen bg-background">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4">
        <div>
          <h1 className="text-lg font-semibold">
            cospi 任务看板 <Term id="turn-ticket" />
          </h1>
          <p className="text-xs text-muted-foreground">刷新于 {fmtTime(state.generated_ts)}</p>
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e: React.FormEvent) => {
            e.preventDefault();
            const q = searchInput.trim();
            if (q) setSearchQuery(q);
          }}
        >
          <input
            value={searchInput}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearchInput(e.target.value)}
            className="w-64 rounded-md border bg-background px-3 py-1.5 text-sm"
            placeholder="全局搜索:票 id / 关键词(票·事件·日志)"
            aria-label="全局搜索"
          />
          <Button variant="outline" size="sm" type="submit">
            搜索
          </Button>
        </form>
        {state.me ? (
          <span className="flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
            当前登录人:{state.me.user} · {state.me.scope} · {state.me.source}
          </span>
        ) : null}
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

      {/* issue#113 #1:首页卡片纵向留白(统计区↔预算水位↔焦点灯上下不贴死)。 */}
      <div className="px-6 pb-4">
        <BudgetBars budgets={state.budgets} />
      </div>

      {/* issue#84 焦点区:置顶四盏灯,点击直达对应 Tab 过滤态 */}
      <div className="grid gap-3 px-6 pb-4 sm:grid-cols-2 lg:grid-cols-4">
        {lights.map((l) => (
          <button
            key={l.key}
            type="button"
            onClick={l.onClick}
            className="flex items-center gap-3 rounded-lg border bg-card p-3 text-left shadow-sm transition-colors hover:bg-accent/40"
          >
            <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", l.dot)} />
            <span className="min-w-0 truncate text-sm">{l.label}</span>
            <span className="ml-auto shrink-0 text-lg font-semibold tabular-nums">{l.count}</span>
          </button>
        ))}
      </div>

      {/* issue#96 问一问:面板提问入口;结论挂票下,点「打开票详情」看全链 */}
      <AskCard onChanged={refresh} onOpenTicket={(id) => { setTab("board"); setSelected(id); }} />

      {/* issue#113 #8 员工档案:soul.md/AGENTS.md 只读上墙(统一渲染器),改文件刷新即见 */}
      <ProfileCard profile={state.profile} />

      {/* issue#117 子 agent 管理区:与员工档案同块(full 主体才出面);启停/退役动作后整板刷新 */}
      {state.agents ? <AgentsCard agents={state.agents} onChanged={refresh} /> : null}

      <Tabs value={tab} onValueChange={setTab} className="p-6">
        <TabsList><TabsTrigger value="board">看板</TabsTrigger>
        <TabsTrigger value="history">历史</TabsTrigger>
        <TabsTrigger value="env">环境变量</TabsTrigger>
        <TabsTrigger value="events">事件</TabsTrigger>
        <TabsTrigger value="triggers">触发</TabsTrigger>
        <TabsTrigger value="registry">注册</TabsTrigger>
        <TabsTrigger value="usage">用量</TabsTrigger>
        <TabsTrigger value="compare">对比</TabsTrigger>
        <TabsTrigger value="recon">对账</TabsTrigger>
        <TabsTrigger value="otlp">OTLP 出库</TabsTrigger>
        <TabsTrigger value="logs">日志</TabsTrigger>
        <TabsTrigger value="skills">技能</TabsTrigger>
        <TabsTrigger value="pluginpages">插件页</TabsTrigger>
        <TabsTrigger value="plugins">插件</TabsTrigger>
        <TabsTrigger value="resources">资源</TabsTrigger>
        <TabsTrigger value="runs">运行文件</TabsTrigger>{state?.approvals ? <TabsTrigger value="approvals">审批</TabsTrigger> : null}<TabsTrigger value="identity">身份</TabsTrigger>{state?.me?.scope === "admin" ? <TabsTrigger value="members">成员</TabsTrigger> : null}</TabsList>

        <TabsContent value="board" className="mt-4">
          <TabIntro>
            按 <Term id="stage" /> 八态分列的 <Term id="ticket" /> 全景,<Term id="tier" /> 决定执行落点,点卡片看详情。什么时候看:想知道任何一单现在到哪一步。
          </TabIntro>
          {state.tickets.length === 0 ? (
            <GuideCard goTab={setTab} />
          ) : (
            <>
              <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
                <Button size="sm" variant={blockedOnly ? "default" : "outline"} onClick={() => setBlockedOnly((v) => !v)}>
                  <Term id="blocked" />:{blockedOnly ? "只看卡住" : "全部"}
                </Button>
                {boardFilter ? (
                  <>
                    <span>过滤:{boardFilter.map((s) => STAGE_LABEL[s]).join(" · ")}</span>
                    <Button size="sm" variant="ghost" onClick={() => setBoardFilter(null)}>清除过滤</Button>
                  </>
                ) : null}
              </div>
              <ScrollArea className="w-full">
                <div className="flex w-max min-w-full gap-4 pb-4">
                  {shownStages.map((s) => {
                    const list = byStage.get(s) ?? [];
                    return (
                      <div key={s} className="w-72 min-w-0 shrink-0 overflow-hidden">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className={cn("h-2 w-2 shrink-0 rounded-full", STAGE_TONE[s])} />
                            <span className="truncate text-sm font-medium">
                              <Term id={STAGE_TERM_ID[s] ?? s} />
                            </span>
                          </div>
                          <Badge variant="secondary" className="shrink-0">{list.length}</Badge>
                        </div>
                        <div className="grid grid-cols-1 gap-2">
                          {list.map((t) => (
                            <TicketCard key={t.id} t={t} onOpen={setSelected} onOpenViewer={setViewer} />
                          ))}
                          {!list.length && <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">空</div>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </ScrollArea>
            </>
          )}
        </TabsContent>

        <TabsContent value="identity" className="mt-4">
          <TabIntro>
            身份与设备(issue#112):已信任设备=票面(cookie 本体),吊销即 401;owner 生成邀请码,受邀者认领后按人收窄。
            下面「谁可管我」是每个人自己的面:放开 / 收回别人对我数据的只读,任何票面都查得到自己名下的那几条。什么时候看:管设备、发邀请、决定谁能读我的票。
          </TabIntro>
          <IdentityPanel />
        </TabsContent>

        <TabsContent value="members" className="mt-4">
          <TabIntro>
            成员管理(issue#260):成员名册(建人 / 改角色)+ 已绑定身份 + 待认领清单,一条口 `POST /v1/admin/identity`。
            什么时候看:新成员入册、改谁的档位、把外部账号绑到人上。
          </TabIntro>
          <MembersPanel />
        </TabsContent>
        <TabsContent value="history" className="mt-4">
          <TabIntro>
            终态回溯:按票 id/时间/状态检索 <Term id="ticket" /> 历史——库内票行(含 ready/failed/ended 终态)与 GC 归档并集。什么时候看:找跑过的单、终态票被回收后翻旧账(归档补丁可全文看)。
          </TabIntro>
          <HistoryPanel stage={historyStage} onOpen={setSelected} onOpenViewer={setViewer} />
        </TabsContent>
        <TabsContent value="events" className="mt-4">
          <TabIntro>
            <Term id="event" /> 是外部或内部发生过的事,只追加留痕。什么时候看:核对某个动作有没有进系统、排查来龙去脉;数据列点开看全文。
          </TabIntro>
          <EventsTable rows={state.recentEvents} onOpenViewer={setViewer} />
        </TabsContent>
        <TabsContent value="triggers" className="mt-4">
          <TabIntro>
            <Term id="trigger" /> 是事件两级过滤与去重后的裁决记录,ignore 也留痕计数。什么时候看:为什么某条事件没有变成工单(裁决列点开看全文)。
          </TabIntro>
          {state.triggers.length ? (
            <TriggersTable rows={state.triggers} onOpenViewer={setViewer} />
          ) : (
            <div className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">还没有触发记录:事件经两级过滤后才留下裁决。</div>
          )}
        </TabsContent>
        <TabsContent value="usage" className="mt-4">
          <TabIntro>
            按 <Term id="basis" /> 分列的模型用量与成本:两本账不并账,unreported 单独计数,预算执法只认 settled。什么时候看:对账、看预算水位。
          </TabIntro>
          {usageFilter?.length ? (
            <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
              <span>过滤:{usageFilter.join(" · ")}</span>
              <Button size="sm" variant="ghost" onClick={() => setUsageFilter(null)}>清除过滤</Button>
            </div>
          ) : null}
          <UsageTable rows={state.usageSummary} userFilter={usageFilter} />
        </TabsContent>
        <TabsContent value="compare" className="mt-4">
          <TabIntro>
            <Term id="compare" />:两个等长周期(近 N 天对前 N 天)按本地自然日界对齐,<Term id="basis" /> 两本账分列不混算,回答「变了多少」。什么时候看:想知道用量涨跌在谁/哪类模型/哪个环节上。
          </TabIntro>
          <ComparePanel />
        </TabsContent>
        <TabsContent value="recon" className="mt-4">
          <TabIntro>
            <Term id="recon" />:settled 与 reported_external 逐日分列对照,差额可见、不改账;超阈值留 <Term id="recon-diff" /> 事件。什么时候看:两本账对不对得上、外部执行体自报与实测差多少。
          </TabIntro>
          <ReconPanel onOpenViewer={setViewer} />
          <CostTrendCard rows={state.budgetTrend} />
          <StageTimeCard rows={state.stageDurations} onOpen={(id: string) => setSelected(id)} />
        </TabsContent>
        <TabsContent value="otlp" className="mt-4">
          <TabIntro>
            <Term id="otlp" />:把台账/事件/阶段耗时外送到任何 OTel 后端;三流(traces/metrics/logs)独立开关、独立成败,各自 <Term id="otlp-cursor" /> 与发送状态(失败计数/最近成功)。什么时候看:外送没到、想改 collector 或开关某条流。
          </TabIntro>
          <OtlpPanel />
        </TabsContent>
        <TabsContent value="logs" className="mt-4">
          <TabIntro>
            daemon 日志只读尾窗,行出进程前已过 <Term id="redaction" /> 脱敏收口,不回显凭据。什么时候看:排查 daemon 自身行为;空窗=还没写日志,不是错误。
          </TabIntro>
          <LogsTab />
        </TabsContent>
        <TabsContent value="env" className="mt-4">
          <TabIntro>
            运行期环境变量:只能设、不能读,值不回显同属 <Term id="redaction" />。什么时候看:补/换渠道凭据时。
          </TabIntro>
          <EnvPanel />
        </TabsContent>
        <TabsContent value="skills" className="mt-4">
          <TabIntro>
            技能:已装清单与每个技能要的环境变量(只显示键名与设/未设,值不回显)、市场浏览与安装更新。<Term id="redaction" /> 同口径。什么时候看:装新技能、补技能缺的 key 时。
          </TabIntro>
          <SkillPanel />
        </TabsContent>
        <TabsContent value="pluginpages" className="mt-4">
          <TabIntro>
            插件页:插件用 api.page 声明、daemon 提供的 HTML 页;此处以 iframe(sandbox)渲染，默认不发 Bearer。什么时候看:插件自带操作页/展示页。
          </TabIntro>
          <PluginPagesPanel />
        </TabsContent>
        <TabsContent value="registry" className="mt-4">
          <TabIntro>
            <Term id="registry" />:谁在跑什么——调度(cron)、触发(trigger)、订阅(hook/onEvent)、渠道(channel)四类只读盘点。什么时候看:查某个插件到底注册了什么、事件为什么没被听走。
          </TabIntro>
          <RegistryPanel pluginFilter={registryPlugin} clearFilter={() => setRegistryPlugin(null)} goTab={setTab} />
        </TabsContent>
        <TabsContent value="plugins" className="mt-4">
          <TabIntro>插件是装载代码的容器,权限白名单硬闸(未声明即拒)。什么时候看:装卸渠道与集成插件时;点「注册」看它注册了哪些调度/订阅/渠道。</TabIntro>
          <PluginsPanel
            onShowRegistry={(name) => {
              setRegistryPlugin(name);
              setTab("registry");
            }}
          />
        </TabsContent>
        <TabsContent value="resources" className="mt-4">
          <TabIntro>
            <Term id="resource" /> = <Term id="catalog" /> 里的能力 id,<Term id="grant" /> 决定谁能用。什么时候看:调用被拒、查授权缺口时。
          </TabIntro>
          <ResourcePanel summary={state.resources} />
        </TabsContent>
        <TabsContent value="runs" className="mt-4">
          <TabIntro>
            工程目录运行面:<Term id="drift" /> 与 <Term id="drift-scan" />(运行期零变更,改动即提示并保底补丁)、被忽略文件占用;<Term id="dirty-gate" /> 在装载前校验版本戳。什么时候看:目录出现不明改动、磁盘涨了。
          </TabIntro>
          <RunsPanel onOpenViewer={setViewer} />
        </TabsContent>
                <TabsContent value="approvals" className="mt-4">
                  <TabIntro>人在回路的批准/拒绝:破坏性四档同通道,irreversible 必须 dry-run 清单 + 人批,超时按拒绝处理。什么时候看:有待审或卡壳项时。</TabIntro>
                  {state?.approvals ? <ApprovalsPanel pending={state.approvals.pending} stuck={state.approvals.stuck} onDone={refresh} /> : null}
                </TabsContent>
      </Tabs>

      <Sheet open={!!selected} onOpenChange={(open: boolean) => !open && setSelected(null)}>
        <SheetContent side="right" className="overflow-y-auto">
          {dt ? (
            <>
              <SheetHeader>
                <SheetTitle>{dt.ticket?.title ?? selected}</SheetTitle>
                <SheetDescription>
                  {dt.ticket?.id} · {dt.ticket ? STAGE_LABEL[dt.ticket.stage] : ""} · {dt.ticket?.user} · {dt.ticket?.channel}
                </SheetDescription>
              </SheetHeader>
              <div className="space-y-4 px-6 pb-6">
                <TicketTreeCard tree={tree} onOpen={setSelected} />
                <div>
                  <h3 className="mb-2 text-sm font-medium">
                    <Term id="stage" /> 用时
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {dt.timeline.map((tl, i) => (
                      <Badge key={`${tl.ts}-${i}`} variant="outline" className="max-w-full truncate">
                        <Term id={STAGE_TERM_ID[tl.stage] ?? tl.stage} /> {fmtTime(tl.ts).slice(-8)}
                        {tl.note ? ` · ${tl.note}` : ""}
                      </Badge>
                    ))}
                  </div>
                </div>
                <Separator />
                <div>
                  <h3 className="mb-2 text-sm font-medium">
                    <Term id="report" />
                  </h3>
                  <ReportBody rv={dt.report_view} />
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => setViewer({ kind: "report", ticket: dt.ticket?.id ?? "", title: `报告 · ${dt.ticket?.title ?? ""}` })}>
                      在查看器打开全文
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      全文受 <Term id="visibility" /> 约束:群聊且非 public 只发状态摘要,全文留面板与私聊。
                    </span>
                  </div>
                </div>
                <Separator />
                <div>
                  <h3 className="mb-2 text-sm font-medium">
                    <Term id="deliver" />(产物 → 目标 → 回执)
                  </h3>
                  <p className="mb-2 text-xs text-muted-foreground">
                    一行一投递记录:<Term id="once-key" /> deliver:&lt;ticket&gt;:&lt;assignment&gt; 每派遣排队一行,×N=尝试次数(&gt;1 即重复投递);无队列行且无回执=没投。什么时候看:想知道报告的产物投到哪了、有没有重复投。
                  </p>
                  <DeliverLedger ticket={dt.ticket?.id ?? ""} />
                </div>
                                <Separator />
                                <div>
                                  <h3 className="mb-2 text-sm font-medium">
                                    <Term id="ledger" />(关联台账;<Term id="basis" /> 两本账分列)
                                  </h3>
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
                                      {dt.by_basis.map((b) => (
                                        <TableRow key={b.basis}>
                                          <TableCell>
                                            {BASIS_TERM_ID[b.basis] ? <Term id={BASIS_TERM_ID[b.basis]} /> : <Badge variant="outline">{b.basis}</Badge>}
                                          </TableCell>
                                          <TableCell className="shrink-0 tabular-nums">{b.calls}</TableCell>
                                          <TableCell className="shrink-0 tabular-nums">{fmtTokens(b.tokens_in + b.tokens_out)}</TableCell>
                                          <TableCell className="shrink-0 text-right tabular-nums">{fmtCost(b.cost)}</TableCell>
                                        </TableRow>
                                      ))}
                                    </TableBody>
                                  </Table>
                                </div>
                <Separator />
                <div>
                  <h3 className="mb-2 text-sm font-medium">
                    <Term id="executor" />
                  </h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>状态</TableHead>
                        <TableHead>tokens</TableHead>
                        <TableHead className="text-right">成本</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {dt.assignments.map((a) => (
                        <TableRow key={a.id}>
                          <TableCell>
                            <Badge variant={a.status === "done" ? "outline" : a.status === "failed" ? "destructive" : "secondary"}>{a.status}</Badge>
                          </TableCell>
                          <TableCell className="shrink-0 tabular-nums text-xs">{fmtTokens(a.tokens_in + a.tokens_out)}</TableCell>
                          <TableCell className="shrink-0 text-right tabular-nums text-xs">{fmtCost(a.cost)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Separator />
                <div>
                  <h3 className="mb-2 text-sm font-medium">用量口径</h3>
                  <p className="mb-2 text-xs text-muted-foreground">
                    {dt.usage.state === "none"
                      ? "未执行:无派遣无账,不是 0 调用。"
                      : dt.usage.state === "unreported"
                        ? `未报账:有派遣未报账${dt.usage.unreported_calls > 0 ? `(已交付 ${dt.usage.unreported_calls} 未报,保守计 UNKNOWN 不并 0)` : ""}。`
                        : dt.usage.state === "zero"
                          ? "明确零:账行已报 0(0 是报出来的,不是没数据)。"
                          : `实测 ${dt.usage.settled ? fmtCost(dt.usage.settled.cost) : "—"} · 外报 ${dt.usage.reported_external ? fmtCost(dt.usage.reported_external.cost) : "—"}(两本账分列,不混算)`}
                  </p>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>
                          <Term id="basis" />
                        </TableHead>
                        <TableHead className="text-right">调用</TableHead>
                        <TableHead className="text-right">成本</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {dt.by_basis.map((b) => (
                        <TableRow key={b.basis}>
                          <TableCell>
                            {BASIS_TERM_ID[b.basis] ? <Term id={BASIS_TERM_ID[b.basis]} /> : <Badge variant="outline">{b.basis}</Badge>}
                          </TableCell>
                          <TableCell className="shrink-0 text-right tabular-nums text-xs">{b.calls}</TableCell>
                          <TableCell className="shrink-0 text-right tabular-nums text-xs">{fmtCost(b.cost)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Separator />
                <div>
                  <h3 className="mb-2 text-sm font-medium">审计行</h3>
                  <p className="mb-2 text-xs text-muted-foreground">
                    审计包按票收口(assignment/trigger 一并),不混无关事件;会话防双写靠租约 + <Term id="generation" />,出站副作用经 Effects <Term id="once-key" /> 幂等。
                  </p>
                  <AuditRows ticket={dt.ticket?.id ?? ""} onOpenViewer={setViewer} />
                </div>
              </div>
            </>
          ) : (
            <div className="p-6 text-sm text-muted-foreground">加载详情…</div>
          )}
        </SheetContent>
      </Sheet>

      <DetailDialog request={viewer} onClose={() => setViewer(null)} />
      <SearchSheet
        query={searchQuery}
        onClose={() => setSearchQuery("")}
        onOpenTicket={setSelected}
        onOpenViewer={setViewer}
        goTab={setTab}
      />
    </div>
  );
}
