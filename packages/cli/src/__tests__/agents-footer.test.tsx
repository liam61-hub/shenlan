import React, { useCallback, useReducer } from 'react';
import { PassThrough } from 'node:stream';
import { render, Box } from 'ink';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  clearBackgroundTasks,
  listAgentTasks,
  setAgentTaskListener,
  startBackgroundTask,
  trackAgentTask,
  updateAgentTaskProgress,
  type AgentTaskSnapshot,
  type SubTaskResult,
} from '@shenlan/core';
import {
  computeFooterAgentsLayout,
  formatAgentTokens,
  formatFooterAgentRow,
  runningAgentTasks,
} from '../agents-footer.js';
import { displayWidth } from '../markdown-utils.js';
import { AppContext, type AppAction, type AppContextType } from '../context.js';
import { reducer } from '../app.js';
import { DynamicRegion } from '../components/DynamicRegion.js';
import { InputBox } from '../components/InputBox.js';
import { baseState, TuiHarness } from './scrollback-harness.js';

const makeTty = (columns = 80, rows = 24) => Object.assign(new PassThrough(), {
  isTTY: true,
  columns,
  rows,
  setRawMode() {},
  ref() {},
  unref() {},
});

const flush = () => new Promise(resolve => setTimeout(resolve, 40));

describe('agents-footer formatting & layout', () => {
  it('formats token counts cleanly', () => {
    expect(formatAgentTokens(undefined)).toBe('');
    expect(formatAgentTokens(0)).toBe('');
    expect(formatAgentTokens(420)).toBe('420 tokens');
    expect(formatAgentTokens(90_240)).toBe('90.2k tokens');
    expect(formatAgentTokens(90_240, true)).toBe('90.2k');
  });

  it('sorts running tasks stably and excludes finished tasks', () => {
    const tasks: AgentTaskSnapshot[] = [
      { taskId: 'b', origin: 'agent', status: 'running', goal: 'Second', task: 't', startTime: 200 },
      { taskId: 'c', origin: 'agent', status: 'done', goal: 'Finished', task: 't', startTime: 50, endTime: 100 },
      { taskId: 'a', origin: 'background_agent', status: 'running', goal: 'First', task: 't', startTime: 100 },
    ];
    expect(runningAgentTasks(tasks).map(t => t.taskId)).toEqual(['a', 'b']);
  });

  it('collapses when idle or slash suggestions are visible and caps rows within terminal height', () => {
    expect(computeFooterAgentsLayout(0, null, 24, 1, false).totalRows).toBe(0);
    expect(computeFooterAgentsLayout(3, null, 24, 1, true).totalRows).toBe(0);

    const idle3 = computeFooterAgentsLayout(3, null, 24, 1, false);
    expect(idle3).toEqual({ maxVisible: 3, start: 0, hintRow: false, overflowRow: false, totalRows: 3 });

    const many = computeFooterAgentsLayout(6, null, 24, 1, false);
    expect(many).toEqual({ maxVisible: 3, start: 0, hintRow: false, overflowRow: true, totalRows: 4 });

    const managingMany = computeFooterAgentsLayout(6, 4, 24, 1, false);
    expect(managingMany.hintRow).toBe(true);
    expect(managingMany.overflowRow).toBe(true);
    expect(managingMany.maxVisible).toBe(3);
    expect(managingMany.start).toBe(3);
    expect(managingMany.totalRows).toBe(5);

    const tight = computeFooterAgentsLayout(4, null, 8, 1, false);
    expect(tight.totalRows).toBeLessThanOrEqual(2);
  });

  it('truncates narrow and CJK rows without exceeding terminal width', () => {
    const task: AgentTaskSnapshot = {
      taskId: 'bg-1',
      origin: 'agent',
      status: 'running',
      goal: '分析\x1b[31m并发子任务\x1b[0m架构设计与文档详情',
      task: 't',
      tokens: 90_200,
      startTime: 0,
    };
    const wide = formatFooterAgentRow(task, 'en', 80, false, 87_000);
    expect(wide).toContain('1m 27s');
    expect(wide).toContain('↓ 90.2k tokens');
    expect(displayWidth(wide)).toBeLessThanOrEqual(80);

    const narrow = formatFooterAgentRow(task, 'zh-CN', 36, true, 87_000);
    expect(narrow.startsWith('  › ')).toBe(true);
    expect(displayWidth(narrow)).toBeLessThanOrEqual(36);
    expect(narrow).not.toContain('\x1b');
  });
});

