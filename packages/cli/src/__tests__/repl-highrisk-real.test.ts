import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ShenlanConfig, StreamCallbacks } from '@shenlan/core';

vi.mock('@shenlan/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shenlan/core')>();
  return {
    ...actual,
    chatStream: vi.fn(),
    chat: vi.fn().mockRejectedValue(new Error('mock: no network')),
    getAvailableTools: vi.fn(() => []),
  };
});

import { chatStream, registerAllTools } from '@shenlan/core';
import { runAgentLoop, resetStop } from '../repl.js';
import type { AgentCallbacks } from '../repl.js';
import { setMode } from '../mode.js';

describe('high-risk confirm through real executeToolCall', () => {
  let configDir: string;
  let projectDir: string;
  let previousCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetStop();
    setMode('bypassPermissions');
    previousCwd = process.cwd();
    configDir = mkdtempSync(join(tmpdir(), 'shenlan-hr-cfg-'));
    projectDir = mkdtempSync(join(tmpdir(), 'shenlan-hr-proj-'));
    process.env.SHENLAN_CONFIG_DIR = configDir;
    process.chdir(projectDir);
    await registerAllTools();
  });

  afterEach(() => {
    process.chdir(previousCwd);
    delete process.env.SHENLAN_CONFIG_DIR;
    rmSync(configDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('executes a high-risk shell command through real executeToolCall after confirmation phrase matches', async () => {
    const removalCommand = process.platform === 'win32'
      ? 'rmdir /s /q .\\target-dir'
      : 'rm -rf ./target-dir';
    mkdirSync(join(projectDir, 'target-dir'));
    const config: ShenlanConfig = {
      model: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
      skills: [],
      mcpServers: [],
      agent: { maxSteps: 80 },
      context: { autoCompactTokenLimit: 200_000, keepRecentTurns: 20, toolOutputLimitChars: 8000, compactModel: 'deepseek-v4-flash' },
      actionSafety: { highRiskActions: 'confirm', confirmPhrase: 'yes', protectedPaths: [], auditEnabled: false },
    };

    const responses: Message[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'hr-1',
          type: 'function',
          function: { name: 'shell', arguments: JSON.stringify({ command: `echo ok && ${removalCommand}` }) },
        }],
      },
      { role: 'assistant', content: 'done' },
    ];
    let index = 0;
    vi.mocked(chatStream).mockImplementation((_cfg, _msgs, _tools, cb: StreamCallbacks) => {
      const msg = responses[index++] ?? { role: 'assistant', content: 'done' };
      setImmediate(() => cb.onComplete(msg, { promptTokens: 10, completionTokens: 5 }));
      return Promise.resolve();
    });

    const toolDone: string[] = [];
    const toolErrors: string[] = [];
    const callbacks: AgentCallbacks = {
      onToken: () => {},
      onToolStart: () => {},
      onToolDone: (_id, _name, summary) => { toolDone.push(summary); },
      onToolError: (_id, _name, err) => { toolErrors.push(err); },
      onComplete: () => {},
      onError: (e) => { throw e; },
      onConfirm: async () => 'phrase:yes',
    };

    const outcome = await runAgentLoop('', config, [{ role: 'user', content: 'clean up' }], callbacks, undefined, null, projectDir);
    expect(outcome).toBe('completed');
    expect(toolErrors).toEqual([]);
    expect(toolDone).toHaveLength(1);
    expect(toolDone[0]).toContain('ok');
  });
});
