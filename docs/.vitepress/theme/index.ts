// 自定义主题：扩展默认主题，为 ```mermaid 代码块按需加载 mermaid 并渲染。
// 设计约束：不新增构建依赖（CI 用 pnpm install --frozen-lockfile），mermaid 走浏览器端动态 import；
// 加载/渲染失败时保留 <pre class="mermaid"> 原文，不影响正文阅读。
import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import { nextTick } from "vue";

const MERMAID_ESM = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
const RENDERED_ATTR = "data-mermaid-done";

type Mermaid = {
  initialize: (opts: Record<string, unknown>) => void;
  run: (opts: { nodes: HTMLElement[] }) => Promise<void>;
};

let mermaidPromise: Promise<Mermaid> | null = null;

function loadMermaid(): Promise<Mermaid> {
  if (!mermaidPromise) {
    mermaidPromise = import(/* @vite-ignore */ MERMAID_ESM).then((mod: unknown) => {
      const m = (mod as { default?: Mermaid }).default ?? (mod as Mermaid);
      m.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        themeVariables: { fontFamily: "inherit" },
      });
      return m;
    });
  }
  return mermaidPromise;
}

async function renderMermaid(): Promise<void> {
  if (typeof document === "undefined") return;
  const nodes = Array.from(document.querySelectorAll<HTMLElement>(`pre.mermaid:not([${RENDERED_ATTR}])`));
  if (nodes.length === 0) return;
  for (const n of nodes) n.setAttribute(RENDERED_ATTR, "pending");
  try {
    const mermaid = await loadMermaid();
    await mermaid.run({ nodes });
    for (const n of nodes) n.setAttribute(RENDERED_ATTR, "done");
  } catch (err) {
    // 失败回退为可读源码：清掉 pending 标记并打印一条警告，页面其余部分不受影响。
    for (const n of nodes) n.removeAttribute(RENDERED_ATTR);
    console.warn("[cospi docs] mermaid 渲染失败，已回退显示源码：", err);
  }
}

export default {
  extends: DefaultTheme,
  enhanceApp({ router }) {
    if (typeof window === "undefined") return;
    const schedule = (): void => {
      void nextTick(() => {
        // 留一拍给 VitePress 完成内容挂载
        window.setTimeout(() => void renderMermaid(), 0);
      });
    };
    router.onAfterRouteChanged = schedule;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", schedule, { once: true });
    } else {
      schedule();
    }
  },
} satisfies Theme;
