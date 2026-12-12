import type { Lang } from '@shenlan/core';
import { displayWidth } from './markdown-utils.js';
import { modeLabel, type RunMode } from './mode.js';
import { STATUS_LINE_UI, type StatusLinePhrase } from './i18n.js';

export interface StatusLineOptions {
  agents?: StatusLinePhrase;
  queue?: StatusLinePhrase;
  runningAgents?: StatusLinePhrase;
}

interface StatusLine {
  beforeMode: string;
  modeLabel: string | null;
  afterMode: string;
}

/** Return the Agents shortcut only while the input is visible and empty. */
export function getAgentsShortcutHint(
  inputValue: string,
  language: Lang,
  inputVisible: boolean,
): StatusLinePhrase | undefined {
  if (!inputVisible || inputValue.length > 0) return undefined;
  return STATUS_LINE_UI[language].agentsShortcut;
}

/** Fit the status line by shortening the cwd first, then compacting status labels. */
export function buildStatusLine(
  model: string,
  mode: RunMode,
  cwd: string,
  width: number,
  options: StatusLineOptions = {},
): StatusLine {
  const label = modeLabel(mode);
  const modelPrefix = `${model} · `;
  const withMode = (beforeMode: string, afterMode = ''): StatusLine => ({ beforeMode, modeLabel: label, afterMode });
  const fits = (beforeMode: string, afterMode = '') => displayWidth(beforeMode + label + afterMode) <= width;
  const ellipsis: StatusLine = { beforeMode: '…', modeLabel: null, afterMode: '' };
  const fullPrefix = options.agents ? `${options.agents.full} · ${modelPrefix}` : modelPrefix;
  const fullSuffix = [
    options.runningAgents?.full,
    options.queue?.full,
  ].filter(Boolean).map(text => ` · ${text}`).join('');
  const cwdBudget = width - displayWidth(`${fullPrefix}${label} · ${fullSuffix}`);

  if (cwdBudget > 1) return withMode(fullPrefix, ` · ${fitTail(cwd, cwdBudget)}${fullSuffix}`);
  if (!options.agents && !options.queue && !options.runningAgents) return ellipsis;
  if (fits(fullPrefix, fullSuffix)) return withMode(fullPrefix, fullSuffix);

  const compactSuffix = [
    options.runningAgents?.compact,
    options.queue?.compact,
  ].filter(Boolean).map(text => ` · ${text}`).join('');
  const compactPrefix = options.agents ? `${options.agents.compact} · ${modelPrefix}` : modelPrefix;
  if (fits(compactPrefix, compactSuffix)) return withMode(compactPrefix, compactSuffix);

  const inlineSuffix = [
    options.runningAgents?.compact,
    options.queue?.compact,
  ].filter(Boolean).map(text => ` ${text}`).join('');
  const inlinePrefix = options.agents ? `${options.agents.compact} ${modelPrefix}` : modelPrefix;
  if (fits(inlinePrefix, inlineSuffix)) return withMode(inlinePrefix, inlineSuffix);

  if (options.agents && fits(compactPrefix)) return withMode(compactPrefix);

  // Running agents / queue remain useful when the terminal is too narrow for all hints.
  if (fits(modelPrefix, inlineSuffix)) return withMode(modelPrefix, inlineSuffix);
  if (options.runningAgents) {
    const onlyAgents = ` ${options.runningAgents.compact}`;
    if (fits(modelPrefix, onlyAgents)) return withMode(modelPrefix, onlyAgents);
  }
  return fits(modelPrefix) ? withMode(modelPrefix) : ellipsis;
}

function fitTail(text: string, maxWidth: number): string {
  if (maxWidth <= 1) return '…';
  if (displayWidth(text) <= maxWidth) return text;

  const budget = maxWidth - 1;
  let width = 0;
  const tail: string[] = [];
  for (const character of [...text].reverse()) {
    const characterWidth = displayWidth(character);
    if (width + characterWidth > budget) break;
    width += characterWidth;
    tail.push(character);
  }
  return `…${tail.reverse().join('')}`;
}
