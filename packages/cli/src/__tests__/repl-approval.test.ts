import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ShenlanConfig, StreamCallbacks } from '@shenlan/core';

vi.mock('@shenlan/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shenlan/core')>();
  return {
    ...actual,
    chatStream: vi.fn(),
    chat: vi.fn().mockRejectedValue(new Error('no network')),
    executeToolCall: vi.fn(async () => ({ status: 'executed', content: 'ok', isError: false })),
    recordAuditEvent: vi.fn(),
    getAvailableTools: vi.fn(() => []),
    getTool: vi.fn((name: string) => ({
      name,
      description: name,
      inputSchema: { type: 'object' },
      annotations: name.endsWith('__read') ? { readOnlyHint: true }
        : name.endsWith('__destroy') ? { destructiveHint: true }
          : undefined,
      execute: async () => ({ content: 'ok' }),
    })),
  };
});

import { chatStream, executeToolCall, prepareShellCommand, recordAuditEvent } from '@shenlan/core';
import { runAgentLoop, clearSessionApprovals } from '../repl.js';
import type { AgentCallbacks, ConfirmRequestInfo } from '../repl.js';
import { getMode, setMode } from '../mode.js';
import { listShellGrants, revokeShellGrant, saveShellGrant } from '../shell-grants.js';

const cfg: ShenlanConfig = {
  model: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
  permissions: { mode: 'default', allow: [], deny: [] },
  skills: [], mcpServers: [],
  agent: { maxSteps: 80 },
  context: { autoCompactTokenLimit: 200_000, keepRecentTurns: 20, toolOutputLimitChars: 8000, compactModel: 'deepseek-v4-flash' },
};

