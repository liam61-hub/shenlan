import { randomBytes } from 'node:crypto';
import type { SubTaskResult, SubTaskStatus } from './tools/agent.js';

type BackgroundResult = Pick<SubTaskResult, 'goal' | 'summary' | 'success'> & { status?: SubTaskStatus };

export type BackgroundRunner = (
  goal: string,
  task: string,
  signal: AbortSignal,
  taskId: string,
) => Promise<BackgroundResult>;

export type AgentTaskOrigin = 'auto' | 'background_agent' | 'agents' | 'agent';

export interface AgentTaskSnapshot {
  taskId: string;
  goal: string;
  task: string;
  origin: AgentTaskOrigin;
  status: 'running' | 'done' | 'failed';
  summary?: string;
  detail?: string;
  tokens?: number;
  startTime: number;
  endTime?: number;
}

interface AgentTaskRecord {
  snapshot: AgentTaskSnapshot;
  controller: AbortController;
}

export interface BackgroundInjection {
  taskId: string;
  goal: string;
  task: string;
  summary: string;
  success: boolean;
}

export interface BackgroundEvent {
  type: 'start' | 'done' | 'failed';
  taskId: string;
  goal: string;
  summary?: string;
  success?: boolean;
}

export type AgentTaskEvent =
  | { type: 'clear' }
  | { type: 'start'; taskId: string; goal: string; origin: AgentTaskOrigin }
  | { type: 'progress'; taskId: string; tokens?: number; detail?: string }
  | { type: 'done' | 'failed'; taskId: string; goal: string; origin: AgentTaskOrigin; summary: string; success: boolean };

type BackgroundListener = (ev: BackgroundEvent) => void;
type AgentTaskListener = (ev: AgentTaskEvent) => void;

const MAX_FINISHED_TASKS = 50;
const tasks = new Map<string, AgentTaskRecord>();
const finishedIds: string[] = [];
let taskEpoch = 0;
let pendingInjections: BackgroundInjection[] = [];
let runner: BackgroundRunner | null = null;
let backgroundListener: BackgroundListener | null = null;
let agentTaskListener: AgentTaskListener | null = null;

export function setBackgroundRunner(r: BackgroundRunner): void {
  runner = r;
}

export function setBackgroundListener(l: BackgroundListener | null): void {
  backgroundListener = l;
}

export function setAgentTaskListener(l: AgentTaskListener | null): void {
  agentTaskListener = l;
}

function isForegroundOrigin(origin: AgentTaskOrigin): boolean {
  return origin === 'agents' || origin === 'agent';
}

function emit(ev: AgentTaskEvent): void {
  if (ev.type !== 'clear' && ev.type !== 'progress' && !isForegroundOrigin(ev.origin) && backgroundListener) {
    const { origin: _origin, ...backgroundEvent } = ev;
    const record = tasks.get(ev.taskId);
    try {
      backgroundListener(backgroundEvent);
    } catch { /* Observers cannot interrupt task state changes. */ }
    if (tasks.get(ev.taskId) !== record) return;
  }
  try {
    agentTaskListener?.(ev);
  } catch { /* Observers cannot interrupt task state changes. */ }
}

export function listAgentTasks(): AgentTaskSnapshot[] {
  return [...tasks.values()]
    .reverse()
    .map(({ snapshot }) => ({ ...snapshot }))
    .sort((a, b) => b.startTime - a.startTime);
}

function isRunningBackgroundTask({ snapshot }: AgentTaskRecord): boolean {
  return !isForegroundOrigin(snapshot.origin) && snapshot.status === 'running';
}

export function listRunningBackgroundTasks(): Array<{ taskId: string; goal: string; startTime: number }> {
  return [...tasks.values()]
    .filter(isRunningBackgroundTask)
    .map(({ snapshot: { taskId, goal, startTime } }) => ({ taskId, goal, startTime }))
    .sort((a, b) => a.startTime - b.startTime);
}

export function countRunningBackgroundTasks(): number {
  let count = 0;
  for (const task of tasks.values()) if (isRunningBackgroundTask(task)) count++;
  return count;
}

function createTask(goal: string, task: string, origin: AgentTaskOrigin): AgentTaskRecord {
  const prefix = origin === 'agents' ? 'agent' : 'bg';
  let taskId: string;
  do {
    taskId = `${prefix}-${randomBytes(4).toString('hex')}`;
  } while (tasks.has(taskId));
  const record: AgentTaskRecord = {
    snapshot: { taskId, goal, task, origin, status: 'running', startTime: Date.now() },
    controller: new AbortController(),
  };
  tasks.set(taskId, record);
  return record;
}

function emitStart({ snapshot: { taskId, goal, origin } }: AgentTaskRecord): void {
  emit({ type: 'start', taskId, goal, origin });
}

