/**
 * useAgentLoop — agent 循环 hook
 *
 * Runs one agent loop for each active turn.
 * 通过 dispatch 更新流式输出、工具状态、确认提示等。
 */
import { useEffect, useRef } from 'react';
import { basename } from 'node:path';
import type { Dispatch } from 'react';
import { getTodos, getPlan, clearTodos, clearPlan, clearTaskProgress, abortAllBackgroundTasks, debugLog, notifyTaskEvent } from '@shenlan/core';
import type { RunMode } from '../mode.js';
import type { Message, ShenlanConfig, ToolOutputMode } from '@shenlan/core';
import type { AppAction, AppState } from '../context.js';
import { runAgentLoop } from '../repl.js';
import { getMode } from '../mode.js';
import type { ConfirmRequestInfo, TurnOutcome } from '../repl.js';
import type { FileChange } from '../file-change.js';
import { buildConfirmTitle, buildConfirmDetail, buildConfirmOptions, initialConfirmSelection } from '../confirm-options.js';
import { createQuestionPromptState } from '../question-prompt.js';
import { formatToolSummary } from '../tool-summary.js';
import { formatShellOutputChange } from '../shell-summary.js';
import { continuesToolGroup } from '../tool-group.js';
import { shellActivities, shellActivityLines, type ShellActivity } from '../shell-activity.js';
import {
  buildBashCard,
  classifyToolForDisplay,
  compactCommandTitle,
  parseTaskProgressResult,
  shortPathName,
  type LiveExplorationState,
  type ToolDisplayKind,
} from '../execution-output.js';
import { langOf } from '../i18n.js';
import { buildTaskNotificationPayload } from '../task-notifications.js';
import type { createLiveInputQueue } from '../live-input.js';
import type { createShellTaskMonitor } from '../shell-task-monitor.js';

interface ShellRunSummary {
  command: string;
  output: string;
  previousOutput: string | null;
  failed: boolean;
}

interface ToolRunGroup {
  name: string;
  detail: string;
  durationMs: number;
  runs: number;
  outcome: 'done' | 'error';
  summaries: string[];
}

function shellOutputLine(output: string): string {
  return output.split('\n').find(line => line.trim())?.trim() || '(no output)';
}

// Confirm resolve holder
let confirmResolver: ((value: string) => void) | null = null;

export function resolveConfirmResult(result: string) {
  if (confirmResolver) {
    const resolve = confirmResolver;
    confirmResolver = null;
    resolve(result);
  }
}

let activeAbortController: AbortController | null = null;

export function abortActiveLoop(): void {
  activeAbortController?.abort();
  if (activeAbortController) resolveConfirmResult('abort');
  abortAllBackgroundTasks();
}

export function invalidateActiveLoop(): void {
  const controller = activeAbortController;
  activeAbortController = null;
  controller?.abort();
  resolveConfirmResult('abort');
}

interface UseAgentLoopParams {
  state: AppState;
  dispatch: Dispatch<AppAction>;
  config: ShenlanConfig;
  checkpoint: (messages: Message[]) => void;
  projectPath?: string;
  liveInput?: ReturnType<typeof createLiveInputQueue>;
  shellTaskMonitor?: ReturnType<typeof createShellTaskMonitor>;
  onPlanModeChange?: (mode: RunMode) => void;
}

