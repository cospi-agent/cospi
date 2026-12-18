import * as React from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import terms from "@/terms.json";

/** 术语表单一条目(terms.json 是唯一真源:词面 + 一句话解释;UI 不再另写第二套说法)。 */
export interface TermDef {
  id: string;
  term: string;
  one: string;
  where: string[];
}

const BY_ID: ReadonlyMap<string, TermDef> = new Map((terms as TermDef[]).map((t) => [t.id, t]));

/** 术语挂载点:渲染词面 + hover 一句话解释。面板所有裸术语处都挂 <Term id=…>(tools/panel-ux-test.mjs 双向扫点)。 */
export function Term({ id, children }: { id: string; children?: React.ReactNode }): React.ReactElement {
  const t = BY_ID.get(id);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-help underline decoration-dotted underline-offset-2">{children ?? t?.term ?? id}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-80">{t ? t.one : `术语表缺条目:${id}`}</TooltipContent>
    </Tooltip>
  );
}

/** 具名术语 id(间接挂载用;字面量在此集中,工具测试按 id 扫覆盖)。 */
export const STAGE_TERM_ID: Record<string, string> = {
  open: "stage-open",
  queued: "stage-queued",
  working: "stage-working",
  waiting_exec: "stage-waiting_exec",
  waiting_human: "stage-waiting_human",
  ready: "stage-ready",
  failed: "stage-failed",
  ended: "stage-ended",
  reopened: "stage-reopened",
};

/** 计量口径(basis)→ 术语 id;未知口径原样展示,不硬造第二套说法。 */
export const BASIS_TERM_ID: Record<string, string> = {
  settled: "basis-settled",
  reported_external: "basis-reported_external",
};
