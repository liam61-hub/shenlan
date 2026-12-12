import { describe, expect, it } from 'vitest';
import type { AgentTaskSnapshot } from '@shenlan/core';
import { agentPanelLines } from '../agents-panel.js';
import { displayWidth } from '../markdown-utils.js';

const tasks: AgentTaskSnapshot[] = [
  { taskId: 'auto', origin: 'auto', status: 'running', goal: 'Research', task: 'Research', startTime: 1 },
  { taskId: 'tool', origin: 'background_agent', status: 'done', goal: 'Read', task: 'Read',
    summary: 'Read result', startTime: 1, endTime: 2 },
  { taskId: 'slash', origin: 'agents', status: 'failed', goal: 'Analyze', task: 'Analyze',
    summary: 'Analysis error', startTime: 1, endTime: 2 },
];

describe('Agents panel', () => {
  it('shows each source, status and result in both languages', () => {
    const english = agentPanelLines(tasks, 'en', 80, 12, 0).join('\n');
    expect(english).toContain('Running · Auto · Research');
    expect(english).toContain('Completed · background_agent · Read');
    expect(english).toContain('Failed · /agents · Analyze');
    expect(english).toContain('Read result');
    expect(english).toContain('Analysis error');

    const chinese = agentPanelLines(tasks, 'zh-CN', 80, 12, 0).join('\n');
    expect(chinese).toContain('运行中 · 自动分派 · Research');
    expect(chinese).toContain('已完成 · background_agent · Read');
    expect(chinese).toContain('失败 · /agents · Analyze');
  });

  it('fits a narrow terminal and scrolls to older summaries without rendering controls', () => {
    const rows = agentPanelLines(tasks, 'zh-CN', 18, 4, 2);
    expect(rows).toHaveLength(4);
    expect(rows.join('\n')).toContain('Analysis error');
    expect(rows.some(line => line.includes('…'))).toBe(true);
    for (const line of rows) expect(displayWidth(line)).toBeLessThanOrEqual(18);

    const malformed = [{ ...tasks[0]!, goal: '\x1b[2Jline\n\x07break' }];
    const rendered = agentPanelLines(malformed, 'en', 80, 4, 0).join('\n');
    expect(rendered).toContain('line break');
    expect(rendered).not.toMatch(/[\x1b\x07]/);
  });

  it('localizes running and completed agent durations', () => {
    const now = 87_001;
    const timed = [tasks[0]!, { ...tasks[1]!, endTime: 3_661_001, tokens: 30 }];
    const english = agentPanelLines(timed, 'en', 100, 10, 0, now).join('\n');
    const chinese = agentPanelLines(timed, 'zh-CN', 100, 10, 0, now).join('\n');
    expect(english).toContain('Research (1m 27s)');
    expect(english).toContain('Read (61m 1s · ↓ 30 tokens)');
    expect(chinese).toContain('Research (1分27秒)');
    expect(chinese).toContain('Read (61分1秒 · ↓ 30 tokens)');
  });
});
