import React, { useContext } from 'react';
import { PassThrough } from 'node:stream';
import { render, type Instance } from 'ink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext, type AppContextType } from '../context.js';
import type { ShenlanConfig } from '@shenlan/core';
import { clearBackgroundTasks, consumePendingInjections, countRunningBackgroundTasks, startBackgroundTask } from '@shenlan/core';
import { App } from '../app.js';

const mocks = vi.hoisted(() => ({ classify: vi.fn(), persist: vi.fn() }));
vi.mock('../task-relevance.js', () => ({ classifyTaskRelevance: mocks.classify }));
vi.mock('../task-isolation.js', async importOriginal => ({
  ...await importOriginal<typeof import('../task-isolation.js')>(),
  persistIsolatedSession: mocks.persist,
}));
vi.mock('@shenlan/core', async importOriginal => ({
  ...await importOriginal<typeof import('@shenlan/core')>(),
  appendToJsonl: vi.fn(),
  syncSessionMessages: vi.fn(),
}));
vi.mock('../hooks/useAgentLoop.js', () => ({
  useAgentLoop: vi.fn(), resolveConfirmResult: vi.fn(), invalidateActiveLoop: vi.fn(),
}));
vi.mock('../repl.js', () => ({ clearSessionApprovals: vi.fn(), resetCompressionState: vi.fn(), resetStop: vi.fn() }));
vi.mock('../frozen-items.js', () => ({ buildFrozenItems: () => [] }));
vi.mock('../components/DynamicRegion.js', () => ({ DynamicRegion: () => null }));
vi.mock('../components/InputBox.js', () => ({
  InputBox: () => { context = useContext(AppContext); return null; },
}));

let context: AppContextType;
let app: Instance | undefined;
const config: ShenlanConfig = {
  model: { baseUrl: 'http://localhost', apiKey: 'fixture', model: 'fixture', maxTokens: 100 },
  permissions: { mode: 'default', allow: [], deny: [] },
  skills: [], mcpServers: [],
};

async function tick(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 30));
}

async function mount(): Promise<void> {
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 40 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  app = render(React.createElement(App, {
    config, model: 'fixture', version: 'test', termWidth: 100, termHeight: 40,
    initialMessages: [{ role: 'user', content: 'old task' }],
    session: { id: 'old-session', createdAt: new Date(0), messages: [], projectPath: '/project' },
  }), { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false });
  await tick();
}

beforeEach(() => {
  mocks.classify.mockReset();
  mocks.persist.mockReset().mockReturnValue({ id: 'fresh-session', createdAt: new Date(1), messages: [], projectPath: '/project' });
  clearBackgroundTasks();
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  clearBackgroundTasks();
});

describe('mounted task isolation lifecycle', () => {
  it.each(['related', 'uncertain'])('accepts another submission after a %s verdict', async verdict => {
    mocks.classify.mockResolvedValue(verdict);
    await mount();
    const accepted = vi.fn();
    context.submitUserInput!('follow-up', accepted);
    await tick();
    expect(context.state.taskIsolationChecking).toBe(false);
    expect(accepted).toHaveBeenCalledOnce();
    context.dispatch({ type: 'TURN_FINISHED', turnId: context.state.activeTurn!, outcome: 'completed' });
    await tick();
    context.submitUserInput!('second follow-up');
    await tick();
    expect(context.state.messages.at(-1)?.content).toBe('second follow-up');
    expect(context.state.submitSeq).toBe(2);
  });

  it('clears queued and running background work before handing off the isolated task', async () => {
    mocks.classify.mockResolvedValue('unrelated');
    await mount();
    startBackgroundTask('old completed goal', 'old data', async () => ({ goal: 'old completed goal', summary: 'old summary', success: true }), { maxBackground: 2 });
    await tick();
    let finish: ((result: { goal: string; summary: string; success: boolean }) => void) | undefined;
    let backgroundSignal: AbortSignal | undefined;
    startBackgroundTask('old running goal', 'old data', (_goal, _task, signal) => {
      backgroundSignal = signal;
      return new Promise(resolve => { finish = resolve; });
    }, { maxBackground: 2 });
    context.submitUserInput!('new task');
    await tick();
    expect(context.state.confirmPrompt?.taskIsolation).toBe(true);
    context.resolveTaskIsolation!('isolate');
    await tick();
    expect(context.state.sessionId).toBe('fresh-session');
    expect(backgroundSignal?.aborted).toBe(true);
    expect(countRunningBackgroundTasks()).toBe(0);
    expect(consumePendingInjections()).toEqual([]);
    finish!({ goal: 'old running goal', summary: 'late old result', success: true });
    await tick();
    expect(consumePendingInjections()).toEqual([]);
  });

  it.each(['CLEAR_CONTEXT', 'CLEAR_SESSION'] as const)('immediately aborts preflight on %s', async type => {
    let signal: AbortSignal | undefined;
    let finish: ((verdict: string) => void) | undefined;
    mocks.classify.mockImplementation((_config, _model, _messages, _input, currentSignal) => {
      signal = currentSignal;
      return new Promise(resolve => { finish = resolve; });
    });
    await mount();
    const accepted = vi.fn();
    context.submitUserInput!('stale draft', accepted);
    await tick();
    context.dispatch({ type });
    expect(signal?.aborted).toBe(true);
    finish!('related');
    await tick();
    expect(context.state.messages).toEqual([]);
    expect(context.state.confirmPrompt).toBeNull();
    expect(context.state.taskIsolationChecking).toBe(false);
    expect(accepted).not.toHaveBeenCalled();
  });

  it.each(['CLEAR_CONTEXT', 'CLEAR_SESSION'] as const)('rejects stale keep immediately after %s', async type => {
    mocks.classify.mockResolvedValue('unrelated');
    await mount();
    const accepted = vi.fn();
    context.submitUserInput!('stale draft', accepted);
    await tick();
    const resolve = context.resolveTaskIsolation!;
    context.dispatch({ type });
    resolve('keep');
    await tick();
    expect(context.state.messages).toEqual([]);
    expect(context.state.confirmPrompt).toBeNull();
    expect(accepted).not.toHaveBeenCalled();
  });
});
