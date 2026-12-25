// 测试替身(issue #235 口径 4:「测试位」要能喂真协议 + 喂内部):零网络、零计时、无 `fetch`。
// `loopbackSink` = 收集器(记录 send/stream 调用 + `degraded` 标记);真 `fetch`/`ws_factory` 注入在适配器自己的 test.mjs 里。
import { AGUI_KEYS, AGUI_READ_KINDS, AGUI_TRANSPORTS, AGUI_FRAME_KINDS } from "./envelope.ts";
import { streamDoc, turnRefOf, type AGUIOutputDoc } from "./mappers.ts";

/** 一份最小合法文档(对照 `@cospi/core` 侧 `OutputDocSchema`:version 恒 1 + format + blocks;镜像形制,不 import 那个包)。 */
export function makeDoc(text: string, opts: { docId?: string; sessionKey?: string; format?: string; error?: { kind: string; message: string } } = {}): AGUIOutputDoc {
  return {
    version: 1,
    format: opts.format ?? "digest",
    blocks: [{ id: "text:body", type: "Text", text }],
    ...(opts.docId === undefined ? {} : { docId: opts.docId }),
    ...(opts.sessionKey === undefined ? {} : { sessionKey: opts.sessionKey }),
    ...(opts.error === undefined ? {} : { error: opts.error }),
  };
}

/** 把一份文档摊成 AG-UI 事件数组(= `streamDoc` 的输出;喂 `foldDocText`/`aguiToChannelMessage` 断言双射用)。 */
export function makeStreamDoc(doc: AGUIOutputDoc, opts: { chunk?: number } = {}): ReturnType<typeof streamDoc> {
  return streamDoc(doc, opts);
}

/** 一条 4 形信封夹具:`kind` 走 4 kind 面(`stream`/`message`/`call`/`function-call` 一律不算,别手拼)。 */
export function makeEnvelope(blockId: string, slot = 0, body = "", kind: (typeof AGUI_FRAME_KINDS)[number] = "delta"): Record<string, unknown> {
  return { kind, blockId, slot, [AGUI_KEYS.TEXT]: body };
}

/** 会话级 4 把键夹具(反查用:键都在 + `turnRef` 整段 ≤40 ⇒ 可从右往左反查到 digest 段)。 */
export function makeSessionRef(channel: string, target: string, text: string): { sessionKey: string; docId: string; turnRef: string; callId: string } {
  return { sessionKey: `${channel}:${target}`, docId: "t1:a1", turnRef: turnRefOf(`${channel}:${target}`, text), callId: "c1" };
}

/** effects 队列桩(once_key 全等断言:`deliver:<ticketId>:<assignmentId>` 不是「前两段复合」)。 */
export function makeEffectsQueue(): { rows: Map<string, unknown>; addEffect(kind: string, payload: unknown, onceKey?: string): { effectId: number; deduped: boolean } } {
  const rows = new Map<string, unknown>();
  return {
    rows,
    addEffect(kind: string, payload: unknown, onceKey?: string) {
      const dup = onceKey !== undefined && rows.has(onceKey);
      if (onceKey !== undefined) rows.set(onceKey, payload);
      return { effectId: rows.size, deduped: dup };
    },
  };
}

/** 词表守卫清单(断言「4 kind ⊥ 4 类直读 ⊥ transport 3 类」时拿这三把,而不是在文档里抄数字)。 */
export const TESTKIT_WORDS = { frameKinds: AGUI_FRAME_KINDS, readKinds: AGUI_READ_KINDS, transports: AGUI_TRANSPORTS } as const;

/** 收集器 sink(替代真渠道):`send`/`stream` 各记一条;`stream` 逐快照收集,供断言「4 形只吃整份折叠」。 */
export function loopbackSink(): { sends: string[]; snapshots: string[][]; degraded: string[]; channel: { send: (t: string, output: { blocks?: { id: string; type: string; text?: string }[] }) => Promise<void>; stream: (t: string, snapshots: AsyncIterable<{ blocks: { id: string; type: string; text?: string }[] }>) => Promise<void>; capabilities: { stream: boolean; formats: string[]; callbacks: boolean } } } {
  const sends: string[] = [];
  const snapshots: string[][] = [];
  const degraded: string[] = [];
  const join = (blocks: { id: string; type: string; text?: string }[]): string => blocks.map((b) => b.text ?? "").join("\n");
  return {
    sends,
    snapshots,
    degraded,
    channel: {
      send: async (t, output) => { sends.push(join(output.blocks ?? [])); degraded.push("send"); },
      stream: async (t, snapshotsIn) => { const one: string[] = []; for await (const doc of snapshotsIn) { one.push(join(doc.blocks)); degraded.push("stream"); } snapshots.push(one); },
      capabilities: { stream: true, formats: ["digest"], callbacks: false },
    },
  };
}
