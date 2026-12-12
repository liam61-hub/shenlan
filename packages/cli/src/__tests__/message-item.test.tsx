import { describe, expect, it } from 'vitest';
import React from 'react';
import { render } from 'ink';
import chalk from 'chalk';
import { MessageItem, formatDivider, formatUserBlock } from '../components/MessageItem.js';
import { setLightBackground } from '../terminal-background.js';
import { makeTtyStream } from './scrollback-harness.js';
import { displayWidth } from '../markdown-utils.js';
import { layoutTranscript } from '../transcript-layout.js';

chalk.level = 1;

it('renders a table without outer pipes and retains escaped pipes and nested backticks', () => {
  const output = renderToText(<MessageItem role="assistant" content={'Name | Result\n:--- | ---:\npipe\\|label | ``a`b``'} />);
  expect(output).toContain('━');
  expect(output).toContain('pipe|label');
  expect(output).toContain('a`b');
  expect(output).not.toContain('``');
});

it('highlights a long tilde code block while keeping all rows inside the terminal width', () => {
  const raw = renderToRaw(<MessageItem role="assistant" termWidth={24}
    content={'~~~ts\nconst ' + 'component'.repeat(8) + ' = "中文👩🏽‍💻";\n~~~'} />);
  expect(raw).not.toContain('~~~');
  expect(raw).toMatch(/\x1b\[\d+mconst\x1b\[/u);
  const lines = raw.replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '').split('\n').filter(line => line.trim());
  expect(lines.every(line => displayWidth(line) <= 23)).toBe(true);
  expect(lines.map(line => line.trim()).join('')).toContain('component'.repeat(8));
});

it('retains every value when a wide table falls back to labeled rows', () => {
  const rows = layoutTranscript('Project | Feature | Status | Notes\n---|---|---|---\nCLI | Markdown | Ready | 中文👩🏽‍💻', 16, false)
    .map(line => line.replace(/\x1b\[[0-9;]*m/gu, ''));
  expect(rows).toEqual(['Project: CLI', 'Feature:', 'Markdown', 'Status: Ready', 'Notes: 中文👩🏽‍💻']);
});

it('fits tabs in table cells without clipping the neighboring long value', () => {
  const rows = layoutTranscript('| A | B |\n| --- | --- |\n| a\t\tb | ' + 'x'.repeat(160) + ' |', 45, false);
  expect(rows.every(line => displayWidth(line) <= 45)).toBe(true);
  expect(rows.join('').match(/x/gu)).toHaveLength(160);
});

it('does not mask a table delimiter between mismatched backtick runs', () => {
  const rows = layoutTranscript('| ````left | right``` |\n|---|---|\n| A | B |', 45, false);
  expect(rows.some(line => line.includes('━'))).toBe(true);
  expect(rows.at(-1)).toMatch(/A +B/u);
});

it('strips terminal commands from both literal and decoded assistant text', () => {
  const output = renderToRaw(<MessageItem role="assistant" content={'before \x1b[2Jafter\n\n&#27;[3J'} />);
  expect(output).toContain('before after');
  expect(output).not.toMatch(/\x1b\[[23]J/u);
});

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

  it.each([[false, 36], [true, 34]] as const)('uses the theme accent on headings with no generated markers (light=%s)', (light, color) => {
    const rows = layoutTranscript('## Heading\nBody with success and warning.\n\n## Second\n\n## Third', 75, light);
    expect(rows[0]).toContain(`[${color}m`);
    expect(rows[0]).not.toContain('◆');
    expect(rows[0]).not.toContain('1.');
    expect(rows[1]).toBe('Body with success and warning.');
  });

  it('原始状态清单行按整行区分进行中、待办和已完成', () => {
    const content = '[→] 进行中任务\n[ ] 待处理任务\n[✓] 已完成任务';
    for (const render of [
      () => renderToRaw(<MessageItem role="assistant" content={content} />),
      () => renderToRaw(<MessageItem role="assistant" content="[→] 进行中任务" />),
      () => renderToRaw(<MessageItem role="assistant" content="[ ] 待处理任务" />),
      () => renderToRaw(<MessageItem role="assistant" content="[✓] 已完成任务" />),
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
    const nodes = layoutTranscript('$$X = \\int_{-\\infty}^{\\infty} x(t) dt$$', 75, false);
    expect(nodes.length).toBe(1);
  });

  it('多行 $$ 公式块正常渲染', () => {
    const nodes = layoutTranscript('$$\nx = 1\n$$', 75, false);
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
    const rows = layoutTranscript(md, 75, false);
    expect(rows).toHaveLength(7);
  });

  it('长公式单元格折行成多行且行结构完整', () => {
    const md = [
      '| 定理 | 公式 | 意义 |',
      '|------|------|------|',
      '| 帕塞瓦尔定理 | $\\int_{-\\infty}^{\\infty} |f(t)|^2 dt = \\frac{1}{2\\pi}\\int_{-\\infty}^{\\infty} |F(\\omega)|^2 d\\omega$ | 时域能量 = 频域能量 |',
    ].join('\n');
    const rows = layoutTranscript(md, 45, false).map(line => line.replace(/\x1b\[[0-9;]*m/gu, ''));
    expect(rows.join(' ')).toContain('∫');
    expect(rows.join(' ')).toContain('|F(ω)|');
    expect(rows.join(' ')).toContain('域能量');
  });

  it('跨行行内代码 span 解析为代码而非原样反引号', () => {
    const md = [
      '`core/config/mod.r  ServerConfig.http2 字段 + 校验「启用 http2 须配置 tls」',
      '    s`',
    ].join('\n');
    const text = renderToText(<MessageItem role="assistant" content={md} />);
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
    const text = renderToText(<MessageItem role="assistant" content={md} />);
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
      <MessageItem role="assistant" content={'1. 第一步\n2. 第二步'} />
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
    expect(raw).toContain('\x1b[1m');
  });

  it('uses only the paragraph breaks supplied before headings', () => {
    expect(layoutTranscript('正文\n# 标题', 75, false).length).toBe(2);
    expect(layoutTranscript('正文\n\n# 标题', 75, false).length).toBe(3);
    expect(layoutTranscript('# 标题', 75, false).length).toBe(1);
  });

  it('uses only the paragraph breaks supplied before tables', () => {
    const md = '正文\n| a | b |\n|---|---|\n| 1 | 2 |';
    expect(layoutTranscript(md, 75, false).length).toBe(4);
    const mdWithBlank = '正文\n\n| a | b |\n|---|---|\n| 1 | 2 |';
    expect(layoutTranscript(mdWithBlank, 75, false).length).toBe(5);
  });

  it('collapses repeated paragraph gaps and preserves empty source lines inside code', () => {
    const text = renderToText(<MessageItem role="assistant" content={'\nFirst\n\n\nSecond\n```js\nalpha\n\nbeta\n```\nEnd\n\n'} />);
    expect(text.replace(/^ +/gm, '').trim()).toBe('✦ First\n\nSecond\njs\nalpha\n\nbeta\nEnd');
  });

  it('renders Markdown hr as a short dashed rule distinct from the turn divider', () => {
    const rows = layoutTranscript('上段\n\n---\n\n下段', 75, false).map(line => line.replace(/\x1b\[[0-9;]*m/gu, ''));
    const hrLine = rows.find(line => line.includes('┄'));
    expect(hrLine).toBe('┄'.repeat(24));
    expect(rows.some(line => line.includes('━') || line.includes('─'))).toBe(false);

    const narrow = layoutTranscript('---', 12, false).map(line => line.replace(/\x1b\[[0-9;]*m/gu, ''));
    expect(narrow).toEqual(['┄'.repeat(12)]);
  });
});

describe('formatUserBlock（用户消息青蓝提示符 + 加粗正文）', () => {
  it('轮次分隔线左对齐粗线且保留一列，支持轮次编号，消息行不超过安全宽度', () => {
    // 满宽行会让终端自动换行、多出幻影行 → Ink 行计数错位（Windows/Wave 左移）
    const plain = formatDivider(0, 100);
    expect(displayWidth(plain)).toBe(99);
    expect(plain.startsWith('━━ ')).toBe(true);
    expect(plain).not.toContain('─');

    const numbered = formatDivider(0, 100, 3);
    expect(displayWidth(numbered)).toBe(99);
    expect(numbered).toMatch(/^━━ #3 · \d{2}-\d{2} \d{2}:\d{2} ━+$/u);

    expect(displayWidth(formatDivider(0, 10, 3))).toBeLessThanOrEqual(9);
    expect(displayWidth(formatUserBlock('问题', 100)[0]!)).toBeLessThanOrEqual(99);
  });

  it('按 termWidth 显示宽度安全切分 CJK', () => {
    const lines = formatUserBlock(`第一行\n${'中'.repeat(10)}`, 12);

    expect(lines.every(line => displayWidth(line) <= 11)).toBe(true);
    expect(lines.every(line => !line.includes('\u2800'))).toBe(true);
    expect(lines[0]?.startsWith('❯ 第一行')).toBe(true);
    expect(lines.slice(1).every(line => line.startsWith('  '))).toBe(true);
    const content = lines.map(line => line.trim()).join('');
    expect(content).toContain('第一行');
    expect(content).toContain('中'.repeat(10));
  });

  it('keeps user content beyond the old 120-character limit', () => {
    const lines = formatUserBlock('😀'.repeat(121), 400);
    const body = lines.join('').replace(/^❯\s*/, '').trim();
    expect(Array.from(body)).toHaveLength(121);
  });

  it('仅首行显示 cyan 提示符与轮次编号线，正文加粗且不输出背景色或行尾填充', () => {
    const raw = renderToRaw(<MessageItem role="user" content="问题" ts={0} turnNumber={2} termWidth={100} />);
    expect(raw).toContain('\x1b[36m');
    expect(raw).toContain('#2 ·');
    expect(raw).toContain('━');
    expect(raw).toContain('\x1b[1m\x1b[36m❯\x1b[39m 问题\x1b[22m');
    expect(raw).not.toContain('\x1b[100m');
    expect(raw).not.toContain('\u2800');
  });

  it('多行与自动折行只显示一个提示符，续行保持两个空格缩进', () => {
    const lines = formatUserBlock(`第一行\n${'中'.repeat(10)}`, 12);

    expect(lines.filter(line => line.startsWith('❯ '))).toHaveLength(1);
    expect(lines.slice(1).every(line => line.startsWith('  '))).toBe(true);
  });
});

describe('助手消息安全折行', () => {
  it('完成态 CJK 首行带绿色回答锚点、续行统一 2 空格缩进，且保留终端最后一列', () => {
    const raw = renderToRaw(
      <MessageItem role="assistant" content={'中文'.repeat(12)} termWidth={20} />,
    );
    expect(raw).toContain('\x1b[32m✦\x1b[39m');
    const text = raw.replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '');
    const lines = text.split('\n').filter(line => line.includes('中') || line.includes('文'));

    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]?.startsWith('✦ ')).toBe(true);
    expect(lines.slice(1).every(line => line.startsWith('  '))).toBe(true);
    expect(lines.every(line => displayWidth(line) <= 19)).toBe(true);
  });

  it('流式冻结续块折行保持统一 2 空格缩进且不重复显示回答锚点', () => {
    const text = renderToText(
      <MessageItem role="assistant" content={`prefix-${'中'.repeat(12)}-suffix`} assistantStart={false} termWidth={20} />,
    );
    const lines = text.split('\n').filter(line => line.trim() !== '');

    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every(line => line.startsWith('  '))).toBe(true);
    expect(text).not.toContain('✦');
    expect(lines.every(line => displayWidth(line) <= 19)).toBe(true);
  });
});

describe('精简执行过程卡片（Milestone / BashCard / Exploration）', () => {
  it('renders milestone stage, completion, and failure markers', () => {
    const startText = renderToText(
      <MessageItem role="tool" content="" milestone={{ kind: 'stage', status: 'started', title: 'Implement auth' }} />,
    );
    const doneText = renderToText(
      <MessageItem role="tool" content="" milestone={{ kind: 'stage', status: 'completed', title: 'Implement auth', details: 'all green' }} />,
    );
    const failRaw = renderToRaw(
      <MessageItem role="tool" content="" milestone={{ kind: 'verification', status: 'failed', title: 'Unit tests', details: '2 failed' }} />,
    );
    expect(startText).toContain('◆ Implement auth');
    expect(doneText).toContain('✓ Implement auth (all green)');
    expect(failRaw).toContain('✗');
    expect(failRaw).toContain('\u001b[31m');
  });

  it('renders compact Bash(...) cards with decisive output and truncation notice', () => {
    const text = renderToText(
      <MessageItem
        role="tool"
        content=""
        language="en"
        bashCard={{
          command: 'npm test',
          label: 'npm test',
          outcome: 'done',
          durationMs: 3200,
          lines: ['Test Files  12 passed (12)'],
          extraLines: 4,
        }}
      />,
    );
    expect(text).toContain('⏺ Bash(npm test) · 3s');
    expect(text).toContain('⎿ Test Files  12 passed (12)');
    expect(text).toContain('… +4 lines');
  });

  it('renders exploration summary in English and Chinese', () => {
    const enText = renderToText(
      <MessageItem role="tool" content="" language="en" exploration={{ reads: 3, searches: 2, commands: 1, durationMs: 1200 }} />,
    );
    const zhText = renderToText(
      <MessageItem role="tool" content="" language="zh-CN" exploration={{ reads: 3, searches: 2, commands: 1, durationMs: 1200 }} />,
    );
    expect(enText).toContain('• Explored 3 files, 2 searches, 1 command (1s)');
    expect(zhText).toContain('• 探索：读取 3 个文件，搜索 2 次，只读命令 1 条 (1秒)');
  });
});
