import * as React from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fetchDaemonLogTail, type LogTail } from "./api";

/**
 * issue#84 日志只读 Tab:daemon.log 尾窗展示(GET /v1/admin/logs/tail?limit=&offset=)。
 * 「上翻更旧」走 offset 游标(nextOffset 续页,旧行前接);手动刷新 + 30s 自动刷新复位到最新窗——
 * 已上翻看过历史时自动刷新暂停(位置不被清),手动刷新随时复位。
 */
export function LogsTab(): React.ReactElement {
  const [tail, setTail] = React.useState<LogTail | null>(null);
  const [msg, setMsg] = React.useState("");
  const pagedRef = React.useRef(false);

  const refresh = React.useCallback(() => {
    fetchDaemonLogTail(200, 0)
      .then((t) => {
        pagedRef.current = false;
        setTail(t);
        setMsg("");
      })
      .catch((e: Error) => setMsg(`日志读取失败:${e.message}`));
  }, []);
  React.useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      if (!pagedRef.current) refresh();
    }, 30_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const loadOlder = (): void => {
    if (!tail) return;
    void fetchDaemonLogTail(200, tail.nextOffset)
      .then((t) => {
        pagedRef.current = true;
        setTail({ ...t, lines: [...t.lines, ...tail.lines] });
      })
      .catch((e: Error) => setMsg(`更旧行读取失败:${e.message}`));
  };

  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">daemon.log 只读尾窗(行已过出口脱敏)</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-2 p-4 pt-0">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={loadOlder} disabled={!tail || tail.eof}>
            上翻更旧
          </Button>
          <Button size="sm" variant="ghost" onClick={refresh}>
            刷新
          </Button>
          <span className="text-xs text-muted-foreground">
            {tail
              ? `窗口内 ${tail.totalLines} 行${tail.windowed ? "(文件超 4MiB,仅尾部窗口)" : ""} · 自动刷新 30s${pagedRef.current ? "(已上翻,自动刷新暂停)" : ""}`
              : "30s 自动刷新"}
          </span>
          {msg ? <span className="text-xs text-destructive">{msg}</span> : null}
        </div>
        {tail && tail.lines.length > 0 ? (
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{tail.lines.join("\n")}</pre>
        ) : (
          <div className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">
            {msg ? "读取失败,见上方错误" : "还没有日志行:daemon 启动后写 stateDir/daemon.log;文件缺失是空窗,不是错误。"}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
