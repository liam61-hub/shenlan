import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink';
import type { Message, ShenlanConfig } from '@shenlan/core';
import type { AgentCallbacks } from '../repl.js';
import type { AppAction, AppState } from '../context.js';
import { baseState, makeTtyStream, TuiHarness } from './scrollback-harness.js';
import { reducer } from '../app.js';
import { invalidateActiveLoop, useAgentLoop } from '../hooks/useAgentLoop.js';
import { shellActivities } from '../shell-activity.js';

vi.mock('../repl.js', async importOriginal => ({
  ...await importOriginal<typeof import('../repl.js')>(), runAgentLoop: vi.fn(),
}));
import { runAgentLoop } from '../repl.js';

const config: ShenlanConfig = {
  model: { baseUrl: 'http://localhost', apiKey: '', model: 'test', maxTokens: 100 },
  permissions: { mode: 'bypassPermissions', allow: [], deny: [] }, skills: [], mcpServers: [],
};

function Runner({ state, dispatch, checkpoint = () => {}, runConfig = config }: {
  state: AppState;
  dispatch: React.Dispatch<AppAction>;
  checkpoint?: (messages: Message[]) => void;
  runConfig?: ShenlanConfig;
}) {
  useAgentLoop({ state, dispatch, config: runConfig, checkpoint });
  return null;
}

afterEach(() => { vi.clearAllMocks(); });

