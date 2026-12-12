/**
 * 动态区 — 主屏渲染中唯一实时刷新的部分（历史/流式整行已进 <Static>）。
 *
 * 内容：运行中工具状态 / thinking spinner / 流式未完成 tail / 确认弹窗 / 错误。
 * 所有 section 用 fitDynamicBudget 分配行数并包在固定高度 overflow:hidden
 * 盒里，保证 Ink 动态帧总高 ≤ maxDynamicRows（配合 InputBox ≤ rows-1），
 * 永不触发 Ink 整屏清空（\x1b[2J\x1b[3J\x1b[H）。
 */
import { stripVTControlCharacters } from 'node:util';
import { Box, Text, useAnimation } from 'ink';
import { useContext, useMemo } from 'react';
import type { Lang } from '@shenlan/core';
import { AppContext } from '../context.js';
import type { ToolStatus, BgTaskStatus } from '../context.js';
import { visibleTaskItems, taskTreeRows, type TaskTreeRow } from '../task-tree.js';
import { ToolStatusItem } from './ToolStatusItem.js';
import {
  activeMilestoneHeadline,
  formatLiveExplorationLine,
  type LiveExplorationState,
} from '../execution-output.js';
import { ConfirmPromptView } from './ConfirmPrompt.js';
import { McpPanelView } from './McpPanel.js';
import { SkillsPanelView } from './SkillsPanel.js';
import { ModelPanelView } from './ModelPanel.js';
import { KeysPanelView } from './KeysPanel.js';
import { SecurityPanelView } from './SecurityPanel.js';
import { ConfigPanelView } from './ConfigPanel.js';
import { OnboardingPanelView } from './OnboardingPanel.js';
import { AgentsPanel } from './AgentsPanel.js';
import { Spinner } from './Spinner.js';
import { capLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';
import { QUEUE_UI, REPL_UI, formatDuration, langOf } from '../i18n.js';
import { queueSendNowShortcutLabel } from '../queue-shortcut.js';
import { assistantRows, TranscriptRows } from './Transcript.js';
import {
  maxDynamicRows,
  maxInputLines,
  fitDynamicBudget,
  TOOL_STATUS_MAX,
  CONFIRM_MAX,
  ERROR_MAX,
  SLASH_MAX,
} from '../dynamic-budget.js';
import { computeFooterAgentsLayout, runningAgentTasks } from '../agents-footer.js';

const QUEUE_PREVIEW_MAX = 3;
// Reserve room for the input while Ink is still painting the previous layout
// during a resize. Long, open blocks follow their latest rows in this preview.
const TRANSCRIPT_PREVIEW_MAX = 8;
/** 计划步骤在动态区最多显示行数 */
export const PLAN_MAX = 5;

export function DynamicRegion({ pendingInputs = [] }: { pendingInputs?: readonly string[] }) {
  const { config, state, termHeight, termWidth } = useContext(AppContext);
  // 输入框多行时预算同步收缩：总输出 = 动态区 + 输入区 + 状态行 ≤ rows-1
  const inputLines = Math.min(Math.max(1, state.inputValue.split('\n').length), maxInputLines(termHeight));
  // 斜杠联想或输入框下方运行中 agents 列表占用底部高度，动态区预算同步收缩
  const slashLines = state.slashSuggestions && state.slashSuggestions.matches.length > 0
    ? Math.min(SLASH_MAX, state.slashSuggestions.matches.length)
      + (state.slashSuggestions.matches.length > SLASH_MAX ? 1 : 0)
    : 0;
  const runningAgentsCount = runningAgentTasks(state.agentTasks).length;
  const footerAgentLines = slashLines > 0
    ? 0
    : computeFooterAgentsLayout(
        runningAgentsCount,
        state.footerAgentIndex ?? null,
        termHeight,
        inputLines,
        false,
      ).totalRows;
  const maxRows = maxDynamicRows(termHeight, inputLines, slashLines > 0 ? slashLines : footerAgentLines);

  const runningTools = state.toolStatuses.filter(ts => ts.state === 'running' || ts.grouped);
  const runningBg = state.bgTasks;
  const liveExploration = state.liveExploration ?? null;
  const tailStartsAssistant = state.streamPosition === 'start' && state.history.at(-1)?.role !== 'assistant';
  const preview = useMemo(() => assistantRows(state.streamingTail, termWidth, state.streamPosition, tailStartsAssistant),
    [state.streamingTail, termWidth, state.streamPosition, tailStartsAssistant]);
  const showTools = runningTools.length > 0 || runningBg.length > 0 || !!liveExploration;
  // 非 idle 的工作阶段必须始终有反馈：tail / 工具状态都不存在时用 working 兜底，
  // 覆盖流式整行刚冻结、工具刚结束而下一轮尚未开始的短暂空档。
  const showThinking = (
    state.phase === 'thinking'
    || state.phase === 'streaming'
    || state.phase === 'tools'
  ) && preview.length === 0 && !showTools;
  const showConfirm = state.phase === 'confirming' && !!state.confirmPrompt;
  const errorLines = state.error ? state.error.split('\n', ERROR_MAX) : [];
  const taskItems = visibleTaskItems(state.todos, state.plan, state.taskListSource);
  const taskRows = taskTreeRows(taskItems, 10);
  const milestoneHeadline = activeMilestoneHeadline(taskItems, state.currentMilestone);

  // 确认弹窗渲染在最后一条消息下方（对话流内，对齐 Claude Code CLI），
  // 确认期间 InputBox 隐藏（组件返回 null，useInput/usePaste hooks 保留捕获按键），
  // 弹窗独占动态帧，可用高度 = rows-1（底部留白 1 行）。
  // 不做整高底部锚定：消息未填满窗口时弹窗仍紧贴消息，避免中间大片空白。
  // tools/tail/plan/todos 在确认期间暂隐，确认结束立即恢复（状态不变）。
  if (showConfirm) {
    const confirmMaxRows = Math.max(1, termHeight - 1);
    return (
      <Box flexDirection="column">
        <Box
          key="confirm"
          flexDirection="column"
          maxHeight={Math.min(CONFIRM_MAX, confirmMaxRows)}
          overflow="hidden"
          flexShrink={0}
        >
          <ConfirmPromptView prompt={state.confirmPrompt!} width={termWidth} rows={Math.min(CONFIRM_MAX, confirmMaxRows)} />
        </Box>
      </Box>
    );
  }

  // 管理面板（/mcp、/skills）：模态，独占动态帧，输入框隐藏。
  // 与确认弹窗一致：可用高度 = rows-1（底部留白 1 行），永不触发整屏清空。
  if (state.onboarding) {
    return (
      <Box flexDirection="column">
        <OnboardingPanelView onboarding={state.onboarding} keysPanel={state.keysPanel} />
      </Box>
    );
  }
  if (state.modelPanel) {
    return (
      <Box flexDirection="column">
        <ModelPanelView panel={state.modelPanel} />
      </Box>
    );
  }
  if (state.mcpPanel) {
    return (
      <Box flexDirection="column">
        <McpPanelView panel={state.mcpPanel} />
      </Box>
    );
  }
  if (state.skillsPanel) {
    return (
      <Box flexDirection="column">
        <SkillsPanelView panel={state.skillsPanel} />
      </Box>
    );
  }
  if (state.keysPanel) {
    return (
      <Box flexDirection="column">
        <KeysPanelView panel={state.keysPanel} />
      </Box>
    );
  }
  if (state.configPanel) {
    return (
      <Box flexDirection="column">
        <ConfigPanelView panel={state.configPanel} />
      </Box>
    );
  }
  if (state.securityPanel) {
    return (
      <Box flexDirection="column">
        <SecurityPanelView panel={state.securityPanel} />
      </Box>
    );
  }
  if (state.agentsPanel != null) {
    return <AgentsPanel tasks={state.agentTasks ?? []} language={langOf(config.language)}
      width={termWidth} rows={termHeight - 1} offset={state.agentsPanel} />;
  }

  const sections: Array<{ key: string; priority: number; height: number }> = [];
  const previewCount = state.queue.length + pendingInputs.length;
  if (errorLines.length) sections.push({ key: 'error', priority: 2, height: errorLines.length });
  // One bounded task tree replaces the independent plan and todo lists, prioritized ahead of routine tools.
  if (taskRows.length) {
    const busyOther = (showTools ? 1 : 0) + (preview.length ? 1 : 0) + (showThinking ? 1 : 0);
    const taskCap = busyOther > 0
      ? Math.max(1, Math.min(PLAN_MAX, maxRows - busyOther - errorLines.length))
      : taskRows.length;
    sections.push({ key: 'tasks', priority: 3, height: Math.min(taskRows.length, taskCap) });
  }
  if (showTools) {
    // 工具、探索活动行与后台任务合计 ≤ TOOL_STATUS_MAX 行（§26.5），溢出折叠行计入预算
    const total = runningTools.length + runningBg.length + (liveExploration ? 1 : 0);
    const overflowLine = total > TOOL_STATUS_MAX ? 1 : 0;
    sections.push({
      key: 'tools',
      priority: 4,
      height: Math.min(TOOL_STATUS_MAX, total) + overflowLine,
    });
  }
  if (showThinking) sections.push({ key: 'thinking', priority: 4, height: 1 });
  if (preview.length) sections.push({ key: 'tail', priority: 4, height: Math.min(TRANSCRIPT_PREVIEW_MAX, preview.length) });
  if (previewCount) {
    sections.push({ key: 'queue', priority: 5, height: Math.min(QUEUE_PREVIEW_MAX, previewCount) });
  }

  if (sections.length === 0) return null;

  const allocated = fitDynamicBudget(sections, maxRows);
  const toolsRows = allocated.get('tools') ?? 0;
  const thinkingRows = allocated.get('thinking') ?? 0;
  const tailRows = allocated.get('tail') ?? 0;
  const errorRows = allocated.get('error') ?? 0;
  const tasksRows = allocated.get('tasks') ?? 0;
  const queueRows = allocated.get('queue') ?? 0;
  // Keep the latest live follow-up visible alongside the ordinary queue.
  const reservedPendingRows = queueRows > 0 && pendingInputs.length > 0 ? 1 : 0;
  const queuedRows = Math.min(state.queue.length, queueRows - reservedPendingRows);
  const pendingRows = queueRows - queuedRows;
  const queueUi = QUEUE_UI[langOf(config.language)];
  const shortcut = queueSendNowShortcutLabel();
  const sendNowHint: QueuePreviewHint = { full: queueUi.sendNow(shortcut), compact: shortcut };
  const previews = [
    ...state.queue.slice(state.queue.length - queuedRows).map(input => ({ input, label: queueUi.preview })),
    ...pendingInputs.slice(pendingInputs.length - pendingRows).map(input => ({ input, label: queueUi.pendingPreview })),
  ];

  return (
    <Box flexDirection="column">
      {tasksRows > 0 && renderTaskTree(taskTreeRows(taskItems, tasksRows), termWidth)}
      {showTools && renderTools(toolsRows, runningTools, runningBg, liveExploration, tasksRows === 0 ? milestoneHeadline : null, termWidth, langOf(config.language))}
      {showThinking && thinkingRows > 0 && (
        <Box key="thinking" height={1} flexShrink={0}>
          <WorkingIndicator milestone={taskRows.length === 0 ? milestoneHeadline : null} termWidth={termWidth} />
        </Box>
      )}
      {tailRows > 0 && <TranscriptRows rows={preview.slice(-tailRows)} />}
      {queueRows > 0 && renderQueue(previews, termWidth, sendNowHint)}
      {errorRows > 0 && renderError(errorLines, errorRows, termWidth)}
    </Box>
  );
}

export interface QueuePreviewHint {
  full: string;
  compact: string;
}

const MIN_QUEUE_PREVIEW_BODY_WIDTH = 6;

/** Format one queue preview row, keeping the send-now shortcut visible after the question when space allows. */
export function formatQueuePreviewLine(
  label: string,
  input: string,
  width: number,
  hint?: QueuePreviewHint,
): string {
  const lineEnd = input.search(/[\r\n\u2028\u2029]/u);
  const firstLine = lineEnd === -1 ? input : input.slice(0, lineEnd);
  const preview = stripVTControlCharacters(firstLine).replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ');
  const body = `${preview}${lineEnd === -1 ? '' : '…'}`;
  const prefix = `  ${label} · `;

  if (hint) {
    for (const phrase of [hint.full, hint.compact]) {
      const suffix = ` · ${phrase}`;
      const bodyBudget = width - displayWidth(prefix) - displayWidth(suffix);
      if (displayWidth(`${prefix}${body}${suffix}`) <= width) {
        return `${prefix}${body}${suffix}`;
      }
      if (bodyBudget >= MIN_QUEUE_PREVIEW_BODY_WIDTH) {
        return `${prefix}${capLine(body, bodyBudget)}${suffix}`;
      }
    }
  }

  return capLine(`${prefix}${body}`, width);
}

function renderQueue(
  previews: Array<{ input: string; label: string }>,
  termWidth: number,
  sendNowHint: QueuePreviewHint,
) {
  const width = Math.max(1, termWidth - 1);
  return (
    <Box flexDirection="column" height={previews.length} overflow="hidden" flexShrink={0}>
      {previews.map(({ input, label }, index) => (
        <Text key={index} dimColor wrap="truncate-end">
          {formatQueuePreviewLine(label, input, width, index === 0 ? sendNowHint : undefined)}
        </Text>
      ))}
    </Box>
  );
}

/** working 指示：braille spinner + 英文 working（有里程碑时附带阶段标题）与动态省略号 */
function WorkingIndicator({ milestone, termWidth }: { milestone?: string | null; termWidth: number }) {
  const { frame } = useAnimation();
  const dots = '.'.repeat(frame % 4);
  const label = milestone
    ? capLine(` working · ${milestone}${dots}`, Math.max(8, termWidth - 5))
    : ` working${dots}`;
  return (
    <Box>
      <Text>  </Text>
      <Spinner />
      <Text dimColor>{label}</Text>
    </Box>
  );
}

/** compact 模式探索批次的实时单行指示 */
function LiveExplorationRow({
  exploration,
  milestone,
  termWidth,
  language,
}: {
  exploration: LiveExplorationState;
  milestone: string | null;
  termWidth: number;
  language: Lang;
}) {
  useAnimation({ interval: 1000 });
  const text = formatLiveExplorationLine(
    exploration,
    Math.max(0, Date.now() - exploration.startedAt),
    milestone,
    language,
  );
  return (
    <Box>
      <Text>  </Text>
      <Spinner />
      <Text dimColor> {capLine(text, Math.max(8, termWidth - 5))}</Text>
    </Box>
  );
}

/** 运行中工具 + 探索活动行 + 后台任务：合计最多 TOOL_STATUS_MAX 行，溢出折叠（纯工具溢出保持原文案） */
function renderTools(
  lines: number,
  tools: ToolStatus[],
  bgTasks: BgTaskStatus[],
  liveExploration: LiveExplorationState | null,
  milestoneHeadline: string | null,
  termWidth: number,
  language: Lang,
) {
  if (lines <= 0) return null;
  const exploreCount = liveExploration ? 1 : 0;
  const total = tools.length + bgTasks.length + exploreCount;
  const extra = total > lines ? total - (lines - 1) : 0;
  const shownCount = extra > 0 ? lines - 1 : Math.min(lines, total);
  const showExplore = liveExploration !== null && shownCount > 0;
  const remaining = shownCount - (showExplore ? 1 : 0);
  const shownTools = Math.min(remaining, tools.length);
  const shownBg = Math.min(remaining - shownTools, bgTasks.length);
  const toolOverflow = tools.length - shownTools;
  const bgOverflow = bgTasks.length - shownBg;
  return (
    <Box key="tools" flexDirection="column" height={lines} overflow="hidden" flexShrink={0}>
      {showExplore && liveExploration && (
        <LiveExplorationRow
          key="live-exploration"
          exploration={liveExploration}
          milestone={milestoneHeadline}
          termWidth={termWidth}
          language={language}
        />
      )}
      {tools.slice(0, shownTools).map(ts => (
        <ToolStatusItem key={ts.id} status={ts} language={language} termWidth={termWidth} />
      ))}
      {bgTasks.slice(0, shownBg).map(b => (
        <BgTaskRow key={b.id} task={b} language={language} />
      ))}
      {extra > 0 && (
        <Text dimColor>  … +{REPL_UI[language].toolsOverflow(toolOverflow, bgOverflow)}</Text>
      )}
    </Box>
  );
}

/** 运行中后台任务行（§26.5） */
function BgTaskRow({ task, language }: { task: BgTaskStatus; language: Lang }) {
  useAnimation({ interval: 1000 });
  const elapsed = formatDuration(Date.now() - task.startTime, language);
  return (
    <Box key={task.id} flexDirection="row">
      <Text color="cyan">  ⏳ bg: {capLine(task.goal, 60)}</Text>
      <Text dimColor> ({elapsed})</Text>
    </Box>
  );
}

/** 错误信息：最多 ERROR_MAX 行，逐行按宽度截断 */
function renderError(errorLines: string[], lines: number, termWidth: number) {
  const maxWidth = Math.max(8, termWidth - 3);
  return (
    <Box key="error" flexDirection="column" height={lines} overflow="hidden" flexShrink={0}>
      {errorLines.slice(0, lines).map((line, i) => (
        <Text key={i} color="red">  {capLine(line, maxWidth)}</Text>
      ))}
    </Box>
  );
}

/** Render parent subtasks with their own development items directly beneath them. */
function renderTaskTree(rows: TaskTreeRow[], termWidth: number) {
  return (
    <Box key="tasks" flexDirection="column" height={rows.length} overflow="hidden" flexShrink={0}>
      {rows.map(row => (
        <Text key={row.key} dimColor={row.status === 'pending'} color={row.status === 'completed' ? 'green' : row.status === 'in_progress' ? 'yellow' : undefined}>
          {capLine(`${'  '.repeat(row.depth + 1)}${row.key === 'overflow' ? '' : row.status === 'completed' ? '✔ ' : row.status === 'in_progress' ? '▶ ' : '☐ '}${row.text}`, Math.max(1, termWidth - 1))}
        </Text>
      ))}
    </Box>
  );
}
