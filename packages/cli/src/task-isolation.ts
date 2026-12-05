import type { AppState } from './context.js';
import {
  createSession,
  syncSessionMessages,
  writeSessionMeta,
  type Message,
  type Session,
} from '@shenlan/core';
import { isSlashCommand } from './slash-commands.js';
import { imageReferences } from './image-input.js';

export function canClassifyInput(input: string): boolean {
  return Boolean(input.trim()) && imageReferences(input).length === 0 && !isSlashCommand(input);
}

/** Decide whether an idle user submission needs task relevance preflight. */
export function shouldCheckTaskRelevance(state: Pick<AppState, 'messages' | 'phase' | 'goal'>, enabled: boolean, input: string): boolean {
  return enabled
    && state.phase === 'idle'
    && state.messages.some(message => message.role === 'user')
    && state.goal?.status !== 'active'
    && canClassifyInput(input);
}

export interface TaskRelevanceRequestSnapshot {
  sessionId: string;
  messages: AppState['messages'];
  controller: AbortController;
}

/** Reject late classifier results after cancellation or a session/context change. */
export function isCurrentTaskRelevanceRequest(
  pending: TaskRelevanceRequestSnapshot | null,
  request: TaskRelevanceRequestSnapshot,
  sessionId: string,
  messages: AppState['messages'],
): boolean {
  return pending === request
    && !request.controller.signal.aborted
    && request.sessionId === sessionId
    && request.messages === messages;
}

export interface TaskIsolationStorage {
  createSession: typeof createSession;
  syncSessionMessages: typeof syncSessionMessages;
  writeSessionMeta: typeof writeSessionMeta;
}

const sessionStorage: TaskIsolationStorage = { createSession, syncSessionMessages, writeSessionMeta };

/** Persist both sides before the caller switches the active session. */
export function persistIsolatedSession(
  previousSession: Session,
  messages: Message[],
  title: string,
  projectPath: string,
  storage: TaskIsolationStorage = sessionStorage,
): Session {
  const previousSnapshot: Session = { ...previousSession, messages: [...messages] };
  storage.syncSessionMessages(previousSnapshot.id, previousSnapshot.messages);
  storage.writeSessionMeta(previousSnapshot, { updatedAt: new Date().toISOString() });

  const freshSession = storage.createSession(title, projectPath);
  storage.syncSessionMessages(freshSession.id, freshSession.messages);
  storage.writeSessionMeta(freshSession);
  return freshSession;
}
