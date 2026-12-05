import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { createLiveInputQueue } from '../live-input.js';
import type { TaskRelevance } from '../task-relevance.js';

function deferred() {
  let resolve!: (value: TaskRelevance) => void;
  const promise = new Promise<TaskRelevance>(done => { resolve = done; });
  return { promise, resolve };
}

describe('live input queue', () => {
  it('delivers every related or uncertain submission in FIFO order, including duplicates', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.tuple(fc.string(), fc.constantFrom('related' as const, 'uncertain' as const)),
        { minLength: 1, maxLength: 25 }),
      async entries => {
        let changes = 0;
        let finish!: () => void;
        const ready = new Promise<void>(resolve => { finish = resolve; });
        const queue = createLiveInputQueue(() => { if (++changes === entries.length * 2) finish(); });
        for (const [input, verdict] of entries) queue.submit(input, async () => verdict, () => false, vi.fn());
        const inputs = entries.map(([input]) => input);
        expect(queue.preview()).toEqual(inputs);
        await ready;
        expect(queue.preview()).toEqual(inputs);
        expect(queue.drain()).toEqual(inputs);
        expect(queue.preview()).toEqual([]);
        expect(queue.drain()).toEqual([]);
      },
    ));
  });

  it('classifies one at a time and drains related and uncertain input once in order', async () => {
    const first = deferred();
    const second = deferred();
    const classify = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const changed = vi.fn();
    const queue = createLiveInputQueue(changed);
    queue.submit('first', classify, () => false, vi.fn());
    queue.submit('second', classify, () => false, vi.fn());
    expect(classify).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(queue.preview()).toEqual(['first', 'second']);
    first.resolve('related');
    await vi.waitFor(() => expect(classify).toHaveBeenCalledTimes(2));
    expect(queue.preview()).toEqual(['first', 'second']);
    second.resolve('uncertain');
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(4));
    expect(queue.drain()).toEqual(['first', 'second']);
    expect(queue.drain()).toEqual([]);
  });

  it('dispatches unrelated work and queues the original input when launch fails', async () => {
    const queue = createLiveInputQueue(vi.fn());
    const classify = async () => 'unrelated' as const;
    const fallback = vi.fn();
    queue.submit('starts', classify, () => true, fallback);
    queue.submit('at capacity', classify, () => false, fallback);
    queue.submit('cannot start', classify, () => { throw new Error('start failed'); }, fallback);
    await vi.waitFor(() => expect(fallback.mock.calls).toEqual([['at capacity'], ['cannot start']]));
    expect(queue.preview()).toEqual([]);
    expect(queue.drain()).toEqual([]);
  });

  it('drops the preview when stopping and returns both kinds of unsent input once', async () => {
    const stale = deferred();
    const next = vi.fn(() => stale.promise);
    const queue = createLiveInputQueue(vi.fn());
    queue.submit('ready', async () => 'related', () => false, vi.fn());
    queue.submit('pending', next, () => false, vi.fn());
    await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
    expect(queue.preview()).toEqual(['ready', 'pending']);
    expect(queue.stop()).toEqual(['ready', 'pending']);
    expect(queue.preview()).toEqual([]);
    stale.resolve('related');
    await stale.promise;
    expect(queue.stop()).toEqual([]);
  });

  it('invalidates the current and queued inputs when the context is cleared', async () => {
    const stale = deferred();
    const changed = vi.fn();
    const queue = createLiveInputQueue(changed);
    const launch = vi.fn();
    const classify = vi.fn(() => stale.promise);
    queue.submit('old', classify, launch, vi.fn());
    queue.submit('old queued', classify, launch, vi.fn());
    queue.clear();
    expect(queue.preview()).toEqual([]);
    queue.submit('new', async () => 'related', launch, vi.fn());
    stale.resolve('unrelated');
    await vi.waitFor(() => expect(queue.hasReady()).toBe(true));
    expect(queue.preview()).toEqual(['new']);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(queue.drain()).toEqual(['new']);
    expect(launch).not.toHaveBeenCalled();
  });
});
