// issue#87 残余加固:面板渲染错误边界——单个 API 畸形/渲染异常不得让整板白屏。
// 类边界仅此处一处(React 要求 class 形);兜底给可行动出口:错误摘要 + 刷新重载。
import React from "react";

interface EBState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<React.PropsWithChildren, EBState> {
  state: EBState = { error: null };

  static getDerivedStateFromError(error: Error): EBState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // 只记最小线索,不上报外带(脱敏红线:日志/上报零凭据)。
    console.error(`panel: render failed (${error.message})`, info.componentStack ?? "");
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-8 text-sm">
        <div className="text-base font-semibold">面板渲染出错</div>
        <div className="max-w-xl break-words text-muted-foreground">
          {this.state.error.message}
        </div>
        <div className="text-muted-foreground">
          这通常是数据面响应异常,与工单数据无关;刷新重载即可恢复。
        </div>
        <button
          type="button"
          className="rounded-md border border-border bg-card px-3 py-1.5 hover:bg-accent"
          onClick={() => window.location.reload()}
        >
          刷新面板
        </button>
      </div>
    );
  }
}