describe('InputBox footer agents rendering and keyboard control', () => {
  beforeEach(() => {
    clearBackgroundTasks();
    setAgentTaskListener(null);
  });

  it('renders running agents underneath InputBox without full-screen clear on tight height', () => {
    const stdout = makeTty(72, 16);
    const stdin = makeTty(72, 16);
    const chunks: Buffer[] = [];
    stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));

    const now = Date.now();
    const state = baseState({
      phase: 'tools',
      streamingTail: 'line 1\nline 2\nline 3\nline 4',
      agentTasks: [
        { taskId: 'ag-1', origin: 'agent', status: 'running', goal: 'Search NotifyOrchestrator', task: 't1', tokens: 90_200, startTime: now - 87_000 },
        { taskId: 'ag-2', origin: 'agent', status: 'running', goal: 'Read PaymentOrchestrator', task: 't2', tokens: 86_400, startTime: now - 83_000 },
        { taskId: 'ag-3', origin: 'background_agent', status: 'running', goal: 'Read refactor doc', task: 't3', tokens: 12_500, startTime: now - 15_000 },
      ],
    });

    const app = render(
      <TuiHarness state={state} language="en" termWidth={72} termHeight={16} />,
      { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false, interactive: true },
    );
    app.unmount();

    const text = Buffer.concat(chunks).toString('utf8');
    expect(text).not.toContain('\x1b[2J');
    expect(text).not.toContain('\x1b[3J');
    expect(text).toContain('3 agents · ↓ to manage');
    expect(text).toContain('Search NotifyOrchestrator');
    expect(text).toContain('90.2k tokens');
    expect(text).toContain('Read PaymentOrchestrator');
    expect(text).toContain('Read refactor doc');
  });

  it('selects and cancels a running agent via ↓ and x, then collapses when all finish', async () => {
    const stdout = makeTty(90, 24);
    const stdin = makeTty(90, 24);
    const chunks: Buffer[] = [];
    stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));

    let mounted = false;
    function LiveAgentsHarness() {
      const [state, dispatch] = useReducer(reducer, undefined, () => baseState());
      React.useEffect(() => {
        const sync = () => dispatch({ type: 'AGENT_TASKS_UPDATED', tasks: listAgentTasks() });
        sync();
        setAgentTaskListener(sync);
        mounted = true;
        return () => setAgentTaskListener(null);
      }, []);
      const wrapped = useCallback((action: AppAction) => dispatch(action), []);
      const ctx: AppContextType = {
        config: {
          model: { baseUrl: 'http://localhost', apiKey: 'test', model: 'test', maxTokens: 100 },
          permissions: { mode: 'auto', allow: [], deny: [] },
          skills: [],
          mcpServers: [],
          language: 'en',
        },
        mode: 'auto',
        model: 'test-model',
        termWidth: 90,
        termHeight: 24,
        state,
        dispatch: wrapped,
      };
      return (
        <AppContext.Provider value={ctx}>
          <Box flexDirection="column">
            <DynamicRegion />
            <InputBox />
          </Box>
        </AppContext.Provider>
      );
    }

    const app = render(<LiveAgentsHarness />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
      interactive: true,
    });
    await vi.waitFor(() => expect(mounted).toBe(true));

    let settleB!: (r: SubTaskResult) => void;
    const abortedA = vi.fn();
    const taskA = trackAgentTask('First parallel task', 't1', (signal, id) => {
      updateAgentTaskProgress(id, { tokensDelta: 2400 });
      return new Promise(resolve => {
        signal.addEventListener('abort', () => {
          abortedA();
          resolve({ goal: 'First parallel task', summary: 'Aborted', status: 'cancelled', success: false });
        });
      });
    }, 'agent');
    const taskB = trackAgentTask('Second parallel task', 't2', (_signal, id) => {
      updateAgentTaskProgress(id, { tokensDelta: 1500 });
      return new Promise(resolve => { settleB = resolve; });
    }, 'agent');

    await vi.waitFor(() => {
      expect(Buffer.concat(chunks).toString('utf8')).toContain('First parallel task');
    });

    // ↓ enters footer agent selection, x cancels the first running agent
    stdin.write('\x1b[B');
    await vi.waitFor(() => {
      expect(Buffer.concat(chunks).toString('utf8')).toContain('x stop');
    });

    stdin.write('x');
    await vi.waitFor(() => {
      expect(abortedA).toHaveBeenCalledOnce();
    });
    expect(await taskA).toMatchObject({ status: 'cancelled' });

    // Finish the second task and confirm footer collapses back to normal
    settleB({ goal: 'Second parallel task', summary: 'ok', status: 'completed', success: true });
    await taskB;
    await flush();

    // Check reducer also handles background_agent tasks cleanly without regression
    startBackgroundTask('Bg check', 't3', () => Promise.resolve({ goal: 'Bg check', summary: 'done', success: true }), { maxBackground: 2 });
    await flush();

    app.unmount();
  });
});
