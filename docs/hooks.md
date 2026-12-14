# Hooks（对齐 OpenClaw，迁移友好）

hooks 是**文件夹承载**的自动化钩子：`stateDir/hooks/<name>/` 一个目录一个 hook，**启动扫描 + 实时热重载**（增删改 500ms 防抖重扫，不重启 daemon）。事件形、目录布局、HOOK.md 元数据、handler 签名与 OpenClaw internal hooks 对齐——从 OpenClaw 迁移，hook 目录原样拷过来即可跑。

## 目录布局

```
<stateDir>/hooks/
  my-hook/
    HOOK.md          # 元数据（YAML frontmatter）
    handler.ts       # 处理器；查找序 handler.ts → handler.js → index.ts → index.js
```

## HOOK.md

```markdown
---
name: my-hook
description: "简述这个 hook 做什么"
metadata:
  { "openclaw": { "events": ["gateway:startup", "message"] } }
---
# My Hook
```

- `events` 支持**精确订阅**（`message:received`）与 **family 订阅**（`message` = 该族全部动作）；也可用简化写法 `events: message,command:new`。
- 顶层 `name` 省略时取目录名；`entries.<name>.enabled=false` 可停用（不删目录）。

## handler 签名（OpenClaw InternalHookEvent 兼容）

```ts
export default async (event) => {
  // event.type       family："command"|"session"|"agent"|"gateway"|"message"|"cospi"
  // event.action     动作名（"new"|"startup"|域事件名…）
  // event.sessionKey 会话/主体键（票 id、渠道会话、域事件 subject）
  // event.context    随事件而变的上下文
  // event.timestamp  Date
  // event.messages   初始空数组；handler 可 push 文本，由 producer 消费（对齐 OpenClaw）
};
```

**派发语义**（对齐 OpenClaw internal hooks）：同一事件的命中 hook **顺序 await**、异常吞录继续；handler 返回值不能阻断核心流；超时（默认 15s，`hooks.json` 可调）只放弃等待、不取消副作用。cospi 与 OpenClaw 的差别：派发对引擎是旁路异步（不阻塞提交/执行主链）。

## 事件双名

每个域事件恒发**原生名** `cospi:<域事件>`（如 `cospi:ticket.created`、`cospi:stage.changed`、`cospi:report.delivered`）；语义对齐处另发 **OpenClaw 兼容名**：

| cospi 域事件 | OpenClaw 兼容名 |
| --- | --- |
| `ticket.created` | `command:new` |
| `report.delivered` | `message:sent` |
| `exec.reported` | `session:patch` |
| daemon 启动/关停（直发） | `gateway:startup` / `gateway:shutdown` |

其余 OpenClaw 事件名（`session:compact:*`、`message:received` 等）在 HOOK.md 里可以照旧订阅，cospi 的对应点接入即触发；未接入的名字注册但不触发（与 OpenClaw 行为一致）。

## hooks.json（可选，stateDir 根）

```json
{
  "enabled": true,
  "entries": { "my-hook": { "enabled": true, "env": { "TOKEN": "…" } } },
  "load": { "extraDirs": ["/path/to/more/hooks"] },
  "timeoutMs": 15000
}
```

`entries.<name>.env` 与 OpenClaw 一致：**仅用于资格检查，不改 process.env**；handler 自行从 `event.context` 或本文件读取配置。

## 从 OpenClaw 迁移

1. `~/.openclaw/hooks/<name>/` 整目录拷到 `<stateDir>/hooks/`；`metadata.clawdbot`（旧格式）改名 `metadata.openclaw`。
2. `openclaw.json` 的 `hooks.internal.entries` 挪到 `hooks.json` 的 `entries`（字段同名）；`load.extraDirs` 同名。
3. handler 代码零改动（同签名同事件形）；差异仅两点：cospi 派发旁路异步、超时放弃等待不取消副作用。
4. OpenClaw 的 **plugin typed hooks**（`before_tool_call` 等改写/拦截类）与 **webhooks 入口**在 cospi 走插件面（`api.onEffect`/`api.http`，见 [插件开发](./plugin-dev)）——那不是 internal hooks 的地盘，两边本来就互不相通（OpenClaw 官方亦警告事件名不互通）。

## 验收

`tools/hooks-test.mjs`：folder 发现、精确/family 订阅、事件形、双名桥、异常吞录、热重载、停用项。
