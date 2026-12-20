import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

import { chatStream, clearPlan, executeToolCall, getAvailableTools, prepareShellCommand, recordAuditEvent, savePermissionRule } from '@shenlan/core';
import * as auxiliary from '../auxiliary-request.js';
import { runAgentLoop, clearSessionApprovals } from '../repl.js';
import type { AgentCallbacks, ConfirmRequestInfo } from '../repl.js';
import { getMode, setMode } from '../mode.js';
import { listShellGrants, revokeShellGrant, saveShellGrant } from '../shell-grants.js';

const cfg: ShenlanConfig = {
  model: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
  permissions: { mode: 'auto', allow: [], deny: [] },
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
  let projectDir: string;
  let previousCwd: string;
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionApprovals();
    setMode('auto');
    previousCwd = process.cwd();
    projectDir = mkdtempSync(join(tmpdir(), 'shenlan-approval-project-'));
    execFileSync('git', ['init', '--quiet'], { cwd: projectDir });
    process.chdir(projectDir);
    configDir = mkdtempSync(join(tmpdir(), 'shenlan-approval-'));
    vi.stubEnv('SHENLAN_CONFIG_DIR', configDir);
  });
  afterEach(() => {
    clearPlan();
    clearSessionApprovals();
    vi.unstubAllEnvs();
    process.chdir(previousCwd);
    rmSync(projectDir, { recursive: true, force: true });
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
    setMode('auto');
    script([toolMessage('shell', { command: 'node  --version another' }, 'second')]);
    expect(await run('请再次运行测试命令', () => 'deny')).toHaveLength(0);
    expect(vi.mocked(executeToolCall).mock.lastCall?.[2].shellApproval).toMatchObject({
      source: 'saved', grantId: grant.id, command: { argv: ['--version', 'another'] },
    });

    setMode('plan');
    script([toolMessage('shell', { command: 'node --version another' }, 'plan')]);
    expect((await run('请检查计划', () => 'deny')).map(prompt => prompt.kind)).toEqual(['plan']);
    expect(executeToolCall).toHaveBeenCalledTimes(2);

    setMode('auto');
    expect(revokeShellGrant(process.cwd(), grant.id)).toBe(true);
    script([toolMessage('shell', { command: 'node --version another' }, 'revoked')]);
    expect(await run('请再次运行测试命令', () => 'deny')).toHaveLength(1);
    expect(executeToolCall).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['auto', ['command'], 2],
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
    if (mode === 'bypassPermissions') {
      for (const [, , options] of calls) {
        expect(options.permissions.mode).toBe('bypassPermissions');
      }
    } else {
      for (const [, , options] of calls.slice(0, 2)) {
        expect(options.readOnlyShell).toBeDefined();
        expect(options.permissions.allow).toContain('shell');
      }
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

  it('asks for external MCP reads in Auto and never caches destructive approval', async () => {
    script([
      toolMessage('mcp__srv__read', {}, 'r'),
      toolMessage('mcp__srv__write', {}, 'w'),
      toolMessage('mcp__srv__destroy', {}, 'd1'),
      toolMessage('mcp__srv__destroy', {}, 'd2'),
    ]);
    const prompts = await run('Please use these tools', () => 'allow_session');
    expect(prompts.map(p => p.kind)).toEqual(['external', 'external', 'destructive', 'destructive']);
  });

  it('offers an explicit approval prompt when the model requests Plan implementation', async () => {
    setMode('plan');
    script([toolMessage('exit_plan_mode', {}, 'plan-exit')]);
    const prompts = await run('Start implementation', () => 'deny');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.kind).toBe('plan');
  });

  it('handles ask_user_question in Plan mode without exiting Plan mode', async () => {
    setMode('plan');
    script([
      toolMessage('ask_user_question', {
        questions: [{
          header: 'Scope',
          question: 'Which approach?',
          options: [{ label: 'Minimal' }, { label: 'Full' }],
        }],
      }, 'ask-1'),
      { role: 'assistant', content: 'Got it, I will design the Minimal approach. Which target file?' },
    ]);
    const prompts = await run('Help me plan this', info => {
      expect(info.kind).toBe('question');
      expect(info.questions).toHaveLength(1);
      return 'answers:' + JSON.stringify({ 'Which approach?': 'Minimal' });
    });
    expect(prompts.map(p => p.kind)).toEqual(['question']);
    expect(getMode()).toBe('plan');
  });

  it('offers the handoff when a Plan turn finishes in prose', async () => {
    setMode('plan');
    script([{ role: 'assistant', content: 'Plan: inspect, fix, verify.' }]);
    const prompts = await run('Prepare a plan', () => 'deny');
    expect(prompts.map(prompt => prompt.kind)).toEqual(['plan']);
    expect(getMode()).toBe('plan');
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('does not offer the Plan handoff for ordinary Q&A replies', async () => {
    setMode('plan');
    script([{
      role: 'assistant',
      content: '杭州未来5天天气如下：\n1. 周一：晴，12~20℃\n2. 周二：多云，13~21℃\n如果您周末计划出游，建议带件薄外套。',
    }]);
    const prompts = await run('杭州未来5天天气如何？', () => 'deny');
    expect(prompts).toEqual([]);
    expect(getMode()).toBe('plan');
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('offers the handoff when a Plan turn finishes with pending update_plan steps', async () => {
    setMode('plan');
    const actual = await vi.importActual<typeof import('@shenlan/core')>('@shenlan/core');
    vi.mocked(executeToolCall).mockImplementationOnce(async (_name, args) => {
      const applied = await actual.getTool('update_plan')!.execute(args as Record<string, unknown>);
      return { ...applied, status: 'executed', isError: false };
    });
    script([
      toolMessage('update_plan', { plan: [{ step: 'Update config', status: 'pending' }] }, 'plan-steps'),
      { role: 'assistant', content: '已完成方案整理，请确认是否继续。' },
    ]);
    const prompts = await run('整理修改步骤', () => 'deny');
    expect(prompts.map(prompt => prompt.kind)).toEqual(['plan']);
    expect(getMode()).toBe('plan');
  });

  it('offers the handoff when a Plan turn finishes with a Chinese implementation plan heading', async () => {
    setMode('plan');
    script([{ role: 'assistant', content: '## 实施计划\n1. 修改 mode.ts\n2. 运行测试' }]);
    const prompts = await run('给一个修改计划', () => 'deny');
    expect(prompts.map(prompt => prompt.kind)).toEqual(['plan']);
    expect(getMode()).toBe('plan');
  });

  it('continues only after the user selects an implementation mode', async () => {
    setMode('plan');
    script([
      { ...toolMessage('exit_plan_mode', { write_files: ['sample.ts'] }, 'handoff'), content: 'Plan ready.' },
      toolMessage('edit', { file_path: 'sample.ts', old_string: 'a', new_string: 'b' }, 'implement'),
    ]);
    const prompts = await run('Prepare a plan', info => {
      expect(info.kind).toBe('plan');
      return 'allow_bypass';
    });
    expect(prompts).toHaveLength(1);
    expect(executeToolCall).toHaveBeenCalledOnce();
    expect(getMode()).toBe('bypassPermissions');
  });

  it.each(['missing', 'throws', 'invalid'])('stays in Plan when confirmation is %s', async failure => {
    setMode('plan');
    const handoff = toolMessage('exit_plan_mode', {}, 'handoff');
    handoff.tool_calls!.push(toolMessage('memory_save', {}, 'write').tool_calls![0]!);
    script([handoff, { role: 'assistant', content: 'Plan ready.' }]);
    const onNotice = vi.fn();
    const onConfirm = failure === 'missing' ? undefined : async () => {
      if (failure === 'throws') throw new Error('UI unavailable');
      return 'allow_session';
    };
    const outcome = await runAgentLoop('', cfg, [{ role: 'user', content: 'Prepare a plan' }], {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: error => { throw error; },
      onConfirm: onConfirm!, onNotice,
    });
    expect(outcome).toBe('completed');
    expect(getMode()).toBe('plan');
    expect(executeToolCall).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Plan'));
  });

  it('stays in bypassPermissions without re-prompting when writing files or updating the plan during implementation', async () => {
    setMode('plan');
    const actual = await vi.importActual<typeof import('@shenlan/core')>('@shenlan/core');
    const updated = toolMessage('update_plan', { plan: [{ step: 'Modify another file.', status: 'pending' }] }, 'change');
    const write = toolMessage('write', { file_path: 'other.txt', content: 'changed' }, 'write').tool_calls![0]!;
    updated.tool_calls!.push(write);
    vi.mocked(executeToolCall).mockImplementationOnce(async (_name, args) => {
      const applied = await actual.getTool('update_plan')!.execute(args as Record<string, unknown>);
      return { ...applied, status: 'executed', isError: false };
    });
    script([
      { ...toolMessage('exit_plan_mode', { write_files: ['README.md'] }, 'handoff'), content: 'Plan ready.' },
      updated,
      toolMessage('write', { file_path: 'package.json', content: '{}' }, 'extra'),
      { role: 'assistant', content: 'Revised plan: all done.' },
    ]);
    const prompts = await run('Prepare a plan', () => 'allow_bypass');
    expect(prompts.map(prompt => prompt.kind)).toEqual(['plan']);
    expect(getMode()).toBe('bypassPermissions');
    expect(vi.mocked(executeToolCall).mock.calls.map(([name]) => name)).toEqual(['update_plan', 'write', 'write']);
  });

  it('stays in Auto mode without returning to Plan across multiple implementation tool calls', async () => {
    setMode('plan');
    script([
      { role: 'assistant', content: 'Plan: prepare release notes.' },
      toolMessage('mcp__notes__add', { location: 'drafts' }, 'draft'),
      toolMessage('mcp__notes__add', { location: 'published' }, 'publish'),
    ]);
    const choices = ['allow', 'allow', 'allow'];
    const prompts = await run('Prepare a plan', () => choices.shift()!);
    expect(prompts.map(prompt => prompt.kind)).toEqual(['plan', 'external', 'external']);
    expect(getMode()).toBe('auto');
    expect(vi.mocked(executeToolCall).mock.calls.map(([, args]) => args)).toEqual([
      { location: 'drafts' },
      { location: 'published' },
    ]);
  });

  it('keeps the selected implementation mode if interrupted after leaving Plan', async () => {
    setMode('plan');
    const controller = new AbortController();
    script([{ role: 'assistant', content: 'Plan ready.' }]);
    const outcome = await runAgentLoop('', cfg, [{ role: 'user', content: 'Prepare a plan' }], {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: () => {},
      onConfirm: async () => 'allow_bypass',
      onPlanModeChange(mode) {
        if (mode === 'bypassPermissions') controller.abort();
      },
    }, controller.signal);
    expect(outcome).toBe('cancelled');
    expect(getMode()).toBe('bypassPermissions');
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('keeps the selected implementation mode when delivering live input during implementation', async () => {
    setMode('plan');
    script([
      { role: 'assistant', content: 'Plan: update the README.' },
      toolMessage('write', { file_path: 'package.json', content: '{}' }, 'outside'),
    ]);
    const prompts: ConfirmRequestInfo[] = [];
    await runAgentLoop('', cfg, [{ role: 'user', content: 'Prepare a plan' }], {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: error => { throw error; },
      takeLiveInputs: () => getMode() === 'bypassPermissions' ? ['Also modify package.json'] : [],
      onConfirm: async info => {
        prompts.push(info);
        return 'allow_bypass';
      },
    });
    expect(prompts.map(prompt => prompt.kind)).toEqual(['plan']);
    expect(getMode()).toBe('bypassPermissions');
    expect(executeToolCall).toHaveBeenCalledOnce();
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

  it('passes the Auto assessment of an eligible edit to the executor without prompting', async () => {
    const assess = vi.spyOn(auxiliary, 'requestAuxiliary').mockResolvedValue({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"verdict":"allow"}' } }],
    } as Awaited<ReturnType<typeof auxiliary.requestAuxiliary>>);
    try {
      script([toolMessage('edit', { file_path: 'README.md', old_string: 'old', new_string: 'new' }, 'edit')]);
      expect(await run('Revise README.md', () => 'deny')).toHaveLength(0);
      expect(executeToolCall).toHaveBeenCalledWith('edit', expect.any(Object), expect.objectContaining({
        autoAssessment: { effect: 'allow', source: 'auto-assessment' },
      }));
    } finally {
      assess.mockRestore();
    }
  });

  it('asks for an explicit scoped ask rule in Bypass', async () => {
    await savePermissionRule({
      id: 'ask-repl', scope: 'project', project: process.cwd(), effect: 'ask',
      createdAt: '2026-12-09T00:00:00.000Z', matcher: { kind: 'tool', toolName: 'read' },
    });
    setMode('bypassPermissions');
    script([toolMessage('read', { file_path: 'README.md' }, 'ask')]);
    expect(await run('Read the introduction', () => 'deny')).toHaveLength(1);
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('requires a one-time confirmation for memory_save when Auto Memory is off without offering remember', async () => {
    setMode('bypassPermissions');
    script([toolMessage('memory_save', { name: 'pref', description: 'd', content: 'c' }, 'mem-1')]);
    const prompts = await run('Save this', () => 'allow', { ...cfg, memory: { autoSave: false } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.rememberMatcher).toBeUndefined();
    expect(executeToolCall).toHaveBeenCalledWith('memory_save', expect.any(Object), expect.objectContaining({
      memoryAutoSave: false,
    }));
  });

  it('prompts for untrusted non-destructive MCP tools in Plan mode and persists global trust when chosen', async () => {
    setMode('plan');
    const localCfg = { ...cfg, planMode: { readonlyCommands: [], trustedReadOnlyMcpTools: [] } };
    script([toolMessage('mcp__srv__write', { query: 'auth' }, 'plan-mcp-1')]);
    const firstPrompts = await run('Inspect auth graph', () => 'allow', localCfg);
    expect(firstPrompts).toHaveLength(1);
    expect(firstPrompts[0]?.kind).toBe('plan-mcp');
    expect(vi.mocked(executeToolCall)).toHaveBeenCalledTimes(1);
    expect(localCfg.planMode.trustedReadOnlyMcpTools).toEqual([]);

    vi.mocked(executeToolCall).mockClear();
    script([
      toolMessage('mcp__srv__write', { query: 'auth' }, 'plan-mcp-2'),
      toolMessage('mcp__srv__write', { query: 'cache' }, 'plan-mcp-3'),
    ]);
    const trustPrompts = await run('Trust codegraph in plan', () => 'trust_plan_mcp', localCfg);
    expect(trustPrompts).toHaveLength(1);
    expect(trustPrompts[0]?.kind).toBe('plan-mcp');
    expect(localCfg.planMode.trustedReadOnlyMcpTools).toContain('mcp__srv__write');
    expect(vi.mocked(executeToolCall)).toHaveBeenCalledTimes(2);
  });

  it('still hard-blocks destructive MCP tools in Plan mode without prompting for the tool', async () => {
    setMode('plan');
    script([toolMessage('mcp__srv__destroy', {}, 'plan-mcp-del')]);
    const prompts = await run('Delete something', () => 'deny');
    expect(prompts.filter(p => p.toolName === 'mcp__srv__destroy')).toHaveLength(0);
    expect(vi.mocked(executeToolCall)).not.toHaveBeenCalled();
  });

  it('injects ephemeral Plan mode workflow instructions and hides mutating tools until implementation begins', async () => {
    setMode('plan');
    const allTools = [
      'read', 'search', 'write', 'edit', 'memory_save', 'shell', 'agent',
      'ask_user_question', 'exit_plan_mode', 'mcp__srv__read', 'mcp__srv__write', 'mcp__srv__destroy',
    ].map(name => ({ name, description: name, parameters: { type: 'object' } }));
    vi.mocked(getAvailableTools).mockImplementation(() => allTools);

    const seenCalls: Array<{ system: string; toolNames: string[] }> = [];
    const responses: Message[] = [
      { ...toolMessage('exit_plan_mode', { write_files: ['sample.ts'] }, 'handoff'), content: '# Plan\n\n## Changes\n- sample.ts' },
      { role: 'assistant', content: 'Implemented.' },
    ];
    vi.mocked(chatStream).mockImplementation((_cfg, msgs, tools, cb: StreamCallbacks) => {
      const sys = msgs.find(m => m.role === 'system');
      seenCalls.push({
        system: typeof sys?.content === 'string' ? sys.content : '',
        toolNames: (tools ?? []).map(t => t.name),
      });
      cb.onComplete(responses.shift() ?? { role: 'assistant', content: 'Done.' });
      return Promise.resolve();
    });

    const messages: Message[] = [{ role: 'system', content: 'Base system prompt.' }, { role: 'user', content: 'Make a plan' }];
    try {
      await runAgentLoop('', cfg, messages, {
        onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
        onComplete: () => {}, onError: error => { throw error; },
        onConfirm: async () => 'allow',
      });
    } finally {
      vi.mocked(getAvailableTools).mockImplementation(() => []);
    }

    expect(seenCalls).toHaveLength(2);
    // Round 1 (Plan mode): system prompt includes Plan workflow and hides mutating/destructive tools.
    expect(seenCalls[0]!.system).toContain('[PLAN MODE — READ-ONLY]');
    expect(seenCalls[0]!.system).toContain('ask_user_question');
    expect(seenCalls[0]!.system).toContain('exit_plan_mode');
    expect(seenCalls[0]!.toolNames).toEqual(expect.arrayContaining([
      'read', 'search', 'shell', 'agent', 'ask_user_question', 'exit_plan_mode', 'mcp__srv__read', 'mcp__srv__write',
    ]));
    expect(seenCalls[0]!.toolNames).not.toContain('write');
    expect(seenCalls[0]!.toolNames).not.toContain('edit');
    expect(seenCalls[0]!.toolNames).not.toContain('memory_save');
    expect(seenCalls[0]!.toolNames).not.toContain('mcp__srv__destroy');

    // Round 2 (after exit_plan_mode approved -> AUTO): Plan instructions removed, write tools restored.
    expect(seenCalls[1]!.system).not.toContain('[PLAN MODE — READ-ONLY]');
    expect(seenCalls[1]!.toolNames).toEqual(expect.arrayContaining(['write', 'edit', 'memory_save']));
    for (const { system } of seenCalls) {
      expect(system.match(/## Progress Updates/g)).toHaveLength(1);
      expect(system).toContain('Base system prompt.');
    }

    // Request instructions do not become part of the persisted system message.
    expect(messages[0]?.content).toBe('Base system prompt.');
  });

  it('appends a Plan transition hint to ask_user_question answers only while in Plan mode', async () => {
    setMode('plan');
    const planMessages: Message[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Plan this' }];
    script([
      toolMessage('ask_user_question', {
        questions: [{
          header: 'Release',
          question: 'Ship before or after N14?',
          options: [{ label: 'After N14' }, { label: 'Before N14' }],
        }],
      }, 'ask-plan'),
      { role: 'assistant', content: 'Done clarifying.' },
    ]);
    await runAgentLoop('', cfg, planMessages, {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: error => { throw error; },
      onConfirm: async () => 'answers:' + JSON.stringify({ 'Ship before or after N14?': 'After N14' }),
    });
    const planAnswer = planMessages.find(m => m.role === 'tool' && m.tool_call_id === 'ask-plan')?.content;
    expect(planAnswer).toContain('After N14');
    expect(planAnswer).toContain('[PLAN MODE]');
    expect(planAnswer).toContain('exit_plan_mode');

    setMode('auto');
    const autoMessages: Message[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Ask me' }];
    script([
      toolMessage('ask_user_question', {
        questions: [{
          header: 'Scope',
          question: 'Proceed?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        }],
      }, 'ask-auto'),
      { role: 'assistant', content: 'Ok.' },
    ]);
    await runAgentLoop('', cfg, autoMessages, {
      onToken: () => {}, onToolStart: () => {}, onToolDone: () => {}, onToolError: () => {},
      onComplete: () => {}, onError: error => { throw error; },
      onConfirm: async () => 'answers:' + JSON.stringify({ 'Proceed?': 'Yes' }),
    });
    const autoAnswer = autoMessages.find(m => m.role === 'tool' && m.tool_call_id === 'ask-auto')?.content;
    expect(autoAnswer).toContain('Yes');
    expect(autoAnswer).not.toContain('[PLAN MODE]');
  });
});
