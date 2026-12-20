import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ShenlanConfig, SubTaskResult } from '@shenlan/core';

vi.mock('@shenlan/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shenlan/core')>();
  return {
    ...actual,
    runSubTask: vi.fn(),
  };
});

import { runSubTask } from '@shenlan/core';
import { mapWithConcurrency, runAgents } from '../agents.js';

const baseConfig: ShenlanConfig = {
  model: {
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    model: 'deepseek-v4-flash',
    maxTokens: 8192,
  },
  permissions: { mode: 'auto', allow: [], deny: [] },
  skills: [],
  mcpServers: [],
  agent: { maxSteps: 80, maxBackground: 3, maxConcurrency: 2 },
  context: {
    autoCompactTokenLimit: 200_000,
    keepRecentTurns: 20,
    toolOutputLimitChars: 8000,
    compactModel: '',
  },
};

describe('mapWithConcurrency & runAgents 并发上限', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('mapWithConcurrency 限制同时在途任务数并保留输入顺序', async () => {
    let active = 0;
    let peak = 0;
    const results = await mapWithConcurrency([10, 20, 30, 40, 50], 2, async (item, idx) => {
      active++;
      peak = Math.max(peak, active);
      // 故意让前面的任务更慢，检验返回顺序仍严格对齐输入顺序
      await new Promise(resolve => setTimeout(resolve, (5 - idx) * 10));
      active--;
      return item * 2;
    });
    expect(peak).toBe(2);
    expect(results).toEqual([20, 40, 60, 80, 100]);
  });

  it('mapWithConcurrency 对非法上限兜底为串行 1', async () => {
    let active = 0;
    let peak = 0;
    const results = await mapWithConcurrency(['a', 'b', 'c'], 0, async (item) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return item.toUpperCase();
    });
    expect(peak).toBe(1);
    expect(results).toEqual(['A', 'B', 'C']);
  });

  it('runAgents 遵守 config.agent.maxConcurrency 限制子任务峰值并发', async () => {
    let active = 0;
    let peak = 0;
    vi.mocked(runSubTask).mockImplementation(async (_task, goal): Promise<SubTaskResult> => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      return {
        goal,
        status: 'completed',
        success: true,
        summary: `done: ${goal}`,
      };
    });

    const output = await runAgents(
      '1. Task one\n2. Task two\n3. Task three\n4. Task four',
      { ...baseConfig, agent: { maxSteps: 80, maxBackground: 3, maxConcurrency: 2 } },
    );

    expect(peak).toBe(2);
    expect(vi.mocked(runSubTask)).toHaveBeenCalledTimes(4);
    expect(output).toContain('4/4 sub-tasks completed');
    expect(output).toContain('Task four');
  });
});
