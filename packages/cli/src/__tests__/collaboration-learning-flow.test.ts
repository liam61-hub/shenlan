import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatResponse, Message, ShenlanConfig, StreamCallbacks } from '@shenlan/core';

vi.mock('@shenlan/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shenlan/core')>();
  return {
    ...actual,
    chatStream: vi.fn(),
    chat: vi.fn().mockRejectedValue(new Error('no network')),
    hasProviderKey: () => false,
    resolveApiKey: () => '',
    executeToolCall: vi.fn(async () => ({ status: 'executed', content: 'ok', isError: false })),
    recordAuditEvent: vi.fn(),
    getAvailableTools: vi.fn(() => []),
    getTool: vi.fn((name: string) => ({
      name,
      description: name,
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
      execute: async () => ({ content: 'ok' }),
    })),
  };
});

import { chatStream, listCollaborationPreferences } from '@shenlan/core';
import * as auxiliary from '../auxiliary-request.js';
import { runAgentLoop, clearSessionApprovals } from '../repl.js';
import type { AgentCallbacks } from '../repl.js';
import { setMode } from '../mode.js';

const cfg: ShenlanConfig = {
  model: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
  permissions: { mode: 'auto', allow: [], deny: [] },
  skills: [],
  mcpServers: [],
  agent: { maxSteps: 80 },
  context: { autoCompactTokenLimit: 200_000, keepRecentTurns: 20, toolOutputLimitChars: 8000, compactModel: 'deepseek-v4-flash' },
};

function verdict(value: unknown): ChatResponse {
  return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(value) } }] } as ChatResponse;
}

function makeCallbacks(notices: string[] = []): AgentCallbacks {
  return {
    onToken: () => {},
    onToolStart: () => {},
    onToolDone: () => {},
    onToolError: () => {},
    onNotice: (text) => { notices.push(text); },
    onComplete: () => {},
    onError: (e) => { throw e; },
    onConfirm: async () => 'yes',
  };
}

