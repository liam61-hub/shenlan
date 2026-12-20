import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Message, ShenlanConfig, StreamCallbacks } from '@shenlan/core';

// run.ts 依赖的 core 模块：mock 掉网络与工具执行，其余保留真实实现
vi.mock('@shenlan/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shenlan/core')>();
  return {
    ...actual,
    chatStream: vi.fn(),
    executeToolWithTimeout: vi.fn(async () => ({
      content: 'ok',
      isError: false,
      timedOut: false,
    })),
    getAvailableTools: vi.fn(() => []),
    getTool: vi.fn(() => ({
      name: 'read',
      description: 'read a file',
      parameters: {},
      execute: async () => ({ content: '', isError: false }),
    })),
  };
});

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatStream, getSessionCost, resetSessionCost, registerTool, unregisterTool } from '@shenlan/core';
import { runTask, parseRunArgs, loadPlanTaskPrompt } from '../run.js';
import { resetSessionSticky } from '../router.js';

const baseConfig: ShenlanConfig = {
  model: {
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    model: 'deepseek-v4-flash',
    maxTokens: 8192,
  },
  permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
  skills: [],
  mcpServers: [],
  agent: { maxSteps: 80 },
  context: {
    autoCompactTokenLimit: 200_000,
    keepRecentTurns: 20,
    toolOutputLimitChars: 8000,
    compactModel: 'deepseek-v4-flash',
  },
};

const toolCallMsg = (args: string, name = 'read', id = 'c1'): Message => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
});

const textMsg = (content: string): Message => ({ role: 'assistant', content });

/** 安装 chatStream 脚本：按序返回 assistant 消息，超出后返回文本结束 */
function installChatScript(script: Array<() => Message>): void {
  let idx = 0;
  vi.mocked(chatStream).mockImplementation(
    (
      _cfg: unknown,
      _msgs: unknown,
      _tools: unknown,
      cb: StreamCallbacks,
    ): Promise<void> => {
      const msg = script[idx] ? script[idx]() : textMsg('(end)');
      idx++;
      setImmediate(() => {
        cb.onComplete(msg, { promptTokens: 10, completionTokens: 5 });
      });
      return Promise.resolve();
    },
  );
}

