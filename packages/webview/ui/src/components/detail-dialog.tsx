import * as React from "react";
import { Markdown } from "@/components/markdown";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Check, Copy, X } from "lucide-react";
import { auditTextUrl, auditUrl, fetchArchivePreview, fetchDrift, fetchReport } from "@/api";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * 查看器请求:每个已知截断点一种 kind(issue#84;tools/panel-ux-test.mjs 按 kind 扫接线)。
 * 立即类直接带全文;取数类由查看器拉全文(report→/panel/report,drift→/panel/drift,audit→/panel/audit)。
 */
export type ViewerRequest =
  | { kind: "event-data"; title: string; text: string }
  | { kind: "trigger-verdict"; title: string; text: string }
  | { kind: "report"; ticket: string; title: string }
  | { kind: "drift-diff"; ticket: string; title: string }
  | { kind: "drift-files"; ticket: string; title: string }
  | { kind: "audit"; ticket: string; title: string }
  | { kind: "audit-line"; title: string; text: string }
  | { kind: "log-line"; title: string; text: string }
  | { kind: "history-archive"; ticket: string; title: string };

/** >200 行做行窗口虚拟滚动(只渲染窗口内,「继续加载」扩窗)。 */
const LINE_WINDOW = 200;
/** 超大内容阈值:查看器内附审计包导出深链(jsonl,走 api.auditUrl)。 */
const EXPORT_THRESHOLD = 64 * 1024;

async function loadViewer(req: ViewerRequest): Promise<string> {
  switch (req.kind) {
    case "event-data":
    case "trigger-verdict":
    case "audit-line":
    case "log-line":
      return req.text;
    case "report": {
      const r = await fetchReport(req.ticket);
      return r.text || "(本票还没有报告)";
    }
    case "drift-diff": {
      const r = await fetchDrift(req.ticket);
      return r.diff || "(无 diff)";
    }
    case "drift-files": {
      const r = await fetchDrift(req.ticket);
      return r.files.map((f) => `${(f.status || " ").padEnd(3)} ${f.path}`).join("\n") || "(无变更文件)";
    }
    case "audit": {
      const res = await fetch(auditTextUrl(req.ticket));
      if (!res.ok) throw new Error(`audit ${res.status}`);
      return (await res.text()) || "(空审计包)";
    }
    case "history-archive": {
      const a = await fetchArchivePreview(req.ticket);
      const files = a.files.map((f) => `${f.path} (${f.size}B, sha256 ${f.sha256.slice(0, 12)}…)`).join("\n");
      return `归档文件清单:\n${files || "(无文件条目,补丁即全部内容)"}\n\n补丁全文:\n${a.diff || "(无 diff)"}`;
    }
  }
}

/** 完整查看器(Radix Dialog):全文渲染 + 一键复制(带已复制反馈)+ 行窗口 + 超大内容导出深链。 */
export function DetailDialog({ request, onClose }: { request: ViewerRequest | null; onClose: () => void }): React.ReactElement {
  const [text, setText] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [visible, setVisible] = React.useState(LINE_WINDOW);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!request) return;
    setText("");
    setError(null);
    setVisible(LINE_WINDOW);
    setCopied(false);
    let alive = true;
    loadViewer(request)
      .then((t) => {
        if (alive) setText(t);
      })
      .catch((e: Error) => {
        if (alive) setError(String(e?.message ?? e));
      });
    return () => {
      alive = false;
    };
  }, [request]);

  const copy = (): void => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => setError("复制失败(剪贴板不可用),请手动选择文本"));
  };

  const lines = text ? text.split("\n") : [];
  const shown = lines.slice(0, visible);
  const exportTicket = request && "ticket" in request ? request.ticket : null;

  return (
    <DialogPrimitive.Root open={!!request} onOpenChange={(open: boolean) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/80 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          className={cn(
            "fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[min(56rem,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-lg border bg-background p-6 shadow-lg",
          )}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <DialogPrimitive.Title className="truncate text-sm font-semibold">{request?.title ?? "查看器"}</DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-1 text-xs text-muted-foreground">
                {error ? <span className="text-destructive">{error}</span> : `${lines.length} 行 · 点「复制」取全文`}
              </DialogPrimitive.Description>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button size="sm" variant="outline" onClick={copy} disabled={!text}>
                {copied ? <Check className="mr-1 h-3.5 w-3.5" /> : <Copy className="mr-1 h-3.5 w-3.5" />}
                {copied ? "已复制" : "复制"}
              </Button>
              <DialogPrimitive.Close className="rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-none">
                <X className="h-4 w-4" />
                <span className="sr-only">关闭</span>
              </DialogPrimitive.Close>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto rounded-md bg-muted p-3">
            {!text && !error ? (
              <div className="text-xs text-muted-foreground">加载中…</div>
            ) : request?.kind === "report" ? (
              // issue#113 #6:模型输出富文本(与问一问/员工档案同一渲染器,单实例);复制仍取原文。
              <Markdown text={text} />
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-xs">{shown.join("\n")}</pre>
            )}
            {request?.kind !== "report" && visible < lines.length ? (
              <Button size="sm" variant="outline" className="mt-3" onClick={() => setVisible((v) => v + LINE_WINDOW)}>
                继续加载 {Math.min(LINE_WINDOW, lines.length - visible)} 行(已显示 {visible}/{lines.length})
              </Button>
            ) : null}
          </div>
          <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>{lines.length > LINE_WINDOW ? "超长内容按行窗口展示,全文以复制/导出为准" : "全文原样展示"}</span>
            {exportTicket && text.length > EXPORT_THRESHOLD ? (
              <a className="shrink-0 underline underline-offset-2" href={auditUrl(exportTicket, "jsonl")}>
                超大内容:导出审计包 jsonl
              </a>
            ) : null}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
