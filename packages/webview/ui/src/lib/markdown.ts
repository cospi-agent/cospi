// issue#113 #6 模型输出渲染核心(纯 TS,零 JSX —— 测试与组件共用同一实例,不许三处各写一份)。
// XSS 消毒=转义先行(escape-first):原文全量转义后才拼装本模块自己生成的标签——注入的 <script>/<img onerror> 一律成文本,
// 不依赖黑名单、不打补丁;链接白名单(http/https/mailto)再断一层 javascript: 类注入。

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ESCAPES[c]!);
}

/** 行内语法(输入须已转义):行内代码 → 粗体 → 斜体 → 链接(白名单 href)。 */
function inline(escaped: string): string {
  let s = escaped;
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, href: string) =>
    /^(https?:\/\/|mailto:)/i.test(href) ? `<a href="${href}" target="_blank" rel="noreferrer">${text}</a>` : `${text}(${href})`,
  );
  return s;
}

const PARA_STOP = /^(#{1,4}\s|```|\||(\s*[-*]|\s*\d+\.)\s)/;

/**
 * markdown → HTML(标题/围栏代码/表格/列表/段落/行内样式)。纯函数可单测。
 * 输出只含本函数拼装的标签与转义文本 —— renderMarkdown(x).includes("<script") 恒为假(XSS 面断言)。
 */
export function renderMarkdown(src: string): string {
  const lines = (src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^```(\S*)\s*$/.exec(line);
    if (fence) {
      const lang = /[\w-]+/.exec(fence[1] ?? "")?.[0] ?? "";
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) body.push(lines[i++]!);
      i++; // 收尾 ```
      out.push(`<pre class="md-code"><code${lang ? ` class="language-${lang}"` : ""}>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const lv = h[1]!.length;
      out.push(`<h${lv}>${inline(escapeHtml(h[2]!))}</h${lv}>`);
      i++;
      continue;
    }
    if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1]!)) {
      const cells = (row: string): string[] =>
        row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => inline(escapeHtml(c.trim())));
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      out.push(
        `<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>` +
          `${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
      );
      continue;
    }
    const li = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      const ordered = /\d/.test(li[2]!);
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(lines[i]!);
        if (!m || /\d/.test(m[2]!) !== ordered) break;
        items.push(`<li>${inline(escapeHtml(m[3]!))}</li>`);
        i++;
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !PARA_STOP.test(lines[i]!)) para.push(lines[i++]!);
    out.push(`<p>${para.map((l) => inline(escapeHtml(l))).join("<br/>")}</p>`);
  }
  return out.join("\n");
}