export function useAgentLoop({ state, dispatch, config, checkpoint, projectPath, liveInput, shellTaskMonitor, onPlanModeChange }: UseAgentLoopParams) {
  const turnId = state.activeTurn;
  const toolOutputModeRef = useRef<ToolOutputMode>(state.toolOutputMode ?? config.ui?.toolOutput ?? 'compact');
  toolOutputModeRef.current = state.toolOutputMode ?? config.ui?.toolOutput ?? 'compact';
  const languageRef = useRef(langOf(config.language));
  languageRef.current = langOf(config.language);

  useEffect(() => {
    if (turnId === null) return;

    const abortController = new AbortController();
    const turnStartedAt = Date.now();
    activeAbortController = abortController;
    if (state.turnStopping) abortController.abort();
    const isCurrent = () => activeAbortController === abortController;
    const isCompact = () => toolOutputModeRef.current !== 'verbose';
    const emit = (event: Extract<AppAction, { type: 'TURN_EVENT' }>['event']) => {
      if (isCurrent()) dispatch({ type: 'TURN_EVENT', turnId, event });
    };

    let pendingTokens = '';
    let responseText = '';
    let responseMessageIndex = state.messages.length;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let exploreBatch: LiveExplorationState | null = null;
    const flushExploration = () => {
      if (!exploreBatch) return;
      const batch = exploreBatch;
      exploreBatch = null;
      emit({ type: 'EXPLORATION_LIVE', exploration: null });
      if (batch.reads + batch.searches + batch.commands + (batch.web ?? 0) > 0) {
        emit({
          type: 'EXPLORATION_FLUSH',
          id: `explore-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          summary: {
            reads: batch.reads,
            searches: batch.searches,
            commands: batch.commands,
            ...(batch.web ? { web: batch.web } : {}),
            durationMs: Math.max(0, Date.now() - batch.startedAt),
            singleFile: batch.reads === 1 && batch.searches === 0 && batch.commands === 0 && !batch.web ? batch.singleFile : undefined,
          },
          language: languageRef.current,
        });
      }
    };
    const flushTokens = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
      if (pendingTokens) {
        if (pendingTokens.trim()) flushExploration();
        emit({ type: 'TOKEN', token: pendingTokens });
      }
      pendingTokens = '';
    };

    (async () => {
      const shellRuns: ShellRunSummary[] = [];
      const shellRunById = new Map<string, ShellRunSummary>();
      const activityRuns = new Map<string, { activities: ShellActivity[]; finished: boolean; command?: string; startedAt: number }>();
      const compactTools = new Map<string, { kind: ToolDisplayKind; command?: string; detail: string; startedAt: number }>();
      const recordActivity = (id: string, phase: 'started' | 'finished', output = '', failed = false) => {
        const run = activityRuns.get(id);
        if (!run || run.finished) return;
        if (isCompact()) {
          if (phase === 'started') return;
          run.finished = true;
          flushExploration();
          const command = run.command || run.activities.map(a => a.label).join(' && ');
          emit({
            type: 'BASH_CARD_RESULT',
            id: `${id}-bash`,
            card: buildBashCard({
              command,
              output,
              failed,
              durationMs: Math.max(0, Date.now() - run.startedAt),
              activities: run.activities,
              language: languageRef.current,
            }),
          });
          return;
        }
        if (phase === 'finished') run.finished = true;
        const result = shellActivityLines({ id, activities: run.activities, phase, output, failed });
        for (const [index, content] of result.lines.entries()) {
          emit({ type: 'TOOL_RESULT', id: `${id}-${phase}-${index}`, name: 'shell', detail: '', content, isError: result.failed });
        }
      };
      let lastShellRun: ShellRunSummary | null = null;
      let toolRunGroup: ToolRunGroup | null = null;
      const toolRunById = new Map<string, { group: ToolRunGroup; startedAt: number }>();
      const flushToolRunGroup = () => {
        if (!toolRunGroup) return;
        const group = toolRunGroup;
        toolRunGroup = null;
        emit({
          type: 'TOOL_GROUP_RESULT',
          id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: group.name,
          detail: group.detail,
          outcome: group.outcome,
          durationMs: group.durationMs,
          runs: group.runs,
          content: group.name === 'read' ? group.summaries.at(-1) || 'read: (no output)' : group.summaries.length > 1
            ? group.summaries.map((summary, index) => `${index + 1}. ${summary}`).join(' · ')
            : group.summaries[0] || `${group.name}: (no output)`,
        });
      };
      const flushShellSummaries = () => {
        const pending = shellRuns.splice(0);
        for (const [index, run] of pending.entries()) {
          const body = run.previousOutput === null
            ? shellOutputLine(run.output)
            : formatShellOutputChange(run.previousOutput, run.output);
          emit({
            type: 'TOOL_RESULT',
            id: `shell-summary-${index}`,
            name: 'shell',
            detail: run.command,
            content: run.failed ? `✖ shell ${run.command}: ${body}` : `shell ${run.command}: ${body}`,
            isError: run.failed,
          });
        }
      };
      let outcome: TurnOutcome;
      let errorMessage: string | undefined;
      try {
        outcome = await runAgentLoop(
          '', // Not used directly — last message is already in messages array
          config,
          state.messages,
          {
            takeLiveInputs: liveInput?.drain,
            takeShellTaskEvents: shellTaskMonitor?.drain,
            resolveDownloadChoice: shellTaskMonitor?.resolveDownloadChoice,
            authorizeDownloadStop: shellTaskMonitor?.authorizeDownloadStop,
            onBackgroundShellTask: shellTaskMonitor ? task => {
              if (isCurrent() && !abortController.signal.aborted) shellTaskMonitor.watch(task);
            } : undefined,
            shellTaskOwner: shellTaskMonitor?.owner,
            onLiveInput(input, submittedAt) {
              flushTokens();
              flushExploration();
              flushShellSummaries();
              flushToolRunGroup();
              emit({ type: 'LIVE_INPUT_DELIVERED', input, submittedAt });
            },
            onShellActivity(event) {
              if (!isCurrent()) return;
              flushTokens();
              if (!activityRuns.has(event.id)) {
                const tracked = compactTools.get(event.id);
                activityRuns.set(event.id, {
                  activities: event.activities,
                  finished: false,
                  command: tracked?.command,
                  startedAt: tracked?.startedAt ?? Date.now(),
                });
              }
              recordActivity(event.id, event.phase, event.output, event.failed);
            },
            onThinkingStart() {
              if (!isCurrent()) return;
              flushTokens();
              responseText = '';
              responseMessageIndex = state.messages.length;
              // 新一轮 LLM 请求：进入 thinking，显示 spinner
              emit({ type: 'THINKING_START' });
            },
            onToken(token: string) {
              if (!isCurrent() || abortController.signal.aborted) return;
              responseText += token;
              pendingTokens += token;
              flushTimer ??= setTimeout(flushTokens, 50);
            },
            onToolStart(id: string, name: string, detail: string, shellCommand?: string) {
              if (!isCurrent()) return;
              flushTokens();
              if (isCompact()) {
                flushShellSummaries();
                flushToolRunGroup();
                lastShellRun = null;
                const command = name === 'shell' ? (shellCommand ?? detail).trim() : undefined;
                const kind = classifyToolForDisplay(name, command);
                const startedAt = Date.now();
                compactTools.set(id, { kind, command, detail, startedAt });

                if (kind === 'explore') {
                  const actionLabel = name === 'read'
                    ? `read ${shortPathName(detail) || detail}`
                    : name === 'shell'
                      ? compactCommandTitle(command ?? detail)
                      : `${name} ${detail}`.trim();
                  if (!exploreBatch) {
                    exploreBatch = {
                      reads: 0,
                      searches: 0,
                      commands: 0,
                      startedAt,
                      currentAction: actionLabel,
                    };
                  } else {
                    exploreBatch.currentAction = actionLabel;
                  }
                  emit({ type: 'EXPLORATION_LIVE', exploration: { ...exploreBatch } });
                  return;
                }

                if (kind === 'meta-hidden') {
                  return;
                }

                flushExploration();

                if (kind === 'milestone-tool') {
                  return;
                }

                if (kind === 'bash') {
                  const cmd = command ?? detail.trim();
                  const activities = shellActivities(cmd);
                  if (activities.length) {
                    activityRuns.set(id, { activities, finished: false, command: cmd, startedAt });
                  }
                  emit({ type: 'TOOL_START', id, name: 'Bash', detail: compactCommandTitle(cmd) });
                  return;
                }

                emit({ type: 'TOOL_START', id, name, detail });
                return;
              }

              flushExploration();
              if (name === 'shell') {
                flushToolRunGroup();
                const command = (shellCommand ?? detail).trim();
                const activities = shellActivities(command);
                if (activities.length) {
                  flushShellSummaries();
                  lastShellRun = null;
                  activityRuns.set(id, { activities, finished: false, command, startedAt: Date.now() });
                  emit({ type: 'TOOL_START', id, name, detail });
                  return;
                }
                if (lastShellRun && lastShellRun.command !== command) flushShellSummaries();
                let summary = lastShellRun;
                if (!summary || summary.command !== command) {
                  summary = { command, output: '', previousOutput: null, failed: false };
                  shellRuns.push(summary);
                }
                lastShellRun = summary;
                shellRunById.set(id, summary);
              } else {
                flushShellSummaries();
                lastShellRun = null;
                const normalizedDetail = detail.trim();
                const groupable = !['write', 'edit', 'task_progress', 'shell_status', 'agent'].includes(name);
                if (!groupable) flushToolRunGroup();
                if (groupable && toolRunGroup && !continuesToolGroup(toolRunGroup, name, normalizedDetail)) {
                  flushToolRunGroup();
                }
                if (groupable && !toolRunGroup) {
                  toolRunGroup = {
                    name,
                    detail: normalizedDetail,
                    durationMs: 0,
                    runs: 0,
                    outcome: 'done',
                    summaries: [],
                  };
                }
                if (groupable && toolRunGroup) {
                  toolRunGroup.detail = normalizedDetail;
                  toolRunGroup.runs += 1;
                  toolRunById.set(id, { group: toolRunGroup, startedAt: Date.now() });
                }
              }
              emit({ type: 'TOOL_START', id, name, detail, grouped: toolRunById.has(id) });
            },
            onToolDone(id: string, name: string, detail: string, resultContent?: string, fileChange?: FileChange) {
              if (!isCurrent()) return;
              const compactTracked = compactTools.get(id);
              if (compactTracked) {
                compactTools.delete(id);
                const durationMs = Math.max(0, Date.now() - compactTracked.startedAt);
                if (compactTracked.kind === 'explore') {
                  if (!exploreBatch) {
                    exploreBatch = {
                      reads: 0,
                      searches: 0,
                      commands: 0,
                      startedAt: compactTracked.startedAt,
                      currentAction: '',
                    };
                  }
                  if (name === 'read') {
                    exploreBatch.reads += 1;
                    if (exploreBatch.reads === 1) exploreBatch.singleFile = shortPathName(detail || compactTracked.detail);
                  } else if (name === 'glob' || name === 'search') {
                    exploreBatch.searches += 1;
                  } else if (name === 'web_search' || name === 'web_fetch' || name === 'tavily_search') {
                    exploreBatch.web = (exploreBatch.web ?? 0) + 1;
                  } else if (name === 'shell') {
                    exploreBatch.commands += 1;
                  }
                  emit({ type: 'EXPLORATION_LIVE', exploration: { ...exploreBatch } });
                  return;
                }

                if (compactTracked.kind === 'meta-hidden') {
                  if (name === 'todo_write') {
                    const todos = getTodos();
                    emit({ type: 'TODOS', todos });
                    debugLog('Todo UI synchronized', {
                      totalCount: todos.length,
                      inProgressCount: todos.filter(todo => todo.status === 'in_progress').length,
                      pendingCount: todos.filter(todo => todo.status === 'pending').length,
                      completedCount: todos.filter(todo => todo.status === 'completed').length,
                    });
                  } else if (name === 'update_plan') {
                    emit({ type: 'PLAN', plan: getPlan() });
                  }
                  return;
                }

                if (compactTracked.kind === 'milestone-tool') {
                  const parsed = resultContent ? parseTaskProgressResult(resultContent) : null;
                  if (parsed) {
                    if (parsed.kind !== 'todo') {
                      emit({ type: 'MILESTONE_RECORD', id, milestone: parsed });
                    }
                  } else if (resultContent) {
                    emit({
                      type: 'TOOL_RESULT',
                      id,
                      name,
                      detail,
                      content: formatToolSummary(name, detail, resultContent, false),
                      isError: false,
                    });
                  }
                  return;
                }

                if (compactTracked.kind === 'bash') {
                  emit({ type: 'TOOL_DONE', id, name: 'Bash', detail: compactCommandTitle(compactTracked.command ?? detail), recordHistory: false });
                  const activityRun = activityRuns.get(id);
                  if (!activityRun?.finished) {
                    emit({
                      type: 'BASH_CARD_RESULT',
                      id: `${id}-bash`,
                      card: buildBashCard({
                        command: compactTracked.command ?? detail,
                        output: resultContent || '',
                        failed: false,
                        durationMs,
                        activities: activityRun?.activities,
                        language: languageRef.current,
                      }),
                    });
                  }
                  return;
                }

                if (compactTracked.kind === 'file-change') {
                  emit({ type: 'TOOL_DONE', id, name, detail, recordHistory: !fileChange });
                  if (resultContent || fileChange) {
                    emit({
                      type: 'TOOL_RESULT',
                      id,
                      name,
                      detail,
                      content: formatToolSummary(name, detail, resultContent || '', false),
                      isError: false,
                      fileChange,
                    });
                  }
                  return;
                }

                emit({ type: 'TOOL_DONE', id, name, detail, recordHistory: true });
                if (name === 'goal_complete') emit({ type: 'GOAL_COMPLETE' });
                if (resultContent && !activityRuns.has(id)) {
                  emit({
                    type: 'TOOL_RESULT',
                    id,
                    name,
                    detail,
                    content: formatToolSummary(name, detail, resultContent, false),
                    isError: false,
                    fileChange,
                  });
                }
                return;
              }

              const shellSummary = name === 'shell' ? shellRunById.get(id) : undefined;
              const toolRun = name !== 'shell' ? toolRunById.get(id) : undefined;
              const toolGroup = toolRun?.group;
              if (toolRun && toolGroup) {
                toolGroup.durationMs += Math.max(0, Date.now() - toolRun.startedAt);
                if (name === 'read') toolGroup.summaries.length = 0;
                if (resultContent) toolGroup.summaries.push(formatToolSummary(name, detail, resultContent, false));
              }
              if (shellSummary) {
                shellSummary.previousOutput = shellSummary.output || null;
                shellSummary.output = resultContent || '';
                shellSummary.failed = false;
              }
              emit({ type: 'TOOL_DONE', id, name, detail, recordHistory: name !== 'shell' && !toolGroup });
              // goal 模式：模型调用 goal_complete → 状态置 completed
              if (name === 'goal_complete') {
                emit({ type: 'GOAL_COMPLETE' });
              }
              // todo_write / update_plan：把核心层 session 状态同步到 UI 动态区
              if (name === 'todo_write') {
                const todos = getTodos();
                emit({ type: 'TODOS', todos });
                debugLog('Todo UI synchronized', {
                  totalCount: todos.length,
                  inProgressCount: todos.filter(todo => todo.status === 'in_progress').length,
                  pendingCount: todos.filter(todo => todo.status === 'pending').length,
                  completedCount: todos.filter(todo => todo.status === 'completed').length,
                });
              } else if (name === 'update_plan') {
                emit({ type: 'PLAN', plan: getPlan() });
              }
              if (resultContent && name !== 'shell' && !toolGroup && !activityRuns.has(id)) {
                emit({
                  type: 'TOOL_RESULT',
                  id,
                  name,
                  detail,
                  content: formatToolSummary(name, detail, resultContent, false),
                  isError: false,
                  fileChange,
                });
              }
            },
            onToolError(id: string, name: string, error: string) {
              if (!isCurrent()) return;
              const compactTracked = compactTools.get(id);
              if (compactTracked) {
                compactTools.delete(id);
                const durationMs = Math.max(0, Date.now() - compactTracked.startedAt);
                recordActivity(id, 'finished', error, true);
                if (compactTracked.kind === 'explore') {
                  flushExploration();
                  if (name === 'shell') {
                    emit({
                      type: 'BASH_CARD_RESULT',
                      id: `${id}-bash-err`,
                      card: buildBashCard({
                        command: compactTracked.command ?? compactTracked.detail,
                        output: error,
                        failed: true,
                        durationMs,
                        language: languageRef.current,
                      }),
                    });
                  } else {
                    emit({
                      type: 'TOOL_RESULT',
                      id,
                      name,
                      detail: compactTracked.detail,
                      content: formatToolSummary(name, compactTracked.detail, error, true),
                      isError: true,
                    });
                  }
                  return;
                }
                if (compactTracked.kind === 'bash') {
                  emit({ type: 'TOOL_DONE', id, name: 'Bash', detail: compactCommandTitle(compactTracked.command ?? compactTracked.detail), recordHistory: false });
                  const activityRun = activityRuns.get(id);
                  if (!activityRun?.finished) {
                    emit({
                      type: 'BASH_CARD_RESULT',
                      id: `${id}-bash-err`,
                      card: buildBashCard({
                        command: compactTracked.command ?? compactTracked.detail,
                        output: error,
                        failed: true,
                        durationMs,
                        activities: activityRun?.activities,
                        language: languageRef.current,
                      }),
                    });
                  }
                  return;
                }
                emit({ type: 'TOOL_DONE', id, name, detail: compactTracked.detail, recordHistory: false });
                if (!activityRuns.has(id)) {
                  emit({
                    type: 'TOOL_RESULT',
                    id,
                    name,
                    detail: compactTracked.detail,
                    content: formatToolSummary(name, compactTracked.detail, error, true),
                    isError: true,
                  });
                }
                return;
              }
              recordActivity(id, 'finished', error, true);
              const shellSummary = name === 'shell' ? shellRunById.get(id) : undefined;
              const toolRun = name !== 'shell' ? toolRunById.get(id) : undefined;
              const toolGroup = toolRun?.group;
              if (toolRun && toolGroup) {
                toolGroup.durationMs += Math.max(0, Date.now() - toolRun.startedAt);
                toolGroup.outcome = 'error';
                toolGroup.summaries.push(formatToolSummary(name, toolGroup.detail, error, false));
              }
              if (shellSummary) {
                shellSummary.previousOutput = shellSummary.output || null;
                shellSummary.output = error;
                shellSummary.failed = true;
              }
              // 错误对齐 Codex / Claude Code：工具失败不再以「错误」样式输出。
              // 只发 TOOL_DONE（绿色 ✔）+ 普通工具结果行，错误文本仍保留在对话
              // 消息中供模型判断；仅 API/agent 级致命错误走 onError 红色横幅。
              emit({ type: 'TOOL_DONE', id, name, detail: '', recordHistory: name !== 'shell' && !toolGroup });
              if (name === 'shell' || toolGroup || activityRuns.has(id)) return;
              emit({
                type: 'TOOL_RESULT',
                id,
                name,
                detail: '',
                content: formatToolSummary(name, '', error, false),
                isError: false,
              });
            },
            async onConfirm(info: ConfirmRequestInfo) {
              if (!isCurrent() || abortController.signal.aborted) return 'abort';
              flushTokens();
              flushExploration();
              const confirmTitle = buildConfirmTitle(info.kind, info.language);
              void notifyTaskEvent(config, buildTaskNotificationPayload({
                event: 'approval_required',
                source: 'interactive',
                lang: info.language,
                project: basename(projectPath || process.cwd()),
                actionLabel: confirmTitle,
              }));
              return new Promise<string>((resolve) => {
                confirmResolver = resolve;
                const kind = info.kind;
                const options = buildConfirmOptions(kind, {
                  paths: info.paths,
                  prefix: info.prefix,
                  family: info.commandGrant?.family,
                  canRemember: !!info.shellScope,
                  canRememberTarget: !!info.rememberMatcher,
                  argumentCount: info.shellScope?.argv.length,
                }, info.language);
                emit({
                  type: 'CONFIRM_PROMPT',
                  prompt: {
                    kind,
                    language: info.language,
                    title: confirmTitle,
                    detail: info.planDetails ?? buildConfirmDetail(kind, {
                      paths: info.paths,
                      command: info.kind === 'external' || info.kind === 'destructive' || info.kind === 'plan-mcp' ? info.description : info.command,
                      pattern: info.pattern,
                      downloadProgressPath: info.downloadProgressPath,
                    }, info.language),
                    toolName: info.toolName,
                    description: info.description,
                    options,
                    selected: initialConfirmSelection(kind, options),
                    feedbackMode: false,
                    feedbackText: '',
                    feedbackLabel: info.feedbackLabel,
                    shellScope: info.shellScope,
                    ...(kind === 'question' && info.questions
                      ? { questionState: createQuestionPromptState(info.questions) }
                      : {}),
                  },
                });
              });
            },
            onModel(model: string) {
              if (!isCurrent()) return;
              // 实际生效模型同步到 UI（底部状态行/顶部头部显示，sticky 路由优先）
              emit({ type: 'SET_MODEL', model });
            },
            onNotice(content: string) {
              if (!isCurrent()) return;
              flushTokens();
              flushExploration();
              emit({ type: 'ADD_SYSTEM_MSG', content });
            },
            onPlanModeChange(mode) {
              if (!isCurrent()) return;
              onPlanModeChange?.(mode);
            },
            onComplete() {},
            onError(error: Error) {
              errorMessage = error.message;
            },
          },
          abortController.signal,
          state.goal,
          projectPath,
          state.continuingTurn,
          state.sessionId,
          String(turnId),
        );
      } catch (error) {
        outcome = abortController.signal.aborted ? 'cancelled' : 'failed';
        errorMessage = (error as Error).message;
      }
      if (!isCurrent()) return;
      if (outcome !== 'completed') {
        for (const [id, run] of activityRuns) {
          if (!run.finished) recordActivity(id, 'finished', 'Execution stopped before a final result was received.', true);
        }
      }
      flushTokens();
      flushExploration();
      flushShellSummaries();
      flushToolRunGroup();
      // A cancelled provider request may never produce a final assistant
      // message. Save the exact text already shown so resume can replay it.
      if (outcome === 'cancelled' && responseText &&
        !state.messages.slice(responseMessageIndex).some(message => message.role === 'assistant')) {
        state.messages.push({ role: 'assistant', content: responseText });
      }
      if (getMode() !== 'plan') {
        clearTodos();
        clearPlan();
        clearTaskProgress();
      }
      try {
        checkpoint(state.messages);
      } catch (error) {
        outcome = 'failed';
        errorMessage = `Unable to save the session: ${(error as Error).message}`;
      }
      dispatch({ type: 'TURN_FINISHED', turnId, outcome, error: errorMessage });
      if (outcome === 'completed' || outcome === 'failed') {
        void notifyTaskEvent(config, buildTaskNotificationPayload({
          event: outcome,
          source: 'interactive',
          lang: languageRef.current,
          durationMs: Math.max(0, Date.now() - turnStartedAt),
          project: basename(projectPath || process.cwd()),
        }));
      }
    })();

    return () => {
      if (flushTimer) clearTimeout(flushTimer);
      if (isCurrent()) {
        activeAbortController = null;
        resolveConfirmResult('abort');
      }
      abortController.abort();
    };
  }, [turnId]);
}