/** Starts background work immediately and queues its result on completion. */
export function startBackgroundTask(
  goal: string,
  task: string,
  r: BackgroundRunner | undefined,
  opts: { maxBackground: number; origin?: Exclude<AgentTaskOrigin, 'agents'> },
): { taskId: string } {
  const running = countRunningBackgroundTasks();
  if (running >= opts.maxBackground) {
    throw new Error(
      `background task limit reached: ${running} running (max ${opts.maxBackground}), retry later or use agent tool instead`,
    );
  }
  const run = r ?? runner ?? (() => Promise.resolve({ goal, summary: 'background runner not set', success: false }));
  const record = createTask(goal, task, opts.origin ?? 'background_agent');
  const { taskId } = record.snapshot;
  let result: Promise<BackgroundResult>;
  try {
    result = run(goal, task, record.controller.signal, taskId);
  } catch (error) {
    if (tasks.get(taskId) === record) tasks.delete(taskId);
    throw error;
  }
  if (tasks.get(taskId) === record) emitStart(record);
  void result.then(
    (value) => finish(record, value),
    () => finish(record, { goal, success: false, summary: 'background task error' }),
  );
  return { taskId };
}

/** Observes a foreground /agents or agent tool task while preserving the caller's result. */
export async function trackAgentTask(
  goal: string,
  task: string,
  run: (signal: AbortSignal, taskId: string) => Promise<SubTaskResult>,
  origin: Extract<AgentTaskOrigin, 'agents' | 'agent'> = 'agents',
): Promise<SubTaskResult> {
  const record = createTask(goal, task, origin);
  const { taskId } = record.snapshot;
  emitStart(record);
  try {
    const result = await run(record.controller.signal, taskId);
    finish(record, result);
    return result;
  } catch (error) {
    finish(record, { goal, success: false, summary: 'agent task error' });
    throw error;
  }
}

/** Updates token usage and current activity detail for a running agent task. */
export function updateAgentTaskProgress(
  taskId: string,
  patch: { tokensDelta?: number; detail?: string },
): void {
  const record = tasks.get(taskId);
  if (!record || record.snapshot.status !== 'running') return;
  let changed = false;
  if (typeof patch.tokensDelta === 'number' && Number.isFinite(patch.tokensDelta) && patch.tokensDelta > 0) {
    record.snapshot.tokens = (record.snapshot.tokens ?? 0) + patch.tokensDelta;
    changed = true;
  }
  if (patch.detail !== undefined && patch.detail !== record.snapshot.detail) {
    record.snapshot.detail = patch.detail;
    changed = true;
  }
  if (changed) {
    emit({ type: 'progress', taskId, tokens: record.snapshot.tokens, detail: record.snapshot.detail });
  }
}

/** Requests cancellation for any running agent task by ID. */
export function cancelAgentTask(taskId: string): boolean {
  const record = tasks.get(taskId);
  if (!record || record.snapshot.status !== 'running') return false;
  record.controller.abort();
  return true;
}

function finish(record: AgentTaskRecord, result: BackgroundResult): void {
  const { snapshot, controller } = record;
  const { taskId, goal, task, origin } = snapshot;
  if (tasks.get(taskId) !== record || snapshot.status !== 'running') return;
  const cancelled = controller.signal.aborted || result.status === 'cancelled';
  const success = result.success && !cancelled;
  const summary = controller.signal.aborted && result.status !== 'cancelled' ? 'Aborted' : result.summary;
  const status = success ? 'done' : 'failed';
  snapshot.status = status;
  snapshot.summary = summary;
  snapshot.endTime = Date.now();

  finishedIds.push(taskId);
  const oldest = finishedIds.length > MAX_FINISHED_TASKS ? finishedIds.shift() : undefined;
  if (oldest !== undefined) tasks.delete(oldest);

  if (!isForegroundOrigin(origin)) {
    pendingInjections.push({ taskId, goal, task, summary, success });
  }
  emit({ type: status, taskId, goal, origin, summary, success });
}

export function hasPendingInjections(): boolean {
  return pendingInjections.length > 0;
}

/** Callers can discard delayed display updates from a previous context. */
export function getAgentTaskEpoch(): number {
  return taskEpoch;
}

/** Drains the result queue so every queued result is delivered once. */
export function consumePendingInjections(): BackgroundInjection[] {
  const out = pendingInjections;
  pendingInjections = [];
  return out;
}

export function abortAllBackgroundTasks(): void {
  for (const record of [...tasks.values()]) {
    if (isRunningBackgroundTask(record)) record.controller.abort();
  }
}

export function clearBackgroundTasks(): void {
  taskEpoch++;
  const records = [...tasks.values()];
  tasks.clear();
  finishedIds.length = 0;
  pendingInjections = [];
  for (const { snapshot, controller } of records) {
    if (snapshot.status === 'running') controller.abort();
  }
  emit({ type: 'clear' });
}
