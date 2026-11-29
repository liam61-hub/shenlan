import { describe, expect, it } from 'vitest';
import { confirmationDetails, shellScopeRows } from '../components/ConfirmPrompt.js';
import {
  buildConfirmTitle,
  buildConfirmDetail,
  buildConfirmOptions,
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

  it('未知类型返回空数组', () => {
    expect(buildConfirmDetail('plan', {})).toEqual([]);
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

  it('plan：可选择实施权限模式、清空上下文或留在计划模式', () => {
    const opts = buildConfirmOptions('plan');
    expect(opts.map(o => o.value)).toEqual(['allow', 'allow_edit', 'allow_bypass', 'allow_clear', 'deny']);
    expect(opts[0].label).toBe('Switch to Normal and implement');
    expect(opts[1].label).toContain('Accept Edits');
    expect(opts[2].label).toContain('Bypass');
    expect(opts[4].label).toBe('Stay in Plan mode');
  });

  it('中文动作类型对应不同选项，破坏性工具无会话授权', () => {
    expect(buildConfirmTitle('create', 'zh-CN')).toContain('创建');
    expect(buildConfirmTitle('edit', 'zh-CN')).toContain('修改');
    expect(buildConfirmOptions('external', {}, 'zh-CN').map(o => o.value)).toEqual(['allow', 'allow_session', 'feedback']);
    expect(buildConfirmOptions('destructive', {}, 'zh-CN').map(o => o.value)).toEqual(['allow', 'feedback']);
    expect(buildConfirmOptions('plan', {}, 'zh-CN')[0].label).toBe('切换到 Normal 并实施');
  });
});
