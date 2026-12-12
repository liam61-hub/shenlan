/**
 * 后台任务注册表（session 级）— 注册/完成流转/只消费一次/取消/并发上限
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fc from 'fast-check';
import {
  startBackgroundTask,
  consumePendingInjections,
  listRunningBackgroundTasks,
  abortAllBackgroundTasks,
  clearBackgroundTasks,
  setBackgroundRunner,
  setBackgroundListener,
  setAgentTaskListener,
  hasPendingInjections,
  listAgentTasks,
  trackAgentTask,
  updateAgentTaskProgress,
  cancelAgentTask,
} from '../background-tasks.js';
import type { AgentTaskEvent, BackgroundRunner, BackgroundEvent } from '../background-tasks.js';
import type { SubTaskResult } from '../tools/agent.js';

const okRunner: BackgroundRunner = () => Promise.resolve({ goal: 'g', summary: 's', success: true });

describe('后台任务注册表', () => {
  beforeEach(() => {
    clearBackgroundTasks();
    setBackgroundRunner(okRunner);
  });

  it('启动任务：立即返回 taskId，不阻塞（不 await 完成）', () => {
    const r = startBackgroundTask('探索定价', '查 Tavily 定价', undefined, { maxBackground: 3 });
    expect(r.taskId).toMatch(/^bg-/);
    expect(listRunningBackgroundTasks()).toHaveLength(1);
  });

  it('完成流转：runner resolve 后入待注入队列，running 列表清空', async () => {
    let resolveFn!: (v: { goal: string; summary: string; success: boolean }) => void;
    setBackgroundRunner(() => new Promise((res) => { resolveFn = res; }));
    startBackgroundTask('g', 't', undefined, { maxBackground: 3 });
    expect(listRunningBackgroundTasks()).toHaveLength(1);
    resolveFn({ goal: 'g', summary: '结论', success: true });
    await vi.waitFor(() => expect(listRunningBackgroundTasks()).toHaveLength(0));
    expect(consumePendingInjections()).toEqual([
      expect.objectContaining({ goal: 'g', summary: '结论', success: true }),
    ]);
  });

  it('只消费一次：第二次 consume 返回空', async () => {
    startBackgroundTask('g', 't', undefined, { maxBackground: 3 });
    await vi.waitFor(() => expect(listRunningBackgroundTasks()).toHaveLength(0));
    expect(consumePendingInjections()).toHaveLength(1);
    expect(consumePendingInjections()).toHaveLength(0);
  });

  it('并发上限：超过 maxBackground 抛错（含当前运行数），不排队', () => {
    setBackgroundRunner(() => new Promise(() => {})); // 永不完成
    startBackgroundTask('a', 't', undefined, { maxBackground: 2 });
    startBackgroundTask('b', 't', undefined, { maxBackground: 2 });
    expect(() => startBackgroundTask('c', 't', undefined, { maxBackground: 2 }))
      .toThrow(/2/);
  });

  it('abort：AbortSignal 传入 runner，abortAll 后任务终止', () => {
    let seenSignal: AbortSignal | undefined;
    setBackgroundRunner((_g, _t, signal) => new Promise((_, rej) => {
      seenSignal = signal;
      signal!.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    startBackgroundTask('g', 't', undefined, { maxBackground: 1 });
    abortAllBackgroundTasks();
    expect(seenSignal!.aborted).toBe(true);
  });

  it('runner 抛错：记为 failed 并注入失败摘要', async () => {
    setBackgroundRunner(() => Promise.reject(new Error('boom')));
    startBackgroundTask('g', 't', undefined, { maxBackground: 1 });
    await vi.waitFor(() => expect(listRunningBackgroundTasks()).toHaveLength(0));
    const [inj] = consumePendingInjections();
    expect(inj!.success).toBe(false);
  });

  it('clear：清空注册表与待注入队列', () => {
    startBackgroundTask('g', 't', undefined, { maxBackground: 1 });
    clearBackgroundTasks();
    expect(listRunningBackgroundTasks()).toHaveLength(0);
    expect(consumePendingInjections()).toHaveLength(0);
  });
});

describe('Agent task snapshots', () => {
  beforeEach(() => {
    setBackgroundListener(null);
    setAgentTaskListener(null);
    clearBackgroundTasks();
  });

  it('rolls back a synchronous launch failure without publishing a start event', () => {
    const events: BackgroundEvent[] = [];
    setBackgroundListener((event) => events.push(event));
    const error = new Error('launch failed');
    expect(() => startBackgroundTask('goal', 'task', () => { throw error; }, { maxBackground: 1 }))
      .toThrow(error);
    expect(listRunningBackgroundTasks()).toEqual([]);
    expect(events).toEqual([]);
    expect(listAgentTasks()).toEqual([]);
    expect(hasPendingInjections()).toBe(false);
  });

  it('tracks /agents results without consuming a background slot or queuing an injection', async () => {
    const result: SubTaskResult = { goal: 'parallel goal', summary: 'partial result', status: 'limit_stopped', success: false };
    const tracked = trackAgentTask(result.goal, 'original task', async () => result);
    expect(listRunningBackgroundTasks()).toEqual([]);
    const { taskId } = startBackgroundTask('auto goal', 'background instructions', okRunner, { maxBackground: 1, origin: 'auto' });
    expect(listAgentTasks()).toMatchObject([
      { taskId, origin: 'auto', task: 'background instructions', status: 'running' },
      { origin: 'agents', task: 'original task', status: 'running' },
    ]);
    expect(await tracked).toBe(result);
    expect(listAgentTasks()).toMatchObject([
      { taskId, status: 'done', summary: 's' },
      { origin: 'agents', status: 'failed', summary: 'partial result' },
    ]);
    expect(consumePendingInjections()).toEqual([{ taskId, goal: 'auto goal', task: 'background instructions', summary: 's', success: true }]);
  });

  it('publishes a clear event with the empty registry and queue already visible', async () => {
    const events: AgentTaskEvent[] = [];
    setAgentTaskListener((event) => {
      events.push(event);
      if (event.type === 'done') clearBackgroundTasks();
    });
    startBackgroundTask('goal', 'task', okRunner, { maxBackground: 1 });
    await Promise.resolve();
    expect(events.map(({ type }) => type)).toEqual(['start', 'done', 'clear']);
    expect(listAgentTasks()).toEqual([]);
    expect(hasPendingInjections()).toBe(false);
  });

  it('retains and queues a failed result when the background runner returns a cancelled result', async () => {
    const result: SubTaskResult = { goal: 'goal', summary: 'Aborted', status: 'cancelled', success: false };
    startBackgroundTask('goal', 'task', async () => result, { maxBackground: 1 });
    await Promise.resolve();
    expect(listAgentTasks()).toMatchObject([{ origin: 'background_agent', status: 'failed', summary: 'Aborted' }]);
    expect(consumePendingInjections()).toEqual([
      expect.objectContaining({ goal: 'goal', task: 'task', success: false, summary: 'Aborted' }),
    ]);
  });

  it('aborts foreground /agents tasks on clear while a background abort leaves them running', async () => {
    let seenSignal: AbortSignal | undefined;
    const result: SubTaskResult = { goal: 'foreground', summary: 'Aborted', status: 'cancelled', success: false };
    const tracked = trackAgentTask(result.goal, 'task', (signal) => new Promise((resolve) => {
      seenSignal = signal;
      signal.addEventListener('abort', () => resolve(result));
    }));
    abortAllBackgroundTasks();
    expect(seenSignal?.aborted).toBe(false);
    clearBackgroundTasks();
    expect(seenSignal?.aborted).toBe(true);
    expect(await tracked).toBe(result);
    expect(listAgentTasks()).toEqual([]);
    expect(hasPendingInjections()).toBe(false);
  });

  it('consumes every completion exactly once across varying drain boundaries', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 25 }), async (drainAfterCompletion) => {
      clearBackgroundTasks();
      const expected = [];
      const consumed = [];
      for (const [index, drain] of drainAfterCompletion.entries()) {
        expected.push(startBackgroundTask('goal', `task ${index}`, okRunner, { maxBackground: 1 }).taskId);
        await Promise.resolve();
        expect(hasPendingInjections()).toBe(true);
        if (drain) consumed.push(...consumePendingInjections());
      }
      consumed.push(...consumePendingInjections());
      expect(consumed.map(({ taskId }) => taskId)).toEqual(expected);
      expect(hasPendingInjections()).toBe(false);
    }));
  });

  it('keeps all running tasks and the newest 50 finished tasks', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 45, max: 66 }), async (completedCount) => {
      clearBackgroundTasks();
      const running = startBackgroundTask('running', 'task', () => new Promise(() => {}), { maxBackground: 1 });
      for (let index = 0; index < completedCount; index++) {
        const result: SubTaskResult = { goal: String(index), summary: 'summary', status: 'completed', success: true };
        await trackAgentTask(result.goal, 'task', async () => result);
      }
      const expected = Array.from({ length: Math.min(completedCount, 50) }, (_, index) => String(completedCount - 1 - index));
      expect(listAgentTasks().map(({ goal }) => goal)).toEqual([...expected, 'running']);
      expect(listAgentTasks().at(-1)?.taskId).toBe(running.taskId);
    }));
  });

  it('invalidates running tasks and any pending injections on clear', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 15 }), async (beforeClear) => {
      clearBackgroundTasks();
      const finishAfterClear: Array<() => void> = [];
      for (const before of beforeClear) {
        startBackgroundTask('goal', 'task', () => new Promise((resolve) => {
          const finish = () => resolve({ goal: 'goal', summary: 'summary', success: true });
          if (before) finish();
          else finishAfterClear.push(finish);
        }), { maxBackground: beforeClear.length });
      }
      await Promise.resolve();
      clearBackgroundTasks();
      finishAfterClear.forEach((finish) => finish());
      await Promise.resolve();
      expect(listAgentTasks()).toEqual([]);
      expect(consumePendingInjections()).toEqual([]);
    }));
  });

  it('keeps terminal status stable across repeated aborts and runner settlement', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (abortFirst, success) => {
      clearBackgroundTasks();
      let settle!: () => void;
      startBackgroundTask('goal', 'task', () => new Promise((resolve) => {
        settle = () => resolve({ goal: 'goal', summary: 'summary', success });
      }), { maxBackground: 1 });
      if (abortFirst) abortAllBackgroundTasks();
      settle();
      await Promise.resolve();
      const [terminal] = listAgentTasks();
      expect(terminal?.status).toBe(abortFirst || !success ? 'failed' : 'done');
      abortAllBackgroundTasks();
      abortAllBackgroundTasks();
      expect(listAgentTasks()).toEqual([terminal]);
      expect(consumePendingInjections()).toEqual([
        expect.objectContaining({
          success: success && !abortFirst,
          summary: abortFirst ? 'Aborted' : 'summary',
        }),
      ]);
    }));
  });
});

describe('后台任务事件监听（UI 驱动）', () => {
  beforeEach(() => {
    setAgentTaskListener(null);
    clearBackgroundTasks();
    setBackgroundRunner(okRunner);
    setBackgroundListener(null);
  });

  it('preserves the exact legacy event shape and emits only background task events', async () => {
    const events: BackgroundEvent[] = [];
    setBackgroundListener((ev) => { events.push(ev); });
    const { taskId } = startBackgroundTask('g1', 't', undefined, { maxBackground: 1 });
    const result: SubTaskResult = { goal: 'foreground', summary: 'summary', status: 'completed', success: true };
    await trackAgentTask(result.goal, 'task', async () => result);
    clearBackgroundTasks();
    expect(events).toEqual([
      { type: 'start', taskId, goal: 'g1' },
      { type: 'done', taskId, goal: 'g1', summary: 's', success: true },
    ]);
  });

  it('runner 失败触发 failed 事件', async () => {
    const events: BackgroundEvent[] = [];
    setBackgroundListener((ev) => { events.push(ev); });
    setBackgroundRunner(() => Promise.reject(new Error('boom')));
    startBackgroundTask('g2', 't', undefined, { maxBackground: 1 });
    await vi.waitFor(() => expect(events.some(e => e.type === 'failed')).toBe(true));
  });

  it('取消监听后不再收到事件', () => {
    const events: BackgroundEvent[] = [];
    setBackgroundListener((ev) => { events.push(ev); });
    setBackgroundListener(null);
    startBackgroundTask('g3', 't', undefined, { maxBackground: 1 });
    expect(events).toHaveLength(0);
  });

  it('tracks foreground agent origin, accumulates progress tokens, and cancels a single task by ID', async () => {
    const bgEvents: BackgroundEvent[] = [];
    const agentEvents: AgentTaskEvent[] = [];
    setBackgroundListener((ev) => bgEvents.push(ev));
    setAgentTaskListener((ev) => agentEvents.push(ev));

    let settleA!: (r: SubTaskResult) => void;
    let settleB!: (r: SubTaskResult) => void;
    const taskA = trackAgentTask('Explore A', 'inspect A', (signal, taskId) => {
      updateAgentTaskProgress(taskId, { tokensDelta: 1200, detail: 'read' });
      updateAgentTaskProgress(taskId, { tokensDelta: 300, detail: 'search' });
      return new Promise((resolve) => {
        settleA = resolve;
        signal.addEventListener('abort', () => resolve({ goal: 'Explore A', summary: 'Aborted', status: 'cancelled', success: false }));
      });
    }, 'agent');
    const taskB = trackAgentTask('Explore B', 'inspect B', () => new Promise((resolve) => {
      settleB = resolve;
    }), 'agent');

    expect(listRunningBackgroundTasks()).toEqual([]);
    expect(listAgentTasks()).toHaveLength(2);
    const snapA = listAgentTasks().find(t => t.goal === 'Explore A')!;
    expect(snapA).toMatchObject({ origin: 'agent', status: 'running', tokens: 1500, detail: 'search' });

    // abortAllBackgroundTasks leaves foreground 'agent' tasks running
    abortAllBackgroundTasks();
    expect(listAgentTasks().every(t => t.status === 'running')).toBe(true);

    // cancelAgentTask aborts only the targeted task
    expect(cancelAgentTask(snapA.taskId)).toBe(true);
    expect(cancelAgentTask('nonexistent')).toBe(false);
    expect(await taskA).toMatchObject({ status: 'cancelled', success: false });
    expect(listAgentTasks().find(t => t.goal === 'Explore B')?.status).toBe('running');

    settleB({ goal: 'Explore B', summary: 'done B', status: 'completed', success: true });
    expect(await taskB).toMatchObject({ status: 'completed', success: true });
    expect(cancelAgentTask(snapA.taskId)).toBe(false);
    expect(bgEvents).toEqual([]);
    expect(agentEvents.some(e => e.type === 'progress' && e.taskId === snapA.taskId)).toBe(true);
    expect(hasPendingInjections()).toBe(false);
  });
});
