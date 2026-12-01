import { describe, expect, it } from 'vitest';
import React from 'react';
import { Box } from 'ink';
import { render } from 'ink';
import chalk from 'chalk';
import { MessageItem, formatDivider, formatUserBlock, renderMarkdown } from '../components/MessageItem.js';
import { setLightBackground } from '../terminal-background.js';
import { makeTtyStream } from './scrollback-harness.js';
import { displayWidth } from '../markdown-utils.js';
import { StreamingLine } from '../components/StreamingLine.js';

chalk.level = 1;

/** 渲染 React 节点到纯文本（剥掉 ANSI 颜色码） */
function renderToText(node: React.ReactElement): string {
  const stdout = makeTtyStream('stdout');
  const stdin = makeTtyStream('stdin');
  const chunks: Buffer[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
  const { unmount } = render(node, {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  unmount();
  return Buffer.concat(chunks).toString('utf8').replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '');
}

/** 渲染 React 节点并保留 ANSI/终端控制序列。 */
function renderToRaw(node: React.ReactElement): string {
  const stdout = makeTtyStream('stdout');
  const stdin = makeTtyStream('stdin');
  const chunks: Buffer[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
  const { unmount } = render(node, {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  unmount();
  return Buffer.concat(chunks).toString('utf8');
}

describe('renderMarkdown（MessageItem 渲染器）', () => {
  it('renders one info marker for a multiline system message and aligns its rows', () => {
    const node = <MessageItem role="system" content={'  Model: example\n\n  Provider: Example'} />;
    const raw = renderToRaw(node);
    const text = renderToText(node);
    const rows = text.split('\n').filter(line => line.includes('Model:') || line.includes('Provider:'));

    expect(raw.match(/ℹ/gu)).toHaveLength(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.indexOf('Model:')).toBe(rows[1]!.indexOf('Provider:'));
  });

  it.each([
    ['info', 'ℹ', '\u001b[36m'],
    ['success', '✓', '\u001b[32m'],
    ['warning', '⚠', '\u001b[33m'],
    ['error', '✗', '\u001b[31m'],
  ] as const)('uses the %s marker and semantic color', (systemKind, marker, color) => {
    const raw = renderToRaw(
      <MessageItem role="system" systemKind={systemKind} content="  Example result" />,
    );

    expect(raw).toContain(`${color}${marker}`);
  });

  it('uses a contrasting blue info marker on a light terminal background', () => {
    setLightBackground(true);
    try {
      const raw = renderToRaw(
        <MessageItem role="system" systemKind="info" content="  Example result" />,
      );
      expect(raw).toContain('\u001b[34mℹ');
    } finally {
      setLightBackground(false);
    }
  });

  it('为结构化段落标题添加彩色标识，并在多段结构中自动编号', () => {
    const raw = renderToRaw(
      <MessageItem
        role="assistant"
        content={'## **名称与来历**\n巴公房子由俄商投资兴建。\n\n## **位置**\n位于汉口。\n\n## **建筑特色**\n具有三角形平面。'}
      />,
    );
    expect(raw).toContain('\x1b[36m1. ');
    expect(raw).toContain('\x1b[35m◆ ');
    expect(raw).toContain('名称与来历');
    expect(raw).toContain('\x1b[36m3. ');
  });

  it('不为单个小节自动编号', () => {
    const raw = renderToRaw(<MessageItem role="assistant" content={'## **位置**\n位于汉口。'} />);
    expect(raw).toContain('◆ ');
    expect(raw).not.toContain('1. ◆');
  });

  it('浅色背景下标题改用深色高对比配色（黑/蓝），◆ 标记保持品红', () => {
    setLightBackground(true);
    try {
      const raw = renderToRaw(
        <MessageItem
          role="assistant"
          content={'## **名称与来历**\n巴公房子由俄商投资兴建。\n\n## **位置**\n位于汉口。\n\n## **建筑特色**\n具有三角形平面。\n\n### 小节\n深色模式用青色。'}
        />,
      );
      expect(raw).toContain('\x1b[34m1. ');
      expect(raw).toContain('\x1b[34m3. ');
      expect(raw).toContain('\x1b[35m◆ ');
      expect(raw).toContain('\x1b[30m');
      expect(raw).toContain('名称与来历');
      expect(raw).toContain('小节');
      // 深色主题的白色标题与青色编号在浅色模式不再出现
      expect(raw).not.toContain('\x1b[37m');
      expect(raw).not.toContain('\x1b[36m1. ');
    } finally {
      setLightBackground(false);
    }
  });

  it('会话文本的重点词按语义着色，流式行沿用相同高亮', () => {
    const completed = renderToRaw(
      <MessageItem role="assistant" content="注意：发生错误；操作成功，任务已完成。" />,
    );
    expect(completed).toContain('\x1b[33m注意\x1b[39m');
    expect(completed).toContain('\x1b[31m错误\x1b[39m');
    expect(completed).toContain('\x1b[32m成功\x1b[39m');
    expect(completed).toContain('\x1b[32m完成\x1b[39m');

    const streaming = renderToRaw(<StreamingLine text="Important: success" />);
    expect(streaming).toContain('\x1b[36mImportant\x1b[39m');
    expect(streaming).toContain('\x1b[32msuccess\x1b[39m');
  });

  it('助手正文和流式行不显示左竖线，编号标题在两种渲染路径中均使用青色', () => {
    const body = '1. 万圣节在中国已变成“社交娱乐节”\n它不算法定假日。';
    const completed = renderToRaw(<MessageItem role="assistant" content={body} />);
    const streaming = renderToRaw(<StreamingLine text="1. 万圣节在中国已变成“社交娱乐节”" />);

    expect(completed).not.toContain('│');
    expect(streaming).not.toContain('│');
    expect(completed).toContain('\x1b[36m万圣节在中国已变成“社交娱乐节”\x1b[39m');
    expect(streaming).toContain('\x1b[36m万圣节在中国已变成“社交娱乐节”\x1b[39m');
    expect(completed).toContain('它不算法定假日。');
    expect(completed).not.toContain('\x1b[36m它不算法定假日。');
  });

  it('任务列表按状态、编号和技术关键词着色', () => {
    const raw = renderToRaw(
      <MessageItem
        role="user"
        content={'[✓] A-1: 把 client_max_body_size 的 tests/cache.rs 修改归入原提交\n[→] B-0: 修复监听 socket 未设 SO_REUSEADDR（重启必陷 TIME_WAIT）\n[ ] B-1: 在 main 上跑回归（127 全绿）'}
      />,
    );
    expect(raw).toContain('\x1b[32m[✓]\x1b[39m');
    expect(raw).toContain('\x1b[36mA-1\x1b[39m');
    expect(raw).toContain('\x1b[36mclient_max_body_size\x1b[39m');
    expect(raw).toContain('\x1b[36mtests/cache.rs\x1b[39m');
    expect(raw).toContain('\x1b[33m[→]\x1b[39m');
    expect(raw).toContain('\x1b[36mSO_REUSEADDR\x1b[39m');
    expect(raw).toContain('\x1b[36mTIME_WAIT\x1b[39m');
    expect(raw).toContain('\x1b[2m[ ]\x1b[22m');
    expect(raw).toContain('\x1b[32m全绿\x1b[39m');
  });

  it('原始状态清单行按整行区分进行中、待办和已完成', () => {
    const content = '[→] 进行中任务\n[ ] 待处理任务\n[✓] 已完成任务';
    for (const render of [
      () => renderToRaw(<MessageItem role="assistant" content={content} />),
      () => renderToRaw(<StreamingLine text="[→] 进行中任务" />),
      () => renderToRaw(<StreamingLine text="[ ] 待处理任务" />),
      () => renderToRaw(<StreamingLine text="[✓] 已完成任务" />),
    ]) {
      const raw = render();
      if (raw.includes('进行中任务')) {
        expect(raw).toContain('\x1b[33m');
        expect(raw).toContain('进行中任务');
      }
      if (raw.includes('待处理任务')) {
        expect(raw).toContain('\x1b[2m');
        expect(raw).toContain('待处理任务');
      }
      if (raw.includes('已完成任务')) {
        expect(raw).toContain('\x1b[32m');
        expect(raw).toContain('☑');
        expect(raw).toContain('已完成任务');
      }
    }
  });

  it('单行 $$...$$ 公式块正常渲染（回归：曾因索引回退导致无限循环）', () => {
    const nodes = renderMarkdown('$$X = \\int_{-\\infty}^{\\infty} x(t) dt$$');
    expect(nodes.length).toBe(1);
  });

  it('多行 $$ 公式块正常渲染', () => {
    const nodes = renderMarkdown('$$\nx = 1\n$$');
    expect(nodes.length).toBe(1);
  });

  it('标题 + 表格 + 公式的完整消息可渲染', () => {
    const md = [
      '# 标题',
      '',
      '$$x = 1$$',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
    ].join('\n');
    const nodes = renderMarkdown(md);
    // 标题 1 + 空行 1 + 公式 1 + 空行 1 + 表格块 1 = 5
    expect(nodes.length).toBe(5);
  });

  it('长公式单元格折行成多行且行结构完整', () => {
    const md = [
      '| 定理 | 公式 | 意义 |',
      '|------|------|------|',
      '| 帕塞瓦尔定理 | $\\int_{-\\infty}^{\\infty} |f(t)|^2 dt = \\frac{1}{2\\pi}\\int_{-\\infty}^{\\infty} |F(\\omega)|^2 d\\omega$ | 时域能量 = 频域能量 |',
    ].join('\n');
    const nodes = renderMarkdown(md);
    // 表格整体为 1 个 TableBlock 节点
    expect(nodes.length).toBe(1);
  });

  it('跨行行内代码 span 解析为代码而非原样反引号', () => {
    const md = [
      '`core/config/mod.r  ServerConfig.http2 字段 + 校验「启用 http2 须配置 tls」',
      '    s`',
    ].join('\n');
    const text = renderToText(<Box flexDirection="column">{renderMarkdown(md)}</Box>);
    expect(text).not.toContain('`');
    expect(text).toContain('core/config/mod.r');
    expect(text).toContain('ServerConfig.http2');
    expect(text).toContain('tls');
  });

  it('表格渲染为 Codex 风格（表头重线 + 行间轻线）而非盒子边框，列宽含 emoji 对齐', () => {
    const md = [
      '| 阶段 | 状态 |',
      '|------|------|',
      '| 初始化 | ⏳ 进行中 |',
      '| 收尾 | ⬛ 待办 |',
    ].join('\n');
    const text = renderToText(<Box flexDirection="column">{renderMarkdown(md)}</Box>);
    expect(text).toContain('━'); // 表头重分隔线
    expect(text).toContain('─'); // 行间轻分隔线
    expect(text).not.toContain('┌');
    expect(text).not.toContain('├');
    expect(text).not.toContain('└');
    expect(text).not.toContain('│');
    expect(text).not.toContain('| 阶段 | 状态 |');
    // 分隔线（含 emoji 列）与各行显示宽度一致（列对齐回归：曾因每格内边距不一致错位 1 列）
    const widths = text.split('\n')
      .filter(l => l.includes('━') || l.includes('─'))
      .map(l => displayWidth(l));
    expect(widths.every(w => w === widths[0])).toBe(true);
  });

  it('有序列表保留序号（回归：曾丢失数字）', () => {
    const text = renderToText(
      <Box flexDirection="column">{renderMarkdown('1. 第一步\n2. 第二步')}</Box>
    );
    expect(text).toContain('1. 第一步');
    expect(text).toContain('2. 第二步');
  });

  it('有序列表标题中的粗体中文冒号不会拆坏 Markdown 配对', () => {
    const raw = renderToRaw(
      <MessageItem role="assistant" content={'1. **1910—1949：俄商公寓**\n   巴公房子是出租公寓。\n2. **20 世纪中后期：居民住宅**\n   后来成为居民住宅。'} />,
    );
    expect(raw).toContain('1910—1949：俄商公寓');
    expect(raw).toContain('20 世纪中后期：居民住宅');
    expect(raw).not.toContain('**');
    expect(raw).toContain('\x1b[36m'); // Cyan list number.
    expect(raw).toContain('\x1b[33m'); // Yellow section title.
  });

  it('uses only the paragraph breaks supplied before headings', () => {
    expect(renderMarkdown('正文\n# 标题').length).toBe(2);
    expect(renderMarkdown('正文\n\n# 标题').length).toBe(3);
    expect(renderMarkdown('# 标题').length).toBe(1);
  });

  it('uses only the paragraph breaks supplied before tables', () => {
    const md = '正文\n| a | b |\n|---|---|\n| 1 | 2 |';
    expect(renderMarkdown(md).length).toBe(2);
    const mdWithBlank = '正文\n\n| a | b |\n|---|---|\n| 1 | 2 |';
    expect(renderMarkdown(mdWithBlank).length).toBe(3);
  });

  it('collapses repeated paragraph gaps and preserves empty source lines inside code', () => {
    const text = renderToText(<MessageItem role="assistant" content={'\nFirst\n\n\nSecond\n```js\nalpha\n\nbeta\n```\nEnd\n\n'} />);
    expect(text.replace(/^ +/gm, '').trim()).toBe('First\n\nSecond\njs\nalpha\n\nbeta\nEnd');
  });
});

describe('formatUserBlock（用户消息青蓝圆点 + 加粗正文）', () => {
  it('时间分隔线保留一列，消息行不超过安全宽度', () => {
    // 满宽行会让终端自动换行、多出幻影行 → Ink 行计数错位（Windows/Wave 左移）
    expect(displayWidth(formatDivider(0, 100))).toBe(99);
    expect(displayWidth(formatUserBlock('问题', 100)[0]!)).toBeLessThanOrEqual(99);
  });

  it('按 termWidth 显示宽度安全切分 CJK', () => {
    const lines = formatUserBlock(`第一行\n${'中'.repeat(10)}`, 12);

    expect(lines.every(line => displayWidth(line) <= 11)).toBe(true);
    expect(lines.every(line => !line.includes('\u2800'))).toBe(true);
    expect(lines[0]?.startsWith('● 第一行')).toBe(true);
    expect(lines.slice(1).every(line => line.startsWith('  '))).toBe(true);
    const content = lines.map(line => line.trim()).join('');
    expect(content).toContain('第一行');
    expect(content).toContain('中'.repeat(10));
  });

  it('每个逻辑行最多保留 120 个 Unicode 字符', () => {
    const lines = formatUserBlock('😀'.repeat(121), 400);
    const body = lines.join('').replace(/^●\s*/, '').trim();
    expect(Array.from(body)).toHaveLength(120);
  });

  it('仅首行显示 cyan 圆点，正文加粗且不输出背景色或行尾填充', () => {
    const raw = renderToRaw(<MessageItem role="user" content="问题" termWidth={100} />);
    expect(raw).toContain('\x1b[36m●\x1b[39m');
    expect(raw).toContain('\x1b[1m 问题\x1b[22m');
    expect(raw).not.toContain('\x1b[100m');
    expect(raw).not.toContain('\u2800');
  });

  it('多行与自动折行只显示一个圆点，续行保持两个空格缩进', () => {
    const lines = formatUserBlock(`第一行\n${'中'.repeat(10)}`, 12);

    expect(lines.filter(line => line.startsWith('● '))).toHaveLength(1);
    expect(lines.slice(1).every(line => line.startsWith('  '))).toBe(true);
  });
});

describe('助手消息安全折行', () => {
  it('完成态 CJK 折行保持统一缩进，且保留终端最后一列', () => {
    const text = renderToText(
      <MessageItem role="assistant" content={'中文'.repeat(12)} termWidth={20} />,
    );
    const lines = text.split('\n').filter(line => line.includes('中') || line.includes('文'));

    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every(line => line.startsWith('    '))).toBe(true);
    expect(lines.every(line => displayWidth(line) <= 19)).toBe(true);
  });

  it('流式冻结行折行后保持统一缩进，不从窗口左侧或末列继续', () => {
    const text = renderToText(
      <StreamingLine text={`prefix-${'中'.repeat(12)}-suffix`} termWidth={20} />,
    );
    const lines = text.split('\n').filter(line => line.trim() !== '');

    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every(line => line.startsWith('    '))).toBe(true);
    expect(lines.every(line => displayWidth(line) <= 19)).toBe(true);
  });
});
