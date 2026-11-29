import { describe, expect, it, vi } from 'vitest';
import type { AppState } from '../context.js';
import { isCurrentTaskRelevanceRequest, persistIsolatedSession, shouldCheckTaskRelevance, type TaskIsolationStorage } from '../task-isolation.js';
import type { Message, Session } from '@shenlan/core';

function state(partial: Partial<AppState> = {}): AppState {
  return {
    history: [],
    messages: [{ role: 'user', content: 'previous task' }],
    phase: 'idle',
    streamingTail: '',
    streamFenceOpen: false,
    pendingBlock: null,
    toolStatuses: [],
    bgTasks: [],
    todos: [],
    plan: [],
    confirmPrompt: null,
    slashSuggestions: null,
    inputHistory: [],
    inputValue: '',
    error: null,
    notice: null,
    model: 'deepseek-v4-flash',
    sessionId: 'test-session',
    submitSeq: 0,
    activeTurn: null,
    turnStopping: false,
    queue: [],
    queuePaused: false,
    compactRequest: null,
    exitRequested: false,
    staticEpoch: 0,
    goal: null,
    ...partial,
  } as AppState;
}

describe('task relevance preflight eligibility', () => {
  it('checks only enabled idle submissions after a prior user turn', () => {
    expect(shouldCheckTaskRelevance(state(), true, 'new task')).toBe(true);
    expect(shouldCheckTaskRelevance(state(), false, 'new task')).toBe(false);
    expect(shouldCheckTaskRelevance(state({ messages: [] }), true, 'first task')).toBe(false);
  });

  it.each(['thinking', 'streaming', 'tools', 'confirming', 'diff'] as const)(
    'skips submissions during %s', phase => {
      expect(shouldCheckTaskRelevance(state({ phase }), true, 'new task')).toBe(false);
    },
  );

  it('skips slash commands and active goals', () => {
    expect(shouldCheckTaskRelevance(state(), true, '/clear')).toBe(false);
    expect(shouldCheckTaskRelevance(state({ goal: { text: 'goal', status: 'active' } }), true, 'new task')).toBe(false);
  });

  it('does not skip a paused goal', () => {
    expect(shouldCheckTaskRelevance(state({ goal: { text: 'goal', status: 'paused' } }), true, 'new task')).toBe(true);
  });

  it('releases the input lock when a related task is submitted', async () => {
    const { reducer } = await import('../app.js');
    const checking = reducer(state({ submitSeq: 2 }), { type: 'TASK_ISOLATION_CHECKING' });
    expect(checking.taskIsolationChecking).toBe(true);

    const submitted = reducer(checking, { type: 'SUBMIT_INPUT', input: 'related follow-up' });
    expect(submitted.taskIsolationChecking).toBe(false);
    expect(submitted.phase).toBe('thinking');
    expect(submitted.submitSeq).toBe(3);
    expect(submitted.messages.at(-1)).toMatchObject({ role: 'user', content: 'related follow-up' });
  });

  it('retains the original native scrollback while replacing model context', async () => {
    const { reducer } = await import('../app.js');
    const current = state({
      history: [{ key: 'old', role: 'user', content: 'old task' }],
      messages: [{ role: 'user', content: 'old task' }],
      sessionId: 'old-session',
      submitSeq: 3,
      staticEpoch: 2,
      todos: [{ content: 'old todo', status: 'pending' }],
      plan: [{ step: 'old plan', status: 'pending' }],
      confirmPrompt: { kind: 'external', title: 'prompt', detail: [], toolName: 'task-isolation', description: '', options: [], selected: 0, feedbackMode: false, feedbackText: '', taskIsolation: true },
      phase: 'confirming',
    });
    const reset = reducer(current, { type: 'TASK_ISOLATION_SWITCH', sessionId: 'new-session', notice: 'Resume old-session' });
    expect(reset.messages).toEqual([]);
    expect(reset.history.map(item => item.content)).toContain('Resume old-session');
    expect(reset.sessionId).toBe('new-session');
    expect(reset.staticEpoch).toBe(2);
    expect(reset.todos).toEqual([]);
    expect(reset.plan).toEqual([]);
    expect(reset.goal).toBeNull();
  });
});

describe('task relevance request freshness', () => {
  it('ignores stale, cancelled, and replaced requests', () => {
    const messages = state().messages;
    const controller = new AbortController();
    const request = { sessionId: 'session-a', messages, controller };
    expect(isCurrentTaskRelevanceRequest(request, request, 'session-a', messages)).toBe(true);
    expect(isCurrentTaskRelevanceRequest(null, request, 'session-a', messages)).toBe(false);
    expect(isCurrentTaskRelevanceRequest(request, request, 'session-b', messages)).toBe(false);
    expect(isCurrentTaskRelevanceRequest(request, request, 'session-a', [...messages])).toBe(false);
    controller.abort();
    expect(isCurrentTaskRelevanceRequest(request, request, 'session-a', messages)).toBe(false);
  });
});

describe('isolated session persistence', () => {
  it.each(['old-checkpoint', 'old-metadata', 'new-checkpoint', 'new-metadata'] as const)(
    'does not return a session handoff when %s fails', failurePoint => {
      const previous: Session = { id: 'old-session', createdAt: new Date(0), messages: [], projectPath: '/project' };
      const fresh: Session = { id: 'new-session', createdAt: new Date(1), messages: [], projectPath: '/project' };
      const messages: Message[] = [{ role: 'user', content: 'previous task' }];
      const storage: TaskIsolationStorage = {
        createSession: vi.fn(() => fresh),
        syncSessionMessages: vi.fn(sessionId => {
          if ((failurePoint === 'old-checkpoint' && sessionId === previous.id)
            || (failurePoint === 'new-checkpoint' && sessionId === fresh.id)) throw new Error('disk failure');
        }),
        writeSessionMeta: vi.fn(session => {
          if ((failurePoint === 'old-metadata' && session.id === previous.id)
            || (failurePoint === 'new-metadata' && session.id === fresh.id)) throw new Error('disk failure');
        }),
      };

      expect(() => persistIsolatedSession(previous, messages, 'new task', '/project', storage)).toThrow('disk failure');
      expect(previous.messages).toEqual([]);
      expect(storage.createSession).toHaveBeenCalledTimes(failurePoint.startsWith('new-') ? 1 : 0);
    },
  );
});
