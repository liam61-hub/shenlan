import React, { useContext } from 'react';
import { PassThrough } from 'node:stream';
import { render, type Instance } from 'ink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext, type AppContextType } from '../context.js';
import type { BackgroundShellOutcome, ShenlanConfig } from '@shenlan/core';
import { clearBackgroundTasks, consumePendingInjections, countRunningBackgroundTasks, startBackgroundTask } from '@shenlan/core';
import { App } from '../app.js';
import { useAgentLoop } from '../hooks/useAgentLoop.js';

const mocks = vi.hoisted(() => ({ classify: vi.fn(), pendingInputs: [] as string[] }));
vi.mock('../task-relevance.js', () => ({ classifyTaskRelevance: mocks.classify }));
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
vi.mock('../components/DynamicRegion.js', () => ({
  DynamicRegion: ({ pendingInputs = [] }: { pendingInputs?: readonly string[] }) => {
    mocks.pendingInputs = [...pendingInputs];
    return null;
  },
}));
vi.mock('../components/InputBox.js', () => ({
  InputBox: () => { context = useContext(AppContext); return null; },
}));

let context: AppContextType;
let app: Instance | undefined;
const config: ShenlanConfig = {
  model: { baseUrl: 'http://localhost', apiKey: 'fixture', model: 'fixture', maxTokens: 100 },
  permissions: { mode: 'auto', allow: [], deny: [] },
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
  mocks.pendingInputs = [];
  clearBackgroundTasks();
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  clearBackgroundTasks();
});

describe('mounted task isolation lifecycle', () => {
  it('submits immediately while idle without relevance classification', async () => {
    await mount();
    context.dispatch({ type: 'SET_INPUT', value: 'new request' });
    const accepted = vi.fn(() => context.dispatch({ type: 'SET_INPUT', value: '' }));

    context.submitUserInput!('new request', accepted);
    await tick();

    expect(accepted).toHaveBeenCalledOnce();
    expect(mocks.classify).not.toHaveBeenCalled();
    expect(context.state.taskIsolationChecking).toBe(false);
    expect(context.state.submitSeq).toBe(1);
    expect(context.state.messages.at(-1)?.content).toBe('new request');
    expect(context.state.inputValue).toBe('');
  });

  it('continues in the same session when a live classification finishes after the turn', async () => {
    await mount();
    const accepted = vi.fn();
    context.submitUserInput!('start a turn', accepted);
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(1));
    expect(mocks.classify).not.toHaveBeenCalled();
    expect(accepted).toHaveBeenCalledOnce();

    let finish!: (verdict: string) => void;
    mocks.classify.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    context.submitUserInput!('late follow-up');
    await vi.waitFor(() => expect(finish).toBeDefined());
    context.dispatch({ type: 'TURN_FINISHED', turnId: 1, outcome: 'completed' });
    await vi.waitFor(() => expect(context.state.activeTurn).toBeNull());

    finish('uncertain');
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(2));
    expect(context.state.sessionId).toBe('old-session');
    expect(context.state.continuingTurn).toBe(true);
    expect(context.state.messages.at(-1)?.content).toBe('start a turn');
    const liveInput = vi.mocked(useAgentLoop).mock.lastCall?.[0].liveInput;
    expect(liveInput?.drain()).toEqual(['late follow-up']);
    expect(liveInput?.drain()).toEqual([]);
  });

  it('continues an idle turn when a background task fails', async () => {
    await mount();
    startBackgroundTask('lookup', 'find the original data', async () => ({
      goal: 'lookup', success: false, summary: 'upstream unavailable',
    }), { maxBackground: 2, origin: 'auto' });
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(1));
    expect(context.state.continuingTurn).toBe(true);
    expect(consumePendingInjections()).toEqual([expect.objectContaining({
      task: 'find the original data', summary: 'upstream unavailable', success: false,
    })]);
  });

  it('wakes the idle session when its Shell job finishes without new user input', async () => {
    await mount();
    let finish!: (outcome: BackgroundShellOutcome) => void;
    const completion = new Promise<BackgroundShellOutcome>(resolve => { finish = resolve; });
    const monitor = vi.mocked(useAgentLoop).mock.lastCall?.[0].shellTaskMonitor;
    expect(monitor).toBeDefined();
    monitor!.watch({ id: 'bg-install', completion });
    finish({ id: 'bg-install', status: 'completed', exitCode: 0 });

    await vi.waitFor(() => expect(context.state.activeTurn).toBe(1));
    expect(context.state.continuingTurn).toBe(true);
    expect(context.state.messages.map(message => message.content)).toEqual(['old task']);
    expect(monitor!.drain()).toEqual([{ id: 'bg-install', status: 'completed', exitCode: 0 }]);
  });

  it('shows a finished Shell command immediately while model continuation is paused', async () => {
    await mount();
    let finish!: (outcome: BackgroundShellOutcome) => void;
    const completion = new Promise<BackgroundShellOutcome>(resolve => { finish = resolve; });
    const monitor = vi.mocked(useAgentLoop).mock.lastCall?.[0].shellTaskMonitor;
    monitor!.watch({ id: 'bg-paused', completion });
    context.dispatch({ type: 'STOP_TURN' });
    await vi.waitFor(() => expect(context.state.continuationPaused).toBe(true));

    finish({ id: 'bg-paused', status: 'failed', exitCode: 3 });
    await vi.waitFor(() => expect(context.state.history.some(item => item.role === 'system' && item.content.includes('bg-paused'))).toBe(true));
    expect(context.state.activeTurn).toBeNull();
    context.dispatch({ type: 'QUEUE_RESUME', language: 'en' });
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(1));
    expect(monitor!.drain()).toEqual([{ id: 'bg-paused', status: 'failed', exitCode: 3 }]);
  });

  it('pauses if an automatic continuation fails before its first request', async () => {
    await mount();
    startBackgroundTask('lookup', 'lookup', async () => ({
      goal: 'lookup', success: true, summary: 'findings',
    }), { maxBackground: 2 });
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(1));
    context.dispatch({ type: 'TURN_FINISHED', turnId: 1, outcome: 'failed' });
    await vi.waitFor(() => expect(context.state.activeTurn).toBeNull());
    expect(context.state.continuationPaused).toBe(true);

    context.dispatch({ type: 'QUEUE_RESUME', language: 'en' });
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(2));
    expect(consumePendingInjections()).toHaveLength(1);
  });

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

  it('interrupts an active turn and immediately starts pending live follow-up on sendNowInput', async () => {
    let finish!: (verdict: string) => void;
    mocks.classify.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await mount();
    context.submitUserInput!('first turn');
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(1));

    context.submitUserInput!('urgent follow-up');
    await vi.waitFor(() => expect(finish).toBeDefined());
    await vi.waitFor(() => expect(mocks.pendingInputs).toEqual(['urgent follow-up']));

    const abort = vi.fn();
    context.sendNowInput!(undefined, undefined, abort);
    expect(abort).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(context.state.sendNowPending).toBe(true));
    expect(context.state.queue).toEqual(['urgent follow-up']);

    context.dispatch({ type: 'TURN_FINISHED', turnId: 1, outcome: 'cancelled', error: 'Interrupted' });
    await vi.waitFor(() => expect(context.state.activeTurn).toBe(2));
    expect(context.state.messages.at(-1)?.content).toBe('urgent follow-up');
    expect(context.state.queue).toEqual([]);
  });

});
