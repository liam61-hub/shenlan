import { stripVTControlCharacters } from 'node:util';
import type { AgentTaskOrigin, AgentTaskSnapshot, Lang } from '@shenlan/core';
import {
  BOTTOM_RESERVE,
  INPUT_CHROME_LINES,
  STATUS_LINE_HEIGHT,
  slashWindowStart,
} from './dynamic-budget.js';
import { displayWidth } from './markdown-utils.js';
import { truncateWidth } from './tool-summary.js';
import { formatDuration } from './i18n.js';

export const AGENTS_FOOTER_MAX_ROWS = 4;

export interface FooterAgentsLayout {
  maxVisible: number;
  start: number;
  hintRow: boolean;
  overflowRow: boolean;
  totalRows: number;
}

const ORIGIN_LABEL: Record<Lang, Record<AgentTaskOrigin, string>> = {
  en: { agent: 'Agent', background_agent: 'Bg', auto: 'Auto', agents: '/agents' },
  'zh-CN': { agent: 'Agent', background_agent: '后台', auto: '自动', agents: '/agents' },
};

const FOOTER_LABELS = {
  en: {
    overflow: (hidden: number, managing: boolean) =>
      `  … +${hidden} more (${managing ? '↑/↓ scroll' : '↓ to manage'})`,
    hint: '  ↑/↓ select · x stop · Enter details · Esc back',
  },
  'zh-CN': {
    overflow: (hidden: number, managing: boolean) =>
      `  … 另有 ${hidden} 个（${managing ? '↑/↓ 滚动' : '↓ 管理'}）`,
    hint: '  ↑/↓ 选择 · x 终止 · Enter 详情 · Esc 返回',
  },
} as const;

/** Return running agent tasks in stable creation/start order so footer rows do not jump. */
export function runningAgentTasks(tasks: readonly AgentTaskSnapshot[] | undefined): AgentTaskSnapshot[] {
  if (!tasks?.length) return [];
  // listAgentTasks() returns newest-first; reversing before a stable startTime sort keeps oldest-first creation order.
  return [...tasks]
    .reverse()
    .filter(task => task.status === 'running')
    .sort((a, b) => a.startTime - b.startTime);
}

export function formatAgentTokens(tokens: number | undefined, compact = false): string {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return '';
  const unit = compact ? '' : ' tokens';
  if (tokens < 1000) return `${Math.round(tokens)}${unit}`;
  return `${(tokens / 1000).toFixed(1)}k${unit}`;
}

export function computeFooterAgentsLayout(
  runningCount: number,
  selectedIndex: number | null,
  termHeight: number,
  inputLines: number,
  slashVisible: boolean,
): FooterAgentsLayout {
  if (slashVisible || runningCount <= 0) {
    return { maxVisible: 0, start: 0, hintRow: false, overflowRow: false, totalRows: 0 };
  }
  const safeInputLines = Math.max(1, Math.floor(inputLines));
  // Reserve at least 1 row for DynamicRegion so Ink never hits rows-1 overflow.
  const maxBudget = Math.max(
    0,
    termHeight - INPUT_CHROME_LINES - safeInputLines - STATUS_LINE_HEIGHT - BOTTOM_RESERVE - 1,
  );
  if (maxBudget <= 0) {
    return { maxVisible: 0, start: 0, hintRow: false, overflowRow: false, totalRows: 0 };
  }
  const managing = selectedIndex != null;
  const hintRow = managing && maxBudget >= 2;
  const listBudget = Math.min(AGENTS_FOOTER_MAX_ROWS, maxBudget - (hintRow ? 1 : 0));
  if (listBudget <= 0) {
    return { maxVisible: 0, start: 0, hintRow: false, overflowRow: false, totalRows: 0 };
  }
  if (runningCount <= listBudget) {
    return {
      maxVisible: runningCount,
      start: 0,
      hintRow,
      overflowRow: false,
      totalRows: runningCount + (hintRow ? 1 : 0),
    };
  }
  const overflowRow = listBudget >= 2;
  const maxVisible = overflowRow ? listBudget - 1 : 1;
  const start = managing ? slashWindowStart(runningCount, selectedIndex, maxVisible) : 0;
  return {
    maxVisible,
    start,
    hintRow,
    overflowRow,
    totalRows: maxVisible + (overflowRow ? 1 : 0) + (hintRow ? 1 : 0),
  };
}

function sanitizeInline(text: string): string {
  return stripVTControlCharacters(text).replace(/\s+/g, ' ').replace(/[\p{Cc}]/gu, '').trim();
}

export function formatFooterAgentRow(
  task: AgentTaskSnapshot,
  language: Lang,
  width: number,
  selected: boolean,
  now = Date.now(),
): string {
  if (width < 1) return '';
  const marker = selected ? '›' : '◯';
  const origin = ORIGIN_LABEL[language][task.origin];
  const prefix = `  ${marker} ${origin}  `;
  const duration = formatDuration(now - task.startTime, language);
  const fullTokens = formatAgentTokens(task.tokens, false);
  const compactTokens = formatAgentTokens(task.tokens, true);
  const fullMetrics = fullTokens ? `  ${duration} · ↓ ${fullTokens}` : `  ${duration}`;
  const compactMetrics = compactTokens ? `  ${duration} · ↓ ${compactTokens}` : `  ${duration}`;
  const minGoalWidth = 8;

  let metrics = '';
  if (displayWidth(prefix) + minGoalWidth + displayWidth(fullMetrics) <= width) {
    metrics = fullMetrics;
  } else if (displayWidth(prefix) + minGoalWidth + displayWidth(compactMetrics) <= width) {
    metrics = compactMetrics;
  } else if (displayWidth(prefix) + minGoalWidth + displayWidth(`  ${duration}`) <= width) {
    metrics = `  ${duration}`;
  }

  const goalBudget = Math.max(0, width - displayWidth(prefix) - displayWidth(metrics));
  const goalText = sanitizeInline(task.goal) || task.taskId;
  const goal = goalBudget > 0 ? truncateWidth(goalText, goalBudget) : '';
  const padding = metrics
    ? ' '.repeat(Math.max(0, width - displayWidth(prefix) - displayWidth(goal) - displayWidth(metrics)))
    : '';
  return truncateWidth(`${prefix}${goal}${padding}${metrics}`, width);
}

export function formatFooterOverflowRow(
  hiddenCount: number,
  managing: boolean,
  language: Lang,
  width: number,
): string {
  return truncateWidth(FOOTER_LABELS[language].overflow(hiddenCount, managing), width);
}

export function formatFooterHintRow(language: Lang, width: number): string {
  return truncateWidth(FOOTER_LABELS[language].hint, width);
}
