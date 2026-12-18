// cospi page: loads the cospi panel URL configured in this plugin's options.
const DEFAULT_PANEL_URL = "http://127.0.0.1:3470/panel";

function fallback(why) {
  try { console.warn(`[cospi] ${why}; falling back to ${DEFAULT_PANEL_URL}`); } catch {}
  const notice = document.getElementById("notice");
  if (notice) {
    notice.textContent = `panel_url 配置无效(${why}),已回退默认 ${DEFAULT_PANEL_URL}`;
    notice.hidden = false;
  }
}

(async () => {
  let url = DEFAULT_PANEL_URL;
  try {
    const opts = (await globalThis.magpie.options.get()) || {};
    const raw = opts.panel_url;
    if (typeof raw === "string") {
      if (raw.trim()) url = raw.trim();
      else fallback("空值");
    } else if (raw !== undefined) {
      fallback("不是字符串");
    }
  } catch {}
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      fallback(`不支持的协议 ${parsed.protocol}`);
      url = DEFAULT_PANEL_URL;
    }
  } catch {
    fallback("不是合法 URL");
    url = DEFAULT_PANEL_URL;
  }
  document.getElementById("panel").src = url;
  document.getElementById("open").href = url;
  document.getElementById("url").textContent = url;
})();
