// cospi page: loads the cospi panel URL configured in this plugin's options.
const DEFAULT_PANEL_URL = "http://127.0.0.1:3470/panel";

(async () => {
  let url = DEFAULT_PANEL_URL;
  try {
    const opts = (await globalThis.magpie.options.get()) || {};
    if (typeof opts.panel_url === "string" && opts.panel_url.trim()) url = opts.panel_url.trim();
  } catch {}
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") url = DEFAULT_PANEL_URL;
  } catch {
    url = DEFAULT_PANEL_URL;
  }
  document.getElementById("panel").src = url;
  document.getElementById("open").href = url;
  document.getElementById("url").textContent = url;
})();