describe('tool lifecycle in live scrollback', () => {
  it('in verbose mode records starts and decisive results immediately, without waiting for another tool', async () => {
    let callbacks: AgentCallbacks | undefined;
    let release: (() => void) | undefined;
    vi.mocked(runAgentLoop).mockImplementation(async (_input, _config, _messages, cb) => {
      callbacks = cb;
      await new Promise<void>(resolve => { release = resolve; });
      return 'completed';
    });
    const verboseConfig: ShenlanConfig = { ...config, ui: { toolOutput: 'verbose' } };
    let state = baseState({ toolOutputMode: 'verbose' });
    const dispatch = (action: AppAction) => { state = reducer(state, action); };
    const app = render(<Runner state={state} dispatch={dispatch} runConfig={verboseConfig} />, {
      stdout: makeTtyStream('stdout'), stdin: makeTtyStream('stdin'), patchConsole: false, exitOnCtrlC: false,
    });
    try {
      state = baseState({ toolOutputMode: 'verbose', activeTurn: 1, submitSeq: 1, messages: [{ role: 'user', content: 'work' }] });
      app.rerender(<Runner state={state} dispatch={dispatch} runConfig={verboseConfig} />);
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      const cb = callbacks!;
      for (const [id, command, output, failed] of [
        ['test1', 'cargo test', 'test result: FAILED. 4 passed; 1 failed', true],
        ['test2', 'cargo test', 'test result: ok. 5 passed; 0 failed', false],
        ['commit', 'git commit -m fix', 'Scan passed\n[main f3714bc] test: cover try_files', false],
      ] as const) {
        const activities = shellActivities(command);
        cb.onToolStart(id, 'shell', command, command);
        cb.onShellActivity?.({ id, activities, phase: 'started' });
        expect(state.history.at(-1)?.content).toContain(`${command.startsWith('git') ? 'git commit' : command} started`);
        cb.onShellActivity?.({ id, activities, phase: 'finished', output, failed });
        if (failed) cb.onToolError(id, 'shell', output);
        else cb.onToolDone(id, 'shell', command, output);
        expect(state.history.at(-1)?.content).toContain(output.split('\n').at(-1));
      }
      cb.onToolStart('progress', 'task_progress', '');
      cb.onToolDone('progress', 'task_progress', '', 'Progress recorded: commit passed — S1');
      expect(state.history.at(-1)?.content).toContain('commit passed');

      const stdout = makeTtyStream('stdout');
      const chunks: Buffer[] = [];
      stdout.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      const terminal = render(<TuiHarness state={state} />, {
        stdout, stdin: makeTtyStream('stdin'), patchConsole: false, exitOnCtrlC: false,
      });
      terminal.unmount();
      const bytes = Buffer.concat(chunks).toString('utf8');
      expect(bytes).toContain('git commit started');
      expect(bytes).toContain('f3714bc');
      expect(bytes).toContain('cargo test failed');
      expect(bytes).toContain('5 passed');
      expect(bytes).not.toContain('\x1b[3J');
      expect(state.history.filter(item => item.content === 'cargo test started')).toHaveLength(2);
    } finally {
      release?.();
      app.unmount();
    }
  });

  it('in compact mode folds exploration live, flushes on boundaries, surfaces failures, and renders milestone + Bash cards', async () => {
    let callbacks: AgentCallbacks | undefined;
    let release: (() => void) | undefined;
    vi.mocked(runAgentLoop).mockImplementation(async (_input, _config, _messages, cb) => {
      callbacks = cb;
      await new Promise<void>(resolve => { release = resolve; });
      return 'completed';
    });
    let state = baseState({ toolOutputMode: 'compact' });
    const dispatch = (action: AppAction) => { state = reducer(state, action); };
    const app = render(<Runner state={state} dispatch={dispatch} />, {
      stdout: makeTtyStream('stdout'), stdin: makeTtyStream('stdin'), patchConsole: false, exitOnCtrlC: false,
    });
    try {
      state = baseState({ toolOutputMode: 'compact', activeTurn: 1, submitSeq: 1, messages: [{ role: 'user', content: 'work' }] });
      app.rerender(<Runner state={state} dispatch={dispatch} />);
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      const cb = callbacks!;

      // 1. Stage milestone renders prominently (no raw task_progress noise)
      cb.onToolStart('p1', 'task_progress', '');
      cb.onToolDone('p1', 'task_progress', '', 'Progress recorded: stage started — Investigate auth');
      expect(state.history).toHaveLength(1);
      expect(state.history[0]?.milestone).toMatchObject({ kind: 'stage', status: 'started', title: 'Investigate auth' });

      // 2. Consecutive read-only exploration stays in dynamic liveExploration, NOT flooding Static
      cb.onToolStart('r1', 'read', 'src/auth.ts');
      cb.onToolDone('r1', 'read', 'src/auth.ts', 'read auth.ts: 40 lines');
      cb.onToolStart('s1', 'search', 'verifyToken');
      cb.onToolDone('s1', 'search', 'verifyToken', 'src/auth.ts:10');
      cb.onToolStart('sh1', 'shell', 'git status', 'git status');
      cb.onToolDone('sh1', 'shell', 'git status', 'On branch master');
      expect(state.history).toHaveLength(1);
      expect(state.liveExploration).toMatchObject({ reads: 1, searches: 1, commands: 1 });

      // 3. Milestone shell command flushes exploration into 1 summary line, shows live Bash(...), and emits compact BashCard on finish
      const testActivities = shellActivities('cargo test');
      cb.onToolStart('test1', 'shell', 'cargo test', 'cargo test');
      expect(state.liveExploration).toBeNull();
      expect(state.history).toHaveLength(2);
      expect(state.history[1]?.exploration).toMatchObject({ reads: 1, searches: 1, commands: 1 });
      expect(state.toolStatuses.at(-1)).toMatchObject({ name: 'Bash', detail: 'cargo test', state: 'running' });

      cb.onShellActivity?.({ id: 'test1', activities: testActivities, phase: 'started' });
      // Compact mode does NOT spam a separate "started" row in Static
      expect(state.history).toHaveLength(2);
      cb.onShellActivity?.({ id: 'test1', activities: testActivities, phase: 'finished', output: 'test result: FAILED. 4 passed; 1 failed', failed: true });
      cb.onToolError('test1', 'shell', 'test result: FAILED. 4 passed; 1 failed');
      expect(state.history).toHaveLength(3);
      expect(state.history[2]?.bashCard).toMatchObject({ command: 'cargo test', outcome: 'failed' });
      expect(state.history[2]?.content).toContain('1 failed');

      // 4. Failed read-only shell command is NEVER hidden inside an exploration batch
      cb.onToolStart('sh2', 'shell', 'ls /nonexistent', 'ls /nonexistent');
      cb.onToolError('sh2', 'shell', 'ls: /nonexistent: No such file or directory');
      expect(state.history).toHaveLength(4);
      expect(state.history[3]?.bashCard).toMatchObject({ command: 'ls /nonexistent', outcome: 'failed' });

      // 5. Render to terminal bytes and check visual output + zero screen-clear sequences
      const stdout = makeTtyStream('stdout');
      const chunks: Buffer[] = [];
      stdout.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      const terminal = render(<TuiHarness state={state} />, {
        stdout, stdin: makeTtyStream('stdin'), patchConsole: false, exitOnCtrlC: false,
      });
      terminal.unmount();
      const bytes = Buffer.concat(chunks).toString('utf8');
      expect(bytes).toContain('Investigate auth');
      expect(bytes).toContain('Explored 1 file, 1 search, 1 command');
      expect(bytes).toContain('Bash');
      expect(bytes).toContain('cargo test');
      expect(bytes).toContain('No such file or directory');
      expect(bytes).not.toContain('cargo test started');
      expect(bytes).not.toContain('\x1b[3J');
    } finally {
      release?.();
      app.unmount();
    }
  });

  it('prioritizes active milestones and renders live exploration without clearing scrollback on tight terminals', () => {
    const state = baseState({
      phase: 'tools',
      todos: [
        { content: 'Analyze', status: 'completed', group: 'S1' },
        { content: 'Implement compact output', status: 'in_progress', group: 'S2' },
        { content: 'Verify', status: 'pending', group: 'S3' },
      ],
      liveExploration: {
        reads: 3,
        searches: 1,
        commands: 2,
        startedAt: Date.now() - 2000,
        currentAction: 'rg "TOOL_START"',
      },
      streamingTail: 'Line 1\nLine 2\nLine 3\nLine 4',
    });

    const stdout = makeTtyStream('stdout');
    stdout.columns = 80;
    stdout.rows = 12;
    const stdin = makeTtyStream('stdin');
    const chunks: Buffer[] = [];
    stdout.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    const terminal = render(<TuiHarness state={state} termHeight={12} termWidth={80} />, {
      stdout, stdin, patchConsole: false, exitOnCtrlC: false,
    });
    terminal.unmount();
    const bytes = Buffer.concat(chunks).toString('utf8');
    expect(bytes).toContain('S2');
    expect(bytes).toContain('Exploring');
    expect(bytes).not.toContain('\x1b[2J');
    expect(bytes).not.toContain('\x1b[3J');

    const switched = reducer(state, { type: 'SET_TOOL_OUTPUT_MODE', mode: 'verbose' });
    expect(switched.toolOutputMode).toBe('verbose');
  });

  it('inserts a blank line between tool process output and the following assistant reply', () => {
    const state = baseState({
      history: [
        { key: 'u1', role: 'user', content: '规划行程' },
        { key: 'a0', role: 'assistant', content: '先查一下天气。' },
        { key: 'e1', role: 'tool', content: '联网搜索 2 次 (11秒)', exploration: { reads: 0, searches: 0, commands: 0, web: 2, durationMs: 11000 } },
        { key: 'a1', role: 'assistant', content: '元旦杭州 3 天亲子行程' },
      ],
    });
    const stdout = makeTtyStream('stdout');
    const stdin = makeTtyStream('stdin');
    const chunks: Buffer[] = [];
    stdout.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    const terminal = render(<TuiHarness state={state} language="zh-CN" />, {
      stdout, stdin, patchConsole: false, exitOnCtrlC: false,
    });
    terminal.unmount();
    const text = Buffer.concat(chunks).toString('utf8').replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '');
    expect(text).toMatch(/联网搜索 2 次 \(11秒\)\r?\n\r?\n✦ 元旦杭州 3 天亲子行程/u);
  });
});

