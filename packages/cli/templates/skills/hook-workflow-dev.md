---
name: hook-workflow-dev
description: HOOK.md 与 workflow 编写规范——事件名表、schedule、超时 abort 防写
---

# Hook 与 workflow 编写规范

## 目录承载

```
hooks/daily-brief/
  HOOK.md        # 元数据:events / schedule / permissions
  handler.ts     # 默认导出 (event, ctx) => void | Promise<void>
workflows/w1/
  WORKFLOW.md    # (或 workflow.json)流程说明,cron 由 workflow/hooks 承载
```

## HOOK.md 事件名表

- 原生域事件:`cospi:<type>`(如 `cospi:ticket.created`、`cospi:stage.changed`、`cospi:report.delivered`)。
- family 订阅:`cospi`(全部域事件)、`cron`;兼容族:`command`/`session`/`agent`/`gateway`/`message`(如 `command:new` = ticket.created 的等价名)。
- 精确订阅 `type:action`;**裸域名(如 `ticket.created`)从不命中**——用 `cospi:ticket.created`。写错了 `cospi hooks doctor` 会点名悬空订阅。

## schedule(cron)

```yaml
schedule: "@every 30s"        # 或 "@every 5m" / "@every 1h"
# schedule: "*/15 9-18 * * 1-5"   # 5 段:分 时 日 月 周(0=周日;支持 *、星斜 n、a-b、列表)
permissions: cron             # 声明 schedule 必须持有 cron
```

occurrence 幂等:上一回未完成时重叠跳过;重启不丢 occurrence(持久 in-flight 记录)。

## handler 与超时防写

```ts
export default async (ev, ctx) => {
  // ctx 只含 HOOK.md 里声明的能力 + signal;未声明的调用即抛
  if (ctx.signal.aborted) return;          // 超时后写口已物理封锁,提前退
  ctx.submit?.({ text: `日报:${ev.context.title}` });   // permissions: submit
};
```

**铁律**:超时(默认 15s)后 `ctx` 的写口(submit/effect/trigger/onEvent/exec/http)一律抛错——不要在超时后补写;长活拆成多段或改用 `api.every` 定时。

## 验收

```bash
cospi hooks doctor        # 悬空订阅=0
# tools/hooks-test.mjs 的用例形态就是最好的样例
```
