/**
 * App — 主组件，useReducer 管理全局状态
 */
import { Box, Static, useApp } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { useReducer, useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { AppContext, isManagementPanelOpen, securityMenuLength, type KeysPanelState } from './context.js';
import type {
  AppState, AppAction, AppContextType,
  HistoryItem,
  SlashSuggestions,
  SystemMessageKind,
} from './context.js';
import { mcpMenuFor } from './context.js';
import { SLASH_COMMANDS } from './slash-commands.js';
import type { Lang, Message, ShenlanConfig, Session, ToolOutputMode } from '@shenlan/core';
import { appendToJsonl, syncSessionMessages, debugLog, setAgentTaskListener, messageTextOf, clearTodos, clearPlan, clearBackgroundTasks, hasPendingInjections, listAgentTasks } from '@shenlan/core';
import {
  buildBashCard,
  classifyToolForDisplay,
  formatExplorationSummary,
  parseTaskProgressResult,
  shortPathName,
  type ExplorationSummary,
} from './execution-output.js';
import { DynamicRegion } from './components/DynamicRegion.js';
import { InputBox } from './components/InputBox.js';
import { invalidateActiveLoop, resolveConfirmResult, useAgentLoop } from './hooks/useAgentLoop.js';
import { compactContext, resetCompressionState, resetStop, clearSessionApprovals, launchLiveBackgroundTask } from './repl.js';
import {
  clearPlanHandoff, cycleMode, getApprovedPlan,
  getMode, implementationMode, modeLabel, modeRevision, planScopeIsCurrent, setMode,
} from './mode.js';
import { buildFrozenItems } from './frozen-items.js';
import { splitTranscript } from './stream-blocks.js';
import type { RunMode } from './mode.js';
import { initialModelSelection } from './commands/model.js';
import { buildKeyProviders } from './keys.js';
import { formatShellOutputChange } from './shell-summary.js';
import { shellActivities, shellActivityLines } from './shell-activity.js';
import { formatTokens } from './render.js';
import { KEYS_UI, QUEUE_UI, REPL_UI } from './i18n.js';
import { canClassifyInput } from './task-isolation.js';
import { classifyTaskRelevance } from './task-relevance.js';
import { createLiveInputQueue } from './live-input.js';
import { createShellTaskMonitor, isShellTaskMessage } from './shell-task-monitor.js';
import { getEffectiveModel, resetSessionSticky } from './router.js';
import { langOf } from './i18n.js';

let systemMessageSequence = 0;

interface AppProps {
  config: ShenlanConfig;
  model: string;
  version: string;
  termWidth: number;
  termHeight: number;
  initialMessages: Array<import('@shenlan/core').Message>;
  session: Session;
  /** 首次引导：无任何 provider key 时挂载后自动打开 /keys 面板（可 Esc 跳过） */
  onboarding?: boolean;
}

export function App({ config, model, version, termWidth, termHeight, initialMessages, session, onboarding }: AppProps) {
  const initialToolOutput: ToolOutputMode = config.ui?.toolOutput ?? 'compact';
  const initialState: AppState = {
    history: initialMessages.length > 0
      ? messagesToHistory(initialMessages, { toolOutput: initialToolOutput, language: langOf(config.language) })
      : [],
    messages: initialMessages,
    phase: 'idle',
    streamingTail: '',
    streamPosition: 'start',
    toolStatuses: [],
    bgTasks: [],
    footerAgentIndex: null,
    toolOutputs: new Map(),
    toolOutputMode: initialToolOutput,
    liveExploration: null,
    currentMilestone: null,
    todos: [],
    plan: [],
    confirmPrompt: null,
    mcpPanel: null,
    skillsPanel: null,
    modelPanel: null,
    keysPanel: null,
    securityPanel: null,
    configPanel: null,
    onboarding: null,
    goal: extractGoalFromMessages(initialMessages),
    slashSuggestions: null,
    inputHistory: [],
    inputValue: '',
    error: null,
    notice: null,
    model,
    sessionId: session.id,
    submitSeq: 0,
    activeTurn: null,
    turnStopping: false,
    sendNowPending: false,
    queue: [],
    queuePaused: false,
    compactRequest: null,
    exitRequested: false,
    staticEpoch: 0,
  };

  const [state, dispatch] = useReducer(reducer, initialState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const activeSessionRef = useRef(session);
  const [, setLiveRevision] = useState(0);
  const [liveInput] = useState(() => createLiveInputQueue(() => setLiveRevision(n => n + 1)));
  const languageRef = useRef(langOf(config.language));
  languageRef.current = langOf(config.language);
  const [shellTaskMonitor] = useState(() => createShellTaskMonitor(event => {
    if (event.status === 'running') setLiveRevision(n => n + 1);
    else dispatch({ type: 'ADD_SYSTEM_MSG', content: REPL_UI[languageRef.current].notices.shellTask(event) });
  }));
  // 后台任务事件 → UI 状态：注册表 listener 只装一次（/clear 清注册表不动 listener）
  useEffect(() => {
    const syncTasks = () => dispatch({ type: 'AGENT_TASKS_UPDATED', tasks: listAgentTasks() });
    syncTasks();
    setAgentTaskListener((ev) => {
      syncTasks();
      if ((ev.type === 'done' || ev.type === 'failed') && ev.origin !== 'agents') {
        dispatch({
          type: 'BG_TASK_DONE',
          id: ev.taskId,
          goal: stripVTControlCharacters(ev.goal).replace(/\s+/g, ' '),
          success: ev.success === true,
          summary: stripVTControlCharacters(ev.summary ?? ''),
        });
      }
    });
    return () => setAgentTaskListener(null);
  }, []);
  const [currentMode, setCurrentMode] = useState<RunMode>(getMode());
  const { suspendTerminal } = useApp();
  const [term, setTerm] = useState({ width: termWidth, height: termHeight });
  const committedTerm = useRef(term);
  const finishResize = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    committedTerm.current = term;
    finishResize.current?.();
    finishResize.current = null;
  }, [term]);

  // 首次引导：无任何 provider key 且非 headless → 挂载后打开欢迎流程
  // （只触发一次：欢迎 → 配 key → 快速上手；Esc 可跳过，之后随时 /keys 再配）
  const onboardingShownRef = useRef(false);
  useEffect(() => {
    if (!onboarding || onboardingShownRef.current) return;
    onboardingShownRef.current = true;
    dispatch({ type: 'ONBOARDING_OPEN', providers: buildKeyProviders(config, langOf(config.language)) });
  }, [onboarding, config]);

  useEffect(() => {
    const onResize = () => {
      const width = process.stdout.columns || termWidth;
      const height = process.stdout.rows || termHeight;
      const previous = committedTerm.current;
      // Ink's native resize listener renders synchronously. Hold its output
      // during a shrink until React commits the layout for the new dimensions.
      if ((width < previous.width || height < previous.height) && !finishResize.current) {
        const committed = new Promise<void>(resolve => { finishResize.current = resolve; });
        void suspendTerminal(() => committed).catch(() => {
          debugLog('Terminal resize suspension failed', { width, height });
        });
      }
      setTerm({ width, height });
    };
    process.stdout.prependListener('resize', onResize);
    return () => {
      process.stdout.off('resize', onResize);
      finishResize.current?.();
      finishResize.current = null;
    };
  }, [suspendTerminal, termWidth, termHeight]);

  // Render cycle counter — logs every 100th render or when phase changes
  const renderCountRef2 = useRef(0);
  const lastPhaseRef = useRef(state.phase);
  renderCountRef2.current++;
  if (renderCountRef2.current % 100 === 0 || lastPhaseRef.current !== state.phase) {
    debugLog('App render', {
      renderCount: renderCountRef2.current,
      phase: state.phase,
      streamingTailLen: state.streamingTail.length,
      historyLen: state.history.length,
      msgLen: state.messages.length,
      mode: currentMode,
    });
  }
  lastPhaseRef.current = state.phase;

  // Wrap dispatch to handle mode actions + keep module state in sync
  // Stable reference via useCallback + ref to avoid re-rendering all children on every token
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  const messagesRef = useRef(state.messages);
  messagesRef.current = state.messages;
  const goalClearContexts = useRef(new WeakSet<Message[]>());
  const compactAbort = useRef<AbortController | null>(null);

  const wrappedDispatch = useCallback((action: AppAction) => {
    if (action.type === 'CYCLE_MODE') {
      cycleMode();
      setCurrentMode(getMode());
      return;
    }
    if (action.type === 'SET_MODE') {
      setMode(action.mode);
      setCurrentMode(action.mode);
      return;
    }
    if (action.type === 'CONFIRM_RESULT') {
      const handoff = stateRef.current.confirmPrompt?.planHandoff;
      if (handoff && getMode() === 'plan') {
        const ui = REPL_UI[languageRef.current].plan;
        const mode = implementationMode(action.result);
        let content = ui.stay;
        if (mode) {
          if (handoff.revision === modeRevision() && planScopeIsCurrent(handoff.scope)) {
            setMode(mode);
            clearPlanHandoff();
            setCurrentMode(mode);
            content = ui.approved(modeLabel(mode));
          } else {
            content = ui.unavailable;
          }
        }
        dispatchRef.current({ type: 'ADD_SYSTEM_MSG', content });
      }
    }
    if (action.type === 'GOAL_CLEAR') goalClearContexts.current.add(messagesRef.current);
    if (action.type === 'TASK_ISOLATION_SWITCH') shellTaskMonitor.clear();
    if (action.type === 'CLEAR_CONTEXT' || action.type === 'CLEAR_SESSION') {
      clearPlanHandoff();
      invalidateActiveLoop();
      compactAbort.current?.abort();
      liveInput.clear();
      shellTaskMonitor.clear();
      clearBackgroundTasks();
    }
    if (action.type === 'STOP_TURN') {
      dispatchRef.current({ ...action, liveInputs: liveInput.stop() });
      return;
    }
    if (action.type === 'SEND_NOW') {
      const current = stateRef.current;
      const hasInput = Boolean(action.input?.trim());
      if (current.exitRequested || (!hasInput && current.queue.length === 0 && !liveInput.hasWork())) return;
      dispatchRef.current({ ...action, liveInputs: action.liveInputs ?? liveInput.stop() });
      return;
    }
    if (action.type === 'COMPACT_START' || action.type === 'KEYS_PANEL_DELETED'
      || action.type === 'KEYS_PANEL_CUSTOM_PROBE' || action.type === 'GOAL_SET'
      || action.type === 'GOAL_RESUME') {
      dispatchRef.current({ ...action, language: action.language ?? languageRef.current });
      return;
    }
    dispatchRef.current(action);
    if (action.type === 'CONFIRM_RESULT' && action.result !== 'feedback') {
      resolveConfirmResult(action.result);
    }
  }, [liveInput, shellTaskMonitor]);

  // Expose dispatch for non-React paths (SIGCONT resume message, etc.)
  useEffect(() => {
    (globalThis as any).__shenlanDispatch = wrappedDispatch;
  }, [wrappedDispatch]);

  // The signal handler uses the last committed state.
  useEffect(() => {
    (globalThis as any).__shenlanMessages = state.messages;
    (globalThis as any).__shenlanPendingCount = state.queue.length + liveInput.size();
  });

  // 实时落盘：按 state.messages.length 增量调用 appendToJsonl（ref 记已追加条数去重）。
  // 长度回退（/clear、上下文压缩、tool_calls 配对修复）说明内存内容已被替换/清空，
  // 整体重写该会话 JSONL，保证 --resume 恢复出的内容与当前对话一致。
  // 注意：runAgentLoop 原地 push/替换 messages（引用不变），effect 无依赖数组，
  // 每次渲染后都对比长度，能捕获原地变更；退出路径另有 syncSessionMessages 兜底。
  const appendedCountRef = useRef(0);
  const persistedEpoch = useRef(state.staticEpoch);
  const checkpoint = (messages: Message[]) => {
    if (goalClearContexts.current.has(messages)) {
      for (const [index, message] of messages.entries()) {
        if (message.role === 'system') {
          messages[index] = { ...message, content: stripGoalBlock(messageTextOf(message)) };
        }
      }
      goalClearContexts.current.delete(messages);
    }
    syncSessionMessages(activeSessionRef.current.id, messages);
    appendedCountRef.current = messages.length;
  };
  useEffect(() => {
    const msgs = state.messages;
    const activeSession = activeSessionRef.current;
    if (state.sessionId !== activeSession.id) return;
    const idleGoalClear = state.activeTurn === null && !state.compactRequest && goalClearContexts.current.has(msgs);
    if (idleGoalClear || state.staticEpoch !== persistedEpoch.current || msgs.length < appendedCountRef.current) {
      checkpoint(msgs);
      persistedEpoch.current = state.staticEpoch;
      return;
    }
    while (appendedCountRef.current < msgs.length) {
      appendToJsonl(activeSession, msgs[appendedCountRef.current]);
      appendedCountRef.current++;
    }
  });

  const request = state.compactRequest;
  const submitUserInput = useCallback((input: string, onSubmitted?: () => void) => {
    const current = stateRef.current;
    if (current.exitRequested || !input.trim()) return;
    const enabled = config.context?.taskIsolation?.enabled !== false;
    if (enabled && !current.turnStopping && !current.continuationPaused
      && (current.activeTurn !== null || liveInput.hasWork()) && canClassifyInput(input)) {
      dispatch({ type: 'ACCEPT_LIVE_INPUT', input });
      liveInput.submit(
        input,
        async (text, signal) => {
          if (getApprovedPlan()) return 'related';
          const latest = stateRef.current;
          const relevance = await classifyTaskRelevance(config, getEffectiveModel(), latest.messages, text, signal);
          return getApprovedPlan() ? 'related' : relevance;
        },
        text => {
          launchLiveBackgroundTask(text, config, getEffectiveModel(), activeSessionRef.current.projectPath || process.cwd());
          return true;
        },
        text => dispatch({ type: 'QUEUE_LIVE_INPUT', input: text }),
      );
      onSubmitted?.();
      return;
    }
    // An idle submission is already an explicit user decision; avoid delaying
    // Enter with a separate task relevance request.
    dispatch({ type: 'SUBMIT_INPUT', input });
    onSubmitted?.();
  }, [config, liveInput]);

  const sendNowInput = useCallback((input?: string, onAccepted?: () => void, onAbort?: () => void) => {
    const current = stateRef.current;
    if (current.exitRequested) return;
    const trimmed = input?.trim() ? input : undefined;
    if (!trimmed && current.queue.length === 0 && !liveInput.hasWork()) return;
    const liveInputs = liveInput.stop();
    const shouldAbort = current.activeTurn !== null;
    dispatchRef.current({ type: 'SEND_NOW', input: trimmed, liveInputs });
    if (shouldAbort) onAbort?.();
    if (trimmed) onAccepted?.();
  }, [liveInput]);

  useEffect(() => () => {
    liveInput.clear();
    shellTaskMonitor.clear();
  }, [liveInput, shellTaskMonitor]);

  // Intercept CONFIRM_RESULT to resolve the confirm promise
  const prevPhaseRef = useRef(state.phase);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    compactAbort.current = controller;
    const finish = (content: string) => {
      if (!controller.signal.aborted) dispatch({ type: 'COMPACT_FINISHED', request, content });
    };
    compactContext(config, state.messages, request.focus, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      const ui = REPL_UI[languageRef.current].compact;
      if (result.method === 'none') {
        finish(ui.none);
        return;
      }
      checkpoint(state.messages);
      const method = result.method === 'llm' ? ui.methodLlm : ui.methodRule;
      finish(ui.done(method, formatTokens(result.savedTokens)));
    }).catch(error => finish(REPL_UI[languageRef.current].compact.failed((error as Error).message)));
    return () => {
      compactAbort.current = null;
      controller.abort();
    };
  }, [request]);

  const projectPath = session.projectPath ?? process.cwd();
  useAgentLoop({ state, dispatch, config, checkpoint, projectPath, liveInput, shellTaskMonitor, onPlanModeChange: setCurrentMode });

  useEffect(() => {
    if (!canStartTurn(state)) return;
    if (canStartQueuedTurn(state)) {
      dispatch({ type: 'START_QUEUED' });
    } else if (!state.continuationPaused && (liveInput.hasReady() || hasPendingInjections() || shellTaskMonitor.hasPending())) {
      dispatch({ type: 'CONTINUE_TURN' });
    }
  });

  useEffect(() => {
    if (state.exitRequested) (globalThis as any).__shenlanExit?.();
  }, [state.exitRequested]);

  const ctx: AppContextType = {
    config,
    projectPath,
    mode: currentMode,
    model: state.model,
    termWidth: term.width,
    termHeight: term.height,
    state,
    dispatch: wrappedDispatch,
    submitUserInput,
    sendNowInput,
  };

  // Static writes the header, prior messages, and newly stable transcript blocks.
  const frozenItems = useMemo(
    () => buildFrozenItems(state, version, term.width, config.language),
    [state.history, version, term.width, config.language],
  );
  const pendingInputs = liveInput.preview();

  return (
    <AppContext.Provider value={ctx}>
      <Box flexDirection="column">
        {/* /clear 后 staticEpoch+1 重挂载：旧 index 只增不减，会跳过清空后的新消息，
            重挂载让 <Static> 从 index 0 重绘（配合 /clear 的主动清屏） */}
        <Static key={state.staticEpoch} items={frozenItems}>{node => node}</Static>
        <DynamicRegion pendingInputs={pendingInputs} />
        <InputBox />
      </Box>
    </AppContext.Provider>
  );
}

