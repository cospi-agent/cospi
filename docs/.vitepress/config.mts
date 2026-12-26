import { defineConfig } from "vitepress";

/** 把 ```mermaid 代码块渲染为 <pre class="mermaid">，由主题里的客户端脚本加载 mermaid 渲染（零构建依赖）。 */
function mermaidFence(md: {
  renderer: { rules: Record<string, (tokens: { info: string; content: string }[], idx: number, options: unknown, env: unknown, self: unknown) => string> };
}): void {
  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const lang = (token.info ?? "").trim().split(/\s+/)[0];
    if (lang === "mermaid") {
      const body = (token.content ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      return `<div class="mermaid-wrap"><pre class="mermaid">${body}</pre></div>\n`;
    }
    return defaultFence ? defaultFence(tokens, idx, options, env, self) : "";
  };
}

export default defineConfig({
  base: "/cospi/",
  title: "cospi",
  cleanUrls: true,
  lastUpdated: true,
  srcExclude: ["**/*.example.json"],
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/cospi/logo.svg" }],
  ],
  markdown: {
    config: mermaidFence,
  },
  locales: {
    root: {
      label: "简体中文",
      lang: "zh-CN",
      description: "以 Git 与本地文件为唯一真源的个人与团队数字员工（Super-Agent）底座",
      themeConfig: {
        nav: [
          { text: "首页", link: "/" },
          { text: "快速上手", link: "/quickstart" },
          { text: "架构", link: "/architecture" },
          { text: "插件与扩展", link: "/plugin-dev" },
          { text: "多机协同", link: "/multi-node" },
          { text: "市场", link: "https://github.com/cospi-agent/marketplace" },
        ],
        sidebar: [
          {
            text: "快速开始",
            items: [
              { text: "首页 · 能力全景", link: "/" },
              { text: "快速上手（5 分钟）", link: "/quickstart" },
              { text: "介绍与推广", link: "/promo" },
              { text: "与同类产品对比", link: "/comparison" },
              { text: "magpie 资源插件", link: "/magpie" },
              { text: "接入测试指南", link: "/integration" },
              { text: "数据迁移与更新", link: "/upgrade" },
              { text: "Windows 部署与 PATH", link: "/windows" },
            ],
          },
          {
            text: "核心参考",
            items: [
              { text: "总体架构图", link: "/architecture" },
              { text: "CLI 参考", link: "/cli" },
              { text: "配置手册", link: "/config" },
              { text: "插件与 pi 扩展开发", link: "/plugin-dev" },
              { text: "Hooks 指南", link: "/hooks" },
              { text: "多机同步与主从协同", link: "/multi-node" },
              { text: "能力清单与差距", link: "/capabilities" },
              { text: "能力事实矩阵（自动生成）", link: "/capabilities.generated" },
              { text: "文档漂移任务表", link: "/doc-code-drift" },
              { text: "能力清单审计 12 域（M0）", link: "/capability-audit" },
            ],
          },
          {
            text: "深度文档",
            items: [
              { text: "设计宪法（DESIGN）", link: "/DESIGN" },
              { text: "调研报告（RESEARCH）", link: "/RESEARCH" },
            ],
          },
        ],
        outline: { level: [2, 3], label: "本页目录" },
        editLink: {
          pattern: "https://github.com/cospi-agent/cospi/edit/main/docs/:path",
          text: "在 GitHub 上编辑此页",
        },
        docFooter: { prev: "上一页", next: "下一页" },
        lastUpdated: { text: "最后更新于" },
      },
    },
    en: {
      label: "English",
      lang: "en-US",
      link: "/en/",
      description: "A Git-and-local-file-first Super-Agent foundation for individuals and teams",
      themeConfig: {
        nav: [
          { text: "Home", link: "/en/" },
          { text: "Quick Start", link: "/en/quickstart" },
          { text: "Architecture", link: "/en/architecture" },
          { text: "Comparison", link: "/en/comparison" },
          { text: "Architecture (ZH)", link: "/architecture" },
          { text: "Plugins", link: "/en/plugin-dev" },
          { text: "Marketplace", link: "https://github.com/cospi-agent/marketplace" },
        ],
        sidebar: [
          {
            text: "Getting Started",
            items: [
              { text: "Overview", link: "/en/" },
              { text: "Quick Start (5 min)", link: "/en/quickstart" },
              { text: "Architecture", link: "/en/architecture" },
              { text: "Comparison", link: "/en/comparison" },
              { text: "magpie Resource Plugin", link: "/en/magpie" },
              { text: "CLI Reference", link: "/en/cli" },
              { text: "Configuration Guide", link: "/en/config" },
            ],
          },
          {
            text: "Core Reference",
            items: [
              { text: "Plugin & pi Extension Dev", link: "/en/plugin-dev" },
              { text: "Multi-Node & Hub-Node", link: "/en/multi-node" },
              { text: "Capabilities & Gaps", link: "/en/capabilities" },
              { text: "Generated Capabilities Matrix (ZH)", link: "/capabilities.generated" },
              { text: "Capability Audit (M0, 12 domains)", link: "/en/capability-audit" },
            ],
          },
          {
            text: "Deep Reference (Chinese)",
            items: [
              { text: "Architecture Diagram", link: "/architecture" },
              { text: "Hooks Guide", link: "/hooks" },
              { text: "Upgrade & Rollback", link: "/en/upgrade" },
              { text: "Windows Deployment & PATH", link: "/en/windows" },
              { text: "Backup & Migration (ZH)", link: "/upgrade" },
              { text: "Design Constitution (DESIGN)", link: "/DESIGN" },
            ],
          },
        ],
        outline: { level: [2, 3], label: "On this page" },
        editLink: {
          pattern: "https://github.com/cospi-agent/cospi/edit/main/docs/:path",
          text: "Edit this page on GitHub",
        },
      },
    },
  },
  themeConfig: {
    logo: { light: "/logo-light.svg", dark: "/logo-dark.svg" },
    socialLinks: [{ icon: "github", link: "https://github.com/cospi-agent/cospi" }],
    search: { provider: "local" },
  },
});
