// issue#77 审批面上板(curate→review + 破坏性四档):pending/卡壳列表 + 批准/拒绝 + 留痕。
// 同一 SPA 按 principal 出数据:非 admin/panel 视角无此面(服务端不给数据 → UI 不渲染;API 侧 403 是第二层,
// 「双层不可见」的第一层在此)。不做两套界面——只做数据分权。
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtTime, reviewPending, type ApprovalRow } from "./api";

export function ApprovalsPanel({ pending, stuck, onDone }: { pending: ApprovalRow[]; stuck: ApprovalRow[]; onDone: () => void }): React.ReactElement {
  const [msg, setMsg] = React.useState("");
  // issue#91:待审才允许批准/拒绝,卡壳(approved/applying/failed)只允许重试;动作后 onDone 重拉状态,条目随真实状态出列。
  const act = (id: string, decision: "approve" | "reject"): void => {
    void reviewPending(id, decision).then((ok) => {
      setMsg(ok ? `${id} ${decision === "approve" ? "批准,已落地" : "拒绝,不落地"}` : `${id} 未生效:决定已生效或状态机不允许(已刷新)`);
      onDone();
    });
  };
  const rows = [...pending, ...stuck];
  return (
    <Card>
      <CardHeader>
        <CardTitle>审批(curate → review;破坏性四档同通道)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {msg ? <p className="text-xs text-muted-foreground">{msg}</p> : null}
        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">pending: 空</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>id</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>person</TableHead>
                <TableHead>路径</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>提审</TableHead>
                <TableHead className="text-right">动作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-mono text-xs">{r.id.slice(0, 12)}</TableCell>
                  <TableCell>{r.kind}</TableCell>
                  <TableCell>{r.person_id}</TableCell>
                  <TableCell className="max-w-64 truncate">{r.path}</TableCell>
                  <TableCell>{r.status === "pending" ? "待审" : `卡壳(${r.status})可重试`}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{fmtTime(r.created_ts).slice(-8)}</TableCell>
                  <TableCell className="space-x-2 text-right">
                    <Button size="sm" onClick={() => act(r.id, "approve")}>
                      {r.status === "pending" ? "批准" : "重试"}
                    </Button>
                    {r.status === "pending" ? (
                      <Button size="sm" variant="outline" onClick={() => act(r.id, "reject")}>
                        拒绝
                      </Button>
                    ) : null}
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
