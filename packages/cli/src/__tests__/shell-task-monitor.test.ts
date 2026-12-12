import type { BackgroundShellOutcome } from '@shenlan/core';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShellTaskMonitor } from '../shell-task-monitor.js';

function backgroundTask(id: string) {
  let resolve!: (outcome: BackgroundShellOutcome) => void;
  const completion = new Promise<BackgroundShellOutcome>(finish => { resolve = finish; });
  return {
    task: { id, completion },
    finish(status: BackgroundShellOutcome['status']) {
      resolve({ id, status, exitCode: status === 'completed' ? 0 : null });
      return completion;
    },
  };
}

describe('session background Shell monitor', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('queues checks at two and six minutes and delivers a terminal outcome once', async () => {
    const onChange = vi.fn();
    const monitor = createShellTaskMonitor(onChange);
    const command = backgroundTask('bg-check');
    monitor.watch(command.task);
    monitor.watch(command.task);

    await vi.advanceTimersByTimeAsync(119_999);
    expect(monitor.hasPending()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(monitor.drain()).toEqual([{ id: command.task.id, status: 'running' }]);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(monitor.drain()).toEqual([{ id: command.task.id, status: 'running' }]);

    await command.finish('completed');
    expect(monitor.drain()).toEqual([{ id: command.task.id, status: 'completed', exitCode: 0 }]);
    await vi.runAllTimersAsync();
    expect(monitor.drain()).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('supersedes an unread status check when its command exits', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-failed');
    monitor.watch(command.task);
    await vi.advanceTimersByTimeAsync(120_000);
    await command.finish('failed');
    expect(monitor.drain()).toEqual([{ id: command.task.id, status: 'failed', exitCode: null }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('raises a slow transfer once, permits cancellation only for its explicit selection, and stops at exit', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-download');
    const progress = { state: 'slow', observedBytes: 5_000_000, expectedBytes: null, bytesPerSecond: 22_000 } as const;
    const readProgress = vi.fn(async () => progress);
    monitor.watch({ ...command.task, download: { readProgress } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(monitor.drain()).toEqual([{
      id: command.task.id, status: 'running', progress, attention: true,
    }]);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'manual-choice-1')).toBe(true);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'manual-choice-1')).toBe(false);
    expect(await monitor.authorizeDownloadStop(command.task.id, command.task.id)).toBe('allow');
    expect(await monitor.authorizeDownloadStop(command.task.id, command.task.id)).toBe('deny');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(monitor.drain()).toEqual([]);
    await command.finish('completed');
    const checks = readProgress.mock.calls.length;
    await vi.runAllTimersAsync();
    expect(readProgress).toHaveBeenCalledTimes(checks);
    expect(monitor.drain()).toEqual([{ id: command.task.id, status: 'completed', exitCode: 0 }]);
  });

  it('retracts an unread slow prompt after recovery and reports a later stall as a new episode', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-recovers');
    const samples = [
      { state: 'slow', observedBytes: 100, expectedBytes: 1000, bytesPerSecond: 1 },
      { state: 'downloading', observedBytes: 200, expectedBytes: 1000, bytesPerSecond: 10_000 },
      { state: 'downloading', observedBytes: 200, expectedBytes: 1000, bytesPerSecond: 10_000 },
      { state: 'downloading', observedBytes: 200, expectedBytes: 1000, bytesPerSecond: 10_000 },
      { state: 'stalled', observedBytes: 200, expectedBytes: 1000, bytesPerSecond: null },
    ] as const;
    let index = 0;
    monitor.watch({ ...command.task, download: { readProgress: async () => samples[Math.min(index++, 4)]! } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(monitor.drain()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(monitor.drain()).toEqual([]);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'stale-choice')).toBe(false);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(monitor.drain()).toEqual([{
      id: command.task.id, status: 'running', progress: samples[4], attention: true,
    }]);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'manual-choice-2')).toBe(true);
    expect(await monitor.authorizeDownloadStop(command.task.id, 'bg-other')).toBe('deny');
    expect(await monitor.authorizeDownloadStop(command.task.id, command.task.id)).toBe('allow');
    monitor.clear();
  });

  it('keeps the download stop guard while a task runs beyond the retention period', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-long-download');
    const progress = { state: 'slow', observedBytes: 50, expectedBytes: 1000, bytesPerSecond: 1 } as const;
    monitor.watch({ ...command.task, download: { readProgress: async () => progress } });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 30_000);

    expect(await monitor.authorizeDownloadStop(command.task.id)).toBe('deny');
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'late-choice')).toBe(true);
    expect(await monitor.authorizeDownloadStop(command.task.id, command.task.id)).toBe('allow');

    monitor.clear();
    await command.finish('killed');
  });

  it('revokes a slow prompt and stop grant when progress sampling becomes unavailable', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-invalid-download');
    const progress = { state: 'slow', observedBytes: 50, expectedBytes: 1000, bytesPerSecond: 1 } as const;
    const readProgress = vi.fn().mockResolvedValueOnce(progress).mockRejectedValueOnce(new Error('path changed'));
    monitor.watch({ ...command.task, download: { readProgress } });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.drain()).toEqual([{ id: command.task.id, status: 'running', progress, attention: true }]);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'choice-before-error')).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(monitor.drain()).toEqual([]);
    expect(await monitor.authorizeDownloadStop(command.task.id, command.task.id)).toBe('deny');

    monitor.clear();
    await command.finish('killed');
  });

  it('rechecks progress before honoring a manual stop after the file becomes unavailable', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-invalid-before-stop');
    const progress = { state: 'slow', observedBytes: 50, expectedBytes: 1000, bytesPerSecond: 1 } as const;
    const readProgress = vi.fn().mockResolvedValueOnce(progress).mockResolvedValueOnce({
      state: 'unknown', observedBytes: null, expectedBytes: null, bytesPerSecond: null,
    });
    monitor.watch({ ...command.task, download: { readProgress } });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'stale-file-choice')).toBe(true);

    expect(await monitor.authorizeDownloadStop(command.task.id, command.task.id)).toBe('deny');
    expect(readProgress).toHaveBeenCalledTimes(2);
    expect(await monitor.authorizeDownloadStop(command.task.id, command.task.id)).toBe('deny');

    monitor.clear();
    await command.finish('killed');
  });

  it('denies a deferred stop check after the session is cleared', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-cleared-during-stop-check');
    const slow = { state: 'slow', observedBytes: 50, expectedBytes: 1000, bytesPerSecond: 1 } as const;
    let finishRefresh!: (progress: typeof slow) => void;
    const readProgress = vi.fn()
      .mockResolvedValueOnce(slow)
      .mockImplementationOnce(() => new Promise<typeof slow>(resolve => { finishRefresh = resolve; }));
    monitor.watch({ ...command.task, download: { readProgress } });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'before-clear')).toBe(true);

    const decision = monitor.authorizeDownloadStop(command.task.id, command.task.id);
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    monitor.clear();
    finishRefresh(slow);
    expect(await decision).toBe('deny');

    await command.finish('killed');
  });

  it('denies a deferred stop check after a task ID is registered to a new task', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const oldTask = backgroundTask('bg-replaced-during-stop-check');
    const newTask = backgroundTask(oldTask.task.id);
    const slow = { state: 'slow', observedBytes: 50, expectedBytes: 1000, bytesPerSecond: 1 } as const;
    let finishRefresh!: (progress: typeof slow) => void;
    const oldReadProgress = vi.fn()
      .mockResolvedValueOnce(slow)
      .mockImplementationOnce(() => new Promise<typeof slow>(resolve => { finishRefresh = resolve; }));
    monitor.watch({ ...oldTask.task, download: { readProgress: oldReadProgress } });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.resolveDownloadChoice(oldTask.task.id, 'manual', 'before-replace')).toBe(true);

    const decision = monitor.authorizeDownloadStop(oldTask.task.id, oldTask.task.id);
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    monitor.clear();
    monitor.watch({ ...newTask.task, download: { readProgress: async () => slow } });
    finishRefresh(slow);
    expect(await decision).toBe('deny');

    monitor.clear();
    await oldTask.finish('killed');
    await newTask.finish('killed');
  });

  it('does not let an in-flight stop check consume a newer user choice', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-choice-changed-during-stop-check');
    const slow = { state: 'slow', observedBytes: 50, expectedBytes: 1000, bytesPerSecond: 1 } as const;
    let finishRefresh!: (progress: typeof slow) => void;
    const readProgress = vi.fn()
      .mockResolvedValueOnce(slow)
      .mockImplementationOnce(() => new Promise<typeof slow>(resolve => { finishRefresh = resolve; }));
    monitor.watch({ ...command.task, download: { readProgress } });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'first-choice')).toBe(true);

    const decision = monitor.authorizeDownloadStop(command.task.id, command.task.id);
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    expect(monitor.resolveDownloadChoice(command.task.id, 'continue', 'newer-choice')).toBe(true);
    finishRefresh(slow);
    expect(await decision).toBe('deny');

    monitor.clear();
    await command.finish('killed');
  });

  it('denies a deferred stop check after the task exits', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const command = backgroundTask('bg-exited-during-stop-check');
    const slow = { state: 'slow', observedBytes: 50, expectedBytes: 1000, bytesPerSecond: 1 } as const;
    let finishRefresh!: (progress: typeof slow) => void;
    const readProgress = vi.fn()
      .mockResolvedValueOnce(slow)
      .mockImplementationOnce(() => new Promise<typeof slow>(resolve => { finishRefresh = resolve; }));
    monitor.watch({ ...command.task, download: { readProgress } });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.resolveDownloadChoice(command.task.id, 'manual', 'before-exit')).toBe(true);

    const decision = monitor.authorizeDownloadStop(command.task.id, command.task.id);
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    await command.finish('completed');
    finishRefresh(slow);
    expect(await decision).toBe('deny');

    monitor.clear();
  });

  it('drops queued checks and ignores old process completions after clearing the session', async () => {
    const monitor = createShellTaskMonitor(() => {});
    const stale = backgroundTask('bg-same');
    monitor.watch(stale.task);
    const owner = monitor.owner();
    await vi.advanceTimersByTimeAsync(120_000);
    monitor.clear();
    expect(monitor.owner()).not.toBe(owner);
    expect(monitor.hasPending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    const current = backgroundTask('bg-same');
    monitor.watch(current.task);
    await stale.finish('completed');
    expect(monitor.drain()).toEqual([]);
    await current.finish('killed');
    expect(monitor.drain()).toEqual([{ id: current.task.id, status: 'killed', exitCode: null }]);
  });

  it('reports each task outcome once across duplicate watches', async () => {
    await fc.assert(fc.asyncProperty(fc.string(), fc.constantFrom('completed', 'failed', 'killed'), async (id, status) => {
      const monitor = createShellTaskMonitor(() => {});
      const command = backgroundTask(id);
      monitor.watch(command.task);
      await command.finish(status);
      expect(monitor.drain()).toEqual([expect.objectContaining({ id, status })]);
      monitor.watch(command.task);
      await command.task.completion;
      expect(monitor.drain()).toEqual([]);
      monitor.clear();
    }));
  });

  it('coalesces unread checks when the session stays busy for any duration', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 120_000, max: 720_000 }), async duration => {
      const monitor = createShellTaskMonitor(() => {});
      const command = backgroundTask('bg-busy');
      monitor.watch(command.task);
      await vi.advanceTimersByTimeAsync(duration);
      expect(monitor.drain()).toEqual([{ id: command.task.id, status: 'running' }]);
      monitor.clear();
    }));
  });

  it('keeps outcomes in the session that registered each task', async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.string(), { minLength: 2, maxLength: 5 }), async ids => {
      const monitors = ids.map(() => createShellTaskMonitor(() => {}));
      const commands = ids.map(backgroundTask);
      monitors.forEach((monitor, index) => monitor.watch(commands[index]!.task));
      for (const command of commands.slice().reverse()) await command.finish('completed');
      expect(monitors.map(monitor => monitor.drain())).toEqual(ids.map(id => [{ id, status: 'completed', exitCode: 0 }]));
    }));
  });
});
