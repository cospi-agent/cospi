import { defineConfig } from "vitepress";

export default defineConfig({
  lang: "zh-CN",
  base: "/mastrapi/",
  title: "mastrapi",
  description: "省 token 的数字员工——Router/Worker 双层个人 agent 助手，自建计量审计、渠道插件、三档算力",
  cleanUrls: true,
  lastUpdated: true,
  srcExclude: ["**/*.example.json"],
  themeConfig: {
    logo: undefined,
    nav: [
      { text: "首页", link: "/" },
      { text: "快速上手", link: "/quickstart" },
      { text: "介绍与推广", link: "/promo" },
      { text: "接入测试", link: "/integration" },
      { text: "迁移与更新", link: "/upgrade" },
      { text: "架构图", link: "/architecture" },
      { text: "能力与差距", link: "/capabilities" },
      { text: "完整设计", link: "/DESIGN" },
      { text: "调研报告", link: "/RESEARCH" },
    ],
    sidebar: [
      {
        text: "上手",
        items: [
          { text: "首页 · 能力矩阵", link: "/" },
          { text: "快速上手（5 分钟）", link: "/quickstart" },
          { text: "接入测试指南（8 个接入点）", link: "/integration" },
          { text: "数据迁移与更新", link: "/upgrade" },
        ],
      },
      {
        text: "参考",
        items: [
          { text: "CLI 参考", link: "/cli" },
          { text: "配置手册", link: "/config" },
          { text: "总体架构图", link: "/architecture" },
          { text: "插件开发指南", link: "/plugin-dev" },
          { text: "能力清单与数字员工差距", link: "/capabilities" },
        ],
      },
      {
        text: "深度",
        items: [
          { text: "完整设计（DESIGN §1–47）", link: "/DESIGN" },
          { text: "调研报告", link: "/RESEARCH" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/mizuka-wu/mastrapi" }],
    outline: { level: [2, 3], label: "本页目录" },
    search: { provider: "local" },
    editLink: { pattern: "https://github.com/mizuka-wu/mastrapi/edit/main/docs/:path", text: "在 GitHub 编辑" },
  },
});