// ===== Reducer =====

export function reducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'TURN_EVENT':
      return state.activeTurn === action.turnId ? reducer(state, action.event) : state;

    case 'TASK_ISOLATION_CHECKING': {
      return { ...state, taskIsolationChecking: true, error: null, notice: null };
    }

    case 'TASK_ISOLATION_PROMPT': {
      return { ...state, phase: 'confirming', taskIsolationChecking: false, confirmPrompt: action.prompt };
    }

    case 'TASK_ISOLATION_DISMISS': {
      return { ...state, phase: 'idle', taskIsolationChecking: false, confirmPrompt: null, notice: action.notice ?? null };
    }

    case 'TASK_ISOLATION_SWITCH': {
      return {
        ...state,
        messages: [],
        sessionId: action.sessionId,
        phase: 'idle',
        taskIsolationChecking: false,
        confirmPrompt: null,
        sendNowPending: false,
        queue: [],
        queuePaused: false,
        todos: [],
        plan: [],
        goal: null,
        slashSuggestions: null,
        streamingTail: '',
        streamPosition: 'start',
        toolStatuses: [],
        bgTasks: [],
        agentTasks: [],
        agentsPanel: null,
        footerAgentIndex: null,
        continuationPaused: false,
        error: null,
        notice: null,
        history: [...state.history, {
          key: `system-${Date.now()}-task-isolation`,
          role: 'system',
          content: action.notice,
          ts: Date.now(),
        }],
      };
    }

    case 'SUBMIT_INPUT': {
      if (state.exitRequested || !action.input.trim()) return state;
      const submitted = acceptInput(state, action.input);
      return canStartExplicitTurn(submitted)
        ? startTurn(submitted, action.input)
        : { ...submitted, queue: [...state.queue, action.input] };
    }

    case 'ACCEPT_LIVE_INPUT':
      return acceptInput(state, action.input);

    case 'QUEUE_LIVE_INPUT':
      return { ...state, queue: [...state.queue, action.input] };

    case 'CONTINUE_TURN':
      return canStartTurn(state) && !state.continuationPaused
        ? startTurn(state)
        : state;

    case 'LIVE_INPUT_DELIVERED': {
      const flushed = flushStreamState(state);
      return { ...state, ...flushed, history: [...flushed.history, {
        key: `user-live-${state.submitSeq}-${flushed.history.length}`,
        role: 'user',
        content: action.input,
        ts: action.submittedAt,
      }] };
    }

    case 'START_QUEUED': {
      if (!canStartQueuedTurn(state)) return state;
      const [input, ...queue] = state.queue;
      return startTurn({ ...state, queue }, input);
    }

    case 'SEND_NOW': {
      if (state.exitRequested) return state;
      const nextInput = action.input?.trim() ? action.input : undefined;
      const queued = [...state.queue, ...(action.liveInputs ?? [])];
      if (!nextInput && queued.length === 0) return state;

      if (nextInput !== undefined) {
        const submitted = acceptInput(state, nextInput);
        if (canStartTurn(submitted)) {
          return startTurn({
            ...submitted,
            queue: queued,
            queuePaused: queued.length > 0 ? state.queuePaused : false,
          }, nextInput);
        }
        return {
          ...submitted,
          queue: [nextInput, ...queued],
          queuePaused: false,
          continuationPaused: false,
          turnStopping: state.activeTurn !== null,
          sendNowPending: state.activeTurn !== null,
        };
      }

      if (canStartTurn(state)) {
        const [head, ...rest] = queued;
        return startTurn({
          ...state,
          queue: rest,
          queuePaused: false,
          continuationPaused: false,
        }, head);
      }

      return {
        ...state,
        queue: queued,
        queuePaused: false,
        continuationPaused: false,
        turnStopping: state.activeTurn !== null,
        sendNowPending: state.activeTurn !== null,
      };
    }

    case 'QUEUE_SHOW': {
      const ui = QUEUE_UI[action.language];
      if (state.queue.length === 0) return addSystemMessage(state, ui.empty);
      const items = state.queue.map((input, index) => `  ${index + 1}. ${input.replaceAll('\n', '\n     ')}`);
      return addSystemMessage(state, [ui.status(state.queue.length, state.queuePaused), ...items].join('\n'));
    }

    case 'QUEUE_RESUME': {
      const ui = QUEUE_UI[action.language];
      if (state.queue.length === 0 && !state.continuationPaused) return addSystemMessage(state, ui.empty);
      if (!canStartTurn(state)) return addSystemMessage(state, ui.wait);
      return { ...state, queuePaused: false, continuationPaused: false };
    }

    case 'QUEUE_CLEAR':
      return addSystemMessage({ ...state, queue: [], queuePaused: false }, QUEUE_UI[action.language].cleared);

    case 'STOP_TURN': {
      const queue = [...state.queue, ...(action.liveInputs ?? [])];
      return {
        ...state,
        queue,
        continuationPaused: true,
        turnStopping: state.activeTurn !== null,
        sendNowPending: false,
        queuePaused: state.activeTurn !== null || queue.length > 0,
        goal: pauseActiveGoal(state.goal),
      };
    }

    case 'COMPACT_START': {
      const ui = REPL_UI[langOf(action.language)].compact;
      if (!canStartTurn(state)) return addSystemMessage(state, ui.busy);
      return addSystemMessage({ ...state, compactRequest: { focus: action.focus } }, ui.working);
    }

    case 'COMPACT_FINISHED':
      if (state.compactRequest !== action.request) return state;
      return addSystemMessage({ ...state, compactRequest: null }, action.content);

    case 'EXIT_APP':
      return { ...state, exitRequested: true };

    case 'PLAN_CONTEXT_CLEARED': {
      return {
        ...state,
        history: [],
        inputHistory: [],
        todos: [],
        plan: [],
        toolStatuses: [],
        sendNowPending: false,
        queue: [],
        queuePaused: false,
        streamingTail: '',
        streamPosition: 'start',
        goal: null,
        staticEpoch: state.staticEpoch + 1,
      };
    }

    case 'ADD_SYSTEM_MSG':
      return addSystemMessage(state, action.content, action.systemKind);

    case 'THINKING_START': {
      const flushed = flushStreamState(state);
      return { ...state, ...flushed, phase: 'thinking' };
    }

    case 'TOKEN': {
      const phase = state.phase !== 'idle' && state.phase !== 'confirming' ? 'streaming' : state.phase;
      const source = state.streamingTail + action.token;
      const { stable, pending, position } = /[\r\n]/u.test(action.token) || state.streamingTail.endsWith('\r')
        ? splitTranscript(source)
        : { stable: '', pending: source, position: undefined };
      return {
        ...state,
        phase,
        streamingTail: pending,
        streamPosition: position ?? state.streamPosition,
        history: appendTranscript(state, stable),
      };
    }

    case 'THINKING_END': {
      return { ...state, phase: 'streaming' };
    }

    case 'TOOL_START': {
      return {
        ...state,
        ...flushStreamState(state),
        phase: 'tools',
        toolStatuses: [...state.toolStatuses.filter(status => !status.grouped || status.state === 'running'), {
          grouped: action.grouped,
          id: action.id,
          name: action.name,
          detail: action.detail,
          state: 'running' as const,
          startTime: Date.now(),
        }],
      };
    }

    case 'TOOL_DONE': {
      return finalizeToolStep(state, action.id, 'done', action.detail, undefined, action.recordHistory !== false);
    }

    case 'TOOL_RESULT': {
      return {
        ...state,
        history: [...state.history, {
          key: `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'tool' as const,
          content: action.content,
          ts: Date.now(),
          toolError: action.isError || undefined,
          fileChange: action.fileChange,
        }],
      };
    }

    case 'TOOL_GROUP_RESULT': {
      const ts = Date.now();
      return {
        ...state,
        toolStatuses: state.toolStatuses.filter(status => !status.grouped || status.state === 'running'),
        history: [
          ...state.history,
          {
            key: `tool-group-step-${action.id}`,
            role: 'tool-step' as const,
            content: '',
            toolStep: {
              id: action.id,
              name: action.name,
              detail: action.detail,
              outcome: action.outcome,
              durationMs: action.durationMs,
              runs: action.runs,
            },
          },
          {
            key: `tool-group-result-${action.id}`,
            role: 'tool' as const,
            content: action.content,
            ts,
            toolError: action.outcome === 'error' || undefined,
          },
        ],
      };
    }

    case 'EXPLORATION_LIVE': {
      if (!action.exploration) {
        return { ...state, liveExploration: null };
      }
      return {
        ...state,
        ...flushStreamState(state),
        phase: 'tools',
        liveExploration: action.exploration,
      };
    }

    case 'EXPLORATION_FLUSH': {
      return {
        ...state,
        liveExploration: null,
        history: [
          ...state.history,
          {
            key: `explore-${action.id}`,
            role: 'tool' as const,
            content: formatExplorationSummary(action.summary, action.language),
            ts: Date.now(),
            exploration: action.summary,
          },
        ],
      };
    }

    case 'MILESTONE_RECORD': {
      const { milestone } = action;
      const summary = `${milestone.kind} ${milestone.status} — ${milestone.title}${milestone.details ? ` (${milestone.details})` : ''}`;
      return {
        ...state,
        currentMilestone: milestone.kind === 'stage' ? milestone : state.currentMilestone,
        history: [
          ...state.history,
          {
            key: `milestone-${action.id}-${Date.now()}`,
            role: 'tool' as const,
            content: summary,
            ts: Date.now(),
            toolError: milestone.status === 'failed' || undefined,
            milestone,
          },
        ],
      };
    }

    case 'BASH_CARD_RESULT': {
      const { card } = action;
      const statusPrefix = card.label
        ? `${card.label} ${card.outcome === 'failed' ? 'failed' : card.outcome === 'background' ? 'running in background' : 'finished'}`
        : `Bash(${card.command})`;
      return {
        ...state,
        history: [
          ...state.history,
          {
            key: `bash-${action.id}-${Date.now()}`,
            role: 'tool' as const,
            content: [statusPrefix, ...card.lines].join('\n'),
            ts: Date.now(),
            toolError: card.outcome === 'failed' || undefined,
            bashCard: card,
          },
        ],
      };
    }

    case 'SET_TOOL_OUTPUT_MODE': {
      return {
        ...state,
        toolOutputMode: action.mode,
      };
    }

    case 'TOOL_ERROR': {
      return finalizeToolStep(state, action.id, 'error', undefined, action.error);
    }

    case 'BG_TASK_START': {
      return {
        ...state,
        bgTasks: [...state.bgTasks, { id: action.id, goal: action.goal, startTime: Date.now() }],
      };
    }

    case 'AGENT_TASKS_UPDATED': {
      const runningCount = action.tasks.filter(task => task.status === 'running').length;
      const footerAgentIndex = runningCount === 0
        ? null
        : state.footerAgentIndex == null
          ? null
          : Math.min(state.footerAgentIndex, runningCount - 1);
      return {
        ...state,
        agentTasks: action.tasks,
        footerAgentIndex,
        bgTasks: action.tasks
          .filter(task => task.status === 'running' && task.origin !== 'agents' && task.origin !== 'agent')
          .map(task => ({
            id: task.taskId,
            goal: stripVTControlCharacters(task.goal).replace(/\s+/g, ' '),
            startTime: task.startTime,
          })),
      };
    }

    case 'AGENTS_PANEL_OPEN':
      return {
        ...state,
        agentsPanel: Math.max(0, Math.min(action.index ?? 0, Math.max(0, (state.agentTasks?.length ?? 0) - 1))),
        footerAgentIndex: null,
      };

    case 'AGENTS_PANEL_CLOSE':
      return { ...state, agentsPanel: null };

    case 'AGENTS_PANEL_SCROLL':
      return state.agentsPanel == null ? state : { ...state, agentsPanel: Math.max(
        0, Math.min(state.agentsPanel + action.direction, Math.max(0, (state.agentTasks?.length ?? 0) - 1)),
      ) };

    case 'FOOTER_AGENT_SELECT': {
      const runningCount = (state.agentTasks ?? []).filter(task => task.status === 'running').length;
      if (action.index == null || runningCount === 0) return { ...state, footerAgentIndex: null };
      return { ...state, footerAgentIndex: Math.max(0, Math.min(action.index, runningCount - 1)) };
    }

    case 'FOOTER_AGENT_NAVIGATE': {
      const runningCount = (state.agentTasks ?? []).filter(task => task.status === 'running').length;
      if (runningCount === 0) return { ...state, footerAgentIndex: null };
      if (state.footerAgentIndex == null) {
        return { ...state, footerAgentIndex: action.direction > 0 ? 0 : runningCount - 1 };
      }
      if (action.direction < 0 && state.footerAgentIndex === 0) {
        return { ...state, footerAgentIndex: null };
      }
      const next = Math.max(0, Math.min(state.footerAgentIndex + action.direction, runningCount - 1));
      return { ...state, footerAgentIndex: next };
    }

    case 'BG_TASK_DONE': {
      return {
        ...state,
        bgTasks: state.bgTasks.filter(b => b.id !== action.id),
        notice: action.success
          ? `✓ bg: ${action.goal} done`
          : `✗ bg: ${action.goal} failed: ${action.summary.split('\n')[0]!.slice(0, 60)}`,
      };
    }

    case 'TODOS': {
      return { ...state, todos: action.todos, taskListSource: 'todos' };
    }

    case 'PLAN': {
      return { ...state, plan: action.plan, taskListSource: 'plan' };
    }

    case 'CONFIRM_PROMPT': {
      return {
        ...state,
        ...flushStreamState(state),
        phase: 'confirming',
        confirmPrompt: action.prompt,
      };
    }

    case 'CONFIRM_RESULT': {
      // “No, and tell me what to do differently” → 进入反馈输入模式（弹窗保持）
      if (action.result === 'feedback' && state.confirmPrompt) {
        return {
          ...state,
          confirmPrompt: { ...state.confirmPrompt, feedbackMode: true, feedbackText: '' },
        };
      }
      const flushed = flushStreamState(state);
      return {
        ...state,
        ...flushed,
        phase: 'idle',
        confirmPrompt: null,
      };
    }

    case 'CONFIRM_FEEDBACK_INPUT': {
      if (!state.confirmPrompt?.feedbackMode) return state;
      return {
        ...state,
        confirmPrompt: { ...state.confirmPrompt, feedbackText: action.text },
      };
    }

    case 'CLEAR_CONTEXT': {
      return {
        ...state,
        taskIsolationChecking: false,
        confirmPrompt: null,
        messages: [],
        history: [],
        streamingTail: '',
        streamPosition: 'start',
        inputHistory: [],
        todos: [],
        plan: [],
        error: null,
        phase: 'idle',
        toolStatuses: [],
        liveExploration: null,
        currentMilestone: null,
        bgTasks: [],
        agentTasks: [],
        agentsPanel: null,
        footerAgentIndex: null,
        activeTurn: null,
        turnStopping: false,
        sendNowPending: false,
        continuationPaused: false,
        queue: [],
        queuePaused: false,
        compactRequest: null,
        mcpPanel: null,
        skillsPanel: null,
        modelPanel: null,
        keysPanel: null,
        securityPanel: null,
        configPanel: null,
        onboarding: null,
        goal: null,
        slashSuggestions: null,
        notice: null,
      };
    }
    case 'CLEAR_SESSION': {
      // /clear 单动作：清会话 + Static 重挂载 + 确认提示一次完成，
      // 只触发一次渲染，与 resetViewportToTop 的同步视图重置配合，
      // 保证新会话 logo 画在窗口顶部、输入框紧随其下
      return {
        ...state,
        taskIsolationChecking: false,
        confirmPrompt: null,
        messages: [],
        history: [],
        inputHistory: [],
        inputValue: '',
        streamingTail: '',
        streamPosition: 'start',
        todos: [],
        plan: [],
        error: null,
        phase: 'idle',
        toolStatuses: [],
        liveExploration: null,
        currentMilestone: null,
        bgTasks: [],
        agentTasks: [],
        agentsPanel: null,
        footerAgentIndex: null,
        continuationPaused: false,
        mcpPanel: null,
        skillsPanel: null,
        modelPanel: null,
        keysPanel: null,
        securityPanel: null,
        configPanel: null,
        onboarding: null,
        goal: null,
        slashSuggestions: null,
        activeTurn: null,
        turnStopping: false,
        sendNowPending: false,
        queue: [],
        queuePaused: false,
        compactRequest: null,
        staticEpoch: state.staticEpoch + 1,
        notice: REPL_UI[action.language].notices.contextCleared,
      };
    }

    case 'STATIC_RESET': {
      return { ...state, staticEpoch: state.staticEpoch + 1 };
    }

    case 'SET_NOTICE': {
      return { ...state, notice: action.text };
    }

    case 'SET_MODEL': {
      return { ...state, model: action.model };
    }

    case 'CONFIRM_NAVIGATE': {
      if (!state.confirmPrompt) return state;
      const optCount = state.confirmPrompt.options.length;
      let newSel = state.confirmPrompt.selected + action.direction;
      if (newSel < 0) newSel = optCount - 1;
      if (newSel >= optCount) newSel = 0;
      return {
        ...state,
        confirmPrompt: { ...state.confirmPrompt, selected: newSel },
      };
    }

    case 'CONFIRM_SCOPE': {
      if (!state.confirmPrompt?.shellScope) return state;
      return { ...state, confirmPrompt: { ...state.confirmPrompt, scopeSelection: action.selection } };
    }

    case 'CONFIRM_DETAIL_OFFSET': {
      if (!state.confirmPrompt) return state;
      return { ...state, confirmPrompt: { ...state.confirmPrompt, detailOffset: action.offset } };
    }

    case 'CONFIRM_QUESTION': {
      if (!state.confirmPrompt?.questionState) return state;
      return { ...state, confirmPrompt: { ...state.confirmPrompt, questionState: action.questionState } };
    }

    case 'MCP_PANEL_OPEN': {
      return {
        ...state,
        mcpPanel: {
          servers: action.servers,
          selected: 0,
          busy: false,
          detail: null,
          detailMenu: 0,
          toolsView: false,
        },
        skillsPanel: null,
      };
    }

    case 'MCP_PANEL_UPDATE': {
      if (!state.mcpPanel) return state;
      // 选中项保持：删除/重连后仍指向同名 server（若已不存在则收敛到列表末尾）
      const currentName = state.mcpPanel.servers[state.mcpPanel.selected]?.name;
      let selected = state.mcpPanel.selected;
      if (action.servers.length === 0) {
        selected = 0;
      } else if (action.servers.length <= selected || action.servers[selected]?.name !== currentName) {
        const idx = currentName ? action.servers.findIndex(s => s.name === currentName) : -1;
        selected = idx >= 0 ? idx : Math.max(0, Math.min(selected, action.servers.length - 1));
      }
      // 详情视图：按 name 同步最新状态；server 被删除则退回列表
      let detail = state.mcpPanel.detail;
      let toolsView = state.mcpPanel.toolsView;
      if (detail) {
        detail = action.servers.find(s => s.name === detail!.name) ?? null;
        if (!detail) toolsView = false;
      }
      let detailMenu = state.mcpPanel.detailMenu;
      if (detail) {
        const menuLen = mcpMenuFor(detail).length;
        if (detailMenu >= menuLen) detailMenu = 0;
      }
      return {
        ...state,
        mcpPanel: {
          servers: action.servers,
          selected,
          busy: action.busy ?? false,
          notice: action.notice ?? state.mcpPanel.notice,
          detail,
          detailMenu,
          toolsView,
        },
      };
    }

    case 'MCP_PANEL_SELECT': {
      if (!state.mcpPanel || state.mcpPanel.detail || state.mcpPanel.servers.length === 0) return state;
      const count = state.mcpPanel.servers.length;
      const selected = Math.max(0, Math.min(action.index, count - 1));
      return {
        ...state,
        mcpPanel: { ...state.mcpPanel, selected },
      };
    }

    case 'MCP_PANEL_OPEN_DETAIL': {
      if (!state.mcpPanel) return state;
      return {
        ...state,
        mcpPanel: {
          ...state.mcpPanel,
          detail: action.server,
          detailMenu: 0,
          toolsView: false,
        },
      };
    }

    case 'MCP_PANEL_MENU_SELECT': {
      if (!state.mcpPanel?.detail) return state;
      const menuLen = mcpMenuFor(state.mcpPanel.detail).length;
      const detailMenu = Math.max(0, Math.min(action.index, menuLen - 1));
      return { ...state, mcpPanel: { ...state.mcpPanel, detailMenu } };
    }

    case 'MCP_PANEL_VIEW_TOOLS': {
      if (!state.mcpPanel?.detail) return state;
      return { ...state, mcpPanel: { ...state.mcpPanel, toolsView: true } };
    }

    case 'MCP_PANEL_BACK': {
      if (!state.mcpPanel) return state;
      if (state.mcpPanel.toolsView) {
        return { ...state, mcpPanel: { ...state.mcpPanel, toolsView: false } };
      }
      if (state.mcpPanel.detail) {
        return { ...state, mcpPanel: { ...state.mcpPanel, detail: null, detailMenu: 0 } };
      }
      return { ...state, mcpPanel: null };
    }

    case 'MCP_PANEL_CLOSE': {
      return { ...state, mcpPanel: null };
    }

    case 'SKILLS_PANEL_OPEN': {
      return {
        ...state,
        skillsPanel: { skills: action.skills, selected: 0 },
        mcpPanel: null,
      };
    }

    case 'SKILLS_PANEL_SELECT': {
      if (!state.skillsPanel || state.skillsPanel.skills.length === 0) return state;
      const count = state.skillsPanel.skills.length;
      const selected = Math.max(0, Math.min(action.index, count - 1));
      return { ...state, skillsPanel: { ...state.skillsPanel, selected } };
    }

    case 'SKILLS_PANEL_CLOSE': {
      return { ...state, skillsPanel: null };
    }

    case 'MODEL_PANEL_OPEN': {
      return {
        ...state,
        modelPanel: {
          models: action.models,
          selected: initialModelSelection(action.models),
          effortDraft: Object.fromEntries(action.models
            .filter(model => model.effortLevels?.length)
            .map(model => [model.model, model.effort ?? 'default'])),
          ...(action.refreshing ? { refreshing: true } : {}),
          ...(action.refreshNotice ? { refreshNotice: action.refreshNotice } : {}),
        },
        mcpPanel: null,
        skillsPanel: null,
      };
    }

    case 'MODEL_PANEL_SELECT': {
      if (!state.modelPanel || state.modelPanel.models.length === 0) return state;
      const count = state.modelPanel.models.length;
      const selected = Math.max(0, Math.min(action.index, count - 1));
      return { ...state, modelPanel: { ...state.modelPanel, selected } };
    }

    case 'MODEL_PANEL_EFFORT': {
      const panel = state.modelPanel;
      const target = panel?.models.find(model => model.model === action.model);
      if (!panel || target?.kind !== 'model' || !target.effortLevels?.length) return state;
      return {
        ...state,
        modelPanel: {
          ...panel,
          effortDraft: { ...panel.effortDraft, [target.model]: action.effort },
        },
      };
    }

    case 'MODEL_PANEL_REFRESH_START': {
      if (!state.modelPanel) return state;
      return {
        ...state,
        modelPanel: {
          ...state.modelPanel,
          refreshing: true,
          refreshNotice: undefined,
        },
      };
    }

    case 'MODEL_PANEL_REFRESH_DONE': {
      const panel = state.modelPanel;
      if (!panel) return state;
      const prev = panel.models[panel.selected];
      const preserved = prev
        ? action.models.findIndex(m => m.kind === prev.kind && m.model === prev.model)
        : -1;
      const selected = preserved >= 0 ? preserved : initialModelSelection(action.models);
      const effortDraft: typeof panel.effortDraft = {};
      for (const model of action.models) {
        if (!model.effortLevels?.length) continue;
        effortDraft[model.model] = panel.effortDraft[model.model] ?? model.effort ?? 'default';
      }
      return {
        ...state,
        modelPanel: {
          models: action.models,
          selected,
          effortDraft,
          refreshing: false,
          ...(action.notice ? { refreshNotice: action.notice } : {}),
        },
      };
    }

    case 'MODEL_PANEL_CLOSE': {
      return { ...state, modelPanel: null };
    }

    case 'KEYS_PANEL_OPEN': {
      return {
        ...state,
        keysPanel: {
          providers: action.providers,
          selected: 0,
          inputMode: false,
          inputText: '',
          scope: 'global',
          busy: false,
          customStep: null,
          customBaseUrl: '',
          customApiKey: '',
          customModels: [],
        },
        mcpPanel: null,
        skillsPanel: null,
        modelPanel: null,
        securityPanel: null,
      };
    }

    case 'KEYS_PANEL_SELECT': {
      if (!state.keysPanel || state.keysPanel.inputMode || state.keysPanel.providers.length === 0) return state;
      const count = state.keysPanel.providers.length;
      const selected = Math.max(0, Math.min(action.index, count - 1));
      return { ...state, keysPanel: { ...state.keysPanel, selected } };
    }

    case 'KEYS_PANEL_INPUT_MODE': {
      if (!state.keysPanel) return state;
      return {
        ...state,
        keysPanel: {
          ...state.keysPanel,
          inputMode: action.inputMode,
          editTarget: action.inputMode ? (action.editTarget ?? 'key') : 'key',
          inputText: action.inputText ?? '',
          notice: action.inputMode ? action.notice : state.keysPanel.notice,
        },
      };
    }

    case 'KEYS_PANEL_INPUT': {
      if (!state.keysPanel?.inputMode) return state;
      return { ...state, keysPanel: { ...state.keysPanel, inputText: action.text } };
    }

    case 'KEYS_PANEL_SAVED': {
      // 首次引导：配置完 key → 进入快速上手 tips 页（一次性）
      if (state.onboarding?.step === 'keys') {
        return {
          ...state,
          keysPanel: null,
          onboarding: {
            ...state.onboarding,
            step: 'tips',
            saved: { provider: action.provider, masked: action.masked },
          },
        };
      }
      if (!state.keysPanel) return state;
      return {
        ...state,
        keysPanel: {
          ...state.keysPanel,
          inputMode: false,
          editTarget: 'key',
          inputText: '',
          busy: false,
          customStep: null,
          customBaseUrl: '',
          customApiKey: '',
          customModels: [],
          notice: action.notice,
          providers: state.keysPanel.providers.map((p) =>
            p.id === action.provider ? { ...p, masked: action.masked, configured: true } : p,
          ),
        },
      };
    }

    case 'KEYS_PANEL_ENDPOINT_SAVED': {
      if (!state.keysPanel) return state;
      return {
        ...state,
        keysPanel: {
          ...state.keysPanel,
          inputMode: false,
          editTarget: 'key',
          inputText: '',
          busy: false,
          notice: action.notice,
          providers: state.keysPanel.providers.map((p) =>
            p.id === action.provider ? { ...p, baseUrl: action.baseUrl } : p,
          ),
        },
      };
    }

    case 'KEYS_PANEL_DELETED': {
      if (!state.keysPanel) return state;
      const notSet = KEYS_UI[langOf(action.language)].notSet;
      return {
        ...state,
        keysPanel: {
          ...state.keysPanel,
          inputMode: false,
          editTarget: 'key',
          inputText: '',
          busy: false,
          notice: action.notice,
          providers: state.keysPanel.providers.map((p) =>
            p.id === action.provider ? { ...p, masked: notSet, configured: false } : p,
          ),
        },
      };
    }

    case 'KEYS_PANEL_SCOPE': {
      if (!state.keysPanel) return state;
      return {
        ...state,
        keysPanel: { ...state.keysPanel, scope: action.scope, notice: undefined },
      };
    }

    case 'KEYS_PANEL_BUSY': {
      if (!state.keysPanel) return state;
      return {
        ...state,
        keysPanel: {
          ...state.keysPanel,
          busy: action.busy,
          notice: action.notice ?? state.keysPanel.notice,
        },
      };
    }

    case 'KEYS_PANEL_CUSTOM_STEP': {
      if (!state.keysPanel) return state;
      return {
        ...state,
        keysPanel: {
          ...state.keysPanel,
          customStep: (action.step as KeysPanelState['customStep']) ?? null,
          customBaseUrl: action.baseUrl ?? state.keysPanel.customBaseUrl,
          customApiKey: action.apiKey ?? state.keysPanel.customApiKey,
          customModels: [],
          inputText: '',
          notice: undefined,
        },
      };
    }

    case 'KEYS_PANEL_CUSTOM_PROBE': {
      // 第 2 步（API Key）后异步探测厂商 /v1/models 的结果回填：
      // 已离开三步录入（保存或取消）时忽略，避免迟到的响应污染面板状态。
      if (!state.keysPanel || state.keysPanel.customStep === null) return state;
      const ui = KEYS_UI[langOf(action.language)];
      if (action.pending) {
        return {
          ...state,
          keysPanel: {
            ...state.keysPanel,
            customModels: [],
            notice: ui.probingModels,
          },
        };
      }
      const models = action.models ?? [];
      return {
        ...state,
        keysPanel: {
          ...state.keysPanel,
          customModels: models,
          notice: models.length > 0
            ? ui.modelsFound(models.length)
            : ui.noModelsFound,
        },
      };
    }

    case 'KEYS_PANEL_REFRESH': {
      if (!state.keysPanel) return state;
      return { ...state, keysPanel: { ...state.keysPanel, providers: action.providers } };
    }

    case 'KEYS_PANEL_CLOSE': {
      return { ...state, keysPanel: null };
    }

    case 'CONFIG_PANEL_OPEN': {
      return {
        ...state,
        configPanel: {
          rows: action.rows,
          selected: 0,
          editing: false,
          editText: '',
          scope: 'project',
        },
        mcpPanel: null,
        skillsPanel: null,
        modelPanel: null,
        keysPanel: null,
        securityPanel: null,
      };
    }

    case 'CONFIG_PANEL_SELECT': {
      if (!state.configPanel || state.configPanel.editing || state.configPanel.rows.length === 0) return state;
      const count = state.configPanel.rows.length;
      const selected = Math.max(0, Math.min(action.index, count - 1));
      return { ...state, configPanel: { ...state.configPanel, selected } };
    }

    case 'CONFIG_PANEL_EDIT_START': {
      if (!state.configPanel) return state;
      return { ...state, configPanel: { ...state.configPanel, editing: true, editText: action.text, notice: undefined } };
    }

    case 'CONFIG_PANEL_EDIT_INPUT': {
      if (!state.configPanel?.editing) return state;
      return { ...state, configPanel: { ...state.configPanel, editText: action.text } };
    }

    case 'CONFIG_PANEL_EDIT_CANCEL': {
      if (!state.configPanel) return state;
      return { ...state, configPanel: { ...state.configPanel, editing: false, editText: '' } };
    }

    case 'CONFIG_PANEL_NOTICE': {
      if (!state.configPanel) return state;
      return { ...state, configPanel: { ...state.configPanel, notice: action.text } };
    }

    case 'CONFIG_PANEL_SCOPE': {
      if (!state.configPanel) return state;
      return { ...state, configPanel: { ...state.configPanel, scope: action.scope, notice: undefined } };
    }

    case 'CONFIG_PANEL_REFRESH': {
      if (!state.configPanel) return state;
      return { ...state, configPanel: { ...state.configPanel, rows: action.rows } };
    }

    case 'CONFIG_PANEL_CLOSE': {
      return { ...state, configPanel: null };
    }

    case 'SECURITY_PANEL_OPEN': {
      return {
        ...state,
        securityPanel: {
          hook: action.hook,
          trackedSensitive: action.trackedSensitive,
          selected: 0,
          busy: false,
        },
        mcpPanel: null,
        skillsPanel: null,
        modelPanel: null,
        keysPanel: null,
      };
    }

    case 'SECURITY_PANEL_SELECT': {
      if (!state.securityPanel) return state;
      const max = securityMenuLength(state.securityPanel);
      const selected = Math.max(0, Math.min(action.index, Math.max(0, max - 1)));
      return { ...state, securityPanel: { ...state.securityPanel, selected } };
    }

    case 'SECURITY_PANEL_UPDATE': {
      if (!state.securityPanel) return state;
      return {
        ...state,
        securityPanel: {
          ...state.securityPanel,
          hook: action.hook ?? state.securityPanel.hook,
          busy: action.busy ?? state.securityPanel.busy,
          notice: action.notice ?? state.securityPanel.notice,
        },
      };
    }

    case 'SECURITY_PANEL_CLOSE': {
      return { ...state, securityPanel: null };
    }

    case 'ONBOARDING_OPEN': {
      return {
        ...state,
        onboarding: { step: 'welcome', providers: action.providers },
        mcpPanel: null,
        skillsPanel: null,
        modelPanel: null,
        keysPanel: null,
        securityPanel: null,
      };
    }

    case 'ONBOARDING_START': {
      if (!state.onboarding) return state;
      return {
        ...state,
        onboarding: { ...state.onboarding, step: 'keys' },
        keysPanel: {
          providers: state.onboarding.providers,
          selected: 0,
          inputMode: false,
          inputText: '',
          scope: 'global',
          busy: false,
          customStep: null,
          customBaseUrl: '',
          customApiKey: '',
          customModels: [],
        },
        mcpPanel: null,
        skillsPanel: null,
        modelPanel: null,
        securityPanel: null,
      };
    }

    case 'ONBOARDING_BACK': {
      if (!state.onboarding) return state;
      return {
        ...state,
        onboarding: { ...state.onboarding, step: 'welcome' },
        keysPanel: null,
      };
    }

    case 'ONBOARDING_SKIP': {
      return { ...state, onboarding: null, keysPanel: null };
    }

    case 'ONBOARDING_CLOSE': {
      return { ...state, onboarding: null, keysPanel: null };
    }

    case 'GOAL_SET': {
      if (!canStartExplicitTurn(state)) {
        return addSystemMessage(state, REPL_UI[langOf(action.language)].goal.busySet);
      }
      return reducer({ ...state, goal: { text: action.text, status: 'active' } }, { type: 'SUBMIT_INPUT', input: action.text });
    }

    case 'GOAL_PAUSE': {
      if (!state.goal) return state;
      return { ...state, goal: { ...state.goal, status: 'paused' } };
    }

    case 'GOAL_RESUME': {
      const ui = REPL_UI[langOf(action.language)].goal;
      if (!canStartExplicitTurn(state)) return addSystemMessage(state, ui.busyResume);
      if (!state.goal) return state;
      const goal = { ...state.goal, status: 'active' as const };
      return startTurn({ ...state, goal }, ui.resumePrompt(goal.text));
    }

    case 'GOAL_CLEAR': {
      return { ...state, goal: null };
    }

    case 'GOAL_COMPLETE': {
      if (!state.goal) return state;
      return { ...state, goal: { ...state.goal, status: 'completed' } };
    }

    case 'TURN_FINISHED': {
      if (state.activeTurn !== action.turnId) return state;
      const flushed = flushStreamState(state);
      // 任务结束清理本次任务的 todo/plan（plan 模式保留：计划是跨轮产物）
      const clearTransient = getMode() !== 'plan';

      const stopped = state.turnStopping || action.outcome !== 'completed';
      const sendNow = Boolean(state.sendNowPending) && state.queue.length > 0 && !state.exitRequested;
      return {
        ...state,
        ...flushed,
        phase: 'idle',
        activeTurn: null,
        turnStopping: false,
        sendNowPending: false,
        confirmPrompt: null,
        error: sendNow && action.outcome === 'cancelled' ? null : (action.error ?? null),
        continuationPaused: sendNow ? false : (state.continuationPaused || (state.continuingTurn === true && stopped)),
        queuePaused: sendNow ? false : (state.queue.length > 0 && (state.queuePaused || stopped)),
        goal: sendNow ? state.goal : (stopped ? pauseActiveGoal(state.goal) : state.goal),
        todos: clearTransient ? [] : state.todos,
        plan: clearTransient ? [] : state.plan,
        toolStatuses: [],
        liveExploration: null,
        currentMilestone: clearTransient ? null : state.currentMilestone,
      };
    }

    case 'CLEAR_ERROR': {
      return { ...state, error: null };
    }

    case 'SET_INPUT': {
      // 斜杠命令联想：`/` 开头且尚未输入参数（无空格）时，按已输入字母过滤命令列表
      const value = action.value;
      const trimmed = value.trim();
      let slashSuggestions: SlashSuggestions | null = null;
      if (trimmed.startsWith('/') && !/\s/.test(value)) {
        const matches = SLASH_COMMANDS.filter(c =>
          c.toLowerCase().startsWith(trimmed.toLowerCase()),
        );
        if (matches.length > 0) {
          const prevSelected = state.slashSuggestions?.selected ?? 0;
          slashSuggestions = {
            matches,
            selected: Math.min(prevSelected, matches.length - 1),
          };
        }
      }
      return { ...state, inputValue: value, slashSuggestions };
    }

    case 'SET_SLASH': {
      return { ...state, slashSuggestions: action.slashSuggestions };
    }

    case 'SLASH_SELECT': {
      if (!state.slashSuggestions || state.slashSuggestions.matches.length === 0) return state;
      const count = state.slashSuggestions.matches.length;
      const selected = Math.max(0, Math.min(action.index, count - 1));
      return { ...state, slashSuggestions: { ...state.slashSuggestions, selected } };
    }

    case 'DIFF_SHOW': {
      return { ...state, phase: 'diff' };
    }

    default:
      return state;
  }
}

function canStartTurn(state: AppState): boolean {
  return !state.exitRequested && state.activeTurn === null && state.phase === 'idle'
    && !state.taskIsolationChecking && !state.compactRequest && !isManagementPanelOpen(state);
}

function canStartQueuedTurn(state: AppState): boolean {
  return state.queue.length > 0 && !state.queuePaused && canStartTurn(state);
}

function canStartExplicitTurn(state: AppState): boolean {
  return canStartTurn(state) && (state.queuePaused || state.queue.length === 0);
}

function pauseActiveGoal(goal: AppState['goal']): AppState['goal'] {
  return goal?.status === 'active' ? { ...goal, status: 'paused' } : goal;
}

function acceptInput(state: AppState, input: string): AppState {
  return {
    ...state,
    inputHistory: state.inputHistory.at(-1) === input
      ? state.inputHistory
      : [...state.inputHistory.slice(-99), input],
    inputValue: '',
    slashSuggestions: null,
    taskIsolationChecking: false,
    notice: null,
  };
}

function startTurn(state: AppState, input?: string): AppState {
  const flushed = flushStreamState(state);
  const turnId = state.submitSeq + 1;
  const submittedAt = Date.now();
  return {
    ...state,
    ...flushed,
    history: input === undefined ? flushed.history
      : [...flushed.history, { key: `user-turn-${turnId}`, role: 'user', content: input, ts: submittedAt }],
    messages: input === undefined ? state.messages : [...state.messages, { role: 'user', content: input, submittedAt }],
    phase: 'thinking',
    toolStatuses: [],
    liveExploration: null,
    error: null,
    notice: null,
    submitSeq: turnId,
    activeTurn: turnId,
    continuingTurn: input === undefined,
    continuationPaused: false,
    turnStopping: false,
    sendNowPending: false,
  };
}

function addSystemMessage(
  state: AppState,
  content: string,
  systemKind: SystemMessageKind = 'info',
): AppState {
  return {
    ...state,
    history: [...state.history, {
      key: `system-${Date.now()}-${++systemMessageSequence}`,
      role: 'system',
      content,
      systemKind,
      ts: Date.now(),
    }],
  };
}

/**
 * 工具终态同时写入动态状态与静态步骤。
 * 仅 running -> terminal 的第一次转换会追加 history，避免重复回调产生重复行。
 */
function finalizeToolStep(
  state: AppState,
  id: string,
  outcome: 'done' | 'error',
  detailOverride?: string,
  statusDetailOverride?: string,
  recordHistory = true,
): AppState {
  const active = state.toolStatuses.find(status => status.id === id);
  if (!active || active.state !== 'running') return state;

  const endTime = Date.now();
  const detail = detailOverride || active.detail;
  const step: HistoryItem = {
    key: `tool-step-${id}`,
    role: 'tool-step',
    content: '',
    toolStep: {
      id,
      name: active.name,
      detail,
      outcome,
      durationMs: Math.max(0, endTime - active.startTime),
    },
  };

  return {
    ...state,
    history: recordHistory ? [...state.history, step] : state.history,
    toolStatuses: state.toolStatuses.map(status =>
      status.id === id
        ? {
            ...status,
            state: outcome,
            detail: statusDetailOverride || detail,
            endTime,
          }
        : status
    ),
  };
}

function appendTranscript(state: AppState, source: string): HistoryItem[] {
  if (!source.trim()) return state.history;
  return [...state.history, {
    key: `assistant-live-${state.history.length}`,
    role: 'assistant',
    content: source,
    assistantPosition: state.streamPosition,
  }];
}

function flushStreamState(state: AppState): Pick<AppState, 'history' | 'streamingTail' | 'streamPosition'> {
  return { history: appendTranscript(state, state.streamingTail), streamingTail: '', streamPosition: 'start' };
}

// ===== Helpers =====

export function messagesToHistory(
  msgs: Array<import('@shenlan/core').Message>,
  options?: { toolOutput?: ToolOutputMode; language?: Lang },
): HistoryItem[] {
  const mode: ToolOutputMode = options?.toolOutput ?? 'compact';
  const language = options?.language;
  const history: HistoryItem[] = [];
  const callInfoById = new Map<string, { name: string; command?: string; detail: string }>();
  let lastShell: { command: string; output: string; itemIndex: number } | null = null;
  let pendingExplore: { reads: number; searches: number; commands: number; web: number; singleFile?: string } | null = null;

  const flushPendingExplore = (seed: number) => {
    if (!pendingExplore) return;
    const summary: ExplorationSummary = {
      reads: pendingExplore.reads,
      searches: pendingExplore.searches,
      commands: pendingExplore.commands,
      ...(pendingExplore.web > 0 ? { web: pendingExplore.web } : {}),
      ...(pendingExplore.reads === 1 && pendingExplore.searches === 0 && pendingExplore.commands === 0 && pendingExplore.web === 0 && pendingExplore.singleFile
        ? { singleFile: pendingExplore.singleFile }
        : {}),
    };
    pendingExplore = null;
    history.push({
      key: `explore-resume-${seed}`,
      role: 'tool',
      content: formatExplorationSummary(summary, language),
      exploration: summary,
    });
  };

  for (const [index, message] of msgs.entries()) {
    for (const call of message.tool_calls ?? []) {
      try {
        const args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
        const command = call.function.name === 'shell' && typeof args.command === 'string'
          ? args.command.trim()
          : undefined;
        const detail = typeof args.file_path === 'string'
          ? args.file_path
          : typeof args.pattern === 'string'
            ? args.pattern
            : typeof args.query === 'string'
              ? args.query
              : command ?? '';
        callInfoById.set(call.id, { name: call.function.name, command, detail });
      } catch {
        callInfoById.set(call.id, { name: call.function.name, detail: '' });
      }
    }
    if (message.role === 'system' || !message.content) continue;

    const content = typeof message.content === 'string' ? message.content : messageTextOf(message);
    if (isShellTaskMessage(message)) {
      flushPendingExplore(index);
      lastShell = null;
      history.push({ key: `shell-event-${index}`, role: 'system', content: content.split('\n', 1)[0]! });
      continue;
    }

    const callInfo = message.role === 'tool' && message.tool_call_id
      ? callInfoById.get(message.tool_call_id)
      : undefined;

    if (mode === 'compact' && message.role === 'tool' && callInfo) {
      const kind = classifyToolForDisplay(callInfo.name, callInfo.command);
      const looksFailed = /^Error:|^✖|Command (?:exited with code|failed to start|timed out)/im.test(content);

      if (kind === 'meta-hidden' && !looksFailed) {
        continue;
      }

      if (kind === 'milestone-tool') {
        flushPendingExplore(index);
        const parsed = parseTaskProgressResult(content);
        if (parsed) {
          if (parsed.kind !== 'todo') {
            history.push({
              key: `milestone-resume-${index}`,
              role: 'tool',
              content: `${parsed.kind} ${parsed.status} — ${parsed.title}${parsed.details ? ` (${parsed.details})` : ''}`,
              toolError: parsed.status === 'failed' || undefined,
              milestone: parsed,
            });
          }
          continue;
        }
      }

      if (kind === 'explore' && !looksFailed) {
        if (!pendingExplore) pendingExplore = { reads: 0, searches: 0, commands: 0, web: 0 };
        if (callInfo.name === 'read') {
          pendingExplore.reads += 1;
          if (pendingExplore.reads === 1) pendingExplore.singleFile = shortPathName(callInfo.detail);
        } else if (callInfo.name === 'glob' || callInfo.name === 'search') {
          pendingExplore.searches += 1;
        } else if (callInfo.name === 'web_search' || callInfo.name === 'web_fetch' || callInfo.name === 'tavily_search') {
          pendingExplore.web += 1;
        } else if (callInfo.name === 'shell') {
          pendingExplore.commands += 1;
        }
        continue;
      }

      flushPendingExplore(index);
      if (callInfo.name === 'shell' && callInfo.command !== undefined) {
        const card = buildBashCard({
          command: callInfo.command,
          output: content,
          failed: looksFailed,
          language,
        });
        const statusPrefix = card.label
          ? `${card.label} ${card.outcome === 'failed' ? 'failed' : card.outcome === 'background' ? 'running in background' : 'finished'}`
          : `Bash(${card.command})`;
        history.push({
          key: `bash-resume-${index}`,
          role: 'tool',
          content: [statusPrefix, ...card.lines].join('\n'),
          toolError: card.outcome === 'failed' || undefined,
          bashCard: card,
        });
        continue;
      }

      history.push({
        key: `tool-${index}`,
        role: 'tool',
        content,
        toolError: looksFailed || undefined,
      });
      continue;
    }

    flushPendingExplore(index);
    const shellCommand = callInfo?.name === 'shell' ? callInfo.command : undefined;
    if (shellCommand !== undefined) {
      const activities = shellActivities(shellCommand);
      if (activities.length) {
        lastShell = null;
        const result = shellActivityLines({ id: String(index), activities, phase: 'finished', output: content });
        for (const [lineIndex, line] of result.lines.entries()) {
          history.push({ key: `activity-${index}-${lineIndex}`, role: 'tool', content: line, toolError: result.failed || undefined });
        }
        continue;
      }
      const previous: { command: string; output: string; itemIndex: number } | null =
        lastShell && lastShell.command === shellCommand ? lastShell : null;
      const output = content;
      const renderedOutput = previous
        ? formatShellOutputChange(previous.output, output)
        : output.split('\n').find(line => line.trim())?.trim() || '(no output)';
      const shellItem: HistoryItem = {
        key: `tool-shell-${index}`,
        role: 'tool',
        content: `shell ${shellCommand}: ${renderedOutput}`,
      };
      let itemIndex: number;
      if (previous) {
        itemIndex = previous.itemIndex;
        history[itemIndex] = shellItem;
      } else {
        itemIndex = history.length;
        history.push(shellItem);
      }
      lastShell = { command: shellCommand, output, itemIndex };
      continue;
    }

    lastShell = null;
    history.push({
      key: `${message.role}-${index}`,
      role: message.role as HistoryItem['role'],
      content,
      ...(message.submittedAt !== undefined ? { ts: message.submittedAt } : {}),
    });
  }
  flushPendingExplore(msgs.length);
  return history;
}

// ===== /goal 辅助 =====

const GOAL_BLOCK_RE = /<!-- shenlan-goal -->[\s\S]*?<!-- \/shenlan-goal -->/;

/** 从 system 消息中提取 goal（--resume 时从 JSONL 恢复） */
export function extractGoalFromMessages(
  msgs: Array<import('@shenlan/core').Message>,
): AppState['goal'] {
  for (const m of msgs) {
    if (m.role !== 'system' || !m.content) continue;
    const sysContent = typeof m.content === 'string' ? m.content : '';
    const block = sysContent.match(GOAL_BLOCK_RE);
    if (!block) continue;
    const inner = block[0]
      .replace(/<!-- shenlan-goal -->/, '')
      .replace(/<!-- \/shenlan-goal -->/, '');
    // 目标文本在「## 当前目标（goal mode）」与固定指令行之间
    const goalMatch = inner.match(/## 当前目标（goal mode）\s*\n([\s\S]*?)\n?\s*持续执行直到目标达成/);
    const text = (goalMatch ? goalMatch[1] : inner.replace(/^## 当前目标（goal mode）\s*/, '').trim()).trim();
    if (text) return { text, status: 'active' };
  }
  return null;
}

/** 移除 system 消息里的 goal 段落（/goal clear） */
export function stripGoalBlock(content: string): string {
  return content.replace(GOAL_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}