describe('collaboration learning flow in agent loop', () => {
  let configDir: string;
  let projectDir: string;
  let otherProjectDir: string;
  let previousCwd: string;

  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionApprovals();
    setMode('auto');
    previousCwd = process.cwd();
    configDir = mkdtempSync(join(tmpdir(), 'shenlan-collab-cfg-'));
    projectDir = mkdtempSync(join(tmpdir(), 'shenlan-collab-proj-'));
    otherProjectDir = mkdtempSync(join(tmpdir(), 'shenlan-collab-other-'));
    process.env.SHENLAN_CONFIG_DIR = configDir;
    process.chdir(projectDir);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    delete process.env.SHENLAN_CONFIG_DIR;
    rmSync(configDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(otherProjectDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('learns only at task completion, not at intermediate tool calls, and stores direct instructions silently', async () => {
    const assess = vi.spyOn(auxiliary, 'requestAuxiliary').mockResolvedValue(verdict({
      kind: 'direct',
      scope: 'project',
      key: 'response-language',
      condition: 'when replying',
      behavior: 'Reply in Chinese.',
      confidence: 0.96,
    }));

    let round = 0;
    vi.mocked(chatStream).mockImplementation((_cfg, _msgs, _tools, cb: StreamCallbacks) => {
      round++;
      const msg: Message = round === 1
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] }
        : { role: 'assistant', content: 'Done.' };
      expect(assess).not.toHaveBeenCalled();
      expect(listCollaborationPreferences('project', projectDir).preferences).toHaveLength(0);
      setImmediate(() => cb.onComplete(msg, { promptTokens: 10, completionTokens: 5 }));
      return Promise.resolve();
    });

    const notices: string[] = [];
    const messages: Message[] = [{ role: 'user', content: 'Always reply in Chinese.' }];
    const outcome = await runAgentLoop('', cfg, messages, makeCallbacks(notices), undefined, null, projectDir, false, 'sess-1', 'turn-1');

    expect(outcome).toBe('completed');
    expect(assess).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([]);
    const stored = listCollaborationPreferences('project', projectDir).preferences;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: 'active', behavior: 'Reply in Chinese.' });
  });

  it.each(['stay', 'missing', 'throws'])('keeps the preference store read-only when the Plan handoff is %s', async choice => {
    setMode('plan');
    const assess = vi.spyOn(auxiliary, 'requestAuxiliary').mockResolvedValue(verdict({
      kind: 'direct',
      scope: 'project',
      key: 'response-language',
      condition: 'when replying',
      behavior: 'Reply in Chinese.',
      confidence: 0.96,
    }));
    vi.mocked(chatStream).mockImplementation((_cfg, _msgs, _tools, cb: StreamCallbacks) => {
      setImmediate(() => cb.onComplete({ role: 'assistant', content: 'Plan ready.' }, { promptTokens: 10, completionTokens: 5 }));
      return Promise.resolve();
    });
    const callbacks = makeCallbacks();
    callbacks.onConfirm = (choice === 'missing' ? undefined : async () => {
      if (choice === 'throws') throw new Error('UI unavailable');
      return 'deny';
    }) as AgentCallbacks['onConfirm'];
    const messages: Message[] = [{ role: 'user', content: 'Always reply in Chinese.' }];
    const outcome = await runAgentLoop('', cfg, messages, callbacks, undefined, null, projectDir, false, 'plan-session', 'plan-turn');
    expect(outcome).toBe('completed');
    expect(assess).not.toHaveBeenCalled();
    expect(listCollaborationPreferences('project', projectDir).preferences).toEqual([]);
  });

  it('promotes repeated corrections across two sessions with a notice and isolates unrelated projects', async () => {
    vi.spyOn(auxiliary, 'requestAuxiliary').mockResolvedValue(verdict({
      kind: 'correction',
      scope: 'project',
      key: 'summary-order',
      condition: 'when summarizing',
      behavior: 'Lead with verification results.',
      confidence: 0.94,
    }));
    vi.mocked(chatStream).mockImplementation((_cfg, _msgs, _tools, cb: StreamCallbacks) => {
      setImmediate(() => cb.onComplete({ role: 'assistant', content: 'Updated.' }, { promptTokens: 10, completionTokens: 5 }));
      return Promise.resolve();
    });

    const notices: string[] = [];
    await runAgentLoop('', cfg, [{ role: 'user', content: 'I meant lead with verification results.' }], makeCallbacks(notices), undefined, null, projectDir, false, 'sess-1', 'turn-1');
    await runAgentLoop('', cfg, [{ role: 'user', content: 'As I said, lead with verification results.' }], makeCallbacks(notices), undefined, null, projectDir, false, 'sess-1', 'turn-2');
    expect(listCollaborationPreferences('project', projectDir).preferences[0]?.status).toBe('candidate');
    expect(notices).toEqual([]);

    await runAgentLoop('', cfg, [{ role: 'user', content: 'I asked you to lead with verification results.' }], makeCallbacks(notices), undefined, null, projectDir, false, 'sess-2', 'turn-1');
    const promoted = listCollaborationPreferences('project', projectDir).preferences;
    expect(promoted).toHaveLength(1);
    expect(promoted[0]?.status).toBe('active');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('/memory');
    expect(notices[0]).toContain(promoted[0]!.id);
    expect(listCollaborationPreferences('project', otherProjectDir).preferences).toHaveLength(0);
  });

  it('surfaces conflicting corrections without overwriting active preference and isolates classifier failures', async () => {
    const assess = vi.spyOn(auxiliary, 'requestAuxiliary');
    vi.mocked(chatStream).mockImplementation((_cfg, _msgs, _tools, cb: StreamCallbacks) => {
      setImmediate(() => cb.onComplete({ role: 'assistant', content: 'Ok.' }, { promptTokens: 10, completionTokens: 5 }));
      return Promise.resolve();
    });

    assess.mockResolvedValueOnce(verdict({
      kind: 'direct',
      scope: 'project',
      key: 'summary-order',
      condition: 'when summarizing',
      behavior: 'Lead with verification results.',
      confidence: 0.95,
    }));
    await runAgentLoop('', cfg, [{ role: 'user', content: 'Always lead with verification results.' }], makeCallbacks(), undefined, null, projectDir, false, 'sess-1', 'turn-1');

    assess.mockResolvedValueOnce(verdict({
      kind: 'correction',
      scope: 'project',
      key: 'summary-order',
      condition: 'when summarizing',
      behavior: 'Lead with file paths.',
      confidence: 0.95,
    }));
    const notices: string[] = [];
    await runAgentLoop('', cfg, [{ role: 'user', content: 'I meant lead with file paths.' }], makeCallbacks(notices), undefined, null, projectDir, false, 'sess-2', 'turn-1');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('/memory correct');
    expect(listCollaborationPreferences('project', projectDir).preferences[0]?.behavior).toBe('Lead with verification results.');

    assess.mockRejectedValueOnce(new Error('timeout'));
    await expect(
      runAgentLoop('', cfg, [{ role: 'user', content: 'Always keep summaries brief.' }], makeCallbacks(), undefined, null, projectDir, false, 'sess-3', 'turn-1'),
    ).resolves.toBe('completed');
    expect(listCollaborationPreferences('project', projectDir).preferences).toHaveLength(1);
  });
});
