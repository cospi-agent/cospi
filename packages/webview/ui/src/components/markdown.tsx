// issue#113 #6 统一模型输出渲染器组件(渲染核心在 @/lib/markdown 纯 TS 单实例;
// 问一问结论/Ticket 报告/员工档案共用本组件,后续挖掘摘要、四行卡同用,不许各写一份)。
import * as React from "react";
import { cn } from "@/lib/utils";
import { renderMarkdown } from "@/lib/markdown";

export { renderMarkdown };

/** 模型输出渲染面(转义先行,注入不执行;样式经容器任意变体统一)。 */
export function Markdown({ text, className }: { text: string; className?: string }): React.ReactElement {
  return (
    <div
      className={cn(
        "text-sm leading-relaxed [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-medium [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_pre]:my-2 [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:text-xs [&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_td]:text-xs [&_th]:border [&_th]:bg-muted [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:text-xs [&_ul]:list-disc [&_ul]:pl-5",
        className,
      )}
      dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }}
    />
  );
}
