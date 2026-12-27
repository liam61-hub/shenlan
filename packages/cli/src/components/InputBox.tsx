/**
 * 输入框 — useInput + usePaste (Ink 原生，保持 app 存活)
 */
import { Text, Box } from 'ink';
import { useInput, usePaste } from 'ink';
import { useContext, useEffect, useRef, useState } from 'react';
import { AppContext, isManagementPanelOpen, mcpMenuFor, securityMenuLength, type ModelOption, type SystemMessageKind } from '../context.js';
import { modeLabel, getMode, type RunMode } from '../mode.js';
import { getCompressionHistory, resetCompressionState, clearSessionApprovals } from '../repl.js';
import { abortActiveLoop } from '../hooks/useAgentLoop.js';
import { isSlashCommand, SLASH_COMMANDS, slashCommandDescriptions } from '../slash-commands.js';
import {
  expandInputEvents,
  normalizePastedText,
  insertAt,
  cursorToLineCol,
  inputWindow,
  displayCol,
  inputWindowH,
  sliceToDisplayWidth,
  shouldCollapsePaste,
  storePasteContent,
  expandPasteTokens,
  expandPasteTokensAt,
  hasPastePlaceholder,
  clearPasteStore,
  shouldSyncInputValue,
  type ExpandedKey,
} from '../input-events.js';
import { CONFIRM_MAX, maxInputLines, SLASH_MAX, slashWindowStart } from '../dynamic-budget.js';
import { debugLog } from '@shenlan/core';
import { resetViewportToTop } from '../screen-reset.js';
import { runAgents } from '../agents.js';
import { runMcpSlashCommand } from '../mcp.js';
import { getAllSkills } from '../skills.js';
import {
  listMcpServers,
  setMcpServerEnabled,
  connectMcpServer,
  refreshMcpServers,
  type McpServerStatus,
} from '@shenlan/core';
import { dividerText } from './Divider.js';
import { buildConfirmTitle, buildConfirmOptions } from '../confirm-options.js';
import { stepQuestionPrompt } from '../question-prompt.js';
import { confirmationDetails, shellScopeRows } from './ConfirmPrompt.js';
import { permissionsCommand } from '../commands/permissions.js';
import {
  listSessions, listTrash, emptyTrash, restoreFromTrash, purgeExpiredTrash,
  snapshotCount, undoS,
  clearTodos, clearPlan, getAgentTaskEpoch, cancelAgentTask,
  getSessionCost, resetSessionCost, savePlan,
  updateConfig,
  projectMemoryDir, loadConfig, messageTextOf,
  resolveModelProvider, resolveApiKey, catalogModel,
  setSafetyConfig, setAgentConfig,
} from '@shenlan/core';
import {
  modelCommand,
  buildModelOptions,
  setModelEffort,
  getCachedLiveModels,
  refreshLiveModels,
  clearLiveModelCache,
} from '../commands/model.js';
import { buildStatusReport } from '../commands/status.js';
import {
  cleanupWorkspace,
  formatCleanupReport,
  formatTrashEmptied,
  formatTrashList,
  formatTrashRestored,
  formatTrashUsage,
} from '../commands/maintenance.js';
import {
  configCommand,
  completeConfigKey,
  buildConfigRows,
  configPanelSet,
  configPanelUnset,
  reloadConfigInPlace,
} from '../commands/config.js';
import { auditReport } from '../commands/audit.js';
import { providerById } from '../providers.js';
import { buildContextReport } from '../commands/context-report.js';
import { pitfallReport, pitfallAdd, importPitfallsFromAgentDocs } from '../commands/pitfall.js';
import {
  buildKeyProviders,
  saveProviderKey,
  saveProviderBaseUrl,
  saveProviderModels,
  saveCustomProvider,
  deleteProviderKey,
  deleteProviderBaseUrl,
  testConnectivity,
  providerDef,
  resolveModelChoice,
  maskKey,
  savePresetModel,
  verifyPresetModel,
} from '../keys.js';
import {
  hookStatus,
  installPreCommitHook,
  uninstallPreCommitHook,
  scanStaged,
  trackedSensitiveFiles,
  formatHits,
} from '../security.js';
import { securityMenu } from './SecurityPanel.js';
import { KEYS_UI, MODEL_UI, MCP_UI, ONBOARDING_UI, QUEUE_UI, REPL_UI, SECURITY_UI, SLASH_UI, STATUS_LINE_UI, UI, langOf } from '../i18n.js';
import { MCP_COMMAND_UI } from '../command-ui.js';
import {
  memoryAutoSave,
  memoryPreferencesCommand,
  setMemoryAutoSave,
  listMemories,
  removeMemory,
  openMemoryDir,
  editMemory,
} from '../commands/memory.js';
import { getModelContextWindow, getEffectiveModel, getPolicy, lockModel, resetSessionSticky, initRoutingFromConfig } from '../router.js';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { formatTokens } from '../render.js';
import { capLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';
import { buildStatusLine, getAgentsShortcutHint } from '../status-line.js';
import {
  computeFooterAgentsLayout,
  formatFooterAgentRow,
  formatFooterHintRow,
  formatFooterOverflowRow,
  runningAgentTasks,
} from '../agents-footer.js';
import { isQueueSendNowShortcut } from '../queue-shortcut.js';
import { checkForUpdate, formatUpdateResult } from '../update-check.js';
import { VERSION } from '../version.js';

const PROMPT = '❯ ';
const FOOTER_MODE_COLORS = {
  auto: 'green',
  plan: 'yellow',
  bypassPermissions: 'red',
} satisfies Record<RunMode, string>;

/** /memory rm 确认弹窗的待删条目（确认后执行删除） */
let pendingMemoryDelete: { name: string; scope: 'project' | 'global' } | null = null;

export function InputBox() {
  const {
    state, dispatch, mode, config, model, termWidth, termHeight, projectPath = process.cwd(),
    submitUserInput, sendNowInput, resolveTaskIsolation, cancelTaskIsolation,
  } = useContext(AppContext);
  const phase = state.phase;
  const doExit = () => dispatch({ type: 'EXIT_APP' });
  const stopTurn = () => {
    dispatch({ type: 'STOP_TURN' });
    abortActiveLoop();
  };
  const isConfirming = phase === 'confirming';
  const panelOpen = isManagementPanelOpen(state);
  const language = langOf(config.language);

  /** 引导完成/跳过：持久化到全局配置（0600），下次启动不再自动弹出 */
  const markOnboardingDone = (tipsSeen: boolean) => {
    try {
      updateConfig({ onboarding: { done: true, tipsSeen } }, { scope: 'global' });
    } catch { /* 写失败不阻塞本次使用 */ }
    config.onboarding = { done: true, tipsSeen };
  };

  const [cursor, setCursor] = useState(0);
  const nativeSetupRequest = useRef(0);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [inputValue, setInputValue] = useState(state.inputValue);
  const draft = useRef({ value: state.inputValue, cursor: 0 });
  const syncedInputValueRef = useRef(state.inputValue);
  useEffect(() => {
    if (syncedInputValueRef.current === state.inputValue) return;
    syncedInputValueRef.current = state.inputValue;
    if (draft.current.value !== state.inputValue) {
      draft.current = { value: state.inputValue, cursor: state.inputValue.length };
      setInputValue(state.inputValue);
      setCursor(state.inputValue.length);
    }
  }, [state.inputValue]);
  // 面板选中项 ref：Ink 把同一块输入拆成多次 useInput 回调且共用同一批
  // React 状态（dispatch 异步），连续按键（如 ↓+Enter）会读到旧快照；
  // ref 在 dispatch 时同步更新，跨回调保持最新值，render 后再与 state 对齐。
  const mcpListSelRef = useRef(0);
  const mcpMenuSelRef = useRef(0);
  const skillsSelRef = useRef(0);
  const slashSelRef = useRef(0);
  const modelSelRef = useRef(0);
  const modelEffortRef = useRef<Record<string, ModelOption['effort'] | 'default'>>({});
  const modelRefreshSeqRef = useRef(0);
  const keysSelRef = useRef(0);
  const securitySelRef = useRef(0);
  const configSelRef = useRef(0);
  const agentsPanelSelRef = useRef<number | null>(null);
  const footerAgentSelRef = useRef<number | null>(null);
  const runningAgents = runningAgentTasks(state.agentTasks);
  const [footerNow, setFooterNow] = useState(() => Date.now());
  const footerActive = runningAgents.length > 0 && !panelOpen && !isConfirming;

  useEffect(() => {
    if (!footerActive) return;
    setFooterNow(Date.now());
    const timer = setInterval(() => setFooterNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [footerActive]);

  useEffect(() => {
    mcpListSelRef.current = state.mcpPanel?.selected ?? 0;
    mcpMenuSelRef.current = state.mcpPanel?.detailMenu ?? 0;
    skillsSelRef.current = state.skillsPanel?.selected ?? 0;
    slashSelRef.current = state.slashSuggestions?.selected ?? 0;
    modelSelRef.current = state.modelPanel?.selected ?? 0;
    modelEffortRef.current = state.modelPanel?.effortDraft ?? {};
    keysSelRef.current = state.keysPanel?.selected ?? 0;
    securitySelRef.current = state.securityPanel?.selected ?? 0;
    configSelRef.current = state.configPanel?.selected ?? 0;
    agentsPanelSelRef.current = state.agentsPanel ?? null;
    footerAgentSelRef.current = state.footerAgentIndex ?? null;
  }, [state.mcpPanel, state.skillsPanel, state.slashSuggestions, state.modelPanel, state.keysPanel, state.securityPanel, state.configPanel, state.agentsPanel, state.footerAgentIndex]);

  function triggerModelRefresh(force: boolean, emitStart: boolean): void {
    const seq = ++modelRefreshSeqRef.current;
    const modelUi = MODEL_UI[language];
    if (emitStart) dispatch({ type: 'MODEL_PANEL_REFRESH_START' });
    refreshLiveModels(config, { force }).then((result) => {
      if (seq !== modelRefreshSeqRef.current) return;
      const models = buildModelOptions(config, language, result.liveModels);
      const availableCount = models.filter(m => m.kind === 'model').length;
      const notice = result.succeeded.length > 0 && result.failed.length > 0
        ? modelUi.refreshPartial(result.succeeded.length, result.failed.length)
        : result.succeeded.length > 0
          ? modelUi.refreshed(availableCount)
          : result.failed.length > 0
            ? modelUi.refreshFallback
            : undefined;
      dispatch({ type: 'MODEL_PANEL_REFRESH_DONE', models, notice });
    }).catch(() => {
      if (seq !== modelRefreshSeqRef.current) return;
      const cached = getCachedLiveModels(config);
      dispatch({
        type: 'MODEL_PANEL_REFRESH_DONE',
        models: buildModelOptions(config, language, cached.liveModels),
        notice: modelUi.refreshFallback,
      });
    });
  }

  // ===== Slash commands =====
  function handleSlash(cmd: string): boolean {
    const [name, ...rest] = cmd.trim().split(/\s+/);
    const args = rest.join(' ');
    const ui = REPL_UI[language];
    function reply(s: string, systemKind: SystemMessageKind = 'info') {
      dispatch({ type: 'ADD_SYSTEM_MSG', content: s, systemKind });
    }
    // modelCommand 返回 chalk 着色文本，system 消息渲染器不做 ANSI 剥离，这里去掉颜色码
    function replyPlain(s: string, systemKind: SystemMessageKind = 'info') {
      reply(`  ${s.replace(/\u001b\[[0-9;]*m/g, '')}`, systemKind);
    }

    switch (name.toLowerCase()) {
      case '/quit': case '/exit': case '/q': doExit(); return true;
      case '/help': case '/h':
        reply(ui.help); return false;
      case '/queue': {
        switch (args.toLowerCase()) {
          case '': dispatch({ type: 'QUEUE_SHOW', language }); break;
          case 'resume': dispatch({ type: 'QUEUE_RESUME', language }); break;
          case 'clear': dispatch({ type: 'QUEUE_CLEAR', language }); break;
          default: reply(ui.queueUsage);
        }
        return false;
      }
      case '/update': {
        reply(ui.checkingUpdates);
        checkForUpdate(VERSION, { force: true }).then(result => {
          dispatch({
            type: 'ADD_SYSTEM_MSG',
            content: `  ${formatUpdateResult(result, language)}`,
            systemKind: result.status === 'error' ? 'error' : 'info',
          });
        }).catch(err => {
          dispatch({
            type: 'ADD_SYSTEM_MSG',
            content: ui.updateFailed((err as Error).message),
            systemKind: 'error',
          });
        });
        return false;
      }
      case '/config': {
        if (!args.trim()) {
          dispatch({ type: 'CONFIG_PANEL_OPEN', rows: buildConfigRows(config, process.cwd()) });
          return false;
        }
        const output = configCommand(args, process.cwd());
        const [subcommand, key] = args.trim().split(/\s+/);
        if (subcommand?.toLowerCase() === 'set' || subcommand?.toLowerCase() === 'unset') {
          reloadConfigInPlace(config);
          if (key === 'permissions.mode' && getMode() !== 'plan') {
            dispatch({ type: 'SET_MODE', mode: config.permissions.mode });
          }
          if (key?.startsWith('routing.')) {
            initRoutingFromConfig(config);
            dispatch({ type: 'SET_MODEL', model: getEffectiveModel() });
          }
          if (key === 'ui.toolOutput') {
            dispatch({ type: 'SET_TOOL_OUTPUT_MODE', mode: config.ui?.toolOutput ?? 'compact' });
          }
          setSafetyConfig(config);
          setAgentConfig(config, getEffectiveModel());
        }
        replyPlain(output);
        return false;
      }
      case '/model': {
        if (!args.trim()) {
          const cached = getCachedLiveModels(config);
          const models = buildModelOptions(config, language, cached.liveModels);
          modelEffortRef.current = Object.fromEntries(models
            .filter(option => option.effortLevels?.length)
            .map(option => [option.model, option.effort ?? 'default']));
          const shouldRefresh = cached.hasTargets && cached.needsRefresh;
          dispatch({ type: 'MODEL_PANEL_OPEN', models, refreshing: shouldRefresh });
          if (shouldRefresh) triggerModelRefresh(false, false);
          return false;
        }
        const out = modelCommand(args, language);
        replyPlain(out);
        // 状态行/顶部头部与实际生效模型同步（/model 会重置会话粘性）
        dispatch({ type: 'SET_MODEL', model: getEffectiveModel() });
        return false;
      }
      case '/mcp': {
        if (!args.trim()) {
          dispatch({ type: 'MCP_PANEL_OPEN', servers: listMcpServers(process.cwd()) });
          return false;
        }
        runMcpSlashCommand(args, reply, process.cwd(), language).catch(err => {
          dispatch({
            type: 'ADD_SYSTEM_MSG',
            content: ui.mcpError((err as Error).message),
            systemKind: 'error',
          });
        });
        return false;
      }
      case '/skills': {
        dispatch({ type: 'SKILLS_PANEL_OPEN', skills: getAllSkills(process.cwd()) });
        return false;
      }
      case '/keys': {
        dispatch({ type: 'KEYS_PANEL_OPEN', providers: buildKeyProviders(config, language) });
        return false;
      }
      case '/security': {
        dispatch({
          type: 'SECURITY_PANEL_OPEN',
          hook: hookStatus(process.cwd()),
          trackedSensitive: trackedSensitiveFiles(process.cwd()),
        });
        return false;
      }
      case '/goal': {
        const arg = args.trim();
        if (!arg) {
          if (state.goal) {
            const st = state.goal.status === 'active' ? ui.goal.active : state.goal.status === 'paused' ? ui.goal.paused : ui.goal.completed;
            reply(ui.goal.status(st, state.goal.text));
          } else {
            reply(ui.goal.unsetUsage, 'warning');
          }
          return false;
        }
        if (arg === 'pause') {
          if (!state.goal) { reply(ui.goal.unset, 'warning'); return false; }
          dispatch({ type: 'GOAL_PAUSE' });
          reply(ui.goal.pausedNotice, 'success');
          return false;
        }
        if (arg === 'resume') {
          if (!state.goal) { reply(ui.goal.unset, 'warning'); return false; }
          if (state.goal.status === 'active') { reply(ui.goal.alreadyActive); return false; }
          dispatch({ type: 'GOAL_RESUME', language });
          return false;
        }
        if (arg === 'clear') {
          if (state.activeTurn !== null) stopTurn();
          dispatch({ type: 'GOAL_CLEAR' });
          reply(ui.goal.cleared, 'success');
          return false;
        }
        // 设置新目标：作为用户消息提交，触发 agent 循环（goal 模式）
        dispatch({ type: 'GOAL_SET', text: arg, language });
        return false;
      }
      case '/plan':
        if (args === 'save' || args.startsWith('save ')) {
          const explicitTitle = args.slice(4).trim();
          const firstUser = state.messages.find(m => m.role === 'user')
            ? messageTextOf(state.messages.find(m => m.role === 'user')!) : '';
          try {
            const saved = savePlan(join(process.cwd(), '.shenlan', 'plans'), {
              title: explicitTitle || firstUser,
              sessionId: state.sessionId,
              model,
              cwd: process.cwd(),
              language,
            });
            reply(ui.plan.saved(saved.filename, saved.steps), 'success');
          } catch (e) {
            reply(`  ${(e as Error).message}`, 'error');
          }
          return false;
        }
        if (args === 'off') {
          dispatch({ type: 'SET_MODE', mode: 'auto' });
          reply(ui.plan.normal);
          return false;
        }
        dispatch({ type: 'SET_MODE', mode: 'plan' });
        reply(ui.plan.planMode);
        return false;
      case '/memory': {
        const rawArg = args.trim();
        const arg = rawArg.toLowerCase();
        if (arg === 'preferences' || arg.startsWith('preferences ') || arg === 'forget' || arg.startsWith('forget ') || arg === 'correct' || arg.startsWith('correct ')) {
          void memoryPreferencesCommand(rawArg, projectPath, language).then((res) => {
            if (!res) return;
            dispatch({ type: 'ADD_SYSTEM_MSG', content: res.content, systemKind: res.kind });
          }).catch((err: unknown) => {
            dispatch({
              type: 'ADD_SYSTEM_MSG',
              content: `  ${err instanceof Error ? err.message : String(err)}`,
              systemKind: 'error',
            });
          });
          return false;
        }
        if (arg === 'on' || arg === 'off') {
          const enabled = arg === 'on';
          try {
            const { file } = setMemoryAutoSave(enabled, process.cwd());
            // 立即影响下次 LLM 调用的工具可见性：同步内存中的 config 对象
            config.memory = { autoSave: enabled };
            reply(ui.memory.auto(enabled, file), 'success');
          } catch (err) {
            reply(`  ${(err as Error).message}`, 'error');
          }
          return false;
        }
        if (arg.startsWith('rm ')) {
          if (state.activeTurn !== null) {
            reply(ui.memory.waitForDelete, 'warning');
            return false;
          }
          const target = arg.slice(3).trim();
          if (!target) {
            reply(ui.memory.usageRm);
            return false;
          }
          const entry = listMemories(process.cwd()).find((e) => e.name === target);
          if (!entry) {
            reply(ui.memory.notFound(target), 'warning');
            return false;
          }
          pendingMemoryDelete = entry;
          const language = langOf(config.language);
          dispatch({
            type: 'CONFIRM_PROMPT',
            prompt: {
              kind: 'delete',
              language,
              title: buildConfirmTitle('delete', language),
              detail: [`${language === 'zh-CN' ? (entry.scope === 'project' ? '项目' : '全局') + '记忆：' : (entry.scope === 'project' ? 'Project memory: ' : 'Global memory: ')}${entry.name}.md`],
              toolName: 'memory_save',
              description: `Delete memory ${entry.name}`,
              options: buildConfirmOptions('delete', {}, language),
              selected: 0,
              feedbackMode: false,
              feedbackText: '',
            },
          });
          return false;
        }
        if (arg === 'open') {
          reply(ui.memory.openingDirectory);
          openMemoryDir(process.cwd()).then((r) => {
            dispatch({
              type: 'ADD_SYSTEM_MSG',
              content: r.opened
                ? ui.memory.directoryOpened(projectMemoryDir(process.cwd()))
                : ui.memory.openFailed(r.message || ui.memory.unknownError),
              systemKind: r.opened ? 'success' : 'error',
            });
          });
          return false;
        }
        if (arg.startsWith('edit ')) {
          const target = arg.slice(5).trim();
          if (!target) {
            reply(ui.memory.usageEdit);
            return false;
          }
          reply(ui.memory.opening(target));
          editMemory(target, process.cwd(), language).then((r) => {
            dispatch({
              type: 'ADD_SYSTEM_MSG',
              content: r.opened
                ? ui.memory.opened(target)
                : ui.memory.openFailed(r.message || ui.memory.unknownError),
              systemKind: r.opened ? 'success' : 'error',
            });
          });
          return false;
        }
        try {
          const auto = memoryAutoSave(config);
          const entries = listMemories(process.cwd());
          const lines = [language === 'zh-CN'
            ? `  自动记忆：${auto ? '开启' : '关闭'}（/memory on|off 切换）`
            : `  Auto memory: ${auto ? 'ON' : 'OFF'} (/memory on|off to toggle)`];
          if (entries.length > 0) {
            lines.push(...entries.map((e) => `  ${e.name} — ${e.description} (${UI[language].scopeLabel(e.scope)})`));
          } else {
            lines.push(ui.memory.noMemories);
            lines.push(ui.memory.globalLocation);
            lines.push(ui.memory.projectLocation);
          }
          reply(lines.join('\n'));
        } catch { reply(ui.memory.error, 'error'); }
        return false;
      }
      case '/permissions': {
        const p = config.permissions;
        const mode = getMode();
        const modeDesc = ui.permissions.modeDescription(mode);
        void permissionsCommand(rest, projectPath, language, process.cwd()).then(result => {
          const none = language === 'zh-CN' ? '无' : 'none';
          const header = rest.length === 0 ? [
            ui.permissions.mode(modeLabel(mode), mode, modeDesc),
            ui.permissions.allow(p.allow.join(', ') || none),
            ui.permissions.deny(p.deny.join(', ') || none),
          ] : [];
          reply([...header, result.content].join('\n'), result.kind);
        });
        return false;
      }
      case '/sessions': {
        const ss = listSessions(); reply(ss.length ? ss.slice(0,10).map(s => `  ${s.id} ${(s.title||'').slice(0,40)}`).join('\n') : ui.sessionsNone); return false;
      }
      case '/status': {
        const providerId = resolveModelProvider(config, model);
        const provider = providerById(providerId)?.name ?? providerId;
        reply(buildStatusReport({
          model,
          provider,
          routing: getPolicy(),
          mode: getMode(),
          cwd: projectPath,
          sessionId: state.sessionId,
          messages: state.messages,
          contextWindow: catalogModel(model)?.contextWindow ?? 0,
          usage: getSessionCost(),
        }, language).join('\n'));
        return false;
      }
      case '/cost': {
        const c = getSessionCost();
        if (c.calls > 0) {
          const lines = [ui.cost.session(formatTokens(c.promptTokens), formatTokens(c.completionTokens), formatTokens(c.promptTokens + c.completionTokens), c.calls)];
          for (const item of c.byModel) {
            lines.push(ui.cost.model(item.model, formatTokens(item.promptTokens), formatTokens(item.completionTokens), item.calls));
          }
          reply(lines.join('\n'));
        } else {
          reply(ui.cost.noUsage);
        }
        return false;
      }
      case '/context': {
        reply(buildContextReport({
          messages: state.messages,
          config,
          model,
          contextWindow: getModelContextWindow(model),
          history: getCompressionHistory(),
        }, language).join('\n'));
        return false;
      }
      case '/compact': {
        dispatch({ type: 'COMPACT_START', focus: args.trim() || undefined, language });
        return false;
      }
      case '/verbose': {
        const arg = args.trim().toLowerCase();
        const current = state.toolOutputMode ?? config.ui?.toolOutput ?? 'compact';
        let nextMode: 'compact' | 'verbose';
        if (!arg) {
          nextMode = current === 'verbose' ? 'compact' : 'verbose';
        } else if (arg === 'on' || arg === 'verbose') {
          nextMode = 'verbose';
        } else if (arg === 'off' || arg === 'compact') {
          nextMode = 'compact';
        } else {
          reply(ui.verbose.usage, 'warning');
          return false;
        }
        dispatch({ type: 'SET_TOOL_OUTPUT_MODE', mode: nextMode });
        reply(nextMode === 'verbose' ? ui.verbose.verbose : ui.verbose.compact, 'info');
        return false;
      }
      case '/undo': {
        const count = snapshotCount();
        if (!count) { reply(ui.undo.none, 'warning'); return false; }
        const restored = undoS();
        reply(
          restored ? ui.undo.restored(restored.file) : ui.undo.failed,
          restored ? 'success' : 'warning',
        );
        return false;
      }
      case '/pitfall': {
        const pfArgs = args.trim();
        if (pfArgs.startsWith('add ')) {
          const title = pitfallAdd(process.cwd(), pfArgs.slice(4).trim());
          reply(title ? ui.pitfall.added(title) : ui.pitfall.empty, title ? 'success' : 'warning');
        } else if (pfArgs === 'import') {
          const r = importPitfallsFromAgentDocs(process.cwd());
          reply(
            ui.pitfall.imported(r.imported, r.skipped),
            r.imported > 0 ? 'success' : 'info',
          );
        } else {
          replyPlain(pitfallReport(process.cwd(), language));
        }
        return false;
      }
      case '/trash': {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || 'list').toLowerCase();
        if (sub === 'empty') {
          reply(formatTrashEmptied(emptyTrash(), language), 'success');
        } else if (sub === 'restore') {
          const id = parts[1];
          if (!id) {
            reply(formatTrashUsage(language, 'slash'), 'warning');
          } else {
            const ok = restoreFromTrash(id);
            reply(formatTrashRestored(id, ok, language), ok ? 'success' : 'error');
          }
        } else if (sub === 'list') {
          purgeExpiredTrash(config.actionSafety?.trashRetentionDays);
          reply(formatTrashList(listTrash(), language, 'slash'));
        } else {
          reply(formatTrashUsage(language, 'slash'), 'warning');
        }
        return false;
      }
      case '/cleanup': {
        const result = cleanupWorkspace(process.cwd(), {
          retentionDays: config.actionSafety?.trashRetentionDays,
        });
        reply(formatCleanupReport(result, language), 'success');
        return false;
      }
      case '/agents': case '/a': {
        const task = cmd.trim().slice(name.length).trim();
        if (!task) { dispatch({ type: 'AGENTS_PANEL_OPEN' }); return false; }
        reply(ui.agents.starting);
        const taskEpoch = getAgentTaskEpoch();
        const sameContext = () => getAgentTaskEpoch() === taskEpoch;
        runAgents(task, config, progress => {
          if (sameContext()) reply(`  ⬡ ${progress}`);
        }).then(result => {
          if (sameContext()) reply(result);
        }).catch(err => {
          if (sameContext()) reply(ui.agents.error(err.message), 'error');
        });
        return false;
      }
      case '/stop': {
        stopTurn();
        if (state.activeTurn === null) reply(ui.stopped);
        return false;
      }
      case '/clear': {
        resetCompressionState();
        clearTodos();
        clearPlan();
        clearPasteStore();
        resetSessionCost();
        clearSessionApprovals();
        // 视图重置（先于状态变更同步执行，仍不发 2J/3J）：换行推屏把旧内容压入
        // 滚动区 + 光标归位 + 重置 Ink 帧状态；随后单次 CLEAR_SESSION 渲染，
        // 新会话 logo 画在窗口顶部、输入框紧随其下，观感等同刚启动
        resetViewportToTop(termHeight);
        dispatch({ type: 'CLEAR_SESSION', language });
        return false;
      }
      case '/audit':
        reply(ui.audit(listSessions().length, model));
        replyPlain(auditReport(process.cwd(), language));
        return false;
      case '/temp': {
        const td=join(process.cwd(),'.shenlan','snapshots'); reply(existsSync(td)?ui.temp.files(readdirSync(td).length):ui.temp.none); return false;
      }
      default: reply(ui.unknownCommand(name)); return false;
    }
  }

  // ===== Input handling (Ink's useInput) =====
  useInput((rawInput, rawKey) => {
    // Ink 会把同一块到达的多个字符（含 \r\n 等控制字符）作为一次 paste 事件送达
    // （key.return 恒为 false）。拆成独立按键事件逐次处理，恢复回车/Tab/退格语义，
    // 避免快速键入或弹窗快捷键连发时「回车不生效 → 界面像挂起」。
    const events = expandInputEvents(rawInput, rawKey as ExpandedKey);
    // 多事件块内的本地镜像：同块内前一个事件对输入框/反馈文本的修改对后一个事件可见
    let { value, cursor: pos } = draft.current;
    let fbText = state.confirmPrompt?.feedbackText ?? '';
    let questionState = state.confirmPrompt?.questionState;
    const commitInput = (v: string, p: number, layoutChanged = false) => {
      value = v;
      pos = p;
      draft.current = { value: v, cursor: p };
      setInputValue(v);
      if (shouldSyncInputValue(v, Boolean(state.slashSuggestions), layoutChanged)) {
        dispatch({ type: 'SET_INPUT', value: v });
      }
      setCursor(p);
    };

    for (const ev of events) {
      const input = ev.input;
      const key = ev.key;

      if (state.taskIsolationChecking) {
        if ((key.ctrl && input === 'c') || key.escape) cancelTaskIsolation?.();
        break;
      }

      // 管理面板模式（/mcp、/skills、/model）：按键由面板接管，输入框隐藏。
      // 每批只处理第一个事件后 break：dispatch 是异步的，同一批内的后续事件
      // 仍持旧状态快照，连续按键会误操作（如 ↓+Enter 会选中错菜单项）。
      if (panelOpen && !isConfirming) {
        if (state.agentsPanel != null) {
          if (key.escape) {
            agentsPanelSelRef.current = null;
            dispatch({ type: 'AGENTS_PANEL_CLOSE' });
          } else if (key.upArrow || key.downArrow) {
            const total = state.agentTasks?.length ?? 0;
            const cur = agentsPanelSelRef.current ?? state.agentsPanel;
            agentsPanelSelRef.current = Math.max(0, Math.min(cur + (key.upArrow ? -1 : 1), Math.max(0, total - 1)));
            dispatch({ type: 'AGENTS_PANEL_SCROLL', direction: key.upArrow ? -1 : 1 });
          } else if (input === 'x' || input === 'k' || key.delete || key.backspace) {
            const idx = agentsPanelSelRef.current ?? state.agentsPanel;
            const selectedTask = (state.agentTasks ?? [])[idx];
            if (selectedTask?.status === 'running') cancelAgentTask(selectedTask.taskId);
          }
          break;
        }
        // 首次引导流程（welcome / tips）：Enter 推进，Esc 跳过/关闭
        if (state.onboarding) {
          const ob = state.onboarding;
          if (ob.step === 'welcome') {
            if (key.return) { dispatch({ type: 'ONBOARDING_START' }); break; }
            if (key.escape || input === 'q') {
              markOnboardingDone(false);
              dispatch({ type: 'ONBOARDING_SKIP' });
              break;
            }
            break;
          }
          if (ob.step === 'tips') {
            if (key.return || key.escape || input === 'q') {
              markOnboardingDone(true);
              dispatch({ type: 'ONBOARDING_CLOSE' });
              // 关闭后给一行常驻提示（下次提交清除）
              dispatch({ type: 'SET_NOTICE', text: ONBOARDING_UI[language].finishedNotice });
              break;
            }
            break;
          }
          // step==='keys'：由下方 keysPanel 处理器接管
        }

        // 密钥面板（/keys）：输入模式接管键盘，列表模式支持选择/删除/作用域切换
        if (state.keysPanel) {
          const kp = state.keysPanel;
          const selectedProvider = kp.providers[kp.selected];
          const preset = selectedProvider ? providerDef(selectedProvider.id) : undefined;
          const cancelNativeSetup = () => {
            nativeSetupRequest.current++;
            dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: null, apiKey: '' });
            dispatch({ type: 'KEYS_PANEL_INPUT_MODE', inputMode: false });
            dispatch({ type: 'KEYS_PANEL_BUSY', busy: false });
          };
          if (kp.inputMode) {
            // 保存/连通性测试进行中：忽略除 Esc 外的按键，避免重复保存
            if (kp.busy) {
              if (key.escape) {
                if (preset?.protocol) cancelNativeSetup();
                else if (kp.customStep !== null) dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: null });
                else dispatch({ type: 'KEYS_PANEL_INPUT_MODE', inputMode: false });
              }
              break;
            }
            // 自定义 provider 三步录入（baseUrl → API Key → 模型名）
            if (kp.customStep !== null) {
              const step = kp.customStep;
              if (key.escape) {
                if (preset?.protocol) cancelNativeSetup();
                else dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: null });
                break;
              }
              if (key.return) {
                if (step === 0) {
                  // baseUrl（允许留空 = 自动推导官方端点）
                  dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: 1, baseUrl: kp.inputText.trim() });
                  break;
                }
                if (step === 1) {
                  const keyText = kp.inputText.trim();
                  if (!keyText) {
                    if (preset?.protocol) cancelNativeSetup();
                    else dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: null });
                    dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: KEYS_UI[language].cancelNoKey });
                    break;
                  }
                  dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: 2, apiKey: keyText });
                  // 非阻塞探测厂商 /v1/models：拿到清单则第 3 步可按序号选择，失败退回手输模型名。
                  // 留空 baseUrl（走内置端点）时无法预知厂商，跳过探测。
                  if (preset?.protocol) {
                    const request = ++nativeSetupRequest.current;
                    dispatch({ type: 'KEYS_PANEL_BUSY', busy: true, notice: KEYS_UI[language].testing });
                    void testConnectivity(preset, keyText).then(result => {
                      if (request !== nativeSetupRequest.current) return;
                      dispatch({ type: 'KEYS_PANEL_CUSTOM_PROBE', models: result.models ?? [], language });
                      dispatch({ type: 'KEYS_PANEL_BUSY', busy: false });
                    });
                  } else if (kp.customBaseUrl.trim()) {
                    dispatch({ type: 'KEYS_PANEL_CUSTOM_PROBE', pending: true, language });
                    (async () => {
                      const res = await testConnectivity(providerDef('custom')!, keyText, kp.customBaseUrl);
                      dispatch({ type: 'KEYS_PANEL_CUSTOM_PROBE', models: res.models ?? [], language });
                    })();
                  }
                  break;
                }
                // step 2：序号/模型名 → 保存 + 连通性测试 + 刷新列表（派生行立即可见）
                const choice = resolveModelChoice(kp.inputText, kp.customModels, language);
                if ('error' in choice) {
                  dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: choice.error });
                  break;
                }
                const model = choice.model;
                if (preset?.protocol) {
                  const request = ++nativeSetupRequest.current;
                  const ui = KEYS_UI[language];
                  dispatch({ type: 'KEYS_PANEL_BUSY', busy: true, notice: ui.testing });
                  void (async () => {
                    try {
                      const verified = await verifyPresetModel(preset, kp.customApiKey, model);
                      if (request !== nativeSetupRequest.current) return;
                      if (!verified) {
                        dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: ui.toolVerificationFailed });
                        return;
                      }
                      savePresetModel(preset, kp.customApiKey, model, kp.customModels, kp.scope);
                      clearLiveModelCache();
                      reloadConfigInPlace(config);
                      initRoutingFromConfig(config);
                      resetSessionSticky();
                      setAgentConfig(config, getEffectiveModel());
                      dispatch({ type: 'SET_MODEL', model: getEffectiveModel() });
                      const savedNotice = ui.saved(preset.name, ui.scope(kp.scope), ui.connectionOk);
                      dispatch({
                        type: 'KEYS_PANEL_SAVED', provider: preset.id, masked: maskKey(kp.customApiKey),
                        notice: savedNotice,
                      });
                      // 接着问端点：预设刚写入的是官方默认端点，可直接改成网关/专属域名
                      if (state.onboarding?.step !== 'keys') {
                        dispatch({
                          type: 'KEYS_PANEL_INPUT_MODE',
                          inputMode: true,
                          editTarget: 'endpoint',
                          inputText: config.providerBaseUrls?.[preset.id] ?? '',
                          notice: savedNotice,
                        });
                      }
                    } catch (error) {
                      if (request !== nativeSetupRequest.current) return;
                      dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: ui.saveFailed((error as Error).message) });
                    }
                  })();
                  break;
                }
                dispatch({ type: 'KEYS_PANEL_BUSY', busy: true, notice: KEYS_UI[language].saving });
                (async () => {
                  try {
                    const { provider } = saveCustomProvider(
                      { baseUrl: kp.customBaseUrl, apiKey: kp.customApiKey, model },
                      kp.scope,
                      process.cwd(),
                      language,
                    );
                    const def = providerDef(provider) ?? providerDef('custom')!;
                    // 第 2 步已探测出清单 → 复用其结果并视为连通；否则此处补一次连通性测试
                    const probed = kp.customModels;
                    const test = probed.length > 0
                      ? { ok: true, models: probed }
                      : await testConnectivity(def, kp.customApiKey, kp.customBaseUrl || undefined);
                    const discovered = [...new Set([...(test.models ?? []), model])];
                    saveProviderModels(provider, discovered, kp.scope);
                    config.providerModels = { ...(config.providerModels ?? {}), [provider]: discovered };
                    clearLiveModelCache();
                    const connText = test.ok ? KEYS_UI[language].connectionOk : KEYS_UI[language].connectionFailed(test.status ? `HTTP ${test.status}` : test.error ?? MCP_COMMAND_UI[language].unknownError);
                    dispatch({
                      type: 'KEYS_PANEL_SAVED',
                      provider,
                      masked: maskKey(kp.customApiKey),
                      notice: KEYS_UI[language].saved(provider, KEYS_UI[language].scope(kp.scope), connText),
                    });
                    dispatch({ type: 'KEYS_PANEL_REFRESH', providers: buildKeyProviders(loadConfig(), language) });
                  } catch (err) {
                    dispatch({
                      type: 'KEYS_PANEL_BUSY',
                      busy: false,
                      notice: KEYS_UI[language].saveFailed((err as Error).message),
                    });
                  }
                })();
                break;
              }
              if (key.backspace || key.delete) {
                const text = kp.inputText.slice(0, -1);
                dispatch({ type: 'KEYS_PANEL_INPUT', text });
                break;
              }
              if (input && !key.ctrl && !key.meta) {
                dispatch({ type: 'KEYS_PANEL_INPUT', text: kp.inputText + input });
                break;
              }
              break;
            }
            if (key.escape) { dispatch({ type: 'KEYS_PANEL_INPUT_MODE', inputMode: false }); break; }
            if (key.return && kp.editTarget === 'endpoint') {
              const provider = kp.providers[kp.selected];
              const endpoint = kp.inputText.trim();
              if (!provider) { dispatch({ type: 'KEYS_PANEL_INPUT_MODE', inputMode: false }); break; }
              if (endpoint && !/^https?:\/\/[^\s]+$/i.test(endpoint)) {
                dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: KEYS_UI[language].endpointInvalid });
                break;
              }
              dispatch({ type: 'KEYS_PANEL_BUSY', busy: true, notice: KEYS_UI[language].saving });
              const scopeLabel = KEYS_UI[language].scope(kp.scope);
              (async () => {
                try {
                  const saved = saveProviderBaseUrl(provider.id, endpoint, kp.scope, process.cwd());
                  reloadConfigInPlace(config);
                  clearLiveModelCache();
                  const def = providerDef(provider.id);
                  const credential = resolveApiKey(config, provider.id);
                  const test = def && credential ? await testConnectivity(def, credential, saved.baseUrl || undefined) : null;
                  if (test?.models?.length) {
                    saveProviderModels(provider.id, test.models, kp.scope);
                    config.providerModels = { ...(config.providerModels ?? {}), [provider.id]: test.models };
                  }
                  const connText = test
                    ? test.ok
                      ? KEYS_UI[language].connectionOk
                      : KEYS_UI[language].connectionFailed(test.status ? `HTTP ${test.status}` : test.error ?? MCP_COMMAND_UI[language].unknownError)
                    : '';
                  const ui = KEYS_UI[language];
                  dispatch({
                    type: 'KEYS_PANEL_ENDPOINT_SAVED',
                    provider: provider.id,
                    baseUrl: saved.baseUrl,
                    notice: saved.cleared
                      ? (provider.baseUrl
                        ? ui.endpointCleared(provider.name, scopeLabel, connText)
                        : ui.endpointDefault(provider.name, scopeLabel, connText))
                      : ui.endpointSaved(provider.name, scopeLabel, connText),
                  });
                } catch (err) {
                  dispatch({
                    type: 'KEYS_PANEL_BUSY',
                    busy: false,
                    notice: KEYS_UI[language].saveFailed((err as Error).message),
                  });
                }
              })();
              break;
            }
            if (key.return) {
              const provider = kp.providers[kp.selected];
              const keyText = kp.inputText.trim();
              if (!provider || !keyText) {
                dispatch({ type: 'KEYS_PANEL_INPUT_MODE', inputMode: false });
                // 空输入不再静默退出：给一行提示，避免「按了 Enter 什么都没发生」
                if (provider) {
                  dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: KEYS_UI[language].cancelNoKey });
                }
                break;
              }
              // 保存（0600 原子写）→ 连通性测试（失败仅黄色提示）
              dispatch({ type: 'KEYS_PANEL_BUSY', busy: true, notice: KEYS_UI[language].saving });
              (async () => {
                try {
                  saveProviderKey(provider.id, keyText, kp.scope, process.cwd(), language);
                  const def = providerDef(provider.id);
                  // 端点覆盖（如百炼业务空间专属域名）存在时按它探测，否则落回共享 dashscope 域名
                  const probeBase = config.providerBaseUrls?.[provider.id];
                  const test = def ? await testConnectivity(def, keyText, probeBase) : null;
                  if (test?.models?.length) {
                    saveProviderModels(provider.id, test.models, kp.scope);
                    config.providerModels = { ...(config.providerModels ?? {}), [provider.id]: test.models };
                  }
                  clearLiveModelCache();
                  const connText = test
                    ? test.ok ? KEYS_UI[language].connectionOk : KEYS_UI[language].connectionFailed(test.status ? `HTTP ${test.status}` : test.error ?? MCP_COMMAND_UI[language].unknownError)
                    : '';
                  const savedNotice = KEYS_UI[language].saved(provider.name, KEYS_UI[language].scope(kp.scope), connText);
                  dispatch({
                    type: 'KEYS_PANEL_SAVED',
                    provider: provider.id,
                    masked: maskKey(keyText),
                    notice: savedNotice,
                  });
                  // 接着问端点（留空 = 用内置默认）：迁移专属域名时一次配完；
                  // 首次引导的 keys 步跳过（那边保存后直接进 tips 页）
                  if (state.onboarding?.step !== 'keys') {
                    dispatch({
                      type: 'KEYS_PANEL_INPUT_MODE',
                      inputMode: true,
                      editTarget: 'endpoint',
                      inputText: provider.baseUrl ?? '',
                      notice: savedNotice,
                    });
                  }
                } catch (err) {
                  dispatch({
                    type: 'KEYS_PANEL_BUSY',
                    busy: false,
                    notice: KEYS_UI[language].saveFailed((err as Error).message),
                  });
                }
              })();
              break;
            }
            if (key.backspace || key.delete) {
              const text = kp.inputText.slice(0, -1);
              dispatch({ type: 'KEYS_PANEL_INPUT', text });
              break;
            }
            if (input && !key.ctrl && !key.meta) {
              dispatch({ type: 'KEYS_PANEL_INPUT', text: kp.inputText + input });
              break;
            }
            break;
          }
          // 列表模式
          if (key.escape || input === 'q') {
            // 首次引导的 keys 步：Esc 返回欢迎页；独立 /keys 面板：关闭
            if (state.onboarding?.step === 'keys') {
              dispatch({ type: 'ONBOARDING_BACK' });
            } else {
              dispatch({ type: 'KEYS_PANEL_CLOSE' });
            }
            break;
          }
          if (key.upArrow || key.downArrow) {
            const len = kp.providers.length;
            if (len > 0) {
              keysSelRef.current = (keysSelRef.current + (key.downArrow ? 1 : -1) + len) % len;
              dispatch({ type: 'KEYS_PANEL_SELECT', index: keysSelRef.current });
            }
            break;
          }
          if (input === 'g' || input === 'G') { dispatch({ type: 'KEYS_PANEL_SCOPE', scope: 'global' }); break; }
          if (input === 'p' || input === 'P') { dispatch({ type: 'KEYS_PANEL_SCOPE', scope: 'project' }); break; }
          if (Number.isInteger(Number(input))) {
            const n = Number(input);
            if (n >= 1 && n <= Math.min(9, kp.providers.length)) {
              const idx = n - 1;
              if (idx < kp.providers.length) {
                keysSelRef.current = idx;
                dispatch({ type: 'KEYS_PANEL_SELECT', index: idx });
              }
              break;
            }
          }
          // e：编辑端点覆盖 providerBaseUrls.<id>（如百炼业务空间专属域名），空输入 = 恢复默认
          if (input === 'e' || input === 'E') {
            const provider = kp.providers[kp.selected];
            if (provider && provider.id !== 'custom') {
              dispatch({
                type: 'KEYS_PANEL_INPUT_MODE',
                inputMode: true,
                inputText: provider.baseUrl ?? '',
                editTarget: 'endpoint',
              });
            }
            break;
          }
          if (input === 'd' || input === 'D') {
            const provider = kp.providers[kp.selected];
            if (provider?.configured) {
              (async () => {
                try {
                  deleteProviderKey(provider.id, kp.scope);
                  clearLiveModelCache();
                  // 派生行（自定义录入）删除时连带清理 providerBaseUrls；内置行只删 key，保留端点覆盖
                  if (provider.derived && provider.baseUrl) deleteProviderBaseUrl(provider.id, kp.scope);
                  if (preset?.protocol) reloadConfigInPlace(config);
                  dispatch({ type: 'KEYS_PANEL_DELETED', provider: provider.id, notice: KEYS_UI[language].deleted(provider.name), language });
                  if (provider.derived) {
                    dispatch({ type: 'KEYS_PANEL_REFRESH', providers: buildKeyProviders(loadConfig(), language) });
                  }
                } catch (err) {
                  dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: KEYS_UI[language].deleteFailed((err as Error).message) });
                }
              })();
            } else {
              dispatch({ type: 'KEYS_PANEL_BUSY', busy: false, notice: KEYS_UI[language].notConfigured(provider?.name ?? '') });
            }
            break;
          }
          if (key.return) {
            if (selectedProvider?.id === 'custom') {
              // 自定义入口：三步录入（baseUrl → API Key → 模型名）
              dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: 0 });
            } else if (preset?.protocol) {
              dispatch({ type: 'KEYS_PANEL_INPUT_MODE', inputMode: true, inputText: '' });
              dispatch({ type: 'KEYS_PANEL_CUSTOM_STEP', step: 1, baseUrl: '', apiKey: '' });
            } else {
              dispatch({ type: 'KEYS_PANEL_INPUT_MODE', inputMode: true, inputText: '' });
            }
            break;
          }
          break;
        }

        // 配置面板（/config）：列表模式 ←/→ 切换布尔/枚举、Enter 编辑、d 恢复默认、g/p 作用域；
        // 编辑模式 Enter 保存（校验 → 写盘 → 会话内即时生效）、Esc 取消。
        if (state.configPanel) {
          const cp = state.configPanel;
          // 写盘后统一走 reloadConfigInPlace：permissions.mode 与 routing.* 有运行时同步钩子，
          // 其余键由 repl 每轮任务读 config 对象自然生效。
          const liveSync = (key: string) => {
            if (key === 'permissions.mode' && getMode() !== 'plan') {
              dispatch({ type: 'SET_MODE', mode: config.permissions.mode });
            }
            if (key.startsWith('routing.')) {
              initRoutingFromConfig(config);
              dispatch({ type: 'SET_MODEL', model: getEffectiveModel() });
            }
            if (key === 'ui.toolOutput') {
              dispatch({ type: 'SET_TOOL_OUTPUT_MODE', mode: config.ui?.toolOutput ?? 'compact' });
            }
            setSafetyConfig(config);
            setAgentConfig(config, getEffectiveModel());
          };
          const ui = UI[langOf(config.language)];
          const scopeLabel = ui.scopeLabel(cp.scope);

          if (cp.editing) {
            if (key.escape) { dispatch({ type: 'CONFIG_PANEL_EDIT_CANCEL' }); break; }
            if (key.return) {
              const row = cp.rows[cp.selected];
              const raw = cp.editText.trim();
              if (!row) { dispatch({ type: 'CONFIG_PANEL_EDIT_CANCEL' }); break; }
              const result = configPanelSet(row.key, raw, cp.scope, process.cwd(), language);
              if (!result.ok) {
                dispatch({ type: 'CONFIG_PANEL_NOTICE', text: result.error });
                break;
              }
              reloadConfigInPlace(config);
              liveSync(row.key);
              dispatch({ type: 'CONFIG_PANEL_EDIT_CANCEL' });
              dispatch({ type: 'CONFIG_PANEL_REFRESH', rows: buildConfigRows(config, process.cwd()) });
              {
                // 语言可能刚被切换：reload 后用新语言提示
                const uiAfter = UI[langOf(config.language)];
                dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${uiAfter.saved(uiAfter.scopeLabel(cp.scope))}` });
              }
              break;
            }
            if (key.backspace || key.delete) {
              dispatch({ type: 'CONFIG_PANEL_EDIT_INPUT', text: cp.editText.slice(0, -1) });
              break;
            }
            if (input && !key.ctrl && !key.meta) {
              dispatch({ type: 'CONFIG_PANEL_EDIT_INPUT', text: cp.editText + input });
              break;
            }
            break;
          }
          // 列表模式
          if (key.escape || input === 'q') { dispatch({ type: 'CONFIG_PANEL_CLOSE' }); break; }
          if (key.upArrow || key.downArrow) {
            const len = cp.rows.length;
            if (len > 0) {
              configSelRef.current = (configSelRef.current + (key.downArrow ? 1 : -1) + len) % len;
              dispatch({ type: 'CONFIG_PANEL_SELECT', index: configSelRef.current });
            }
            break;
          }
          // ←/→：布尔取反 / 枚举循环（直接写盘并即时生效）
          if (key.leftArrow || key.rightArrow) {
            const row = cp.rows[cp.selected];
            if (!row) break;
            if (row.source === 'env') {
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${ui.fromEnv}` });
              break;
            }
            let nextRaw: string | null = null;
            if (row.kind === 'boolean') nextRaw = String(!(row.raw === 'true'));
            else if (row.kind === 'enum' && row.allowedValues?.length) {
              const vals = row.allowedValues;
              const cur = vals.indexOf(row.raw);
              nextRaw = vals[(cur + (key.rightArrow ? 1 : -1) + vals.length) % vals.length]!;
            } else if (row.kind === 'array') {
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${ui.isArray}` });
              break;
            } else {
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: ui.enterToEdit });
              break;
            }
            const result = configPanelSet(row.key, nextRaw, cp.scope, process.cwd(), language);
            if (!result.ok) {
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: result.error });
              break;
            }
            reloadConfigInPlace(config);
            liveSync(row.key);
            dispatch({ type: 'CONFIG_PANEL_REFRESH', rows: buildConfigRows(config, process.cwd()) });
            {
              // 语言可能刚被切换：reload 后用新语言提示
              const uiAfter = UI[langOf(config.language)];
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${uiAfter.saved(uiAfter.scopeLabel(cp.scope))}` });
            }
            break;
          }
          if (input === 'g' || input === 'G') { dispatch({ type: 'CONFIG_PANEL_SCOPE', scope: 'global' }); break; }
          if (input === 'p' || input === 'P') { dispatch({ type: 'CONFIG_PANEL_SCOPE', scope: 'project' }); break; }
          if (input === 'd' || input === 'D') {
            const row = cp.rows[cp.selected];
            if (!row) break;
            if (row.source === 'env') {
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${ui.fromEnv}` });
              break;
            }
            const removed = configPanelUnset(row.key, cp.scope);
            if (!removed) {
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${ui.notSet(scopeLabel)}` });
              break;
            }
            reloadConfigInPlace(config);
            liveSync(row.key);
            dispatch({ type: 'CONFIG_PANEL_REFRESH', rows: buildConfigRows(config, process.cwd()) });
            dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${ui.resetDefault(scopeLabel)}` });
            break;
          }
          if (key.return) {
            const row = cp.rows[cp.selected];
            if (!row) break;
            if (row.kind === 'array') {
              dispatch({ type: 'CONFIG_PANEL_NOTICE', text: `${row.key} ${ui.isArray}` });
            } else {
              dispatch({ type: 'CONFIG_PANEL_EDIT_START', text: row.raw });
            }
            break;
          }
          break;
        }

        // 安全检查面板（/security）：钩子安装/卸载/重扫
        if (state.securityPanel) {
          const sp = state.securityPanel;
          if (sp.busy) {
            if (key.escape || input === 'q') dispatch({ type: 'SECURITY_PANEL_CLOSE' });
            break;
          }
          if (key.escape || input === 'q') { dispatch({ type: 'SECURITY_PANEL_CLOSE' }); break; }
          if (key.upArrow || key.downArrow) {
            const len = securityMenuLength(sp);
            securitySelRef.current = (securitySelRef.current + (key.downArrow ? 1 : -1) + len) % len;
            dispatch({ type: 'SECURITY_PANEL_SELECT', index: securitySelRef.current });
            break;
          }
          if (key.return || input === '1' || input === '2' || input === '3') {
            const idx = key.return ? securitySelRef.current : Math.min(Number(input) - 1, securityMenuLength(sp) - 1);
            const op = securityMenu(sp, language).map(m => m.op)[idx];
            if (!op) break;
            const cwd = process.cwd();
            if (op === 'inspect') {
              dispatch({ type: 'SECURITY_PANEL_UPDATE', busy: false, notice: SECURITY_UI[language].inspectNotice });
              break;
            }
            if (op === 'install') {
              dispatch({ type: 'SECURITY_PANEL_UPDATE', busy: true, notice: SECURITY_UI[language].installing });
              (async () => {
                const r = installPreCommitHook(cwd, { silent: true, language });
                dispatch({
                  type: 'SECURITY_PANEL_UPDATE',
                  busy: false,
                  hook: hookStatus(cwd),
                  notice: r.installed
                    ? SECURITY_UI[language].installSuccess(r.overwritten ? (language === 'zh-CN' ? '重装' : 'reinstalled') : (language === 'zh-CN' ? '安装' : 'installed'), r.path ?? '')
                    : r.reason === 'existing-hook'
                      ? SECURITY_UI[language].foreignHook
                      : SECURITY_UI[language].installFailed(r.reason || 'unknown'),
                });
              })();
              break;
            }
            if (op === 'uninstall') {
              dispatch({ type: 'SECURITY_PANEL_UPDATE', busy: true, notice: SECURITY_UI[language].uninstalling });
              (async () => {
                const r = uninstallPreCommitHook(cwd, { silent: true });
                dispatch({
                  type: 'SECURITY_PANEL_UPDATE',
                  busy: false,
                  hook: hookStatus(cwd),
                  notice: r.removed ? SECURITY_UI[language].uninstallSuccess(r.path ?? '') : SECURITY_UI[language].uninstallFailed(r.reason || 'unknown'),
                });
              })();
              break;
            }
            if (op === 'scan') {
              dispatch({ type: 'SECURITY_PANEL_UPDATE', busy: true, notice: SECURITY_UI[language].scanning });
              (async () => {
                const r = scanStaged(cwd);
                const notice = r.error
                  ? SECURITY_UI[language].scanFailed(r.error)
                  : r.hits.length > 0
                    ? SECURITY_UI[language].scanHits(r.hits.length, formatHits(r.hits).split('\n').slice(0, 3).join(' | '))
                    : SECURITY_UI[language].scanClean;
                dispatch({ type: 'SECURITY_PANEL_UPDATE', busy: false, notice });
              })();
              break;
            }
            break;
          }
          break;
        }

        // 模型选择面板：↑/↓ 跳过无 key 项，数字键直选，
        // Enter 设为默认（全局持久化），s 仅本次会话，Esc/q 取消
        if (state.modelPanel) {
          const models = state.modelPanel.models;
          // useInput 作用域没有 handleSlash 的 reply，直接 dispatch 系统消息
          const panelReply = (s: string) => dispatch({
            type: 'ADD_SYSTEM_MSG',
            content: `  ${s.replace(/\u001b\[[0-9;]*m/g, '')}`,
          });
          const applyModel = (index: number, sessionOnly: boolean) => {
            const opt = models[index];
            if (!opt || !opt.available) return;
            if (opt.kind === 'model' && opt.effortLevels?.length) {
              setModelEffort(config, opt.model, modelEffortRef.current[opt.model] ?? 'default', !sessionOnly);
            }
            if (opt.kind === 'auto') {
              panelReply(modelCommand('auto', language));
            } else if (sessionOnly) {
              lockModel(opt.model);
              resetSessionSticky();
              const modelUi = MODEL_UI[language].command;
              panelReply(`${modelUi.switched}${opt.model} (${modelUi.sessionOnly})`);
            } else {
              panelReply(modelCommand(opt.model, language));
            }
            dispatch({ type: 'SET_MODEL', model: getEffectiveModel() });
            modelRefreshSeqRef.current++;
            dispatch({ type: 'MODEL_PANEL_CLOSE' });
          };
          if (key.escape || input === 'q') {
            modelRefreshSeqRef.current++;
            dispatch({ type: 'MODEL_PANEL_CLOSE' });
            break;
          }
          if (input === 'r' || input === 'R') {
            if (!state.modelPanel.refreshing) triggerModelRefresh(true, true);
            break;
          }
          if (key.upArrow) {
            const len = models.length;
            for (let step = 1; step <= len; step++) {
              const idx = (modelSelRef.current - step + len) % len;
              if (models[idx]!.available) {
                modelSelRef.current = idx;
                dispatch({ type: 'MODEL_PANEL_SELECT', index: idx });
                break;
              }
            }
            break;
          }
          if (key.downArrow) {
            const len = models.length;
            for (let step = 1; step <= len; step++) {
              const idx = (modelSelRef.current + step) % len;
              if (models[idx]!.available) {
                modelSelRef.current = idx;
                dispatch({ type: 'MODEL_PANEL_SELECT', index: idx });
                break;
              }
            }
            break;
          }
          if (key.leftArrow || key.rightArrow) {
            const selected = models[modelSelRef.current];
            if (selected?.kind === 'model' && selected.effortLevels?.length) {
              const levels = ['default', ...selected.effortLevels] as const;
              const current = modelEffortRef.current[selected.model] ?? state.modelPanel.effortDraft[selected.model] ?? 'default';
              const currentIndex = Math.max(0, levels.indexOf(current));
              const nextIndex = (currentIndex + (key.rightArrow ? 1 : levels.length - 1)) % levels.length;
              const effort = levels[nextIndex]!;
              modelEffortRef.current = { ...modelEffortRef.current, [selected.model]: effort };
              dispatch({ type: 'MODEL_PANEL_EFFORT', model: selected.model, effort });
            }
            break;
          }
          if (input >= '1' && input <= '9') {
            const idx = Number(input) - 1;
            if (idx < models.length) applyModel(idx, false);
            break;
          }
          if (input === 's' || input === 'S') { applyModel(modelSelRef.current, true); break; }
          if (key.return) { applyModel(modelSelRef.current, false); break; }
          break;
        }
        if (state.mcpPanel) {
          const p = state.mcpPanel;
          if (p.busy) {
            if (key.escape || input === 'q') dispatch({ type: 'MCP_PANEL_BACK' });
            break;
          }

          const runDetailOp = (server: McpServerStatus, op: 'enable' | 'disable' | 'connect') => {
            const cwd = process.cwd();
            const mcpUi = MCP_UI[language];
            const label = op === 'enable' ? mcpUi.enableBusy : op === 'disable' ? mcpUi.disableBusy : mcpUi.connectBusy;
            dispatch({ type: 'MCP_PANEL_UPDATE', servers: p.servers, busy: true, notice: label });
            (async () => {
              try {
                let notice: string;
                if (op === 'enable') {
                  const r = await setMcpServerEnabled(server.name, true, cwd);
                  notice = r.connected ? mcpUi.enableSuccess(server.name, r.toolCount) : mcpUi.enableFailed(server.name, r.error || MCP_COMMAND_UI[language].unknownError);
                } else if (op === 'disable') {
                  await setMcpServerEnabled(server.name, false, cwd);
                  notice = mcpUi.disableSuccess(server.name);
                } else {
                  const r = await connectMcpServer(server.name, cwd);
                  notice = r.connected ? mcpUi.connectSuccess(server.name, r.toolCount) : mcpUi.connectFailed(server.name, r.error || MCP_COMMAND_UI[language].unknownError);
                }
                dispatch({ type: 'MCP_PANEL_UPDATE', servers: listMcpServers(cwd), busy: false, notice });
              } catch (err) {
                dispatch({
                  type: 'MCP_PANEL_UPDATE',
                  servers: listMcpServers(cwd),
                  busy: false,
                  notice: mcpUi.operationFailed((err as Error).message),
                });
              }
            })();
          };

          const runRefreshAll = () => {
            const cwd = process.cwd();
            const mcpUi = MCP_UI[language];
            dispatch({ type: 'MCP_PANEL_UPDATE', servers: p.servers, busy: true, notice: mcpUi.refreshAllBusy });
            (async () => {
              try {
                const r = await refreshMcpServers(cwd);
                dispatch({
                  type: 'MCP_PANEL_UPDATE',
                  servers: listMcpServers(cwd),
                  busy: false,
                  notice: mcpUi.refreshAllSummary(r.connected, r.total, r.errors.length),
                });
              } catch (err) {
                dispatch({
                  type: 'MCP_PANEL_UPDATE',
                  servers: listMcpServers(cwd),
                  busy: false,
                  notice: mcpUi.operationFailed((err as Error).message),
                });
              }
            })();
          };

          // 工具列表视图：Esc/Enter 返回详情
          if (p.toolsView) {
            if (key.escape || input === 'q' || key.return) dispatch({ type: 'MCP_PANEL_BACK' });
            break;
          }

          // 详情视图：菜单导航 + Enter/数字选择
          if (p.detail) {
            const server = p.detail;
            const menu = mcpMenuFor(server);
            if (key.escape || input === 'q') { dispatch({ type: 'MCP_PANEL_BACK' }); break; }
            if (key.upArrow) {
              mcpMenuSelRef.current = (mcpMenuSelRef.current - 1 + menu.length) % menu.length;
              dispatch({ type: 'MCP_PANEL_MENU_SELECT', index: mcpMenuSelRef.current });
              break;
            }
            if (key.downArrow) {
              mcpMenuSelRef.current = (mcpMenuSelRef.current + 1) % menu.length;
              dispatch({ type: 'MCP_PANEL_MENU_SELECT', index: mcpMenuSelRef.current });
              break;
            }
            if (key.return || input === '1' || input === '2' || input === '3') {
              const idx = key.return ? mcpMenuSelRef.current : Math.min(Number(input) - 1, menu.length - 1);
              const item = menu[idx];
              if (!item) break;
              if (item.op === 'tools') { dispatch({ type: 'MCP_PANEL_VIEW_TOOLS' }); break; }
              runDetailOp(server, item.op);
              break;
            }
            break;
          }

          // 列表视图：选择 + Enter 进详情 + f 全部重连
          if (key.escape || input === 'q') { dispatch({ type: 'MCP_PANEL_CLOSE' }); break; }
          if (key.upArrow) {
            const len = p.servers.length;
            if (len > 0) {
              mcpListSelRef.current = (mcpListSelRef.current - 1 + len) % len;
              dispatch({ type: 'MCP_PANEL_SELECT', index: mcpListSelRef.current });
            }
            break;
          }
          if (key.downArrow) {
            const len = p.servers.length;
            if (len > 0) {
              mcpListSelRef.current = (mcpListSelRef.current + 1) % len;
              dispatch({ type: 'MCP_PANEL_SELECT', index: mcpListSelRef.current });
            }
            break;
          }
          if (key.return) {
            const server = p.servers[mcpListSelRef.current];
            if (server) dispatch({ type: 'MCP_PANEL_OPEN_DETAIL', server });
            break;
          }
          if (input === 'f' || input === 'F') { runRefreshAll(); break; }
          break;
        }
        // skills 面板：只读浏览
        if (key.escape || input === 'q') { dispatch({ type: 'SKILLS_PANEL_CLOSE' }); break; }
        if (key.upArrow || key.downArrow) {
          const len = state.skillsPanel!.skills.length;
          if (len > 0) {
            skillsSelRef.current = (skillsSelRef.current + (key.downArrow ? 1 : -1) + len) % len;
            dispatch({ type: 'SKILLS_PANEL_SELECT', index: skillsSelRef.current });
          }
          break;
        }
        break;
      }

      // ESC：关闭斜杠命令联想（空闲时）；否则停止运行中任务
      if (key.escape && state.slashSuggestions && state.activeTurn === null && !state.confirmPrompt) {
        dispatch({ type: 'SET_SLASH', slashSuggestions: null });
        continue;
      }
      if (key.escape && !isConfirming && state.activeTurn !== null) {
        debugLog('Input — ESC abort', { phase });
        stopTurn();
        continue;
      }

      // Confirm mode
      if (isConfirming && state.confirmPrompt) {
        const p = state.confirmPrompt;
        if (p.taskIsolation) {
          if (key.ctrl && input === 'c') { resolveTaskIsolation?.('cancel'); return; }
          if (key.escape) { resolveTaskIsolation?.('keep'); return; }
          if (key.upArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: -1 }); return; }
          if (key.downArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: 1 }); return; }
          const direct = p.options.find(option => option.key === input);
          if (direct) { resolveTaskIsolation?.(direct.value as 'keep' | 'isolate'); return; }
          if (key.return) resolveTaskIsolation?.(p.options[p.selected]!.value as 'keep' | 'isolate');
          return;
        }
        // Ctrl+C 在确认期间 = 终止整个任务（替代旧版“终止任务”选项）
        if (key.ctrl && input === 'c') {
          pendingMemoryDelete = null;
          if (state.activeTurn !== null) dispatch({ type: 'STOP_TURN' });
          dispatch({ type: 'CONFIRM_RESULT', result: 'abort' });
          continue;
        }

        if (p.kind === 'question' && questionState) {
          const outcome = stepQuestionPrompt(questionState, {
            input,
            upArrow: key.upArrow,
            downArrow: key.downArrow,
            leftArrow: key.leftArrow,
            rightArrow: key.rightArrow,
            tab: key.tab,
            return: key.return,
            escape: key.escape,
            backspace: key.backspace,
            delete: key.delete,
            ctrl: key.ctrl,
            meta: key.meta,
          });
          if (outcome.type === 'update') {
            questionState = outcome.state;
            dispatch({ type: 'CONFIRM_QUESTION', questionState });
          } else if (outcome.type === 'submit') {
            dispatch({ type: 'CONFIRM_RESULT', result: outcome.result });
            break;
          } else if (outcome.type === 'cancel') {
            dispatch({ type: 'CONFIRM_RESULT', result: 'deny' });
            break;
          }
          continue;
        }

        if (p.shellScope && p.scopeSelection) {
          const selection = p.scopeSelection;
          if (key.escape) dispatch({ type: 'CONFIRM_SCOPE', selection: undefined });
          else if (key.return) {
            const matcher = selection.kind === 'exact' ? 'exact' : 'prefix:' + selection.argumentCount;
            dispatch({ type: 'CONFIRM_RESULT', result: 'remember:' + (selection.scope ?? 'project') + ':' + matcher });
          } else if (input === 's' || input === 'p' || input === 'u') {
            const scope = input === 's' ? 'session' : input === 'u' ? 'user' : 'project';
            dispatch({ type: 'CONFIRM_SCOPE', selection: { ...selection, scope } });
          }
          else if (selection.kind === 'prefix' && (key.leftArrow || key.rightArrow)) {
            const argumentCount = Math.max(1, Math.min(p.shellScope.argv.length,
              selection.argumentCount + (key.leftArrow ? -1 : 1)));
            dispatch({ type: 'CONFIRM_SCOPE', selection: { ...selection, argumentCount, offset: 0 } });
          } else if (key.upArrow || key.downArrow) {
            const details = shellScopeRows(p.shellScope, selection, termWidth, p.language === 'zh-CN');
            const pageRows = Math.max(1, Math.min(CONFIRM_MAX, termHeight - 1) - (selection.kind === 'prefix' ? 5 : 4));
            const offset = Math.max(0, Math.min(details.length - pageRows, selection.offset + (key.upArrow ? -1 : 1)));
            dispatch({ type: 'CONFIRM_SCOPE', selection: { ...selection, offset } });
          }
          break;
        }

        // Shortcut keys select the corresponding visible Plan option.
        if (p.kind === 'plan' && !p.feedbackMode) {
          const resolvePlan = (result: string) => {
            dispatch({ type: 'CONFIRM_RESULT', result });
          };
          const shortcut = p.options.find(option => option.key === input);
          if (shortcut) {
            resolvePlan(shortcut.value);
            continue;
          }
          if (key.upArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: -1 }); continue; }
          if (key.downArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: 1 }); continue; }
          if (key.leftArrow || key.rightArrow) {
            const { offset, maxOffset } = confirmationDetails(p, termWidth, Math.min(CONFIRM_MAX, termHeight - 1));
            dispatch({ type: 'CONFIRM_DETAIL_OFFSET', offset: Math.max(0, Math.min(maxOffset, offset + (key.leftArrow ? -1 : 1))) });
            continue;
          }
          if (key.escape || key.return) { resolvePlan(key.escape ? 'deny' : p.options[p.selected].value); continue; }
          continue;
        }

        // /memory rm 删除确认：y/Enter 执行删除，n/Esc 取消
        if (p.kind === 'delete') {
          const target = pendingMemoryDelete;
          if (key.escape) {
            pendingMemoryDelete = null;
            dispatch({ type: 'CONFIRM_RESULT', result: 'deny' });
            continue;
          }
          if (key.upArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: -1 }); continue; }
          if (key.downArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: 1 }); continue; }
          const confirmDelete = (): void => {
            if (target) {
              const r = removeMemory(target.name, process.cwd());
              dispatch({
                type: 'ADD_SYSTEM_MSG',
                content: r
                  ? REPL_UI[language].memory.deleted(r.file, UI[language].scopeLabel(r.scope))
                  : REPL_UI[language].memory.deleteNotFound(target.name),
                systemKind: r ? 'success' : 'warning',
              });
            }
            pendingMemoryDelete = null;
            dispatch({ type: 'CONFIRM_RESULT', result: 'allow' });
          };
          if (key.return) {
            if (p.selected === 0) confirmDelete();
            else {
              pendingMemoryDelete = null;
              dispatch({ type: 'CONFIRM_RESULT', result: 'deny' });
            }
            continue;
          }
          if (input === 'y' || input === 'Y' || input === '1') { confirmDelete(); continue; }
          if (input === 'n' || input === 'N' || input === '2') {
            pendingMemoryDelete = null;
            dispatch({ type: 'CONFIRM_RESULT', result: 'deny' });
            continue;
          }
          continue;
        }

        if (p.kind === 'high-risk' && key.escape) {
          dispatch({ type: 'CONFIRM_RESULT', result: 'deny' });
          continue;
        }

        // 反馈输入模式：“No, and tell me what to do differently” 之后
        if (p.feedbackMode) {
          if (key.backspace || key.delete) {
            fbText = fbText.slice(0, -1);
            dispatch({ type: 'CONFIRM_FEEDBACK_INPUT', text: fbText });
            continue;
          }
          if (key.return) {
            const text = fbText.trim();
            // high-risk 确认短语 → phrase: 前缀（repl 比对 confirmPhrase）；其余为 deny_feedback 语义
            const prefix = p.kind === 'high-risk' ? 'phrase' : 'deny_feedback';
            dispatch({ type: 'CONFIRM_RESULT', result: text ? `${prefix}:${text}` : 'deny' });
            continue;
          }
          if (key.escape) { dispatch({ type: 'CONFIRM_RESULT', result: 'deny' }); continue; }
          if (input && !key.ctrl && !key.meta && !key.shift) {
            fbText += input;
            dispatch({ type: 'CONFIRM_FEEDBACK_INPUT', text: fbText });
            continue;
          }
          continue;
        }

        // 快捷键直选：edit/command 用 y/a/p
        if (key.leftArrow || key.rightArrow) {
          const { offset, maxOffset } = confirmationDetails(p, termWidth, Math.min(CONFIRM_MAX, termHeight - 1));
          dispatch({ type: 'CONFIRM_DETAIL_OFFSET', offset: Math.max(0, Math.min(maxOffset, offset + (key.leftArrow ? -1 : 1))) });
          break;
        }
        const option = p.options.find(opt => opt.key === input) ?? (/^[1-9]$/u.test(input) ? p.options[Number(input) - 1] : undefined);
        const choice = option ?? (key.return ? p.options[p.selected] : key.escape ? p.options.at(-1) : undefined);
        if (choice) {
          if (p.shellScope && choice.value === 'choose_exact') {
            dispatch({ type: 'CONFIRM_RESULT', result: 'remember:project:exact' });
          } else if (p.shellScope && choice.value === 'choose_prefix') {
            dispatch({ type: 'CONFIRM_SCOPE', selection: { kind: 'prefix', argumentCount: p.shellScope.argv.length, offset: 0 } });
          } else {
            dispatch({ type: 'CONFIRM_RESULT', result: choice.value });
          }
          break;
        }
        if (key.upArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: -1 }); continue; }
        if (key.downArrow) { dispatch({ type: 'CONFIRM_NAVIGATE', direction: 1 }); continue; }
        // 其他按键忽略
        continue;
      }

      // Ctrl+C/D → exit（进程即将退出，块内后续事件无需处理）
      if (key.ctrl && (input === 'c' || input === 'd')) { doExit(); break; }

      // 输入框下方运行中 Agents 列表交互焦点（↓ 进入，↑/Esc 退出，x/k/Del 终止，Enter 打开详情）
      if (footerAgentSelRef.current != null && runningAgents.length > 0 && !state.slashSuggestions) {
        const currentIdx = Math.min(footerAgentSelRef.current, runningAgents.length - 1);
        if (key.escape) {
          footerAgentSelRef.current = null;
          dispatch({ type: 'FOOTER_AGENT_SELECT', index: null });
          continue;
        }
        if (key.upArrow) {
          footerAgentSelRef.current = currentIdx === 0 ? null : currentIdx - 1;
          dispatch({ type: 'FOOTER_AGENT_NAVIGATE', direction: -1 });
          continue;
        }
        if (key.downArrow) {
          footerAgentSelRef.current = Math.min(currentIdx + 1, runningAgents.length - 1);
          dispatch({ type: 'FOOTER_AGENT_NAVIGATE', direction: 1 });
          continue;
        }
        if (input === 'x' || input === 'k' || key.delete || key.backspace) {
          const target = runningAgents[currentIdx];
          if (target) cancelAgentTask(target.taskId);
          continue;
        }
        if (key.return) {
          const target = runningAgents[currentIdx];
          const panelIndex = target
            ? Math.max(0, (state.agentTasks ?? []).findIndex(t => t.taskId === target.taskId))
            : 0;
          footerAgentSelRef.current = null;
          dispatch({ type: 'AGENTS_PANEL_OPEN', index: panelIndex });
          break;
        }
        if (key.shift && key.tab) { dispatch({ type: 'CYCLE_MODE' }); continue; }
        continue;
      }

      // Arrows：斜杠联想可见时上下选择命令（对齐 Claude Code），否则走输入历史或底部 Agents 管理
      if (key.upArrow) {
        const s = state.slashSuggestions;
        if (s && s.matches.length > 0) {
          const len = s.matches.length;
          slashSelRef.current = (slashSelRef.current - 1 + len) % len;
          dispatch({ type: 'SLASH_SELECT', index: slashSelRef.current });
          continue;
        }
        if (!state.inputHistory.length) continue;
        const idx = historyIdx === -1 ? state.inputHistory.length - 1 : Math.max(0, historyIdx - 1);
        setHistoryIdx(idx); commitInput(state.inputHistory[idx], state.inputHistory[idx].length, true); continue;
      }
      if (key.downArrow) {
        const s = state.slashSuggestions;
        if (s && s.matches.length > 0) {
          const len = s.matches.length;
          slashSelRef.current = (slashSelRef.current + 1) % len;
          dispatch({ type: 'SLASH_SELECT', index: slashSelRef.current });
          continue;
        }
        if (historyIdx === -1) {
          if (runningAgents.length > 0) {
            footerAgentSelRef.current = 0;
            dispatch({ type: 'FOOTER_AGENT_SELECT', index: 0 });
          }
          continue;
        }
        if (historyIdx < state.inputHistory.length - 1) { const idx = historyIdx + 1; setHistoryIdx(idx); commitInput(state.inputHistory[idx], state.inputHistory[idx].length, true); }
        else { setHistoryIdx(-1); commitInput('', 0, true); } continue;
      }

      // Shift+Tab → mode
      if (key.shift && key.tab) { dispatch({ type: 'CYCLE_MODE' }); continue; }

      // Tab → 斜杠命令联想：唯一匹配直接补全，多匹配循环选择
      if (key.tab && value.startsWith('/')) {
        // /config get|set|unset 的键路径补全（含空白，先于命令名联想处理）
        const completed = completeConfigKey(value);
        if (completed) {
          commitInput(completed, completed.length);
          continue;
        }
        // 基于当前输入值实时计算（批内 dispatch 异步，state.slashSuggestions 可能滞后一拍）
        const trimmed = value.trim();
        if (trimmed.startsWith('/') && !/\s/.test(value)) {
          const m = SLASH_COMMANDS.filter(c => c.toLowerCase().startsWith(trimmed.toLowerCase()));
          if (m.length === 1) {
            commitInput(m[0], m[0].length);
          } else if (m.length > 1) {
            const s = state.slashSuggestions;
            const sel = s && s.matches.length === m.length ? s.selected : 0;
            slashSelRef.current = (sel + 1) % m.length;
            dispatch({ type: 'SLASH_SELECT', index: slashSelRef.current });
          }
        }
        continue;
      }

      const clearInputDraft = () => {
        commitInput('', 0, true);
        setHistoryIdx(-1);
        clearPasteStore();
      };
      const trySubmitSlash = (raw: string): 'handled-break' | 'handled-continue' | { val: string } => {
        // 联想可见时直接执行当前选中命令（对齐 Claude Code）
        const s = state.slashSuggestions;
        if (s && s.matches.length > 0 && state.inputValue === value) {
          const cmd = s.matches[Math.min(slashSelRef.current, s.matches.length - 1)];
          if (handleSlash(cmd)) return 'handled-break';
          clearInputDraft();
          return 'handled-continue';
        }
        // 大段粘贴占位符在提交时还原为完整内容（未知/破损 token 原样提交）
        const val = expandPasteTokens(raw);
        if (!val) return 'handled-continue';
        // 只有已注册命令才走斜杠命令处理；绝对路径等以 / 开头的普通输入直接提交给模型
        if (isSlashCommand(val)) {
          if (handleSlash(val)) return 'handled-break';
          clearInputDraft();
          return 'handled-continue';
        }
        return { val };
      };

      // Queue send-now shortcut (macOS: Option+Enter, Windows/Linux: Ctrl+G)
      if (isQueueSendNowShortcut(input, key)) {
        const raw = value.trim();
        if (raw) {
          const resolved = trySubmitSlash(raw);
          if (resolved === 'handled-break') break;
          if (resolved === 'handled-continue') continue;
          debugLog('Input — user send now', { inputLen: resolved.val.length });
          if (sendNowInput) sendNowInput(resolved.val, clearInputDraft, abortActiveLoop);
          else {
            const shouldAbort = state.activeTurn !== null;
            dispatch({ type: 'SEND_NOW', input: resolved.val });
            if (shouldAbort) abortActiveLoop();
            clearInputDraft();
          }
          continue;
        }
        if (sendNowInput) sendNowInput(undefined, undefined, abortActiveLoop);
        else if (state.queue.length > 0) {
          const shouldAbort = state.activeTurn !== null;
          dispatch({ type: 'SEND_NOW' });
          if (shouldAbort) abortActiveLoop();
        }
        continue;
      }

      // Enter → submit
      if (key.return) {
        const raw = value.trim(); if (!raw) continue;
        const resolved = trySubmitSlash(raw);
        if (resolved === 'handled-break') break;
        if (resolved === 'handled-continue') continue;
        const val = resolved.val;
        debugLog('Input — user submitted', { inputLen: val.length });
        if (submitUserInput) submitUserInput(val, clearInputDraft);
        else {
          dispatch({ type: 'SUBMIT_INPUT', input: val });
          clearInputDraft();
        }
        continue;
      }

      // Backspace / Delete（按光标位置删除）
      if (key.backspace || key.delete) {
        if (key.delete) {
          if (pos < value.length) { commitInput(value.slice(0, pos) + value.slice(pos + 1), pos, value[pos] === '\n'); }
        } else if (pos > 0) {
          commitInput(value.slice(0, pos - 1) + value.slice(pos), pos - 1, value[pos - 1] === '\n');
        }
        continue;
      }

      // 光标移动
      if (key.leftArrow) {
        if (!value.length) { dispatch({ type: 'AGENTS_PANEL_OPEN' }); break; }
        commitInput(value, Math.max(0, pos - 1));
        continue;
      }
      if (key.rightArrow) { commitInput(value, Math.min(value.length, pos + 1)); continue; }
      if (key.home) { commitInput(value, 0); continue; }
      if (key.end) { commitInput(value, value.length); continue; }

      // Text input（插入到光标处，支持粘贴多字符）
      if (input?.length > 0) {
        commitInput(value.slice(0, pos) + input + value.slice(pos), pos + input.length, input.includes('\n'));
        continue;
      }
    }
  });

  // 粘贴走 Ink 独立 paste 通道（bracketed paste）：整段插入光标处、保留换行，
  // 绝不触发提交。
  // 面板 / 弹窗的输入模式必须单独接管粘贴：bracketed paste 不经 useInput，
  // 面板分支收不到 —— 此前一律 return 会让「粘贴 key 后按 Enter」变成空输入，
  // 静默退回列表（/keys 里表现为「粘贴完该行仍显示未配置」）。
  usePaste((text) => {
    if (state.taskIsolationChecking) return;
    // 单行输入框：粘贴内容里的换行直接去掉（剪贴板常带尾换行）
    const pastedSingleLine = (raw: string) => normalizePastedText(raw).replace(/\s*\n\s*/g, '');
    if (isConfirming) {
      // 交互提问的「其他」输入框可粘贴；其余确认弹窗保持忽略粘贴
      const qs = state.confirmPrompt?.questionState;
      const pasted = normalizePastedText(text).replace(/\s*\n\s*/g, ' ');
      if (qs?.typingOther && pasted) {
        const outcome = stepQuestionPrompt(qs, { input: pasted });
        if (outcome.type === 'update') dispatch({ type: 'CONFIRM_QUESTION', questionState: outcome.state });
      }
      return;
    }
    if (panelOpen) {
      const kp = state.keysPanel;
      if (kp?.inputMode && !kp.busy) {
        const pasted = pastedSingleLine(text);
        if (pasted) dispatch({ type: 'KEYS_PANEL_INPUT', text: kp.inputText + pasted });
        return;
      }
      const cp = state.configPanel;
      if (cp?.editing) {
        const pasted = pastedSingleLine(text);
        if (pasted) dispatch({ type: 'CONFIG_PANEL_EDIT_INPUT', text: cp.editText + pasted });
        return;
      }
      return;
    }
    const pasted = normalizePastedText(text);
    if (!pasted) return;
    // 已有占位符时先展开（再粘贴一次 = 展开占位符，CC v2.1.116 行为），再处理新粘贴
    let { value: base, cursor: baseCursor } = draft.current;
    if (hasPastePlaceholder(base)) {
      // 光标随展开内容同步映射，避免落到展开后内容的中间
      const expanded = expandPasteTokensAt(base, baseCursor);
      base = expanded.text;
      baseCursor = expanded.cursor;
    }
    // 大段粘贴（≥ 20 行）折叠为占位符、完整内容存进程内存储；小段仍内联多行插入
    const insert = shouldCollapsePaste(pasted) ? storePasteContent(pasted) : pasted;
    const next = insertAt(base, baseCursor, insert);
    draft.current = { value: next.value, cursor: next.cursor };
    setInputValue(next.value);
    // Paste is a discrete action (not per-character typing); keep the app snapshot
    // synchronized so layout and existing observers see the pasted value immediately.
    dispatch({ type: 'SET_INPUT', value: next.value });
    setCursor(next.cursor);
  });

  // 确认弹窗显示期间隐藏输入框（Codex CLI：ApprovalOverlay 接管输入区）。
  // hooks（useInput/usePaste）已全部执行，返回 null 不影响它们继续捕获
  // 确认按键；确认/终止后输入框恢复，已输入内容保留（state.inputValue）。
  if (isConfirming || panelOpen) return null;

  // Use termWidth from context (captured before Ink patches stdout)
  // Fallback to process.stdout.columns, then 200 (wide enough for most terminals)
  const w = termWidth || process.stdout.columns || 200;

  // 多行输入渲染：按行显示，光标定位到对应 (行, 列)，
  // 行数超预算时开窗口滚动并保证光标行可见（预算 maxInputLines(termHeight)）
  const lines = inputValue.split('\n');
  const { line: cursorLine, col: cursorCol } = cursorToLineCol(inputValue, cursor);
  const win = inputWindow(lines.length, cursorLine, maxInputLines(termHeight));
  const visibleLines: Array<{ index: number; line: string }> = [];
  for (let i = win.start; i < win.end; i++) {
    visibleLines.push({ index: i, line: lines[i] });
  }

  // The footer reserves a column plus two for wider separators on GBK terminals.
  const queueStatus = state.queue.length
    ? {
      full: QUEUE_UI[language].status(state.queue.length, state.queuePaused),
      compact: QUEUE_UI[language].compactStatus(state.queue.length, state.queuePaused),
    }
    : undefined;
  const agentsHint = getAgentsShortcutHint(inputValue, language, !state.slashSuggestions);
  const runningHint = runningAgents.length > 0 && !state.slashSuggestions
    ? STATUS_LINE_UI[language].runningAgents(runningAgents.length)
    : undefined;
  const statusLine = buildStatusLine(model, mode, process.cwd(), Math.max(1, w - 3), {
    ...(agentsHint ? { agents: agentsHint } : {}),
    ...(queueStatus ? { queue: queueStatus } : {}),
    ...(runningHint ? { runningAgents: runningHint } : {}),
  });
  const selectedFooterIdx = state.footerAgentIndex != null && runningAgents.length > 0
    ? Math.min(state.footerAgentIndex, runningAgents.length - 1)
    : null;
  const footerLayout = computeFooterAgentsLayout(
    runningAgents.length,
    selectedFooterIdx,
    termHeight,
    visibleLines.length,
    Boolean(state.slashSuggestions),
  );
  const footerVisibleAgents = footerLayout.maxVisible > 0
    ? runningAgents.slice(footerLayout.start, footerLayout.start + footerLayout.maxVisible)
    : [];
  const footerHiddenCount = Math.max(0, runningAgents.length - footerVisibleAgents.length);

  // 输入行水平开窗（Windows 左移修复）：帧内任何行显示宽都不得超过 w−1——
  // 满宽行把光标停在末列，帧间 \n 列错位时触发物理折行 → 逐帧漂移。
  // 光标行以显示列开窗保证 █ 恒可见，超宽部分左侧以 … 指示。
  const PROMPT_WIDTH = 3; // displayWidth('❯ ')=3（Ink string-width 按 2 计，取保守值防折行）
  const CURSOR_WIDTH = 1; // █
  const textBudget = Math.max(1, w - 1 - CURSOR_WIDTH); // 光标行正文可用列（含提示符/指示符）
  const renderedLines = visibleLines.map((row, i) => {
    const isFirst = i === 0;
    const promptW = isFirst ? PROMPT_WIDTH : 0;
    if (row.index !== cursorLine) {
      // 非光标行：尾部截断到 w−1（−提示符），无窗口无指示符
      const text = sliceToDisplayWidth(row.line, 0, Math.max(1, w - 1 - promptW)).text;
      return (
        <Box key={row.index}>
          {isFirst && <Text dimColor>{PROMPT}</Text>}
          <Text>{text}</Text>
        </Box>
      );
    }
    const lineW = displayWidth(row.line);
    const curD = displayCol(row.line, cursorCol);
    let budget = Math.max(1, textBudget - promptW);
    // 预留左指示符（GBK 下 … 占 2 列 → 预留 2）
    if (lineW > budget) budget = Math.max(1, budget - 2);
    const hw = inputWindowH(lineW, curD, budget);
    const left = sliceToDisplayWidth(row.line, hw.start, curD - hw.start);
    const right = sliceToDisplayWidth(row.line, curD, hw.end - curD);
    return (
      <Box key={row.index}>
        {isFirst && <Text dimColor>{PROMPT}</Text>}
        <Box flexDirection="row">
          {hw.hiddenLeft > 0 && <Text dimColor>…</Text>}
          <Text>{left.text}</Text>
          <Text>█</Text>
          <Text>{right.text}</Text>
        </Box>
      </Box>
    );
  });

  return (
    <Box flexDirection="column" flexShrink={0}>
      {/* 有消息内容时在输入框与消息区之间留一行呼吸空间；
          启动/清屏后无消息，logo 与输入框保持紧凑 */}
      {state.history.length > 0 && !state.error && <Box height={1} />}
      {/* 瞬时提示（/clear 确认等）：紧贴输入框上方，提交后清除；capLine 按显示宽截断防折行 */}
      {state.notice && (
        <Text color="yellow">  ℹ {capLine(state.notice, Math.max(1, w - 5))}</Text>
      )}
      <Text color="cyan">{dividerText(w)}</Text>
      <Box flexDirection="column">{renderedLines}</Box>
      <Text color="cyan">{'─'.repeat(Math.max(0, w - 1))}</Text>
      {/* 斜杠命令联想：渲染在输入框下方（对齐 Claude Code），命令名 + 说明 */}
      {state.slashSuggestions && state.slashSuggestions.matches.length > 0 && (
        <Box flexDirection="column">
          {renderSlashSuggestions(state.slashSuggestions, w, language)}
        </Box>
      )}
      {/* 联想可见时隐藏常驻状态行（对齐 Claude Code：列表出现后状态行消失） */}
      {!state.slashSuggestions && (
        <Text>
          <Text dimColor>{statusLine.beforeMode}</Text>
          {statusLine.modeLabel && <Text color={FOOTER_MODE_COLORS[mode]}>{statusLine.modeLabel}</Text>}
          <Text dimColor>{statusLine.afterMode}</Text>
        </Text>
      )}
      {/* 输入框下方运行中 Agents 列表（仅在有运行中任务时展开，空闲自动收起） */}
      {!state.slashSuggestions && footerLayout.totalRows > 0 && (
        <Box flexDirection="column" height={footerLayout.totalRows} overflow="hidden" flexShrink={0}>
          {footerVisibleAgents.map((task, offsetIdx) => {
            const absIdx = footerLayout.start + offsetIdx;
            const selected = selectedFooterIdx === absIdx;
            return (
              <Text
                key={task.taskId}
                color={selected ? 'cyan' : undefined}
                bold={selected}
                dimColor={!selected}
                wrap="truncate-end"
              >
                {formatFooterAgentRow(task, language, Math.max(1, w - 1), selected, footerNow)}
              </Text>
            );
          })}
          {footerLayout.overflowRow && (
            <Text dimColor wrap="truncate-end">
              {formatFooterOverflowRow(footerHiddenCount, selectedFooterIdx != null, language, Math.max(1, w - 1))}
            </Text>
          )}
          {footerLayout.hintRow && (
            <Text dimColor wrap="truncate-end">
              {formatFooterHintRow(language, Math.max(1, w - 1))}
            </Text>
          )}
        </Box>
      )}
    </Box>
  );
}

/** 斜杠联想列表：`/命令  说明` 对齐展示，选中项高亮，超长截断。
 *  窗口渲染：以选中项为中心滚动（窗口 ≤ SLASH_MAX 行 + 1 行方向指示器），
 *  选中项深入列表时后段命令仍可见、高亮不消失。 */
function renderSlashSuggestions(
  slash: { matches: string[]; selected: number },
  termWidth: number,
  language: 'en' | 'zh-CN' = 'en',
) {
  const n = slash.matches.length;
  const start = slashWindowStart(n, slash.selected, SLASH_MAX);
  const shown = slash.matches.slice(start, start + SLASH_MAX);
  const cmdWidth = 16;
  const descMax = Math.max(8, termWidth - cmdWidth - 4);
  const descriptions = slashCommandDescriptions(language);
  const ui = SLASH_UI[language];
  const rows = shown.map((cmd, i) => {
    const idx = start + i;
    const desc = descriptions[cmd] || '';
    return (
      <Box key={cmd}>
        <Text inverse={idx === slash.selected}>
          {idx === slash.selected ? '  ›' : '   '} {cmd.padEnd(cmdWidth)}
        </Text>
        <Text dimColor={idx !== slash.selected}>{capLine(desc, descMax)}</Text>
      </Box>
    );
  });
  if (n > SLASH_MAX) {
    const above = start;
    const below = n - (start + SLASH_MAX);
    const indicator = [
      above > 0 ? ui.overflow('up', above) : '',
      below > 0 ? ui.overflow('down', below) : '',
    ].filter(Boolean).join(' · ');
    rows.push(
      <Text key="overflow" dimColor>  {indicator}</Text>,
    );
  }
  return rows;
}
