import { describe, expect, it } from 'vitest';
import React from 'react';
import { render } from 'ink';
import { SkillsPanelView } from '../components/SkillsPanel.js';
import { AppContext } from '../context.js';
import type { AppContextType } from '../context.js';
import { makeTtyStream } from './scrollback-harness.js';

/** 窄终端渲染 /skills 面板，返回原始输出（含 ANSI 与布局） */
function renderPanel(termWidth: number, language: string): string {
  const stdout = makeTtyStream('stdout');
  (stdout as unknown as { columns: number }).columns = termWidth;
  const stdin = makeTtyStream('stdin');
  const chunks: Buffer[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
  const ctx = {
    config: { language },
    termWidth,
    termHeight: 12,
  } as unknown as AppContextType;
  const skill = {
    name: 'create-skill',
    description: '创建新的 SKILL.md 技能（skill）。当用户要求创建新 skill 时触发。',
    path: 'D:/WORK/shenlan/packages/cli/builtin-skills/create-skill/SKILL.md',
    dir: 'D:/WORK/shenlan/packages/cli/builtin-skills/create-skill',
    source: 'builtin' as const,
  };
  const { unmount } = render(
    <AppContext.Provider value={ctx}>
      <SkillsPanelView panel={{ skills: [skill], selected: 0 }} />
    </AppContext.Provider>,
    { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
  );
  unmount();
  return Buffer.concat(chunks).toString('utf8');
}

describe('SkillsPanelView 行宽（回归：标签曾折到下一行）', () => {
  it('窄终端下整行截断，来源标签保持在同一行', () => {
    const raw = renderPanel(60, 'en');
    expect(raw).toContain('[Built-in 🔒]');
    expect(raw).not.toMatch(/Built-in\n/);
    expect(raw).not.toMatch(/\[Built-in\n/);
  });

  it('中文语言标签同样不折行', () => {
    const raw = renderPanel(60, 'zh-CN');
    expect(raw).toContain('[内置 🔒]');
    expect(raw).not.toMatch(/内置\n/);
  });
});