describe('runTask — 循环检测', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionSticky();
  });

  it('stops an image task before calling a text-only model', async () => {
    installChatScript([() => textMsg('A text-only response')]);
    const environment = ['SHENLAN_API_KEY', 'QWEN_API_KEY', 'BAILIAN_API_KEY', 'OPENAI_API_KEY', 'GPT_API_KEY'];
    for (const name of environment) vi.stubEnv(name, undefined);
    try {
      const result = await runTask('Describe @图像.png', {
        ...baseConfig,
        providerKeys: { deepseek: 'fixture-key' },
      });
      expect(result).toMatchObject({ status: 'failed', steps: 0, error: expect.stringContaining('vision model') });
      expect(chatStream).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('同一签名连续出现 5 次 → failed 且含 Tool loop', async () => {
    const same = () => toolCallMsg('{"file_path":"a.txt"}');
    installChatScript(Array.from({ length: 5 }, () => same));

    const result = await runTask('读文件', baseConfig);

    expect(result.status).toBe('failed');
    expect(result.error).toContain('Tool loop');
    expect(result.error).toContain('read');
    expect(result.steps).toBe(5);
  });

  it('同一签名被其他调用打断后重新计数，不误判为循环', async () => {
    const readA = () => toolCallMsg('{"file_path":"a.txt"}');
    const readB = () => toolCallMsg('{"file_path":"b.txt"}');
    installChatScript([
      readA, readA, readB, readA, readA, readA,
      () => textMsg('完成'),
    ]);

    const result = await runTask('读文件', baseConfig);

    expect(result.status).toBe('completed');
    expect(result.error).toBeUndefined();
  });

  it('同一文件不同区间分块读取不误判为循环', async () => {
    const reads = Array.from({ length: 10 }, (_, i) => () =>
      toolCallMsg(JSON.stringify({ file_path: 'a.txt', offset: i * 10 + 1, limit: 10 })),
    );
    installChatScript([...reads, () => textMsg('完成')]);

    const result = await runTask('读文件', baseConfig);

    expect(result.status).toBe('completed');
    expect(result.error).toBeUndefined();
  });

  it('headless 无审批器时阻止需要确认的工具', async () => {
    const toolName = 'headless_confirmation_test';
    let executions = 0;
    registerTool({
      name: toolName,
      description: 'Test headless confirmation handling.',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      async execute() {
        executions++;
        return { content: 'executed' };
      },
    });

    try {
      installChatScript([
        () => toolCallMsg('{"value":"x"}', toolName),
        () => textMsg('完成'),
      ]);
      const result = await runTask('执行操作', {
        ...baseConfig,
        permissions: { mode: 'auto', allow: [], deny: [] },
        actionSafety: { highRiskActions: 'deny', confirmPhrase: 'yes', protectedPaths: [], auditEnabled: false },
      });

      expect(result.status).toBe('completed');
      expect(executions).toBe(0);
    } finally {
      unregisterTool(toolName);
    }
  });

  it('headless readonly 通过共享权限边界拒绝写工具', async () => {
    const toolName = 'headless_readonly_test';
    let executions = 0;
    registerTool({
      name: toolName,
      description: 'Test headless readonly handling.',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        executions++;
        return { content: 'executed' };
      },
    });

    try {
      installChatScript([
        () => toolCallMsg('{}', toolName),
        () => textMsg('完成'),
      ]);
      const result = await runTask('执行只读任务', baseConfig, { readonly: true });

      expect(result.status).toBe('completed');
      expect(executions).toBe(0);
    } finally {
      unregisterTool(toolName);
    }
  });

  it('headless records API usage and sends requests without cost reservations', async () => {
    resetSessionCost();
    installChatScript([() => textMsg('done')]);

    const result = await runTask('check this', baseConfig);

    expect(result.status).toBe('completed');
    expect(getSessionCost()).toMatchObject({ calls: 1, promptTokens: 10, completionTokens: 5 });
  });

  it('headless continues even when local usage estimates are already high', async () => {
    resetSessionCost();
    const { recordUsage } = await import('@shenlan/core');
    recordUsage('deepseek-v4-flash', 1_000_000, 0);
    installChatScript([() => textMsg('done')]);

    const result = await runTask('continue', baseConfig);

    expect(result.status).toBe('completed');
    expect(vi.mocked(chatStream)).toHaveBeenCalledOnce();
  });

  it('headless counts a successful API call when token usage is absent', async () => {
    resetSessionCost();
    vi.mocked(chatStream).mockImplementation((_config, _messages, _tools, callbacks) => {
      setImmediate(() => callbacks.onComplete(textMsg('done')));
      return Promise.resolve();
    });

    const result = await runTask('check this', baseConfig);

    expect(result.status).toBe('completed');
    expect(result.usage).toEqual({ promptTokens: 0, completionTokens: 0, calls: 1 });
    expect(getSessionCost()).toEqual({ promptTokens: 0, completionTokens: 0, calls: 1, byModel: [{ model: 'deepseek-v4-flash', promptTokens: 0, completionTokens: 0, calls: 1 }] });
  });
});

describe('shenlan run --plan 参数解析与计划加载', () => {
  it('parseRunArgs 支持 --readonly、--plan <file>、--plan=<file> 与附加指令', () => {
    expect(parseRunArgs(['--plan', '.shenlan/plans/demo.md'])).toEqual({
      readonly: false,
      planFile: '.shenlan/plans/demo.md',
      task: '',
    });
    expect(parseRunArgs(['--readonly', '--plan=plan.md', 'focus', 'on', 'tests'])).toEqual({
      readonly: true,
      planFile: 'plan.md',
      task: 'focus on tests',
    });
    expect(parseRunArgs(['--plan'])).toMatchObject({ error: 'missing_plan_path' });
    expect(parseRunArgs(['--plan', '--readonly'])).toMatchObject({ error: 'missing_plan_path' });
    expect(parseRunArgs(['--readonly'])).toMatchObject({ error: 'missing_task' });
  });

  it('loadPlanTaskPrompt 读取计划文件并校验缺失/空文件/目录错误', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shenlan-run-plan-'));
    try {
      const planPath = join(dir, 'plan.md');
      writeFileSync(planPath, '# Demo Plan\n\n1. [ ] Step one\n', 'utf-8');

      const loaded = loadPlanTaskPrompt('plan.md', 'stop after step 1', dir);
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.prompt).toContain('--- plan: plan.md ---');
        expect(loaded.prompt).toContain('1. [ ] Step one');
        expect(loaded.prompt).toContain('Additional instructions:\nstop after step 1');
      }

      expect(loadPlanTaskPrompt('missing.md', '', dir)).toMatchObject({ ok: false });

      const subDir = join(dir, 'subdir');
      mkdirSync(subDir);
      expect(loadPlanTaskPrompt('subdir', '', dir)).toMatchObject({ ok: false });

      const emptyFile = join(dir, 'empty.md');
      writeFileSync(emptyFile, '   \n', 'utf-8');
      expect(loadPlanTaskPrompt('empty.md', '', dir)).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
