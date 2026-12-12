import { describe, expect, it } from 'vitest';
import React from 'react';
import { render as render_ } from 'ink';
import { planDetails } from '../mode.js';
import { makeTtyStream } from './scrollback-harness.js';
import { confirmationDetails, shellScopeRows, ConfirmPromptView, splitRecommendedBadge } from '../components/ConfirmPrompt.js';
import { createQuestionPromptState } from '../question-prompt.js';
import {
  buildConfirmTitle,
  buildConfirmDetail,
  buildConfirmOptions,
  initialConfirmSelection,
} from '../confirm-options.js';

describe('buildConfirmTitle（Codex CLI 样式标题）', () => {
  it('按类型返回对应标题', () => {
    expect(buildConfirmTitle('edit')).toBe('Would you like to make the following edits?');
    expect(buildConfirmTitle('command')).toBe('Would you like to run the following command?');
    expect(buildConfirmTitle('plan')).toBe('Implement this plan?');
  });
});

describe('buildConfirmDetail', () => {
  it('edit 列出文件路径', () => {
    const detail = buildConfirmDetail('edit', { paths: ['/tmp/a.txt', '/tmp/b.txt'] });
    expect(detail).toEqual(['/tmp/a.txt', '/tmp/b.txt']);
  });

  it('preserves the original command for the terminal to wrap', () => {
    const detail = buildConfirmDetail('command', { command: 'ls -la' });
    expect(detail).toEqual(['ls -la']);

    const long = buildConfirmDetail('command', {
      command: 'rm -f /tmp/x && npm run build 2>&1 | tail -8 && npm test 2>&1 | tail -8',
    });
    expect(long).toEqual(['rm -f /tmp/x && npm run build 2>&1 | tail -8 && npm test 2>&1 | tail -8']);
  });

  it('shows the exact download progress path on its own first confirmation row', () => {
    expect(buildConfirmDetail('command', {
      command: 'npm install example-tool',
      downloadProgressPath: '/tmp/example-tool.part',
    })).toEqual([
      'Download progress file (read-only size metadata): /tmp/example-tool.part',
      'npm install example-tool',
    ]);
    expect(buildConfirmDetail('command', {
      command: 'npm install example-tool',
      downloadProgressPath: 'C:\\Users\\me\\example-tool.part',
    }, 'zh-CN')[0]).toContain('C:\\Users\\me\\example-tool.part');
  });

  it('未知类型返回空数组', () => {
    expect(buildConfirmDetail('plan', {})).toEqual([]);
  });

  it('renders a blank line above the plan confirmation title', () => {
    const stdout = makeTtyStream('stdout');
    const stdin = makeTtyStream('stdin');
    const chunks: Buffer[] = [];
    stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    const app = render_(
      React.createElement(ConfirmPromptView, {
        prompt: {
          kind: 'plan',
          title: 'Implement this plan?',
          detail: [],
          toolName: 'exit_plan_mode',
          description: '',
          options: buildConfirmOptions('plan'),
          selected: 0,
          feedbackMode: false,
          feedbackText: '',
        },
        width: 80,
        rows: 10,
      }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    app.unmount();
    const out = Buffer.concat(chunks).toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');
    const lines = out.split(/\r?\n/u);
    const titleIdx = lines.findIndex(line => line.includes('Implement this plan?'));
    expect(titleIdx).toBeGreaterThan(1);
    expect(lines[titleIdx - 1]).toContain('╌╌ Plan ╌');
    expect(lines[titleIdx - 2]?.trim()).toBe('');
  });

  it('frames the plan with dashed rules, section headers and a scroll hint', () => {
    const detail = planDetails({
      prose: '',
      steps: [{ step: 'Add parser', group: 'Core' }, { step: 'Add tests', group: 'Core' }, { step: 'Update docs' }],
      files: ['/repo/src/a.ts', '/repo/src/b.ts'],
      actions: [],
    });
    const prompt = {
      kind: 'plan' as const, title: 'Implement this plan?', detail, toolName: 'exit_plan_mode', description: '',
      options: buildConfirmOptions('plan'), selected: 3, feedbackMode: false, feedbackText: '',
    };
    const render = (rows: number) => {
      const stdout = makeTtyStream('stdout');
      const stdin = makeTtyStream('stdin');
      const chunks: Buffer[] = [];
      stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
      const app = render_(React.createElement(ConfirmPromptView, { prompt, width: 80, rows }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
      app.unmount();
      return Buffer.concat(chunks).toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');
    };
    const tall = render(20);
    expect(tall).toContain('╌╌ Plan ╌');
    expect(tall).toContain('▸ Steps (3)');
    expect(tall).toContain('1. Add parser');
    expect(tall).toContain('3. Update docs');
    expect(tall).not.toContain('▸ Files to change');
    expect(tall).not.toContain('✎ /repo/src/b.ts');
    expect(tall).toContain('4. Stay in Plan mode');
    expect(tall).not.toContain('more lines');
    const short = render(11);
    expect(short).toMatch(/←\/→ details \(\d+ more lines\)/u);
    // 11 行总高：1 空行 + 上下虚线 + 标题 + 4 选项 + 页脚 = 9，仅余 2 行明细
    const visible = confirmationDetails(prompt, 80, 10);
    expect(visible.lines).toHaveLength(2);
    expect(visible.remaining).toBeGreaterThan(0);
  });

  it('highlights recommended option badges in QuestionPromptView', () => {
    const stdout = makeTtyStream('stdout');
    const stdin = makeTtyStream('stdin');
    const chunks: Buffer[] = [];
    stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    const app = render_(
      React.createElement(ConfirmPromptView, {
        prompt: {
          kind: 'question',
          title: 'Please confirm:',
          detail: [],
          toolName: 'ask_user_question',
          description: '',
          options: [],
          selected: 0,
          feedbackMode: false,
          feedbackText: '',
          questionState: createQuestionPromptState([{
            header: 'DB',
            question: 'Which database?',
            options: [
              { label: 'PostgreSQL (Recommended)' },
              { label: 'SQLite' },
            ],
          }]),
        },
        width: 80,
        rows: 12,
      }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    app.unmount();
    const raw = Buffer.concat(chunks).toString('utf8');
    expect(raw).toContain('PostgreSQL (Recommended)');
    expect(raw).toContain('Other (type your own)');
    expect(splitRecommendedBadge('PostgreSQL (Recommended)')).toEqual({
      label: 'PostgreSQL',
      badge: ' (Recommended)',
    });
    expect(splitRecommendedBadge('使用方案 A（推荐）')).toEqual({
      label: '使用方案 A',
      badge: '（推荐）',
    });
  });
});

it('keeps complete command text inspectable in a narrow confirmation', () => {
  const command = 'node "two   spaces" ' + 'long'.repeat(24) + ' --last';
  const prompt = {
    kind: 'command' as const, title: 'Confirm', detail: [command], toolName: 'shell', description: '',
    options: buildConfirmOptions('command'), selected: 0, feedbackMode: false, feedbackText: '',
  };
  const first = confirmationDetails(prompt, 60, 6);
  expect(first).toMatchObject({ offset: 0, maxOffset: 1 });
  const last = confirmationDetails({ ...prompt, detailOffset: 1 }, 60, 6);
  expect(first.lines.concat(last.lines.at(-1)!).map(line => line.slice(4)).join('')).toBe(command);
  expect(shellScopeRows({ cwd: '/project', file: '/usr/bin/npm', argv: ['test', '--last'] },
    { kind: 'prefix', argumentCount: 1, offset: 0 }, 60, false).join('\n'))
    .toContain('Arguments for this run  "test" "--last"');
});

describe('buildConfirmOptions', () => {
  it('edit：Yes / 这些文件不再询问 / 说明原因', () => {
    const opts = buildConfirmOptions('edit', { paths: ['/tmp/a.txt'] });
    expect(opts.map(o => o.value)).toEqual(['allow', 'allow_paths', 'feedback']);
    expect(opts[0].key).toBe('y');
    expect(opts[1].key).toBe('a');
    expect(opts[2].key).toBe('esc');
    expect(opts[1].label).toContain('Allow this path');
  });

  it('command：Yes / 同类命令不再询问（含前缀）/ 说明原因', () => {
    const opts = buildConfirmOptions('command', { prefix: 'npm run build' });
    expect(opts.map(o => o.value)).toEqual(['allow', 'allow_prefix', 'feedback']);
    expect(opts[1].key).toBe('p');
    expect(opts[1].label).toContain('npm run build');
  });

  it('offers project grants only for commands with a verified argv scope', () => {
    expect(buildConfirmOptions('command', {}, 'zh-CN').map(option => option.value)).toEqual(['allow', 'feedback']);
    const options = buildConfirmOptions('command', { prefix: 'git pull', canRemember: true, argumentCount: 2 }, 'zh-CN');
    expect(options.map(option => option.value)).toEqual(['allow', 'allow_prefix', 'choose_exact', 'choose_prefix', 'feedback']);
    expect(options[2]?.label).toBe('当前项目记住此命令');
    expect(buildConfirmOptions('command', { canRemember: true }).map(option => option.value)).not.toContain('choose_prefix');
  });

  it('offers Auto, Bypass, plan feedback and staying in Plan', () => {
    const opts = buildConfirmOptions('plan');
    expect(opts.map(o => o.value)).toEqual(['allow', 'allow_bypass', 'feedback', 'deny']);
    expect(opts[0].label).toBe('Implement with Auto');
    expect(opts[1].label).toBe('Implement with Bypass');
    expect(opts[2].label).toBe('Tell me what to change');
    expect(opts[3].label).toBe('Stay in Plan mode');
    expect(initialConfirmSelection('plan', opts)).toBe(3);
  });

  it('中文动作类型对应不同选项，破坏性工具无会话授权', () => {
    expect(buildConfirmTitle('create', 'zh-CN')).toContain('创建');
    expect(buildConfirmTitle('edit', 'zh-CN')).toContain('修改');
    expect(buildConfirmOptions('external', {}, 'zh-CN').map(o => o.value)).toEqual(['allow', 'allow_session', 'feedback']);
    expect(buildConfirmOptions('destructive', {}, 'zh-CN').map(o => o.value)).toEqual(['allow', 'feedback']);
    expect(buildConfirmOptions('plan', {}, 'zh-CN')[0].label).toBe('使用 Auto 实施');
    expect(buildConfirmTitle('plan-mcp', 'zh-CN')).toContain('Plan 模式');
    expect(buildConfirmOptions('plan-mcp', {}, 'zh-CN').map(o => o.value)).toEqual(['allow', 'trust_plan_mcp', 'feedback']);
  });
});