describe('interactive turn lifecycle', () => {
  it.each([false, true])('only checkpoints after the current loop returns (cleared=%s)', async cleared => {
    let completeResponse!: () => void;
    let release!: () => void;
    vi.mocked(runAgentLoop).mockImplementationOnce(async (_input, _config, messages, callbacks) => {
      completeResponse = () => {
        messages.push({ role: 'assistant', content: 'Final line' });
        callbacks.onToken('Final line');
        callbacks.onComplete();
      };
      await new Promise<void>(resolve => { release = resolve; });
      return 'completed';
    });
    let state = reducer(baseState(), { type: 'SUBMIT_INPUT', input: 'first' });
    state = reducer(state, { type: 'SUBMIT_INPUT', input: 'second' });
    const dispatched: AppAction[] = [];
    const dispatch = (action: AppAction) => {
      dispatched.push(action);
      state = reducer(state, action);
    };
    const checkpoint = vi.fn(() => expect(dispatched.some(action => action.type === 'TURN_FINISHED')).toBe(false));
    const app = render(<Runner state={state} dispatch={dispatch} checkpoint={checkpoint} />, {
      stdout: makeTtyStream('stdout'), stdin: makeTtyStream('stdin'), patchConsole: false, exitOnCtrlC: false,
    });
    try {
      await vi.waitFor(() => expect(completeResponse).toBeDefined());
      if (cleared) {
        invalidateActiveLoop();
        state = reducer(state, { type: 'CLEAR_SESSION', language: 'en' });
      }
      completeResponse();
      expect(checkpoint).not.toHaveBeenCalled();
      expect(dispatched.some(action => action.type === 'TURN_FINISHED')).toBe(false);
      release();
      if (cleared) {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(dispatched).toEqual([]);
        expect(state.messages).toEqual([]);
        expect(checkpoint).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(state.activeTurn).toBeNull());
        expect(checkpoint).toHaveBeenCalledWith([
          { role: 'user', content: 'first', submittedAt: expect.any(Number) },
          { role: 'assistant', content: 'Final line' },
        ]);
        expect(state.history.at(-1)?.content).toBe('Final line');
        expect(state.queue).toEqual(['second']);
        expect(state.queuePaused).toBe(false);
      }
    } finally {
      release?.();
      app.unmount();
    }
  });
});
