/**
 * Agent 工具配置注入与子任务 usage 记账测试
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

// mock provider：一次成功往返（onComplete 带 usage），不发起真实网络请求
vi.mock('../provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider.js')>();
  return {
    ...actual,
    chatStream: vi.fn(async (...args: unknown[]) => {
      const cb = args[3] as {
        onComplete: (m: unknown, u?: { promptTokens: number; completionTokens: number }) => void;
      };
      cb.onComplete(
        { role: 'assistant', content: 'done' },
        { promptTokens: 100, completionTokens: 50 },
      );
    }),
  };
});

import { runSubTask, setAgentConfig, getAgentConfig } from '../tools/agent.js';
import { chatStream } from '../provider.js';
import {
  DEFAULT_CONFIG,
  resetSessionCost,
  getSessionCost,
  registerTool,
  unregisterTool,
  getTool,
  clearBackgroundTasks,
  listAgentTasks,
  cancelAgentTask,
} from '../index.js';

describe('agent 工具配置注入', () => {
  it('getAgentConfig 返回 setAgentConfig 注入的配置与模型', () => {
    const config = { ...DEFAULT_CONFIG };
    setAgentConfig(config, 'deepseek-v4-flash');
    expect(getAgentConfig()).toEqual({ config, model: 'deepseek-v4-flash' });
  });
});

describe('runSubTask usage tracking', () => {
  beforeEach(() => {
    vi.mocked(chatStream).mockClear();
    resetSessionCost();
    setAgentConfig({ ...DEFAULT_CONFIG }, 'deepseek-v4-flash');
  });

  it('records API-reported usage while running a subtask', async () => {
    const result = await runSubTask('look it up', 'usage tracking', { ...DEFAULT_CONFIG }, 'deepseek-v4-flash', 3);
    expect(result.status).toBe('completed');
    expect(getSessionCost()).toMatchObject({ calls: 1, promptTokens: 100, completionTokens: 50 });
  });

  it('blocks a delegated write when the session enters Plan before execution', async () => {
    const execute = vi.fn(async () => ({ content: 'unexpected write' }));
    registerTool({ name: 'write', description: 'Inert write fixture', inputSchema: { type: 'object' }, execute });
    let plan = false;
    vi.mocked(chatStream).mockImplementationOnce(async (_model, _messages, _tools, callbacks) => {
      plan = true;
      callbacks.onComplete({
        role: 'assistant', content: null,
        tool_calls: [{ id: 'write-plan', type: 'function', function: { name: 'write', arguments: '{}' } }],
      });
    }).mockImplementationOnce(async (_model, messages, _tools, callbacks) => {
      expect(messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('Plan mode') });
      callbacks.onComplete({ role: 'assistant', content: 'done' });
    });
    try {
      const config = {
        ...DEFAULT_CONFIG,
        permissions: { mode: 'bypassPermissions' as const, allow: ['write'], deny: [] },
        actionSafety: { ...DEFAULT_CONFIG.actionSafety!, auditEnabled: false },
      };
      const result = await runSubTask('Inspect fixture', 'Plan transition', config, config.model.model, 3,
        undefined, undefined, undefined, () => plan ? {} : undefined);
      expect(result.status).toBe('completed');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      unregisterTool('write');
    }
  });

  it('tracks live token usage and supports cancelling a running agent tool call', async () => {
    clearBackgroundTasks();
    let secondRequestStarted = false;
    vi.mocked(chatStream)
      .mockImplementationOnce(async (_model, _messages, _tools, callbacks) => {
        callbacks.onComplete(
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'missing_noop', arguments: '{}' } }],
          },
          { promptTokens: 400, completionTokens: 100 },
        );
      })
      .mockImplementationOnce(async (_model, _messages, _tools, callbacks, signal) => {
        secondRequestStarted = true;
        signal?.addEventListener('abort', () => callbacks.onError(new Error('Aborted')));
      });

    const agentTool = getTool('agent')!;
    const running = agentTool.execute({ goal: 'Inspect module', task: 'Read module files' });

    await vi.waitFor(() => {
      const [snap] = listAgentTasks();
      expect(snap?.tokens).toBe(500);
      expect(snap?.status).toBe('running');
      expect(secondRequestStarted).toBe(true);
    });

    const [snap] = listAgentTasks();
    expect(cancelAgentTask(snap!.taskId)).toBe(true);
    const res = await running;
    expect(res.isError).toBe(true);
    expect(res.content).toContain('Aborted');
  });
});