function toolMessage(name: string, args: Record<string, unknown>, id: string): Message {
  return { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

function script(messages: Message[]): void {
  let index = 0;
  vi.mocked(chatStream).mockImplementation((_cfg, _msgs, _tools, cb: StreamCallbacks) => {
    const msg = messages[index++] ?? { role: 'assistant', content: 'done' };
    setImmediate(() => cb.onComplete(msg, { promptTokens: 10, completionTokens: 5 }));
    return Promise.resolve();
  });
}

async function run(input: string, decide: (info: ConfirmRequestInfo) => string, config = cfg): Promise<ConfirmRequestInfo[]> {
  const prompts: ConfirmRequestInfo[] = [];
  const callbacks: AgentCallbacks = {
    onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
    onComplete: () => {}, onError: (e) => { throw e; },
    onConfirm: async info => { prompts.push(info); return decide(info); },
  };
  await runAgentLoop('', config, [{ role: 'user', content: input }], callbacks);
  return prompts;
}

describe('approval in agent loop', () => {
  let configDir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionApprovals();
    setMode('default');
    configDir = mkdtempSync(join(tmpdir(), 'shenlan-approval-'));
    vi.stubEnv('SHENLAN_CONFIG_DIR', configDir);
  });
  afterEach(() => {
    clearSessionApprovals();
    vi.unstubAllEnvs();
    rmSync(configDir, { recursive: true, force: true });
  });

  it('reuses a verified session command, then clears grants on reset', async () => {
    script([
      toolMessage('shell', { command: 'node --version' }, 'a'),
      toolMessage('shell', { command: 'node --version' }, 'b'),
      toolMessage('shell', { command: 'node --version && echo more' }, 'c'),
    ]);
    const prompts = await run('请检查仓库状态', info => info.shellScope ? 'allow_prefix' : 'allow', { ...cfg, language: 'zh-CN' });
    expect(prompts).toHaveLength(2);
    expect(prompts.every(p => p.language === 'zh-CN')).toBe(true);
    expect(prompts[0]?.commandGrant?.family).toBe(false);
    expect(prompts[1]?.shellScope).toBeUndefined();
    expect(vi.mocked(executeToolCall)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(executeToolCall).mock.calls.every(([, , options]) => options.permissions.allow.includes('shell'))).toBe(true);

    clearSessionApprovals();
    script([toolMessage('shell', { command: 'node --version' }, 'd')]);
    expect(await run('Check status', () => 'allow')).toHaveLength(1);
  });

  it('uses config.language for confirmation prompts instead of inferring from the task text', async () => {
    script([toolMessage('shell', { command: 'node --version' }, 'localized')]);
    const prompts = await run('Check the repository', () => 'deny', { ...cfg, language: 'zh-CN' });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.language).toBe('zh-CN');
  });

  it('reuses a saved argv prefix after resetting the session and prompts again after revocation', async () => {
    script([toolMessage('shell', { command: 'node --version initial' }, 'first')]);
    expect(await run('请运行测试命令', () => 'remember_prefix:1')).toHaveLength(1);
    const grant = listShellGrants(process.cwd()).grants[0]!;
    expect(grant).toMatchObject({ kind: 'prefix', argv: ['--version'] });

    clearSessionApprovals();
    setMode('acceptEdits');
    script([toolMessage('shell', { command: 'node  --version another' }, 'second')]);
    expect(await run('请再次运行测试命令', () => 'deny')).toHaveLength(0);
    expect(vi.mocked(executeToolCall).mock.lastCall?.[2].shellApproval).toMatchObject({
      source: 'saved', grantId: grant.id, command: { argv: ['--version', 'another'] },
    });

    setMode('plan');
    script([toolMessage('shell', { command: 'node --version another' }, 'plan')]);
    expect((await run('请检查计划', () => 'deny')).map(prompt => prompt.kind)).toEqual(['plan']);
    expect(executeToolCall).toHaveBeenCalledTimes(2);

    setMode('default');
    expect(revokeShellGrant(process.cwd(), grant.id)).toBe(true);
    script([toolMessage('shell', { command: 'node --version another' }, 'revoked')]);
    expect(await run('请再次运行测试命令', () => 'deny')).toHaveLength(1);
    expect(executeToolCall).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['default', ['command'], 2],
    ['acceptEdits', ['command'], 2],
    ['plan', ['plan'], 2],
    ['bypassPermissions', [], 3],
  ] as const)('uses the shared read-only policy in %s', async (mode, expectedPrompts, executed) => {
    setMode(mode);
    script([
      toolMessage('shell', { command: 'git status --short --branch && pwd' }, 'status'),
      toolMessage('shell', { command: 'pwd && node --version' }, 'legacy'),
      toolMessage('shell', { command: 'cargo test' }, 'test'),
    ]);
    const prompts = await run('Inspect this project', () => 'deny', { ...cfg, planMode: { readonlyCommands: ['node --version'] } });
    expect(prompts.map(prompt => prompt.kind)).toEqual(expectedPrompts);
    const calls = vi.mocked(executeToolCall).mock.calls;
    expect(calls).toHaveLength(executed);
    for (const [, , options] of calls.slice(0, 2)) {
      expect(options).toHaveProperty('readOnlyShell');
      expect(options.readOnlyShell).toBeDefined();
      expect(options.permissions.allow).toContain('shell');
    }
  });

  it('does not prompt for high-risk confirmation when shell is explicitly denied', async () => {
    script([toolMessage('shell', { command: 'rm -rf /tmp/example' }, 'deny')]);
    const onConfirm = vi.fn(async () => 'deny');
    await runAgentLoop('', {
      ...cfg,
      permissions: { ...cfg.permissions, deny: ['shell'] },
      actionSafety: { highRiskActions: 'confirm', confirmPhrase: 'yes', auditEnabled: false, protectedPaths: [] },
    }, [{ role: 'user', content: 'Try the shell' }], {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: error => { throw error; }, onConfirm,
    });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'shell', rule: 'high-risk', result: 'blocked' }), process.cwd(), false,
    );
    expect(vi.mocked(executeToolCall).mock.calls[0]?.[2].permissions.deny).toContain('shell');
  });

  it('applies the high-risk gate before a matching project prefix', async () => {
    const scope = prepareShellCommand({ command: 'git push --dry-run' }, process.cwd())!;
    expect(scope).toBeDefined();
    saveShellGrant(scope, 1);
    script([toolMessage('shell', { command: 'git push --force' }, 'risk')]);
    expect(await run('Check the project command', () => 'allow')).toHaveLength(0);
    expect(executeToolCall).not.toHaveBeenCalled();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'shell', rule: 'high-risk', result: 'blocked' }), process.cwd(), true,
    );
  });

  it('returns read-only alternatives for a compound command and continues with search', async () => {
    setMode('plan');
    const messages: Message[] = [{ role: 'user', content: 'Find a file' }];
    script([
      toolMessage('shell', { command: 'rg --files | grep sample' }, 'compound'),
      toolMessage('search', { pattern: 'sample' }, 'search'),
    ]);
    await runAgentLoop('', cfg, messages, {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: error => { throw error; }, onConfirm: async () => 'deny',
    });
    expect(messages.find(message => message.role === 'tool' && message.tool_call_id === 'compound')?.content)
      .toMatch(/\[PLAN MODE\].*read.*search.*glob.*web_fetch/);
    expect(vi.mocked(executeToolCall).mock.calls.map(([name]) => name)).toEqual(['search']);
    expect(chatStream).toHaveBeenCalledTimes(3);
  });

  it('uses MCP annotations and never caches destructive approval', async () => {
    script([
      toolMessage('mcp__srv__read', {}, 'r'),
      toolMessage('mcp__srv__write', {}, 'w'),
      toolMessage('mcp__srv__destroy', {}, 'd1'),
      toolMessage('mcp__srv__destroy', {}, 'd2'),
    ]);
    const prompts = await run('Please use these tools', () => 'allow_session');
    expect(prompts.map(p => p.kind)).toEqual(['external', 'destructive', 'destructive']);
  });

  it('offers an explicit approval prompt when the model requests Plan implementation', async () => {
    setMode('plan');
    script([toolMessage('exit_plan_mode', {}, 'plan-exit')]);
    const prompts = await run('Start implementation', () => 'deny');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.kind).toBe('plan');
  });

  it('offers the handoff when a Plan turn finishes in prose', async () => {
    setMode('plan');
    script([{ role: 'assistant', content: 'Plan: inspect, fix, verify.' }]);
    const prompts = await run('Prepare a plan', () => 'deny');
    expect(prompts.map(prompt => prompt.kind)).toEqual(['plan']);
    expect(getMode()).toBe('plan');
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('continues only after the user selects an implementation mode', async () => {
    setMode('plan');
    script([
      { role: 'assistant', content: 'Plan ready.' },
      toolMessage('edit', { file_path: 'sample.ts', old_string: 'a', new_string: 'b' }, 'implement'),
    ]);
    const prompts = await run('Prepare a plan', info => {
      expect(info.kind).toBe('plan');
      setMode('acceptEdits');
      return 'allow_edit';
    });
    expect(prompts).toHaveLength(1);
    expect(executeToolCall).toHaveBeenCalledOnce();
    expect(getMode()).toBe('acceptEdits');
  });

  it('requires the Plan choice even when configured permissions bypass approval', async () => {
    setMode('plan');
    script([toolMessage('exit_plan_mode', {}, 'handoff')]);
    const onConfirm = vi.fn(async () => 'deny');
    await runAgentLoop('', { ...cfg, permissions: { mode: 'bypassPermissions', allow: [], deny: [] } },
      [{ role: 'user', content: 'Prepare a plan' }], {
        onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
        onComplete: () => {}, onError: error => { throw error; }, onConfirm,
      });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('passes explicit deny through the shared boundary even in bypass mode', async () => {
    script([toolMessage('shell', { command: 'git status' }, 'deny')]);
    const deniedConfig = {
      ...cfg,
      permissions: { mode: 'bypassPermissions' as const, allow: [], deny: ['shell'] },
    };
    const callbacks: AgentCallbacks = {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: (e) => { throw e; },
      onConfirm: async () => { throw new Error('explicit deny must not prompt'); },
    };

    await runAgentLoop('', deniedConfig, [{ role: 'user', content: 'check status' }], callbacks);

    expect(vi.mocked(executeToolCall)).toHaveBeenCalledOnce();
    expect(vi.mocked(executeToolCall).mock.calls[0]?.[2].permissions.deny).toContain('shell');
  });

  it('does not call the shared execution boundary when the user refuses confirmation', async () => {
    script([toolMessage('mcp__srv__write', {}, 'refuse')]);
    const prompts = await run('Use the external tool', () => 'deny');

    expect(prompts).toHaveLength(1);
    expect(vi.mocked(executeToolCall)).not.toHaveBeenCalled();
  });
});
