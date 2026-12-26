import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitepress';

const siteOrigin = 'https://cli.shenlan61.com';
const pageUrl = (page: string) => `${siteOrigin}/${page.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '')}`;

export default defineConfig({
  title: 'Shenlan',
  description: 'Your AI Agent in the Terminal — local-first, BYOK, compounding capability.',
  appearance: { initialValue: 'light' } as unknown as boolean,
  cleanUrls: true,
  lastUpdated: true,
  sitemap: {
    hostname: siteOrigin,
  },
  transformPageData({ relativePath, frontmatter }, { siteConfig }) {
    const chinese = relativePath.startsWith('zh/');
    const englishPage = chinese ? relativePath.slice(3) : relativePath;
    const chinesePage = `zh/${englishPage}`;
    const alternatePage = chinese ? englishPage : chinesePage;
    frontmatter.head ??= [];
    frontmatter.head.push(['link', { rel: 'canonical', href: pageUrl(relativePath) }]);
    if (existsSync(resolve(siteConfig.srcDir, alternatePage))) {
      const englishUrl = pageUrl(englishPage);
      frontmatter.head.push(
        ['link', { rel: 'alternate', hreflang: 'en', href: englishUrl }],
        ['link', { rel: 'alternate', hreflang: 'zh-CN', href: pageUrl(chinesePage) }],
        ['link', { rel: 'alternate', hreflang: 'x-default', href: englishUrl }],
      );
    }
  },
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
    ['link', { rel: 'shortcut icon', href: '/favicon.ico' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: 'Shenlan — Your AI Agent in the Terminal' }],
    ['meta', { property: 'og:description', content: 'Private, local-first AI Agent workbench for your terminal. Bring your own key and connect shared memory via MCP.' }],
  ],
  locales: {
    root: {
      label: 'English',
      lang: 'en',
      themeConfig: {
        nav: [
          { text: 'Home', link: '/' },
          { text: 'Get Started', link: '/guide/getting-started' },
          { text: 'Features', link: '/guide/features' },
          { text: 'MemoryDock MCP', link: '/guide/mcp-memorydock' },
          { text: 'Models', link: '/guide/models' },
          { text: 'Shenlan AI', link: 'https://shenlan61.com' },
        ],
        sidebar: {
          '/guide/': [
            {
              text: 'Guide',
              items: [
                { text: 'Getting started', link: '/guide/getting-started' },
                { text: 'Core features', link: '/guide/features' },
                { text: 'Connect MemoryDock MCP', link: '/guide/mcp-memorydock' },
                { text: 'Security & local data', link: '/guide/security' },
                { text: 'Models & routing', link: '/guide/models' },
                { text: 'Model compatibility', link: '/guide/model-compatibility' },
              ],
            },
          ],
        },
        footer: {
          message: 'A product by <a href="https://shenlan61.com">Shenlan AI</a> · Bring your own key · <a href="https://shenlan61.com/#contact">Contact</a>',
          copyright: 'Copyright © 2026 Shenlan AI',
        },
      },
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh/',
      title: '深蓝 Shenlan',
      description: '运行在本地终端上的私有 Agent 工作台',
      themeConfig: {
        nav: [
          { text: '首页', link: '/zh/' },
          { text: '快速开始', link: '/zh/guide/getting-started' },
          { text: '核心能力', link: '/zh/guide/features' },
          { text: '接入 MemoryDock', link: '/zh/guide/mcp-memorydock' },
          { text: '模型接入', link: '/zh/guide/models' },
          { text: '深蓝智能官网', link: 'https://shenlan61.com/?lang=zh' },
        ],
        sidebar: {
          '/zh/guide/': [
            {
              text: '使用指南',
              items: [
                { text: '快速开始', link: '/zh/guide/getting-started' },
                { text: '核心能力', link: '/zh/guide/features' },
                { text: '接入 MemoryDock MCP', link: '/zh/guide/mcp-memorydock' },
                { text: '安全与本地数据', link: '/zh/guide/security' },
                { text: '模型接入', link: '/zh/guide/models' },
                { text: '模型兼容性矩阵', link: '/zh/guide/model-compatibility' },
              ],
            },
          ],
        },
        footer: {
          message: '由 <a href="https://shenlan61.com/?lang=zh">深蓝智能 Shenlan AI</a> 出品 · 模型自带 · <a href="https://shenlan61.com/?lang=zh#contact">联系我们</a>',
          copyright: 'Copyright © 2026 Shenlan AI',
        },
      },
    },
  },
  themeConfig: {
    search: { provider: 'local' },
    socialLinks: [
      { icon: 'github', link: 'https://github.com/liam61-hub/shenlan' },
    ],
  },
});
