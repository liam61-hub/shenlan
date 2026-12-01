import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink';
import { DEFAULT_CONFIG } from '@shenlan/core';
import { AppContext, type AppContextType } from '../context.js';
import { StatusBar } from '../components/StatusBar.js';
import { displayWidth } from '../markdown-utils.js';
import { baseState, makeTtyStream } from './scrollback-harness.js';

vi.mock('node:child_process', () => ({ execSync: () => 'feature/' + '长分支'.repeat(40) }));
afterEach(() => vi.restoreAllMocks());

function headerLines(columns: number, long: boolean): string[] {
  vi.spyOn(process, 'cwd').mockReturnValue(long ? '/tmp/' + '项目目录'.repeat(50) : '/tmp/work');
  const stdout = makeTtyStream('stdout');
  const stdin = makeTtyStream('stdin');
  Object.assign(stdout, { columns });
  const chunks: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  const context: AppContextType = {
    config: DEFAULT_CONFIG, mode: 'bypassPermissions',
    model: long ? '模型'.repeat(60) : 'test-model', termWidth: columns, termHeight: 40,
    state: baseState(), dispatch: () => {},
  };
  const app = render(
    <AppContext.Provider value={context}><StatusBar version="0.4.90" /></AppContext.Provider>,
    { stdout, stdin, patchConsole: false, exitOnCtrlC: false, interactive: true },
  );
  app.unmount();
  return Buffer.concat(chunks).toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').filter(line => line.trim());
}

describe('StatusBar terminal width budget', () => {
  it.each([8, 16, 24, 60, 193])('keeps every header row below %i columns for long CJK content', columns => {
    const lines = headerLines(columns, true);
    expect(lines.length).toBeLessThanOrEqual(4);
    for (const line of lines) expect(displayWidth(line)).toBeLessThan(columns);
    expect(lines.join('\n')).not.toContain('�');
  });

  it('preserves readable brand, model, mode and cwd when they fit', () => {
    const text = headerLines(193, false).join('\n');
    expect(text).toContain('SHENLAN v0.4.90');
    expect(text).toContain('test-model · BYPASS');
    expect(text).toContain('/tmp/work');
  });

  it('uses a one-column gutter after the eight-column logo', () => {
    const lines = headerLines(80, false);
    expect(lines[0]).toMatch(/^ ╷{6} {2}SHENLAN/);
    expect(lines[1]?.indexOf('test-model')).toBe(9);
    expect(lines[2]?.indexOf('/tmp/work')).toBe(9);
  });
});
