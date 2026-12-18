// TUI 全屏终端界面(零新依赖,ANSI 原生;issue:交互式命令面)。TTY=全屏多视图;非 TTY 或 --once=单帧输出(可管道/可测)。
// 薄客户端不变量:数据全部来自 daemon HTTP 治理面,权限/计量/脱敏不在本地做。
import { createInterface, emitKeypressEvents } from "node:readline";

export interface TuiOpts { base: string; token: string; user: string; channel: string; once: boolean; send?: string; /** issue#123 显式 --scene(转发 daemon 解析) */ scene?: string; /** issue#123 显式 --model-alias(绕组直选,仍归属解析场景) */ modelAlias?: string; }
export interface TuiView { tickets: Row[]; usage: Row[]; chat: string[]; error?: string; }
export interface Row { cells: string[]; }

async function api<T>(base: string, token: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(8000),
  });
  const out = (await res.json().catch(() => ({}))) as T;
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  return out;
}

export async function fetchView(o: TuiOpts): Promise<TuiView> {
  const v: TuiView = { tickets: [], usage: [], chat: [] };
  try {
    const t = await api<{ tickets?: unknown[] }>(o.base, o.token, "/v1/admin/tickets");
    v.tickets = (t.tickets ?? []).map((x) => ({ cells: row(x) }));
  } catch (e) { v.error = String(e instanceof Error ? e.message : e); }
  try {
    const u = await api<{ rows?: unknown[] }>(o.base, o.token, "/v1/usage");
    v.usage = (u.rows ?? []).map((x) => ({ cells: row(x) }));
  } catch { /* 用量面缺省可空 */ }
  return v;
}

function row(x: unknown): string[] {
  if (typeof x !== "object" || x === null) return [String(x)];
  return Object.values(x).map((n) => String(n ?? "")).slice(0, 6);
}

const TABS = ["工单", "用量", "聊天"] as const;
type Tab = (typeof TABS)[number];

export function renderFrame(v: TuiView, tab: Tab, width: number): string {
  const head = `cospi tui  [${TABS.map((t) => (t === tab ? `▸${t}` : ` ${t} `)).join("|")}]  q退出 Tab切换`;
  const rows = tab === "工单" ? v.tickets : v.usage;
  const body = rows.length ? rows.map((r) => r.cells.join("  |  ").slice(0, width)) : ["(空)"];
  const chat = v.chat.slice(-8);
  return [
    head,
    "-".repeat(Math.max(8, Math.min(width, 120))),
    `# ${tab}(${rows.length || chat.length} 行)`,
    ...(tab === "聊天" ? chat : body),
    "-".repeat(Math.max(8, Math.min(width, 120))),
    ...(v.error ? [`⚠ ${v.error}`] : []),
  ].join("\n");
}

export async function cmdTui(o: TuiOpts): Promise<void> {
  if (o.send !== undefined) {
    // issue#123:显式 --scene/--model-alias 随 /v1/chat 转发(薄客户端,解析归 daemon Router/核心)。
    const r = await api<{ reply?: string }>(o.base, o.token, "/v1/chat", { message: o.send, user: o.user, channel: o.channel, ...(o.scene ? { scene: o.scene } : {}), ...(o.modelAlias ? { modelAlias: o.modelAlias } : {}) });
    console.log(r.reply ?? "");
    return;
  }
  const view = await fetchView(o);
  if (o.once || !process.stdin.isTTY) {
    console.log(renderFrame(view, "工单", Number(process.env.COLUMNS ?? 100)));
    return;
  }
  await tuiLoop(o, view);
}

async function tuiLoop(o: TuiOpts, view: TuiView): Promise<void> {
  let tab: Tab = "工单";
  let scroll = 0;
  let input = "";
  let typing = false;
  emitKeypressEvents(process.stdin);
  // issue:TUI 单键响应需 raw mode(否则终端行规程按行缓冲,首键要回车才达)。
  if (typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(true);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const draw = () => {
    const w = Number(process.env.COLUMNS ?? process.stdout.columns ?? 100);
    const frame = renderFrame(view, tab, w) + (typing ? `\n> ${input}` : "\n(按 i 聊天 | 1/2/3 切视图 | ↑↓ 滚动 | r 刷新 | q 退出)");
    process.stdout.write(`\x1b[?1049h\x1b[H\x1b[2J${frame}`);
  };
  const refresh = async () => { const v = await fetchView(o); v.chat = view.chat; Object.assign(view, v); draw(); };
  const timer = setInterval(() => void refresh(), 2000);
  process.stdin.on("keypress", (_ch, key) => {
    if (!key) return;
    if (typing) {
      if (key.name === "return") {
        const text = input; input = ""; typing = false;
        view.chat.push(`你: ${text}`);
        void api<{ reply?: string }>(o.base, o.token, "/v1/chat", { message: text, user: o.user, channel: o.channel, ...(o.scene ? { scene: o.scene } : {}), ...(o.modelAlias ? { modelAlias: o.modelAlias } : {}) })
          .then((r) => { view.chat.push(`cospi: ${r.reply ?? ""}`); draw(); })
          .catch((e) => { view.chat.push(`⚠ ${String(e)}`); draw(); });
      } else if (key.name === "escape") { typing = false; input = ""; }
      else if (key.name === "backspace") input = input.slice(0, -1);
      else if (key.sequence && key.sequence.length === 1 && !key.ctrl) input += key.sequence;
      draw();
      return;
    }
    if (key.name === "q") { clearInterval(timer); if (typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(false); process.stdout.write("\x1b[?1049l"); rl.close(); process.exit(0); return; }
    if (key.name === "tab" || key.name === "1" || key.name === "2" || key.name === "3") {
      tab = TABS[Math.max(0, Math.min(2, key.name === "tab" ? (TABS.indexOf(tab) + 1) % 3 : Number(key.name) - 1))];
      scroll = 0;
    } else if (key.name === "up") scroll = Math.max(0, scroll - 1);
    else if (key.name === "down") scroll += 1;
    else if (key.name === "r") { void refresh(); return; }
    else if (key.name === "i") { typing = true; }
    draw();
  });
  draw();
}
